import { GoogleGenAI, Type } from '@google/genai';
import sharp from 'sharp';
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
          topic_key: {
            type: Type.STRING,
            description: 'Short 2-3 word lowercase slug identifying the core topic, e.g. "fda-protein-raid", "hdfc-locker-theft".',
          },
          recommended_format: {
            type: Type.STRING,
            description: 'Best Instagram format for this story: "reel" (urgent breaking shock / visual drama) or "carousel" (numbers, rules, explainers, multi-point consumer impact).',
          },
          reason: {
            type: Type.STRING,
            description: 'Short 1-line reason why this story will get saves, shares, and comments on Instagram.',
          },
        },
        required: ['index', 'viral_score', 'topic_key', 'recommended_format', 'reason'],
      },
    },
  },
  required: ['selected'],
};

const VIRAL_SELECTOR_INSTRUCTION = `You are the Viral Growth Editor for "The Adhikar India" (@theadhikarindia), an Indian digital news brand on Instagram.

Your job is to filter fresh news headlines and select ONLY stories that trigger high Instagram Saves, DM Shares, and Comment Debates among young & mainstream Indian audiences.

SCORING GUIDE (1-10):
- 9-10 (Must-post viral): Direct everyday impact or massive nationwide debate — health/food/supplement safety alerts, banking/RBI/UPI/EMI/tax/LPG/gold shocks, landmark Supreme Court / High Court orders, viral work-culture/consumer/aviation/railway crises, major tech/WhatsApp/AI privacy rules, major national policy shifts.
- 7-8 (Strong viral): Broad national appeal, clear citizen/youth/wallet impact, surprising verified numbers or dramatic developments people will forward on WhatsApp/IG DMs.
- 1-6 (SKIP — DO NOT SELECT): Dry bureaucratic press releases, routine political speeches without concrete action, obscure local district events, minor corporate filings, routine diplomatic meetings, or repetitive incremental updates of a topic already covered recently.

CRITICAL DIVERSITY RULE:
- You will be given a list of topics already posted in the last 24 hours. NEVER pick another follow-up or repeat angle on any of those recently posted topics.
- Also never pick two stories from the candidate list about the same topic — pick only the strongest one.

Return up to 8 top stories sorted by viral_score descending. Be strict and selective.`;

const VISION_QA_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    clean: {
      type: Type.BOOLEAN,
      description: 'true if this image is a clean editorial photo suitable as a full-bleed Instagram news background; false if it has baked-in headline text, promotional banners, heavy watermarks, or garbled AI text.',
    },
    has_baked_text: {
      type: Type.BOOLEAN,
      description: 'true if large graphic headline text, news tickers, or garbled AI-generated text overlays are baked onto the image.',
    },
    reason: {
      type: Type.STRING,
      description: 'Brief 5-10 word visual assessment.',
    },
  },
  required: ['clean', 'has_baked_text', 'reason'],
};

