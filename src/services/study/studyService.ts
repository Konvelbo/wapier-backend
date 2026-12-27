import crypto from 'crypto';
import fs from 'fs';
import net from 'net';

import { generateFreeJson, MultimodalImagePart } from '../ai/freeLlm';
import { CloudflareD1 } from '../db/cloudflareD1';
import { Store } from '../db/store';
import { isValidPdfBuffer } from '../whatsapp/mediaExtractor';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse/lib/pdf-parse.js');

export type StudyDifficulty = 'facile' | 'moyen' | 'avance';
export type ChapterCoverageStatus = 'covered' | 'partial' | 'missing';
export type ExerciseType = 'mcq' | 'open';
export type GradeStatus = 'correct' | 'partial' | 'incorrect';

export interface ChapterCheckItem {
  chapter: string;
  status: ChapterCoverageStatus;
  notes: string;
  keyPoints: string[];
}

export interface RevisionPlanStep {
  step: number;
  title: string;
  durationMinutes: number;
  objective: string;
  keyConcepts: string[];
  tips: string;
}

export interface ExerciseFeedback {
  isCorrect: boolean;
  status: GradeStatus;
  score: number;
  feedback: string;
  strengths: string[];
  improvements: string[];
  correctedAnswer: string;
  gradedAtMs: number;
}

export interface StudyExercise {
  id: string;
  number: number;
  type: ExerciseType;
  chapter: string;
  difficulty: StudyDifficulty;
  question: string;
  choices?: string[];
  hint: string;
  modelAnswer: string;
  explanation: string;
  userAnswer?: string;
  feedback?: ExerciseFeedback;
}

