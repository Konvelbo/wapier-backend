import { GoogleGenAI } from '@google/genai';
import Groq from 'groq-sdk';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse');

import { ENV } from '../../config/env';
import { ClassificationResult } from '../../types/models';

export function slugifyText(input: string): string {
  return (input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

function stripAccentsLower(input: string): string {
  return (input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Répare les titres PDF espacés lettre par lettre (ex: "C R É A T I O N  E T  G E S T I O N")
 * tout en conservant intact le texte normal.
 */
export function normalizeExtractedPdfText(raw: string): string {
  const compact = (raw || '').replace(/\s+/g, ' ').trim();
  if (!compact) return '';

  // Remplace les séquences d'au moins 4 lettres uniques séparées par un espace ("I N S T I T U T")
  return compact.replace(
    /\b([A-Za-zÀ-ÖØ-öø-ÿ](?:\s+[A-Za-zÀ-ÖØ-öø-ÿ]){3,})\b/g,
    (match) => match.replace(/\s+/g, ''),
  );
}

/**
 * Détecte les noms de dossiers « pollués » issus d'un groupe WhatsApp, d'un niveau scolaire,
 * d'une filière/école ou d'un intitulé générique qui ne doivent JAMAIS servir de dossier thématique.
 */
export function isNoiseFolderName(folderName: string): boolean {
  const clean = stripAccentsLower(slugifyText(folderName)).replace(/_/g, ' ').trim();
  if (!clean || clean.length < 2) return true;

  const exactNoise = new Set([
    'l1',
    'l2',
    'l3',
    'm1',
    'm2',
    'l1ist',
    'l2ist',
    'l3ist',
    'l1 ist',
    'l2 ist',
    'l3 ist',
    'l1 ubs',
    'l1ist ubs',
    'ist',
    'ubs',
    'ist ubs',
    'rit',
    'eii',
    'elt',
    'gmp',
    'enr',
    'st1',
    'st2',
    'tc',
    'bts',
    'dut',
    'promo',
    'classe',
    'groupe',
    'whatsapp',
    'document',
    'documents',
    'divers',
    'general',
    'partage',
    'autres',
    'autres documents',
    'cours generaux',
    'non classe',
    'reussite',
    'integration',
    'reussite integration',
    'reussite et integration',
    'ouaga',
    'ouaga 2000',
  ]);
  if (exactNoise.has(clean)) return true;

  // Codes du type "L1IST", "L1_RIT", "L2_EII", "S1", "2026_2027", "IST_UBS"
  if (/^l[1-3]\s*(ist|ubs|rit|eii|elt|mi|gmp|enr|st\d?|tc|jour|soir)?(\s*\d{2,4})*$/i.test(clean)) {
    return true;
  }
  if (/^(semestre|trimestre|s)[ _-]?\d$/i.test(clean)) return true;
  if (/^\d{4}([\s_-]\d{4})?$/.test(clean)) return true;
  if (clean.includes('ist ubs') || clean.includes('reussite')) return true;

  return false;
}

/**
 * Détecteur déterministe haute précision des emplois du temps / programmes de la semaine / plannings.
 * Empêche que les programmes hebdomadaires (qui citent plusieurs matières, salles et horaires)
 * ne soient classés à tort dans Informatique, Électronique ou un nom de groupe.
 */
export function isWeeklyScheduleDocument(
  fileName: string,
  caption: string,
  normalizedText: string,
): boolean {
  const metaNorm = stripAccentsLower(`${fileName} ${caption}`).replace(/[_-]+/g, ' ');
  const textNorm = stripAccentsLower(normalizedText.slice(0, 3000));

  // Garde-fou : un vrai cours/TP de programmation informatique (C, Python, Java, algo) n'est PAS un emploi du temps
  // sauf si le contenu PDF lui-même contient explicitement une grille horaires/salles.
  const looksLikeCodingCourse =
    /\b(programmation\s+(en\s+)?(c|c\+\+|python|java|web|javascript|php|sql)|tp\s*\d*\s*programmation|langage\s+c|algorithmique|instructions?\s+(conditionnelles?|iteratives?))\b/i.test(
      metaNorm,
    );

  // 1. Marqueurs quasi-certains dans la grille PDF elle-même
  const coursSalleHits = (textNorm.match(/cours\s*salle/g) || []).length;
  if (coursSalleHits >= 2) return true;

  const timeSlotMatches =
    textNorm.match(/\b\d{1,2}\s*[h:]\s*\d{2}\s*[-–/a]\s*\d{1,2}\s*[h:]\s*\d{2}\b/g) || [];
  if (timeSlotMatches.length >= 2) return true;

  const weekdaySet = new Set(
    textNorm.match(/\b(lundi|mardi|mercredi|jeudi|vendredi|samedi)\b/g) || [],
  );
  const hasRoomOrScheduleWord =
    /\b(salle|amphi|emploi\s+du\s+temps|horaire|planning|semaine|programme|programmation|campus|ouaga\s*2000|ba\d|aa\d)\b/.test(
      textNorm,
    );
  if (weekdaySet.size >= 3 && hasRoomOrScheduleWord) return true;

  if (/\b(emploi\s+du\s+temps|calendrier\s+des\s+(examens|devoirs|cours)|planning\s+(des\s+)?(cours|examens|semaine))\b/.test(textNorm)) {
    return true;
  }

  // 2. Marqueurs explicites dans le nom de fichier ou la légende
  if (!looksLikeCodingCourse) {
    if (
      /\b(emploi\s*du\s*temps|edt|planning(\s+des?\s+(cours|examens|semaine))?|calendrier(\s+des?\s+(cours|examens|devoirs))?|horaires?)\b/.test(
        metaNorm,
      )
    ) {
      return true;
    }
    if (/\bsuivi\s+programmation\b/.test(metaNorm)) {
      return true;
    }
    if (
      /\bprogramme\b/.test(metaNorm) &&
      (/\b(semaine\s*\d*|s\d{1,2}|rit|st\d+|l\d+|m\d+|eii|elt|mi|gmp|enr|tc|grh|marketing|gestion|licence|master|bts)\b/.test(
        metaNorm,
      ) ||
        /\b\d{1,2}\s+\d{1,2}\s+202\d\b/.test(metaNorm) ||
        /\b202\d\s+202\d\b/.test(metaNorm))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Normalise les variantes synonymes vers un jeu cohérent de dossiers thématiques propres.
 */
export function canonicalizeFolderName(rawFolder: string, existingCleanFolders: string[]): string {
  const slug = slugifyText(rawFolder).slice(0, 35);
  const norm = stripAccentsLower(slug).replace(/_/g, ' ');

  if (!slug || isNoiseFolderName(slug)) {
    return '';
  }

  const canonicalRules: Array<{ target: string; test: RegExp }> = [
    {
      target: 'Emplois_du_temps',
      test: /\b(emploi|emplois|planning|horaire|calendrier|programme|programmes|edt|semaine)\b/,
    },
    {
      target: 'Electronique',
      test: /\b(electronique|electricite|electrotechnique|circuit|thevenin|norton|cablage|schema|analogique|numerique|machine|puissance)\b/,
    },
    {
      target: 'Informatique',
      test: /\b(informatique|algo|algorithmique|programmation|codage|developpement|maintenance|windows|linux|systeme\s+exploitation|bureautique|logiciel|ordinateur)\b/,
    },
    {
      target: 'Reseaux',
      test: /\b(reseau|reseaux|telecom|cisco|routage)\b/,
    },
    {
      target: 'Mathematiques',
      test: /\b(math|maths|mathematique|mathematiques|algebre|analyse|probabilite|statistique)\b/,
    },
    {
      target: 'Droit',
      test: /\b(droit|juridique|legislation|contrat)\b/,
    },
    {
      target: 'Anglais',
      test: /\b(anglais|english)\b/,
    },
    {
      target: 'Gestion_Entreprise',
      test: /\b(gestion|entreprise|entrepreneuriat|creation\s+entreprise|management|marketing|comptabilite|economie|finance|grh|communication|leadership)\b/,
    },
    {
      target: 'Administratif',
      test: /\b(administratif|administration\s+scolaire|scolarite|bourse|bourses|foser|pret|communique|attestation|inscription|certificat)\b/,
    },
    {
      target: 'Factures',
      test: /\b(facture|factures|recu|quittance|devis|paiement)\b/,
    },
    {
      target: 'Livres',
      test: /\b(livre|livres|manuel|ebook)\b/,
    },
    {
      target: 'Physique',
      test: /\b(physique|mecanique|optique|thermodynamique|chimie)\b/,
    },
  ];

  for (const rule of canonicalRules) {
    if (rule.test.test(norm)) {
      return rule.target;
    }
  }

  // Si un dossier propre existant correspond exactement (insensible à la casse), le réutiliser
  for (const existing of existingCleanFolders) {
    if (stripAccentsLower(existing) === stripAccentsLower(slug)) {
      return existing;
    }
  }

  return slug;
}

interface SubjectRule {
  folder: string;
  strongKeywords: RegExp[];
  normalKeywords: RegExp[];
}

const SUBJECT_RULES: SubjectRule[] = [
  {
    folder: 'Electronique',
    strongKeywords: [
      /\b(electronique|electricite|electrotechnique|thevenin|norton|transistor|diode|dipole|resistor|resistance\s+equivalente|schemas?\s+et\s+cablages?|machines?\s+electriques?|regime\s+alternatif|transformateur|operateurs?\s+logiques?|systemes?\s+de\s+numeration|analogique|loi\s+d\s*ohm|kirchhoff|tension\s+alternative|sinusoidale?|bobine|condensateur)\b/i,
    ],
    normalKeywords: [
      /\b(circuit|courant|tension|puissance|frequence|pulsation|impulsion|cablage|logique\s+combinatoire|binaire|hexadecimal)\b/i,
    ],
  },
  {
    folder: 'Informatique',
    strongKeywords: [
      /\b(informatique|algorithmique|algorithme|programmation\s+(en\s+)?c|langage\s+c|python|javascript|typescript|java|html|css|sql|windows|linux|ubuntu|systeme\s+d\s*exploitation|maintenance\s+informatique|depannage\s+(et\s+maintenance\s+)?windows|gestion\s+des?\s+(processus|memoire|disque|fichiers?)|instructions?\s+(conditionnelles?|iteratives?|simples?)|compilateur|base\s+de\s+donnees)\b/i,
      /maintenance\s*informatique|equipements?\s*informatiques?/i,
    ],
    normalKeywords: [
      /\b(code|programme\s+c|variable|boucle|tableau|fonction|processeur|ram|disque\s+dur|logiciel|os|shell|serveur)\b/i,
    ],
  },
  {
    folder: 'Reseaux',
    strongKeywords: [
      /\b(reseaux?\s+informatiques?|cisco|modele\s+osi|tcp\s*\/?\s*ip|routage|adresse\s+ip|sous[- ]reseau|vlan|switch|routeur|fibre\s+optique|telecommunications?|modulation\s+numerique|ethernet|dns|dhcp)\b/i,
    ],
    normalKeywords: [/\b(reseau|reseaux|telecom|protocole|paquet|bande\s+passante)\b/i],
  },
  {
    folder: 'Mathematiques',
    strongKeywords: [
      /\b(mathematiques?|algebre|analyse\s+mathematique|matrice|matrices|polynome|integrale|derivee|probabilite|statistique|equation\s+differentielle|espace\s+vectoriel|suite\s+numerique|trigonometrie|calcul\s+matriciel)\b/i,
    ],
    normalKeywords: [/\b(maths?|theoreme\s+de\s+pythagore|fonction\s+affine|determinant|vecteur)\b/i],
  },
  {
    folder: 'Droit',
    strongKeywords: [
      /\b(droit\s+du\s+travail|droit\s+civil|droit\s+commercial|droit\s+constitutionnel|juridique|code\s+du\s+travail|contrat\s+de\s+travail|legislation|jurisprudence|tribunal|droit\s+des\s+affaires)\b/i,
    ],
    normalKeywords: [/\b(droit|contrat|employeur|salarie|licenciement|article\s+\d+)\b/i],
  },
  {
    folder: 'Anglais',
    strongKeywords: [
      /\b(anglais|english|devoirs?\s+d\s*anglais|grammar|vocabulary|reading\s+comprehension|tenses|irregular\s+verbs|translation\s+exercise)\b/i,
    ],
    normalKeywords: [/\b(english\s+course|speaking|listening|essay)\b/i],
  },
  {
    folder: 'Gestion_Entreprise',
    strongKeywords: [
      /\b(creation\s+et\s+gestion\s+d\s*entreprise|gestion\s+d\s*entreprise|entrepreneuriat|business\s+plan|etude\s+de\s+marche|marketing|comptabilite\s+generale|bilan\s+comptable|compte\s+de\s+resultat|microeconomie|macroeconomie|management|ressources\s+humaines|leadership|teeo|expression\s+ecrite|savane\s+jus)\b/i,
    ],
    normalKeywords: [
      /\b(entreprise|chiffre\s+d\s*affaires|clientele|concurrence|rentabilite|investissement|communication|projet\s+d\s*entreprise)\b/i,
    ],
  },
  {
    folder: 'Administratif',
    strongKeywords: [
      /\b(foser|fonds?\s+national|pret\s+etudiant|renouvellement\s+pret|nouveau\s+pret|bourse\s+d\s*etudes?|communique|note\s+de\s+service|attestation|certificat\s+de\s+scolarite|inscription|reinscription|reglement\s+interieur|convocation|liste\s+des\s+admis|resultats?\s+d\s*examen)\b/i,
    ],
    normalKeywords: [/\b(administratif|scolarite|direction|rectorat|ministere|dossier\s+de\s+candidature)\b/i],
  },
  {
    folder: 'Factures',
    strongKeywords: [/\b(facture|invoice|quittance|recu\s+de\s+paiement|bon\s+de\s+commande|devis)\b/i],
    normalKeywords: [/\b(montant\s+ttc|tva|paiement|reglement)\b/i],
  },
  {
    folder: 'Physique',
    strongKeywords: [
      /\b(physique\s+generale|mecanique\s+du\s+point|optique\s+geometrique|thermodynamique|cinematique|dynamique|chimie\s+generale|chimie\s+organique)\b/i,
    ],
    normalKeywords: [/\b(physique|chimie|force|energie\s+cinetique|mole|reaction)\b/i],
  },
];

const MAX_PDF_PAGES_TO_PARSE = 3;
// Modèles vérifiés actifs en direct (Gemini 3.5/3.8 + Groq Qwen/GPT-OSS + OpenRouter free)
const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'] as const;
const GROQ_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'] as const;
const OPENROUTER_FREE_MODELS = ['openrouter/free'] as const;

const modelCooldownUntilMs = new Map<string, number>();

function isModelCoolingDown(key: string): boolean {
  return Date.now() < (modelCooldownUntilMs.get(key) || 0);
}

function coolDownModel(key: string, minutes = 5): void {
  modelCooldownUntilMs.set(key, Date.now() + minutes * 60 * 1000);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}_timeout_${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function extractPdfText(buffer: Buffer): Promise<string> {
  if (!buffer || buffer.length === 0) return '';
  // Éviter de bloquer le thread sur d'énormes PDF livres/scans (> 8 Mo)
  if (buffer.length > 8 * 1024 * 1024) return '';
  try {
    const parser = typeof pdfParse === 'function' ? pdfParse : pdfParse.default;
    if (typeof parser === 'function') {
      const result = await withTimeout(
        Promise.resolve(parser(buffer, { max: MAX_PDF_PAGES_TO_PARSE })),
        4000,
        'pdf_parse',
      );
      return normalizeExtractedPdfText(String(result.text || ''));
    }
  } catch (_) {
    // PDF scanné ou protégé : l'IA multimodale prendra le relais
  }
  return '';
}

function detectDocTypeFromSnippet(snippet: string): ClassificationResult['docType'] | null {
  if (/\b(tp\s*\d*|travaux\s+pratiques?)\b/i.test(snippet)) return 'TP';
  if (/\b(td\s*\d*|travaux\s+diriges?|exercices?\s+d\s*application|exercices?\b)\b/i.test(snippet)) return 'TD';
  if (/\b(examen|partiel|devoirs?|controle|corrige|epreuve|questionnaire)\b/i.test(snippet)) return 'Examen';
  if (/\b(facture|invoice|recu\s+de\s+paiement|devis|quittance)\b/i.test(snippet)) return 'Facture';
  if (/\b(livre|textbook|manuel|ebook|isbn|tome)\b/i.test(snippet)) return 'Livre';
  if (/\b(communique|attestation|certificat|foser|pret|bourse|emploi\s+du\s+temps|programme\s+(rit|st\d+|semaine)|suivi\s+programmation|note\s+de\s+service)\b/i.test(snippet)) {
    return 'Administratif';
  }
  if (/\b(cours|chapitre|lecon|syllabus|support\s+de\s+revision|notes?\s+de\s+cours|introduction\s+generale|theoreme|modele\s+de|initiation|programmation\s+en|systeme\s+d\s*exploitation|administration\s+depannage|revision)\b/i.test(snippet)) {
    return 'Cours';
  }
  return null;
}

function detectDocType(titleAndMetaLower: string, textLower: string): ClassificationResult['docType'] {
  // Priorité au titre / nom de fichier avant l'extrait du corps pour éviter les faux positifs
  const fromTitle = detectDocTypeFromSnippet(titleAndMetaLower);
  if (fromTitle) return fromTitle;
  const fromIntro = detectDocTypeFromSnippet(textLower.slice(0, 600));
  return fromIntro || 'Document';
}

function buildCleanTitle(fileName: string, caption: string): string {
  const strippedName = (fileName || '')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/^\d{4}-\d{2}-\d{2}_[A-Za-z]+_/, '');
  const isGenericWaCode = /^(doc|img|vid|aud|ptt|wa|scan|document)[-_\s0-9a-z]*$/i.test(
    strippedName,
  );
  const preferred = isGenericWaCode && caption.trim() ? caption.trim() : strippedName || caption;
  return slugifyText(preferred.slice(0, 50)) || 'Document';
}

function scoreBySubjectRules(
  normalizedText: string,
  fileName: string,
  caption: string,
): { bestFolder: string; bestScore: number; secondScore: number; docType: ClassificationResult['docType'] } {
  // IMPORTANT : on n'inclut JAMAIS `sourceName` (nom du groupe WhatsApp) dans le scoring,
  // car un groupe de classe reçoit toutes les matières (Maths, Droit, Électronique, Informatique, FOSER...).
  const metaNorm = stripAccentsLower(`${fileName} ${caption}`).replace(/[_-]+/g, ' ');
  const introNorm = stripAccentsLower(normalizedText.slice(0, 700));
  const bodyNorm = stripAccentsLower(normalizedText.slice(700, 2200));

  let bestFolder = 'Autres_Documents';
  let bestScore = 0;
  let secondScore = 0;

  for (const rule of SUBJECT_RULES) {
    let score = 0;
    for (const rx of rule.strongKeywords) {
      if (rx.test(metaNorm)) score += 20;
      if (rx.test(introNorm)) score += 14;
      if (rx.test(bodyNorm)) score += 5;
    }
    for (const rx of rule.normalKeywords) {
      if (rx.test(metaNorm)) score += 8;
      if (rx.test(introNorm)) score += 5;
      if (rx.test(bodyNorm)) score += 2;
    }
    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      bestFolder = rule.folder;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }

  const docType = detectDocType(metaNorm, introNorm);
  if (docType === 'Livre' && bestScore < 14) {
    bestFolder = 'Livres';
  }
  return { bestFolder, bestScore, secondScore, docType };
}

function classifyByFastRules(
  normalizedText: string,
  fileName: string,
  caption: string,
  cleanExistingFolders: string[],
): ClassificationResult {
  // 1. Priorité absolue : Emplois du temps / Programmes hebdomadaires
  if (isWeeklyScheduleDocument(fileName, caption, normalizedText)) {
    return {
      ignore: false,
      folderName: 'Emplois_du_temps',
      docType: 'Administratif',
      cleanTitle: buildCleanTitle(fileName, caption),
    };
  }

  const { bestFolder, docType } = scoreBySubjectRules(normalizedText, fileName, caption);
  const canonical = canonicalizeFolderName(bestFolder, cleanExistingFolders) || 'Autres_Documents';

  return {
    ignore: false,
    folderName: canonical,
    docType: canonical === 'Administratif' ? 'Administratif' : docType,
    cleanTitle: buildCleanTitle(fileName, caption),
  };
}

function parseJsonResponse(raw: string): Record<string, unknown> | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*([\s\S]*?)\s*```/i, '$1')
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch (_) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch (_) {}
    }
  }
  return null;
}

function buildDynamicPrompt(params: {
  fileName: string;
  caption: string;
  extractedText: string;
  cleanExistingFolders: string[];
}): string {
  const baseCatalog = [
    'Emplois_du_temps',
    'Informatique',
    'Electronique',
    'Mathematiques',
    'Reseaux',
    'Droit',
    'Anglais',
    'Gestion_Entreprise',
    'Physique',
    'Administratif',
    'Factures',
    'Livres',
  ];
  const suggestedSet = Array.from(new Set([...params.cleanExistingFolders, ...baseCatalog]));

  return `Tu es le moteur de tri documentaire IA de Wapier. Tu dois classer un fichier PDF dans le BON dossier thématique en lisant attentivement son contenu.

Dossiers thématiques recommandés (réutilise en priorité celui qui correspond exactement, ou crée un nom de matière court en français sans espace si aucune ne correspond) :
${suggestedSet.join(', ')}

RÈGLES STRICTES DE CLASSEMENT :
1. EMPLOIS DU TEMPS & PROGRAMMES DE LA SEMAINE : Tout fichier qui est un emploi du temps, planning de cours, suivi de programmation hebdomadaire, calendrier d'examens ou programme d'une semaine (même s'il cite "RIT", "ST1", "Marketing", "Informatique" ou plusieurs matières/salles/horaires) DOIT OBLIGATOIREMENT aller dans "folderName": "Emplois_du_temps" et "docType": "Administratif". NE LE METS JAMAIS dans Informatique ou Électronique !
2. ADMINISTRATIF & BOURSES : Les communiqués, notes de service, bourses, prêts étudiants (ex: FOSER), attestations, inscriptions vont dans "folderName": "Administratif" et "docType": "Administratif".
3. INTERDICTION ABSOLUE DES NOMS DE CLASSE OU DE GROUPE : Ne crée et ne choisis JAMAIS un dossier portant un code de classe, de niveau, de filière ou d'école comme "L1IST", "L1", "RIT", "IST", "UBS", "Promo". Classe UNIQUEMENT selon la matière réelle du PDF :
   - Électricité, Thévenin, Norton, schémas/câblages, électrotechnique, électronique analogique/numérique/puissance, systèmes de numération -> "Electronique"
   - Algorithmique, programmation C/Python/Java, Windows, Linux, maintenance informatique, systèmes d'exploitation (processus, mémoire, fichiers, disque) -> "Informatique"
   - Création et gestion d'entreprise, entrepreneuriat, marketing, comptabilité, économie, management, GRH -> "Gestion_Entreprise"
   - Algèbre, analyse, probabilités, statistiques, maths -> "Mathematiques"
   - Droit civil, droit du travail, droit commercial -> "Droit"
   - Anglais -> "Anglais"
   - Réseaux informatiques, Cisco, routage, télécoms -> "Reseaux"
4. IGNORE ("ignore": true) UNIQUEMENT les publicités commerciales ou flyers sans aucun intérêt académique ou administratif. Ne rejette jamais un cours, TD, TP, examen, emploi du temps ou communiqué.
5. Donne un "cleanTitle" court, clair et sans extension.

Métadonnées du PDF :
- Nom du fichier : "${params.fileName}"
${params.caption ? `- Légende : "${params.caption}"` : ''}
${params.extractedText ? `- Extrait du texte PDF :\n${params.extractedText.slice(0, 2600)}` : '- (PDF scanné sans texte sélectionnable : analyse visuellement le document joint ou le titre.)'}

Réponds STRICTEMENT avec ce JSON valide (aucun texte autour) :
{
  "ignore": false,
  "folderName": "Nom_Du_Dossier",
  "docType": "Cours|TD|TP|Examen|Facture|Administratif|Livre|Document",
  "cleanTitle": "Titre_Propre_Du_Fichier"
}`;
}

async function tryGeminiClassification(
  prompt: string,
  buffer: Buffer,
  attachPdfMultimodal: boolean,
): Promise<Record<string, unknown> | null> {
  if (!ENV.GEMINI_API_KEY) return null;
  const ai = new GoogleGenAI({ apiKey: ENV.GEMINI_API_KEY });

  for (const modelName of GEMINI_MODELS) {
    const key = `gemini:${modelName}`;
    if (isModelCoolingDown(key)) continue;

    try {
      const contents: Array<Record<string, unknown>> = [{ text: prompt }];

      if (attachPdfMultimodal && buffer.length > 0 && buffer.length <= 12 * 1024 * 1024) {
        contents.push({
          inlineData: {
            mimeType: 'application/pdf',
            data: buffer.toString('base64'),
          },
        });
      }

      const response = await withTimeout(
        ai.models.generateContent({
          model: modelName,
          contents,
          config: {
            responseMimeType: 'application/json',
            temperature: 0.1,
          },
        }),
        attachPdfMultimodal ? 14000 : 9000,
        `gemini_${modelName}`,
      );

      const parsed = parseJsonResponse(response.text || '');
      if (parsed && typeof parsed.folderName === 'string') {
        return parsed;
      }
    } catch (err) {
      const msg = (err as Error).message || '';
      if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('404')) {
        coolDownModel(key, 10);
      } else if (msg.includes('503') || msg.includes('timeout')) {
        coolDownModel(key, 2);
      }
      console.warn(`[AI/Gemini/${modelName}] Repli :`, msg.slice(0, 140));
    }
  }

  return null;
}

async function tryGroqClassification(prompt: string): Promise<Record<string, unknown> | null> {
  if (!ENV.GROQ_API_KEY) return null;
  const groq = new Groq({ apiKey: ENV.GROQ_API_KEY });

  for (const model of GROQ_MODELS) {
    const key = `groq:${model}`;
    if (isModelCoolingDown(key)) continue;

    try {
      const completion = await withTimeout(
        groq.chat.completions.create({
          model,
          messages: [
            {
              role: 'system',
              content:
                'Tu es un classificateur documentaire JSON strict. Réponds uniquement par un objet JSON valide.',
            },
            { role: 'user', content: prompt },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.1,
          max_tokens: 260,
        }),
        8000,
        `groq_${model}`,
      );

      const parsed = parseJsonResponse(completion.choices[0]?.message?.content || '');
      if (parsed && typeof parsed.folderName === 'string') {
        return parsed;
      }
    } catch (err) {
      const msg = (err as Error).message || '';
      if (msg.includes('429') || msg.includes('rate_limit') || msg.includes('404')) {
        coolDownModel(key, 5);
      } else if (msg.includes('timeout') || msg.includes('503')) {
        coolDownModel(key, 2);
      }
      console.warn(`[AI/Groq/${model}] Repli :`, msg.slice(0, 140));
    }
  }

  return null;
}

async function tryOpenRouterClassification(prompt: string): Promise<Record<string, unknown> | null> {
  if (!ENV.OPENROUTER_API_KEY) return null;

  for (const model of OPENROUTER_FREE_MODELS) {
    const key = `or:${model}`;
    if (isModelCoolingDown(key)) continue;

    try {
      const res = await withTimeout(
        fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ENV.OPENROUTER_API_KEY}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://wapier-backend.onrender.com',
            'X-Title': 'Wapier Classifier',
          },
          body: JSON.stringify({
            model,
            messages: [
              {
                role: 'system',
                content:
                  'Tu es un classificateur documentaire JSON strict. Réponds uniquement par un objet JSON valide.',
              },
              { role: 'user', content: prompt },
            ],
            temperature: 0.1,
            max_tokens: 260,
          }),
        }),
        9000,
        `or_${model}`,
      );
      if (res.status === 429 || res.status === 402 || res.status === 404) {
        coolDownModel(key, 10);
        continue;
      }
      if (!res.ok) continue;
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const parsed = parseJsonResponse(data?.choices?.[0]?.message?.content || '');
      if (parsed && typeof parsed.folderName === 'string') {
        return parsed;
      }
    } catch (err) {
      console.warn(`[AI/OpenRouter/${model}] Repli :`, (err as Error).message.slice(0, 140));
    }
  }

  return null;
}

function finalizeClassification(
  parsed: Record<string, unknown>,
  originalFileName: string,
  caption: string,
  normalizedText: string,
  cleanExistingFolders: string[],
): ClassificationResult {
  // Garde-fou #1 : Un emploi du temps / programme de la semaine ne doit JAMAIS finir dans une matière
  if (isWeeklyScheduleDocument(originalFileName, caption, normalizedText)) {
    const cleanTitle =
      slugifyText(String(parsed.cleanTitle || '')).slice(0, 50) ||
      buildCleanTitle(originalFileName, caption);
    return {
      ignore: false,
      folderName: 'Emplois_du_temps',
      docType: 'Administratif',
      cleanTitle,
    };
  }

  const rawFolder = String(parsed.folderName || '');
  let folderName = canonicalizeFolderName(rawFolder, cleanExistingFolders);

  // Garde-fou #2 : Si le LLM a quand même proposé un nom de groupe/classe pollué (ex: L1IST)
  // ou un dossier vide, on bascule sur notre scoring déterministe propre.
  if (!folderName || isNoiseFolderName(folderName)) {
    const rulesFallback = classifyByFastRules(
      normalizedText,
      originalFileName,
      caption,
      cleanExistingFolders,
    );
    folderName = rulesFallback.folderName;
  }

  const cleanTitle =
    slugifyText(String(parsed.cleanTitle || '')).slice(0, 50) ||
    buildCleanTitle(originalFileName, caption);

  const rawType = String(parsed.docType || 'Document');
  const allowedTypes: ClassificationResult['docType'][] = [
    'Cours',
    'TD',
    'TP',
    'Examen',
    'Facture',
    'Administratif',
    'Livre',
    'Document',
  ];
  const docType = allowedTypes.includes(rawType as ClassificationResult['docType'])
    ? (rawType as ClassificationResult['docType'])
    : detectDocType(
        stripAccentsLower(`${originalFileName} ${caption}`),
        stripAccentsLower(normalizedText),
      );

  // Garde-fou #3 : Un dossier Administratif (ex: FOSER / Communiqué) garde le type Administratif
  const finalDocType =
    folderName === 'Administratif' || folderName === 'Emplois_du_temps'
      ? 'Administratif'
      : docType;

  return {
    ignore: Boolean(parsed.ignore),
    folderName: finalDocType === 'Livre' ? 'Livres' : folderName,
    docType: finalDocType,
    cleanTitle,
  };
}

export async function classifyWhatsAppDocument(params: {
  buffer: Buffer;
  mimeType: string;
  isPdf: boolean;
  originalFileName: string;
  caption: string;
  sourceName: string;
  existingFolders: string[];
}): Promise<ClassificationResult> {
  if (!params.isPdf) {
    return {
      ignore: true,
      reason: 'Format non-PDF ignoré (PDF uniquement).',
      folderName: 'Ignore',
      docType: 'Document',
      cleanTitle: 'Non_PDF',
    };
  }

  const cleanExistingFolders = (params.existingFolders || []).filter(
    (f) => f && !isNoiseFolderName(f),
  );

  const extractedText = await extractPdfText(params.buffer);

  // Court-circuit déterministe instantané (0 ms, 100 % fiable) pour les emplois du temps / programmes de la semaine
  if (isWeeklyScheduleDocument(params.originalFileName, params.caption, extractedText)) {
    return {
      ignore: false,
      folderName: 'Emplois_du_temps',
      docType: 'Administratif',
      cleanTitle: buildCleanTitle(params.originalFileName, params.caption),
    };
  }

  // Voie rapide haute certitude (0 ms, 0 quota IA consommé) lorsqu'une matière unique ressort sans ambiguïté
  const ruleEval = scoreBySubjectRules(extractedText, params.originalFileName, params.caption);
  if (
    ruleEval.bestFolder !== 'Autres_Documents' &&
    ruleEval.bestScore >= 18 &&
    ruleEval.bestScore >= ruleEval.secondScore * 2
  ) {
    const canonical =
      canonicalizeFolderName(ruleEval.bestFolder, cleanExistingFolders) || ruleEval.bestFolder;
    return {
      ignore: false,
      folderName: ruleEval.docType === 'Livre' && ruleEval.bestScore < 20 ? 'Livres' : canonical,
      docType: canonical === 'Administratif' ? 'Administratif' : ruleEval.docType,
      cleanTitle: buildCleanTitle(params.originalFileName, params.caption),
    };
  }

  const prompt = buildDynamicPrompt({
    fileName: params.originalFileName,
    caption: params.caption,
    extractedText,
    cleanExistingFolders,
  });

  // Si le PDF est un scan (peu ou pas de texte sélectionnable) et pas trop volumineux, on joint le PDF en multimodal à Gemini
  const needsMultimodalPdf =
    extractedText.length < 120 && params.buffer.length > 0 && params.buffer.length <= 8 * 1024 * 1024;

  // Cascade IA résiliente (modèles vérifiés actifs) :
  // 1) Gemini 3.5 Flash Lite / 3.8 Flash (rapide, grand quota, multimodal natif pour les scans)
  const geminiParsed = await tryGeminiClassification(prompt, params.buffer, needsMultimodalPdf);
  if (geminiParsed) {
    return finalizeClassification(
      geminiParsed,
      params.originalFileName,
      params.caption,
      extractedText,
      cleanExistingFolders,
    );
  }

  // 2) Groq (qwen3.8-27b -> gpt-oss-20b -> gpt-oss-120b avec cooldown 429)
  const groqParsed = await tryGroqClassification(prompt);
  if (groqParsed) {
    return finalizeClassification(
      groqParsed,
      params.originalFileName,
      params.caption,
      extractedText,
      cleanExistingFolders,
    );
  }

  // 3) OpenRouter :free
  const orParsed = await tryOpenRouterClassification(prompt);
  if (orParsed) {
    return finalizeClassification(
      orParsed,
      params.originalFileName,
      params.caption,
      extractedText,
      cleanExistingFolders,
    );
  }

  // 4) Repli local déterministe fiable (sans pollution par sourceName ni dossiers L1IST)
  return classifyByFastRules(
    extractedText,
    params.originalFileName,
    params.caption,
    cleanExistingFolders,
  );
}
