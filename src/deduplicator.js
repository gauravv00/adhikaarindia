import fs from 'node:fs/promises';
import { config } from './config.js';

const TRACKING_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'oc',
  'ref',
  'source',
];

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from',
  'and', 'or', 'is', 'are', 'was', 'were', 'be', 'as', 'it', 'its', 'that',
  'this', 'over', 'after', 'into', 'new', 'says', 'say', 'will', 'has', 'have',
  'not', 'out', 'all', 'but', 'how', 'why', 'what', 'who', 'when', 'where',
]);

// Generic high-frequency Indian news terms & common 7+ char words excluded from topic-cooldown matching
const GENERIC_NEWS_WORDS = new Set([
  ...STOP_WORDS,
  'india', 'indian', 'govt', 'government', 'centre', 'central', 'union', 'state', 'states',
  'minister', 'chief', 'prime', 'modi', 'supreme', 'court', 'high', 'police', 'officials',
  'report', 'reports', 'today', 'live', 'updates', 'update', 'news', 'breaking', 'amid',
  'against', 'under', 'between', 'during', 'before', 'about', 'their', 'there', 'could',
  'would', 'should', 'bill', 'bills', 'session', 'parliament', 'lok', 'sabha', 'rajya',
  'national', 'public', 'people', 'million', 'billion', 'crore', 'lakh', 'percent', 'year', 'years',
  'day', 'days', 'month', 'december', 'november', 'january', 'case', 'probe', 'order',
  'delhi', 'mumbai', 'kerala', 'maharashtra', 'andhra', 'pradesh', 'tamil', 'nadu',
  'bengaluru', 'hyderabad', 'chennai', 'kolkata', 'explainer', 'explained', 'watch',
  // Common 7+ letter generic stems prevented from firing false single-word entity anchors
  'announced', 'announces', 'approved', 'approves', 'launches', 'launched', 'company',
  'country', 'workers', 'service', 'services', 'digital', 'banking', 'payment', 'payments',
  'markets', 'trading', 'economy', 'foreign', 'leaders', 'meeting', 'warning', 'changes',
  'decision', 'justice', 'hearing', 'verdict', 'citizens', 'account', 'accounts', 'general',
  'special', 'planned', 'largest', 'biggest', 'highest', 'records', 'victory', 'matches',
  'history', 'culture', 'release', 'popular', 'support', 'control', 'security', 'defense',
  'defence', 'railway', 'railways', 'airline', 'airlines', 'airport', 'flights', 'schools',
  'college', 'student', 'students', 'doctors', 'medical', 'weather', 'climate', 'charges',
  'accused', 'victims', 'protest', 'strikes', 'factory', 'project', 'startup', 'startups',
  'founder', 'network', 'feature', 'version', 'channel', 'content', 'creator', 'creators',
  'global', 'world', 'major', 'policy', 'rules', 'system', 'sector', 'market', 'growth',
]);

export function normalizeUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    for (const param of TRACKING_PARAMS) {
      parsed.searchParams.delete(param);
    }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = parsed.pathname.replace(/\/+$/, '');
    const search = parsed.searchParams.toString();
    return `${host}${pathname}${search ? `?${search}` : ''}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

export function normalizeTopicKey(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function tokenizeTopicKey(key) {
  return new Set(
    normalizeTopicKey(key)
      .split('-')
      .filter((tok) => tok.length >= 2 && !GENERIC_NEWS_WORDS.has(tok))
  );
}

function getCurrentIstHour(date = new Date()) {
  const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
  return new Date(istMs).getUTCHours();
}

function tokenizeTitle(text, stopSet = STOP_WORDS) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length > 2 && !stopSet.has(word))
  );
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function sharedDistinctiveTokens(setA, setB) {
  const shared = [];
  for (const token of setA) {
    if (setB.has(token)) shared.push(token);
  }
  return shared;
}

export async function loadPostedStore(filePath = config.postedFile) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return { posted: parsed };
    }
    if (parsed && Array.isArray(parsed.posted)) {
      return parsed;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[deduplicator] Could not read ${filePath}, starting fresh:`, err.message);
    }
  }
  return { posted: [] };
}

export async function savePostedStore(store, filePath = config.postedFile) {
  // Retain the latest 500 records so posted.json stays compact in Git
  const trimmed = {
    posted: (store.posted || []).slice(-500),
  };
  await fs.writeFile(filePath, JSON.stringify(trimmed, null, 2) + '\n', 'utf8');
}

/**
 * Returns entries posted within the topic cooldown window (default 24h)
 * so the AI viral selector avoids picking repeat angles of the same story.
 */
export function getRecentTopics(store, cooldownHours = config.topicCooldownHours) {
  const cutoffMs = Date.now() - cooldownHours * 60 * 60 * 1000;
  return (store?.posted || [])
    .filter((entry) => {
      const ts = entry.postedAt ? Date.parse(entry.postedAt) : 0;
      return ts >= cutoffMs;
    })
    .map((entry) => ({
      title: entry.title || entry.headline || '',
      headline: entry.headline || '',
      topicKey: entry.topicKey || '',
      postedAt: entry.postedAt,
    }));
}

