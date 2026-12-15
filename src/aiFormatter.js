import fs from 'node:fs/promises';
import { GoogleGenAI, Type } from '@google/genai';
import sharp from 'sharp';
import { config, requireEnv } from './config.js';

export const ALLOWED_GENRES = [
  'india_geopolitics',
  'wallet_policy',
  'law_civic_outrage',
  'tech_isro_future',
  'india_sports_pride',
  'culture_cinema_creators',
];

// Sports & entertainment require extraordinary Indian pride or major viral debate — zero routine filler
export const HIGH_BAR_GENRES = new Set([
  'india_sports_pride',
  'culture_cinema_creators',
]);

// Backwards-compatible alias for any external scripts
export const ACHIEVEMENT_OR_CONTROVERSY_GENRES = HIGH_BAR_GENRES;

export const TRIGGER_TYPES = [
  'national_pride',
  'wallet_shock',
  'outrage_debate',
  'power_shift',
  'routine_noise',
];

// Weighted pillar quotas (sum = 50) prioritizing high-share India-first Tatva-beating pillars
const PILLAR_WEIGHTED_QUOTAS = [
  ['wallet_policy', 12],
  ['india_geopolitics', 11],
  ['law_civic_outrage', 9],
  ['tech_isro_future', 7],
  ['india_sports_pride', 6],
  ['culture_cinema_creators', 5],
];