const EDITORIAL_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    category_tag: {
      type: Type.STRING,
      description: '1 to 2 uppercase words categorizing the news, e.g. BREAKING, HEALTH ALERT, POLICY, MONEY, TECH, NATIONAL, EXPLAINER.',
    },
    headline: {
      type: Type.STRING,
      description:
        'Scroll-stopping, high-stakes Instagram cover headline in ALL CAPS, strictly under 54 characters, no emojis, no trailing period. Use curiosity, direct YOU impact, or shock numbers — NOT dry wire-service phrasing.',
    },
    highlight_words: {
      type: Type.ARRAY,
      description:
        '1 to 3 exact uppercase words or short phrases that appear verbatim inside `headline` to highlight in editorial yellow (#FFD400) for instant visual pop.',
      items: { type: Type.STRING },
    },
    subheadline: {
      type: Type.STRING,
      description:
        'Sharp, compelling 1-sentence human-stakes context strictly under 84 characters, sentence case, no emojis.',
    },
    carousel_slides: {
      type: Type.ARRAY,
      description:
        '3 to 4 crisp, high-retention middle fact slides for an Instagram Carousel (Slide 2 to Slide 5). Each slide covers ONE distinct verified fact, figure, or real-world impact from the source.',
      items: {
        type: Type.OBJECT,
        properties: {
          eyebrow: {
            type: Type.STRING,
            description: 'Short 1-3 word uppercase label, e.g. "THE CRACKDOWN", "BY THE NUMBERS", "WHAT HAPPENED", "WHY IT MATTERS".',
          },
          stat: {
            type: Type.STRING,
            description: 'Optional short punchy hero figure/phrase verified in the source (max 18 chars, e.g. "₹108.45 CRORE", "89% OF STOCK", "DEC 31 DEADLINE"), or empty string if no clear figure.',
          },
          title: {
            type: Type.STRING,
            description: 'Bold uppercase slide headline (max 48 chars, no emojis).',
          },
          body: {
            type: Type.STRING,
            description: '1 to 2 ultra-clear, completely rephrased sentences (max 145 chars total, grounded strictly in source).',
          },
        },
        required: ['eyebrow', 'stat', 'title', 'body'],
      },
    },
    cta_question: {
      type: Type.STRING,
      description:
        'A sharp, polarizing 2-sided A vs B debate question (max 92 chars, no emojis) that compels readers to comment immediately, e.g. "Should banks be 100% liable for locker losses — YES or NO?".',
    },
    reel_beats: {
      type: Type.ARRAY,
      description:
        'Exactly 2 short kinetic on-screen beats for a breaking-news Reel (displayed after the cover headline).',
      items: {
        type: Type.OBJECT,
        properties: {
          tag: {
            type: Type.STRING,
            description: '1-2 uppercase words, e.g. "KEY NUMBER", "THE IMPACT", "WHAT NEXT".',
          },
          stat: {
            type: Type.STRING,
            description: 'Optional short verified number/callout (max 16 chars) or empty string.',
          },
          text: {
            type: Type.STRING,
            description: 'Punchy 1-line kinetic statement (max 68 chars, grounded strictly in source).',
          },
        },
        required: ['tag', 'stat', 'text'],
      },
    },
    reel_voiceover: {
      type: Type.OBJECT,
      description:
        '3 crisp spoken English voiceover lines for a female Indian breaking-news anchor, synced 1-to-1 with the 3 Reel visual phases (Hook -> Beat 1 -> Beat 2 / Debate CTA). Pure natural English only (no Hindi/Hinglish), written for effortless speech pronunciation (e.g. "108 crore rupees" instead of "₹108 CR"). Keep ultra-tight: 26 to 38 words TOTAL across all 3 lines (~12-16 seconds).',
      properties: {
        hook: {
          type: Type.STRING,
          description:
            'Phase 1 spoken hook (8 to 12 words, max 85 chars). Stop the scroll in the first 1.5 seconds with immediate stakes or tension.',
        },
        beat1: {
          type: Type.STRING,
          description:
            'Phase 2 spoken shock fact/number (9 to 13 words, max 95 chars). Deliver the sharpest verified figure or action clearly.',
        },
        beat2_cta: {
          type: Type.STRING,
          description:
            'Phase 3 spoken impact + short debate CTA (9 to 13 words, max 95 chars). Close with why it matters and ask viewers to comment.',
        },
      },
      required: ['hook', 'beat1', 'beat2_cta'],
    },
    instagram_caption: {
      type: Type.STRING,
      description:
        'Viral-structured Instagram caption (750-1500 chars, strictly under 2050 chars). Line 1 is an explosive curiosity/stakes hook with natural search keywords. EVERY new sentence starts on a new line. Max 1-2 subtle emojis total, plain • bullets, ends with binary debate CTA + Source + 4-6 hyper-specific hashtags.',
    },
  },
  required: [
    'category_tag',
    'headline',
    'highlight_words',
    'subheadline',
    'carousel_slides',
    'cta_question',
    'reel_beats',
    'reel_voiceover',
    'instagram_caption',
  ],
};

