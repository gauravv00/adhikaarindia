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

function tokenizeTitle(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length > 2 && !STOP_WORDS.has(word))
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

export function isDuplicateArticle(article, store) {
  const entries = store?.posted || [];
  const normUrl = normalizeUrl(article.link);
  const candidateTokens = tokenizeTitle(article.title);

  for (const entry of entries) {
    if (normUrl && (entry.normalizedUrl === normUrl || normalizeUrl(entry.url) === normUrl)) {
      return { duplicate: true, reason: 'exact URL match' };
    }

    const entryTokens = tokenizeTitle(entry.title || entry.headline);
    const similarity = jaccardSimilarity(candidateTokens, entryTokens);
    if (similarity >= 0.55) {
      return {
        duplicate: true,
        reason: `similar story (${Math.round(similarity * 100)}% overlap with "${entry.title || entry.headline}")`,
      };
    }
  }

  return { duplicate: false };
}

export async function recordArticle(store, record, filePath = config.postedFile) {
  store.posted.push({
    url: record.url,
    normalizedUrl: normalizeUrl(record.url),
    title: record.title || '',
    headline: record.headline || '',
    source: record.source || '',
    status: record.status || 'published',
    instagramMediaId: record.instagramMediaId || null,
    postedAt: new Date().toISOString(),
  });
  await savePostedStore(store, filePath);
}
