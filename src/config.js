import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

export const GOOGLE_TRENDS_INDIA_RSS = 'https://trends.google.com/trending/rss?geo=IN';

/**
 * Curated, high-velocity India-first RSS feeds (direct publisher XMLs — zero 429-prone Google News proxies,
 * zero niche Western F1 feeds) organized across 6 high-share Indian Instagram editorial pillars.
 */
export const RSS_FEEDS = [
  // --- Pillar 1: India on the World Stage & Geopolitics (Diplomacy, Defence, Global Power) ---
  {
    name: 'Firstpost - World',
    categoryHint: 'GEOPOLITICS',
    genreHint: 'india_geopolitics',
    url: 'https://www.firstpost.com/commonfeeds/v1/mfp/rss/world.xml',
    photoQualityPriority: 1,
  },
  {
    name: 'NDTV - World',
    categoryHint: 'WORLD',
    genreHint: 'india_geopolitics',
    url: 'https://feeds.feedburner.com/ndtvnews-world-news',
    photoQualityPriority: 1,
  },
  {
    name: 'The Hindu - International',
    categoryHint: 'GEOPOLITICS',
    genreHint: 'india_geopolitics',
    url: 'https://www.thehindu.com/news/international/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'Indian Express - World',
    categoryHint: 'WORLD',
    genreHint: 'india_geopolitics',
    url: 'https://indianexpress.com/section/world/feed/',
    photoQualityPriority: 1,
  },
  {
    name: 'India Today - World',
    categoryHint: 'GEOPOLITICS',
    genreHint: 'india_geopolitics',
    url: 'https://www.indiatoday.in/rss/1206577',
    photoQualityPriority: 2,
  },

  // --- Pillar 2: Wallet, Economy & Citizen Policy (Taxes, UPI, RBI, Jobs, Railways, Cabinet) ---
  {
    name: 'The Hindu - Economy',
    categoryHint: 'ECONOMY',
    genreHint: 'wallet_policy',
    url: 'https://www.thehindu.com/business/Economy/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'Indian Express - Business',
    categoryHint: 'MONEY',
    genreHint: 'wallet_policy',
    url: 'https://indianexpress.com/section/business/feed/',
    photoQualityPriority: 1,
  },
  {
    name: 'LiveMint - Economy',
    categoryHint: 'ECONOMY',
    genreHint: 'wallet_policy',
    url: 'https://www.livemint.com/rss/economy',
    photoQualityPriority: 2,
  },
  {
    name: 'LiveMint - News',
    categoryHint: 'POLICY',
    genreHint: 'wallet_policy',
    url: 'https://www.livemint.com/rss/news',
    photoQualityPriority: 2,
  },
  {
    name: 'LiveMint - Money',
    categoryHint: 'MONEY',
    genreHint: 'wallet_policy',
    url: 'https://www.livemint.com/rss/money',
    photoQualityPriority: 2,
  },
  {
    name: 'Economic Times - Wealth',
    categoryHint: 'MONEY',
    genreHint: 'wallet_policy',
    url: 'https://economictimes.indiatimes.com/wealth/rssfeeds/837555174.cms',
    photoQualityPriority: 2,
  },
  {
    name: 'The Hindu - National',
    categoryHint: 'INDIA',
    genreHint: 'wallet_policy',
    url: 'https://www.thehindu.com/news/national/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'Indian Express - India',
    categoryHint: 'INDIA',
    genreHint: 'wallet_policy',
    url: 'https://indianexpress.com/section/india/feed/',
    photoQualityPriority: 1,
  },
  {
    name: 'PIB India',
    categoryHint: 'POLICY',
    genreHint: 'wallet_policy',
    url: 'https://pib.gov.in/RssMain.aspx?ModId=6&Lang=1&Regid=3',
    photoQualityPriority: 2,
  },

  // --- Pillar 3: Law, Judiciary & Viral Civic Pulse (SC/HC Verdicts, Rights, Scams, Breaking India) ---
  {
    name: 'LiveLaw',
    categoryHint: 'JUDICIARY',
    genreHint: 'law_civic_outrage',
    url: 'https://www.livelaw.in/google_feeds.xml',
    photoQualityPriority: 2,
  },
  {
    name: 'Bar and Bench',
    categoryHint: 'JUDICIARY',
    genreHint: 'law_civic_outrage',
    url: 'https://www.barandbench.com/feed',
    photoQualityPriority: 2,
  },
  {
    name: 'Hindustan Times - India',
    categoryHint: 'BREAKING',
    genreHint: 'law_civic_outrage',
    url: 'https://www.hindustantimes.com/feeds/rss/india-news/rssfeed.xml',
    photoQualityPriority: 1,
  },
  {
    name: 'Firstpost - India',
    categoryHint: 'INDIA',
    genreHint: 'law_civic_outrage',
    url: 'https://www.firstpost.com/commonfeeds/v1/mfp/rss/india.xml',
    photoQualityPriority: 1,
  },
  {
    name: 'NDTV - India',
    categoryHint: 'BREAKING',
    genreHint: 'law_civic_outrage',
    url: 'https://feeds.feedburner.com/ndtvnews-india-news',
    photoQualityPriority: 1,
  },
  {
    name: 'Times of India - India',
    categoryHint: 'INDIA',
    genreHint: 'law_civic_outrage',
    url: 'https://timesofindia.indiatimes.com/rssfeeds/-2128936835.cms',
    photoQualityPriority: 2,
  },
  {
    name: 'India Today - Nation',
    categoryHint: 'INDIA',
    genreHint: 'law_civic_outrage',
    url: 'https://www.indiatoday.in/rss/1206514',
    photoQualityPriority: 2,
  },

  // --- Pillar 4: Tech, AI, ISRO & Indian Startups ---
  {
    name: 'LiveMint - Technology',
    categoryHint: 'TECH',
    genreHint: 'tech_isro_future',
    url: 'https://www.livemint.com/rss/technology',
    photoQualityPriority: 2,
  },
  {
    name: 'The Hindu - Sci-Tech',
    categoryHint: 'SCIENCE',
    genreHint: 'tech_isro_future',
    url: 'https://www.thehindu.com/sci-tech/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'Inc42',
    categoryHint: 'STARTUPS',
    genreHint: 'tech_isro_future',
    url: 'https://inc42.com/feed/',
    photoQualityPriority: 2,
  },

  // --- Pillar 5: Indian Sporting Pride (Cricket, Chess, Olympics, Hockey, Athletics — NO F1) ---
  {
    name: 'The Hindu - Sport',
    categoryHint: 'SPORTS',
    genreHint: 'india_sports_pride',
    url: 'https://www.thehindu.com/sport/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'Indian Express - Sports',
    categoryHint: 'SPORTS',
    genreHint: 'india_sports_pride',
    url: 'https://indianexpress.com/section/sports/feed/',
    photoQualityPriority: 1,
  },
  {
    name: 'NDTV - Sports',
    categoryHint: 'SPORTS',
    genreHint: 'india_sports_pride',
    url: 'https://feeds.feedburner.com/ndtvsports-latest',
    photoQualityPriority: 1,
  },

  // --- Pillar 6: Cinema, OTT, Creators & Cultural Debates (high-bar national debates & box-office/fandom waves) ---
  {
    name: 'Indian Express - Entertainment',
    categoryHint: 'CINEMA',
    genreHint: 'culture_cinema_creators',
    url: 'https://indianexpress.com/section/entertainment/feed/',
    photoQualityPriority: 1,
  },
  {
    name: 'Bollywood Hungama',
    categoryHint: 'CINEMA',
    genreHint: 'culture_cinema_creators',
    url: 'https://www.bollywoodhungama.com/rss/news.xml',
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
  enableAutoComment: process.env.ENABLE_AUTO_COMMENT !== 'false',

  // YouTube Shorts Syndication (free YouTube Data API v3: 10,000 units/day = up to 6 Shorts/day)
  enableYoutubeShorts: process.env.ENABLE_YOUTUBE_SHORTS !== 'false',
  ytClientId: cleanSecret(process.env.YT_CLIENT_ID),
  ytClientSecret: cleanSecret(process.env.YT_CLIENT_SECRET),
  ytRefreshToken: cleanSecret(process.env.YT_REFRESH_TOKEN),
  ytPrivacyStatus: (process.env.YT_PRIVACY_STATUS || 'public').toLowerCase(), // public | unlisted | private

  maxArticleAgeHours: Number(process.env.MAX_ARTICLE_AGE_HOURS || 24),
  enableGoogleTrends: process.env.ENABLE_GOOGLE_TRENDS !== 'false',
  maxPostsPerRun: Number(process.env.MAX_POSTS_PER_RUN || 1),
  minViralScore: Number(process.env.MIN_VIRAL_SCORE || 7),
  topicCooldownHours: Number(process.env.TOPIC_COOLDOWN_HOURS || 120),
  minPostIntervalMinutes: Number(process.env.MIN_POST_INTERVAL_MINUTES || 110),
  minBreakingBeforeScheduledMinutes: Number(process.env.MIN_BREAKING_BEFORE_SCHEDULED_MINUTES || 90),
  maxTotalPostsPerDay: Math.max(1, Number(process.env.MAX_TOTAL_POSTS_PER_DAY) || 4),
  maxConsecutiveSameGenre: Math.max(1, Number(process.env.MAX_CONSECUTIVE_SAME_GENRE) || 2),
  // Breaking News Radar settings (zero-Gemini-cost fast watcher)
  breakingMaxAgeMinutes: Number(process.env.BREAKING_MAX_AGE_MINUTES || 90),
  breakingMinOutlets: Math.max(2, Number(process.env.BREAKING_MIN_OUTLETS) || 4),
  breakingMinTrendTraffic: Number(process.env.BREAKING_MIN_TREND_TRAFFIC || 20000),
  maxBreakingPerDay: Math.max(1, Number(process.env.MAX_BREAKING_PER_DAY) || 1),
  minBreakingIntervalMinutes: Number(process.env.MIN_BREAKING_INTERVAL_MINUTES || 180),
  minAnyPostBeforeBreakingMinutes: Number(process.env.MIN_ANY_POST_BEFORE_BREAKING_MINUTES || 90),
  breakingMinViralScore: Number(process.env.BREAKING_MIN_VIRAL_SCORE || 8),
  breakingPostFormat: (process.env.BREAKING_POST_FORMAT || 'reel').toLowerCase(), // reel | image | carousel
  breakingRequireSensitiveReview: process.env.BREAKING_REQUIRE_SENSITIVE_REVIEW === 'true',
  enableVisionQa: process.env.ENABLE_VISION_QA !== 'false',
  postFormat: (process.env.POST_FORMAT || 'reel').toLowerCase(), // reel | auto | carousel | image
  postLanguage: (process.env.POST_LANGUAGE || 'auto').toLowerCase(), // auto (alternates standalone en/hi) | en | hi
  carouselUnlockFollowers: Number(process.env.CAROUSEL_UNLOCK_FOLLOWERS || 3000),
  maxConsecutiveCarousels: Math.max(1, Number(process.env.MAX_CONSECUTIVE_CAROUSELS) || 1),
  maxConsecutiveReels: Math.max(1, Number(process.env.MAX_CONSECUTIVE_REELS) || 999),
  reelDurationSec: Number(process.env.REEL_DURATION_SEC || 12),
  enableReelVoiceover: process.env.ENABLE_REEL_VOICEOVER !== 'false',
  reelVoiceProvider: (process.env.REEL_VOICE_PROVIDER || 'auto').toLowerCase(), // auto (gemini -> edge fallback) | gemini | edge
  reelHindiVoiceProvider: (process.env.REEL_HINDI_VOICE_PROVIDER || '').toLowerCase(), // optional override for Hindi Reels: gemini | edge | auto
  geminiTtsModel: cleanSecret(process.env.GEMINI_TTS_MODEL) || 'gemini-3.8-flash-tts',
  geminiTtsVoice: cleanSecret(process.env.GEMINI_TTS_VOICE) || 'Aoede',
  geminiTtsHindiVoice:
    cleanSecret(process.env.GEMINI_TTS_HINDI_VOICE) ||
    cleanSecret(process.env.GEMINI_TTS_VOICE) ||
    'Aoede',
  edgeTtsVoice: cleanSecret(process.env.EDGE_TTS_VOICE) || 'en-IN-NeerjaExpressiveNeural',
  edgeTtsHindiVoice: cleanSecret(process.env.EDGE_TTS_HINDI_VOICE) || 'hi-IN-SwaraNeural',
  edgeTtsRate: cleanSecret(process.env.EDGE_TTS_RATE) || '+10%',
};

export function requireEnv(keys) {
  const missing = keys.filter((key) => !process.env[key] || !process.env[key].trim());
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. Copy .env.example to .env and fill them in.`
    );
  }
}
