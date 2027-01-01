import { Response } from 'express';
import fs from 'fs';
import path from 'path';

import { ENV } from '../../config/env';
import { StoredFileRecord } from '../../types/models';
import { isValidPdfBuffer } from '../whatsapp/mediaExtractor';
import { CloudflareD1 } from './cloudflareD1';

/**
 * Taille d'un morceau binaire brut (360 Ko → ~480 Ko en base64),
 * confortablement sous la limite de 1 Mo par ligne/requête de Cloudflare D1.
 */
const CHUNK_RAW_BYTES = 360 * 1024;
const READ_BATCH_CHUNKS = 4;
const MAX_PDF_BLOB_BYTES = 80 * 1024 * 1024; // 80 Mo max par PDF

interface BlobChunkRow {
  chunk_index: number;
  total_chunks: number;
  data_base64: string;
}

interface BlobMetaRow {
  chunk_index: number;
  total_chunks: number;
}

const inFlightReconstructions = new Map<string, Promise<Buffer | null>>();

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'document.pdf';
}

/**
 * Enregistre durablement le binaire complet d'un PDF dans Cloudflare D1 (`wapier_file_blobs`)
 * découpé en morceaux base64 sûrs. Permet à n'importe quel nouveau téléphone de retélécharger
 * 100 % des cours même après un redémarrage du disque éphémère Render.
 */
export async function savePdfBlobToD1(
  fileId: string,
  userId: string,
  buffer: Buffer,
): Promise<boolean> {
  if (!CloudflareD1.isConfigured()) return false;
  if (!buffer || buffer.length === 0 || buffer.length > MAX_PDF_BLOB_BYTES) return false;
  if (!isValidPdfBuffer(buffer)) return false;

  const totalChunks = Math.ceil(buffer.length / CHUNK_RAW_BYTES);
  const now = Date.now();

  for (let idx = 0; idx < totalChunks; idx++) {
    const start = idx * CHUNK_RAW_BYTES;
    const end = Math.min(buffer.length, start + CHUNK_RAW_BYTES);
    const chunkBase64 = buffer.subarray(start, end).toString('base64');

    await CloudflareD1.query(
      `INSERT OR REPLACE INTO wapier_file_blobs (
        file_id, user_id, chunk_index, total_chunks, data_base64, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?);`,
      [fileId, userId, idx, totalChunks, chunkBase64, now],
      4,
    );
  }

  // Nettoyer d'éventuels anciens morceaux en surplus si le fichier a été remplacé par une version plus petite
  await CloudflareD1.query(
    `DELETE FROM wapier_file_blobs WHERE file_id = ? AND user_id = ? AND chunk_index >= ?;`,
    [fileId, userId, totalChunks],
  ).catch(() => {});

  return true;
}

/**
 * Reconstruit le binaire PDF exact depuis Cloudflare D1 (`wapier_file_blobs`)
 * par lots de 4 morceaux pour ne jamais dépasser la taille de réponse HTTP de D1.
 */
export async function loadPdfBlobFromD1(
  fileId: string,
  userId: string,
): Promise<Buffer | null> {
  if (!CloudflareD1.isConfigured()) return null;

  const metaRows = await CloudflareD1.query<BlobMetaRow>(
    `SELECT chunk_index, total_chunks
     FROM wapier_file_blobs
     WHERE file_id = ? AND user_id = ?
     ORDER BY chunk_index ASC;`,
    [fileId, userId],
  );

  if (metaRows.length === 0) return null;

  const expectedTotal = Number(metaRows[0].total_chunks || 0);
  if (expectedTotal <= 0 || metaRows.length < expectedTotal) {
    return null;
  }

  const buffers: Buffer[] = new Array(expectedTotal);
  for (let startIdx = 0; startIdx < expectedTotal; startIdx += READ_BATCH_CHUNKS) {
    const endIdx = Math.min(expectedTotal, startIdx + READ_BATCH_CHUNKS);
    const rows = await CloudflareD1.query<BlobChunkRow>(
      `SELECT chunk_index, total_chunks, data_base64
       FROM wapier_file_blobs
       WHERE file_id = ? AND user_id = ? AND chunk_index >= ? AND chunk_index < ?
       ORDER BY chunk_index ASC;`,
      [fileId, userId, startIdx, endIdx],
    );

    for (const row of rows) {
      const idx = Number(row.chunk_index);
      if (idx >= 0 && idx < expectedTotal && typeof row.data_base64 === 'string') {
        buffers[idx] = Buffer.from(row.data_base64, 'base64');
      }
    }
  }

  if (buffers.some((b) => !b)) {
    return null;
  }

  const combined = Buffer.concat(buffers);
  return isValidPdfBuffer(combined) ? combined : null;
}

