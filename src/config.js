import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

export const RSS_FEEDS = [
  {
    name: 'The Hindu - National',
    categoryHint: 'NATIONAL',
    url: 'https://www.thehindu.com/news/national/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'The Hindu - Economy',
    categoryHint: 'ECONOMY',
    url: 'https://www.thehindu.com/business/Economy/feeder/default.rss',
    photoQualityPriority: 1,
  },
  {
    name: 'Indian Express - India',
    categoryHint: 'NATIONAL',
    url: 'https://indianexpress.com/section/india/feed/',
    photoQualityPriority: 1,
  },
  {
    name: 'Indian Express - Business',
    categoryHint: 'ECONOMY',
    url: 'https://indianexpress.com/section/business/feed/',
    photoQualityPriority: 1,
  },
  {
    name: 'LiveMint - News',
    categoryHint: 'NEWS UPDATE',
    url: 'https://www.livemint.com/rss/news',
    photoQualityPriority: 2,
  },
  {
    name: 'LiveMint - Economy',
    categoryHint: 'ECONOMY',
    url: 'https://www.livemint.com/rss/economy',
    photoQualityPriority: 2,
  },
  {
    name: 'PIB India',
    categoryHint: 'POLICY',
    url: 'https://pib.gov.in/RssMain.aspx?ModId=6&Lang=1&Regid=3',
    photoQualityPriority: 2,
  },
  {
    name: 'Google News India - National',
    categoryHint: 'NATIONAL',
    url: 'https://news.google.com/rss/headlines/section/topic/NATION.en_in/India?hl=en-IN&gl=IN&ceid=IN:en',
    photoQualityPriority: 3,
  },
  {
    name: 'Google News India - Business',
    categoryHint: 'ECONOMY',
    url: 'https://news.google.com/rss/headlines/section/topic/BUSINESS.en_in/Business?hl=en-IN&gl=IN&ceid=IN:en',
    photoQualityPriority: 3,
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
  reelDurationSec: Number(process.env.REEL_DURATION_SEC || 10),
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
