import { BufferJSON, WAMessage, WAMessageKey } from '@whiskeysockets/baileys';
import fs from 'fs';
import path from 'path';
import { ENV } from '../../config/env';
import { MediaEnvelopeItem, SourceType, SyncDateFilter } from '../../types/models';
import { extractMediaMetadata, extractMessageTimestampMs } from './mediaExtractor';

export interface ChatHistoryAnchor {
  canonicalJid: string;
  oldestMsgKey: WAMessageKey;
  oldestTimestampMs: number;
}

/**
 * Index léger en mémoire + persistance disque des enveloppes PDF uniquement par utilisateur,
 * ainsi que de l'ancre du message le plus ancien connu par conversation (pour `fetchMessageHistory`).
 * Zéro octet binaire n'est téléchargé à l'indexation : seuls les fichiers PDF compris dans
 * la plage [Date X -> Date Y / Maintenant] choisie par l'utilisateur seront téléchargés.
 */
class UserMediaEnvelopeIndex {
  private cacheByUser = new Map<string, Map<string, MediaEnvelopeItem>>();
  private anchorsByUser = new Map<string, Map<string, ChatHistoryAnchor>>();

  private getIndexFilePath(userId: string): string {
    const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(ENV.PATHS.SESSIONS_DIR, safeId);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return path.join(dir, 'media-index.json');
  }

  private getAnchorsFilePath(userId: string): string {
    const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(ENV.PATHS.SESSIONS_DIR, safeId);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return path.join(dir, 'chat-anchors.json');
  }

  private ensureAnchorsLoaded(userId: string): Map<string, ChatHistoryAnchor> {
    const existing = this.anchorsByUser.get(userId);
    if (existing) return existing;

    const map = new Map<string, ChatHistoryAnchor>();
    const filePath = this.getAnchorsFilePath(userId);
    if (fs.existsSync(filePath)) {
      try {
        const items = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ChatHistoryAnchor[];
        for (const item of items) {
          if (item?.canonicalJid && item?.oldestMsgKey?.id && item?.oldestMsgKey?.remoteJid) {
            map.set(item.canonicalJid, item);
          }
        }
      } catch (_) {}
    }
    this.anchorsByUser.set(userId, map);
    return map;
  }

  public recordChatAnchor(userId: string, canonicalJid: string, rawMsg: WAMessage): void {
    if (!canonicalJid || !rawMsg?.key?.id || !rawMsg?.key?.remoteJid) return;
    const ts = extractMessageTimestampMs(rawMsg);
    if (!Number.isFinite(ts) || ts <= 0) return;

    const map = this.ensureAnchorsLoaded(userId);
    const prev = map.get(canonicalJid);
    if (!prev || ts < prev.oldestTimestampMs) {
      map.set(canonicalJid, {
        canonicalJid,
        oldestMsgKey: {
          remoteJid: rawMsg.key.remoteJid,
          fromMe: Boolean(rawMsg.key.fromMe),
          id: rawMsg.key.id,
          ...(rawMsg.key.participant ? { participant: rawMsg.key.participant } : {}),
        },
        oldestTimestampMs: ts,
      });
    }
  }

  public getChatAnchor(userId: string, canonicalJid: string): ChatHistoryAnchor | null {
    const map = this.ensureAnchorsLoaded(userId);
    const direct = map.get(canonicalJid);
    if (direct) return direct;

    // Repli sur le PDF le plus ancien déjà indexé pour cette conversation
    const mediaMap = this.ensureLoaded(userId);
    let oldestEnv: MediaEnvelopeItem | null = null;
    for (const item of mediaMap.values()) {
      if (item.jid !== canonicalJid) continue;
      if (!oldestEnv || item.timestampMs < oldestEnv.timestampMs) {
        oldestEnv = item;
      }
    }
    if (!oldestEnv) return null;
    try {
      const parsed = this.deserializeRawMessage(oldestEnv);
      if (parsed?.key?.id && parsed?.key?.remoteJid) {
        return {
          canonicalJid,
          oldestMsgKey: {
            remoteJid: parsed.key.remoteJid,
            fromMe: Boolean(parsed.key.fromMe),
            id: parsed.key.id,
            ...(parsed.key.participant ? { participant: parsed.key.participant } : {}),
          },
          oldestTimestampMs: oldestEnv.timestampMs,
        };
      }
    } catch (_) {}
    return null;
  }

  private ensureLoaded(userId: string): Map<string, MediaEnvelopeItem> {
    const existing = this.cacheByUser.get(userId);
    if (existing) return existing;

    const map = new Map<string, MediaEnvelopeItem>();
    const filePath = this.getIndexFilePath(userId);
    if (fs.existsSync(filePath)) {
      try {
        const items = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Array<
          MediaEnvelopeItem & { isImage?: boolean }
        >;
        for (const item of items) {
          // Prise en charge stricte des PDF uniquement (filtre aussi d'éventuelles anciennes entrées)
          if (item.isPdf && !item.isImage && item.mimeType === 'application/pdf') {
            let preDownloadHash = item.preDownloadHash || null;
            if (!preDownloadHash && item.rawMessageJson) {
              try {
                const parsedMsg = JSON.parse(item.rawMessageJson, BufferJSON.reviver) as WAMessage;
                preDownloadHash = extractMediaMetadata(parsedMsg)?.preDownloadHash || null;
              } catch (_) {}
            }
            map.set(item.messageId, {
              messageId: item.messageId,
              jid: item.jid,
              sourceName: item.sourceName,
              sourceType: item.sourceType,
              timestampMs: item.timestampMs,
              originalFileName: item.originalFileName,
              caption: item.caption,
              mimeType: 'application/pdf',
              isPdf: true,
              preDownloadHash,
              rawMessageJson: item.rawMessageJson,
            });
          }
        }
      } catch (_) {}
    }

    this.cacheByUser.set(userId, map);
    return map;
  }