/**
 * Supprime les morceaux binaires d'un PDF dans Cloudflare D1.
 */
export async function deletePdfBlobFromD1(fileId: string, userId: string): Promise<void> {
  if (!CloudflareD1.isConfigured()) return;
  await CloudflareD1.query(
    `DELETE FROM wapier_file_blobs WHERE file_id = ? AND user_id = ?;`,
    [fileId, userId],
  ).catch(() => {});
}

/**
 * Retourne l'ensemble des `file_id` ayant déjà un binaire complet dans `wapier_file_blobs`.
 */
export async function listCompleteBlobFileIds(): Promise<Set<string>> {
  const ready = new Set<string>();
  if (!CloudflareD1.isConfigured()) return ready;

  const rows = await CloudflareD1.query<{
    file_id: string;
    chunk_count: number;
    expected_chunks: number;
  }>(
    `SELECT file_id, COUNT(*) AS chunk_count, MAX(total_chunks) AS expected_chunks
     FROM wapier_file_blobs
     GROUP BY file_id;`,
  );

  for (const row of rows) {
    if (
      row.file_id &&
      Number(row.expected_chunks) > 0 &&
      Number(row.chunk_count) >= Number(row.expected_chunks)
    ) {
      ready.add(row.file_id);
    }
  }
  return ready;
}

/**
 * Charge le binaire d'un PDF depuis le disque local si présent, sinon le restaure depuis
 * Cloudflare D1 (`wapier_file_blobs`) et le remet en cache sur le disque temporaire pour
 * accélérer tous les accès suivants (téléchargements, transcription, révision).
 */
export async function loadPdfBufferWithFallback(
  record: StoredFileRecord,
): Promise<Buffer | null> {
  if (record.tempPath && fs.existsSync(record.tempPath)) {
    try {
      const diskBuf = fs.readFileSync(record.tempPath);
      if (isValidPdfBuffer(diskBuf)) {
        return diskBuf;
      }
    } catch {
      // Poursuit avec la restauration D1
    }
  }

  const inflightKey = `${record.userId}:${record.id}`;
  const existingPromise = inFlightReconstructions.get(inflightKey);
  if (existingPromise) {
    return existingPromise;
  }

  const job = (async (): Promise<Buffer | null> => {
    try {
      const cloudBuf = await loadPdfBlobFromD1(record.id, record.userId);
      if (!cloudBuf) return null;

      try {
        const safeUser = sanitizeSegment(record.userId);
        const userDir = path.join(ENV.PATHS.TEMP_FILES_DIR, safeUser);
        fs.mkdirSync(userDir, { recursive: true });
        const cachePath = path.join(userDir, `${record.id}_${sanitizeSegment(record.fileName)}`);
        fs.writeFileSync(cachePath, cloudBuf);
        record.tempPath = cachePath;
      } catch {
        // Non bloquant : le buffer en mémoire reste utilisable immédiatement
      }

      return cloudBuf;
    } catch (err) {
      console.warn('[PdfBlob/D1] Erreur restauration binaire :', (err as Error).message);
      return null;
    } finally {
      inFlightReconstructions.delete(inflightKey);
    }
  })();

  inFlightReconstructions.set(inflightKey, job);
  return job;
}

/**
 * Diffuse un PDF directement depuis Cloudflare D1 (`wapier_file_blobs`) vers la réponse HTTP
 * morceau par morceau (premier octet en < 500 ms, RAM serveur < 3 Mo même pour un PDF de 57 Mo),
 * tout en recréant en parallèle le cache disque temporaire pour accélérer les téléchargements suivants.
 */
