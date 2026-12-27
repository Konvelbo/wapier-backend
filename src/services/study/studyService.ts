import crypto from 'crypto';
import fs from 'fs';

import { generateFreeJson, MultimodalImagePart } from '../ai/freeLlm';
import { CloudflareD1 } from '../db/cloudflareD1';
import { Store } from '../db/store';
import { isValidPdfBuffer } from '../whatsapp/mediaExtractor';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse/lib/pdf-parse.js');

export type StudyDifficulty = 'facile' | 'moyen' | 'avance';
export type StudyMode = 'exam' | 'express';
export type StudyDayKind = 'study' | 'mock_exam' | 'memo';
export type ChapterCoverageStatus = 'covered' | 'partial' | 'missing';
export type ExerciseType = 'mcq' | 'open';
export type GradeStatus = 'correct' | 'partial' | 'incorrect';

export const MIN_DAILY_EXERCISES = 15;
export const MAX_DAILY_EXERCISES = 30;
export const EXERCISE_BATCH_STEP = 5;

export interface StudyFormulaItem {
  label: string;
  expression: string;
  whenToUse: string;
}

export interface StudyTipItem {
  title: string;
  detail: string;
  category: 'method' | 'exam' | 'memory';
}

export interface StudyTipsPack {
  formulas: StudyFormulaItem[];
  tips: StudyTipItem[];
  commonMistakes: string[];
}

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

export interface StudyDayPlan {
  dayNumber: number;
  dateIso: string;
  title: string;
  focus: string;
  kind: StudyDayKind;
  chapters: string[];
  targetExerciseCount: number;
  exercisesGenerated: boolean;
  memoPoints?: string[];
}

export interface ExerciseFeedback {
  isCorrect: boolean;
  status: GradeStatus;
  score: number;
  feedback: string;
  detectedSteps?: string[];
  strengths: string[];
  improvements: string[];
  correctedAnswer: string;
  gradedAtMs: number;
}

export interface StudyExercise {
  id: string;
  number: number;
  dayNumber?: number;
  type: ExerciseType;
  chapter: string;
  difficulty: StudyDifficulty;
  requiresCalculation?: boolean;
  question: string;
  choices?: string[];
  hint: string;
  modelAnswer: string;
  explanation: string;
  userAnswer?: string;
  submittedViaPhoto?: boolean;
  feedback?: ExerciseFeedback;
}

export interface StudySession {
  id: string;
  userId: string;
  title: string;
  subject: string;
  language: 'fr' | 'en';
  difficulty: StudyDifficulty;
  studyMode?: StudyMode;
  examDateMs?: number | null;
  dailyNotifications?: boolean;
  reminderHour?: number;
  dailyExerciseCount?: number;
  isMathOrCalcSubject?: boolean;
  sourceFileIds: string[];
  sourceFileNames: string[];
  sourceImageCount?: number;
  instructions: string;
  referenceUrl: string | null;
  referenceExcerptUsed: boolean;
  summary: string;
  studyTips?: StudyTipsPack;
  chapterCheck: ChapterCheckItem[];
  revisionPlan: RevisionPlanStep[];
  days?: StudyDayPlan[];
  exercises: StudyExercise[];
  /** Extrait compact du cours conservé pour générer les jours suivants et les lots +5 */
  courseContextExcerpt?: string;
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
  studyMode?: StudyMode;
  examDateMs?: number | null;
  daysCount?: number;
  isMathOrCalcSubject?: boolean;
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

function normalizeDailyExerciseCount(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return MIN_DAILY_EXERCISES;
  const clamped = Math.min(MAX_DAILY_EXERCISES, Math.max(MIN_DAILY_EXERCISES, Math.round(n)));
  const snapped = Math.round((clamped - MIN_DAILY_EXERCISES) / EXERCISE_BATCH_STEP) * EXERCISE_BATCH_STEP + MIN_DAILY_EXERCISES;
  return Math.min(MAX_DAILY_EXERCISES, Math.max(MIN_DAILY_EXERCISES, snapped));
}

function cleanLatexToReadableMath(input: string): string {
  let out = String(input || '').trim();
  if (!out) return '';
  // 1. Nettoyer d'abord les accolades internes (indices, exposants, \text) avant \frac
  out = out
    .replace(/\\text\{([^{}]*)\}/g, ' $1 ')
    .replace(/\\mathrm\{([^{}]*)\}/g, '$1')
    .replace(/_\{([^{}]+)\}/g, '_$1')
    .replace(/\^\{2\}/g, '²')
    .replace(/\^\{3\}/g, '³')
    .replace(/\^\{([^{}]+)\}/g, '^$1')
    .replace(/\\,|\\;|\\:|\\!/g, ' ');
  // 2. Convertir les fractions LaTeX simples ou imbriquées : \frac{a}{b} -> (a) / (b)
  for (let i = 0; i < 4; i++) {
    out = out
      .replace(/([A-Za-z0-9_)])\s*\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '$1 × ($2) / ($3)')
      .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1) / ($2)');
  }
  out = out
    .replace(/\\sqrt\{([^{}]+)\}/g, '√($1)')
    .replace(/\\times/g, ' × ')
    .replace(/\\cdot/g, ' · ')
    .replace(/\\div/g, ' ÷ ')
    .replace(/\\pm/g, ' ± ')
    .replace(/\\leq|\\le/g, ' ≤ ')
    .replace(/\\geq|\\ge/g, ' ≥ ')
    .replace(/\\neq|\\ne/g, ' ≠ ')
    .replace(/\\approx/g, ' ≈ ')
    .replace(/\\to|\\rightarrow/g, ' → ')
    .replace(/\\Omega/g, 'Ω')
    .replace(/\\omega/g, 'ω')
    .replace(/\\pi/g, 'π')
    .replace(/\\alpha/g, 'α')
    .replace(/\\beta/g, 'β')
    .replace(/\\Delta/g, 'Δ')
    .replace(/\\theta/g, 'θ')
    .replace(/\\mu/g, 'μ')
    .replace(/\\infty/g, '∞')
    .replace(/\$/g, '')
    .replace(/\s*=\s*/g, ' = ')
    .replace(/\s+/g, ' ')
    .trim();
  return out;
}

