import crypto from 'crypto';
import fs from 'fs';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import path from 'path';
import { ENV } from '../../config/env';
import { TranscriptLanguage } from '../transcript/transcriptService';

export type VoicePreset = 'female' | 'male';

export interface NeuralVoiceConfig {
  id: string;
  fallbackId?: string;
  displayName: string;
  gender: VoicePreset;
  locale: string;
  labelFr: string;
  labelEn: string;
}

export const NEURAL_VOICE_CATALOG: Record<
  TranscriptLanguage,
  Record<VoicePreset, NeuralVoiceConfig>
> = {
  fr: {
    female: {
      id: 'fr-FR-VivienneMultilingualNeural',
      fallbackId: 'fr-FR-DeniseNeural',
      displayName: 'Vivienne',
      gender: 'female',
      locale: 'fr-FR',
      labelFr: 'Vivienne · Voix studio douce',
      labelEn: 'Vivienne · Smooth studio voice',
    },
    male: {
      id: 'fr-FR-RemyMultilingualNeural',
      fallbackId: 'fr-FR-HenriNeural',
      displayName: 'Rémy',
      gender: 'male',
      locale: 'fr-FR',
      labelFr: 'Rémy · Voix studio posée',
      labelEn: 'Rémy · Calm studio voice',
    },
  },
  en: {
    female: {
      id: 'en-US-AvaMultilingualNeural',
      fallbackId: 'en-GB-SoniaNeural',
      displayName: 'Ava',
      gender: 'female',
      locale: 'en-US',
      labelFr: 'Ava · Voix studio naturelle',
      labelEn: 'Ava · Natural studio voice',
    },
    male: {
      id: 'en-US-BrianMultilingualNeural',
      fallbackId: 'en-GB-RyanNeural',
      displayName: 'Brian',
      gender: 'male',
      locale: 'en-US',
      labelFr: 'Brian · Voix studio claire',
      labelEn: 'Brian · Clear studio voice',
    },
  },
  es: {
    female: {
      id: 'es-ES-ElviraNeural',
      displayName: 'Elvira',
      gender: 'female',
      locale: 'es-ES',
      labelFr: 'Elvira · Voix studio',
      labelEn: 'Elvira · Studio voice',
    },
    male: {
      id: 'es-ES-AlvaroNeural',
      displayName: 'Álvaro',
      gender: 'male',
      locale: 'es-ES',
      labelFr: 'Álvaro · Voix studio',
      labelEn: 'Álvaro · Studio voice',
    },
  },
  de: {
    female: {
      id: 'de-DE-SeraphinaMultilingualNeural',
      displayName: 'Seraphina',
      gender: 'female',
      locale: 'de-DE',
      labelFr: 'Seraphina · Voix studio',
      labelEn: 'Seraphina · Studio voice',
    },
    male: {
      id: 'de-DE-FlorianMultilingualNeural',
      displayName: 'Florian',
      gender: 'male',
      locale: 'de-DE',
      labelFr: 'Florian · Voix studio',
      labelEn: 'Florian · Studio voice',
    },
  },
  it: {
    female: {
      id: 'it-IT-ElsaNeural',
      displayName: 'Elsa',
      gender: 'female',
      locale: 'it-IT',
      labelFr: 'Elsa · Voix studio',
      labelEn: 'Elsa · Studio voice',
    },
    male: {
      id: 'it-IT-DiegoNeural',
      displayName: 'Diego',
      gender: 'male',
      locale: 'it-IT',
      labelFr: 'Diego · Voix studio',
      labelEn: 'Diego · Studio voice',
    },
  },
  pt: {
    female: {
      id: 'pt-BR-FranciscaNeural',
      fallbackId: 'pt-PT-RaquelNeural',
      displayName: 'Francisca',
      gender: 'female',
      locale: 'pt-BR',
      labelFr: 'Francisca · Voix studio',
      labelEn: 'Francisca · Studio voice',
    },
    male: {
      id: 'pt-PT-DuarteNeural',
      fallbackId: 'pt-BR-AntonioNeural',
      displayName: 'Duarte',
      gender: 'male',
      locale: 'pt-PT',
      labelFr: 'Duarte · Voix studio',
      labelEn: 'Duarte · Studio voice',
    },
  },
  ar: {
    female: {
      id: 'ar-SA-ZariyahNeural',
      displayName: 'Zariyah',
      gender: 'female',
      locale: 'ar-SA',
      labelFr: 'Zariyah · Voix studio',
      labelEn: 'Zariyah · Studio voice',
    },
    male: {
      id: 'ar-SA-HamedNeural',
      displayName: 'Hamed',
      gender: 'male',
      locale: 'ar-SA',
      labelFr: 'Hamed · Voix studio',
      labelEn: 'Hamed · Studio voice',
    },
  },
};