/**
 * Returns the format ('carousel' | 'reel' | 'image' | null) of the most recently published post.
 */
export function getLastPublishedFormat(store) {
  const recent = getRecentPublishedFormats(store, 1);
  return recent.length > 0 ? recent[0] : null;
}

/**
 * Returns the formats of the last N published posts (most recent last)
 * so smart format selection can enforce consecutive streak guardrails.
 */
export function getRecentPublishedFormats(store, limit = 3) {
  const entries = store?.posted || [];
  const formats = [];
  for (let i = entries.length - 1; i >= 0 && formats.length < limit; i--) {
    if (entries[i].status === 'published' || !entries[i].status) {
      formats.push(entries[i].format || 'image');
    }
  }
  return formats.reverse();
}

/**
 * Returns the genres of the last N published posts (most recent last)
 * so the editorial selector enforces pillar diversity and never spams one niche.
 */
export function getRecentPublishedGenres(store, limit = 6) {
  const entries = store?.posted || [];
  const genres = [];
  for (let i = entries.length - 1; i >= 0 && genres.length < limit; i--) {
    if (entries[i].status === 'published' || !entries[i].status) {
      if (entries[i].genre) {
        genres.push(entries[i].genre);
      }
    }
  }
  return genres.reverse();
}

/**
 * Returns the languages ('en' | 'hi') of the last N published posts (most recent last)
 * so auto dual-language mode cleanly alternates standalone English and Hindi/Hinglish posts.
 */
export function getRecentPublishedLanguages(store, limit = 6) {
  const entries = store?.posted || [];
  const langs = [];
  for (let i = entries.length - 1; i >= 0 && langs.length < limit; i--) {
    if (entries[i].status === 'published' || !entries[i].status) {
      langs.push(entries[i].language === 'hi' ? 'hi' : 'en');
    }
  }
  return langs.reverse();
}

/**
 * Returns minutes elapsed since the most recent published post (or Infinity if none).
 * Pass `{ excludeBreaking: true }` to measure spacing between regular scheduled posts
 * without letting a Breaking Radar alert block the next scheduled Reel/Carousel.
 */
export function getMinutesSinceLastPublish(store, { excludeBreaking = false } = {}) {
  const entries = store?.posted || [];
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].status === 'published' || !entries[i].status) {
      if (excludeBreaking && entries[i].isBreaking) continue;
      const ts = entries[i].postedAt ? Date.parse(entries[i].postedAt) : 0;
      if (ts > 0) {
        return (Date.now() - ts) / (1000 * 60);
      }
    }
  }
  return Infinity;
}

/**
 * Returns total published posts (scheduled + breaking) within the last `windowHours` (default 24h)
 * so total daily output never exceeds MAX_TOTAL_POSTS_PER_DAY.
 */
export function getPublishCountInWindow(store, windowHours = 24) {
  const cutoffMs = Date.now() - windowHours * 60 * 60 * 1000;
  let count = 0;
  for (const entry of store?.posted || []) {
    if (entry.status && entry.status !== 'published') continue;
    const ts = entry.postedAt ? Date.parse(entry.postedAt) : 0;
    if (ts >= cutoffMs) count++;
  }
  return count;
}

/**
 * Returns stats on recent breaking news posts (count in last 24h & minutes since last breaking post)
 * so the automated Breaking Radar stays ultra-high-signal and never spams followers.
 */
export function getBreakingPublishStats(store, windowHours = 24) {
  const cutoffMs = Date.now() - windowHours * 60 * 60 * 1000;
  const entries = store?.posted || [];
  let countInWindow = 0;
  let lastBreakingTs = 0;

  for (const entry of entries) {
    if (!entry.isBreaking) continue;
    if (entry.status && entry.status !== 'published') continue;
    const ts = entry.postedAt ? Date.parse(entry.postedAt) : 0;
    if (ts >= cutoffMs) countInWindow++;
    if (ts > lastBreakingTs) lastBreakingTs = ts;
  }

  return {
    countInWindow,
    minutesSinceLastBreaking: lastBreakingTs > 0 ? (Date.now() - lastBreakingTs) / (1000 * 60) : Infinity,
  };
}