export interface StudySession {
  id: string;
  userId: string;
  title: string;
  subject: string;
  language: 'fr' | 'en';
  difficulty: StudyDifficulty;
  sourceFileIds: string[];
  sourceFileNames: string[];
  sourceImageCount?: number;
  instructions: string;
  referenceUrl: string | null;
  referenceExcerptUsed: boolean;
  summary: string;
  chapterCheck: ChapterCheckItem[];
  revisionPlan: RevisionPlanStep[];
  exercises: StudyExercise[];
  provider: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface StudySessionSummary {
  id: string;
  title: string;
  subject: string;
  language: 'fr' | 'en';
  difficulty: StudyDifficulty;
  sourceFileNames: string[];
  exercisesCount: number;
  answeredCount: number;
  averageScore: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

interface D1StudyRow {
  id: string;
  user_id: string;
  title: string;
  subject: string;
  source_file_ids: string;
  source_file_names: string;
  instructions: string;
  reference_url: string | null;
  session_json: string;
  created_at_ms: number;
  updated_at_ms: number;
}

interface D1PdfTextRow {
  file_id: string;
  extracted_text: string;
}

const memorySessions = new Map<string, Map<string, StudySession>>();
const memoryPdfTexts = new Map<string, string>();
const MAX_CACHED_TEXT_CHARS = 55000;
const MAX_REMOTE_URL_BYTES = 5 * 1024 * 1024;

export async function cachePdfExtractedText(
  fileId: string,
  userId: string,
  rawText: string,
): Promise<void> {
  const cleaned = rawText.replace(/\s+/g, ' ').trim().slice(0, MAX_CACHED_TEXT_CHARS);
  if (cleaned.length < 25) return;

  memoryPdfTexts.set(fileId, cleaned);
  if (!CloudflareD1.isConfigured()) return;

  try {
    await CloudflareD1.query(
      `INSERT INTO wapier_pdf_texts (file_id, user_id, extracted_text, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(file_id) DO UPDATE SET
         extracted_text = excluded.extracted_text,
         updated_at = excluded.updated_at;`,
      [fileId, userId, cleaned, Date.now()],
    );
  } catch (err) {
    console.warn('[Study/D1] Cache texte PDF ignoré :', (err as Error).message);
  }
}

export async function getCachedPdfText(fileId: string, userId: string): Promise<string> {
  const mem = memoryPdfTexts.get(fileId);
  if (mem) return mem;

  if (!CloudflareD1.isConfigured()) return '';
  try {
    const rows = await CloudflareD1.query<D1PdfTextRow>(
      `SELECT file_id, extracted_text FROM wapier_pdf_texts WHERE file_id = ? AND user_id = ? LIMIT 1;`,
      [fileId, userId],
    );
    const text = rows[0]?.extracted_text || '';
    if (text) {
      memoryPdfTexts.set(fileId, text);
    }
    return text;
  } catch {
    return '';
  }
}

export async function extractFullPdfTextFromBuffer(buffer: Buffer): Promise<string> {
  try {
    const parsed = await pdfParse(buffer, { max: 45 });
    return String(parsed?.text || '')
      .replace(/\r/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } catch {
    return '';
  }
}

function isSafeExternalUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return null;
    }
    if (net.isIP(host)) {
      if (
        host.startsWith('127.') ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        host.startsWith('169.254.') ||
        host.startsWith('172.16.') ||
        host === '::1'
      ) {
        return null;
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchReferenceUrlContent(rawUrl: string): Promise<string> {
  const safeUrl = isSafeExternalUrl(rawUrl);
  if (!safeUrl) return '';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(safeUrl.toString(), {
      signal: controller.signal,
      headers: {
        'User-Agent': 'WapierStudyBot/1.0 (+https://konvelbo-wapier-backend.hf.space)',
        Accept: 'application/pdf,text/html,text/plain;q=0.9,*/*;q=0.5',
      },
      redirect: 'follow',
    });
    clearTimeout(timer);
    if (!res.ok) return '';

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_REMOTE_URL_BYTES) return '';

    const buffer = Buffer.from(arrayBuf);
    if (contentType.includes('pdf') || isValidPdfBuffer(buffer)) {
      const pdfText = await extractFullPdfTextFromBuffer(buffer);
      return pdfText.slice(0, 14000);
    }

    const rawText = buffer.toString('utf8');
    if (contentType.includes('html') || rawText.includes('<html') || rawText.includes('<body')) {
      return stripHtmlToText(rawText).slice(0, 10000);
    }
    return rawText.replace(/\s+/g, ' ').trim().slice(0, 10000);
  } catch {
    clearTimeout(timer);
    return '';
  }
}

function escapeHtml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function summarizeSession(s: StudySession): StudySessionSummary {
  const graded = s.exercises.filter((e) => e.feedback);
  const avg =
    graded.length > 0
      ? Math.round(graded.reduce((acc, e) => acc + (e.feedback?.score || 0), 0) / graded.length)
      : null;

  return {
    id: s.id,
    title: s.title,
    subject: s.subject,
    language: s.language,
    difficulty: s.difficulty,
    sourceFileNames: s.sourceFileNames,
    exercisesCount: s.exercises.length,
    answeredCount: graded.length,
    averageScore: avg,
    createdAtMs: s.createdAtMs,
    updatedAtMs: s.updatedAtMs,
  };
}

async function persistSession(session: StudySession): Promise<void> {
  let userMap = memorySessions.get(session.userId);
  if (!userMap) {
    userMap = new Map();
    memorySessions.set(session.userId, userMap);
  }
  userMap.set(session.id, session);

  if (!CloudflareD1.isConfigured()) return;
  try {
    await CloudflareD1.query(
      `INSERT INTO wapier_study_sessions (
        id, user_id, title, subject, source_file_ids, source_file_names,
        instructions, reference_url, session_json, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        subject = excluded.subject,
        session_json = excluded.session_json,
        updated_at_ms = excluded.updated_at_ms;`,
      [
        session.id,
        session.userId,
        session.title,
        session.subject,
        JSON.stringify(session.sourceFileIds),
        JSON.stringify(session.sourceFileNames),
        session.instructions,
        session.referenceUrl,
        JSON.stringify(session),
        session.createdAtMs,
        session.updatedAtMs,
      ],
    );
  } catch (err) {
    console.warn('[Study/D1] Erreur sauvegarde session :', (err as Error).message);
  }
}

export async function listUserStudySessions(userId: string): Promise<StudySessionSummary[]> {
  let userMap = memorySessions.get(userId);

  if ((!userMap || userMap.size === 0) && CloudflareD1.isConfigured()) {
    try {
      const rows = await CloudflareD1.query<D1StudyRow>(
        `SELECT * FROM wapier_study_sessions WHERE user_id = ? ORDER BY updated_at_ms DESC LIMIT 40;`,
        [userId],
      );
      userMap = new Map();
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.session_json) as StudySession;
          if (parsed && parsed.id) {
            userMap.set(parsed.id, parsed);
          }
        } catch {
          // Ignorer ligne corrompue
        }
      }
      memorySessions.set(userId, userMap);
    } catch (err) {
      console.warn('[Study/D1] Erreur lecture sessions :', (err as Error).message);
    }
  }

  if (!userMap) return [];
  return Array.from(userMap.values())
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .map(summarizeSession);
}