export async function streamPdfBlobFromD1ToResponse(
  record: StoredFileRecord,
  res: Response,
  safeFileName: string,
): Promise<boolean> {
  if (!CloudflareD1.isConfigured()) return false;

  const metaRows = await CloudflareD1.query<BlobMetaRow>(
    `SELECT chunk_index, total_chunks
     FROM wapier_file_blobs
     WHERE file_id = ? AND user_id = ?
     ORDER BY chunk_index ASC;`,
    [record.id, record.userId],
  );

  if (metaRows.length === 0) return false;
  const expectedTotal = Number(metaRows[0].total_chunks || 0);
  if (expectedTotal <= 0 || metaRows.length < expectedTotal) {
    return false;
  }

  let headersSent = false;
  let cacheStream: fs.WriteStream | null = null;
  let tempPartPath: string | null = null;
  let finalCachePath: string | null = null;

  try {
    const safeUser = sanitizeSegment(record.userId);
    const userDir = path.join(ENV.PATHS.TEMP_FILES_DIR, safeUser);
    fs.mkdirSync(userDir, { recursive: true });
    finalCachePath = path.join(userDir, `${record.id}_${sanitizeSegment(record.fileName)}`);
    tempPartPath = `${finalCachePath}.${Date.now()}.part`;
    cacheStream = fs.createWriteStream(tempPartPath);
    cacheStream.on('error', () => {
      cacheStream = null;
    });
  } catch {
    cacheStream = null;
    tempPartPath = null;
    finalCachePath = null;
  }

  try {
    for (let startIdx = 0; startIdx < expectedTotal; startIdx += READ_BATCH_CHUNKS) {
      if (res.writableEnded || res.destroyed) {
        throw new Error('Client déconnecté pendant le téléchargement PDF.');
      }

      const endIdx = Math.min(expectedTotal, startIdx + READ_BATCH_CHUNKS);
      const rows = await CloudflareD1.query<BlobChunkRow>(
        `SELECT chunk_index, total_chunks, data_base64
         FROM wapier_file_blobs
         WHERE file_id = ? AND user_id = ? AND chunk_index >= ? AND chunk_index < ?
         ORDER BY chunk_index ASC;`,
        [record.id, record.userId, startIdx, endIdx],
      );

      if (rows.length < endIdx - startIdx) {
        throw new Error(`Morceaux manquants dans D1 (${startIdx}-${endIdx})`);
      }

      for (const row of rows) {
        const chunkBuf = Buffer.from(row.data_base64, 'base64');
        if (!headersSent) {
          if (!isValidPdfBuffer(chunkBuf)) {
            if (cacheStream) cacheStream.destroy();
            if (tempPartPath && fs.existsSync(tempPartPath)) {
              try {
                fs.unlinkSync(tempPartPath);
              } catch {}
            }
            return false;
          }
          res.status(200);
          res.setHeader('Content-Type', 'application/pdf');
          if (record.sizeBytes > 0) {
            res.setHeader('Content-Length', String(record.sizeBytes));
          }
          res.setHeader('Content-Disposition', `inline; filename="${safeFileName}"`);
          res.setHeader('Cache-Control', 'private, max-age=3600');
          res.setHeader('X-Wapier-Blob-Source', 'cloudflare-d1');
          headersSent = true;
        }

        if (cacheStream) {
          cacheStream.write(chunkBuf);
        }

        if (!res.write(chunkBuf)) {
          await new Promise<void>((resolve) => {
            res.once('drain', resolve);
          });
        }
      }
    }

    res.end();

    if (cacheStream && tempPartPath && finalCachePath) {
      await new Promise<void>((resolve) => {
        cacheStream!.end(() => resolve());
      });
      try {
        fs.renameSync(tempPartPath, finalCachePath);
        record.tempPath = finalCachePath;
      } catch {}
    }

    return true;
  } catch (err) {
    if (cacheStream) {
      try {
        cacheStream.destroy();
      } catch {}
    }
    if (tempPartPath && fs.existsSync(tempPartPath)) {
      try {
        fs.unlinkSync(tempPartPath);
      } catch {}
    }
    if (headersSent && !res.writableEnded) {
      res.destroy(err as Error);
      return true;
    }
    throw err;
  }
}