  public saveToDisk(userId: string): void {
    const map = this.cacheByUser.get(userId);
    if (map) {
      try {
        const items = Array.from(map.values());
        fs.writeFileSync(this.getIndexFilePath(userId), JSON.stringify(items), 'utf-8');
      } catch (_) {}
    }
    const anchors = this.anchorsByUser.get(userId);
    if (anchors && anchors.size > 0) {
      try {
        fs.writeFileSync(
          this.getAnchorsFilePath(userId),
          JSON.stringify(Array.from(anchors.values())),
          'utf-8',
        );
      } catch (_) {}
    }
  }

  public indexMessageIfMedia(
    userId: string,
    rawMsg: WAMessage,
    canonicalJid: string,
    resolvedSourceName: string,
    sourceType: SourceType,
  ): MediaEnvelopeItem | null {
    const messageId = rawMsg.key?.id;
    if (!canonicalJid || !messageId || canonicalJid === 'status@broadcast') return null;

    const meta = extractMediaMetadata(rawMsg);
    if (!meta) return null;

    const userMap = this.ensureLoaded(userId);
    const existing = userMap.get(messageId);
    if (existing) {
      // Mettre à jour le JID canonique / nom propre si mieux résolu ultérieurement
      if (existing.jid !== canonicalJid) {
        existing.jid = canonicalJid;
      }
      if (resolvedSourceName && (!existing.sourceName || /^\+?\d+$/.test(existing.sourceName))) {
        existing.sourceName = resolvedSourceName;
      }
      return existing;
    }

    const item: MediaEnvelopeItem = {
      messageId,
      jid: canonicalJid,
      sourceName: resolvedSourceName,
      sourceType,
      timestampMs: extractMessageTimestampMs(rawMsg),
      originalFileName: meta.originalFileName,
      caption: meta.caption,
      mimeType: 'application/pdf',
      isPdf: true,
      preDownloadHash: meta.preDownloadHash,
      // Conserver le message brut intact (clé @lid incluse) pour `sock.updateMediaMessage`
      rawMessageJson: JSON.stringify(rawMsg, BufferJSON.replacer),
    };

    userMap.set(messageId, item);
    return item;
  }

  public updateRawMessage(userId: string, messageId: string, refreshedMsg: WAMessage): void {
    const map = this.ensureLoaded(userId);
    const item = map.get(messageId);
    if (!item) return;
    item.rawMessageJson = JSON.stringify(refreshedMsg, BufferJSON.replacer);
    this.saveToDisk(userId);
  }

  public deserializeRawMessage(item: MediaEnvelopeItem): WAMessage {
    return JSON.parse(item.rawMessageJson, BufferJSON.reviver) as WAMessage;
  }

  public getCountsByJid(userId: string): Map<string, number> {
    const map = this.ensureLoaded(userId);
    const counts = new Map<string, number>();
    for (const item of map.values()) {
      counts.set(item.jid, (counts.get(item.jid) || 0) + 1);
    }
    return counts;
  }

  public getIndexStats(userId: string): { total: number; contacts: number; groups: number } {
    const map = this.ensureLoaded(userId);
    let contacts = 0;
    let groups = 0;
    for (const item of map.values()) {
      if (item.jid.endsWith('@g.us')) {
        groups += 1;
      } else {
        contacts += 1;
      }
    }
    return { total: map.size, contacts, groups };
  }

  /**
   * Filtre instantanément (O(N) en RAM) les fichiers PDF correspondant aux sources cochées
   * et à la période choisie ("Du X au Y" ou "Du X à maintenant"), triés du plus récent au plus ancien.
   */
  public filterBySourcesAndDates(
    userId: string,
    activeJids: Set<string>,
    filter: SyncDateFilter,
  ): MediaEnvelopeItem[] {
    const map = this.ensureLoaded(userId);
    const upperBound = filter.endDateMs !== null ? filter.endDateMs : Number.MAX_SAFE_INTEGER;

    const matched: MediaEnvelopeItem[] = [];
    for (const item of map.values()) {
      if (!item.isPdf) continue;
      if (!activeJids.has(item.jid)) continue;
      if (item.timestampMs < filter.startDateMs) continue;
      if (item.timestampMs > upperBound) continue;
      matched.push(item);
    }

    // Plus récents d'abord pour un affichage rapide sur mobile
    matched.sort((a, b) => b.timestampMs - a.timestampMs);
    return matched;
  }

  public clearUserIndex(userId: string): void {
    this.cacheByUser.delete(userId);
    this.anchorsByUser.delete(userId);
    for (const filePath of [this.getIndexFilePath(userId), this.getAnchorsFilePath(userId)]) {
      if (fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch (_) {}
      }
    }
  }
}

export const MediaIndex = new UserMediaEnvelopeIndex();