export async function getUserStudySession(
  userId: string,
  sessionId: string,
): Promise<StudySession | null> {
  const existing = memorySessions.get(userId)?.get(sessionId);
  if (existing) return existing;

  if (!CloudflareD1.isConfigured()) return null;
  try {
    const rows = await CloudflareD1.query<D1StudyRow>(
      `SELECT * FROM wapier_study_sessions WHERE id = ? AND user_id = ? LIMIT 1;`,
      [sessionId, userId],
    );
    if (!rows[0]) return null;
    const parsed = JSON.parse(rows[0].session_json) as StudySession;
    let userMap = memorySessions.get(userId);
    if (!userMap) {
      userMap = new Map();
      memorySessions.set(userId, userMap);
    }
    userMap.set(parsed.id, parsed);
    return parsed;
  } catch {
    return null;
  }
}

export async function deleteUserStudySession(userId: string, sessionId: string): Promise<boolean> {
  const userMap = memorySessions.get(userId);
  const existed = userMap?.delete(sessionId) || false;

  if (CloudflareD1.isConfigured()) {
    await CloudflareD1.query(
      `DELETE FROM wapier_study_sessions WHERE id = ? AND user_id = ?;`,
      [sessionId, userId],
    );
    return true;
  }
  return existed;
}

export interface GenerateStudyInput {
  userId: string;
  fileIds?: string[];
  uploadedPdfs?: Array<{ fileName: string; base64Content: string }>;
  noteImages?: Array<{ fileName?: string; mimeType?: string; base64Content: string }>;
  instructions?: string;
  referenceUrl?: string | null;
  language?: 'fr' | 'en';
  difficulty?: StudyDifficulty;
  exerciseCount?: number;
}

