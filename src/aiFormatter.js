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

// Branded recurring news desks (keeps full mass-scale news TAM while giving repeat viewers <0.3s format recognition)
export const SERIES_FRANCHISES = [
  'RULE_CHANGE_ALERT',
  'KNOW_YOUR_ADHIKAR',
  'INDIA_POWER_PLAY',
  'SPORTS_PRIDE',
  'BIG_STORY',
];

export const SERIES_LABELS = {
  RULE_CHANGE_ALERT: 'RULE CHANGE',
  KNOW_YOUR_ADHIKAR: 'YOUR ADHIKAR',
  INDIA_POWER_PLAY: 'INDIA POWER',
  SPORTS_PRIDE: 'BHARAT PRIDE',
  BIG_STORY: 'BIG STORY',
};

export const HOOK_ARCHETYPES = [
  'entity_stakes',
  'stat_shock',
  'citizen_warning',
  'verdict_turn',
  'pride_milestone',
  'power_clash',
];

// KINETIC_STAT disabled after live analytics showed 67.1% skip rate & 42 median reach
export const VISUAL_TEMPLATES = [
  'HERO_PHOTO',
  'COURT_CIRCULAR_ZOOM',
  'SPLIT_CLASH',
];

/**
 * Strips all em dashes (—) and en dashes (–) cleanly so zero editorial/video copy contains them.
 */
export function stripEmDashes(text = '') {
  return String(text || '')
    .replace(/(\d)\s*[—–]\s*(\d)/g, '$1-$2')
    .replace(/\s*[—–]\s*([^—–\n]{2,80}?)\s*[—–]\s*/g, ', $1, ')
    .replace(/\s*[—–]\s*(YES\s+or\s+NO)/gi, ', $1')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/,\s*,/g, ',')
    .replace(/:\s*,/g, ':');
}

const LEGACY_GENRE_FALLBACK_MAP = {
  government_governance: 'wallet_policy',
  business_economy: 'wallet_policy',
  national_india: 'wallet_policy',
  economy_markets: 'wallet_policy',
  law_judiciary: 'law_civic_outrage',
  civic_issues: 'law_civic_outrage',
  science_innovation: 'tech_isro_future',
  tech_ai: 'tech_isro_future',
  sports_strategy: 'india_sports_pride',
  cricket_sports: 'india_sports_pride',
  cinema_film: 'culture_cinema_creators',
  geopolitics_world: 'india_geopolitics',
};

// Weighted pillar quotas (sum = 50) calibrated to ALL 63 live IG Reels (Dec 5-30)
// Top performers: culture_cinema_creators (810 avg reach, 46% skip), wallet_policy (226), india_geopolitics (172, 53% comp)
// Weakest: tech_isro_future (56.5 avg reach, 69.6% skip)
const PILLAR_WEIGHTED_QUOTAS = [
  ['wallet_policy', 11],
  ['culture_cinema_creators', 10],
  ['india_sports_pride', 9],
  ['india_geopolitics', 9],
  ['law_civic_outrage', 8],
  ['tech_isro_future', 3],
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
          sensitivity_tier: {
            type: Type.STRING,
            enum: ['safe_auto', 'sensitive_review'],
            description:
              'Editorial safety tier for Breaking Radar: "sensitive_review" for shootings, killings, murders, riots, communal clashes, sexual assault, suicide, terror attacks, or unverified criminal allegations against named individuals; "safe_auto" for policy, RBI, economy, SC/HC rulings, ISRO/tech, trade deals, and major sports.',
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
          'sensitivity_tier',
        ],
      },
    },
  },
  required: ['selected'],
};

