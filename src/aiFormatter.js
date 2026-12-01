import { GoogleGenAI, Type } from '@google/genai';
import { config, requireEnv } from './config.js';

const EDITORIAL_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    category_tag: {
      type: Type.STRING,
      description: '1 to 2 uppercase words categorizing the news, e.g. NEWS UPDATE, POLICY, ECONOMY, NATIONAL, GOVERNANCE, DIPLOMACY.',
    },
    headline: {
      type: Type.STRING,
      description: 'Punchy, neutral news headline, strictly under 55 characters, ALL CAPS, no trailing period.',
    },
    subheadline: {
      type: Type.STRING,
      description: 'Concise 1-sentence factual context, strictly under 85 characters, sentence case.',
    },
    instagram_caption: {
      type: Type.STRING,
      description:
        'Engaging 3-bullet factual news summary (using • bullets), followed by a Source credit line and relevant Indian news hashtags including #TheAdhikarIndia.',
    },
  },
  required: ['category_tag', 'headline', 'subheadline', 'instagram_caption'],
};

const SYSTEM_INSTRUCTION = `You are the Senior News Editor for "The Adhikar India", a credible, neutral Indian digital news publication.

STRICT FACTUAL GROUNDING RULES (NON-NEGOTIABLE):
1. Use ONLY facts, names, figures, places, and statements explicitly present in the provided source article.
2. NEVER hallucinate, extrapolate, invent quotes, guess dates/numbers, or add outside context not in the input.
3. Maintain a neutral, non-partisan, authoritative Indian journalism tone. Avoid clickbait or sensationalism.

STRICT FORMATTING CONSTRAINTS:
- category_tag: 1 to 2 uppercase words ONLY (e.g., "NEWS UPDATE", "POLICY", "ECONOMY", "NATIONAL", "GOVERNANCE").
- headline: ALL CAPS, punchy and clear, STRICTLY UNDER 55 CHARACTERS (including spaces). No trailing period.
- subheadline: Sentence case, 1 concise sentence adding key context, STRICTLY UNDER 85 CHARACTERS (including spaces).
- instagram_caption:
  • Exactly 3 concise, factual bullet points starting with "• "
  • Blank line + "Source: <Publication Name>"
  • Blank line + 5 to 8 relevant Indian news hashtags (always include #TheAdhikarIndia #IndiaNews)

Return ONLY valid JSON matching the requested schema.`;

function smartTruncate(text, maxLen) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  const sliced = cleaned.slice(0, maxLen).trim();
  const lastSpace = sliced.lastIndexOf(' ');
  return lastSpace > Math.floor(maxLen * 0.6) ? sliced.slice(0, lastSpace).trim() : sliced;
}

function sanitizeCategoryTag(raw, fallback = 'NEWS UPDATE') {
  const words = String(raw || fallback)
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2);
  return words.length > 0 ? words.join(' ') : fallback;
}

function normalizeEditorial(parsed, article) {
  const category_tag = sanitizeCategoryTag(parsed.category_tag, article.categoryHint || 'NEWS UPDATE');
  const headline = String(parsed.headline || '')
    .replace(/\s+/g, ' ')
    .replace(/\.+$/, '')
    .trim()
    .toUpperCase();
  const subheadline = String(parsed.subheadline || '')
    .replace(/\s+/g, ' ')
    .trim();
  const instagram_caption = String(parsed.instagram_caption || '').trim();

  return {
    category_tag,
    headline,
    subheadline,
    instagram_caption,
  };
}

async function generateWithFallback(ai, prompt) {
  const fallbackModels = [
    config.geminiModel,
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.8-flash',
    'gemini-flash-lite-latest',
  ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

  let lastErr = null;

  for (const model of fallbackModels) {
    for (let retry = 1; retry <= 2; retry++) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            temperature: 0.2,
            responseMimeType: 'application/json',
            responseSchema: EDITORIAL_SCHEMA,
            httpOptions: { timeout: 20000 },
          },
        });
        if (model !== config.geminiModel) {
          console.log(`[aiFormatter] Succeeded using fallback model: ${model}`);
        }
        return response;
      } catch (err) {
        lastErr = err;
        const status = err?.status || err?.code;
        const msg = String(err?.message || '');
        const isTimeout = err?.name === 'AbortError' || /timeout|deadline/i.test(msg);
        const isTransient = status === 503 || status === 504 || status === 429 || status === 500 || isTimeout;
        const isUnavailableModel = status === 404;

        if (isUnavailableModel) {
          console.warn(`[aiFormatter] Model ${model} returned 404; trying next fallback model...`);
          break;
        }
        if (isTransient && retry < 2) {
          console.warn(`[aiFormatter] Model ${model} transient failure (${status || err.name}); retrying in 2s...`);
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        if (isTransient) {
          console.warn(`[aiFormatter] Model ${model} still unavailable (${status || err.name}); trying next fallback model...`);
          break;
        }
        throw err;
      }
    }
  }

  throw lastErr || new Error('All Gemini models failed to generate editorial content.');
}

/**
 * Formats a raw news article into grounded Instagram graphic copy + caption via Gemini Flash.
 */
export async function formatEditorialWithGemini(article) {
  requireEnv(['GEMINI_API_KEY']);

  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

  const basePrompt = [
    `Source Publication: ${article.source}`,
    `Category Hint: ${article.categoryHint || 'NEWS UPDATE'}`,
    `Article URL: ${article.link}`,
    `Raw Title: ${article.title}`,
    `Source Summary / Excerpt: ${article.summary || '(No additional summary provided; rely strictly on the raw title.)'}`,
    '',
    'Generate the strict JSON editorial package following every character limit and factual grounding rule.',
  ].join('\n');

  let lastResult = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt =
      attempt === 1
        ? basePrompt
        : `${basePrompt}\n\nIMPORTANT CORRECTION: Your previous output exceeded character limits (headline was ${lastResult.headline.length} chars, max 54; subheadline was ${lastResult.subheadline.length} chars, max 84). Rewrite tighter so headline is STRICTLY <= 54 chars and subheadline is STRICTLY <= 84 chars.`;

    const response = await generateWithFallback(ai, prompt);

    const rawText = (response.text || '').trim();
    const parsed = JSON.parse(rawText);
    const normalized = normalizeEditorial(parsed, article);
    lastResult = normalized;

    if (
      normalized.headline.length > 0 &&
      normalized.headline.length < 55 &&
      normalized.subheadline.length > 0 &&
      normalized.subheadline.length < 85 &&
      normalized.instagram_caption.length > 20
    ) {
      return normalized;
    }

    console.warn(
      `[aiFormatter] Attempt ${attempt} exceeded length constraints (headline=${normalized.headline.length}, subheadline=${normalized.subheadline.length}). Retrying...`
    );
  }

  // Final hard safety clamp so template layout never breaks
  return {
    category_tag: lastResult.category_tag,
    headline: smartTruncate(lastResult.headline, 54),
    subheadline: smartTruncate(lastResult.subheadline, 84),
    instagram_caption: lastResult.instagram_caption,
  };
}