const SYSTEM_INSTRUCTION = `You are the Viral Newsroom Editor & Instagram Growth Strategist for "The Adhikar India" (@theadhikarindia), a modern, credible Indian digital news brand.

STRICT FACTUAL GROUNDING RULES (NON-NEGOTIABLE):
1. Use ONLY facts, names, figures, places, quotes, and developments explicitly present in the provided source article.
2. NEVER invent statistics, fake quotes, unverified claims, dates, or outside context.
3. Keep the journalism credible, balanced, and trustworthy — create scroll-stopping impact through sharp framing, human stakes, active verbs, and clarity, NEVER through fabrication.
4. COMPLETELY REPHRASE everything in your own crisp editorial voice. Never copy-paste sentences verbatim from the raw title or excerpt.

VIRAL EDITORIAL CRAFT (INSTAGRAM 2026):
- headline (STRICTLY <= 53 CHARS, ALL CAPS, NO EMOJIS, NO TRAILING PERIOD):
  • NEVER write boring newspaper wire headlines like "MAHARASHTRA FDA SEIZES RS 108 CRORE SUPPLEMENTS" or "DELIMITATION BILL FACES RAJYA SABHA TEST".
  • Lead with direct "YOU" stakes, tension, contrast, or a jaw-dropping verified number (e.g., "IS YOUR PROTEIN SAFE? ₹108 CR SEIZED", "₹35 LAKH VANISHED FROM HDFC LOCKER", "WHATSAPP PUSHES BACK ON INDIA SIM RULE").
  • Use ₹ for rupees when the source states Indian rupees.
- highlight_words:
  • Pick 1 to 2 short exact words/phrases from headline that carry the shock/stakes (e.g., ["₹108 CR", "PROTEIN SAFE?"] or ["₹35 LAKH", "VANISHED"]) so our renderer highlights them in vibrant yellow.
- subheadline (STRICTLY <= 83 CHARS, sentence case, NO EMOJIS):
  • Immediately clarify the real-world stakes in plain, human language.
- carousel_slides (3 to 4 crisp slides):
  • Design for fast mobile swiping — each slide delivers ONE memorable verified fact, stat, or consequence so users swipe to the end and hit Save/Share.
  • Keep title <= 46 chars and body <= 140 chars. Never cram paragraphs onto a slide.
- cta_question (STRICTLY <= 90 CHARS):
  • Write a specific, neutral, 2-sided A vs B question people can answer in 1 word or debate in comments (e.g., "Should supplement brands face criminal action for fake labels — YES or NO?").
- reel_beats (EXACTLY 2 beats):
  • Beat 1: The sharpest verified shock number or action from the story (<= 66 chars).
  • Beat 2: Why it directly hits everyday Indians (<= 66 chars).
- reel_voiceover (3 crisp spoken English anchor lines, PURE ENGLISH ONLY — no Hindi/Hinglish):
  • Written specifically to sound like a real, warm, confident Indian female digital news anchor talking directly to the viewer (~12–16 seconds total, 8–13 words per line).
  • Sound human, NOT like a stiff headline reader: use natural conversational flow, contractions ("it's", "that's", "here's"), and natural comma pauses where a real anchor breathes.
  • Expand abbreviations and currency symbols naturally for speech (e.g. write "108 crore rupees" not "₹108 CR", "50 percent" not "50%", "Reserve Bank of India" or "R B I"). No hashtags, no emojis, no bullet symbols.
  • hook: Stop the scroll immediately in the first 1.5 seconds (aligns with on-screen headline).
  • beat1: Deliver the key verified number or dramatic action cleanly (aligns with Beat 1 card).
  • beat2_cta: State why it hits everyday Indians and end with the quick debate question (aligns with Beat 2 / CTA card).
- instagram_caption (TARGET 800 to 1,450 CHARACTERS; STRICTLY UNDER 2,050 CHARACTERS):
  • MINIMAL EMOJIS: At most 1-2 subtle emojis in the entire caption. ZERO emojis on bullet points or headings.
  • ONE SENTENCE PER LINE: Every new sentence MUST start on a brand-new line.
  • Structure:
    1) EXPLOSIVE LINE 1 HOOK (above the "...more" fold): 1 punchy, curiosity-driven sentence containing natural searchable topic keywords (never start with dry filler like "A shocking dispute has escalated...").
    2) CONTEXT (blank line + 2 short sentences, each on its own line).
    3) KEY FACTS (blank line + 3 to 4 crisp plain "• " bullets, 1 sentence per bullet).
    4) WHY IT MATTERS (blank line + "Why it matters:" + next line 1-2 sharp sentences, each on its own line).
    5) DEBATE CTA (blank line + the exact 2-sided A/B question + next line: "Drop your take below and send this to someone who needs to see it.").
    6) ATTRIBUTION & 2026 IG SEO HASHTAGS:
       • Blank line + "Source: <Publication Name>"
       • "Follow @theadhikarindia for sharp, verified Indian news."
       • Blank line + 4 to 6 hyper-specific hashtags ONLY (always include #TheAdhikarIndia #IndiaNews + 2-4 exact story-specific tags; NO generic filler tags like #NewsUpdate or #TrendingIndia).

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

function parseJsonLenient(rawText) {
  let cleaned = String(rawText || '').trim();
  if (!cleaned) {
    throw new Error('Empty JSON response from Gemini.');
  }
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    throw new Error(`Malformed JSON from Gemini: ${cleaned.slice(0, 200)}`);
  }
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

  const rawHighlights = Array.isArray(parsed.highlight_words) ? parsed.highlight_words : [];
  const highlight_words = rawHighlights
    .map((w) => String(w || '').trim().toUpperCase())
    .filter((w) => w.length >= 2 && headline.includes(w))
    .slice(0, 3);

  const rawSlides = Array.isArray(parsed.carousel_slides) ? parsed.carousel_slides : [];
  const carousel_slides = rawSlides
    .map((s) => ({
      eyebrow: smartTruncate(String(s?.eyebrow || 'KEY FACT').toUpperCase(), 24),
      stat: smartTruncate(String(s?.stat || '').toUpperCase(), 20),
      title: smartTruncate(String(s?.title || '').toUpperCase(), 54),
      body: smartTruncate(String(s?.body || ''), 160),
    }))
    .filter((s) => s.title && s.body)
    .slice(0, 4);

  const rawBeats = Array.isArray(parsed.reel_beats) ? parsed.reel_beats : [];
  const reel_beats = rawBeats
    .map((b) => ({
      tag: smartTruncate(String(b?.tag || 'KEY FACT').toUpperCase(), 18),
      stat: smartTruncate(String(b?.stat || '').toUpperCase(), 18),
      text: smartTruncate(String(b?.text || ''), 76),
    }))
    .filter((b) => b.text)
    .slice(0, 2);

  const cta_question = smartTruncate(
    String(parsed.cta_question || 'What is your take on this development — YES or NO?'),
    96
  );

  const rawVo = parsed.reel_voiceover && typeof parsed.reel_voiceover === 'object' ? parsed.reel_voiceover : {};
  const cleanSpeech = (txt, maxLen) =>
    smartTruncate(
      String(txt || '')
        .replace(/₹\s*([\d,.]+)\s*(cr|crore|crores)\b/gi, '$1 crore rupees')
        .replace(/₹\s*([\d,.]+)\s*(lakh|lakhs)\b/gi, '$1 lakh rupees')
        .replace(/₹\s*([\d,.]+)/g, '$1 rupees')
        .replace(/\bRs\.?\s*([\d,.]+)\s*(cr|crore|crores)\b/gi, '$1 crore rupees')
        .replace(/\bRs\.?\s*([\d,.]+)/gi, '$1 rupees')
        .replace(/[•|*_~`#]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
      maxLen
    );

  const reel_voiceover = {
    hook: cleanSpeech(rawVo.hook || `${headline}. ${subheadline}`, 140),
    beat1: cleanSpeech(
      rawVo.beat1 ||
        [reel_beats[0]?.stat, reel_beats[0]?.text].filter(Boolean).join('. ') ||
        subheadline,
      145
    ),
    beat2_cta: cleanSpeech(
      rawVo.beat2_cta ||
        `${reel_beats[1]?.text ? `${reel_beats[1].text}. ` : ''}${cta_question}`,
      150
    ),
  };

  return {
    category_tag,
    headline,
    highlight_words,
    subheadline,
    carousel_slides,
    cta_question,
    reel_beats,
    reel_voiceover,
    instagram_caption,
  };
}

