import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

export const RSS_FEEDS = [
  // --- Existing Core National, Economy & Governance Feeds (preserved intact) ---
  {
    name: 'The Hindu - National',
    categoryHint: 'NATIONAL',
    genreHint: 'government_governance',
    url: 'https://www.thehindu.com/news/national/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'The Hindu - Economy',
    categoryHint: 'ECONOMY',
    genreHint: 'government_governance',
    url: 'https://www.thehindu.com/business/Economy/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'Indian Express - India',
    categoryHint: 'NATIONAL',
    genreHint: 'government_governance',
    url: 'https://indianexpress.com/section/india/feed/',
    photoQualityPriority: 1,
  },
  {
    name: 'Indian Express - Business',
    categoryHint: 'ECONOMY',
    genreHint: 'government_governance',
    url: 'https://indianexpress.com/section/business/feed/',
    photoQualityPriority: 1,
  },
  {
    name: 'LiveMint - News',
    categoryHint: 'NEWS UPDATE',
    genreHint: 'government_governance',
    url: 'https://www.livemint.com/rss/news',
    photoQualityPriority: 2,
  },
  {
    name: 'LiveMint - Economy',
    categoryHint: 'ECONOMY',
    genreHint: 'government_governance',
    url: 'https://www.livemint.com/rss/economy',
    photoQualityPriority: 2,
  },
  {
    name: 'PIB India',
    categoryHint: 'POLICY',
    genreHint: 'government_governance',
    url: 'https://pib.gov.in/RssMain.aspx?ModId=6&Lang=1&Regid=3',
    photoQualityPriority: 2,
  },
  {
    name: 'Google News India - National',
    categoryHint: 'NATIONAL',
    genreHint: 'government_governance',
    url: 'https://news.google.com/rss/headlines/section/topic/NATION.en_in/India?hl=en-IN&gl=IN&ceid=IN:en',
    photoQualityPriority: 3,
  },
  {
    name: 'Google News India - Business',
    categoryHint: 'ECONOMY',
    genreHint: 'government_governance',
    url: 'https://news.google.com/rss/headlines/section/topic/BUSINESS.en_in/Business?hl=en-IN&gl=IN&ceid=IN:en',
    photoQualityPriority: 3,
  },

  // --- Sports & Strategy (Chess, Cricket, Football, Olympics) ---
  {
    name: 'The Hindu - Sport',
    categoryHint: 'SPORTS',
    genreHint: 'sports_strategy',
    url: 'https://www.thehindu.com/sport/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'Google News India - Chess',
    categoryHint: 'CHESS',
    genreHint: 'sports_strategy',
    url: 'https://news.google.com/rss/search?q=(Gukesh+OR+Praggnanandhaa+OR+FIDE+OR+%22Indian+chess%22)+chess&hl=en-IN&gl=IN&ceid=IN:en',
    photoQualityPriority: 3,
  },

  // --- Motorsport (Formula 1) ---
  {
    name: 'Motorsport.com - Formula 1',
    categoryHint: 'FORMULA 1',
    genreHint: 'motorsport',
    url: 'https://www.motorsport.com/rss/f1/news/',
    photoQualityPriority: 1,
  },
  {
    name: 'BBC Sport - Formula 1',
    categoryHint: 'FORMULA 1',
    genreHint: 'motorsport',
    url: 'https://feeds.bbci.co.uk/sport/formula1/rss.xml',
    photoQualityPriority: 1,
  },

  // --- Law & Judiciary (Supreme Court / High Courts / Rights) ---
  {
    name: 'LiveLaw',
    categoryHint: 'JUDICIARY',
    genreHint: 'law_judiciary',
    url: 'https://www.livelaw.in/google_feeds.xml',
    photoQualityPriority: 2,
  },
  {
    name: 'Bar and Bench',
    categoryHint: 'JUDICIARY',
    genreHint: 'law_judiciary',
    url: 'https://www.barandbench.com/feed',
    photoQualityPriority: 2,
  },

  // --- Cinema, Film & Pop Culture / OTT / Creators ---
  {
    name: 'Indian Express - Entertainment',
    categoryHint: 'CINEMA',
    genreHint: 'cinema_film',
    url: 'https://indianexpress.com/section/entertainment/feed/',
    photoQualityPriority: 1,
  },
  {
    name: 'Bollywood Hungama',
    categoryHint: 'CINEMA',
    genreHint: 'cinema_film',
    url: 'https://www.bollywoodhungama.com/rss/news.xml',
    photoQualityPriority: 2,
  },
  {
    name: 'Google News India - OTT & Creators',
    categoryHint: 'POP CULTURE',
    genreHint: 'pop_culture_media',
    url: 'https://news.google.com/rss/search?q=(%22Netflix+India%22+OR+%22Prime+Video+India%22+OR+%22OTT+series%22+OR+%22YouTube+creator%22)+India&hl=en-IN&gl=IN&ceid=IN:en',
    photoQualityPriority: 3,
  },

  // --- Live Performance & Stand-up Comedy ---
  {
    name: 'Google News India - Stand-up Comedy',
    categoryHint: 'COMEDY',
    genreHint: 'live_performance_humor',
    url: 'https://news.google.com/rss/search?q=(%22stand-up+comedian%22+OR+%22comedy+tour%22+OR+comedian+controversy)+India&hl=en-IN&gl=IN&ceid=IN:en',
    photoQualityPriority: 3,
  },

  // --- Science, Innovation, Tech, AI & Startups ---
  {
    name: 'LiveMint - Technology',
    categoryHint: 'TECH',
    genreHint: 'science_innovation',
    url: 'https://www.livemint.com/rss/technology',
    photoQualityPriority: 2,
  },
  {
    name: 'The Hindu - Sci-Tech',
    categoryHint: 'SCIENCE',
    genreHint: 'science_innovation',
    url: 'https://www.thehindu.com/sci-tech/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'Inc42',
    categoryHint: 'STARTUPS',
    genreHint: 'science_innovation',
    url: 'https://inc42.com/feed/',
    photoQualityPriority: 2,
  },
  {
    name: 'TechCrunch',
    categoryHint: 'TECH',
    genreHint: 'science_innovation',
    url: 'https://techcrunch.com/feed/',
    photoQualityPriority: 2,
  },
];

