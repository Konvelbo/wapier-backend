import {
  AuthenticationCreds,
  AuthenticationState,
  BufferJSON,
  initAuthCreds,
  SignalDataTypeMap,
} from '@whiskeysockets/baileys';

import { CloudflareD1 } from '../db/cloudflareD1';

interface D1AuthRow {
  key_id: string;
  value_json: string;
}

interface D1AuthUserRow {
  user_id: string;
}

export interface LidPnPair {
  lid: string;
  pn: string;
}

/**
 * AuthState Baileys 100 % persistant sur Cloudflare D1 (`wapier_wa_auth`).
 * Permet au backend de survivre aux redémarrages ou mises en veille d'un disque éphémère
 * (ex. Hugging Face Docker Spaces) sans jamais déconnecter l'utilisateur de WhatsApp.
 */
export async function useD1AuthState(userId: string): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  initialLidMappings: LidPnPair[];
}> {
  const cache = new Map<string, string>();
  const dirtyUpserts = new Map<string, string>();
  const dirtyDeletes = new Set<string>();
  let flushTimer: NodeJS.Timeout | null = null;
  let flushInFlight: Promise<void> | null = null;

  if (CloudflareD1.isConfigured()) {
    try {
      const rows = await CloudflareD1.query<D1AuthRow>(
        `SELECT key_id, value_json FROM wapier_wa_auth WHERE user_id = ?;`,
        [userId],
      );
      for (const row of rows) {
        cache.set(row.key_id, row.value_json);
      }
    } catch (err) {
      console.warn('[WhatsApp/D1Auth] Chargement initial impossible :', (err as Error).message);
    }
  }

  const flushToD1 = async (): Promise<void> => {
    if (!CloudflareD1.isConfigured()) {
      dirtyUpserts.clear();
      dirtyDeletes.clear();
      return;
    }

    if (flushInFlight) {
      await flushInFlight;
    }

    if (dirtyUpserts.size === 0 && dirtyDeletes.size === 0) return;

    const upserts = Array.from(dirtyUpserts.entries());
    const deletes = Array.from(dirtyDeletes.values());
    dirtyUpserts.clear();
    dirtyDeletes.clear();

    const run = async () => {
      const now = Date.now();
      // 4 paramètres par ligne -> 15 lignes = 60 paramètres (en dessous de la limite SQLite/D1 de 100)
      const upsertChunkSize = 15;
      for (let i = 0; i < upserts.length; i += upsertChunkSize) {
        const slice = upserts.slice(i, i + upsertChunkSize);
        const placeholders = slice.map(() => '(?, ?, ?, ?)').join(', ');
        const params: Array<string | number> = [];
        for (const [keyId, valJson] of slice) {
          params.push(userId, keyId, valJson, now);
        }
        try {
          await CloudflareD1.query(
            `INSERT INTO wapier_wa_auth (user_id, key_id, value_json, updated_at)
             VALUES ${placeholders}
             ON CONFLICT(user_id, key_id) DO UPDATE SET
               value_json = excluded.value_json,
               updated_at = excluded.updated_at;`,
            params,
          );
        } catch (err) {
          console.warn('[WhatsApp/D1Auth] Erreur sauvegarde batch :', (err as Error).message);
        }
      }

      const deleteChunkSize = 30;
      for (let i = 0; i < deletes.length; i += deleteChunkSize) {
        const slice = deletes.slice(i, i + deleteChunkSize);
        const placeholders = slice.map(() => '?').join(', ');
        try {
          await CloudflareD1.query(
            `DELETE FROM wapier_wa_auth WHERE user_id = ? AND key_id IN (${placeholders});`,
            [userId, ...slice],
          );
        } catch (err) {
          console.warn('[WhatsApp/D1Auth] Erreur suppression batch :', (err as Error).message);
        }
      }
    };

    flushInFlight = run();
    try {
      await flushInFlight;
    } finally {
      flushInFlight = null;
    }
  };

  const scheduleFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushToD1();
    }, 500);
  };

  const writeRaw = (keyId: string, value: unknown) => {
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    cache.set(keyId, serialized);
    dirtyDeletes.delete(keyId);
    dirtyUpserts.set(keyId, serialized);
  };

  const removeRaw = (keyId: string) => {
    cache.delete(keyId);
    dirtyUpserts.delete(keyId);
    dirtyDeletes.add(keyId);
  };

  const readRaw = <T>(keyId: string): T | null => {
    const str = cache.get(keyId);
    if (!str) return null;
    try {
      return JSON.parse(str, BufferJSON.reviver) as T;
    } catch {
      return null;
    }
  };

  const creds: AuthenticationCreds = readRaw<AuthenticationCreds>('creds') || initAuthCreds();

  // Pré-chargement instantané des correspondances LID <-> numéro (Baileys v7) déjà stockées dans D1
  const initialLidMappings: LidPnPair[] = [];
  for (const [keyId, valJson] of cache.entries()) {
    if (!keyId.startsWith('lid-mapping-')) continue;
    try {
      const parsed = JSON.parse(valJson);
      if (typeof parsed !== 'string' || !parsed) continue;
      const suffix = keyId.slice('lid-mapping-'.length);
      if (suffix.endsWith('_reverse')) {
        const lidUser = suffix.slice(0, -'_reverse'.length);
        if (lidUser) {
          initialLidMappings.push({ lid: lidUser, pn: parsed });
        }
      } else if (suffix) {
        initialLidMappings.push({ lid: parsed, pn: suffix });
      }
    } catch {
      // ignorer les entrées malformées
    }
  }

  return {
    initialLidMappings,
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data: { [id: string]: SignalDataTypeMap[typeof type] } = {};
          for (const id of ids) {
            const val = readRaw<SignalDataTypeMap[typeof type]>(`${type}-${id}`);
            if (val !== null && val !== undefined) {
              data[id] = val;
            }
          }
          return data;
        },
        set: async (data) => {
          for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
            const entries = data[category];
            if (!entries) continue;
            for (const id of Object.keys(entries)) {
              const value = entries[id];
              const keyId = `${category}-${id}`;
              if (value) {
                writeRaw(keyId, value);
              } else {
                removeRaw(keyId);
              }
            }
          }
          scheduleFlush();
        },
      },
    },
    saveCreds: async () => {
      writeRaw('creds', creds);
      await flushToD1();
    },
  };
}

export async function hasStoredD1Auth(userId: string): Promise<boolean> {
  if (!CloudflareD1.isConfigured()) return false;
  try {
    const rows = await CloudflareD1.query<D1AuthRow>(
      `SELECT key_id FROM wapier_wa_auth WHERE user_id = ? AND key_id = 'creds' LIMIT 1;`,
      [userId],
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

export async function listUsersWithStoredD1Auth(): Promise<string[]> {
  if (!CloudflareD1.isConfigured()) return [];
  try {
    const rows = await CloudflareD1.query<D1AuthUserRow>(
      `SELECT DISTINCT user_id FROM wapier_wa_auth WHERE key_id = 'creds';`,
    );
    return rows.map((r) => r.user_id).filter(Boolean);
  } catch {
    return [];
  }
}

export async function wipeD1AuthState(userId: string): Promise<void> {
  if (!CloudflareD1.isConfigured()) return;
  try {
    await CloudflareD1.query(`DELETE FROM wapier_wa_auth WHERE user_id = ?;`, [userId]);
  } catch (err) {
    console.warn('[WhatsApp/D1Auth] Erreur nettoyage session :', (err as Error).message);
  }
}
