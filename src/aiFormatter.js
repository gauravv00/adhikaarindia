import fs from 'node:fs/promises';
import { GoogleGenAI, Type } from '@google/genai';
import sharp from 'sharp';
import { config, requireEnv } from './config.js';

export const ALLOWED_GENRES = [
  'sports_strategy',
  'cinema_film',
  'pop_culture_media',
  'motorsport',
  'government_governance',
  'live_performance_humor',
  'law_judiciary',
  'science_innovation',
];

export const ACHIEVEMENT_OR_CONTROVERSY_GENRES = new Set([
  'sports_strategy',
  'cinema_film',
  'pop_culture_media',
  'motorsport',
  'live_performance_humor',
]);

export const TRIGGER_TYPES = [
  'achievement',
  'controversy',
  'policy_impact',
  'routine_noise',
];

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
          genre: {
            type: Type.STRING,
            enum: [...ALLOWED_GENRES, 'irrelevant'],
            description: 'Exact curated genre this story belongs to, or "irrelevant" if outside all 8 curated genres.',
          },
          trigger_type: {
            type: Type.STRING,
            enum: TRIGGER_TYPES,
            description: 'Core viral trigger: "achievement", "controversy", "policy_impact", or "routine_noise".',
          },
          topic_key: {
            type: Type.STRING,
            description: 'Short 2-3 word lowercase slug identifying the core topic, e.g. "gukesh-fide-win", "f1-penalty-row".',
          },
          recommended_format: {
            type: Type.STRING,
            enum: ['carousel', 'reel'],
            description:
              'Best Instagram format: default to "reel" (maximizes non-follower Reach, Plays & Shares across breaking news, controversies, achievements, policy shocks, and viral debates); use "carousel" ONLY for rare, dense multi-point explainers, checklists, or step-by-step court/rule comparisons that strongly reward Saves.',
          },
          format_reason: {
            type: Type.STRING,
            description: 'Short 1-line explanation of why reel (Reach & Shares) or carousel (high-save breakdown) fits this story best.',
          },
          reason: {
            type: Type.STRING,
            description: 'Short 1-line reason why this story will get saves, shares, and comments on Instagram.',
          },
        },
        required: [
          'index',
          'viral_score',
          'genre',
          'trigger_type',
          'topic_key',
          'recommended_format',
          'format_reason',
          'reason',
        ],
      },
    },
  },
  required: ['selected'],
};