function cleanSecret(val = '') {
  return String(val || '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/[\r\n\t]+/g, '')
    .trim();
}

export const config = {
  rootDir: ROOT_DIR,
  outputDir: path.join(ROOT_DIR, 'output'),
  postedFile: path.join(ROOT_DIR, 'posted.json'),
  performanceSummaryFile: path.join(ROOT_DIR, 'performance_summary.json'),

  geminiApiKey: cleanSecret(process.env.GEMINI_API_KEY),
  geminiModel: cleanSecret(process.env.GEMINI_MODEL) || 'gemini-3.5-flash-lite',

  telegramBotToken: cleanSecret(process.env.TELEGRAM_BOT_TOKEN),
  telegramChatId: cleanSecret(process.env.TELEGRAM_CHAT_ID),
  telegramApprovalTimeoutMs: Number(process.env.TELEGRAM_APPROVAL_TIMEOUT_MS || 15 * 60 * 1000),

  cloudinaryUrl: cleanSecret(process.env.CLOUDINARY_URL),
  cloudinaryFolder: cleanSecret(process.env.CLOUDINARY_FOLDER) || 'adhikar-news-bot',

  igUserId: cleanSecret(process.env.IG_USER_ID),
  igAccessToken: cleanSecret(process.env.IG_ACCESS_TOKEN),
  igGraphVersion: cleanSecret(process.env.IG_GRAPH_VERSION) || 'v21.0',

  maxArticleAgeHours: Number(process.env.MAX_ARTICLE_AGE_HOURS || 48),
  maxPostsPerRun: Number(process.env.MAX_POSTS_PER_RUN || 1),
  minViralScore: Number(process.env.MIN_VIRAL_SCORE || 7),
  topicCooldownHours: Number(process.env.TOPIC_COOLDOWN_HOURS || 24),
  enableVisionQa: process.env.ENABLE_VISION_QA !== 'false',
  postFormat: (process.env.POST_FORMAT || 'auto').toLowerCase(), // auto | carousel | reel | image
  maxConsecutiveCarousels: Math.max(1, Number(process.env.MAX_CONSECUTIVE_CAROUSELS) || 1),
  maxConsecutiveReels: Math.max(1, Number(process.env.MAX_CONSECUTIVE_REELS) || 4),
  reelDurationSec: Number(process.env.REEL_DURATION_SEC || 18),
  enableReelVoiceover: process.env.ENABLE_REEL_VOICEOVER !== 'false',
  reelVoiceProvider: (process.env.REEL_VOICE_PROVIDER || 'auto').toLowerCase(), // auto | gemini | edge
  geminiTtsModel: cleanSecret(process.env.GEMINI_TTS_MODEL) || 'gemini-3.8-flash-tts',
  geminiTtsVoice: cleanSecret(process.env.GEMINI_TTS_VOICE) || 'Aoede',
  edgeTtsVoice: cleanSecret(process.env.EDGE_TTS_VOICE) || 'en-IN-NeerjaExpressiveNeural',
  edgeTtsRate: cleanSecret(process.env.EDGE_TTS_RATE) || '+2%',
};

export function requireEnv(keys) {
  const missing = keys.filter((key) => !process.env[key] || !process.env[key].trim());
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. Copy .env.example to .env and fill them in.`
    );
  }
}