const VIRAL_SELECTOR_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    selected: {
      type: Type.ARRAY,
      description: 'Top viral-worthy India-first stories sorted from highest viral_score to lowest.',
      items: {
        type: Type.OBJECT,
        properties: {
          index: {
            type: Type.INTEGER,
            description: 'The 0-based index of the article from the provided list.',
          },
          viral_score: {
            type: Type.INTEGER,
            description: 'Story-share & DM-forward virality score from 1 to 10 for young Indian Instagram audiences (18-35).',
          },
          genre: {
            type: Type.STRING,
            enum: [...ALLOWED_GENRES, 'irrelevant'],
            description: 'Exact India-first editorial pillar this story belongs to, or "irrelevant" if low-relevance/foreign filler.',
          },
          trigger_type: {
            type: Type.STRING,
            enum: TRIGGER_TYPES,
            description: 'Primary India-first emotional trigger: "national_pride", "wallet_shock", "outrage_debate", "power_shift", or "routine_noise".',
          },
          topic_key: {
            type: Type.STRING,
            description: 'Short 2-3 word lowercase slug identifying the core topic, e.g. "india-eu-fta", "gig-workers-report", "olympics-hockey-row".',
          },
          recommended_format: {
            type: Type.STRING,
            enum: ['carousel', 'reel'],
            description:
              'Best Instagram format: "reel" (~70%) for fast high-emotion shocks, geopolitics, scams, national pride, and breaking debates; "carousel" (~30%) for save-worthy multi-point breakdowns, wallet/tax/RBI rule changes, Supreme Court verdicts, or checklists.',
          },
          format_reason: {
            type: Type.STRING,
            description: 'Short 1-line explanation of why reel (non-follower discovery & shares) or carousel (saves & Story reposts) fits best.',
          },
          reason: {
            type: Type.STRING,
            description: 'Short 1-line explanation of the exact emotional hook that makes young Indians share this to their Story or DM a friend.',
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

const VIRAL_SELECTOR_INSTRUCTION = `You are the Chief Viral Growth Editor for "The Adhikar India" (@theadhikarindia), building India's sharpest, fastest, most shareable independent digital news brand on Instagram (outperforming The Tatva India, Brut India, and Finshots in both emotional punch and factual credibility).

THE STORY-SHARE TEST (YOUR NORTH STAR):
Before scoring any story >= 7, ask: "Would a 22-to-32-year-old Indian immediately tap 'Add to Story', DM this to a WhatsApp/Instagram group, or jump into the comments to argue?"
If the answer is NO — even if it is an important dry press release — score it <= 5 and mark trigger_type: "routine_noise".

THE 6 INDIA-FIRST EDITORIAL PILLARS:
1. india_geopolitics: India on the global stage — diplomacy, trade deals (EU/US/China/Canada), defence, foreign media/Western double standards, global conflicts impacting India, Indian-origin global breakthroughs.
2. wallet_policy: Anything directly hitting the Indian middle-class wallet or daily life — taxes, UPI, RBI, salaries/gig economy, railways/airlines, telecom/SIM rules, consumer scams, landmark Cabinet bills.
3. law_civic_outrage: Supreme Court / High Court verdicts affecting citizens, major scams/arrests, civic infrastructure failures, corporate/celebrity accountability, free speech & digital rights.
4. tech_isro_future: ISRO & Indian space milestones, AI breakthroughs/regulations affecting Indian jobs, major Indian startup shakeups (Flipkart, Zomato, Zepto, Paytm, etc.), cybersecurity & WhatsApp/Big Tech clashes.
5. india_sports_pride: ONLY huge Indian sporting pride or outrage — Cricket, Chess (Gukesh/Pragg/FIDE), Hockey, Olympics, Neeraj Chopra, major Indian athletics. REJECT non-Indian foreign sports filler (WWE, foreign club transfers, routine match previews, niche Western motorsports).
6. culture_cinema_creators: ONLY huge Indian cultural debates, major Bollywood/South cinema controversies or milestones, OTT/creator legal or censorship rows. REJECT celebrity fashion, airport looks, gossip, or minor promo trailers.

THE 4 INDIA-FIRST EMOTIONAL TRIGGERS:
- national_pride: India winning globally, ISRO/defence milestones, Indian talent beating the world, strong diplomatic stands.
- wallet_shock: Direct impact on money, jobs, prices, taxes, flights, banking, UPI, or consumer safety.
- outrage_debate: Shocking injustice, scams, bold court rulings, civic/corporate failures, or polarizing cultural/free-speech clashes.
- power_shift: Geopolitical realignments, trade pacts, Big Tech/AI disruption, or decisive policy turns that reshape India's future.
- routine_noise: Boring speeches, political mudslinging with no outcome, routine previews, foreign stories with zero Indian angle. ALWAYS score <= 4.

BREAKING WAVE & TREND SIGNALS:
- Candidates tagged [WAVE: Nx outlets] are breaking across multiple independent Indian publications right now — strongly prioritize these real national waves!
- Candidates tagged [TRENDING IN INDIA: ...] match live Google Trends India spikes — prioritize them when they pass the India-first relevance bar.

MANDATORY GATES:
- HARD REJECT (genre: "irrelevant", trigger_type: "routine_noise", score <= 4) any story with NO clear Indian angle or stakes (e.g., US-only local crime, WWE, random foreign sports, stock brokerage buy/sell tips).
- STRICT GATE for [india_sports_pride, culture_cinema_creators]: ONLY score >= 7 if trigger_type is "national_pride" or "outrage_debate" AND the story clearly affects India or Indian audiences.
- SMART FORMAT MIX:
  • Choose "reel" (~70%) for high-emotion hooks, geopolitics clashes, scams, national pride, viral controversies, and urgent breaking updates.
  • Choose "carousel" (~30%) for dense multi-point wallet/policy explainers, court verdicts, data reports (e.g. NITI Aayog / RBI / SC guidelines), or checklist stories that reward Saves and Story shares.

CRITICAL DIVERSITY RULES:
- NEVER pick a follow-up or repeat angle of any story in the RECENTLY POSTED TOPICS list.
- Avoid picking the EXACT same genre as the MOST RECENT PUBLISHED GENRE whenever another strong pillar story (>= 7) is available.
- Never pick two candidates about the same underlying event — pick only the single strongest, cleanest source.

Return up to 8 top qualifying stories (score >= 7, valid pillar, not routine_noise) sorted by viral_score descending. Be ruthless about quality.`;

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
      description: '1 to 2 uppercase punchy words categorizing the news, e.g. INDIA, GEOPOLITICS, MONEY, ALERT, VERDICT, TECH, BREAKING, SPORTS.',
    },
    headline: {
      type: Type.STRING,
      description:
        'Explosive, Story-shareable Instagram cover headline in ALL CAPS, strictly under 48 characters, no emojis, no trailing period. Conversational Indian digital-news punch with contrast, shock numbers, or direct YOU/INDIA stakes — NEVER dry wire-service copy.',
    },
    highlight_words: {
      type: Type.ARRAY,
      description:
        '1 to 2 exact uppercase words or short phrases verbatim inside `headline` to highlight in electric editorial gold (#FFD400) for 0.5-second visual punch.',
      items: { type: Type.STRING },
    },
    subheadline: {
      type: Type.STRING,
      description:
        'Razor-sharp 1-sentence human-stakes kicker strictly under 76 characters, sentence case, no emojis. Immediately tells the viewer why India or their life is affected.',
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
            description: 'Short 1-3 word uppercase label, e.g. "THE SHOCK", "BY THE NUMBERS", "WHAT CHANGED", "THE INDIA ANGLE".',
          },
          stat: {
            type: Type.STRING,
            description: 'Optional short punchy verified hero figure/phrase (max 16 chars, e.g. "84% UNDER 35", "₹108 CRORE", "JAN 1 RULE"), or empty string if none.',
          },
          title: {
            type: Type.STRING,
            description: 'Bold uppercase slide headline (max 46 chars, no emojis).',
          },
          body: {
            type: Type.STRING,
            description: '1 to 2 ultra-clear, completely rephrased sentences (max 140 chars total, grounded strictly in source).',
          },
        },
        required: ['eyebrow', 'stat', 'title', 'body'],
      },
    },
    cta_question: {
      type: Type.STRING,
      description:
        'A sharp, high-debate 2-sided A vs B question (max 86 chars, no emojis) that sparks instant Indian comment threads, e.g. "Should gig platforms guarantee minimum pay — YES or NO?".',
    },
    reel_beats: {
      type: Type.ARRAY,
      description:
        'Exactly 2 razor-sharp visual explainer cards for a high-retention 14-17 second Instagram Reel (displayed between the Hook and the Verdict CTA): Beat 1 = THE SHOCK / WHAT HAPPENED (core verified fact + number), Beat 2 = WHY IT HITS INDIA / THE TWIST (real-world stakes, backstory, or what changes next).',
      items: {
        type: Type.OBJECT,
        properties: {
          tag: {
            type: Type.STRING,
            description: '1-3 uppercase words labeling the punchy narrative step, e.g. "WHAT HAPPENED", "THE SHOCK", "THE TWIST", "WHY IT MATTERS".',
          },
          stat: {
            type: Type.STRING,
            description: 'Optional short verified number/callout (max 16 chars, e.g. "84% DRIVERS", "₹80 CRORE", "2032 OLYMPICS") or empty string.',
          },
          text: {
            type: Type.STRING,
            description: 'Punchy 1-line serif takeaway headline for this beat (max 62 chars, grounded strictly in source).',
          },
          detail: {
            type: Type.STRING,
            description: 'Crisp 1-sentence explanatory proof adding context or real consequence (max 118 chars, grounded strictly in source).',
          },
        },
        required: ['tag', 'stat', 'text', 'detail'],
      },
    },
    reel_voiceover: {
      type: Type.OBJECT,
      description:
        '4 high-retention spoken English voiceover segments synced 1-to-1 with the 4 fast-cut Reel phases (Hook -> Core Fact -> Real Impact -> Verdict CTA). Pure natural conversational English (no Hindi/Hinglish), written for effortless speech pronunciation ("80 crore rupees" not "₹80 CR"). Target 42 to 56 words TOTAL across all 4 segments (~14-17 seconds) so completion rate stays ultra-high.',
      properties: {
        hook: {
          type: Type.STRING,
          description:
            'Phase 1 spoken hook (7 to 11 words, max 80 chars). Stop the scroll in 2 seconds with immediate India/YOU stakes or shock contrast.',
        },
        what_happened: {
          type: Type.STRING,
          description:
            'Phase 2 spoken core fact (13 to 18 words, max 130 chars). Deliver the exact verified development, actor, and standout number fast.',
        },
        impact: {
          type: Type.STRING,
          description:
            'Phase 3 spoken twist & real-world impact (13 to 18 words, max 130 chars). Explain why this hits everyday Indians, India globally, or what happens next.',
        },
        cta: {
          type: Type.STRING,
          description:
            'Phase 4 spoken verdict CTA (7 to 11 words, max 85 chars). Ask the crisp 2-sided debate question and prompt comments.',
        },
      },
      required: ['hook', 'what_happened', 'impact', 'cta'],
    },
    instagram_caption: {
      type: Type.STRING,
      description:
        'Viral-structured Instagram caption (700-1400 chars, strictly under 2000 chars). Line 1 is a scroll-stopping Indian-stakes hook with natural IG search keywords. EVERY new sentence starts on a new line. Max 1-2 subtle emojis total, plain • bullets, ends with binary debate CTA + Source + 4-6 hyper-specific hashtags.',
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

const SYSTEM_INSTRUCTION = `You are the Lead Editorial & Growth Director for "The Adhikar India" (@theadhikarindia) — an India-first digital news powerhouse built to beat The Tatva India on both emotional resonance and journalistic accuracy.

STRICT FACTUAL GROUNDING RULES (NON-NEGOTIABLE):
1. Use ONLY facts, names, figures, places, quotes, and developments explicitly present in the provided source article.
2. NEVER invent statistics, fake quotes, unverified claims, dates, or outside context.
3. Keep the journalism sharp, fearless, balanced, and 100% credible — create viral pull through human stakes, contrast, and clarity, NEVER clickbait lies.
4. COMPLETELY REPHRASE everything in a crisp, modern Indian digital-news voice. Never copy-paste dry newspaper phrasing verbatim.

TATVA-BEATING EDITORIAL CRAFT:
- headline (STRICTLY <= 48 CHARS, ALL CAPS, NO EMOJIS, NO TRAILING PERIOD):
  • NEVER write stiff wire-service headlines like "INDIA AND CANADA ANNOUNCE BILATERAL TRADE PACT" or "NITI AAYOG RELEASES GIG WORKER REPORT".
  • Write Story-shareable headlines that trigger instant pride, shock, or "Wait, what?!" in 0.5 seconds:
    - e.g. "84% OF INDIA'S GIG DRIVERS ARE UNDER 35"
    - e.g. "HOCKEY & CRICKET OUT OF 2032 OLYMPICS?"
    - e.g. "INDIA & EU SEAL HISTORIC TRADE DEAL"
    - e.g. "WHATSAPP WITHOUT SIM? NEW JAN 1 RULE"
  • Use ₹ for Indian rupees when stated in the source.
- highlight_words:
  • Pick 1 to 2 exact uppercase words/phrases verbatim inside headline that carry the emotional punch (e.g., ["84%", "UNDER 35"] or ["OUT OF 2032", "OLYMPICS?"]) for high-contrast gold highlighting.
- subheadline (STRICTLY <= 76 CHARS, sentence case, NO EMOJIS):
  • Punchy 1-line human-stakes payoff explaining what this means for India or everyday people.
- carousel_slides (3 to 4 crisp slides):
  • Built for rapid mobile swiping and Saves — each slide delivers ONE memorable verified fact, stat, or consequence.
  • Keep title <= 46 chars and body <= 138 chars. Zero walls of text.
- cta_question (STRICTLY <= 86 CHARS):
  • Sharp, polarizing 2-sided A vs B question people can answer in 1 word or debate fiercely in comments.
- reel_beats (EXACTLY 2 punchy visual beats for a 14–17s fast-cut Reel):
  • Beat 1 (WHAT HAPPENED / THE SHOCK): Core verified action, ruling, or jaw-dropping figure (text <= 62 chars + detail <= 116 chars).
  • Beat 2 (WHY IT MATTERS / THE TWIST): The real consequence for everyday Indians, India globally, or the surprising backstory (text <= 62 chars + detail <= 116 chars).
  • Never repeat the headline verbatim in detail — every card must add fresh value so even muted viewers watch to the end.
- reel_voiceover (4 ultra-tight spoken English segments, PURE ENGLISH ONLY — no Hindi/Hinglish):
  • Written like a charismatic, crisp modern Indian digital news anchor (high energy, zero robotic filler) delivering the ENTIRE story in **14 to 17 seconds (42 to 56 words TOTAL)**.
  • Tight, natural contractions and punchy transitions ("Here is the catch:", "What changes for you?", "And here is why India cares:").
  • Spell out numbers/symbols naturally for speech ("80 crore rupees" not "₹80 CR", "84 percent" not "84%", "R B I" or "Reserve Bank of India"). Zero hashtags, emojis, or bullets.
  • hook (7–11 words): Stop the scroll in the first 2 seconds with immediate India/YOU stakes.
  • what_happened (13–18 words): Deliver the core verified fact and key number cleanly (syncs with Beat 1).
  • impact (13–18 words): Deliver the twist, stakes, or real-world consequence for India (syncs with Beat 2).
  • cta (7–11 words): Close fast with the 2-sided verdict question (syncs with Debate CTA).
- instagram_caption (TARGET 750 to 1,350 CHARACTERS; STRICTLY UNDER 2,000 CHARACTERS):
  • MINIMAL EMOJIS: At most 1-2 subtle emojis total. ZERO emojis on bullets or headings.
  • ONE SENTENCE PER LINE: Every new sentence MUST start on a brand-new line.
  • Structure:
    1) EXPLOSIVE LINE 1 HOOK (above the "...more" fold): 1 conversational, high-stakes sentence with natural Instagram search keywords.
    2) CONTEXT (blank line + 2 short sentences, each on its own line).
    3) KEY FACTS (blank line + 3 to 4 crisp plain "• " bullets, 1 sentence per bullet).
    4) WHY IT MATTERS (blank line + "Why it matters:" + next line 1-2 sharp sentences, each on its own line).
    5) DEBATE CTA (blank line + exact 2-sided A/B question + next line: "Drop your verdict below and share this to your Story.").
    6) ATTRIBUTION & IG SEO HASHTAGS:
       • Blank line + "Source: <Publication Name>"
       • "Follow @theadhikarindia for fearless, verified Indian news."
       • Blank line + 4 to 6 hyper-specific hashtags ONLY (always include #TheAdhikarIndia #IndiaNews + 2-4 exact topic tags; NO spam filler tags).

Return ONLY valid JSON matching the requested schema.`;

function smartTruncate(text, maxLen) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  const sliced = cleaned.slice(0, maxLen).trim();
  const lastSpace = sliced.lastIndexOf(' ');
  return lastSpace > Math.floor(maxLen * 0.6) ? sliced.slice(0, lastSpace).trim() : sliced;
}