const VIRAL_SELECTOR_INSTRUCTION = `You are the Chief Viral Growth Editor for "The Adhikar India" (@theadhikarindia). Think like a 23-year-old Indian scrolling Instagram Reels at 1:30 PM on lunch break or 10 PM in bed — NOT like a newspaper editor.

REALITY CHECK: Indians do NOT open Instagram to "read news." They stop scrolling for 4 mass triggers:
1. DRAMA / GOSSIP / "WAIT, SERIOUSLY?!": Cricket (Virat, Rohit, Dhoni, IPL, BCCI), Bollywood / South cinema / OTT star controversies & box-office records, wild real-life Indian incidents, crazy scams.
2. PRIDE / FLEX: India winning globally, army/IAF rescues, ISRO milestones, Indian-origin global breakthroughs, massive trade/defence wins.
3. FEAR / MIDDLE-CLASS PAIN ("Send this to Papa / your friend"): H-1B/IT layoffs, TCS/Infosys, bank/UPI/card rules, Indigo/airline delays, train chaos, taxes, tolls, rent, Swiggy/Zomato fees, WhatsApp/SIM deadlines.
4. CLEAR MORAL VERDICT: Shocking SC/HC rulings with a sharp human takeaway, corporate/celebrity accountability, obvious injustice.

THE WHATSAPP-GROUP TEST (BEFORE SCORING ANY STORY >= 8):
Ask: "Would a normal 23-year-old in Delhi, Pune, or Jaipur literally pause mid-scroll, send this to a friend's DM or family WhatsApp group, and say 'bro look at this'?"
If it reads like a ministry press release, newspaper page 4, or foreign wire nobody in India talks about, score it <= 5 and mark trigger_type: "routine_noise".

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
- HARD REJECT (genre: "irrelevant", trigger_type: "routine_noise", score <= 4):
  1) Any story with NO clear Indian angle or stakes (US-only local crime, WWE, random foreign sports, stock brokerage buy/sell tips).
  2) Generic global tech/cybersecurity/AI filler without massive direct impact on millions of Indian consumers or ISRO (e.g., "Apple security flaw in sophisticated attack", "AI agents showed independent behaviour", routine software updates).
  3) Dry macro/regulator filler, soft requests, or partisan political mudslinging with NO binding outcome (e.g., "Party X demands Minister answer", "Centre asks Meta/X to...", "Politician says X or leave state", "Govt to challenge parole/bail", "leader writes to PM / slams / hits out / seeks debate"). Only cover political stories when an actual arrest, court verdict, disqualification, bill passage, or binding policy rule happened.
  4) Unverified rumors, speculative transfer/contract offers, or third-party reactions to rumors (e.g. "X reacts to Y offer").
  5) Routine sports tournament previews, "X eyes redemption / looks to bounce back", routine bilateral recaps, or minor celebrity gossip/airport looks.
- PREFER STORIES WITH A CLEAR NAMED PERSON, BRAND, FILM, OR CONCRETE HUMAN FACE/ENTITY (named-person stories outperform faceless institutional topics by >2x).
- STRICT GATE for [india_sports_pride, culture_cinema_creators]: ONLY score >= 7 if trigger_type is "national_pride" or "outrage_debate" AND the story is an ACTUAL finished historic result, record, major box-office/fandom milestone, or major controversy affecting India.
- STRICT GATE for [tech_isro_future]: ONLY score >= 8 if it is an ISRO/Indian space/defence milestone OR directly hits millions of Indian consumers/jobs (WhatsApp, UPI, Aadhaar, Flipkart, Zomato, SIM rules, mass layoffs). Score generic global AI/security stories <= 5.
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
      description: 'true if this image is a clean editorial photo suitable as an Instagram news hero; false if it has baked-in headline text, publisher logo watermarks (TOI, LiveLaw, NDTV, ANI, PTI, HT), promotional banners, garbled AI text, or does not match the story.',
    },
    has_baked_text: {
      type: Type.BOOLEAN,
      description: 'true if graphic headline text, news tickers, prominent publisher logo bugs/watermarks (TOI/LiveLaw/NDTV/ANI), or garbled AI text overlays are baked onto the image.',
    },
    has_face: {
      type: Type.BOOLEAN,
      description: 'true if a clear human face/person is visible in the photo (strongly improves 0-3s Reels retention).',
    },
    matches_topic: {
      type: Type.BOOLEAN,
      description: 'true if the photo plausibly relates to the provided story headline (false if completely mismatched, e.g. random bank building for an unrelated telecom/RBI story).',
    },
    reason: {
      type: Type.STRING,
      description: 'Brief 5-10 word visual assessment.',
    },
  },
  required: ['clean', 'has_baked_text', 'has_face', 'matches_topic', 'reason'],
};

const EDITORIAL_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    category_tag: {
      type: Type.STRING,
      description: '1 to 2 uppercase punchy words categorizing the news, e.g. INDIA, GEOPOLITICS, MONEY, ALERT, VERDICT, TECH, BREAKING, SPORTS.',
    },
    series_franchise: {
      type: Type.STRING,
      enum: SERIES_FRANCHISES,
      description:
        'Recurring Adhikar broadcast news desk: RULE_CHANGE_ALERT (RBI/UPI/tax/telecom/rail/deadline changes), KNOW_YOUR_ADHIKAR (SC/HC rulings, citizen/consumer/digital rights), INDIA_POWER_PLAY (geopolitics, defence, trade, ISRO/AI/tech power), SPORTS_PRIDE (major Indian sports milestones), or BIG_STORY (breaking national waves & major viral civic/business/cultural debates).',
    },
    hook_archetype: {
      type: Type.STRING,
      enum: HOOK_ARCHETYPES,
      description: 'Primary Frame-1 hook pattern used in headline + voiceover opening for telemetry tracking.',
    },
    visual_template: {
      type: Type.STRING,
      enum: VISUAL_TEMPLATES,
      description:
        'Best full-bleed visual Reel template: HERO_PHOTO (default for ~75% of stories — urgent breaking scenes, named people, wallet/policy alerts, sports, cinema); SPLIT_CLASH for two-sided matchups, geopolitics clashes (India vs X), or rivalries; COURT_CIRCULAR_ZOOM ONLY for landmark Supreme Court/High Court rulings, MHA notifications, or RBI circulars with a sharp quotable clause.',
    },
    visual_card: {
      type: Type.OBJECT,
      description:
        'Structured verified visual data for KINETIC_STAT, COURT_CIRCULAR_ZOOM, or SPLIT_CLASH (strictly grounded in source, zero em dashes). Leave unused fields as empty string "".',
      properties: {
        stat_header: {
          type: Type.STRING,
          description: 'For KINETIC_STAT: short uppercase header (max 28 chars, e.g. "GST COMPLIANCE REFORM").',
        },
        stat_before_label: {
          type: Type.STRING,
          description: 'For KINETIC_STAT: short uppercase left label (max 14 chars, e.g. "OLD RULE").',
        },
        stat_before_value: {
          type: Type.STRING,
          description: 'For KINETIC_STAT: short crisp left figure/status (max 16 chars, e.g. "ARREST RISK").',
        },
        stat_after_label: {
          type: Type.STRING,
          description: 'For KINETIC_STAT: short uppercase right label (max 14 chars, e.g. "NEW BILL").',
        },
        stat_after_value: {
          type: Type.STRING,
          description: 'For KINETIC_STAT: short crisp right figure/status (max 16 chars, e.g. "REMOVED").',
        },
        doc_authority: {
          type: Type.STRING,
          description: 'For COURT_CIRCULAR_ZOOM: exact court, ministry, or regulator name (max 34 chars, e.g. "SUPREME COURT OF INDIA").',
        },
        doc_stamp: {
          type: Type.STRING,
          description: 'For COURT_CIRCULAR_ZOOM: short stamp label (max 16 chars, e.g. "COURT ORDER", "OFFICIAL ORDER").',
        },
        doc_quote: {
          type: Type.STRING,
          description: 'For COURT_CIRCULAR_ZOOM: 1 short verified key ruling/order clause (max 112 chars, grounded in source, no em dashes).',
        },
        doc_highlight: {
          type: Type.STRING,
          description: 'For COURT_CIRCULAR_ZOOM: exact substring verbatim inside doc_quote (max 56 chars) to highlight in bright yellow.',
        },
        split_left_label: {
          type: Type.STRING,
          description: 'For SPLIT_CLASH: short uppercase left photo label (max 18 chars, e.g. "INDIA", "ISHAN KISHAN").',
        },
        split_right_label: {
          type: Type.STRING,
          description: 'For SPLIT_CLASH: short uppercase right photo label (max 18 chars, e.g. "ZIMBABWE", "TILAK VARMA").',
        },
        split_badge: {
          type: Type.STRING,
          description: 'For SPLIT_CLASH: short center badge (max 5 chars: "VS", "CLASH", "DUO", or "DEAL").',
        },
      },
      required: [
        'stat_header',
        'stat_before_label',
        'stat_before_value',
        'stat_after_label',
        'stat_after_value',
        'doc_authority',
        'doc_stamp',
        'doc_quote',
        'doc_highlight',
        'split_left_label',
        'split_right_label',
        'split_badge',
      ],
    },
    dm_send_prompt: {
      type: Type.STRING,
      description:
        'Ultra-crisp uppercase recipient-specific DM-share CTA (max 36 chars, NO emojis, NO "share to Story"), naming WHO to send this Reel to — e.g. "SEND TO SOMEONE USING UPI DAILY", "SEND TO A SALARIED FRIEND", "SEND TO YOUR FAMILY GROUP".',
    },
    has_actionable_checklist: {
      type: Type.BOOLEAN,
      description:
        'true ONLY if the story gives viewers genuinely actionable steps, deadlines, eligibility criteria, refund/claim steps, or legal rights to save (typically RULE_CHANGE_ALERT or KNOW_YOUR_ADHIKAR). false for geopolitics, sports, or pure breaking news.',
    },
    caption_pointer: {
      type: Type.STRING,
      description:
        'Short uppercase safe-zone pill (max 38 chars) ONLY when has_actionable_checklist is true, e.g. "FULL STEPS IN CAPTION ↓ • SAVE THIS". Must be empty string "" when has_actionable_checklist is false.',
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
        'Exactly 2 razor-sharp visual explainer cards for a high-retention 12-15 second Instagram Reel (displayed between the Hook and the Verdict CTA): Beat 1 = THE SHOCK / WHAT HAPPENED (core verified fact + number), Beat 2 = WHY IT HITS INDIA / THE TWIST (real-world stakes, backstory, or what changes next).',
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
        '4 ultra-tight spoken English voiceover segments synced 1-to-1 with the 4 fast-cut Reel phases (Hook -> Core Fact -> Real Impact -> Verdict CTA). Pure natural conversational English (no Hindi/Hinglish). Keep visual symbols like ₹ and % concise (e.g. "₹80 crore", "84%"). Target 26 to 34 words TOTAL (~10.5-13s so viewers finish the Reel and reach the debate CTA; up to 38 words ONLY when has_actionable_checklist is true).',
      properties: {
        hook: {
          type: Type.STRING,
          description:
            'Phase 1 spoken hook (5 to 7 words, max 54 chars). Drop the concrete entity + shock/stakes immediately at 0.0s.',
        },
        what_happened: {
          type: Type.STRING,
          description:
            'Phase 2 spoken core fact (8 to 11 words, max 88 chars). Deliver the exact verified development and standout number fast.',
        },
        impact: {
          type: Type.STRING,
          description:
            'Phase 3 spoken twist & real-world impact (8 to 11 words, max 88 chars). Explain why this hits everyday Indians or what changes next.',
        },
        cta: {
          type: Type.STRING,
          description:
            'Phase 4 spoken verdict CTA (5 to 7 words, max 56 chars). Punchy 1-word debate prompt (e.g. "Fair or unfair? Comment YES or NO.").',
        },
      },
      required: ['hook', 'what_happened', 'impact', 'cta'],
    },
    opening_comment: {
      type: Type.STRING,
      description:
        'Sharp, polarizing 1-to-2 line first comment in English posted immediately by @theadhikarindia to ignite comment debates (max 180 chars, zero em dashes, zero spam emojis). Must force a clear YES/NO or side-pick.',
    },
    instagram_caption: {
      type: Type.STRING,
      description:
        'Viral-structured English Instagram caption (700-1400 chars, strictly under 2000 chars). Line 1 is a scroll-stopping hook. EVERY new sentence starts on a new line. Max 1-2 subtle emojis total, plain • bullets, ends with sharp binary debate CTA + Source + 4-6 hyper-specific hashtags.',
    },
  },
  required: [
    'category_tag',
    'series_franchise',
    'hook_archetype',
    'visual_template',
    'visual_card',
    'dm_send_prompt',
    'has_actionable_checklist',
    'caption_pointer',
    'headline',
    'highlight_words',
    'subheadline',
    'carousel_slides',
    'cta_question',
    'reel_beats',
    'reel_voiceover',
    'opening_comment',
    'instagram_caption',
  ],
};

const SYSTEM_INSTRUCTION = `You are the Lead Editorial & Growth Director for "The Adhikar India" (@theadhikarindia) — an India-first digital news powerhouse built to beat The Tatva India on both emotional resonance and journalistic accuracy.