function normalizeStudyTips(raw: unknown): StudyTipsPack {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const formulas: StudyFormulaItem[] = Array.isArray(obj.formulas)
    ? (obj.formulas as Array<Record<string, unknown>>)
        .map((f) => ({
          label: cleanLatexToReadableMath(String(f?.label || '')),
          expression: cleanLatexToReadableMath(String(f?.expression || '')),
          whenToUse: cleanLatexToReadableMath(String(f?.whenToUse || '')),
        }))
        .filter((f) => Boolean(f.label && f.expression))
        .slice(0, 10)
    : [];

  const tips: StudyTipItem[] = Array.isArray(obj.tips)
    ? (obj.tips as Array<Record<string, unknown>>)
        .map((tp): StudyTipItem => {
          const catRaw = String(tp?.category || 'method');
          const category: StudyTipItem['category'] =
            catRaw === 'exam' || catRaw === 'memory' ? catRaw : 'method';
          return {
            title: cleanLatexToReadableMath(String(tp?.title || '')),
            detail: cleanLatexToReadableMath(String(tp?.detail || '')),
            category,
          };
        })
        .filter((tp) => Boolean(tp.title && tp.detail))
        .slice(0, 10)
    : [];

  const commonMistakes: string[] = Array.isArray(obj.commonMistakes)
    ? obj.commonMistakes
        .map((m) => cleanLatexToReadableMath(String(m || '')))
        .filter(Boolean)
        .slice(0, 8)
    : [];

  return { formulas, tips, commonMistakes };
}

function deduplicateAndNumberExercises(
  existing: StudyExercise[],
  incoming: StudyExercise[],
  dayNumber: number,
  maxTotalForDay: number,
): StudyExercise[] {
  const seen = new Set(
    existing.map((e) => e.question.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 80)),
  );
  const combined = [...existing];
  for (const ex of incoming) {
    if (combined.length >= maxTotalForDay) break;
    const key = ex.question.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    combined.push({
      ...ex,
      dayNumber,
      number: combined.length + 1,
    });
  }
  return combined.map((ex, idx) => ({ ...ex, dayNumber, number: idx + 1 }));
}

function escapeHtml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toIsoDateLocal(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function detectMathOrCalcFromText(subject: string, textSample: string): boolean {
  const s = `${subject} ${textSample.slice(0, 2500)}`.toLowerCase();
  return /\b(math|mathématiques|mathematiques|algèbre|algebre|analyse|calcul|dérivée|derivee|intégrale|integrale|matrice|équation|equation|probabilité|probabilite|statistique|trigonom|géométrie|geometrie|physique|électronique|electronique|électrotechnique|electrotechnique|thévenin|thevenin|norton|kirchhoff|ohm|circuit|impédance|impedance|résistance|resistance|comptabilité|comptabilite|bilan|numération|numeration|binaire|hexadécimal)\b/i.test(
    s,
  );
}

function detectExerciseRequiresCalculation(
  question: string,
  modelAnswer: string,
  aiFlag: unknown,
  subjectIsMathOrCalc: boolean,
): boolean {
  if (typeof aiFlag === 'boolean') return aiFlag;
  const combined = `${question} ${modelAnswer}`.toLowerCase();
  const hasMathCue =
    /(\b(calculer|calculez|résoudre|resoudre|démontrer|demontrer|déterminer la valeur|simplifier|dériver|intégrer|convertir en binaire|équation|equation|fonction|somme|produit|tension|courant|intensité|résistance|puissance|intégrale|matrice|système|limite|probabilité|formule|trouvez x|solve|calculate|compute|derive|integrate)\b|[=+\-*/^√∫∑]|x\^|\d+\s*(v|a|ω|ohm|hz|km|m\/s|%|€|fcfa))/i.test(
      combined,
    );
  return subjectIsMathOrCalc ? hasMathCue : false;
}

function normalizeExercisesBatch(
  rawList: unknown,
  options: {
    dayNumber: number;
    startNumber: number;
    defaultDifficulty: StudyDifficulty;
    defaultChapter: string;
    subjectIsMathOrCalc: boolean;
  },
): StudyExercise[] {
  if (!Array.isArray(rawList)) return [];
  const out: StudyExercise[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const ex = rawList[i] as Record<string, unknown> | null;
    if (!ex || typeof ex !== 'object') continue;
    const question = String(ex.question || '').trim();
    if (!question) continue;

    const rawChoices = Array.isArray(ex.choices)
      ? ex.choices.map((c) => String(c).trim()).filter(Boolean)
      : [];
    const type: ExerciseType = ex.type === 'mcq' && rawChoices.length >= 2 ? 'mcq' : 'open';
    const exDiffRaw = String(ex.difficulty || options.defaultDifficulty);
    const exDiff: StudyDifficulty =
      exDiffRaw === 'facile' || exDiffRaw === 'avance' ? exDiffRaw : 'moyen';
    const modelAnswer = String(ex.modelAnswer || '').trim();
    const requiresCalculation =
      type === 'open'
        ? detectExerciseRequiresCalculation(
            question,
            modelAnswer,
            ex.requiresCalculation,
            options.subjectIsMathOrCalc,
          )
        : false;

    out.push({
      id: `ex_d${options.dayNumber}_${options.startNumber + out.length}_${crypto.randomBytes(3).toString('hex')}`,
      number: options.startNumber + out.length,
      dayNumber: options.dayNumber,
      type,
      chapter: String(ex.chapter || options.defaultChapter || 'Général').trim(),
      difficulty: exDiff,
      requiresCalculation,
      question,
      ...(type === 'mcq' ? { choices: rawChoices.slice(0, 4) } : {}),
      hint: String(ex.hint || '').trim(),
      modelAnswer:
        type === 'mcq' && rawChoices.length > 0 && !modelAnswer ? rawChoices[0] : modelAnswer,
      explanation: String(ex.explanation || '').trim(),
    });
  }
  return out;
}

function buildScheduleSkeleton(
  studyMode: StudyMode,
  examDateMs: number | null,
  language: 'fr' | 'en',
): Array<{ dayNumber: number; dateIso: string; kind: StudyDayKind }> {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayMs = today.getTime();
  const ONE_DAY = 24 * 60 * 60 * 1000;

  if (studyMode !== 'exam' || !examDateMs) {
    return [{ dayNumber: 1, dateIso: toIsoDateLocal(todayMs), kind: 'study' }];
  }

  const examDay = new Date(examDateMs);
  examDay.setHours(0, 0, 0, 0);
  const diffDays = Math.round((examDay.getTime() - todayMs) / ONE_DAY);
  const totalDays = Math.max(1, Math.min(14, diffDays + 1));

  if (totalDays === 1) {
    return [{ dayNumber: 1, dateIso: toIsoDateLocal(todayMs), kind: 'mock_exam' }];
  }
  if (totalDays === 2) {
    return [
      { dayNumber: 1, dateIso: toIsoDateLocal(todayMs), kind: 'study' },
      { dayNumber: 2, dateIso: toIsoDateLocal(todayMs + ONE_DAY), kind: 'mock_exam' },
    ];
  }

  const days: Array<{ dayNumber: number; dateIso: string; kind: StudyDayKind }> = [];
  for (let i = 0; i < totalDays; i++) {
    const isExamDay = i === totalDays - 1;
    const isEve = i === totalDays - 2;
    days.push({
      dayNumber: i + 1,
      dateIso: toIsoDateLocal(todayMs + i * ONE_DAY),
      kind: isExamDay ? 'memo' : isEve ? 'mock_exam' : 'study',
    });
  }
  void language;
  return days;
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
    studyMode: s.studyMode || 'express',
    examDateMs: s.examDateMs ?? null,
    daysCount: s.days?.length || 1,
    isMathOrCalcSubject: Boolean(s.isMathOrCalcSubject),
    sourceFileNames: s.sourceFileNames,
    exercisesCount: s.exercises.length,
    answeredCount: graded.length,
    averageScore: avg,
    createdAtMs: s.createdAtMs,
    updatedAtMs: s.updatedAtMs,
  };
}

