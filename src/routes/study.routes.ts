import { Response, Router } from 'express';

import { AuthenticatedRequest, requireClerkUser } from '../middleware/clerkAuth';
import {
  addExercisesBatch,
  buildStudyWorksheetHtml,
  deleteUserStudySession,
  generateDayExercises,
  generateSessionStudyTips,
  generateStudySession,
  getUserStudySession,
  gradeStudyExercise,
  listUserStudySessions,
  removeExercisesBatch,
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
 * Génère un programme de révision (mode Examen jour par jour ou Express)
 * avec 15 exercices minimum dès le Jour 1 et détection automatique des matières à calculs.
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
      language: body.language === 'en' ? 'en' : 'fr',
      difficulty: body.difficulty,
      studyMode: body.studyMode === 'exam' ? 'exam' : 'express',
      examDateMs: typeof body.examDateMs === 'number' ? body.examDateMs : null,
      dailyNotifications: Boolean(body.dailyNotifications),
      reminderHour: typeof body.reminderHour === 'number' ? body.reminderHour : 18,
      dailyExerciseCount:
        typeof body.dailyExerciseCount === 'number' ? body.dailyExerciseCount : undefined,
    });
    res.status(201).json({ session });
  } catch (err) {
    const msg = (err as Error).message || 'Erreur lors de la génération de la révision.';
    const status =
      msg.includes('Sélectionnez') || msg.includes('Select') || msg.includes('valide') ? 400 : 500;
    res.status(status).json({ error: msg });
  }
});

/**
 * GET /api/study/sessions/:id
 * Retourne le détail complet d'une session de révision (programme jour par jour, exercices, corrections).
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
 * POST /api/study/sessions/:id/days/:dayNumber/generate
 * Génère le lot complet de 15 exercices pour un jour donné du programme d'examen.
 */
studyRouter.post(
  '/sessions/:id/days/:dayNumber/generate',
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await generateDayExercises({
        userId: req.userId!,
        sessionId: String(req.params.id),
        dayNumber: Number(req.params.dayNumber) || 1,
      });
      res.json(result);
    } catch (err) {
      const msg = (err as Error).message || 'Erreur lors de la génération des exercices du jour.';
      const status = msg.includes('introuvable') ? 404 : 500;
      res.status(status).json({ error: msg });
    }
  },
);

/**
 * POST /api/study/sessions/:id/days/:dayNumber/add-exercises
 * Ajoute un lot de +5 exercices supplémentaires sur le jour sélectionné.
 */
studyRouter.post(
  '/sessions/:id/days/:dayNumber/add-exercises',
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const count = Number(req.body?.count) || 5;
      const result = await addExercisesBatch({
        userId: req.userId!,
        sessionId: String(req.params.id),
        dayNumber: Number(req.params.dayNumber) || 1,
        count,
      });
      res.json(result);
    } catch (err) {
      const msg = (err as Error).message || "Impossible d'ajouter des exercices.";
      const status = msg.includes('introuvable') ? 404 : msg.includes('Maximum') ? 400 : 500;
      res.status(status).json({ error: msg });
    }
  },
);

/**
 * POST /api/study/sessions/:id/days/:dayNumber/remove-exercises
 * Supprime un lot de -5 exercices (sans jamais descendre sous le minimum strict de 15).
 */
studyRouter.post(
  '/sessions/:id/days/:dayNumber/remove-exercises',
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const count = Number(req.body?.count) || 5;
      const result = await removeExercisesBatch({
        userId: req.userId!,
        sessionId: String(req.params.id),
        dayNumber: Number(req.params.dayNumber) || 1,
        count,
      });
      res.json(result);
    } catch (err) {
      const msg = (err as Error).message || 'Impossible de supprimer des exercices.';
      const status = msg.includes('introuvable') ? 404 : msg.includes('minimum') ? 400 : 500;
      res.status(status).json({ error: msg });
    }
  },
);

/**
 * POST /api/study/sessions/:id/tips
 * Génère la fiche Tips, formules clés et pièges fréquents pour une session existante.
 */
studyRouter.post('/sessions/:id/tips', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const result = await generateSessionStudyTips({
      userId: req.userId!,
      sessionId: String(req.params.id),
    });
    res.json(result);
  } catch (err) {
    const msg = (err as Error).message || 'Erreur lors de la génération des tips.';
    const status = msg.includes('introuvable') ? 404 : 500;
    res.status(status).json({ error: msg });
  }
});

/**
 * POST /api/study/sessions/:id/grade
 * Corrige la réponse texte OU photo manuscrite (maths/calculs) d'un étudiant via IA.
 */
studyRouter.post('/sessions/:id/grade', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { exerciseId, userAnswer, answerImage } = req.body || {};
    if (!exerciseId || typeof exerciseId !== 'string') {
      res.status(400).json({ error: "Identifiant d'exercice requis." });
      return;
    }
    const result = await gradeStudyExercise({
      userId: req.userId!,
      sessionId: String(req.params.id),
      exerciseId,
      userAnswer: String(userAnswer || ''),
      answerImage: answerImage && typeof answerImage === 'object' ? answerImage : null,
    });
    res.json(result);
  } catch (err) {
    const msg = (err as Error).message || 'Erreur lors de la correction IA.';
    const status = msg.includes('introuvable') ? 404 : msg.includes('Veuillez') ? 400 : 500;
    res.status(status).json({ error: msg });
  }
});

/**
 * GET /api/study/sessions/:id/worksheet-html?includeAnswers=1&day=1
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
    const dayParam = req.query.day ? Number(req.query.day) : undefined;
    const html = buildStudyWorksheetHtml(session, includeAnswers, dayParam);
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