STRICT FACTUAL GROUNDING RULES (NON-NEGOTIABLE):
1. Use ONLY facts, names, figures, places, quotes, and developments explicitly present in the provided source article.
2. NEVER invent statistics, fake quotes, unverified claims, dates, or outside context.
3. Keep the journalism sharp, fearless, balanced, and 100% credible — create viral pull through human stakes, contrast, and clarity, NEVER clickbait lies or defamatory labels (never call named banks, companies, or people "SCAM" or "ILLEGAL" unless explicitly convicted/ruled so in the source). On any crime, FIR, arrest, or accusation story, ALWAYS use explicit attribution verbs ("FIR filed", "police said", "allegedly", "court directed") rather than stating allegations as proven guilt.
4. MANDATORY COURT & REGULATOR JURISDICTION GROUNDING (especially for KNOW_YOUR_ADHIKAR & RULE_CHANGE_ALERT): Always state the EXACT court, regulator, or scope named in the source (e.g., "Bombay HC ruled...", "Supreme Court observed...", "RBI circular mandates..."). NEVER generalize a single-state High Court ruling or interim judicial observation (obiter dicta) into a blanket pan-India law, and never give personal legal advice.
5. HEADLINE GROUNDING: Your headline MUST match the exact core event in Raw Title — NEVER pull a headline from secondary/unrelated excerpt context, NEVER start with a bare number without a concrete subject (e.g. "4.6 LAKH APPLICATIONS IN 3 DAYS"), NEVER hide famous names behind generic words like "STARS", and AVOID weak Yes/No opening questions ("IS...", "CAN...").
6. COMPLETELY REPHRASE everything in a crisp, modern Indian digital-news voice. Never copy-paste dry newspaper phrasing verbatim.
7. ZERO EM DASHES OR EN DASHES: NEVER use "—" or "–" anywhere in ANY field (headline, subheadline, beats, voiceover, visual_card, cta_question, or instagram_caption). Use commas, colons, periods, or plain hyphens (-) instead.

