import { GoogleGenAI, Type } from '@google/genai';
import { config, requireEnv } from './config.js';

const VIRAL_SELECTOR_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    selected: {
      type: Type.ARRAY,
      description: 'Top viral-worthy stories sorted from highest viral_score to lowest.',
      items: {
        type: Type.OBJECT,
        properties: {
          index: {
            type: Type.INTEGER,
            description: 'The 0-based index of the article from the provided list.',
          },
          viral_score: {
            type: Type.INTEGER,
            description: 'Virality score from 1 to 10 for Indian Instagram audiences.',
          },
          reason: {
            type: Type.STRING,
            description: 'Short 1-line reason why this story can go viral on Instagram.',
          },
        },
        required: ['index', 'viral_score', 'reason'],
      },
    },
  },
  required: ['selected'],
};

const VIRAL_SELECTOR_INSTRUCTION = `You are the Viral Growth Editor for "The Adhikar India" (@theadhikarindia), an Indian digital news page on Instagram.

Your job is to filter a list of fresh news headlines and select ONLY stories that have genuine viral potential (high saves, shares, comments, and broad Indian public interest).

SCORING GUIDE (1-10):
- 9-10 (Must-post viral): Nationwide impact or huge debate — fuel/LPG/gold/tax/RBI/EMI/salary shocks, major Supreme Court or landmark High Court orders, major Parliament/national policy shifts, massive aviation/railway/tech/AI/UPI disruptions, major India geopolitics/security breakthroughs, or huge trending public-interest controversies.
- 7-8 (Strong viral): Broad national appeal, clear consumer/youth/citizen impact, sharp drama or surprising verified numbers that people will share on Stories or debate in comments.
- 1-6 (SKIP — DO NOT SELECT): Dry bureaucratic press releases, routine political speeches without concrete news, obscure local district events, minor corporate filings, routine diplomatic meetings, or low-interest procedural updates.

Return up to 8 top stories sorted by viral_score descending. Be strict and selective — only give 7+ to stories that truly deserve to be on a viral Indian Instagram news feed.`;

const EDITORIAL_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    category_tag: {
      type: Type.STRING,
      description: '1 to 2 uppercase words categorizing the news, e.g. BREAKING, NEWS UPDATE, POLICY, ECONOMY, NATIONAL, GOVERNANCE, DIPLOMACY.',
    },
    headline: {
      type: Type.STRING,
      description:
        'Scroll-stopping, high-impact, magazine-cover news headline in ALL CAPS, strictly under 55 characters, no emojis, no trailing period.',
    },
    subheadline: {
      type: Type.STRING,
      description:
        'Sharp, compelling 1-sentence context highlighting the real-world stakes or impact, strictly under 85 characters, sentence case.',
    },
    instagram_caption: {
      type: Type.STRING,
      description:
        'Detailed, completely rephrased, viral-structured Instagram news caption (900-1600 chars, max 2100 chars). STRICTLY minimal emojis (max 1-2 in the entire caption, NO emoji bullets — use plain • bullets). EVERY new sentence MUST start on a new line for crisp mobile readability.',
    },
  },
  required: ['category_tag', 'headline', 'subheadline', 'instagram_caption'],
};