const VIRAL_SELECTOR_INSTRUCTION = `You are the Viral Growth Editor for "The Adhikar India" (@theadhikarindia), a modern Indian digital news brand on Instagram.

Your job is to filter fresh news headlines STRICTLY around our 8 curated interest genres and select ONLY high-impact stories that trigger high Instagram Saves, DM Shares, and Comment Debates.

THE 8 ALLOWED CURATED GENRES:
1. sports_strategy: Chess (e.g., Gukesh, Praggnanandhaa, FIDE), Football, Cricket, Olympics, and major Indian sporting milestones.
2. cinema_film: Bollywood & major Indian cinema.
3. pop_culture_media: Entertainment, reality TV, standalone movies, OTT series, and major Indian creator projects (e.g., Dhindora / YouTube originals).
4. motorsport: Formula 1 (F1) races, driver moves, team drama, and technical controversies.
5. government_governance: Indian politics, cabinet decisions, bills, public policies, and major economic/consumer rules impacting citizens.
6. live_performance_humor: Stand-up comedians, live comedy tours, censorship/free-speech rows involving comics.
7. law_judiciary: Supreme Court / High Court verdicts, landmark legal rulings, constitutional & citizen rights.
8. science_innovation: Tech breakthroughs, AI models/regulations, ISRO, startups, and digital infrastructure.
- Any story outside these 8 genres MUST be tagged genre: "irrelevant", trigger_type: "routine_noise", and scored <= 4.

MANDATORY GATEKEEPER RULES (SCORING 1-10):
- STRICT "ACHIEVEMENT OR CONTROVERSY" GATE for [sports_strategy, cinema_film, pop_culture_media, motorsport, live_performance_humor]:
  • ONLY score >= 7 if the story represents a MAJOR ACHIEVEMENT (trigger_type: "achievement" — historic win, world record, milestone release, box-office/critical triumph) OR a MAJOR CONTROVERSY / VIRAL DEBATE (trigger_type: "controversy" — F1 penalty drama, comedian censorship/FIR row, major Bollywood/OTT backlash, chess cheating/federation dispute).
  • Routine match previews, transfer rumors, celebrity airport looks, relationship gossip, birthday tributes, or minor casting news MUST be tagged trigger_type: "routine_noise" and scored <= 4.
- STRICT IMPACT GATE for [government_governance, law_judiciary, science_innovation]:
  • Score >= 7 for landmark Supreme Court / High Court rulings, high-impact policies/bills/RBI/citizen rules (trigger_type: "policy_impact"), or major AI/tech/ISRO breakthroughs/regulatory clashes (trigger_type: "achievement" or "controversy").
  • Penalize (<= 4, trigger_type: "routine_noise") routine political mudslinging, press-conference bickering, or speeches with no concrete policy or legal outcome.

SMART FORMAT SELECTION (recommended_format):
- DEFAULT TO "reel" for ~80% of stories: breaking controversies, historic sports/ISRO/cinema achievements, court/policy shocks, comedian/pop-culture rows, F1 drama, and single-hook news (Reels drive non-follower discovery, Reach & Shares).
- Reserve "carousel" ONLY for truly dense, multi-point explainers (e.g., 4+ distinct budget/tax rule changes, detailed SC guidelines, or save-worthy checklists) where swiping adds clear reference value. Follow the Historical Format Performance data below whenever Reels strongly outperform Carousels.

CRITICAL DIVERSITY RULE:
- You will be given a list of topics already posted in the last 24 hours. NEVER pick another follow-up or repeat angle on any of those recently posted topics.
- Also never pick two stories from the candidate list about the same topic — pick only the strongest one.

Return up to 8 top qualifying stories (score >= 7, valid curated genre, not routine_noise) sorted by viral_score descending. Be strict and selective.`;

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
        'Exactly 3 structured explanatory cards for a 24-32 second Instagram Explainer Reel (displayed sequentially after the Hook and before the Debate CTA): Beat 1 = What Happened (core verified facts/numbers), Beat 2 = Context / Why It Happened (backstory, rule, or both sides), Beat 3 = Real-World Impact (what changes next for citizens/fans).',
      items: {
        type: Type.OBJECT,
        properties: {
          tag: {
            type: Type.STRING,
            description: '1-3 uppercase words labeling the narrative step, e.g. "WHAT HAPPENED", "THE CONTEXT", "HOW IT WORKS", "WHY IT MATTERS", "WHAT NEXT".',
          },
          stat: {
            type: Type.STRING,
            description: 'Optional short verified number/callout (max 18 chars, e.g. "₹108 CRORE", "JAN 1 DEADLINE", "3-2 VERDICT") or empty string.',
          },
          text: {
            type: Type.STRING,
            description: 'Punchy 1-line serif takeaway headline for this beat (max 68 chars, grounded strictly in source).',
          },
          detail: {
            type: Type.STRING,
            description: 'Clear 1-2 sentence explanatory breakdown adding real context, cause, or concrete consequence (max 135 chars, grounded strictly in source).',
          },
        },
        required: ['tag', 'stat', 'text', 'detail'],
      },
    },
    reel_voiceover: {
      type: Type.OBJECT,
      description:
        '5 crisp spoken English voiceover segments for a female Indian digital news explainer anchor, synced 1-to-1 with the 5 Reel visual phases (Hook -> What Happened -> Context -> Real-World Impact -> Debate CTA). Pure natural English only (no Hindi/Hinglish), written for effortless speech pronunciation (e.g. "108 crore rupees" instead of "₹108 CR"). Target 70 to 95 words TOTAL across all 5 segments (~24-32 seconds) so the viewer walks away genuinely understanding the whole story.',
      properties: {
        hook: {
          type: Type.STRING,
          description:
            'Phase 1 spoken hook (10 to 15 words, max 105 chars). Stop the scroll in the first 2 seconds with immediate stakes, tension, or surprise.',
        },
        what_happened: {
          type: Type.STRING,
          description:
            'Phase 2 spoken core facts (16 to 24 words, max 165 chars). Clearly explain what happened, who acted, and the key verified figure.',
        },
        context: {
          type: Type.STRING,
          description:
            'Phase 3 spoken backstory/mechanism (16 to 24 words, max 165 chars). Explain WHY this happened, the underlying rule/dispute, or both sides clearly.',
        },
        impact: {
          type: Type.STRING,
          description:
            'Phase 4 spoken real-world impact (16 to 24 words, max 165 chars). Explain what changes next and how it directly affects everyday Indians or fans.',
        },
        cta: {
          type: Type.STRING,
          description:
            'Phase 5 spoken debate CTA (9 to 15 words, max 110 chars). Ask the sharp 2-sided debate question and invite viewers to comment or share.',
        },
      },
      required: ['hook', 'what_happened', 'context', 'impact', 'cta'],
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
- reel_beats (EXACTLY 3 explanatory beats for a 24–32s mini-explainer Reel):
  • Beat 1 (WHAT HAPPENED): Core verified action, ruling, or shock figure (text <= 66 chars + detail <= 130 chars explaining who did what).
  • Beat 2 (THE CONTEXT / HOW IT WORKS): Backstory, rule, or the two sides driving the story (text <= 66 chars + detail <= 130 chars).
  • Beat 3 (WHY IT MATTERS / WHAT NEXT): Concrete consequence for everyday Indians, citizens, or fans (text <= 66 chars + detail <= 130 chars).
  • Never repeat the headline verbatim in detail — each beat must teach the viewer a NEW verified fact so even muted viewers get a complete explanation.
- reel_voiceover (5 crisp spoken English explainer segments, PURE ENGLISH ONLY — no Hindi/Hinglish):
  • Written like a sharp, warm, authoritative Indian female digital explainer anchor (think Brut / BBC / Vox news explainers) walking the viewer through the story in ~24–32 seconds (70–95 words total).
  • Sound natural and conversational, NOT like a dry teleprompter: use smooth transitions ("Here's why that matters...", "Behind the scenes...", "So what changes for you?"), natural contractions, and clean breathing commas.
  • Expand abbreviations and currency symbols naturally for speech (e.g. write "108 crore rupees" not "₹108 CR", "50 percent" not "50%", "Reserve Bank of India" or "R B I"). No hashtags, no emojis, no bullet symbols.
  • hook (10–15 words): Stop the scroll in 2 seconds with immediate stakes (syncs with Hook cover).
  • what_happened (16–24 words): Clearly break down what actually happened with the key verified fact/number (syncs with Beat 1).
  • context (16–24 words): Explain the backstory, rule, or controversy behind the move so viewers truly understand it (syncs with Beat 2).
  • impact (16–24 words): Spell out what happens next and why everyday people should care (syncs with Beat 3).
  • cta (9–15 words): End with the punchy 2-sided debate question and invite comments (syncs with Debate CTA card).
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
  const defaultBeatTags = ['WHAT HAPPENED', 'THE CONTEXT', 'WHY IT MATTERS'];
  const reel_beats = rawBeats
    .map((b, i) => ({
      tag: smartTruncate(String(b?.tag || defaultBeatTags[i] || 'KEY FACT').toUpperCase(), 22),
      stat: smartTruncate(String(b?.stat || '').toUpperCase(), 20),
      text: smartTruncate(String(b?.text || ''), 76),
      detail: smartTruncate(String(b?.detail || carousel_slides[i]?.body || ''), 148),
    }))
    .filter((b) => b.text)
    .slice(0, 3);

  // Backfill up to 3 explanatory beats from carousel_slides if model returned fewer than 3
  while (reel_beats.length < 3 && carousel_slides[reel_beats.length]) {
    const slide = carousel_slides[reel_beats.length];
    reel_beats.push({
      tag: smartTruncate(slide.eyebrow || defaultBeatTags[reel_beats.length] || 'KEY FACT', 22),
      stat: smartTruncate(slide.stat || '', 20),
      text: smartTruncate(slide.title, 76),
      detail: smartTruncate(slide.body, 148),
    });
  }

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

  const beatFallbackSpeech = (beat, fallback = '') =>
    [beat?.stat, beat?.text, beat?.detail].filter(Boolean).join('. ') || fallback;

  const reel_voiceover = {
    hook: cleanSpeech(rawVo.hook || `${headline}. ${subheadline}`, 150),
    what_happened: cleanSpeech(
      rawVo.what_happened || rawVo.beat1 || beatFallbackSpeech(reel_beats[0], subheadline),
      210
    ),
    context: cleanSpeech(
      rawVo.context || beatFallbackSpeech(reel_beats[1], carousel_slides[1]?.body || subheadline),
      210
    ),
    impact: cleanSpeech(
      rawVo.impact ||
        beatFallbackSpeech(reel_beats[2], carousel_slides[2]?.body || rawVo.beat2_cta || subheadline),
      210
    ),
    cta: cleanSpeech(rawVo.cta || rawVo.beat2_cta || `${cta_question} Drop your take in the comments.`, 150),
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
 * Reads performance_summary.json (generated daily by analytics.js) if available
 * and formats a concise feedback block so Gemini favors genres, trigger types,
 * and formats driving real Saves and Shares on @theadhikarindia.
 */
async function loadHistoricalPerformanceBlock() {
  try {
    const raw = await fs.readFile(config.performanceSummaryFile, 'utf8');
    const summary = JSON.parse(raw);
    if (!summary || !summary.analyzedPosts) return '';

    const lines = [
      'HISTORICAL ACCOUNT PERFORMANCE (REAL META GRAPH API INSIGHTS FOR @theadhikarindia):',
      `Use this real data from ${summary.analyzedPosts} analyzed post(s) to boost genres and trigger types driving the highest real Shares and Saves:`,
    ];

    if (Array.isArray(summary.topGenres) && summary.topGenres.length > 0) {
      lines.push(
        '- Top Genres by Performance Score: ' +
          summary.topGenres
            .slice(0, 5)
            .map(
              (g) =>
                `${g.genre} (score=${g.avgEngagementScore}, avgReach=${g.avgReach}, avgShares=${g.avgShares}, avgSaved=${g.avgSaved}, n=${g.posts})`
            )
            .join('; ')
      );
    }

    if (Array.isArray(summary.topTriggerTypes) && summary.topTriggerTypes.length > 0) {
      lines.push(
        '- Top Trigger Types: ' +
          summary.topTriggerTypes
            .map(
              (t) =>
                `${t.trigger_type} (score=${t.avgEngagementScore}, avgReach=${t.avgReach}, avgShares=${t.avgShares}, avgSaved=${t.avgSaved}, n=${t.posts})`
            )
            .join('; ')
      );
    }

    const fmt = summary.formatComparison || {};
    const fmtParts = [];
    if (fmt.reel?.posts > 0) {
      const watchSec = fmt.reel.avgWatchTimeMs ? `, avgWatch=${(fmt.reel.avgWatchTimeMs / 1000).toFixed(1)}s` : '';
      fmtParts.push(
        `reel (n=${fmt.reel.posts}, avgReach=${fmt.reel.avgReach}${watchSec}, avgShares=${fmt.reel.avgShares}, avgSaved=${fmt.reel.avgSaved}, score=${fmt.reel.avgEngagementScore})`
      );
    }
    if (fmt.carousel?.posts > 0) {
      fmtParts.push(
        `carousel (n=${fmt.carousel.posts}, avgReach=${fmt.carousel.avgReach}, avgShares=${fmt.carousel.avgShares}, avgSaved=${fmt.carousel.avgSaved}, score=${fmt.carousel.avgEngagementScore})`
      );
    }
    if (fmtParts.length > 0) {
      lines.push(`- Format Performance: ${fmtParts.join(' vs ')}`);
    }

    if (summary.formatInsight) {
      lines.push(`- Format Guidance: ${summary.formatInsight}`);
    }

    if (summary.viralScoreCalibration?.insight) {
      lines.push(`- Calibration Note: ${summary.viralScoreCalibration.insight}`);
    }

    if (Array.isArray(summary.topPosts) && summary.topPosts.length > 0) {
      lines.push(
        '- Recent Top Winners: ' +
          summary.topPosts
            .slice(0, 3)
            .map((p) => `"${p.headline}" [${p.format}, reach=${p.reach}, shares=${p.shares}, saved=${p.saved}]`)
            .join(' | ')
      );
    }

    return lines.join('\n');
  } catch {
    return '';
  }
}

/**
 * Selects a genre-balanced round-robin candidate pool across all available RSS genre hints
 * so high-volume feeds never crowd out niche curated genres (Chess, F1, Courts, Comedians).
 */
function buildBalancedCandidatePool(articles, maxInspect) {
  if (articles.length <= maxInspect) return articles.slice();

  const buckets = new Map();
  for (const article of articles) {
    const key = article.genreHint || article.categoryHint || 'general';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(article);
  }

  const keys = [...buckets.keys()];
  const cursors = new Map(keys.map((k) => [k, 0]));
  const pool = [];

  while (pool.length < maxInspect) {
    let addedInPass = false;
    for (const k of keys) {
      if (pool.length >= maxInspect) break;
      const list = buckets.get(k);
      const pos = cursors.get(k);
      if (pos < list.length) {
        pool.push(list[pos]);
        cursors.set(k, pos + 1);
        addedInPass = true;
      }
    }
    if (!addedInPass) break;
  }

  return pool;
}

/**
 * Ranks fresh, unposted RSS articles strictly within our 8 curated genres and
 * returns ONLY those passing the Achievement/Controversy & Impact quality gates
 * (viral_score >= minScore), calibrated by real historical Instagram insights.
 */
export async function selectMostViralCandidates(
  articles,
  { minScore = config.minViralScore, maxInspect = 48, recentTopics = [] } = {}
) {
  requireEnv(['GEMINI_API_KEY']);

  const pool = buildBalancedCandidatePool(articles, maxInspect);
  if (pool.length === 0) return [];

  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  const historicalBlock = await loadHistoricalPerformanceBlock();
  if (historicalBlock) {
    console.log('[aiFormatter] Loaded historical performance_summary.json into Viral Selector prompt.');
  }

  const systemInstruction = historicalBlock
    ? `${VIRAL_SELECTOR_INSTRUCTION}\n\n${historicalBlock}`
    : VIRAL_SELECTOR_INSTRUCTION;

  const listText = pool
    .map(
      (a, idx) =>
        `[${idx}] (${a.source}${a.genreHint ? ` | hint:${a.genreHint}` : ''}) ${a.title}${a.summary ? ` — ${a.summary.slice(0, 140)}` : ''}`
    )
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
    `Evaluate these ${pool.length} fresh news candidates strictly against the 8 curated genres and Achievement/Controversy gates. Return ONLY top viral-worthy stories (viral_score >= ${minScore}/10) for @theadhikarindia:`,
    '',
    listText,
  ]
    .filter(Boolean)
    .join('\n');

  const response = await generateWithFallback(ai, prompt, {
    systemInstruction,
    responseSchema: VIRAL_SELECTOR_SCHEMA,
    temperature: 0.25,
  });

  const parsed = parseJsonLenient(response.text);
  const ranked = Array.isArray(parsed.selected) ? parsed.selected : [];

  const allowedSet = new Set(ALLOWED_GENRES);
  const seenIdx = new Set();
  const seenTopic = new Set();
  const viralArticles = [];

  for (const item of ranked.sort((a, b) => (b.viral_score || 0) - (a.viral_score || 0))) {
    const idx = Number(item.index);
    const score = Number(item.viral_score || 0);
    const genre = String(item.genre || '').trim().toLowerCase();
    const triggerType = String(item.trigger_type || '').trim().toLowerCase();
    const topicKey = String(item.topic_key || '').trim().toLowerCase();

    if (!Number.isInteger(idx) || idx < 0 || idx >= pool.length || seenIdx.has(idx)) continue;
    if (score < minScore) continue;
    if (!allowedSet.has(genre)) continue;
    if (triggerType === 'routine_noise') continue;

    // Hard-enforce Achievement or Controversy gate on sports, cinema, pop culture, motorsport, and comedians
    if (
      ACHIEVEMENT_OR_CONTROVERSY_GENRES.has(genre) &&
      triggerType !== 'achievement' &&
      triggerType !== 'controversy'
    ) {
      continue;
    }

    if (topicKey && seenTopic.has(topicKey)) continue;

    seenIdx.add(idx);
    if (topicKey) seenTopic.add(topicKey);

    const recFmt = String(item.recommended_format || '').toLowerCase();
    viralArticles.push({
      ...pool[idx],
      viralScore: score,
      genre,
      triggerType: TRIGGER_TYPES.includes(triggerType) ? triggerType : 'policy_impact',
      viralReason: item.reason || '',
      formatReason: item.format_reason || '',
      topicKey,
      recommendedFormat: recFmt === 'reel' || recFmt === 'carousel' ? recFmt : 'reel',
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