async function generateWithFallback(
  ai,
  contents,
  {
    systemInstruction = SYSTEM_INSTRUCTION,
    responseSchema = EDITORIAL_SCHEMA,
    temperature = 0.55,
    timeoutMs = 25000,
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
          contents,
          config: {
            systemInstruction,
            temperature,
            responseMimeType: 'application/json',
            responseSchema,
            httpOptions: { timeout: timeoutMs },
          },
        });
        if (!response?.text || !response.text.trim()) {
          throw new Error(`Model ${model} returned empty text (possibly safety-filtered).`);
        }
        if (model !== config.geminiModel) {
          console.log(`[aiFormatter] Succeeded using fallback model: ${model}`);
        }
        return response;
      } catch (err) {
        lastErr = err;
        const status = err?.status || err?.code;
        const msg = String(err?.message || '');
        const isTimeout = err?.name === 'AbortError' || /timeout|deadline/i.test(msg);
        const isEmpty = /empty text/i.test(msg);
        const isTransient = status === 503 || status === 504 || status === 429 || status === 500 || isTimeout || isEmpty;
        const isUnavailableModel = status === 404;

        if (isUnavailableModel) {
          console.warn(`[aiFormatter] Model ${model} returned 404; trying next fallback model...`);
          break;
        }
        if (isTimeout || status === 504 || isEmpty) {
          console.warn(`[aiFormatter] Model ${model} failed (${status || msg.slice(0, 60)}); switching to next fallback model...`);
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

  throw lastErr || new Error('All Gemini models failed to generate content.');
}

/**
 * Uses Gemini Vision to check if a news thumbnail is a clean editorial photo
 * or cluttered with baked-in headline text, banners, or garbled AI text.
 * Fails open (returns clean: true) on API/network errors so publishing never stalls.
 */
export async function assessImageCleanliness(imageBuffer, mimeType = 'image/jpeg') {
  if (!config.enableVisionQa || !config.geminiApiKey) {
    return { clean: true, has_baked_text: false, reason: 'vision QA disabled' };
  }

  try {
    // Downscale to a lightweight JPEG (~15-30 KB) for fast, low-token Vision QA
    const thumbBuf = await sharp(imageBuffer)
      .resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toBuffer();

    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const contents = [
      {
        inlineData: {
          mimeType: 'image/jpeg',
          data: thumbBuf.toString('base64'),
        },
      },
      {
        text: [
          'Inspect this candidate news background image for an Instagram editorial graphic.',
          'Mark clean=false and has_baked_text=true if the image has ANY of:',
          '- Large publisher headline text, red/yellow breaking banners, or graphic text overlays baked into the photo',
          '- Heavy watermarks or split collage templates with text',
          '- Obvious AI-generated gibberish/garbled text on screens, signs, or cards',
          'Mark clean=true if it is a clean editorial photograph (small incidental real-world text like a microphone logo, building sign, or product label in the background is totally fine).',
        ].join('\n'),
      },
    ];

    const response = await generateWithFallback(ai, contents, {
      systemInstruction: 'You are a strict visual photo editor checking whether a news image is clean enough for a magazine-style Instagram card.',
      responseSchema: VISION_QA_SCHEMA,
      temperature: 0.1,
      timeoutMs: 15000,
    });

    const parsed = parseJsonLenient(response.text);
    return {
      clean: Boolean(parsed.clean) && !parsed.has_baked_text,
      has_baked_text: Boolean(parsed.has_baked_text),
      reason: String(parsed.reason || ''),
    };
  } catch (err) {
    console.warn(`[aiFormatter] Vision QA skipped (${err.message}); allowing candidate image.`);
    return { clean: true, has_baked_text: false, reason: 'vision QA fallback' };
  }
}

/**
 * Ranks fresh, unposted RSS articles and returns ONLY those with strong viral potential
 * (viral_score >= minScore), avoiding recently covered topics.
 */
export async function selectMostViralCandidates(
  articles,
  { minScore = config.minViralScore, maxInspect = 32, recentTopics = [] } = {}
) {
  requireEnv(['GEMINI_API_KEY']);

  const pool = articles.slice(0, maxInspect);
  if (pool.length === 0) return [];

  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

  const listText = pool
    .map((a, idx) => `[${idx}] (${a.source}) ${a.title}${a.summary ? ` — ${a.summary.slice(0, 140)}` : ''}`)
    .join('\n');

  const recentBlock =
    recentTopics.length > 0
      ? [
          'RECENTLY POSTED TOPICS IN THE LAST 24 HOURS (DO NOT PICK REPEAT ANGLES OF THESE):',
          ...recentTopics.map((t) => `- ${t.headline || t.title}${t.topicKey ? ` [${t.topicKey}]` : ''}`),
          '',
        ].join('\n')
      : '';

  const prompt = [
    recentBlock,
    `Evaluate these ${pool.length} fresh Indian news candidates and pick ONLY the top viral-worthy stories (viral_score >= ${minScore}/10) for @theadhikarindia on Instagram:`,
    '',
    listText,
  ]
    .filter(Boolean)
    .join('\n');

  const response = await generateWithFallback(ai, prompt, {
    systemInstruction: VIRAL_SELECTOR_INSTRUCTION,
    responseSchema: VIRAL_SELECTOR_SCHEMA,
    temperature: 0.25,
  });

  const parsed = parseJsonLenient(response.text);
  const ranked = Array.isArray(parsed.selected) ? parsed.selected : [];

  const seenIdx = new Set();
  const seenTopic = new Set();
  const viralArticles = [];

  for (const item of ranked.sort((a, b) => (b.viral_score || 0) - (a.viral_score || 0))) {
    const idx = Number(item.index);
    const score = Number(item.viral_score || 0);
    const topicKey = String(item.topic_key || '').trim().toLowerCase();
    if (!Number.isInteger(idx) || idx < 0 || idx >= pool.length || seenIdx.has(idx)) continue;
    if (score < minScore) continue;
    if (topicKey && seenTopic.has(topicKey)) continue;

    seenIdx.add(idx);
    if (topicKey) seenTopic.add(topicKey);

    const recFmt = String(item.recommended_format || '').toLowerCase();
    viralArticles.push({
      ...pool[idx],
      viralScore: score,
      viralReason: item.reason || '',
      topicKey,
      recommendedFormat: recFmt === 'reel' || recFmt === 'carousel' ? recFmt : 'carousel',
    });
  }

  return viralArticles;
}

/**
 * Formats a raw news article into a grounded Instagram viral editorial package
 * (cover headline + highlights, carousel fact slides, Reel beats, debate CTA, and SEO caption).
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
    'Generate the strict JSON viral editorial package (cover headline with highlight_words, 3-4 carousel_slides, 2 reel_beats, 3-line English reel_voiceover, binary cta_question, and viral SEO instagram_caption) following every factual grounding rule.',
  ].join('\n');

  let lastResult = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt =
      attempt === 1
        ? basePrompt
        : `${basePrompt}\n\nIMPORTANT CORRECTION: Previous output was outside target limits (headline=${lastResult.headline.length} chars, max 53; subheadline=${lastResult.subheadline.length} chars, max 83; slides=${lastResult.carousel_slides.length}, need 3-4). Tighten so headline <= 53 chars, subheadline <= 83 chars, and carousel_slides has 3-4 crisp slides.`;

    const response = await generateWithFallback(ai, prompt);
    const parsed = parseJsonLenient(response.text);
    const normalized = normalizeEditorial(parsed, article);
    lastResult = normalized;

    if (
      normalized.headline.length > 0 &&
      normalized.headline.length < 55 &&
      normalized.subheadline.length > 0 &&
      normalized.subheadline.length < 85 &&
      normalized.carousel_slides.length >= 2 &&
      normalized.instagram_caption.length >= 250 &&
      normalized.instagram_caption.length <= 2100
    ) {
      return normalized;
    }

    console.warn(
      `[aiFormatter] Attempt ${attempt} outside targets (headline=${normalized.headline.length}, sub=${normalized.subheadline.length}, slides=${normalized.carousel_slides.length}, caption=${normalized.instagram_caption.length}). Retrying...`
    );
  }

  // Final safety clamp so template layouts and Instagram 2200-char limit never break
  const clampedHeadline = smartTruncate(lastResult.headline, 53);
  const clampedHighlights = lastResult.highlight_words.filter((w) => clampedHeadline.includes(w));

  return {
    category_tag: lastResult.category_tag,
    headline: clampedHeadline,
    highlight_words: clampedHighlights,
    subheadline: smartTruncate(lastResult.subheadline, 83),
    carousel_slides: lastResult.carousel_slides,
    cta_question: lastResult.cta_question,
    reel_beats: lastResult.reel_beats,
    reel_voiceover: lastResult.reel_voiceover,
    instagram_caption: lastResult.instagram_caption.slice(0, 2080).trim(),
  };
}