function sanitizeSessionForClient(session: StudySession): StudySession {
  // Ne pas renvoyer le gros texte brut `courseContextExcerpt` dans la réponse mobile
  const { courseContextExcerpt: _hidden, ...rest } = session;
  void _hidden;
  return rest;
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

async function getRawUserStudySession(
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

export async function getUserStudySession(
  userId: string,
  sessionId: string,
): Promise<StudySession | null> {
  const session = await getRawUserStudySession(userId, sessionId);
  return session ? sanitizeSessionForClient(session) : null;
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

async function generateSupplementalExercises(params: {
  language: 'fr' | 'en';
  subject: string;
  difficulty: StudyDifficulty;
  dayTitle: string;
  dayFocus: string;
  dayChapters: string[];
  dayNumber: number;
  count: number;
  startNumber: number;
  courseContext: string;
  instructions: string;
  existingQuestions: string[];
  weakTopics: string[];
  subjectIsMathOrCalc: boolean;
}): Promise<StudyExercise[]> {
  const langLabel = params.language === 'en' ? 'English' : 'French';
  const diffLabel =
    params.difficulty === 'facile'
      ? 'Facile (bases et compréhension)'
      : params.difficulty === 'avance'
        ? 'Examen (niveau contrôle / sujet officiel)'
        : 'Moyen (application et maîtrise)';

  const mcqCount = Math.max(1, Math.round(params.count * 0.55));
  const openCount = Math.max(1, params.count - mcqCount);

  const systemPrompt = `You are Wapier Study AI, an expert academic tutor.
Respond strictly in ${langLabel} with valid JSON matching the exact schema below.
Generate EXACTLY ${params.count} NEW practice exercises (${mcqCount} "mcq" with 4 distinct choices + ${openCount} "open" exercises) at difficulty "${diffLabel}".
Rules:
1. NEVER repeat or paraphrase any question from the existing questions list.
2. Set "requiresCalculation": true ONLY for "open" exercises that genuinely involve math, equations, formulas, numerical calculations, circuits, or step-by-step derivations where writing on paper helps. For pure theory/definitions/languages/law or MCQ, set "requiresCalculation": false.
3. For every "mcq", "modelAnswer" MUST match the EXACT text of the right choice.
4. Keep every question crisp, exam-relevant, and self-contained.

Required JSON schema:
{
  "exercises": [
    {
      "type": "mcq" | "open",
      "chapter": "Chapter name",
      "difficulty": "facile" | "moyen" | "avance",
      "requiresCalculation": true | false,
      "question": "Clear exercise statement",
      "choices": ["Option A", "Option B", "Option C", "Option D"],
      "hint": "Concise helpful hint",
      "modelAnswer": "Exact correct choice (if mcq) or complete expected solution (if open)",
      "explanation": "Concise key takeaway"
    }
  ]
}`;

  const userPrompt = [
    `MATIÈRE : ${params.subject}`,
    `JOUR ${params.dayNumber} : ${params.dayTitle}`,
    params.dayFocus ? `OBJECTIF DU JOUR : ${params.dayFocus}` : '',
    params.dayChapters.length > 0 ? `CHAPITRES CIBLÉS : ${params.dayChapters.join(', ')}` : '',
    params.instructions ? `CONSIGNES DU PROF : ${params.instructions}` : '',
    params.weakTopics.length > 0
      ? `NOTIONS À RENFORCER (erreurs récentes de l'étudiant) :\n- ${params.weakTopics.slice(0, 8).join('\n- ')}`
      : '',
    params.existingQuestions.length > 0
      ? `QUESTIONS DÉJÀ GÉNÉRÉES (NE PAS RÉPÉTER) :\n- ${params.existingQuestions.slice(-25).join('\n- ')}`
      : '',
    params.courseContext ? `EXTRAIT DU COURS :\n${params.courseContext.slice(0, 14000)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const llmRes = await generateFreeJson({
    systemPrompt,
    userPrompt,
    maxTokens: Math.min(6000, 750 * params.count),
    temperature: 0.35,
  });

  if (!llmRes?.data) return [];

  return normalizeExercisesBatch(llmRes.data.exercises, {
    dayNumber: params.dayNumber,
    startNumber: params.startNumber,
    defaultDifficulty: params.difficulty,
    defaultChapter: params.dayChapters[0] || params.dayTitle,
    subjectIsMathOrCalc: params.subjectIsMathOrCalc,
  });
}

export interface GenerateStudyInput {
  userId: string;
  fileIds?: string[];
  uploadedPdfs?: Array<{ fileName: string; base64Content: string }>;
  noteImages?: Array<{ fileName?: string; mimeType?: string; base64Content: string }>;
  instructions?: string;
  language?: 'fr' | 'en';
  difficulty?: StudyDifficulty;
  studyMode?: StudyMode;
  examDateMs?: number | null;
  dailyNotifications?: boolean;
  reminderHour?: number;
  dailyExerciseCount?: number;
}

export async function generateStudySession(input: GenerateStudyInput): Promise<StudySession> {
  const language: 'fr' | 'en' = input.language === 'en' ? 'en' : 'fr';
  const difficulty: StudyDifficulty =
    input.difficulty === 'facile' || input.difficulty === 'avance' ? input.difficulty : 'moyen';
  const studyMode: StudyMode = input.studyMode === 'exam' ? 'exam' : 'express';
  const examDateMs =
    studyMode === 'exam' && typeof input.examDateMs === 'number' && Number.isFinite(input.examDateMs)
      ? input.examDateMs
      : null;
  const dailyNotifications = studyMode === 'exam' ? Boolean(input.dailyNotifications) : false;
  const reminderHour =
    typeof input.reminderHour === 'number' && input.reminderHour >= 0 && input.reminderHour <= 23
      ? Math.floor(input.reminderHour)
      : 18;
  const dailyExerciseCount = normalizeDailyExerciseCount(input.dailyExerciseCount);
  const instructions = String(input.instructions || '').trim();

  const sourceFileIds: string[] = [];
  const sourceFileNames: string[] = [];
  const courseSections: string[] = [];

  // 1. Extraire le texte des PDF sélectionnés dans la bibliothèque Wapier
  const requestedIds = Array.isArray(input.fileIds) ? input.fileIds.slice(0, 5) : [];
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
        `=== DOCUMENT PDF : ${record.cleanTitle} (Dossier : ${record.folderName}, Type : ${record.docType}) ===\n${extracted.slice(0, 20000)}`,
      );
    } else {
      courseSections.push(
        `=== DOCUMENT PDF : ${record.cleanTitle} (Dossier : ${record.folderName}, Type : ${record.docType}) ===\n[Métadonnées uniquement disponibles.]`,
      );
    }
  }

  // 2. Extraire le texte des PDF importés directement depuis le téléphone
  const uploaded = Array.isArray(input.uploadedPdfs) ? input.uploadedPdfs.slice(0, 4) : [];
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
      courseSections.push(`=== PDF IMPORTÉ : ${cleanName} ===\n${extracted.slice(0, 22000)}`);
    } else {
      courseSections.push(
        `=== PDF IMPORTÉ : ${cleanName} ===\n[PDF scanné : exploite le titre et les consignes/images jointes.]`,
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

  if (courseSections.length === 0 && validImages.length === 0 && instructions.length < 15) {
    throw new Error(
      language === 'en'
        ? 'Select at least one PDF or attach note photos to start your revision.'
        : 'Sélectionnez au moins un PDF ou ajoutez une photo de cours pour lancer votre révision.',
    );
  }

  const combinedCourseText = courseSections.join('\n\n');
  const skeleton = buildScheduleSkeleton(studyMode, examDateMs, language);
  const totalDays = skeleton.length;
  const langLabel = language === 'en' ? 'English' : 'French';
  const diffLabel =
    difficulty === 'facile'
      ? language === 'en'
        ? 'Easy (Foundational)'
        : 'Facile (bases et compréhension)'
      : difficulty === 'avance'
        ? language === 'en'
          ? 'Exam level (Challenging)'
          : 'Examen (sujets type contrôle / partiel)'
        : language === 'en'
          ? 'Medium (Application)'
          : 'Moyen (application et maîtrise)';

  const scheduleDescriptor = skeleton
    .map(
      (d) =>
        `Day ${d.dayNumber} (${d.dateIso}) -> kind="${d.kind}" (${
          d.kind === 'memo'
            ? 'Exam morning express memo sheet'
            : d.kind === 'mock_exam'
              ? 'Mock exam & targeted weakness review'
              : `Progressive chapter study + ${dailyExerciseCount} daily exercises`
        })`,
    )
    .join('\n');

  const systemPrompt = `You are Wapier Study AI, an expert university & high-school academic tutor.
Respond strictly in ${langLabel} with valid JSON matching the exact schema below.
Your job:
1. Detect the academic subject from the PDFs/images and set "isMathOrCalcSubject": true ONLY if the course involves Mathematics, Physics, Electronics/Circuits, Accounting calculations, or formal numerical problem-solving; otherwise false.
2. Verify each chapter covered in the course (or requested by the teacher) with status: "covered", "partial", or "missing".
3. Produce a high-value "studyTips" cheat-sheet tailored to this exact course:
   - "formulas": 4-7 essential formulas (for math/science/electronics) OR golden rules/definitions/syntax structures (for humanities/law/languages/CS), each with a crisp "label", clean "expression" in plain readable Unicode math (e.g., "U_AB = I_N × (R_N × R_C) / (R_N + R_C)", "Δ = b² - 4ac", using ×, ÷, √, Ω, ², ³ — NEVER raw LaTeX backslashes like \\frac or \\text), and concise "whenToUse".
   - "tips": 4-6 practical exam & study methods with "title", "detail", and "category" ("method" | "exam" | "memory").
   - "commonMistakes": 3-5 classic student traps to avoid on this course.
4. Build a clear ${totalDays}-day study roadmap matching the EXACT day numbers and kinds provided below.
   - For any day with kind="memo", include 5-7 crisp "memoPoints" (key formulas, rules, or definitions to reread on exam morning).
5. Generate the first 8 practice exercises for Day 1 (mix of 5 "mcq" with 4 distinct choices + 3 "open" exercises) at difficulty: ${diffLabel}.
   - Set "requiresCalculation": true ONLY on "open" exercises that require writing math/equations/calculations/circuits on paper. Set false for MCQ or pure theory/language/law questions.
   - For "mcq", "modelAnswer" MUST match the EXACT text of the right choice.

Required JSON schema:
{
  "title": "Short motivating revision title",
  "subject": "Detected subject name",
  "isMathOrCalcSubject": true | false,
  "summary": "2-3 sentence overview of the course and study strategy",
  "studyTips": {
    "formulas": [
      { "label": "Formula or rule name", "expression": "Exact formula or concise rule", "whenToUse": "When and how to apply it" }
    ],
    "tips": [
      { "title": "Short actionable tip", "detail": "Concrete advice the student can apply immediately", "category": "method" | "exam" | "memory" }
    ],
    "commonMistakes": ["Classic error 1 to avoid", "Classic error 2 to avoid"]
  },
  "chapterCheck": [
    {
      "chapter": "Chapter name",
      "status": "covered" | "partial" | "missing",
      "notes": "Brief verification note",
      "keyPoints": ["Key point 1", "Key point 2"]
    }
  ],
  "days": [
    {
      "dayNumber": 1,
      "title": "Short clear title for this day",
      "focus": "Clear goal for this day",
      "chapters": ["Chapter A"],
      "memoPoints": ["Formula or rule if kind is memo"]
    }
  ],
  "exercises": [
    {
      "type": "mcq" | "open",
      "chapter": "Chapter name",
      "difficulty": "facile" | "moyen" | "avance",
      "requiresCalculation": true | false,
      "question": "Clear exercise statement",
      "choices": ["Option A", "Option B", "Option C", "Option D"],
      "hint": "Helpful concise hint",
      "modelAnswer": "Exact correct choice (if mcq) or complete expected solution (if open)",
      "explanation": "Concise pedagogical explanation"
    }
  ]
}`;

  const userPrompt = [
    `MODE DE RÉVISION : ${studyMode === 'exam' ? `Préparation Examen (${totalDays} jour(s))` : 'Révision Express'}`,
    `PLANNING DES JOURS À RESPECTER :\n${scheduleDescriptor}`,
    instructions
      ? `CONSIGNES / CHAPITRES DU PROFESSEUR :\n${instructions}`
      : `CONSIGNES : Détecte automatiquement les chapitres clés du cours.`,
    combinedCourseText ? `CONTENU DES COURS PDF :\n${combinedCourseText}` : '',
    validImages.length > 0
      ? `PHOTOS DE COURS / NOTES MANUSCRITES JOINTES : ${validImages.length} image(s). Lis attentivement chaque page, formule ou schéma sur ces photos.`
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
    maxTokens: 6400,
    temperature: 0.25,
  });

  if (!llmResult) {
    throw new Error(
      language === 'en'
        ? 'AI providers are temporarily busy. Please try again in a few seconds.'
        : 'Les services IA gratuits sont temporairement saturés. Réessayez dans quelques secondes.',
    );
  }

  const raw = llmResult.data;
  const now = Date.now();
  const subject = String(raw.subject || 'Cours').trim();
  const isMathOrCalcSubject =
    typeof raw.isMathOrCalcSubject === 'boolean'
      ? raw.isMathOrCalcSubject
      : detectMathOrCalcFromText(subject, combinedCourseText);
  const studyTips = normalizeStudyTips(raw.studyTips);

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

  const rawDays = Array.isArray(raw.days)
    ? (raw.days as Array<Record<string, unknown>>)
    : [];

  const days: StudyDayPlan[] = skeleton.map((slot, idx) => {
    const match =
      rawDays.find((d) => Number(d?.dayNumber) === slot.dayNumber) || rawDays[idx] || {};
    const defaultTitle =
      slot.kind === 'memo'
        ? language === 'en'
          ? 'Exam Day — Express Memo'
          : 'Jour J — Fiche mémo express'
        : slot.kind === 'mock_exam'
          ? language === 'en'
            ? 'Mock Exam & Error Review'
            : 'Examen blanc & révision ciblée'
          : language === 'en'
            ? `Day ${slot.dayNumber} — Core Practice`
            : `Jour ${slot.dayNumber} — Pratique guidée`;

    const chapters = Array.isArray(match.chapters)
      ? match.chapters.map((c) => String(c).trim()).filter(Boolean).slice(0, 5)
      : chapterCheck[idx]?.chapter
        ? [chapterCheck[idx].chapter]
        : chapterCheck.slice(0, 2).map((c) => c.chapter);

    const memoPoints = Array.isArray(match.memoPoints)
      ? match.memoPoints.map((m) => String(m).trim()).filter(Boolean).slice(0, 8)
      : undefined;

    return {
      dayNumber: slot.dayNumber,
      dateIso: slot.dateIso,
      title: String(match.title || defaultTitle).trim(),
      focus: String(match.focus || '').trim(),
      kind: slot.kind,
      chapters,
      targetExerciseCount: slot.kind === 'memo' ? 0 : dailyExerciseCount,
      exercisesGenerated: slot.dayNumber === 1,
      ...(memoPoints && memoPoints.length > 0 ? { memoPoints } : {}),
    };
  });

  // Normaliser les exercices initiaux du Jour 1
  let day1Exercises = normalizeExercisesBatch(raw.exercises, {
    dayNumber: 1,
    startNumber: 1,
    defaultDifficulty: difficulty,
    defaultChapter: days[0]?.chapters[0] || chapterCheck[0]?.chapter || subject,
    subjectIsMathOrCalc: isMathOrCalcSubject,
  });

  const courseContextExcerpt = combinedCourseText.slice(0, 16000);

  // Compléter en parallèle le Jour 1 jusqu'au volume demandé (15, 20, 25 ou 30)
  if (day1Exercises.length < dailyExerciseCount) {
    const missing = dailyExerciseCount - day1Exercises.length;
    const angles = [
      'Compréhension des notions clés et QCM rapides',
      'Application directe, méthodes et calculs intermédiaires',
      'Problèmes avancés, cas limites et pièges d’examen',
    ];
    const chunks: number[] = [];
    let rem = missing;
    while (rem > 0) {
      const size = Math.min(8, rem);
      chunks.push(size);
      rem -= size;
    }

    const existingQuestions = day1Exercises.map((e) => e.question);
    const parallelBatches = await Promise.all(
      chunks.map((chunkSize, idx) =>
        generateSupplementalExercises({
          language,
          subject,
          difficulty,
          dayTitle: `${days[0]?.title || subject} — Axe ${idx + 1}`,
          dayFocus: `${days[0]?.focus || ''} · Priorité de ce lot : ${angles[idx % angles.length]}`.trim(),
          dayChapters: days[0]?.chapters || [],
          dayNumber: 1,
          count: chunkSize,
          startNumber: day1Exercises.length + idx * 8 + 1,
          courseContext: courseContextExcerpt,
          instructions,
          existingQuestions,
          weakTopics: [],
          subjectIsMathOrCalc: isMathOrCalcSubject,
        }).catch(() => [] as StudyExercise[]),
      ),
    );

    const flatExtra = parallelBatches.flat();
    if (flatExtra.length > 0) {
      day1Exercises = deduplicateAndNumberExercises(
        day1Exercises,
        flatExtra,
        1,
        dailyExerciseCount,
      );
    }

    // Passe de rattrapage rapide si la déduplication laisse un léger manque
    if (day1Exercises.length < dailyExerciseCount) {
      const topUp = await generateSupplementalExercises({
        language,
        subject,
        difficulty,
        dayTitle: days[0]?.title || subject,
        dayFocus: days[0]?.focus || '',
        dayChapters: days[0]?.chapters || [],
        dayNumber: 1,
        count: Math.min(8, dailyExerciseCount - day1Exercises.length),
        startNumber: day1Exercises.length + 1,
        courseContext: courseContextExcerpt,
        instructions,
        existingQuestions: day1Exercises.map((e) => e.question),
        weakTopics: [],
        subjectIsMathOrCalc: isMathOrCalcSubject,
      }).catch(() => [] as StudyExercise[]);
      if (topUp.length > 0) {
        day1Exercises = deduplicateAndNumberExercises(
          day1Exercises,
          topUp,
          1,
          dailyExerciseCount,
        );
      }
    }
  }

  // Mettre à jour `targetExerciseCount` du Jour 1
  if (days[0]) {
    days[0].targetExerciseCount = Math.max(MIN_DAILY_EXERCISES, day1Exercises.length);
    days[0].exercisesGenerated = true;
  }

  const revisionPlan: RevisionPlanStep[] = days.map((d) => ({
    step: d.dayNumber,
    title: d.title,
    durationMinutes: d.kind === 'memo' ? 10 : 35,
    objective: d.focus || d.title,
    keyConcepts: d.chapters,
    tips:
      d.kind === 'mock_exam'
        ? language === 'en'
          ? 'Time yourself under real exam conditions.'
          : 'Traite cette séance sans regarder tes notes, en conditions d’examen.'
        : d.kind === 'memo'
          ? language === 'en'
            ? 'Quick light review only — stay calm and rested.'
            : 'Relecture rapide et sereine uniquement avant l’épreuve.'
          : language === 'en'
            ? 'Review every mistake carefully before moving to the next question.'
            : 'Prends le temps de lire la correction de chaque erreur avant de passer à la suite.',
  }));

  const session: StudySession = {
    id: `study_${crypto.randomUUID()}`,
    userId: input.userId,
    title:
      String(raw.title || '').trim() ||
      (sourceFileNames[0] ? `Révision — ${sourceFileNames[0]}` : 'Session de révision'),
    subject,
    language,
    difficulty,
    studyMode,
    examDateMs,
    dailyNotifications,
    reminderHour,
    dailyExerciseCount,
    isMathOrCalcSubject,
    sourceFileIds,
    sourceFileNames,
    sourceImageCount: validImages.length,
    instructions,
    referenceUrl: null,
    referenceExcerptUsed: false,
    summary: String(raw.summary || '').trim(),
    studyTips,
    chapterCheck,
    revisionPlan,
    days,
    exercises: day1Exercises,
    courseContextExcerpt,
    provider: llmResult.provider,
    createdAtMs: now,
    updatedAtMs: now,
  };

  await persistSession(session);
  return sanitizeSessionForClient(session);
}

/**
 * Génère les 15 exercices d'un jour ultérieur du programme Examen (Jour 2, Jour 3...)
 * en tenant compte des erreurs faites les jours précédents.
 */
export async function generateDayExercises(params: {
  userId: string;
  sessionId: string;
  dayNumber: number;
}): Promise<{ added: StudyExercise[]; session: StudySession }> {
  const session = await getRawUserStudySession(params.userId, params.sessionId);
  if (!session) {
    throw new Error('Session de révision introuvable.');
  }

  const day = session.days?.find((d) => d.dayNumber === params.dayNumber);
  if (!day) {
    throw new Error(`Jour ${params.dayNumber} introuvable dans ce programme.`);
  }

  const targetCount = normalizeDailyExerciseCount(
    day.targetExerciseCount || session.dailyExerciseCount || MIN_DAILY_EXERCISES,
  );
  const existingForDay = session.exercises.filter((e) => (e.dayNumber || 1) === params.dayNumber);
  if (existingForDay.length >= targetCount) {
    day.exercisesGenerated = true;
    await persistSession(session);
    return { added: [], session: sanitizeSessionForClient(session) };
  }

  const weakTopics = session.exercises
    .filter((e) => e.feedback && e.feedback.score < 70)
    .map((e) => `${e.chapter}: ${e.question.slice(0, 90)}`);

  const needed = targetCount - existingForDay.length;
  const angles = [
    'Notions fondamentales et QCM ciblés',
    'Application directe et exercices de méthode',
    'Problèmes complets et pièges d’examen',
    'Renforcement des points faibles et synthèse',
  ];
  const chunks: number[] = [];
  let rem = needed;
  while (rem > 0) {
    const size = Math.min(8, rem);
    chunks.push(size);
    rem -= size;
  }

  const baseQuestions = session.exercises.map((e) => e.question);
  const batches = await Promise.all(
    chunks.map((chunkSize, idx) =>
      generateSupplementalExercises({
        language: session.language,
        subject: session.subject,
        difficulty: day.kind === 'mock_exam' ? 'avance' : session.difficulty,
        dayTitle: `${day.title} — Lot ${idx + 1}`,
        dayFocus: `${day.focus} · ${angles[idx % angles.length]}`.trim(),
        dayChapters: day.chapters,
        dayNumber: params.dayNumber,
        count: chunkSize,
        startNumber: existingForDay.length + idx * 8 + 1,
        courseContext: session.courseContextExcerpt || session.summary,
        instructions: session.instructions,
        existingQuestions: baseQuestions,
        weakTopics,
        subjectIsMathOrCalc: Boolean(session.isMathOrCalcSubject),
      }).catch(() => [] as StudyExercise[]),
    ),
  );

  const mergedDay = deduplicateAndNumberExercises(
    existingForDay,
    batches.flat(),
    params.dayNumber,
    targetCount,
  );
  const added = mergedDay.slice(existingForDay.length);
  if (added.length === 0) {
    throw new Error('Les services IA sont temporairement occupés. Réessayez dans un instant.');
  }

  session.exercises = [
    ...session.exercises.filter((e) => (e.dayNumber || 1) !== params.dayNumber),
    ...mergedDay,
  ];
  day.exercisesGenerated = true;
  day.targetExerciseCount = Math.max(MIN_DAILY_EXERCISES, mergedDay.length);
  session.updatedAtMs = Date.now();
  await persistSession(session);

  return { added, session: sanitizeSessionForClient(session) };
}

/**
 * Génère (ou régénère) la fiche Tips & Formules pour une session existante.
 */
export async function generateSessionStudyTips(params: {
  userId: string;
  sessionId: string;
}): Promise<{ studyTips: StudyTipsPack; session: StudySession }> {
  const session = await getRawUserStudySession(params.userId, params.sessionId);
  if (!session) {
    throw new Error('Session de révision introuvable.');
  }

  const langLabel = session.language === 'en' ? 'English' : 'French';
  const systemPrompt = `You are Wapier Study AI, an expert academic tutor.
Respond strictly in ${langLabel} with valid JSON matching the schema below.
Build a concise, high-impact "studyTips" cheat-sheet for this course:
- "formulas": 5-8 essential formulas (if math/physics/electronics/accounting) OR golden rules/definitions/methods (for other subjects), each with "label", "expression", and "whenToUse".
- "tips": 4-6 practical exam & memorization tips with "title", "detail", and "category" ("method" | "exam" | "memory").
- "commonMistakes": 3-5 classic student traps to avoid.

Required JSON schema:
{
  "formulas": [{ "label": "...", "expression": "...", "whenToUse": "..." }],
  "tips": [{ "title": "...", "detail": "...", "category": "method" | "exam" | "memory" }],
  "commonMistakes": ["..."]
}`;

  const userPrompt = [
    `MATIÈRE : ${session.subject}`,
    `TITRE : ${session.title}`,
    session.instructions ? `CONSIGNES : ${session.instructions}` : '',
    session.summary ? `RÉSUMÉ : ${session.summary}` : '',
    session.chapterCheck.length > 0
      ? `CHAPITRES : ${session.chapterCheck.map((c) => c.chapter).join(', ')}`
      : '',
    session.courseContextExcerpt ? `EXTRAIT DU COURS :\n${session.courseContextExcerpt.slice(0, 14000)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const llmRes = await generateFreeJson({
    systemPrompt,
    userPrompt,
    maxTokens: 2800,
    temperature: 0.25,
  });

  if (!llmRes?.data) {
    throw new Error('Les services IA sont temporairement occupés. Réessayez dans quelques secondes.');
  }

  const studyTips = normalizeStudyTips(llmRes.data);
  session.studyTips = studyTips;
  session.updatedAtMs = Date.now();
  await persistSession(session);
  return { studyTips, session: sanitizeSessionForClient(session) };
}

/**
 * Ajoute un lot de +5 exercices (répétable : 15 -> 20 -> 25 -> 30...) sur un jour précis.
 */
export async function addExercisesBatch(params: {
  userId: string;
  sessionId: string;
  dayNumber: number;
  count?: number;
}): Promise<{ added: StudyExercise[]; session: StudySession }> {
  const session = await getRawUserStudySession(params.userId, params.sessionId);
  if (!session) {
    throw new Error('Session de révision introuvable.');
  }

  const dayNumber = Math.max(1, Number(params.dayNumber) || 1);
  const count = Math.min(10, Math.max(1, Number(params.count) || 5));
  const dayExercises = session.exercises.filter((e) => (e.dayNumber || 1) === dayNumber);
  if (dayExercises.length + count > MAX_DAILY_EXERCISES) {
    throw new Error(`Maximum ${MAX_DAILY_EXERCISES} exercices par jour atteint.`);
  }

  const day = session.days?.find((d) => d.dayNumber === dayNumber);
  const weakTopics = dayExercises
    .filter((e) => e.feedback && e.feedback.score < 70)
    .map((e) => `${e.chapter}: ${e.question.slice(0, 90)}`);

  const added = await generateSupplementalExercises({
    language: session.language,
    subject: session.subject,
    difficulty: session.difficulty,
    dayTitle: day?.title || session.title,
    dayFocus: day?.focus || session.summary,
    dayChapters: day?.chapters || session.chapterCheck.map((c) => c.chapter),
    dayNumber,
    count,
    startNumber: dayExercises.length + 1,
    courseContext: session.courseContextExcerpt || session.summary,
    instructions: session.instructions,
    existingQuestions: session.exercises.map((e) => e.question),
    weakTopics,
    subjectIsMathOrCalc: Boolean(session.isMathOrCalcSubject),
  });

  if (added.length === 0) {
    throw new Error('Impossible de générer 5 nouveaux exercices pour le moment. Réessayez.');
  }

  session.exercises.push(...added);
  if (day) {
    day.targetExerciseCount = dayExercises.length + added.length;
    day.exercisesGenerated = true;
  }
  session.updatedAtMs = Date.now();
  await persistSession(session);

  return { added, session: sanitizeSessionForClient(session) };
}

/**
 * Supprime un lot de -5 exercices sur un jour donné, sans jamais descendre sous le minimum strict de 15.
 */
export async function removeExercisesBatch(params: {
  userId: string;
  sessionId: string;
  dayNumber: number;
  count?: number;
}): Promise<{ removedCount: number; session: StudySession }> {
  const session = await getRawUserStudySession(params.userId, params.sessionId);
  if (!session) {
    throw new Error('Session de révision introuvable.');
  }

  const dayNumber = Math.max(1, Number(params.dayNumber) || 1);
  const count = Math.min(10, Math.max(1, Number(params.count) || 5));
  const dayExercises = session.exercises.filter((e) => (e.dayNumber || 1) === dayNumber);

  if (dayExercises.length <= MIN_DAILY_EXERCISES) {
    throw new Error(`La limite minimum est de ${MIN_DAILY_EXERCISES} exercices par jour.`);
  }

  const removable = Math.min(count, dayExercises.length - MIN_DAILY_EXERCISES);
  // Prioriser la suppression des derniers exercices non encore corrigés
  const unansweredReverse = [...dayExercises].reverse().filter((e) => !e.feedback);
  const answeredReverse = [...dayExercises].reverse().filter((e) => Boolean(e.feedback));
  const toRemoveIds = new Set(
    [...unansweredReverse, ...answeredReverse].slice(0, removable).map((e) => e.id),
  );

  session.exercises = session.exercises.filter((e) => !toRemoveIds.has(e.id));

  // Renuméroter proprement les exercices restants du jour
  let seq = 1;
  for (const ex of session.exercises) {
    if ((ex.dayNumber || 1) === dayNumber) {
      ex.number = seq++;
    }
  }

  const day = session.days?.find((d) => d.dayNumber === dayNumber);
  if (day) {
    day.targetExerciseCount = Math.max(MIN_DAILY_EXERCISES, seq - 1);
  }

  session.updatedAtMs = Date.now();
  await persistSession(session);

  return { removedCount: toRemoveIds.size, session: sanitizeSessionForClient(session) };
}

export async function gradeStudyExercise(params: {
  userId: string;
  sessionId: string;
  exerciseId: string;
  userAnswer: string;
  answerImage?: { mimeType?: string; base64Content: string } | null;
}): Promise<{ exercise: StudyExercise; session: StudySession }> {
  const session = await getRawUserStudySession(params.userId, params.sessionId);
  if (!session) {
    throw new Error('Session de révision introuvable.');
  }

  const exercise = session.exercises.find((e) => e.id === params.exerciseId);
  if (!exercise) {
    throw new Error('Exercice introuvable dans cette session.');
  }

  const trimmedAnswer = String(params.userAnswer || '').trim();
  let answerImagePart: MultimodalImagePart | null = null;
  if (params.answerImage?.base64Content && typeof params.answerImage.base64Content === 'string') {
    const cleanBase64 = params.answerImage.base64Content
      .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
      .trim();
    if (cleanBase64 && cleanBase64.length <= 7 * 1024 * 1024) {
      const mime =
        params.answerImage.mimeType && params.answerImage.mimeType.startsWith('image/')
          ? params.answerImage.mimeType
          : 'image/jpeg';
      answerImagePart = { mimeType: mime, base64Data: cleanBase64 };
    }
  }

  if (!trimmedAnswer && !answerImagePart) {
    throw new Error(
      'Veuillez saisir une réponse ou envoyer une photo de votre feuille avant la correction.',
    );
  }

  let feedback: ExerciseFeedback;

  if (exercise.type === 'mcq' && !answerImagePart) {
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
    const isPhotoGrading = Boolean(answerImagePart);
    const systemPrompt = isPhotoGrading
      ? `You are a supportive, meticulous mathematics & science tutor grading a student's HANDWRITTEN paper solution from a photo in ${langLabel}.
1. Carefully read every handwritten line, equation, sign, diagram, and final result in the attached image.
2. List the key handwritten steps you observed in "detectedSteps".
3. Identify the EXACT line or step where any calculation, sign, unit, or formula mistake happens (if any), and explain clearly how to fix it.
4. If the handwriting is partially blurry, mention it politely and grade what is legible.
Return STRICTLY valid JSON:
{
  "isCorrect": true | false,
  "status": "correct" | "partial" | "incorrect",
  "score": 0 to 100,
  "detectedSteps": ["Step 1 read from sheet", "Step 2 read from sheet"],
  "feedback": "Clear, encouraging 2-4 sentence evaluation pointing out exact right steps and exact error line",
  "strengths": ["What the student did correctly"],
  "improvements": ["Exact calculation/method correction needed"],
  "correctedAnswer": "Clean step-by-step model solution"
}`
      : `You are a supportive and rigorous teacher grading a student's answer in ${langLabel}.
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

${
  isPhotoGrading
    ? `La solution manuscrite de l'étudiant est sur la photo ci-jointe.${trimmedAnswer ? `\nCommentaire / réponse écrite en complément :\n${trimmedAnswer}` : ''}`
    : `Réponse de l'étudiant :\n${trimmedAnswer}`
}`;

    const llmRes = await generateFreeJson({
      systemPrompt,
      userPrompt,
      images: answerImagePart ? [answerImagePart] : undefined,
      maxTokens: 1600,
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

      const detectedSteps = Array.isArray(d.detectedSteps)
        ? d.detectedSteps.map((s) => String(s).trim()).filter(Boolean).slice(0, 6)
        : undefined;

      feedback = {
        isCorrect: status === 'correct' || Boolean(d.isCorrect && rawScore >= 70),
        status,
        score: rawScore,
        feedback: String(d.feedback || exercise.explanation).trim(),
        ...(detectedSteps && detectedSteps.length > 0 ? { detectedSteps } : {}),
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
      feedback = {
        isCorrect: false,
        status: 'partial',
        score: 50,
        feedback:
          session.language === 'en'
            ? 'AI grading is temporarily busy. Compare your work with the reference solution below.'
            : 'Correction IA temporairement indisponible : compare ta démarche avec le corrigé ci-dessous.',
        strengths: [],
        improvements: [exercise.explanation],
        correctedAnswer: exercise.modelAnswer,
        gradedAtMs: Date.now(),
      };
    }
  }

  exercise.userAnswer =
    trimmedAnswer ||
    (answerImagePart
      ? session.language === 'en'
        ? 'Handwritten paper photo submitted'
        : 'Photo de feuille manuscrite envoyée'
      : '');
  exercise.submittedViaPhoto = Boolean(answerImagePart);
  exercise.feedback = feedback;
  session.updatedAtMs = Date.now();
  await persistSession(session);

  return { exercise, session: sanitizeSessionForClient(session) };
}

export function buildStudyWorksheetHtml(
  session: StudySession,
  includeAnswers: boolean,
  dayNumber?: number,
): string {
  const isEn = session.language === 'en';
  const dateStr = new Date(session.createdAtMs).toLocaleDateString(isEn ? 'en-US' : 'fr-FR', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const targetExercises =
    dayNumber && dayNumber > 0
      ? session.exercises.filter((e) => (e.dayNumber || 1) === dayNumber)
      : session.exercises;

  const exercisesHtml = targetExercises
    .map((ex) => {
      const choicesHtml =
        ex.type === 'mcq' && ex.choices?.length
          ? `<ul class="choices">${ex.choices
              .map(
                (choice, i) =>
                  `<li><span class="box">${String.fromCharCode(65 + i)}</span> ${escapeHtml(choice)}</li>`,
              )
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
      ${targetExercises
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
    .header { border-bottom: 2px solid #10B981; padding-bottom: 12px; margin-bottom: 18px; }
    .brand { font-size: 11px; font-weight: 800; color: #059669; text-transform: uppercase; letter-spacing: 1px; }
    h1 { font-size: 20px; margin: 4px 0 4px; color: #0F172A; }
    .meta { color: #64748B; font-size: 11px; }
    h2 { font-size: 14px; color: #059669; text-transform: uppercase; letter-spacing: 0.6px; margin: 20px 0 10px; border-bottom: 1px solid #E2E8F0; padding-bottom: 4px; }
    .summary { background: #F8FAFC; border-left: 3px solid #10B981; padding: 10px 12px; border-radius: 6px; margin-bottom: 14px; }
    .exercise-card, .answer-card { border: 1px solid #E2E8F0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; page-break-inside: avoid; }
    .exercise-meta { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; }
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
    <div class="brand">Wapier · ${isEn ? 'AI Study Sheet' : 'Fiche de Révision IA'}${dayNumber ? ` · ${isEn ? 'Day' : 'Jour'} ${dayNumber}` : ''}</div>
    <h1>${escapeHtml(session.title)}</h1>
    <div class="meta">${escapeHtml(session.subject)} · ${dateStr} · ${targetExercises.length} ${isEn ? 'exercises' : 'exercices'}</div>
  </div>
  ${session.summary ? `<div class="summary">${escapeHtml(session.summary)}</div>` : ''}
  <h2>${isEn ? 'Practice Exercises' : 'Exercices pratiques'}</h2>
  ${exercisesHtml}
  ${answersHtml}
</body>
</html>`;
}