export function isDuplicateArticle(
  article,
  store,
  { topicCooldownHours = config.topicCooldownHours } = {}
) {
  const entries = store?.posted || [];
  const normUrl = normalizeUrl(article.link);
  const candidateTokens = tokenizeTitle(article.title, STOP_WORDS);
  const candidateTopicTokens = tokenizeTitle(article.title, GENERIC_NEWS_WORDS);
  const candidateTopicKey = normalizeTopicKey(article.topicKey);
  const cooldownCutoffMs = Date.now() - topicCooldownHours * 60 * 60 * 1000;

  for (const entry of entries) {
    if (normUrl && (entry.normalizedUrl === normUrl || normalizeUrl(entry.url) === normUrl)) {
      return { duplicate: true, reason: 'exact URL match' };
    }

    const entryText = `${entry.title || ''} ${entry.headline || ''}`.trim();
    const entryTokens = tokenizeTitle(entry.title || entry.headline, STOP_WORDS);
    const similarity = jaccardSimilarity(candidateTokens, entryTokens);
    if (similarity >= 0.55) {
      return {
        duplicate: true,
        reason: `similar story (${Math.round(similarity * 100)}% overlap with "${entry.title || entry.headline}")`,
      };
    }

    // Topic cooldown check for recently covered stories (default 120h = 5 days)
    // Prevents multi-day spam loops on developing bills/rules (e.g., Delimitation, SIM-binding)
    const entryTs = entry.postedAt ? Date.parse(entry.postedAt) : 0;
    if (entryTs >= cooldownCutoffMs) {
      const entryTopicKey = normalizeTopicKey(entry.topicKey);
      if (candidateTopicKey && entryTopicKey) {
        if (candidateTopicKey === entryTopicKey) {
          return {
            duplicate: true,
            reason: `topic cooldown (${topicCooldownHours}h) on "${entryTopicKey}"`,
          };
        }
        const sharedKeyTokens = sharedDistinctiveTokens(
          tokenizeTopicKey(candidateTopicKey),
          tokenizeTopicKey(entryTopicKey)
        );
        if (sharedKeyTokens.length >= 2) {
          return {
            duplicate: true,
            reason: `topicKey overlap (${sharedKeyTokens.join(', ')}) within ${topicCooldownHours}h`,
          };
        }
      }

      if (similarity >= 0.32) {
        return {
          duplicate: true,
          reason: `recent topic overlap (${Math.round(similarity * 100)}% with "${entry.headline || entry.title}")`,
        };
      }

      const entryTopicTokens = tokenizeTitle(entryText, GENERIC_NEWS_WORDS);
      const shared = sharedDistinctiveTokens(candidateTopicTokens, entryTopicTokens);
      const hasUniqueAnchor = shared.some((tok) => tok.length >= 7);
      if (shared.length >= 2 || hasUniqueAnchor) {
        return {
          duplicate: true,
          reason: `recent topic cooldown (${shared.slice(0, 3).join(', ')})`,
        };
      }
    }
  }

  return { duplicate: false };
}

export async function recordArticle(store, record, filePath = config.postedFile) {
  const now = new Date();
  const publishHourIst = Number.isInteger(record.publishHourIst)
    ? record.publishHourIst
    : getCurrentIstHour(now);

  store.posted.push({
    url: record.url,
    normalizedUrl: normalizeUrl(record.url),
    title: record.title || '',
    headline: record.headline || '',
    source: record.source || '',
    format: record.format || 'image',
    language: record.language === 'hi' ? 'hi' : 'en',
    ...(record.engineVersion ? { engineVersion: record.engineVersion } : {}),
    ...(record.genre ? { genre: record.genre } : {}),
    ...(record.seriesFranchise ? { seriesFranchise: record.seriesFranchise } : {}),
    ...(record.hookArchetype ? { hookArchetype: record.hookArchetype } : {}),
    ...(record.visualTemplate ? { visualTemplate: record.visualTemplate } : {}),
    ...(record.triggerType ? { triggerType: record.triggerType } : {}),
    ...(Number.isFinite(Number(record.viralScore)) ? { viralScore: Number(record.viralScore) } : {}),
    ...(Number.isFinite(Number(record.reelDurationSec)) && Number(record.reelDurationSec) > 0
      ? { reelDurationSec: Number(record.reelDurationSec) }
      : {}),
    ...(Number.isFinite(Number(record.distinctPhotoCount)) && Number(record.distinctPhotoCount) > 0
      ? { distinctPhotoCount: Number(record.distinctPhotoCount) }
      : {}),
    ...(record.voiceoverProvider ? { voiceoverProvider: record.voiceoverProvider } : {}),
    ...(record.voiceoverModel ? { voiceoverModel: record.voiceoverModel } : {}),
    ...(record.voiceoverVoice ? { voiceoverVoice: record.voiceoverVoice } : {}),
    ...(typeof record.hasActionableChecklist === 'boolean'
      ? { hasActionableChecklist: record.hasActionableChecklist }
      : {}),
    ...(record.formatReason ? { formatReason: record.formatReason } : {}),
    ...(record.isBreaking ? { isBreaking: true } : {}),
    ...(Number.isFinite(Number(record.waveOutlets)) && Number(record.waveOutlets) >= 2
      ? { waveOutlets: Number(record.waveOutlets) }
      : {}),
    publishHourIst,
    topicKey: normalizeTopicKey(record.topicKey),
    status: record.status || 'published',
    instagramMediaId: record.instagramMediaId || null,
    ...(record.openingCommentId ? { openingCommentId: record.openingCommentId } : {}),
    ...(record.youtubeVideoId ? { youtubeVideoId: record.youtubeVideoId } : {}),
    ...(record.youtubeUrl ? { youtubeUrl: record.youtubeUrl } : {}),
    postedAt: now.toISOString(),
  });
  await savePostedStore(store, filePath);
}
