import { Response, Router } from 'express';

import { AuthenticatedRequest, requireClerkUser } from '../middleware/clerkAuth';
import {
  buildStudyWorksheetHtml,
  deleteUserStudySession,
  generateStudySession,
  getUserStudySession,
  gradeStudyExercise,
  listUserStudySessions,
} from '../services/study/studyService';

export const studyRouter = Router();

studyRouter.use(requireClerkUser);

/**
 * GET /api/study/sessions
 * Liste les sessions de révision enregistrées de l'utilisateur (Cloudflare D1).
 */
studyRouter.get('/sessions', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const sessions = await listUserStudySessions(req.userId!);
    res.json({ sessions });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * POST /api/study/generate
 * Analyse un ou plusieurs cours PDF + consignes/chapitres/lien du prof,
 * vérifie la couverture des chapitres et génère un plan de révision + exercices interactifs.
 */
studyRouter.post('/generate', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const body = req.body || {};
    const session = await generateStudySession({
      userId: req.userId!,
      fileIds: Array.isArray(body.fileIds) ? body.fileIds : [],
      uploadedPdfs: Array.isArray(body.uploadedPdfs) ? body.uploadedPdfs : [],
      noteImages: Array.isArray(body.noteImages) ? body.noteImages : [],
      instructions: typeof body.instructions === 'string' ? body.instructions : '',
      referenceUrl: typeof body.referenceUrl === 'string' ? body.referenceUrl : null,
      language: body.language === 'en' ? 'en' : 'fr',
      difficulty: body.difficulty,
      exerciseCount: body.exerciseCount,
    });
    res.status(201).json({ session });
  } catch (err) {
    const msg = (err as Error).message || 'Erreur lors de la génération de la révision.';
    const status = msg.includes('Sélectionnez') || msg.includes('Select') || msg.includes('valide') ? 400 : 500;
    res.status(status).json({ error: msg });
  }
});

/**
 * GET /api/study/sessions/:id
 * Retourne le détail complet d'une session de révision (chapitres, plan, exercices, corrections).
 */
studyRouter.get('/sessions/:id', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const session = await getUserStudySession(req.userId!, String(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Session de révision introuvable.' });
      return;
    }
    res.json({ session });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * POST /api/study/sessions/:id/grade
 * Corrige la réponse d'un étudiant sur un exercice précis via IA et sauvegarde le résultat.
 */
studyRouter.post('/sessions/:id/grade', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { exerciseId, userAnswer } = req.body || {};
    if (!exerciseId || typeof exerciseId !== 'string') {
      res.status(400).json({ error: "Identifiant d'exercice requis." });
      return;
    }
    const result = await gradeStudyExercise({
      userId: req.userId!,
      sessionId: String(req.params.id),
      exerciseId,
      userAnswer: String(userAnswer || ''),
    });
    res.json(result);
  } catch (err) {
    const msg = (err as Error).message || 'Erreur lors de la correction IA.';
    const status = msg.includes('introuvable') ? 404 : msg.includes('Veuillez') ? 400 : 500;
    res.status(status).json({ error: msg });
  }
});

/**
 * GET /api/study/sessions/:id/worksheet-html?includeAnswers=1
 * Génère le HTML prêt à être converti en PDF téléchargeable (via expo-print / navigateur).
 */
studyRouter.get('/sessions/:id/worksheet-html', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const session = await getUserStudySession(req.userId!, String(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Session de révision introuvable.' });
      return;
    }
    const includeAnswers = String(req.query.includeAnswers || '0') === '1';
    const html = buildStudyWorksheetHtml(session, includeAnswers);
    res.json({
      fileName: `${session.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'exercices'}_wapier.pdf`,
      html,
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * DELETE /api/study/sessions/:id
 * Supprime une session de révision.
 */
studyRouter.delete('/sessions/:id', async (req: AuthenticatedRequest, res: Response) => {
  try {
    await deleteUserStudySession(req.userId!, String(req.params.id));
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});