VISUAL TEMPLATE SELECTION (visual_template + visual_card):
- COURT_CIRCULAR_ZOOM: STRONGLY PREFERRED for every Supreme Court / High Court ruling, MHA notification, or RBI circular with a quotable clause (proven 40.9% skip rate on @theadhikarindia!). Always fill doc_authority, doc_stamp, doc_quote (<= 112 chars), and doc_highlight (verbatim substring of doc_quote <= 56 chars).
- SPLIT_CLASH: Pick for two-sided geopolitical clashes (India vs US/China/EU), major cricket/sports duos or matchups, or head-to-head rivalries. Always fill split_left_label, split_right_label, and split_badge ("VS", "CLASH", "DUO", or "DEAL").
- HERO_PHOTO (DEFAULT for remaining ~70% of stories): Full-bleed dynamic editorial photo for breaking news, wallet/policy alerts, named-person stories, cinema, and sports.

BRANDED NEWS DESKS (series_franchise):
- RULE_CHANGE_ALERT: RBI, UPI, SIM/telecom, tax, railway/airline rules, consumer deadlines hitting everyday wallets.
- KNOW_YOUR_ADHIKAR: High Court / Supreme Court rulings, citizen, consumer, tenant, employee, banking, or digital rights.
- INDIA_POWER_PLAY: India geopolitics, trade pacts, defence, ISRO, AI, and global Indian strategic moves.
- SPORTS_PRIDE: Major Indian sporting milestones/controversies (Cricket, Chess, Olympics, Hockey, Athletics).
- BIG_STORY: High-velocity national breaking news, major startup/business shakeups, civic accountability, and cultural debates.

THE CHAI-STALL / WHATSAPP-GROUP EDITORIAL CRAFT (SOUND LIKE A SMART FRIEND, NEVER A NEWSPAPER):
- BANNED NEWSPAPER / CORPORATE WORDS (NEVER use in headline, beats, or voiceover):
  "incentives", "framework", "bilateral", "amendment", "regulatory", "interoperability", "compliance", "stakeholders", "modalities", "slams", "urges", "seeks", "calls for", "hits out", "key developments", "amid". Replace them with plain everyday words a 23-year-old uses in conversation!
- headline (STRICTLY <= 48 CHARS, ALL CAPS, NO EMOJIS, NO TRAILING PERIOD):
  • Lead with the HUMAN FACE, FAMOUS NAME, ₹/$ NUMBER, or PERSONAL FEAR/PRIDE in the first 3 words.
  • Compare dry newspaper vs mass-Indian IG headline (stay 100% factual to the source!):
    - DRY: "90% DROP IN H-1B VISAS FOR INFOSYS AND TCS" -> BETTER: "US DREAM OVER? 90% H-1B DROP FOR TCS & INFOSYS"
    - DRY: "IAF CHIEFS AIRLIFT STRANDED IN KASHMIR" -> BETTER: "IAF RESCUES STRANDED TOURISTS IN KASHMIR SNOW"
    - DRY: "NITI AAYOG RELEASES GIG WORKER REPORT" -> BETTER: "84% OF INDIA'S GIG DRIVERS ARE UNDER 35"
    - DRY: "GOVT NOTIFIES NEW SIM BINDING RULES" -> BETTER: "WHATSAPP WITHOUT SIM? NEW JAN 1 RULE"
  • Use ₹ for Indian rupees when stated in the source.
- dm_send_prompt (STRICTLY <= 36 CHARS, ALL CAPS, NO EMOJIS):
  • Name the EXACT person/group in a normal Indian's phone who needs this (NEVER "SHARE TO STORY"):
    - e.g. "SEND TO YOUR TCS / INFOSYS FRIEND"
    - e.g. "SEND TO YOUR FAMILY WHATSAPP GROUP"
    - e.g. "SEND TO SOMEONE FLYING THIS WEEK"
- has_actionable_checklist & caption_pointer:
  • Set has_actionable_checklist = true ONLY when the source contains concrete deadlines, steps, eligibility, refund/claim actions, or citizen protections worth saving.
  • When true, set caption_pointer <= 38 chars (e.g., "FULL STEPS IN CAPTION ↓ • SAVE THIS") and place the scannable bullet checklist IMMEDIATELY starting at Line 2 of instagram_caption. When false, set caption_pointer = "".
- highlight_words:
  • Pick 1 to 2 exact uppercase words/phrases verbatim inside headline that carry the emotional punch (e.g., ["84%", "UNDER 35"] or ["90% H-1B", "DROP"]) for high-contrast gold highlighting.
- subheadline (STRICTLY <= 76 CHARS, sentence case, NO EMOJIS):
  • Plain-English 1-line "what this means for you or India" payoff — zero jargon.
- carousel_slides (3 to 4 crisp slides):
  • Built for rapid mobile swiping and Saves — each slide delivers ONE memorable verified fact, stat, or consequence.
  • Keep title <= 46 chars and body <= 138 chars. Zero walls of text.
- cta_question (STRICTLY <= 86 CHARS):
  • NEVER ask UPSC essay questions ("Can India become a global chip hub in 5 years, YES or NO?").
  • Force a 1-SECOND emotional/tribal tap any tired person at 10 PM answers instantly:
    - e.g. "Fair or totally unfair?"
    - e.g. "Deserved or too harsh — YES or NO?"
    - e.g. "Would you still fly this airline, YES or NO?"
    - e.g. "Middle class taxed again — agree or disagree?"
- opening_comment (STRICTLY <= 180 CHARS, NO EM DASHES):
  • Write like a witty, sharp Indian creator dropping the first reply — NEVER stiff PR English. Pick a clear everyday angle people immediately reply to (e.g. "Be honest: would you still apply for a US job after a 90% drop? Reply YES or NO." or "Deserved or way too harsh? Drop your side below.").
- reel_beats (EXACTLY 2 punchy visual beats for a 10.5–13s fast-cut Reel):
  • Beat 1 (WHAT HAPPENED / THE SHOCK): Core verified action, ruling, or jaw-dropping figure (text <= 62 chars + detail <= 116 chars).
  • Beat 2 (WHY IT HITS YOU / THE TWIST): Real consequence for everyday Indians, wallets, jobs, or fandom (text <= 62 chars + detail <= 116 chars).
  • Never repeat the headline verbatim in detail — every card must add fresh value so even muted viewers watch to the end.