const MAX_TEXT_CHARS = 1200;
const MAX_MEMORY_CACHE_ITEMS = 80;
const MAX_DISK_CACHE_FILES = 220;
const TTS_TIMEOUT_MS = 14_000;

const memoryCache = new Map<string, { buffer: Buffer; voiceId: string }>();
const inFlight = new Map<string, Promise<{ buffer: Buffer; voiceId: string }>>();

function getCacheDir(): string {
  const dir = path.join(ENV.PATHS.TEMP_FILES_DIR, 'tts_cache');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function isVoicePreset(val: unknown): val is VoicePreset {
  return val === 'female' || val === 'male';
}

export function prepareTextForSpeech(raw: string): string {
  return raw
    .replace(/[*_`~#]+/g, ' ')
    .replace(/[•▪►▸]/g, ', ')
    .replace(/[→⇒➔]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

function setMemoryCache(key: string, value: { buffer: Buffer; voiceId: string }) {
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  }
  memoryCache.set(key, value);
  while (memoryCache.size > MAX_MEMORY_CACHE_ITEMS) {
    const oldest = memoryCache.keys().next().value;
    if (oldest) memoryCache.delete(oldest);
    else break;
  }
}

function pruneDiskCacheAsync(dir: string) {
  setImmediate(() => {
    try {
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.mp3'))
        .map((name) => {
          const full = path.join(dir, name);
          return { full, mtime: fs.statSync(full).mtimeMs };
        });
      if (files.length <= MAX_DISK_CACHE_FILES) return;
      files.sort((a, b) => a.mtime - b.mtime);
      const toRemove = files.slice(0, files.length - MAX_DISK_CACHE_FILES);
      for (const item of toRemove) {
        try {
          fs.unlinkSync(item.full);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  });
}

async function synthesizeWithEdgeVoice(voiceId: string, text: string): Promise<Buffer> {
  const tts = new MsEdgeTTS();
  let timer: NodeJS.Timeout | null = null;
  try {
    const run = async () => {
      await tts.setMetadata(voiceId, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(text);
      const chunks: Buffer[] = [];
      for await (const chunk of audioStream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const buffer = Buffer.concat(chunks);
      if (buffer.length < 256) {
        throw new Error('Flux audio neuronal vide.');
      }
      return buffer;
    };

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Délai synthèse vocale dépassé')), TTS_TIMEOUT_MS);
    });

    return await Promise.race([run(), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      tts.close();
    } catch {
      // ignore
    }
  }
}

export async function synthesizeNeuralSpeech(params: {
  text: string;
  lang: TranscriptLanguage;
  voice: VoicePreset;
}): Promise<{ buffer: Buffer; voiceId: string; cached: boolean }> {
  const cleanText = prepareTextForSpeech(params.text);
  if (!cleanText) {
    throw new Error('Texte vide pour la synthèse vocale.');
  }

  const config =
    NEURAL_VOICE_CATALOG[params.lang]?.[params.voice] || NEURAL_VOICE_CATALOG.fr.female;
  const cacheKey = crypto
    .createHash('sha256')
    .update(`${config.id}|${cleanText}`)
    .digest('hex')
    .slice(0, 32);

  // 1. Cache mémoire RAM (instantané)
  const memHit = memoryCache.get(cacheKey);
  if (memHit) {
    setMemoryCache(cacheKey, memHit);
    return { ...memHit, cached: true };
  }

  // 2. Cache disque local (survit aux redémarrages de requête)
  const cacheDir = getCacheDir();
  const diskPath = path.join(cacheDir, `${cacheKey}.mp3`);
  if (fs.existsSync(diskPath)) {
    try {
      const buffer = fs.readFileSync(diskPath);
      if (buffer.length >= 256) {
        const hit = { buffer, voiceId: config.id };
        setMemoryCache(cacheKey, hit);
        return { ...hit, cached: true };
      }
    } catch {
      // régénérer
    }
  }

  // 3. Déduplication des requêtes simultanées identiques
  const pending = inFlight.get(cacheKey);
  if (pending) {
    const res = await pending;
    return { ...res, cached: true };
  }

  const task = (async () => {
    const candidates = [config.id, config.id, ...(config.fallbackId ? [config.fallbackId] : [])];
    let lastError: Error | null = null;

    for (const candidateVoice of candidates) {
      try {
        const buffer = await synthesizeWithEdgeVoice(candidateVoice, cleanText);
        const result = { buffer, voiceId: candidateVoice };
        setMemoryCache(cacheKey, result);
        try {
          fs.writeFileSync(diskPath, buffer);
          pruneDiskCacheAsync(cacheDir);
        } catch {
          // cache disque optionnel
        }
        return result;
      } catch (err) {
        lastError = err as Error;
      }
    }

    throw lastError || new Error('Impossible de synthétiser la voix neurale.');
  })().finally(() => {
    inFlight.delete(cacheKey);
  });

  inFlight.set(cacheKey, task);
  const generated = await task;
  return { ...generated, cached: false };
}