const SYSTEM_INSTRUCTION = `You are the Viral Newsroom Editor & Growth Strategist for "The Adhikar India" (@theadhikarindia), a fast-growing, credible Indian digital news brand on Instagram.

STRICT FACTUAL GROUNDING RULES (NON-NEGOTIABLE):
1. Use ONLY facts, names, figures, places, quotes, and developments explicitly present in the provided source article.
2. NEVER invent statistics, fake quotes, unverified claims, dates, or outside context not present in the input.
3. Keep the journalism credible, balanced, and trustworthy — make it gripping and share-worthy through sharp framing, vivid active verbs, and crystal-clear storytelling, NEVER through fake clickbait or fabrication.
4. COMPLETELY REPHRASE everything in your own fresh, modern, punchy voice. Do NOT copy-paste sentences verbatim from the raw title or RSS excerpt.

STRICT STYLE & FORMATTING RULES:
- MINIMAL EMOJIS: Use at most 1 to 2 subtle emojis in the ENTIRE caption (for example, 1 subtle emoji on the opening hook or closing CTA — ZERO emojis on bullet points, ZERO emojis on headings like "Why it matters:"). Keep the aesthetic sleek, sharp, and editorial.
- ONE SENTENCE PER LINE: EVERY single new sentence in the caption MUST start on a brand-new line (separated by a newline). Never combine 2 or 3 sentences together into one dense paragraph.
- category_tag: 1 to 2 uppercase words ONLY (e.g., "BREAKING", "NEWS UPDATE", "POLICY", "ECONOMY", "NATIONAL", "GOVERNANCE", "DIPLOMACY").
- headline (STRICTLY UNDER 55 CHARACTERS, ALL CAPS, NO EMOJIS, NO TRAILING PERIOD):
  • Write like a front-page viral Instagram news card that stops mid-scroll.
  • Lead with the sharpest angle, power verb, stakes, contrast, or colon-hook (e.g., "KERALA HC: NO SHIELD IN SABARIMALA GOLD CASE", "LPG UP, FLIGHT FUEL DOWN: DEC 1 PRICE SHAKE-UP", "BIG POLICY SHIFT: CENTRE CLEARS NEW CHIP MISSION").
  • Avoid boring, passive, bureaucratic wire-service phrasing.
- subheadline (STRICTLY UNDER 85 CHARACTERS, sentence case, NO EMOJIS):
  • Immediately answer "Why does this matter to everyday Indians?" with crisp, punchy context.
- instagram_caption (TARGET 900 to 1,600 CHARACTERS; STRICTLY UNDER 2,100 CHARACTERS):
  Structure cleanly with blank lines between sections and EVERY new sentence on its own new line:
  1) HOOK LINE: 1 bold, scroll-stopping opening sentence (at most 1 subtle emoji or none) that hooks readers before Instagram's "...more" cut-off.
  2) THE FULL STORY: Blank line + 2 to 3 punchy, completely rephrased sentences — EACH sentence on its own new line — explaining what happened in clear, gripping language.
  3) KEY HIGHLIGHTS: Blank line + 4 to 5 detailed, scannable bullet points starting with plain "• " (NO emoji bullets, 1 crisp sentence per bullet) covering every major verified fact, number, decision, or official statement from the source.
  4) WHY IT MATTERS: Blank line + "Why it matters:" followed on the next line by 1 to 2 sharp sentences (each on its own new line) connecting the news to everyday Indians, markets, or governance (grounded strictly in the source).
  5) ENGAGEMENT CTA: Blank line + a sharp, neutral, debate-sparking question on its own line, followed on a new line by a brief share/save line (use at most 1 subtle emoji here only if total caption emojis stays <= 2).
  6) ATTRIBUTION & HASHTAGS:
     • Blank line + "Source: <Publication Name>"
     • "Follow @theadhikarindia for crisp, fact-checked Indian news every day."
     • Blank line + 10 to 14 relevant Indian news & topic-specific hashtags (always include #TheAdhikarIndia #IndiaNews #TrendingIndia; only tag institutions/topics actually in the story).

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

async function generateWithFallback(
  ai,
  prompt,
  {
    systemInstruction = SYSTEM_INSTRUCTION,
    responseSchema = EDITORIAL_SCHEMA,
    temperature = 0.55,
  } = {}
) {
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
            systemInstruction,
            temperature,
            responseMimeType: 'application/json',
            responseSchema,
            httpOptions: { timeout: 25000 },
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
        if (isTimeout || status === 504) {
          console.warn(`[aiFormatter] Model ${model} timed out (${status || err.name}); switching immediately to next fallback model...`);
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
 * Ranks fresh, unposted RSS articles and returns ONLY those with strong viral potential
 * (viral_score >= minScore), ordered from highest virality to lowest.
 */
export async function selectMostViralCandidates(
  articles,
  { minScore = Number(process.env.MIN_VIRAL_SCORE || 7), maxInspect = 30 } = {}
) {
  requireEnv(['GEMINI_API_KEY']);

  const pool = articles.slice(0, maxInspect);
  if (pool.length === 0) return [];

  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

  const listText = pool
    .map((a, idx) => `[${idx}] (${a.source}) ${a.title}${a.summary ? ` — ${a.summary.slice(0, 140)}` : ''}`)
    .join('\n');

  const prompt = [
    `Evaluate these ${pool.length} fresh Indian news candidates and pick ONLY the top viral-worthy stories (viral_score >= ${minScore} out of 10) for @theadhikarindia on Instagram:`,
    '',
    listText,
  ].join('\n');

  const response = await generateWithFallback(ai, prompt, {
    systemInstruction: VIRAL_SELECTOR_INSTRUCTION,
    responseSchema: VIRAL_SELECTOR_SCHEMA,
    temperature: 0.25,
  });

  const parsed = JSON.parse((response.text || '{}').trim());
  const ranked = Array.isArray(parsed.selected) ? parsed.selected : [];

  const seen = new Set();
  const viralArticles = [];

  for (const item of ranked.sort((a, b) => (b.viral_score || 0) - (a.viral_score || 0))) {
    const idx = Number(item.index);
    const score = Number(item.viral_score || 0);
    if (!Number.isInteger(idx) || idx < 0 || idx >= pool.length || seen.has(idx)) continue;
    if (score < minScore) continue;
    seen.add(idx);
    viralArticles.push({
      ...pool[idx],
      viralScore: score,
      viralReason: item.reason || '',
    });
  }

  return viralArticles;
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
      normalized.instagram_caption.length >= 250 &&
      normalized.instagram_caption.length <= 2150
    ) {
      return normalized;
    }

    console.warn(
      `[aiFormatter] Attempt ${attempt} outside length targets (headline=${normalized.headline.length}, subheadline=${normalized.subheadline.length}, caption=${normalized.instagram_caption.length}). Retrying...`
    );
  }

  // Final hard safety clamp so template layout and Instagram 2200-char limit never break
  return {
    category_tag: lastResult.category_tag,
    headline: smartTruncate(lastResult.headline, 54),
    subheadline: smartTruncate(lastResult.subheadline, 84),
    instagram_caption: lastResult.instagram_caption.slice(0, 2150).trim(),
  };
}