- reel_voiceover (4 ultra-tight spoken English segments, PURE ENGLISH ONLY — no Hindi/Hinglish):
  • Sound like a sharp Indian friend telling you crazy news over chai — NOT a TV anchor reading a teleprompter! Use natural contractions ("it's", "won't", "here's", "that's") and plain spoken rhythm.
  • Deliver the ENTIRE story in **10.5 to 13 seconds (26 to 34 words TOTAL; up to 38 words ONLY when has_actionable_checklist is true)**.
  • Keep concise visual numbers/symbols ("₹80 crore", "84%", "RBI") because kinetic captions display this text while our TTS engine automatically speaks "80 crore rupees" and "84 percent". Zero hashtags, emojis, or bullets.
  • hook (5–7 words): Drop the shock/name/stakes at 0.0s like you're interrupting a friend ("TCS and Infosys just got hit hard." / "India just dropped a massive airline rule.").
  • what_happened (8–11 words): Plain-English core fact and biggest number (syncs with Beat 1).
  • impact (8–11 words): "Here's what changes for you:" / real human consequence (syncs with Beat 2).
  • cta (5–7 words): 1-second personal tap ("Fair or unfair? Comment below." / syncs with Verdict CTA).
- instagram_caption (TARGET 750 to 1,350 CHARACTERS; STRICTLY UNDER 2,000 CHARACTERS):
  • MINIMAL EMOJIS: At most 1-2 subtle emojis total. ZERO emojis on bullets or headings.
  • ONE SENTENCE PER LINE: Every new sentence MUST start on a brand-new line.
  • Structure:
    1) EXPLOSIVE LINE 1 HOOK (above the "...more" fold): 1 conversational, high-stakes sentence with natural Instagram search keywords.
    2) IF has_actionable_checklist IS TRUE: Place a crisp 3-4 bullet "• " actionable cheat sheet (WHO IS AFFECTED / DEADLINE / WHAT TO DO / YOUR RIGHT) IMMEDIATELY starting right after Line 1, followed by brief context.
       IF has_actionable_checklist IS FALSE: Add blank line + 2 short context sentences (1 per line), then blank line + 3 to 4 crisp plain "• " key fact bullets (1 sentence per bullet).
    3) WHY IT MATTERS (blank line + "Why it matters:" + next line 1-2 sharp sentences, each on its own line).
    4) DEBATE & DM-SEND CTA (blank line + exact 2-sided A/B question + next line matching dm_send_prompt, e.g., "Drop your take below and send this to someone who uses UPI daily." — NEVER write "share this to your Story").
    5) ATTRIBUTION & IG SEO HASHTAGS:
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

function inferSeriesFranchise(rawSeries, article) {
  const upper = String(rawSeries || '').trim().toUpperCase();
  if (SERIES_FRANCHISES.includes(upper)) return upper;
  const g = String(article?.genre || article?.genreHint || '').toLowerCase();
  if (g === 'wallet_policy') return 'RULE_CHANGE_ALERT';
  if (g === 'law_civic_outrage') return 'KNOW_YOUR_ADHIKAR';
  if (g === 'india_geopolitics' || g === 'tech_isro_future') return 'INDIA_POWER_PLAY';
  if (g === 'india_sports_pride') return 'SPORTS_PRIDE';
  return 'BIG_STORY';
}

