import { Boom } from '@hapi/boom';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
  WAMessage,
  WASocket,
} from '@whiskeysockets/baileys';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';

import { ENV } from '../../config/env';
import {
  MediaEnvelopeItem,
  SortingFeedItem,
  SourceType,
  SyncDateFilter,
  SyncProgress,
  WhatsAppStatus,
} from '../../types/models';
import { classifyWhatsAppDocument, slugifyText } from '../ai/classifier';
import { CloudflareD1 } from '../db/cloudflareD1';
import { Store } from '../db/store';
import { cachePdfExtractedText, extractFullPdfTextFromBuffer } from '../study/studyService';
import {
  hasStoredD1Auth,
  listUsersWithStoredD1Auth,
  useD1AuthState,
  wipeD1AuthState,
} from './d1AuthState';
import { downloadMediaBufferSafe } from './mediaExtractor';
import { MediaIndex } from './mediaIndex';

interface UserRuntimeSession {
  sock: WASocket | null;
  status: WhatsAppStatus;
  phoneNumber: string | null;
  pairingCode: string | null;
  qrCode: string | null;
  qrDataUrl: string | null;
  qrUpdatedAtMs: number | null;
  lastError: string | null;
  selfJid: string | null;
  contactNames: Map<string, string>;
  reconnectTimer: NodeJS.Timeout | null;
  progress: SyncProgress;
}

type AuthStartMode = 'restore' | 'qr' | 'pairing';

const SYNC_CONCURRENCY = 2;

let cachedWaVersion: { version: [number, number, number]; fetchedAt: number } | null = null;

async function getLatestWaVersion(): Promise<[number, number, number] | undefined> {
  const now = Date.now();
  if (cachedWaVersion && now - cachedWaVersion.fetchedAt < 60 * 60 * 1000) {
    return cachedWaVersion.version;
  }
  try {
    const res = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('wa_version_timeout')), 4500),
      ),
    ]);
    if (res?.version && res.version.length === 3) {
      cachedWaVersion = { version: res.version, fetchedAt: now };
      return res.version;
    }
  } catch (err) {
    console.warn('[WhatsApp] Fallback version Baileys par défaut :', (err as Error).message);
  }
  return cachedWaVersion?.version;
}

async function renderQrDataUrl(rawQr: string): Promise<string> {
  return QRCode.toDataURL(rawQr, {
    width: 340,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#0F3D2E',
      light: '#FFFFFF',
    },
  });
}

class WhatsAppSessionManager {
  private sessions = new Map<string, UserRuntimeSession>();
  private inFlightLocks = new Set<string>();
  private pendingD1RestoreChecks = new Set<string>();

  private getOrCreateRuntime(userId: string): UserRuntimeSession {
    let runtime = this.sessions.get(userId);
    if (!runtime) {
      const saved = Store.getUserSettings(userId);
      runtime = {
        sock: null,
        status: 'disconnected',
        phoneNumber: saved.waPhone,
        pairingCode: null,
        qrCode: null,
        qrDataUrl: null,
        qrUpdatedAtMs: null,
        lastError: null,
        selfJid: null,
        contactNames: new Map(),
        reconnectTimer: null,
        progress: {
          isRunning: false,
          processed: 0,
          total: 0,
          classified: 0,
          ignored: 0,
          skipped: 0,
          failed: 0,
          lastFileTitle: null,
          mode: saved.liveMode ? 'live_from_date' : 'idle',
          stage: 'idle',
          startedAtMs: null,
          completedAtMs: null,
          selectedSources: [],
          items: [],
        },
      };
      this.sessions.set(userId, runtime);
    }
    return runtime;
  }

  private getSessionFolder(userId: string): string {
    const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(ENV.PATHS.SESSIONS_DIR, safeId, 'baileys_auth');
  }