export async function generateStudySession(input: GenerateStudyInput): Promise<StudySession> {
  const language: 'fr' | 'en' = input.language === 'en' ? 'en' : 'fr';
  const difficulty: StudyDifficulty =
    input.difficulty === 'facile' || input.difficulty === 'avance' ? input.difficulty : 'moyen';
  const exerciseCount = Math.min(10, Math.max(3, Number(input.exerciseCount) || 5));
  const instructions = String(input.instructions || '').trim();
  const referenceUrl = input.referenceUrl ? String(input.referenceUrl).trim() : null;

  const sourceFileIds: string[] = [];
  const sourceFileNames: string[] = [];
  const courseSections: string[] = [];

  // 1. Extraire le texte des PDF sélectionnés dans la bibliothèque Wapier
  const requestedIds = Array.isArray(input.fileIds) ? input.fileIds.slice(0, 4) : [];
  for (const fileId of requestedIds) {
    const record = Store.getFileById(input.userId, String(fileId));
    if (!record) continue;
    sourceFileIds.push(record.id);
    sourceFileNames.push(record.cleanTitle || record.fileName);

    let extracted = '';
    if (record.tempPath && fs.existsSync(record.tempPath)) {
      const buf = fs.readFileSync(record.tempPath);
      extracted = await extractFullPdfTextFromBuffer(buf);
      if (extracted) {
        await cachePdfExtractedText(record.id, input.userId, extracted);
      }
    }
    if (!extracted) {
      extracted = await getCachedPdfText(record.id, input.userId);
    }

    if (extracted) {
      courseSections.push(
        `=== DOCUMENT PDF : ${record.cleanTitle} (Dossier : ${record.folderName}, Type : ${record.docType}) ===\n${extracted.slice(0, 22000)}`,
      );
    } else {
      courseSections.push(
        `=== DOCUMENT PDF : ${record.cleanTitle} (Dossier : ${record.folderName}, Type : ${record.docType}) ===\n[Métadonnées uniquement disponibles ; si tu réimportes le PDF, l'analyse sera encore plus détaillée.]`,
      );
    }
  }

  // 2. Extraire le texte des PDF importés directement depuis le téléphone
  const uploaded = Array.isArray(input.uploadedPdfs) ? input.uploadedPdfs.slice(0, 3) : [];
  for (const item of uploaded) {
    if (!item?.base64Content) continue;
    const buffer = Buffer.from(item.base64Content, 'base64');
    if (buffer.length === 0 || !isValidPdfBuffer(buffer)) {
      throw new Error(`Le fichier "${item.fileName || 'document.pdf'}" n'est pas un PDF valide.`);
    }
    const cleanName = String(item.fileName || 'Cours.pdf').trim();
    sourceFileNames.push(cleanName);
    const extracted = await extractFullPdfTextFromBuffer(buffer);
    if (extracted) {
      courseSections.push(`=== PDF IMPORTÉ : ${cleanName} ===\n${extracted.slice(0, 24000)}`);
    } else {
      courseSections.push(
        `=== PDF IMPORTÉ : ${cleanName} ===\n[Texte non extractible automatiquement (PDF probablement scanné en image).]`,
      );
    }
  }

  // 3. Préparer les photos de cours / notes personnelles (appareil photo ou galerie)
  const validImages: MultimodalImagePart[] = [];
  const rawImages = Array.isArray(input.noteImages) ? input.noteImages.slice(0, 6) : [];
  for (let i = 0; i < rawImages.length; i++) {
    const img = rawImages[i];
    if (!img?.base64Content || typeof img.base64Content !== 'string') continue;
    const cleanBase64 = img.base64Content.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').trim();
    if (!cleanBase64 || cleanBase64.length > 7 * 1024 * 1024) continue;
    const mime =
      img.mimeType && img.mimeType.startsWith('image/') ? img.mimeType : 'image/jpeg';
    validImages.push({ mimeType: mime, base64Data: cleanBase64 });
    sourceFileNames.push(img.fileName?.trim() || `Photo_note_${i + 1}.jpg`);
  }

  // 4. Extraire le contenu du lien de référence (ex. programme / cours / PDF en ligne)
  let referenceText = '';
  if (referenceUrl) {
    referenceText = await fetchReferenceUrlContent(referenceUrl);
  }

  if (courseSections.length === 0 && validImages.length === 0 && !referenceText && instructions.length < 15) {
    throw new Error(
      language === 'en'
        ? 'Select at least one PDF course, attach note photos, or provide a chapter list to build your revision plan.'
        : 'Sélectionnez au moins un PDF, ajoutez des photos de notes ou indiquez vos chapitres pour générer votre révision.',
    );
  }

  const combinedCourseText = courseSections.join('\n\n');
  const langLabel = language === 'en' ? 'English' : 'French';
  const diffLabel =
    difficulty === 'facile'
      ? language === 'en'
        ? 'Beginner / Foundational'
        : 'Facile (bases et compréhension)'
      : difficulty === 'avance'
        ? language === 'en'
          ? 'Advanced / Exam level'
          : 'Avancé (niveau examen / approfondi)'
        : language === 'en'
          ? 'Intermediate'
          : 'Moyen (application et maîtrise)';

  const systemPrompt = `You are Wapier Study AI, an expert university & high-school academic tutor.
You MUST respond in ${langLabel} and output STRICTLY valid JSON matching the exact schema below.
Your job:
1. Analyze the student's PDF course content and cross-check it against the teacher's instructions / requested chapters (and reference link content if provided).
2. Explicitly verify each requested chapter (or each main chapter detected in the PDF if no specific chapters were listed) with status: "covered", "partial", or "missing".
3. Produce a clear, actionable step-by-step revision plan tailored to the verified chapters.
4. Generate ${exerciseCount} high-quality practice exercises (mix of "mcq" with exactly 4 distinct choices and "open" questions) at difficulty level: ${diffLabel}.
5. Every exercise MUST include a helpful hint, a clear complete modelAnswer, and a concise pedagogical explanation. For "mcq", modelAnswer MUST match the exact text of the correct choice.

Required JSON schema:
{
  "title": "Short clear revision title",
  "subject": "Subject name (e.g., Mathématiques, Informatique, Droit...)",
  "summary": "2-4 sentence overview of what is covered and what the student should focus on",
  "chapterCheck": [
    {
      "chapter": "Chapter name",
      "status": "covered" | "partial" | "missing",
      "notes": "Brief verification note explaining what was found or missing in the PDF",
      "keyPoints": ["Key concept 1", "Key concept 2"]
    }
  ],
  "revisionPlan": [
    {
      "step": 1,
      "title": "Step title",
      "durationMinutes": 25,
      "objective": "Clear measurable study objective",
      "keyConcepts": ["Concept A", "Concept B"],
      "tips": "Practical memorization or exam tip"
    }
  ],
  "exercises": [
    {
      "number": 1,
      "type": "mcq" | "open",
      "chapter": "Related chapter name",
      "difficulty": "facile" | "moyen" | "avance",
      "question": "Clear exercise statement",
      "choices": ["Option A", "Option B", "Option C", "Option D"],
      "hint": "Helpful hint without giving away the answer",
      "modelAnswer": "Exact correct choice (if mcq) or complete expected solution (if open)",
      "explanation": "Why this answer is correct and key takeaway"
    }
  ]
}`;

  const userPrompt = [
    instructions
      ? `CONSIGNES / CHAPITRES DEMANDÉS PAR LE PROFESSEUR :\n${instructions}`
      : `CONSIGNES : Aucun chapitre précis indiqué ; détecte automatiquement les principaux chapitres du cours PDF.`,
    referenceUrl
      ? `LIEN FOURNI PAR L'ÉTUDIANT : ${referenceUrl}\n${
          referenceText
            ? `CONTENU EXTRAIT DU LIEN :\n${referenceText}`
            : `(Le contenu du lien n'a pas pu être téléchargé automatiquement ; tiens compte de l'URL et des consignes ci-dessus.)`
        }`
      : '',
    combinedCourseText ? `CONTENU DES COURS PDF :\n${combinedCourseText}` : '',
    validImages.length > 0
      ? `PHOTOS DE COURS / NOTES MANUSCRITES JOINTES : ${validImages.length} image(s) jointe(s) à ce message. Lis attentivement chaque page manuscrite, schéma, tableau ou formule présente sur ces photos et combine-les avec les cours PDF ci-dessus.`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const preferLongContext = userPrompt.length > 22000;
  const llmResult = await generateFreeJson({
    systemPrompt,
    userPrompt,
    images: validImages.length > 0 ? validImages : undefined,
    preferLongContext,
    maxTokens: 4096,
    temperature: 0.25,
  });

  if (!llmResult) {
    throw new Error(
      language === 'en'
        ? 'AI providers are temporarily busy. Please try again in a few seconds.'
        : "Les services IA gratuits sont temporairement saturés. Réessayez dans quelques secondes.",
    );
  }

  const raw = llmResult.data;
  const now = Date.now();

  const chapterCheck: ChapterCheckItem[] = Array.isArray(raw.chapterCheck)
    ? (raw.chapterCheck as Array<Record<string, unknown>>)
        .map((c): ChapterCheckItem => {
          const st = String(c?.status || 'covered');
          const status: ChapterCoverageStatus =
            st === 'missing' || st === 'partial' ? st : 'covered';
          return {
            chapter: String(c?.chapter || 'Chapitre').trim(),
            status,
            notes: String(c?.notes || '').trim(),
            keyPoints: Array.isArray(c?.keyPoints)
              ? c.keyPoints.map((k) => String(k).trim()).filter(Boolean).slice(0, 6)
              : [],
          };
        })
        .filter((c) => Boolean(c.chapter))
    : [];

  const revisionPlan: RevisionPlanStep[] = Array.isArray(raw.revisionPlan)
    ? (raw.revisionPlan as Array<Record<string, unknown>>).map((p, idx) => ({
        step: Number(p?.step) || idx + 1,
        title: String(p?.title || `Étape ${idx + 1}`).trim(),
        durationMinutes: Math.max(10, Math.min(180, Number(p?.durationMinutes) || 25)),
        objective: String(p?.objective || '').trim(),
        keyConcepts: Array.isArray(p?.keyConcepts)
          ? p.keyConcepts.map((k) => String(k).trim()).filter(Boolean).slice(0, 6)
          : [],
        tips: String(p?.tips || '').trim(),
      }))
    : [];

  const exercises: StudyExercise[] = Array.isArray(raw.exercises)
    ? (raw.exercises as Array<Record<string, unknown>>)
        .map((ex, idx): StudyExercise => {
          const rawChoices = Array.isArray(ex?.choices)
            ? ex.choices.map((c) => String(c).trim()).filter(Boolean)
            : [];
          const type: ExerciseType =
            ex?.type === 'mcq' && rawChoices.length >= 2 ? 'mcq' : 'open';
          const exDiffRaw = String(ex?.difficulty || difficulty);
          const exDiff: StudyDifficulty =
            exDiffRaw === 'facile' || exDiffRaw === 'avance' ? exDiffRaw : 'moyen';

          return {
            id: `ex_${idx + 1}_${crypto.randomBytes(3).toString('hex')}`,
            number: Number(ex?.number) || idx + 1,
            type,
            chapter: String(ex?.chapter || chapterCheck[0]?.chapter || 'Général').trim(),
            difficulty: exDiff,
            question: String(ex?.question || '').trim(),
            ...(type === 'mcq' ? { choices: rawChoices.slice(0, 4) } : {}),
            hint: String(ex?.hint || '').trim(),
            modelAnswer: String(ex?.modelAnswer || '').trim(),
            explanation: String(ex?.explanation || '').trim(),
          };
        })
        .filter((ex) => Boolean(ex.question))
    : [];

  const session: StudySession = {
    id: `study_${crypto.randomUUID()}`,
    userId: input.userId,
    title:
      String(raw.title || '').trim() ||
      (sourceFileNames[0] ? `Révision — ${sourceFileNames[0]}` : 'Session de révision'),
    subject: String(raw.subject || 'Cours').trim(),
    language,
    difficulty,
    sourceFileIds,
    sourceFileNames,
    sourceImageCount: validImages.length,
    instructions,
    referenceUrl,
    referenceExcerptUsed: Boolean(referenceText),
    summary: String(raw.summary || '').trim(),
    chapterCheck,
    revisionPlan,
    exercises,
    provider: llmResult.provider,
    createdAtMs: now,
    updatedAtMs: now,
  };

  await persistSession(session);
  return session;
}

export async function gradeStudyExercise(params: {
  userId: string;
  sessionId: string;
  exerciseId: string;
  userAnswer: string;
}): Promise<{ exercise: StudyExercise; session: StudySession }> {
  const session = await getUserStudySession(params.userId, params.sessionId);
  if (!session) {
    throw new Error('Session de révision introuvable.');
  }

  const exercise = session.exercises.find((e) => e.id === params.exerciseId);
  if (!exercise) {
    throw new Error('Exercice introuvable dans cette session.');
  }

  const trimmedAnswer = String(params.userAnswer || '').trim();
  if (!trimmedAnswer) {
    throw new Error('Veuillez saisir ou sélectionner une réponse avant la correction.');
  }

  let feedback: ExerciseFeedback;

  if (exercise.type === 'mcq') {
    const normalizedUser = trimmedAnswer.toLowerCase().trim();
    const normalizedModel = exercise.modelAnswer.toLowerCase().trim();
    const isExact =
      normalizedUser === normalizedModel ||
      normalizedModel.startsWith(normalizedUser) ||
      normalizedUser.startsWith(normalizedModel);

    feedback = {
      isCorrect: isExact,
      status: isExact ? 'correct' : 'incorrect',
      score: isExact ? 100 : 0,
      feedback: isExact
        ? session.language === 'en'
          ? 'Correct answer! Well done.'
          : 'Bonne réponse ! Bravo, tu maîtrises ce point.'
        : session.language === 'en'
          ? `Not quite. The right choice is "${exercise.modelAnswer}".`
          : `Pas tout à fait. La bonne réponse était : « ${exercise.modelAnswer} ».`,
      strengths: isExact
        ? [session.language === 'en' ? 'Concept properly identified' : 'Notion bien comprise']
        : [],
      improvements: isExact
        ? []
        : [
            exercise.explanation ||
              (session.language === 'en'
                ? 'Review the chapter summary before retrying.'
                : 'Relis le point clé du chapitre correspondant.'),
          ],
      correctedAnswer: exercise.modelAnswer,
      gradedAtMs: Date.now(),
    };
  } else {
    const langLabel = session.language === 'en' ? 'English' : 'French';
    const systemPrompt = `You are a supportive and rigorous teacher grading a student's answer in ${langLabel}.
Evaluate the student's answer fairly based on meaning and correctness (not exact wording).
Return STRICTLY valid JSON:
{
  "isCorrect": true | false,
  "status": "correct" | "partial" | "incorrect",
  "score": 0 to 100,
  "feedback": "Clear, encouraging 2-3 sentence evaluation explaining why",
  "strengths": ["What the student got right"],
  "improvements": ["What is missing or needs correction"],
  "correctedAnswer": "Clean model answer the student can learn from"
}`;

    const userPrompt = `Matière : ${session.subject}
Chapitre : ${exercise.chapter}
Question : ${exercise.question}
Réponse attendue (référence) : ${exercise.modelAnswer}
Explication pédagogique : ${exercise.explanation}

Réponse de l'étudiant :
${trimmedAnswer}`;

    const llmRes = await generateFreeJson({
      systemPrompt,
      userPrompt,
      maxTokens: 1200,
      temperature: 0.15,
    });

    if (llmRes?.data) {
      const d = llmRes.data;
      const rawScore = Math.max(0, Math.min(100, Math.round(Number(d.score) || 0)));
      const rawStatus = String(d.status || '');
      const status: GradeStatus =
        rawStatus === 'correct' || rawStatus === 'partial' || rawStatus === 'incorrect'
          ? rawStatus
          : rawScore >= 75
            ? 'correct'
            : rawScore >= 40
              ? 'partial'
              : 'incorrect';

      feedback = {
        isCorrect: status === 'correct' || Boolean(d.isCorrect && rawScore >= 70),
        status,
        score: rawScore,
        feedback: String(d.feedback || exercise.explanation).trim(),
        strengths: Array.isArray(d.strengths)
          ? d.strengths.map((s) => String(s).trim()).filter(Boolean).slice(0, 4)
          : [],
        improvements: Array.isArray(d.improvements)
          ? d.improvements.map((s) => String(s).trim()).filter(Boolean).slice(0, 4)
          : [],
        correctedAnswer: String(d.correctedAnswer || exercise.modelAnswer).trim(),
        gradedAtMs: Date.now(),
      };
    } else {
      // Secours hors-ligne si toutes les API IA sont temporairement indisponibles
      feedback = {
        isCorrect: false,
        status: 'partial',
        score: 50,
        feedback:
          session.language === 'en'
            ? 'AI grading is temporarily busy. Compare your answer with the reference solution below.'
            : "Correction IA temporairement indisponible : compare ta réponse avec le corrigé type ci-dessous.",
        strengths: [],
        improvements: [exercise.explanation],
        correctedAnswer: exercise.modelAnswer,
        gradedAtMs: Date.now(),
      };
    }
  }

  exercise.userAnswer = trimmedAnswer;
  exercise.feedback = feedback;
  session.updatedAtMs = Date.now();
  await persistSession(session);

  return { exercise, session };
}

export function buildStudyWorksheetHtml(session: StudySession, includeAnswers: boolean): string {
  const isEn = session.language === 'en';
  const dateStr = new Date(session.createdAtMs).toLocaleDateString(isEn ? 'en-US' : 'fr-FR', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const chaptersHtml = session.chapterCheck
    .map((c) => {
      const badgeColor =
        c.status === 'covered' ? '#059669' : c.status === 'partial' ? '#D97706' : '#DC2626';
      const badgeLabel =
        c.status === 'covered'
          ? isEn
            ? 'Covered'
            : 'Couvert'
          : c.status === 'partial'
            ? isEn
              ? 'Partial'
              : 'Partiel'
            : isEn
              ? 'Missing'
              : 'Manquant';
      return `<div class="chapter-item">
        <div class="chapter-head">
          <strong>${escapeHtml(c.chapter)}</strong>
          <span class="badge" style="color:${badgeColor};border-color:${badgeColor}33;background:${badgeColor}14;">${badgeLabel}</span>
        </div>
        <p>${escapeHtml(c.notes)}</p>
      </div>`;
    })
    .join('');

  const planHtml = session.revisionPlan
    .map(
      (step) => `<div class="plan-step">
        <div class="plan-head">
          <strong>${step.step}. ${escapeHtml(step.title)}</strong>
          <span class="duration">${step.durationMinutes} min</span>
        </div>
        <p>${escapeHtml(step.objective)}</p>
        ${
          step.keyConcepts.length > 0
            ? `<div class="chips">${step.keyConcepts.map((k) => `<span class="chip">${escapeHtml(k)}</span>`).join('')}</div>`
            : ''
        }
      </div>`,
    )
    .join('');

  const exercisesHtml = session.exercises
    .map((ex) => {
      const choicesHtml =
        ex.type === 'mcq' && ex.choices?.length
          ? `<ul class="choices">${ex.choices
              .map((choice, i) => `<li><span class="box">${String.fromCharCode(65 + i)}</span> ${escapeHtml(choice)}</li>`)
              .join('')}</ul>`
          : `<div class="answer-lines"><div></div><div></div><div></div><div></div></div>`;

      return `<div class="exercise-card">
        <div class="exercise-meta">
          <span class="ex-num">${isEn ? 'Exercise' : 'Exercice'} ${ex.number}</span>
          <span class="ex-tag">${escapeHtml(ex.chapter)} · ${escapeHtml(ex.difficulty)}</span>
        </div>
        <p class="ex-question">${escapeHtml(ex.question)}</p>
        ${choicesHtml}
        ${ex.hint ? `<p class="hint"><strong>${isEn ? 'Hint:' : 'Indice :'}</strong> ${escapeHtml(ex.hint)}</p>` : ''}
      </div>`;
    })
    .join('');

  const answersHtml = includeAnswers
    ? `<div class="page-break"></div>
      <h2>${isEn ? 'Answer Key & Explanations' : 'Corrigé & Explications'}</h2>
      ${session.exercises
        .map(
          (ex) => `<div class="answer-card">
            <strong>${isEn ? 'Exercise' : 'Exercice'} ${ex.number} — ${escapeHtml(ex.chapter)}</strong>
            <p class="model-ans">${escapeHtml(ex.modelAnswer)}</p>
            <p class="expl">${escapeHtml(ex.explanation)}</p>
          </div>`,
        )
        .join('')}`
    : '';

  return `<!DOCTYPE html>
<html lang="${session.language}">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(session.title)} — Wapier</title>
  <style>
    @page { margin: 18mm; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0F172A; line-height: 1.5; font-size: 12.5px; margin: 0; }
    .header { border-bottom: 2px solid #10B981; padding-bottom: 12px; margin-bottom: 18px; display: flex; justify-content: space-between; align-items: flex-end; }
    .brand { font-size: 11px; font-weight: 800; color: #059669; text-transform: uppercase; letter-spacing: 1px; }
    h1 { font-size: 20px; margin: 4px 0 4px; color: #0F172A; }
    .meta { color: #64748B; font-size: 11px; }
    h2 { font-size: 14px; color: #059669; text-transform: uppercase; letter-spacing: 0.6px; margin: 20px 0 10px; border-bottom: 1px solid #E2E8F0; padding-bottom: 4px; }
    .summary { background: #F8FAFC; border-left: 3px solid #10B981; padding: 10px 12px; border-radius: 6px; margin-bottom: 14px; }
    .chapter-item, .plan-step, .exercise-card, .answer-card { border: 1px solid #E2E8F0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; page-break-inside: avoid; }
    .chapter-head, .plan-head, .exercise-meta { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; }
    .badge { font-size: 10px; font-weight: 700; padding: 2px 8px; border-radius: 99px; border: 1px solid; }
    .duration { font-size: 11px; font-weight: 700; color: #059669; background: #ECFDF5; padding: 2px 8px; border-radius: 99px; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .chip { font-size: 10.5px; background: #F1F5F9; color: #334155; padding: 2px 8px; border-radius: 6px; }
    .ex-num { font-weight: 800; color: #0F172A; font-size: 13px; }
    .ex-tag { font-size: 10.5px; color: #64748B; }
    .ex-question { font-weight: 600; margin: 6px 0 8px; font-size: 13px; }
    .choices { list-style: none; padding: 0; margin: 6px 0; }
    .choices li { margin-bottom: 5px; display: flex; align-items: center; gap: 8px; }
    .box { display: inline-flex; width: 20px; height: 20px; border: 1.5px solid #94A3B8; border-radius: 5px; align-items: center; justify-content: center; font-weight: 700; font-size: 11px; color: #475569; }
    .answer-lines div { height: 22px; border-bottom: 1px dashed #CBD5E1; }
    .hint { font-size: 11px; color: #64748B; margin-top: 8px; margin-bottom: 0; }
    .model-ans { font-weight: 600; color: #065F46; margin: 6px 0 4px; }
    .expl { color: #475569; margin: 0; }
    .page-break { page-break-before: always; }
    p { margin: 4px 0; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <div class="brand">Wapier · ${isEn ? 'AI Study Sheet' : 'Fiche de Révision IA'}</div>
      <h1>${escapeHtml(session.title)}</h1>
      <div class="meta">${escapeHtml(session.subject)} · ${dateStr} · ${escapeHtml(session.sourceFileNames.join(', '))}</div>
    </div>
  </div>
  ${session.summary ? `<div class="summary">${escapeHtml(session.summary)}</div>` : ''}
  ${chaptersHtml ? `<h2>${isEn ? 'Chapter Check' : 'Vérification des chapitres'}</h2>${chaptersHtml}` : ''}
  ${planHtml ? `<h2>${isEn ? 'Revision Plan' : 'Plan de révision'}</h2>${planHtml}` : ''}
  <h2>${isEn ? 'Practice Exercises' : 'Exercices pratiques'}</h2>
  ${exercisesHtml}
  ${answersHtml}
</body>
</html>`;
}
