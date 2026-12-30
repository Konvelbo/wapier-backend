import { Response, Router } from 'express';
import { AuthenticatedRequest, requireClerkUser } from '../middleware/clerkAuth';
import { isTranscriptLanguage, TranscriptLanguage } from '../services/transcript/transcriptService';
import {
  isVoicePreset,
  NEURAL_VOICE_CATALOG,
  synthesizeNeuralSpeech,
  VoicePreset,
} from '../services/tts/neuralTtsService';

export const ttsRouter = Router();

/**
 * GET /api/tts/voices
 * Liste publique des voix neuronales studio disponibles par langue.
 */
ttsRouter.get('/voices', (_req, res: Response) => {
  res.json({
    engine: 'microsoft-edge-neural',
    voices: NEURAL_VOICE_CATALOG,
  });
});

async function handleSpeak(
  rawText: unknown,
  rawLang: unknown,
  rawVoice: unknown,
  res: Response,
) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) {
    res.status(400).json({ error: 'Le texte à lire est requis.' });
    return;
  }

  const lang: TranscriptLanguage = isTranscriptLanguage(rawLang) ? rawLang : 'fr';
  const voice: VoicePreset = isVoicePreset(rawVoice) ? rawVoice : 'female';

  try {
    const result = await synthesizeNeuralSpeech({ text, lang, voice });
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', String(result.buffer.length));
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Wapier-Voice', result.voiceId);
    res.setHeader('X-Wapier-Tts-Cache', result.cached ? 'HIT' : 'MISS');
    res.status(200).send(result.buffer);
  } catch (err) {
    res.status(502).json({
      error: (err as Error).message || 'Synthèse vocale neurale temporairement indisponible.',
    });
  }
}

/**
 * POST /api/tts/speak
 * Body JSON : { text: string, lang?: 'fr'|'en'|..., voice?: 'female'|'male' }
 * Retourne un flux binaire audio/mpeg (voix neurale Microsoft Edge).
 */
ttsRouter.post('/speak', requireClerkUser, async (req: AuthenticatedRequest, res: Response) => {
  const { text, lang, voice } = req.body || {};
  await handleSpeak(text, lang, voice, res);
});

/**
 * GET /api/tts/speak?text=...&lang=fr&voice=female&token=...
 * Variante GET compatible téléchargement direct / streaming natif.
 */
ttsRouter.get('/speak', requireClerkUser, async (req: AuthenticatedRequest, res: Response) => {
  await handleSpeak(req.query.text, req.query.lang, req.query.voice, res);
});