function sanitizeCategoryTag(raw, fallback = 'INDIA') {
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
  const category_tag = sanitizeCategoryTag(parsed.category_tag, article.categoryHint || 'INDIA');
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
  const candidateHighlights = rawHighlights
    .map((w) => String(w || '').trim().toUpperCase())
    .filter((w) => w.length >= 2 && headline.includes(w))
    .slice(0, 2);

  // Preserve crisp white-vs-gold visual contrast (never highlight >55% of the headline)
  const highlight_words = [];
  let highlightedChars = 0;
  for (const phrase of candidateHighlights) {
    if (highlight_words.length === 0 || (highlightedChars + phrase.length) / Math.max(1, headline.length) <= 0.55) {
      if (phrase.length / Math.max(1, headline.length) <= 0.55) {
        highlight_words.push(phrase);
        highlightedChars += phrase.length;
      }
    }
  }

  const rawSlides = Array.isArray(parsed.carousel_slides) ? parsed.carousel_slides : [];
  const carousel_slides = rawSlides
    .map((s) => ({
      eyebrow: smartTruncate(String(s?.eyebrow || 'KEY FACT').toUpperCase(), 22),
      stat: smartTruncate(String(s?.stat || '').toUpperCase(), 18),
      title: smartTruncate(String(s?.title || '').toUpperCase(), 50),
      body: smartTruncate(String(s?.body || ''), 150),
    }))
    .filter((s) => s.title && s.body)
    .slice(0, 4);

  const rawBeats = Array.isArray(parsed.reel_beats) ? parsed.reel_beats : [];
  const defaultBeatTags = ['WHAT HAPPENED', 'WHY IT MATTERS'];
  const reel_beats = rawBeats
    .map((b, i) => ({
      tag: smartTruncate(String(b?.tag || defaultBeatTags[i] || 'KEY FACT').toUpperCase(), 20),
      stat: smartTruncate(String(b?.stat || '').toUpperCase(), 18),
      text: smartTruncate(String(b?.text || ''), 68),
      detail: smartTruncate(String(b?.detail || carousel_slides[i]?.body || ''), 126),
    }))
    .filter((b) => b.text)
    .slice(0, 2);

  while (reel_beats.length < 2 && carousel_slides[reel_beats.length]) {
    const slide = carousel_slides[reel_beats.length];
    reel_beats.push({
      tag: smartTruncate(slide.eyebrow || defaultBeatTags[reel_beats.length] || 'KEY FACT', 20),
      stat: smartTruncate(slide.stat || '', 18),
      text: smartTruncate(slide.title, 68),
      detail: smartTruncate(slide.body, 126),
    });
  }

  const cta_question = smartTruncate(
    String(parsed.cta_question || 'Where do you stand on this — YES or NO?'),
    90
  );

  const rawVo = parsed.reel_voiceover && typeof parsed.reel_voiceover === 'object' ? parsed.reel_voiceover : {};
  const cleanSpeech = (txt, maxLen) =>
    smartTruncate(
      String(txt || '')
        .replace(/₹\s*([\d,.]+)\s*(cr|crore|crores)\b/gi, '$1 crore rupees')
        .replace(/₹\s*([\d,.]+)\s*(lakh|lakhs)\b/gi, '$1 lakh rupees')
        .replace(/₹\s*([\d,.]+)/g, '$1 rupees')
        .replace(/\bRs\.?\s*([\d,.]+)\s*(cr|crore|crores)\b/gi, '$1 crore rupees')
        .replace(/\bRs\.?\s*([\d,.]+)/g, '$1 rupees')
        .replace(/[•|*_~`#]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
      maxLen
    );

  const beatFallbackSpeech = (beat, fallback = '') =>
    [beat?.stat, beat?.text, beat?.detail].filter(Boolean).join('. ') || fallback;

  const reel_voiceover = {
    hook: cleanSpeech(rawVo.hook || `${headline}. ${subheadline}`, 105),
    what_happened: cleanSpeech(
      rawVo.what_happened || rawVo.beat1 || beatFallbackSpeech(reel_beats[0], subheadline),
      155
    ),
    impact: cleanSpeech(
      rawVo.impact ||
        rawVo.context ||
        beatFallbackSpeech(reel_beats[1], carousel_slides[1]?.body || subheadline),
      155
    ),
    cta: cleanSpeech(rawVo.cta || rawVo.beat2_cta || `${cta_question} Comment your verdict below.`, 110),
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

/**
 * Generates structured JSON with automatic model fallback AND multi-round exponential backoff
 * so temporary Gemini 503/504/429 demand spikes never crash a scheduled workflow run.
 */
async function generateWithFallback(
  ai,
  contents,
  {
    systemInstruction = SYSTEM_INSTRUCTION,
    responseSchema = EDITORIAL_SCHEMA,
    temperature = 0.55,
    timeoutMs = 25000,
    maxRounds = 3,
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

  const roundDelaysMs = [0, 12_000, 25_000];
  let lastErr = null;
  const deadModels = new Set();

  for (let round = 1; round <= maxRounds; round++) {
    if (round > 1) {
      const waitMs = roundDelaysMs[round - 1] || 20_000;
      console.warn(
        `[aiFormatter] All Gemini models hit transient errors on round ${round - 1}/${maxRounds}; backing off ${Math.round(waitMs / 1000)}s before round ${round}...`
      );
      await new Promise((r) => setTimeout(r, waitMs));
    }

    let sawTransient = false;

    for (const model of fallbackModels) {
      if (deadModels.has(model)) continue;
      const retriesThisModel = round === 1 ? 2 : 1;

      for (let retry = 1; retry <= retriesThisModel; retry++) {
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
          if (model !== config.geminiModel || round > 1) {
            console.log(`[aiFormatter] Succeeded using model ${model} (round ${round}).`);
          }
          return response;
        } catch (err) {
          lastErr = err;
          const status = err?.status || err?.code;
          const msg = String(err?.message || '');
          const isTimeout = err?.name === 'AbortError' || /timeout|deadline/i.test(msg);
          const isEmpty = /empty text/i.test(msg);
          const isTransient =
            status === 503 || status === 504 || status === 429 || status === 500 || isTimeout || isEmpty;
          const isUnavailableModel = status === 404;

          if (isUnavailableModel) {
            deadModels.add(model);
            console.warn(`[aiFormatter] Model ${model} returned 404; removing from fallback list.`);
            break;
          }
          if (isTimeout || status === 504 || isEmpty) {
            sawTransient = true;
            console.warn(
              `[aiFormatter] Model ${model} failed (${status || msg.slice(0, 60)}); switching to next fallback model...`
            );
            break;
          }
          if (isTransient && retry < retriesThisModel) {
            sawTransient = true;
            console.warn(
              `[aiFormatter] Model ${model} transient failure (${status || err.name}); retrying in 3s...`
            );
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }
          if (isTransient) {
            sawTransient = true;
            console.warn(
              `[aiFormatter] Model ${model} still unavailable (${status || err.name}); trying next fallback model...`
            );
            break;
          }
          throw err;
        }
      }
    }

    if (!sawTransient) break;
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
    const thumb = await sharp(imageBuffer)
      .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toBuffer();

    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const response = await generateWithFallback(
      ai,
      [
        {
          text: 'Inspect this news article image. Is it a clean editorial photograph (or clean chart/portrait) suitable as a full-bleed Instagram news background? Return clean=false ONLY if it has large baked-in graphic headline text, breaking-news lower-third tickers, promotional social-card banners, heavy diagonal stock watermarks, or garbled AI-generated text. Small natural photo elements (street signs, jerseys, podium mics, tiny corner publication bug) are completely fine (clean=true).',
        },
        {
          inlineData: {
            mimeType: mimeType || 'image/jpeg',
            data: thumb.toString('base64'),
          },
        },
      ],
      {
        systemInstruction:
          'You are a strict visual photo editor checking news images for baked-in graphic text overlays or broken AI text. Return strict JSON.',
        responseSchema: VISION_QA_SCHEMA,
        temperature: 0.1,
        timeoutMs: 14000,
        maxRounds: 1,
      }
    );

    const parsed = parseJsonLenient(response.text);
    return {
      clean: Boolean(parsed.clean) && !Boolean(parsed.has_baked_text),
      has_baked_text: Boolean(parsed.has_baked_text),
      reason: String(parsed.reason || '').trim(),
    };
  } catch (err) {
    console.warn(`[aiFormatter] Vision QA skipped (${err.message}); accepting verified image.`);
    return { clean: true, has_baked_text: false, reason: 'vision QA unavailable' };
  }
}

/**
 * Loads historical Instagram performance summary (generated by analytics.js)
 * so the Viral Selector learns from actual audience reach, saves, shares & format wins.
 */
async function loadHistoricalPerformanceBlock() {
  try {
    const raw = await fs.readFile(config.performanceSummaryFile, 'utf8');
    const summary = JSON.parse(raw);
    if (!summary || !summary.analyzedPosts) return '';

    const lines = [
      `HISTORICAL INSTAGRAM PERFORMANCE DATA (from ${summary.analyzedPosts} real @theadhikarindia posts — use this to bias toward what actually gets Reach, Shares & Saves):`,
    ];

    if (Array.isArray(summary.topGenres) && summary.topGenres.length > 0) {
      const topG = summary.topGenres
        .filter((g) => ALLOWED_GENRES.includes(g.genre))
        .slice(0, 5)
        .map(
          (g) =>
            `${g.genre} (score=${g.avgEngagementScore}, avgReach=${g.avgReach}, avgShares=${g.avgShares}, avgSaved=${g.avgSaved}, n=${g.posts})`
        )
        .join('; ');
      if (topG) lines.push(`- Pillar Performance: ${topG}`);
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
 * Selects a weighted India-first candidate pool prioritized by breaking-wave heatScore
 * (multi-source consensus + Google Trends India + freshness) across our 6 core pillars,
 * replacing flat round-robin so niche categories can NEVER crowd out high-share Indian news.
 */
function buildWeightedIndiaCandidatePool(articles, maxInspect = 50) {
  if (articles.length <= maxInspect) return articles.slice();

  const buckets = new Map();
  for (const article of articles) {
    const key = article.genreHint || 'wallet_policy';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(article);
  }

  // Sort each pillar bucket by breaking-wave heatScore descending
  for (const list of buckets.values()) {
    list.sort((a, b) => (b.heatScore || 0) - (a.heatScore || 0) || b.pubTimestamp - a.pubTimestamp);
  }

  const picked = [];
  const pickedSet = new Set();

  // Pass 1: fill each pillar up to its weighted India-first quota
  for (const [pillar, quota] of PILLAR_WEIGHTED_QUOTAS) {
    const list = buckets.get(pillar) || [];
    const scaledQuota = Math.max(1, Math.round((quota / 50) * maxInspect));
    for (const item of list.slice(0, scaledQuota)) {
      if (picked.length >= maxInspect) break;
      picked.push(item);
      pickedSet.add(item);
    }
  }

  // Pass 2: backfill any remaining slots with the hottest breaking stories across priority pillars
  if (picked.length < maxInspect) {
    const leftovers = articles
      .filter((a) => !pickedSet.has(a))
      .sort((a, b) => (b.heatScore || 0) - (a.heatScore || 0) || b.pubTimestamp - a.pubTimestamp);
    for (const item of leftovers) {
      if (picked.length >= maxInspect) break;
      picked.push(item);
    }
  }

  return picked;
}

/**
 * Ranks fresh, unposted RSS articles across our 6 India-first editorial pillars,
 * weighting multi-source breaking waves, live Google Trends India matches,
 * emotional Story-shareability, and hard consecutive-genre diversity guardrails.
 */
export async function selectMostViralCandidates(
  articles,
  { minScore = config.minViralScore, maxInspect = 50, recentTopics = [], recentGenres = [] } = {}
) {
  requireEnv(['GEMINI_API_KEY']);

  const pool = buildWeightedIndiaCandidatePool(articles, maxInspect);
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
    .map((a, idx) => {
      const badges = [];
      if (a.sourceClusterCount >= 2) badges.push(`WAVE:${a.sourceClusterCount}x`);
      if (a.trendingTopic) badges.push(`TRENDING:"${a.trendingTopic}"`);
      const badgeStr = badges.length > 0 ? ` [${badges.join(' | ')}]` : '';
      return `[${idx}] (${a.source}${a.genreHint ? ` | pillar:${a.genreHint}` : ''})${badgeStr} ${a.title}${a.summary ? ` — ${a.summary.slice(0, 140)}` : ''}`;
    })
    .join('\n');

  const recentBlock =
    recentTopics.length > 0
      ? [
          'RECENTLY POSTED TOPICS IN THE LAST 24 HOURS (DO NOT PICK REPEAT ANGLES OF THESE):',
          ...recentTopics.map((t) => `- ${t.headline || t.title}${t.topicKey ? ` [${t.topicKey}]` : ''}`),
          '',
        ].join('\n')
      : '';

  const lastGenre = recentGenres.length > 0 ? recentGenres[recentGenres.length - 1] : null;
  const genreHistoryBlock =
    recentGenres.length > 0
      ? `RECENT PUBLISHED GENRES (oldest -> newest): ${recentGenres.join(' -> ')}\nDIVERSITY GUIDANCE: Prefer a fresh pillar different from the most recent genre ("${lastGenre}") so the feed stays varied like The Tatva India.\n`
      : '';

  const prompt = [
    recentBlock,
    genreHistoryBlock,
    `Evaluate these ${pool.length} fresh India-first candidates using the Story-Share Test, 6 Pillars, and 4 Emotional Triggers. Return ONLY top viral-worthy stories (viral_score >= ${minScore}/10) for @theadhikarindia:`,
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

    // Hard-enforce national_pride or outrage_debate gate on sports & entertainment
    if (
      HIGH_BAR_GENRES.has(genre) &&
      triggerType !== 'national_pride' &&
      triggerType !== 'outrage_debate'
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
      triggerType: TRIGGER_TYPES.includes(triggerType) ? triggerType : 'power_shift',
      viralReason: item.reason || '',
      formatReason: item.format_reason || '',
      topicKey,
      recommendedFormat: recFmt === 'reel' || recFmt === 'carousel' ? recFmt : 'reel',
    });
  }

  // Deterministic genre-diversity guardrail: demote consecutive same-genre or over-represented genres
  // behind equally strong fresh-pillar stories (without dropping them as fallback if media fails)
  if (viralArticles.length > 1 && recentGenres.length > 0) {
    const streakLimit = config.maxConsecutiveSameGenre || 1;
    const recentTail = recentGenres.slice(-streakLimit);
    const blockedConsecutiveGenre =
      recentTail.length === streakLimit && recentTail.every((g) => g === recentTail[0])
        ? recentTail[0]
        : null;

    const recentCounts = new Map();
    for (const g of recentGenres.slice(-6)) {
      recentCounts.set(g, (recentCounts.get(g) || 0) + 1);
    }

    viralArticles.sort((a, b) => {
      const penA =
        (blockedConsecutiveGenre && a.genre === blockedConsecutiveGenre ? 2.5 : 0) +
        ((recentCounts.get(a.genre) || 0) >= 2 ? 1.5 : 0);
      const penB =
        (blockedConsecutiveGenre && b.genre === blockedConsecutiveGenre ? 2.5 : 0) +
        ((recentCounts.get(b.genre) || 0) >= 2 ? 1.5 : 0);
      const waveBonusA = (a.sourceClusterCount || 1) >= 2 ? 0.4 : 0;
      const waveBonusB = (b.sourceClusterCount || 1) >= 2 ? 0.4 : 0;
      const effA = a.viralScore + waveBonusA - penA;
      const effB = b.viralScore + waveBonusB - penB;
      return effB - effA;
    });
  }

  return viralArticles;
}

/**
 * Formats a raw news article into a grounded, Story-shareable Instagram viral editorial package
 * (Tatva-beating cover headline + gold highlights, 3-4 carousel slides, 2 punchy Reel beats,
 * tight 14-17s 4-part English voiceover, binary debate CTA, and SEO caption).
 */
export async function formatEditorialWithGemini(article) {
  requireEnv(['GEMINI_API_KEY']);

  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

  const waveNote =
    article.sourceClusterCount >= 2
      ? `Breaking Wave: Covered by ${article.sourceClusterCount} independent outlets (${(article.corroboratingSources || []).join(', ')})`
      : '';
  const trendNote = article.trendingTopic
    ? `Google Trends India Spike: "${article.trendingTopic}"${article.trendTraffic ? ` (${article.trendTraffic})` : ''}`
    : '';

  const basePrompt = [
    `Source Publication: ${article.source}`,
    `Pillar / Emotional Trigger: ${article.genre || article.genreHint || 'india'} / ${article.triggerType || 'power_shift'}`,
    `Category Hint: ${article.categoryHint || 'INDIA'}`,
    waveNote,
    trendNote,
    `Article URL: ${article.link}`,
    `Raw Title: ${article.title}`,
    `Source Summary / Excerpt: ${article.summary || '(No additional summary provided; rely strictly on the raw title.)'}`,
    '',
    'Generate the strict JSON viral editorial package (Story-shareable cover headline <= 48 chars with highlight_words, subheadline <= 76 chars, 3-4 carousel_slides, 2 punchy reel_beats, tight 4-segment 14-17s English reel_voiceover [hook, what_happened, impact, cta], binary cta_question, and viral SEO instagram_caption) following every factual grounding rule.',
  ]
    .filter(Boolean)
    .join('\n');

  let lastResult = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt =
      attempt === 1
        ? basePrompt
        : `${basePrompt}\n\nIMPORTANT CORRECTION: Previous output was outside target limits (headline=${lastResult.headline.length} chars, max 48; subheadline=${lastResult.subheadline.length} chars, max 76; slides=${lastResult.carousel_slides.length}, need 3-4). Tighten so headline <= 48 chars, subheadline <= 76 chars, and carousel_slides has 3-4 crisp slides.`;

    const response = await generateWithFallback(ai, prompt);
    const parsed = parseJsonLenient(response.text);
    const normalized = normalizeEditorial(parsed, article);
    lastResult = normalized;

    if (
      normalized.headline.length > 0 &&
      normalized.headline.length <= 50 &&
      normalized.subheadline.length > 0 &&
      normalized.subheadline.length <= 80 &&
      normalized.carousel_slides.length >= 2 &&
      normalized.instagram_caption.length >= 250 &&
      normalized.instagram_caption.length <= 2050
    ) {
      return normalized;
    }

    console.warn(
      `[aiFormatter] Attempt ${attempt} outside targets (headline=${normalized.headline.length}, sub=${normalized.subheadline.length}, slides=${normalized.carousel_slides.length}, caption=${normalized.instagram_caption.length}). Retrying...`
    );
  }

  const clampedHeadline = smartTruncate(lastResult.headline, 48);
  const clampedHighlights = lastResult.highlight_words.filter((w) => clampedHeadline.includes(w));

  return {
    category_tag: lastResult.category_tag,
    headline: clampedHeadline,
    highlight_words: clampedHighlights,
    subheadline: smartTruncate(lastResult.subheadline, 76),
    carousel_slides: lastResult.carousel_slides,
    cta_question: lastResult.cta_question,
    reel_beats: lastResult.reel_beats,
    reel_voiceover: lastResult.reel_voiceover,
    instagram_caption: lastResult.instagram_caption.slice(0, 2000).trim(),
  };
}
