import { GoogleGenAI } from '@google/genai';
import Groq from 'groq-sdk';

import { ENV } from '../../config/env';

const GROQ_MODELS = ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b'] as const;
const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-2.5-flash'] as const;
const CLOUDFLARE_AI_MODELS = [
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/meta/llama-3.1-8b-instruct-fast',
] as const;
const OPENROUTER_FREE_MODELS = [
  'openrouter/free',
  'meta-llama/llama-3.3-70b-instruct:free',
] as const;

const cooldownUntilMs = new Map<string, number>();

function isOnCooldown(key: string): boolean {
  return Date.now() < (cooldownUntilMs.get(key) || 0);
}

function setCooldown(key: string, minutes = 10): void {
  cooldownUntilMs.set(key, Date.now() + minutes * 60 * 1000);
}

export function extractJsonFromLlm(raw: string): Record<string, unknown> | null {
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
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

export interface MultimodalImagePart {
  mimeType: string;
  base64Data: string;
}

export interface FreeJsonOptions {
  systemPrompt: string;
  userPrompt: string;
  /** Images de notes/cours (photos appareil photo ou galerie) à analyser en vision multimodale. */
  images?: MultimodalImagePart[];
  /** Si un PDF long (> 25 000 caractères) ou des images sont présents, Gemini Flash est privilégié. */
  preferLongContext?: boolean;
  maxTokens?: number;
  temperature?: number;
}

async function callGroq(opts: FreeJsonOptions): Promise<Record<string, unknown> | null> {
  if (!ENV.GROQ_API_KEY) return null;
  const groq = new Groq({ apiKey: ENV.GROQ_API_KEY });

  for (const model of GROQ_MODELS) {
    const key = `groq:${model}`;
    if (isOnCooldown(key)) continue;
    try {
      const completion = await groq.chat.completions.create({
        model,
        messages: [
          { role: 'system', content: opts.systemPrompt },
          { role: 'user', content: opts.userPrompt.slice(0, 26000) },
        ],
        response_format: { type: 'json_object' },
        max_tokens: opts.maxTokens ?? 4096,
        temperature: opts.temperature ?? 0.25,
      });
      const parsed = extractJsonFromLlm(completion.choices[0]?.message?.content || '');
      if (parsed) return parsed;
    } catch (err) {
      const msg = (err as Error).message || '';
      if (msg.includes('429') || msg.includes('rate_limit')) {
        setCooldown(key, 5);
      }
      console.warn(`[FreeLLM/Groq/${model}]`, msg.slice(0, 140));
    }
  }
  return null;
}

async function callGemini(opts: FreeJsonOptions): Promise<Record<string, unknown> | null> {
  if (!ENV.GEMINI_API_KEY) return null;
  const ai = new GoogleGenAI({ apiKey: ENV.GEMINI_API_KEY });

  for (const model of GEMINI_MODELS) {
    const key = `gemini:${model}`;
    if (isOnCooldown(key)) continue;
    try {
      const contents: Array<Record<string, unknown>> = [
        { text: `${opts.systemPrompt}\n\n${opts.userPrompt.slice(0, 90000)}` },
      ];

      if (opts.images && opts.images.length > 0) {
        for (const img of opts.images.slice(0, 6)) {
          contents.push({
            inlineData: {
              mimeType: img.mimeType || 'image/jpeg',
              data: img.base64Data,
            },
          });
        }
      }

      const response = await ai.models.generateContent({
        model,
        contents,
        config: {
          responseMimeType: 'application/json',
          temperature: opts.temperature ?? 0.25,
        },
      });
      const parsed = extractJsonFromLlm(response.text || '');
      if (parsed) return parsed;
    } catch (err) {
      const msg = (err as Error).message || '';
      if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('404')) {
        setCooldown(key, 15);
      }
      console.warn(`[FreeLLM/Gemini/${model}]`, msg.slice(0, 140));
    }
  }
  return null;
}

