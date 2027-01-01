import cors from 'cors';
import express, { NextFunction, Request, Response } from 'express';
import { ENV, ensureRuntimeDirectories } from './config/env';
import { appRouter } from './routes/app.routes';
import { authRouter } from './routes/auth.routes';
import { filesRouter } from './routes/files.routes';
import { studyRouter } from './routes/study.routes';
import { ttsRouter } from './routes/tts.routes';
import { whatsappRouter } from './routes/whatsapp.routes';
import { CloudflareD1 } from './services/db/cloudflareD1';
import { Store } from './services/db/store';
import { SessionManager } from './services/whatsapp/sessionManager';

// Protection contre les micro-coupures réseau de socket WhatsApp (ECONNRESET)
process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  if (err?.code === 'ECONNRESET' || err?.message?.includes('terminated')) {
    console.warn('[Réseau] Micro-coupure interceptée (ECONNRESET). Reconnexion automatique active.');
    return;
  }
  console.error('[Erreur Critique]', err);
});

process.on('unhandledRejection', (reason: unknown) => {
  const err = reason as NodeJS.ErrnoException;
  if (err?.code === 'ECONNRESET' || err?.message?.includes('terminated')) {
    return;
  }
  console.error('[Promesse Rejetée]', reason);
});

ensureRuntimeDirectories();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  next();
});

app.use(
  cors({
    origin: true,
    credentials: true,
  }),
);
app.use(express.json({ limit: '25mb' }));

app.get('/', (_req, res) => {
  res.json({
    service: 'wapier-backend',
    version: ENV.APP_VERSION,
    status: 'ok',
    endpoints: [
      '/api/health',
      '/api/app',
      '/api/auth',
      '/api/whatsapp',
      '/api/files',
      '/api/study',
      '/api/tts',
    ],
  });
});

app.get('/api/health', (_req, res) => {
  res.json({
    service: 'wapier-backend',
    version: ENV.APP_VERSION,
    env: process.env.NODE_ENV || 'development',
    uptimeSec: Math.round(process.uptime()),
    status: 'ok',
    releasesRepo: ENV.GITHUB_RELEASES_REPO,
    aiConfigured: Boolean(ENV.GEMINI_API_KEY || ENV.GROQ_API_KEY || ENV.OPENROUTER_API_KEY),
    clerkConfigured: Boolean(ENV.CLERK_SECRET_KEY),
    cloudflareD1Configured: CloudflareD1.isConfigured(),
    cloudflareD1Ready: Store.isInitialized(),
    studyEnabled: true,
    neuralTtsEnabled: true,
    pdfBlobStorageEnabled: true,
  });
});

app.use('/api/app', appRouter);
app.use('/api/auth', authRouter);
app.use('/api/whatsapp', whatsappRouter);
app.use('/api/files', filesRouter);
app.use('/api/study', studyRouter);
app.use('/api/tts', ttsRouter);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Endpoint API introuvable.' });
});

app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Fichier ou requête trop volumineux (max 25 Mo).' });
  }
  const status = typeof err?.status === 'number' && err.status >= 400 ? err.status : 500;
  console.error('[Express Error]', err?.message || err);
  return res.status(status).json({
    error: status >= 500 ? 'Erreur interne du serveur Wapier.' : err.message,
  });
});

async function bootstrap() {
  try {
    await Store.initFromCloudflareD1();
    void SessionManager.restorePersistedSessions();
  } catch (err) {
    console.error('[Cloudflare D1] Erreur initialisation au démarrage :', (err as Error).message);
  }

  app.listen(ENV.PORT, '0.0.0.0', () => {
    console.log(`🚀 Wapier Backend démarré sur http://0.0.0.0:${ENV.PORT}`);
  });
}

void bootstrap();