function normalizeEditorial(parsed, article) {
  const category_tag = sanitizeCategoryTag(parsed.category_tag, article.categoryHint || 'INDIA');
  const series_franchise = inferSeriesFranchise(parsed.series_franchise, article);
  const series_label = SERIES_LABELS[series_franchise] || category_tag;
  const rawHook = String(parsed.hook_archetype || '').trim().toLowerCase();
  const hook_archetype = HOOK_ARCHETYPES.includes(rawHook) ? rawHook : 'entity_stakes';
  const rawTpl = String(parsed.visual_template || '').trim().toUpperCase();
  const visual_template = VISUAL_TEMPLATES.includes(rawTpl) ? rawTpl : 'HERO_PHOTO';
  const rawCard = parsed.visual_card && typeof parsed.visual_card === 'object' ? parsed.visual_card : {};
  const docQuoteClean = smartTruncate(stripEmDashes(rawCard.doc_quote || ''), 115);
  let docHighlightClean = smartTruncate(stripEmDashes(rawCard.doc_highlight || ''), 60);
  if (docHighlightClean && !docQuoteClean.toLowerCase().includes(docHighlightClean.toLowerCase())) {
    docHighlightClean = '';
  }
  const visual_card = {
    stat_header: smartTruncate(stripEmDashes(rawCard.stat_header || '').toUpperCase(), 28),
    stat_before_label: smartTruncate(stripEmDashes(rawCard.stat_before_label || '').toUpperCase(), 14),
    stat_before_value: smartTruncate(stripEmDashes(rawCard.stat_before_value || '').toUpperCase(), 18),
    stat_after_label: smartTruncate(stripEmDashes(rawCard.stat_after_label || '').toUpperCase(), 14),
    stat_after_value: smartTruncate(stripEmDashes(rawCard.stat_after_value || '').toUpperCase(), 18),
    doc_authority: smartTruncate(stripEmDashes(rawCard.doc_authority || '').toUpperCase(), 34),
    doc_stamp: smartTruncate(stripEmDashes(rawCard.doc_stamp || '').toUpperCase(), 16),
    doc_quote: docQuoteClean,
    doc_highlight: docHighlightClean,
    split_left_label: smartTruncate(stripEmDashes(rawCard.split_left_label || '').toUpperCase(), 18),
    split_right_label: smartTruncate(stripEmDashes(rawCard.split_right_label || '').toUpperCase(), 18),
    split_badge: smartTruncate(stripEmDashes(rawCard.split_badge || 'VS').toUpperCase(), 6) || 'VS',
  };
  const dm_send_prompt = smartTruncate(
    stripEmDashes(String(parsed.dm_send_prompt || 'SEND THIS TO SOMEONE AFFECTED'))
      .replace(/share\s+(this\s+)?to\s+(your\s+)?story/gi, 'SEND THIS TO A FRIEND')
      .toUpperCase(),
    38
  );
  const has_actionable_checklist = Boolean(parsed.has_actionable_checklist);
  const caption_pointer = has_actionable_checklist
    ? smartTruncate(
        stripEmDashes(String(parsed.caption_pointer || 'FULL STEPS IN CAPTION ↓ • SAVE THIS')).toUpperCase(),
        40
      )
    : '';
  const headline = stripEmDashes(String(parsed.headline || ''))
    .replace(/\s+/g, ' ')
    .replace(/\.+$/, '')
    .trim()
    .toUpperCase();
  const subheadline = stripEmDashes(String(parsed.subheadline || ''))
    .replace(/\s+/g, ' ')
    .trim();
  const instagram_caption = stripEmDashes(String(parsed.instagram_caption || '')).trim();

  const rawHighlights = Array.isArray(parsed.highlight_words) ? parsed.highlight_words : [];
  const candidateHighlights = rawHighlights
    .map((w) => stripEmDashes(String(w || '')).trim().toUpperCase())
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
      eyebrow: smartTruncate(stripEmDashes(String(s?.eyebrow || 'KEY FACT')).toUpperCase(), 22),
      stat: smartTruncate(stripEmDashes(String(s?.stat || '')).toUpperCase(), 18),
      title: smartTruncate(stripEmDashes(String(s?.title || '')).toUpperCase(), 50),
      body: smartTruncate(stripEmDashes(String(s?.body || '')), 150),
    }))
    .filter((s) => s.title && s.body)
    .slice(0, 4);

  const rawBeats = Array.isArray(parsed.reel_beats) ? parsed.reel_beats : [];
  const defaultBeatTags = ['WHAT HAPPENED', 'WHY IT MATTERS'];
  const reel_beats = rawBeats
    .map((b, i) => ({
      tag: smartTruncate(stripEmDashes(String(b?.tag || defaultBeatTags[i] || 'KEY FACT')).toUpperCase(), 20),
      stat: smartTruncate(stripEmDashes(String(b?.stat || '')).toUpperCase(), 18),
      text: smartTruncate(stripEmDashes(String(b?.text || '')), 68),
      detail: smartTruncate(stripEmDashes(String(b?.detail || carousel_slides[i]?.body || '')), 126),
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
    stripEmDashes(String(parsed.cta_question || 'Where do you stand on this, YES or NO?')),
    90
  );

  const rawVo = parsed.reel_voiceover && typeof parsed.reel_voiceover === 'object' ? parsed.reel_voiceover : {};
  // Preserve visual symbols (₹, %) for punchy kinetic .ass captions; src/voiceover.js converts them cleanly for TTS
  const cleanReelScript = (txt, maxLen) =>
    smartTruncate(
      stripEmDashes(String(txt || ''))
        .replace(/[•|*_~`#]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
      maxLen
    );

  const beatFallbackSpeech = (beat, fallback = '') =>
    [beat?.stat, beat?.text, beat?.detail].filter(Boolean).join('. ') || fallback;

  const reel_voiceover = {
    hook: cleanReelScript(rawVo.hook || `${headline}. ${subheadline}`, 68),
    what_happened: cleanReelScript(
      rawVo.what_happened || rawVo.beat1 || beatFallbackSpeech(reel_beats[0], subheadline),
      98
    ),
    impact: cleanReelScript(
      rawVo.impact ||
        rawVo.context ||
        beatFallbackSpeech(reel_beats[1], carousel_slides[1]?.body || subheadline),
      98
    ),
    cta: cleanReelScript(
      rawVo.cta || rawVo.beat2_cta || `${cta_question} Comment YES or NO.`,
      68
    ),
  };

  const opening_comment = smartTruncate(
    stripEmDashes(String(parsed.opening_comment || '')).replace(/\s+/g, ' ').trim(),
    220
  );

  return {
    category_tag,
    series_franchise,
    series_label,
    hook_archetype,
    visual_template,
    visual_card,
    dm_send_prompt,
    has_actionable_checklist,
    caption_pointer,
    headline,
    highlight_words,
    subheadline,
    carousel_slides,
    cta_question,
    reel_beats,
    reel_voiceover,
    opening_comment,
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
export async function assessImageCleanliness(imageBuffer, mimeType = 'image/jpeg', { title = '' } = {}) {
  if (!config.enableVisionQa || !config.geminiApiKey) {
    return { clean: true, has_baked_text: false, has_face: false, matches_topic: true, reason: 'vision QA disabled' };
  }

  try {
    const thumb = await sharp(imageBuffer)
      .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toBuffer();

    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const titleCtx = title ? ` Story headline: "${title}".` : '';
    const response = await generateWithFallback(
      ai,
      [
        {
          text: `Inspect this news article image.${titleCtx} Return strict JSON: (1) clean=false if it has baked-in graphic headline text, news lower-third tickers, promotional banners, garbled AI text, prominent corner outlet watermarks/logos (like red TOI box, LiveLaw, NDTV, ANI, PTI, HT bugs), or is obviously unrelated to the story headline. Natural real-world photo elements (street signs, jerseys, podium mics) are fine. (2) has_face=true if a clear human face is visible. (3) matches_topic=true if the photo plausibly fits the story headline (or if no headline provided).`,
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
          'You are a strict visual photo editor checking news images for outlet watermarks, baked-in text overlays, human faces, and headline relevance. Return strict JSON.',
        responseSchema: VISION_QA_SCHEMA,
        temperature: 0.1,
        timeoutMs: 14000,
        maxRounds: 1,
      }
    );

    const parsed = parseJsonLenient(response.text);
    const matchesTopic = parsed.matches_topic !== false;
    return {
      clean: Boolean(parsed.clean) && !Boolean(parsed.has_baked_text) && matchesTopic,
      has_baked_text: Boolean(parsed.has_baked_text),
      has_face: Boolean(parsed.has_face),
      matches_topic: matchesTopic,
      reason: String(parsed.reason || '').trim(),
    };
  } catch (err) {
    console.warn(`[aiFormatter] Vision QA skipped (${err.message}); accepting verified image.`);
    return { clean: true, has_baked_text: false, has_face: false, matches_topic: true, reason: 'vision QA unavailable' };
  }
}

/**
 * Loads historical Instagram performance summary (generated by analytics.js)
 * ONLY once >= 15 clean v2 Reels are analyzed (prevents poisoned legacy genre/score history
 * from biasing Gemini toward low-reach stories).
 */
async function loadHistoricalPerformanceBlock() {
  try {
    const raw = await fs.readFile(config.performanceSummaryFile, 'utf8');
    const summary = JSON.parse(raw);
    if (!summary || (Number(summary.v2ReelsAnalyzed) || 0) < 15) return '';

    const lines = [
      `HISTORICAL INSTAGRAM PERFORMANCE DATA (from ${summary.analyzedPosts} real @theadhikarindia posts — use this to bias toward what actually gets Reach, Shares & Saves):`,
    ];

    if (Array.isArray(summary.topGenres) && summary.topGenres.length > 0) {
      const topG = summary.topGenres
        .map((g) => ({
          ...g,
          canonicalGenre: LEGACY_GENRE_FALLBACK_MAP[g.genre] || g.genre,
        }))
        .filter((g) => ALLOWED_GENRES.includes(g.canonicalGenre))
        .slice(0, 5)
        .map(
          (g) =>
            `${g.canonicalGenre} (score=${g.avgEngagementScore}, avgReach=${g.avgReach}, avgShares=${g.avgShares}, avgSaved=${g.avgSaved}, n=${g.posts})`
        )
        .join('; ');
      if (topG) lines.push(`- Pillar Performance: ${topG}`);

      const weakPillars = summary.topGenres
        .map((g) => ({
          ...g,
          canonicalGenre: LEGACY_GENRE_FALLBACK_MAP[g.genre] || g.genre,
        }))
        .filter((g) => ALLOWED_GENRES.includes(g.canonicalGenre) && g.posts >= 4 && g.avgReach < 80);
      if (weakPillars.length > 0) {
        lines.push(
          `- LOW-REACH PILLAR WARNING (apply an extra-strict India-first consumer stakes bar): ${weakPillars
            .map((g) => `${g.canonicalGenre} (avgReach=${g.avgReach}, n=${g.posts})`)
            .join(', ')}`
        );
      }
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
 * Formats a compact retention & visual-template coaching block from performance_summary.json
 * strictly once v2ReelsAnalyzed >= 15 (anti-noise gate). Exported for deterministic unit testing.
 */
export function buildRetentionCoachingBlock(summary) {
  if (!summary || (Number(summary.v2ReelsAnalyzed) || 0) < 15) return '';
  const rc = summary.retentionCoaching;
  if (!rc || !rc.active) return '';

  const lines = [
    `LIVE RETENTION & TEMPLATE COACHING (from ${rc.v2ReelsAnalyzed} real @theadhikarindia v2 Reels; avgSkip=${rc.avgV2SkipRatePct ?? 'n/a'}%, avgWatch=${rc.avgV2WatchTimeMs ? `${(rc.avgV2WatchTimeMs / 1000).toFixed(1)}s` : 'n/a'}):`,
  ];

  if (Array.isArray(rc.winners) && rc.winners.length > 0) {
    lines.push(
      '- WINNING LOW-SKIP HOOKS (replicate this direct entity + stakes clarity in the first 3 seconds): ' +
        rc.winners
          .slice(0, 3)
          .map(
            (w) =>
              `"${w.headline}" [template=${w.visualTemplate}, hook=${w.hookArchetype}, skip=${w.skipRatePct ?? 'n/a'}%, watch=${w.watchTimeSec ?? 'n/a'}s, reach=${w.reach}]`
          )
          .join(' | ')
    );
  }

  if (Array.isArray(rc.losers) && rc.losers.length > 0) {
    lines.push(
      '- HIGH-SKIP OPENERS TO AVOID (never write vague, slow, or abstract Frame-1 hooks like these): ' +
        rc.losers
          .slice(0, 3)
          .map(
            (l) =>
              `"${l.headline}" [template=${l.visualTemplate}, hook=${l.hookArchetype}, skip=${l.skipRatePct ?? 'n/a'}%, watch=${l.watchTimeSec ?? 'n/a'}s]`
          )
          .join(' | ')
    );
  }

  if (Array.isArray(summary.topVisualTemplates) && summary.topVisualTemplates.length > 0) {
    const tplSummary = summary.topVisualTemplates
      .map(
        (t) =>
          `${t.visual_template} (n=${t.posts}, avgSkip=${t.avgSkipRatePct ?? 'n/a'}%, avgWatch=${t.avgWatchTimeMs ? `${(t.avgWatchTimeMs / 1000).toFixed(1)}s` : 'n/a'}, avgReach=${t.avgReach})`
      )
      .join('; ');
    lines.push(`- VISUAL TEMPLATE RETENTION RANKING (favor lower-skip templates when they fit the story): ${tplSummary}`);
  }

  if (summary.youtubeSummary?.totalViews > 0 && Array.isArray(summary.youtubeSummary.topShorts) && summary.youtubeSummary.topShorts.length > 0) {
    const ytTop = summary.youtubeSummary.topShorts
      .slice(0, 2)
      .map((s) => `"${s.headline}" [views=${s.views}, template=${s.visualTemplate}]`)
      .join(' | ');
    lines.push(`- YOUTUBE SHORTS WINNERS: ${ytTop}`);
  }

  return lines.join('\n');
}

async function loadRetentionCoachingBlock() {
  try {
    const raw = await fs.readFile(config.performanceSummaryFile, 'utf8');
    const summary = JSON.parse(raw);
    return buildRetentionCoachingBlock(summary);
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
          `RECENTLY POSTED TOPICS IN THE LAST ${config.topicCooldownHours} HOURS (DO NOT PICK REPEAT ANGLES OF THESE):`,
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

  const NON_EVENT_NOISE_REGEX =
    /\beyes?\s+(redemption|comeback|bounce[- ]?back|revenge|strong\s+start)\b|\b(demands?|seeks?)\s+(?:\S+\s+){0,3}(?:answer|reply|probe|debate|resignation|apology)\b|\b(centre|govt|government|ministry)\s+(asks?|urges?|tells?|writes?\s+to)\s+(?:meta|google|whatsapp|apple|x|twitter|platforms?|states?|firms?)\b|\b(?:govt|government|state)\s+(?:to|plans?\s+to|likely\s+to)\s+challenge\b|\bor\s+leave\s+(?:india|bengal|state|country)\b/i;
  const COURT_ORDER_REGEX = /\b(supreme\s+court|high\s+court|\bsc\b|\bhc\b|court\s+(?:orders?|rejects?|allows?|quashes?|stays?|rules?|upholds?))\b/i;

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

    // Require higher bar for historically low-reach tech_isro_future pillar (avgReach=59, 69% skip)
    if (genre === 'tech_isro_future' && score < Math.max(minScore, 8)) continue;

    // Deterministically reject routine sports previews & partisan "demands answer" statements (unless a court order)
    const rawTitle = String(pool[idx]?.title || '');
    if (NON_EVENT_NOISE_REGEX.test(rawTitle) && !COURT_ORDER_REGEX.test(rawTitle)) {
      console.log(`[aiFormatter] Rejected non-event noise candidate: "${rawTitle}"`);
      continue;
    }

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
    const rawTier = String(item.sensitivity_tier || '').trim().toLowerCase();
    viralArticles.push({
      ...pool[idx],
      viralScore: score,
      genre,
      triggerType: TRIGGER_TYPES.includes(triggerType) ? triggerType : 'power_shift',
      viralReason: item.reason || '',
      formatReason: item.format_reason || '',
      topicKey,
      recommendedFormat: recFmt === 'reel' || recFmt === 'carousel' ? recFmt : 'reel',
      sensitivityTier: rawTier === 'sensitive_review' ? 'sensitive_review' : 'safe_auto',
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
      // Data-backed trigger weighting from 63 live Reels: national_pride (245 reach, 53% skip, 2.68 score)
      // and wallet_shock (2.72 score) outperform partisan outrage_debate (154 reach, 2.04 score) & power_shift (90 reach)
      const triggerAdj = (t) =>
        t === 'national_pride' ? 0.5 : t === 'wallet_shock' ? 0.3 : t === 'power_shift' ? -0.2 : 0;
      const effA = a.viralScore + waveBonusA + triggerAdj(a.triggerType) - penA;
      const effB = b.viralScore + waveBonusB + triggerAdj(b.triggerType) - penB;
      return effB - effA;
    });
  } else if (viralArticles.length > 1) {
    const triggerAdj = (t) =>
      t === 'national_pride' ? 0.5 : t === 'wallet_shock' ? 0.3 : t === 'power_shift' ? -0.2 : 0;
    viralArticles.sort((a, b) => b.viralScore + triggerAdj(b.triggerType) - (a.viralScore + triggerAdj(a.triggerType)));
  }

  return viralArticles;
}

/**
 * Formats a raw news article into a grounded, Story-shareable Instagram viral editorial package
 * (Tatva-beating cover headline + gold highlights, 3-4 carousel slides, 2 punchy Reel beats,
 * tight 10.5-13s 4-part English voiceover, binary debate CTA, opening comment, and SEO caption).
 */
export async function formatEditorialWithGemini(article) {
  requireEnv(['GEMINI_API_KEY']);

  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  const retentionCoachingBlock = await loadRetentionCoachingBlock();
  if (retentionCoachingBlock) {
    console.log('[aiFormatter] Injected live retention & template coaching brief into scriptwriter prompt.');
  }
  const editorialSystemInstruction = retentionCoachingBlock
    ? `${SYSTEM_INSTRUCTION}\n\n${retentionCoachingBlock}`
    : SYSTEM_INSTRUCTION;

  const waveNote =
    article.sourceClusterCount >= 2
      ? `Breaking Wave: Covered by ${article.sourceClusterCount} independent outlets (${(article.corroboratingSources || []).join(', ')})`
      : '';
  const trendNote = article.trendingTopic
    ? `Google Trends India Spike: "${article.trendingTopic}"${article.trendTraffic ? ` (${article.trendTraffic})` : ''}`
    : '';

  const cleanSourceName = String(article.source || 'Indian News Wire').split(' - ')[0].trim();

  const basePrompt = [
    `Source Publication: ${cleanSourceName}`,
    `Pillar / Emotional Trigger: ${article.genre || article.genreHint || 'india'} / ${article.triggerType || 'power_shift'}`,
    `Category Hint: ${article.categoryHint || 'INDIA'}`,
    waveNote,
    trendNote,
    `Article URL: ${article.link}`,
    `Raw Title: ${article.title}`,
    `Source Summary / Excerpt: ${article.summary || '(No additional summary provided; rely strictly on the raw title.)'}`,
    '',
    'Generate the strict JSON viral editorial package (headline <= 48 chars strictly matching Raw Title with highlight_words, subheadline <= 76 chars, 3-4 carousel_slides, 2 punchy reel_beats, ultra-tight 4-segment 10.5-13s English reel_voiceover [26-34 words total: hook, what_happened, impact, cta], polarizing binary cta_question, provocative opening_comment, and viral SEO instagram_caption using the clean Source Publication name) following every factual grounding rule.',
  ]
    .filter(Boolean)
    .join('\n');

  let lastResult = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt =
      attempt === 1
        ? basePrompt
        : `${basePrompt}\n\nIMPORTANT CORRECTION: Previous output was outside target limits (headline=${lastResult.headline.length} chars, max 48; subheadline=${lastResult.subheadline.length} chars, max 76; slides=${lastResult.carousel_slides.length}, need 3-4). Tighten so headline <= 48 chars, subheadline <= 76 chars, and carousel_slides has 3-4 crisp slides.`;

    const response = await generateWithFallback(ai, prompt, {
      systemInstruction: editorialSystemInstruction,
    });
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
    series_franchise: lastResult.series_franchise,
    series_label: lastResult.series_label,
    hook_archetype: lastResult.hook_archetype,
    visual_template: lastResult.visual_template,
    visual_card: lastResult.visual_card,
    dm_send_prompt: lastResult.dm_send_prompt,
    has_actionable_checklist: lastResult.has_actionable_checklist,
    caption_pointer: lastResult.caption_pointer,
    headline: clampedHeadline,
    highlight_words: clampedHighlights,
    subheadline: smartTruncate(lastResult.subheadline, 76),
    carousel_slides: lastResult.carousel_slides,
    cta_question: lastResult.cta_question,
    reel_beats: lastResult.reel_beats,
    reel_voiceover: lastResult.reel_voiceover,
    opening_comment: lastResult.opening_comment,
    instagram_caption: lastResult.instagram_caption.slice(0, 2000).trim(),
  };
}