async function callCloudflareWorkersAi(opts: FreeJsonOptions): Promise<Record<string, unknown> | null> {
  if (!ENV.CLOUDFLARE_ACCOUNT_ID || !ENV.CLOUDFLARE_API_TOKEN) return null;

  for (const model of CLOUDFLARE_AI_MODELS) {
    const key = `cf:${model}`;
    if (isOnCooldown(key)) continue;
    try {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${ENV.CLOUDFLARE_ACCOUNT_ID}/ai/run/${model}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ENV.CLOUDFLARE_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messages: [
              { role: 'system', content: opts.systemPrompt },
              { role: 'user', content: opts.userPrompt.slice(0, 18000) },
            ],
            max_tokens: opts.maxTokens ?? 3000,
            temperature: opts.temperature ?? 0.25,
          }),
        },
      );
      if (res.status === 401 || res.status === 403) {
        setCooldown(key, 60);
        continue;
      }
      if (!res.ok) continue;
      const data = (await res.json()) as {
        success?: boolean;
        result?: { response?: string | Record<string, unknown> };
      };
      const raw = data?.result?.response;
      if (raw && typeof raw === 'object') {
        return raw as Record<string, unknown>;
      }
      const parsed = extractJsonFromLlm(String(raw || ''));
      if (parsed) return parsed;
    } catch (err) {
      console.warn(`[FreeLLM/Cloudflare/${model}]`, (err as Error).message.slice(0, 140));
    }
  }
  return null;
}

async function callOpenRouterFree(opts: FreeJsonOptions): Promise<Record<string, unknown> | null> {
  if (!ENV.OPENROUTER_API_KEY) return null;

  const hasImages = Boolean(opts.images && opts.images.length > 0);

  for (const model of OPENROUTER_FREE_MODELS) {
    const key = `or:${model}`;
    if (isOnCooldown(key)) continue;
    try {
      const userContent: unknown = hasImages
        ? [
            { type: 'text', text: opts.userPrompt.slice(0, 22000) },
            ...(opts.images || []).slice(0, 4).map((img) => ({
              type: 'image_url',
              image_url: {
                url: `data:${img.mimeType || 'image/jpeg'};base64,${img.base64Data}`,
              },
            })),
          ]
        : opts.userPrompt.slice(0, 24000);

      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ENV.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://wapier-backend.onrender.com',
          'X-Title': 'Wapier Study AI',
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: opts.systemPrompt },
            { role: 'user', content: userContent },
          ],
          temperature: opts.temperature ?? 0.25,
        }),
      });
      if (res.status === 429 || res.status === 402) {
        setCooldown(key, 15);
        continue;
      }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const parsed = extractJsonFromLlm(data?.choices?.[0]?.message?.content || '');
      if (parsed) return parsed;
    } catch (err) {
      console.warn(`[FreeLLM/OpenRouter/${model}]`, (err as Error).message.slice(0, 140));
    }
  }
  return null;
}

/**
 * Cascade 100 % gratuite :
 * - Si des photos de notes/cours sont jointes -> Gemini Flash Vision en priorité, puis OpenRouter :free Vision, puis repli texte.
 * - Sinon -> Groq -> Gemini Flash -> Cloudflare Workers AI -> OpenRouter :free.
 */
export async function generateFreeJson(
  opts: FreeJsonOptions,
): Promise<{ data: Record<string, unknown>; provider: string } | null> {
  const hasImages = Boolean(opts.images && opts.images.length > 0);
  const order = hasImages
    ? [
        { name: 'gemini-vision', fn: callGemini },
        { name: 'openrouter-free-vision', fn: callOpenRouterFree },
        { name: 'groq', fn: callGroq },
        { name: 'cloudflare-ai', fn: callCloudflareWorkersAi },
      ]
    : opts.preferLongContext
      ? [
          { name: 'gemini', fn: callGemini },
          { name: 'groq', fn: callGroq },
          { name: 'cloudflare-ai', fn: callCloudflareWorkersAi },
          { name: 'openrouter-free', fn: callOpenRouterFree },
        ]
      : [
          { name: 'groq', fn: callGroq },
          { name: 'gemini', fn: callGemini },
          { name: 'cloudflare-ai', fn: callCloudflareWorkersAi },
          { name: 'openrouter-free', fn: callOpenRouterFree },
        ];

  for (const step of order) {
    const data = await step.fn(opts);
    if (data) {
      return { data, provider: step.name };
    }
  }
  return null;
}