  private getUserTempFolder(userId: string): string {
    const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(ENV.PATHS.TEMP_FILES_DIR, safeId);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  /**
   * Nettoie le numéro de téléphone au format strict exigé par Baileys v7 :
   * chiffres uniquement avec indicatif pays (sans '+', espaces ni tirets).
   */
  public sanitizePhoneNumber(rawPhone: string): string {
    return (rawPhone || '').replace(/\D/g, '');
  }

  /**
   * Reconnecte automatiquement au démarrage tous les utilisateurs dont la session WhatsApp
   * est sauvegardée dans Cloudflare D1.
   */
  public async restorePersistedSessions(): Promise<void> {
    const userIds = await listUsersWithStoredD1Auth();
    if (userIds.length === 0) return;
    console.log(`[WhatsApp/D1Auth] Restauration automatique de ${userIds.length} session(s)...`);
    for (const userId of userIds) {
      const runtime = this.getOrCreateRuntime(userId);
      if (runtime.status === 'disconnected' && !runtime.sock) {
        void this.startSocket(userId, 'restore', null).catch((err) => {
          console.warn(`[WhatsApp/Restore/${userId}]`, (err as Error).message);
        });
      }
    }
  }

  public getStatus(userId: string) {
    const runtime = this.getOrCreateRuntime(userId);
    const saved = Store.getUserSettings(userId);

    // Si des clés existent sur disque ou dans Cloudflare D1 mais que la session n'est pas encore relancée
    const authDir = this.getSessionFolder(userId);
    if (runtime.status === 'disconnected' && !runtime.sock) {
      if (fs.existsSync(path.join(authDir, 'creds.json'))) {
        void this.startSocket(userId, 'restore', null).catch(() => {});
      } else if (CloudflareD1.isConfigured() && !this.pendingD1RestoreChecks.has(userId)) {
        this.pendingD1RestoreChecks.add(userId);
        void hasStoredD1Auth(userId)
          .then((exists) => {
            if (exists && runtime.status === 'disconnected' && !runtime.sock) {
              void this.startSocket(userId, 'restore', null).catch(() => {});
            }
          })
          .finally(() => {
            setTimeout(() => this.pendingD1RestoreChecks.delete(userId), 30000);
          });
      }
    }

    return {
      status: runtime.status,
      phoneNumber: runtime.phoneNumber,
      pairingCode: runtime.pairingCode,
      qrCode: runtime.qrCode,
      qrDataUrl: runtime.qrDataUrl,
      qrUpdatedAtMs: runtime.qrUpdatedAtMs,
      lastError: runtime.lastError,
      progress: runtime.progress,
      activeFilter: saved.filter,
      pendingDownloadsCount: Store.listPendingDownloads(userId).length,
    };
  }

  /**
   * Démarre une liaison par QR Code (méthode la plus fiable et rapide) et renvoie
   * la chaîne QR + une image PNG Data URL prête à afficher sur mobile et web.
   */
  public async requestQrCode(
    userId: string,
  ): Promise<{ qrCode: string | null; qrDataUrl: string | null; status: WhatsAppStatus }> {
    await this.disconnect(userId, true);

    const runtime = this.getOrCreateRuntime(userId);
    runtime.pairingCode = null;
    runtime.qrCode = null;
    runtime.qrDataUrl = null;
    runtime.qrUpdatedAtMs = null;
    runtime.lastError = null;

    const result = await this.startSocket(userId, 'qr', null);
    return {
      qrCode: result === 'CONNECTED' ? null : runtime.qrCode,
      qrDataUrl: result === 'CONNECTED' ? null : runtime.qrDataUrl,
      status: runtime.status,
    };
  }

  /**
   * Démarre une liaison par numéro et renvoie le code à 8 caractères dès qu'il est généré.
   */
  public async requestPairingCode(userId: string, rawPhone: string): Promise<string> {
    const digits = this.sanitizePhoneNumber(rawPhone);
    if (digits.length < 8 || digits.length > 15) {
      throw new Error(
        'Numéro invalide. Entrez le numéro complet avec indicatif pays (ex: 22670000000).',
      );
    }

    // Réinitialiser proprement toute ancienne session avant un nouvel appairage
    await this.disconnect(userId, true);

    await Store.upsertUserPhone(userId, digits);
    const runtime = this.getOrCreateRuntime(userId);
    runtime.phoneNumber = digits;
    runtime.pairingCode = null;
    runtime.qrCode = null;
    runtime.qrDataUrl = null;
    runtime.qrUpdatedAtMs = null;
    runtime.lastError = null;

    return await this.startSocket(userId, 'pairing', digits);
  }

  private async startSocket(
    userId: string,
    mode: AuthStartMode,
    phoneForPairing: string | null,
  ): Promise<string> {
    const runtime = this.getOrCreateRuntime(userId);
    if (runtime.reconnectTimer) {
      clearTimeout(runtime.reconnectTimer);
      runtime.reconnectTimer = null;
    }

    if (runtime.sock) {
      try {
        runtime.sock.ev.removeAllListeners('connection.update');
        runtime.sock.end(undefined);
      } catch (_) {}
      runtime.sock = null;
    }

    const authDir = this.getSessionFolder(userId);
    fs.mkdirSync(authDir, { recursive: true });

    const [{ state, saveCreds }, waVersion] = await Promise.all([
      CloudflareD1.isConfigured() ? useD1AuthState(userId) : useMultiFileAuthState(authDir),
      getLatestWaVersion(),
    ]);

    runtime.status = mode === 'restore' ? 'connecting' : 'pairing';

    const sock = makeWASocket({
      ...(waVersion ? { version: waVersion } : {}),
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: true,
      connectTimeoutMs: 30_000,
    });

    runtime.sock = sock;
    sock.ev.on('creds.update', saveCreds);

    // Résolution des noms de contacts et conversations
    sock.ev.on('contacts.upsert', (contacts) => {
      for (const c of contacts) {
        if (!c.id || c.id.endsWith('@lid') || c.id === 'status@broadcast') continue;
        const normJid = jidNormalizedUser(c.id);
        const label = (c.name || c.notify || c.verifiedName || '').trim();
        if (label) {
          runtime.contactNames.set(normJid, label);
        }
        if (!normJid.endsWith('@g.us')) {
          Store.upsertDiscoveredSource(userId, normJid, label, 'contact', false);
        }
      }
    });

    sock.ev.on('contacts.update', (updates) => {
      for (const c of updates) {
        if (!c.id || c.id.endsWith('@lid') || c.id === 'status@broadcast') continue;
        const normJid = jidNormalizedUser(c.id);
        const label = (c.name || c.notify || c.verifiedName || '').trim();
        if (label) {
          runtime.contactNames.set(normJid, label);
          if (!normJid.endsWith('@g.us')) {
            Store.upsertDiscoveredSource(userId, normJid, label, 'contact', false);
          }
        }
      }
    });

    sock.ev.on('chats.upsert', (chats) => {
      for (const chat of chats || []) {
        if (!chat.id || chat.id.endsWith('@lid') || chat.id === 'status@broadcast') continue;
        const normJid = jidNormalizedUser(chat.id);
        const isGroup = normJid.endsWith('@g.us');
        const name = (chat.name || runtime.contactNames.get(normJid) || '').trim();
        if (name) {
          runtime.contactNames.set(normJid, name);
        }
        Store.upsertDiscoveredSource(userId, normJid, name, isGroup ? 'group' : 'contact', false);
      }
    });

    sock.ev.on('chats.update', (updates) => {
      for (const chat of updates || []) {
        if (!chat.id || chat.id.endsWith('@lid') || chat.id === 'status@broadcast') continue;
        const normJid = jidNormalizedUser(chat.id);
        if (chat.name) {
          const isGroup = normJid.endsWith('@g.us');
          runtime.contactNames.set(normJid, chat.name.trim());
          Store.upsertDiscoveredSource(
            userId,
            normJid,
            chat.name.trim(),
            isGroup ? 'group' : 'contact',
            false,
          );
        }
      }
    });

    // Indexation légère de l'historique (0 Mo téléchargé ici)
    sock.ev.on('messaging-history.set', ({ messages, chats, contacts }) => {
      for (const c of contacts || []) {
        if (!c.id || c.id.endsWith('@lid') || c.id === 'status@broadcast') continue;
        const normJid = jidNormalizedUser(c.id);
        const label = (c.name || c.notify || '').trim();
        if (label) {
          runtime.contactNames.set(normJid, label);
        }
      }
      for (const chat of chats || []) {
        if (!chat.id || chat.id.endsWith('@lid') || chat.id === 'status@broadcast') continue;
        const normJid = jidNormalizedUser(chat.id);
        const name = (chat.name || runtime.contactNames.get(normJid) || '').trim();
        const type: SourceType = normJid.endsWith('@g.us') ? 'group' : 'contact';
        Store.upsertDiscoveredSource(userId, normJid, name, type, false);
      }
      for (const msg of messages || []) {
        this.indexIncomingMessage(userId, runtime, msg, false);
      }
      MediaIndex.saveToDisk(userId);
    });

    // Messages reçus en direct
    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const msg of messages || []) {
        this.indexIncomingMessage(userId, runtime, msg, true);
      }
      MediaIndex.saveToDisk(userId);
    });

    return await new Promise<string>((resolve, reject) => {
      let pairingRequested = false;
      let settled = false;

      const finishResolve = (val: string) => {
        if (!settled) {
          settled = true;
          if (handshakeTimeout) clearTimeout(handshakeTimeout);
          if (backupTimer) clearTimeout(backupTimer);
          resolve(val);
        }
      };

      const finishReject = (err: Error) => {
        if (!settled) {
          settled = true;
          if (handshakeTimeout) clearTimeout(handshakeTimeout);
          if (backupTimer) clearTimeout(backupTimer);
          reject(err);
        }
      };

      const handshakeTimeout =
        mode !== 'restore'
          ? setTimeout(() => {
              finishReject(
                new Error(
                  mode === 'qr'
                    ? 'Délai dépassé pour obtenir le QR Code WhatsApp. Réessayez.'
                    : 'Délai dépassé lors de la demande du code WhatsApp. Essayez plutôt le QR Code.',
                ),
              );
            }, 22_000)
          : null;

      const triggerPairing = async () => {
        if (pairingRequested || settled || mode !== 'pairing' || !phoneForPairing) return;
        pairingRequested = true;
        try {
          const rawCode = await sock.requestPairingCode(phoneForPairing);
          const formatted =
            rawCode.length === 8 ? `${rawCode.slice(0, 4)}-${rawCode.slice(4)}` : rawCode;
          runtime.pairingCode = formatted;
          runtime.status = 'pairing';
          finishResolve(formatted);
        } catch (err) {
          const msg = (err as Error)?.message || 'Échec de la demande de code';
          runtime.lastError = msg;
          finishReject(new Error(`WhatsApp a refusé la demande de code : ${msg}`));
        }
      };

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        // Mode QR Code : Baileys émet une nouvelle chaîne `qr` toutes les ~20s jusqu'au scan
        if (qr && mode === 'qr') {
          try {
            const dataUrl = await renderQrDataUrl(qr);
            runtime.qrCode = qr;
            runtime.qrDataUrl = dataUrl;
            runtime.qrUpdatedAtMs = Date.now();
            runtime.status = 'pairing';
            runtime.lastError = null;
            finishResolve(qr);
          } catch (err) {
            runtime.lastError = (err as Error).message;
            finishReject(new Error('Impossible de générer l’image QR Code.'));
          }
        }

        // Mode Code à 8 chiffres : déclenchement dès que le handshake Noise est prêt (`qr`)
        if (
          mode === 'pairing' &&
          phoneForPairing &&
          !sock.authState.creds.registered &&
          !pairingRequested &&
          Boolean(qr)
        ) {
          setTimeout(() => {
            void triggerPairing();
          }, 300);
        }

        if (connection === 'open') {
          runtime.status = 'connected';
          runtime.pairingCode = null;
          runtime.qrCode = null;
          runtime.qrDataUrl = null;
          runtime.qrUpdatedAtMs = null;
          runtime.lastError = null;

          if (sock.user?.id) {
            runtime.selfJid = jidNormalizedUser(sock.user.id);
            const detectedDigits = runtime.selfJid.split('@')[0].replace(/\D/g, '');
            if (detectedDigits.length >= 8) {
              runtime.phoneNumber = detectedDigits;
              await Store.upsertUserPhone(userId, detectedDigits);
            }
            Store.upsertDiscoveredSource(
              userId,
              runtime.selfJid,
              'Mes messages personnels (Moi-même)',
              'self',
              true,
            );
          }

          await this.refreshGroups(userId, sock);
          finishResolve('CONNECTED');
        } else if (connection === 'close') {
          const statusCode = new Boom(lastDisconnect?.error as Error)?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;
          const restartRequired = statusCode === DisconnectReason.restartRequired;
          const hasAuthIdentity = Boolean(sock.authState.creds.registered || sock.authState.creds.me?.id);

          if (loggedOut) {
            runtime.status = 'disconnected';
            runtime.pairingCode = null;
            runtime.qrCode = null;
            runtime.qrDataUrl = null;
            runtime.qrUpdatedAtMs = null;
            await this.wipeAuthFiles(userId);
          } else if (restartRequired || hasAuthIdentity) {
            // Après un scan QR ou validation de code, WhatsApp exige un redémarrage rapide (515)
            runtime.status = 'connecting';
            runtime.pairingCode = null;
            runtime.qrCode = null;
            runtime.qrDataUrl = null;
            const delayMs = restartRequired ? 500 : 3500;
            runtime.reconnectTimer = setTimeout(() => {
              void this.startSocket(userId, 'restore', null).catch(() => {});
            }, delayMs);
          } else {
            runtime.status = 'disconnected';
            runtime.qrCode = null;
            runtime.qrDataUrl = null;
          }

          if (!settled && mode !== 'restore') {
            const errDetail =
              (lastDisconnect?.error as Error)?.message || `Code ${statusCode || 'inconnu'}`;
            finishReject(
              new Error(`Connexion au serveur WhatsApp interrompue (${errDetail}). Réessayez.`),
            );
          }
        }
      });

      // Déclencheur de secours uniquement pour le mode code à 8 chiffres
      const backupTimer =
        mode === 'pairing' && phoneForPairing
          ? setTimeout(() => {
              if (!pairingRequested && !settled && !sock.authState.creds.registered) {
                void triggerPairing();
              }
            }, 3500)
          : null;
    });
  }

  public async refreshGroups(userId: string, sockOverride?: WASocket): Promise<void> {
    const runtime = this.getOrCreateRuntime(userId);
    const sock = sockOverride || runtime.sock;
    if (!sock || runtime.status !== 'connected') return;

    try {
      const groups = await sock.groupFetchAllParticipating();
      for (const [jid, meta] of Object.entries(groups)) {
        if (meta.subject) {
          runtime.contactNames.set(jid, meta.subject);
          Store.upsertDiscoveredSource(userId, jid, meta.subject, 'group', false);
        }
      }
    } catch (err) {
      console.warn('[WhatsApp/Groups] Avertissement récupération groupes :', (err as Error).message);
    }
  }

  private indexIncomingMessage(
    userId: string,
    runtime: UserRuntimeSession,
    msg: WAMessage,
    isLiveEvent: boolean,
  ): void {
    const rawJid = msg.key?.remoteJid;
    if (!rawJid || rawJid === 'status@broadcast' || rawJid.endsWith('@lid')) return;

    const jid = rawJid.endsWith('@g.us') ? rawJid : jidNormalizedUser(rawJid);
    const isSelf = Boolean(runtime.selfJid && jid === runtime.selfJid);
    const type: SourceType = isSelf ? 'self' : jid.endsWith('@g.us') ? 'group' : 'contact';

    const fallbackName = isSelf
      ? 'Mes messages personnels (Moi-même)'
      : msg.pushName || jid.split('@')[0];
    const resolvedName = runtime.contactNames.get(jid) || fallbackName;

    if (type !== 'group') {
      Store.upsertDiscoveredSource(userId, jid, resolvedName, type, isSelf);
    }

    const normalizedMsg: WAMessage = {
      ...msg,
      key: { ...msg.key, remoteJid: jid },
    };

    const indexed = MediaIndex.indexMessageIfMedia(userId, normalizedMsg, resolvedName, type);
    if (!indexed || !isLiveEvent) return;

    const settings = Store.getUserSettings(userId);
    const activeJids = Store.getActiveJids(userId);
    if (
      settings.liveMode &&
      settings.filter &&
      activeJids.has(jid) &&
      indexed.timestampMs >= settings.filter.startDateMs
    ) {
      void this.processSingleEnvelope(userId, runtime, indexed);
    }
  }

  public previewSyncCount(userId: string, filter: SyncDateFilter): number {
    const activeJids = Store.getActiveJids(userId);
    return MediaIndex.filterBySourcesAndDates(userId, activeJids, filter).length;
  }

  public async startTargetedSync(userId: string, filter: SyncDateFilter): Promise<{ queued: number }> {
    const runtime = this.getOrCreateRuntime(userId);
    if (!runtime.sock || runtime.status !== 'connected') {
      throw new Error("WhatsApp n'est pas encore connecté.");
    }

    await Store.saveUserDateFilter(userId, filter);
    const activeJids = Store.getActiveJids(userId);
    if (activeJids.size === 0) {
      throw new Error('Sélectionnez au moins un groupe ou un contact à trier.');
    }

    const allSources = Store.listSources(userId);
    const selectedSources = allSources
      .filter((s) => s.isActive)
      .map((s) => s.name);

    const envelopes = MediaIndex.filterBySourcesAndDates(userId, activeJids, filter);
    const initialItems: SortingFeedItem[] = envelopes.slice(0, 80).map((env) => ({
      id: env.messageId,
      fileName: env.originalFileName,
      cleanTitle: env.originalFileName.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' '),
      sourceName: env.sourceName,
      folderName: null,
      docType: null,
      status: 'queued',
      reason: null,
      sentAtMs: env.timestampMs,
      sortedAtMs: null,
    }));

    const itemById = new Map<string, SortingFeedItem>();
    for (const item of initialItems) {
      itemById.set(item.id, item);
    }

    runtime.progress = {
      isRunning: envelopes.length > 0,
      processed: 0,
      total: envelopes.length,
      classified: 0,
      ignored: 0,
      skipped: 0,
      failed: 0,
      lastFileTitle: null,
      mode: filter.endDateMs === null ? 'live_from_date' : 'range_fixed',
      stage: envelopes.length > 0 ? 'preparing' : 'done',
      startedAtMs: Date.now(),
      completedAtMs: envelopes.length > 0 ? null : Date.now(),
      selectedSources,
      items: initialItems,
    };

    if (envelopes.length === 0) {
      return { queued: 0 };
    }

    void (async () => {
      let cursor = 0;
      const workerCount = Math.min(SYNC_CONCURRENCY, Math.max(1, envelopes.length));

      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < envelopes.length) {
            if (runtime.status !== 'connected' || !runtime.sock) break;
            const currentIdx = cursor++;
            const env = envelopes[currentIdx];
            const feedItem = itemById.get(env.messageId);
            try {
              await this.processSingleEnvelope(userId, runtime, env, feedItem);
            } catch (err) {
              const errMsg = (err as Error).message || 'Erreur lors du tri';
              console.warn('[WhatsApp/Sync] Erreur traitement PDF :', errMsg);
              if (feedItem) {
                feedItem.status = 'error';
                feedItem.reason = errMsg;
                feedItem.sortedAtMs = Date.now();
              }
              runtime.progress.failed = (runtime.progress.failed || 0) + 1;
            } finally {
              runtime.progress.processed += 1;
            }
          }
        }),
      );

      runtime.progress.stage = 'saving';
      await Store.flushAllPendingToD1();
      runtime.progress.stage = 'done';
      runtime.progress.completedAtMs = Date.now();
      runtime.progress.isRunning = false;
    })();

    return { queued: envelopes.length };
  }

  public startReclassifyExisting(userId: string): { total: number } {
    const runtime = this.getOrCreateRuntime(userId);
    const pdfFiles = Store.listUserFiles(userId).filter(
      (f) => f.mimeType.toLowerCase().includes('pdf') || f.fileName.toLowerCase().endsWith('.pdf'),
    );

    const uniqueSources = Array.from(new Set(pdfFiles.map((f) => f.sourceName).filter(Boolean)));
    const feedItems: SortingFeedItem[] = pdfFiles.slice(0, 80).map((f) => ({
      id: f.id,
      fileName: f.fileName,
      cleanTitle: f.cleanTitle || f.fileName,
      sourceName: f.sourceName || 'WhatsApp',
      folderName: f.folderName,
      previousFolderName: f.folderName,
      docType: f.docType,
      status: 'queued',
      reason: null,
      sentAtMs: f.receivedAtMs,
      sortedAtMs: null,
      sizeBytes: f.sizeBytes,
    }));

    const itemById = new Map<string, SortingFeedItem>();
    for (const item of feedItems) itemById.set(item.id, item);

    runtime.progress = {
      isRunning: pdfFiles.length > 0,
      processed: 0,
      total: pdfFiles.length,
      classified: 0,
      ignored: 0,
      skipped: 0,
      failed: 0,
      lastFileTitle: null,
      mode: 'reclassify',
      stage: pdfFiles.length > 0 ? 'analyzing' : 'done',
      startedAtMs: Date.now(),
      completedAtMs: pdfFiles.length > 0 ? null : Date.now(),
      selectedSources: uniqueSources.slice(0, 12),
      items: feedItems,
    };

    if (pdfFiles.length === 0) {
      return { total: 0 };
    }

    void (async () => {
      for (const item of pdfFiles) {
        const feedItem = itemById.get(item.id);
        if (feedItem) feedItem.status = 'analyzing';
        runtime.progress.stage = 'analyzing';
        try {
          const hasDiskFile = Boolean(item.tempPath && fs.existsSync(item.tempPath));
          const buffer = hasDiskFile ? fs.readFileSync(item.tempPath) : Buffer.alloc(0);
          const classification = await classifyWhatsAppDocument({
            buffer,
            mimeType: 'application/pdf',
            isPdf: true,
            originalFileName: `${item.cleanTitle || item.fileName}.pdf`,
            caption: '',
            sourceName: item.sourceName,
            existingFolders: Store.listUserFolders(userId),
          });

          const now = Date.now();
          if (
            !classification.ignore &&
            classification.folderName &&
            (classification.folderName !== item.folderName || classification.docType !== item.docType)
          ) {
            await Store.updateFileClassification(userId, item.id, {
              folderName: classification.folderName,
              docType: classification.docType,
            });
            runtime.progress.classified += 1;
            runtime.progress.lastFileTitle = item.cleanTitle;
            if (feedItem) {
              feedItem.folderName = classification.folderName;
              feedItem.docType = classification.docType;
              feedItem.status = 'classified';
              feedItem.sortedAtMs = now;
            }
          } else {
            runtime.progress.skipped = (runtime.progress.skipped || 0) + 1;
            if (feedItem) {
              feedItem.folderName = item.folderName;
              feedItem.docType = item.docType;
              feedItem.status = 'skipped';
              feedItem.reason = 'Déjà dans le bon dossier';
              feedItem.sortedAtMs = now;
            }
          }
        } catch (err) {
          runtime.progress.failed = (runtime.progress.failed || 0) + 1;
          if (feedItem) {
            feedItem.status = 'error';
            feedItem.reason = (err as Error).message;
            feedItem.sortedAtMs = Date.now();
          }
        } finally {
          runtime.progress.processed += 1;
        }
      }

      runtime.progress.stage = 'done';
      runtime.progress.completedAtMs = Date.now();
      runtime.progress.isRunning = false;
    })();

    return { total: pdfFiles.length };
  }

  private async processSingleEnvelope(
    userId: string,
    runtime: UserRuntimeSession,
    env: MediaEnvelopeItem,
    feedItem?: SortingFeedItem,
  ): Promise<void> {
    if (!runtime.sock || !env.isPdf) return;

    if (Store.isAlreadyProcessed(userId, env.messageId, env.preDownloadHash || null)) {
      if (feedItem) {
        const existing = Store.listUserFiles(userId).find(
          (f) =>
            f.waMessageId === env.messageId ||
            (env.preDownloadHash && f.fileHash.includes(env.preDownloadHash)),
        );
        feedItem.status = 'skipped';
        feedItem.folderName = existing?.folderName || null;
        feedItem.docType = existing?.docType || null;
        if (existing?.cleanTitle) feedItem.cleanTitle = existing.cleanTitle;
        feedItem.reason = 'Déjà trié précédemment';
        feedItem.sortedAtMs = existing?.createdAtMs || Date.now();
      }
      runtime.progress.skipped = (runtime.progress.skipped || 0) + 1;
      return;
    }

    const lockKey = `${userId}:${env.preDownloadHash || env.messageId}`;
    if (this.inFlightLocks.has(lockKey)) {
      return;
    }
    this.inFlightLocks.add(lockKey);

    try {
      if (feedItem) feedItem.status = 'downloading';
      runtime.progress.stage = 'downloading';

      const rawMsg = MediaIndex.deserializeRawMessage(env);
      const buffer = await downloadMediaBufferSafe(rawMsg, runtime.sock);
      if (!buffer || buffer.length === 0) {
        if (feedItem) {
          feedItem.status = 'error';
          feedItem.reason = 'Média WhatsApp expiré ou indisponible';
          feedItem.sortedAtMs = Date.now();
        }
        runtime.progress.failed = (runtime.progress.failed || 0) + 1;
        return;
      }

      const md5Hash = crypto.createHash('md5').update(buffer).digest('hex');
      const combinedHash = env.preDownloadHash ? `${md5Hash}|${env.preDownloadHash}` : md5Hash;

      if (Store.isAlreadyProcessed(userId, env.messageId, combinedHash)) {
        Store.registerAdditionalHash(userId, combinedHash);
        if (feedItem) {
          const existing = Store.listUserFiles(userId).find((f) => f.fileHash.includes(md5Hash));
          feedItem.status = 'skipped';
          feedItem.folderName = existing?.folderName || null;
          feedItem.docType = existing?.docType || null;
          if (existing?.cleanTitle) feedItem.cleanTitle = existing.cleanTitle;
          feedItem.reason = 'Doublon déjà enregistré';
          feedItem.sortedAtMs = existing?.createdAtMs || Date.now();
        }
        runtime.progress.skipped = (runtime.progress.skipped || 0) + 1;
        return;
      }

      if (feedItem) {
        feedItem.status = 'analyzing';
        feedItem.sizeBytes = buffer.length;
      }
      runtime.progress.stage = 'analyzing';

      const existingFolders = Store.listUserFolders(userId);
      const result = await classifyWhatsAppDocument({
        buffer,
        mimeType: 'application/pdf',
        isPdf: true,
        originalFileName: env.originalFileName,
        caption: env.caption,
        sourceName: env.sourceName,
        existingFolders,
      });

      if (result.ignore) {
        await Store.markIgnored(userId, env.messageId, combinedHash, env.originalFileName, false);
        runtime.progress.ignored += 1;
        if (feedItem) {
          feedItem.status = 'ignored';
          feedItem.reason = result.reason || 'Document non pertinent ignoré';
          feedItem.sortedAtMs = Date.now();
        }
        return;
      }

      const dateIso = new Date(env.timestampMs).toISOString().split('T')[0];
      const finalFileName = `${dateIso}_${slugifyText(result.docType)}_${result.cleanTitle}.pdf`;

      const tempDir = this.getUserTempFolder(userId);
      const uniqueTempName = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}_${finalFileName}`;
      const tempPath = path.join(tempDir, uniqueTempName);

      fs.writeFileSync(tempPath, buffer);

      const savedFile = await Store.saveClassifiedFile(
        {
          userId,
          waMessageId: env.messageId,
          fileHash: combinedHash,
          folderName: result.folderName,
          docType: result.docType,
          cleanTitle: result.cleanTitle.replace(/_/g, ' '),
          fileName: finalFileName,
          mimeType: 'application/pdf',
          sizeBytes: buffer.length,
          sourceName: env.sourceName,
          tempPath,
          receivedAtMs: env.timestampMs,
        },
        { flushImmediate: false },
      );

      void extractFullPdfTextFromBuffer(buffer)
        .then((txt) => (txt ? cachePdfExtractedText(savedFile.id, userId, txt) : undefined))
        .catch(() => {});

      runtime.progress.classified += 1;
      runtime.progress.lastFileTitle = finalFileName;
      if (feedItem) {
        feedItem.status = 'classified';
        feedItem.cleanTitle = savedFile.cleanTitle;
        feedItem.folderName = savedFile.folderName;
        feedItem.docType = savedFile.docType;
        feedItem.sortedAtMs = savedFile.createdAtMs;
        feedItem.sizeBytes = savedFile.sizeBytes;
      }
    } finally {
      this.inFlightLocks.delete(lockKey);
    }
  }

  private async wipeAuthFiles(userId: string): Promise<void> {
    const authDir = this.getSessionFolder(userId);
    if (fs.existsSync(authDir)) {
      try {
        fs.rmSync(authDir, { recursive: true, force: true });
      } catch (_) {}
    }
    await wipeD1AuthState(userId);
  }

  public async disconnect(userId: string, clearIndex = false): Promise<void> {
    const runtime = this.sessions.get(userId);
    if (runtime) {
      if (runtime.reconnectTimer) {
        clearTimeout(runtime.reconnectTimer);
        runtime.reconnectTimer = null;
      }
      if (runtime.sock) {
        try {
          runtime.sock.ev.removeAllListeners('connection.update');
          if (runtime.sock.authState?.creds?.registered) {
            await Promise.race([
              runtime.sock.logout(),
              new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1500)),
            ]).catch(() => {});
          }
        } catch (_) {}
        try {
          runtime.sock.end(undefined);
        } catch (_) {}
      }
      runtime.sock = null;
      runtime.status = 'disconnected';
      runtime.pairingCode = null;
      runtime.qrCode = null;
      runtime.qrDataUrl = null;
      runtime.qrUpdatedAtMs = null;
    }
    await this.wipeAuthFiles(userId);
    if (clearIndex) {
      MediaIndex.clearUserIndex(userId);
    }
  }
}

export const SessionManager = new WhatsAppSessionManager();
