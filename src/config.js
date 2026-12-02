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
  },
  {
    name: 'The Hindu - Economy',
    categoryHint: 'ECONOMY',
    url: 'https://www.thehindu.com/business/Economy/feeder/default.rss',
  },
  {
    name: 'LiveMint - News',
    categoryHint: 'NEWS UPDATE',
    url: 'https://www.livemint.com/rss/news',
  },
  {
    name: 'LiveMint - Economy',
    categoryHint: 'ECONOMY',
    url: 'https://www.livemint.com/rss/economy',
  },
  {
    name: 'PIB India',
    categoryHint: 'POLICY',
    url: 'https://pib.gov.in/RssMain.aspx?ModId=6&Lang=1&Regid=3',
  },
  {
    name: 'Google News India - National',
    categoryHint: 'NATIONAL',
    url: 'https://news.google.com/rss/headlines/section/topic/NATION.en_in/India?hl=en-IN&gl=IN&ceid=IN:en',
  },
  {
    name: 'Google News India - Business',
    categoryHint: 'ECONOMY',
    url: 'https://news.google.com/rss/headlines/section/topic/BUSINESS.en_in/Business?hl=en-IN&gl=IN&ceid=IN:en',
  },
];

export const config = {
  rootDir: ROOT_DIR,
  outputDir: path.join(ROOT_DIR, 'output'),
  postedFile: path.join(ROOT_DIR, 'posted.json'),

  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',

  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramChatId: process.env.TELEGRAM_CHAT_ID || '',
  telegramApprovalTimeoutMs: Number(process.env.TELEGRAM_APPROVAL_TIMEOUT_MS || 15 * 60 * 1000),

  cloudinaryUrl: process.env.CLOUDINARY_URL || '',
  cloudinaryFolder: process.env.CLOUDINARY_FOLDER || 'adhikar-news-bot',

  igUserId: process.env.IG_USER_ID || '',
  igAccessToken: process.env.IG_ACCESS_TOKEN || '',
  igGraphVersion: process.env.IG_GRAPH_VERSION || 'v21.0',

  maxArticleAgeHours: Number(process.env.MAX_ARTICLE_AGE_HOURS || 48),
  maxPostsPerRun: Number(process.env.MAX_POSTS_PER_RUN || 1),
};

export function requireEnv(keys) {
  const missing = keys.filter((key) => !process.env[key] || !process.env[key].trim());
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. Copy .env.example to .env and fill them in.`
    );
  }
}
