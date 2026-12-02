import Parser from 'rss-parser';
import * as cheerio from 'cheerio';
import sharp from 'sharp';
import { RSS_FEEDS, config } from './config.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const parser = new Parser({
  timeout: 15000,
  headers: {
    'User-Agent': USER_AGENT,
    Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
  },
  customFields: {
    item: [
      ['media:content', 'mediaContent', { keepArray: true }],
      ['media:thumbnail', 'mediaThumbnail', { keepArray: true }],
      ['content:encoded', 'contentEncoded'],
    ],
  },
});

const BLOCKED_IMAGE_PATTERNS = [
  /news\.google\.com/i,
  /googleusercontent\.com\/.*(favicon|logo|icon)/i,
  /default[-_]?image/i,
  /placeholder/i,
  /logo\.(png|jpg|jpeg|svg|webp)/i,
  /\.svg(\?|$)/i,
  /1x1/i,
  /pixel/i,
];

function isValidCandidateImageUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  return !BLOCKED_IMAGE_PATTERNS.some((re) => re.test(trimmed));
}

function cleanText(raw = '') {
  return String(raw)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function extractRssImage(item) {
  const candidates = [];

  if (Array.isArray(item.mediaContent)) {
    for (const m of item.mediaContent) {
      const url = m?.$?.url || m?.url;
      if (url) candidates.push(url);
    }
  }
  if (item.enclosure?.url) {
    candidates.push(item.enclosure.url);
  }
  if (Array.isArray(item.mediaThumbnail)) {
    for (const m of item.mediaThumbnail) {
      const url = m?.$?.url || m?.url;
      if (url) candidates.push(url);
    }
  }

  // Fallback: check <img> tag inside description/contentEncoded
  const htmlChunk = item.contentEncoded || item.content || '';
  if (htmlChunk && htmlChunk.includes('<img')) {
    const $ = cheerio.load(htmlChunk);
    const imgSrc = $('img').first().attr('src');
    if (imgSrc) candidates.push(imgSrc);
  }

  return candidates.find(isValidCandidateImageUrl) || null;
}

/**
 * Fetches an article page to extract high-resolution og:image / twitter:image
 * and clean paragraph context for grounded AI summarization.
 */
async function enrichFromArticlePage(articleUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    const res = await fetch(articleUrl, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-IN,en;q=0.9',
      },
    });

    if (!res.ok) return { resolvedUrl: articleUrl, imageUrl: null, excerpt: '' };

    const finalUrl = res.url || articleUrl;
    const html = await res.text();
    const $ = cheerio.load(html);

    const metaImageCandidates = [
      $('meta[property="og:image:secure_url"]').attr('content'),
      $('meta[property="og:image"]').attr('content'),
      $('meta[name="twitter:image"]').attr('content'),
      $('meta[name="twitter:image:src"]').attr('content'),
      $('link[rel="image_src"]').attr('href'),
    ];

    // Also inspect JSON-LD structured data for NewsArticle image
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const json = JSON.parse($(el).text());
        const items = Array.isArray(json) ? json : [json];
        for (const entry of items) {
          const img = entry?.image;
          if (typeof img === 'string') metaImageCandidates.push(img);
          else if (Array.isArray(img) && typeof img[0] === 'string') metaImageCandidates.push(img[0]);
          else if (Array.isArray(img) && img[0]?.url) metaImageCandidates.push(img[0].url);
          else if (img?.url) metaImageCandidates.push(img.url);
        }
      } catch {
        // Ignore malformed JSON-LD blocks
      }
    });

    let imageUrl = null;
    for (const rawCandidate of metaImageCandidates) {
      if (!rawCandidate) continue;
      try {
        const absUrl = new URL(rawCandidate.trim(), finalUrl).href;
        if (isValidCandidateImageUrl(absUrl)) {
          imageUrl = absUrl;
          break;
        }
      } catch {
        // Ignore invalid URLs
      }
    }

    const ogDescription = cleanText(
      $('meta[property="og:description"]').attr('content') ||
        $('meta[name="description"]').attr('content') ||
        ''
    );

    const paragraphs = [];
    const seenParagraphs = new Set();
    const boilerplateRe =
      /^(subscribe|sign up|read more|also read|published\s*-|updated\s*-|follow us|download the|click here|advertisement|copyright)/i;

    $('article p, main p, .articlebodycontent p, .story-element-text p, p').each((_, el) => {
      const text = cleanText($(el).text());
      if (
        text.length >= 55 &&
        !boilerplateRe.test(text) &&
        !seenParagraphs.has(text) &&
        paragraphs.length < 9
      ) {
        seenParagraphs.add(text);
        paragraphs.push(text);
      }
    });

    const excerpt = [ogDescription, ...paragraphs].filter(Boolean).join('\n\n').slice(0, 3600);

    return { resolvedUrl: finalUrl, imageUrl, excerpt };
  } catch {
    return { resolvedUrl: articleUrl, imageUrl: null, excerpt: '' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifies an image URL is downloadable and meets minimum resolution for crisp 1080x1350 rendering.
 */
async function verifyHighResImage(imageUrl) {
  if (!isValidCandidateImageUrl(imageUrl)) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(imageUrl, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        Referer: new URL(imageUrl).origin + '/',
      },
    });
    if (!res.ok) return false;
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('image/')) return false;

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 10_000) return false;

    const meta = await sharp(buf).metadata();
    return Boolean(meta.width && meta.height && meta.width >= 500 && meta.height >= 300);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function isPrimarilyEnglish(text) {
  const letters = String(text || '').replace(/[^a-zA-Z\u0900-\u097F\u0980-\u0D7F]/g, '');
  if (!letters.length) return false;
  const latin = letters.replace(/[^a-zA-Z]/g, '').length;
  return latin / letters.length >= 0.7;
}

/**
 * Fetches latest Indian national/policy/economy news articles across configured RSS feeds.
 */
export async function fetchLatestNews({ maxAgeHours = config.maxArticleAgeHours } = {}) {
  const cutoffMs = Date.now() - maxAgeHours * 60 * 60 * 1000;
  const fallbackNoDateMs = Date.now() - 12 * 60 * 60 * 1000;

  const feedResults = await Promise.allSettled(
    RSS_FEEDS.map(async (feed) => {
      const parsed = await parser.parseURL(feed.url);
      return (parsed.items || []).slice(0, 12).map((item) => {
        const rawDate = item.isoDate || item.pubDate;
        const parsedTime = rawDate ? Date.parse(rawDate) : Number.NaN;
        const rssImage = extractRssImage(item);
        return {
          title: cleanText(item.title || ''),
          summary: cleanText(item.contentSnippet || item.content || item.summary || ''),
          link: (item.link || '').trim(),
          source: feed.name,
          categoryHint: feed.categoryHint,
          pubTimestamp: Number.isNaN(parsedTime) ? fallbackNoDateMs : parsedTime,
          rssImage,
        };
      });
    })
  );

  const rawArticles = [];
  for (let i = 0; i < feedResults.length; i++) {
    const result = feedResults[i];
    if (result.status === 'fulfilled') {
      rawArticles.push(...result.value);
    } else {
      console.warn(`[newsFetcher] Feed failed (${RSS_FEEDS[i].name}): ${result.reason?.message || result.reason}`);
    }
  }

  // Filter valid, fresh, English articles and sort newest first
  const freshArticles = rawArticles
    .filter((a) => a.title && a.link && isPrimarilyEnglish(a.title) && a.pubTimestamp >= cutoffMs)
    .sort((a, b) => b.pubTimestamp - a.pubTimestamp);

  console.log(`[newsFetcher] Collected ${freshArticles.length} fresh English articles across ${RSS_FEEDS.length} feeds.`);
  return freshArticles;
}

/**
 * Resolves a high-resolution image and fuller factual excerpt for a candidate article.
 * Returns null if no acceptable high-resolution image can be obtained.
 */
export async function hydrateArticleMedia(article) {
  const enriched = await enrichFromArticlePage(article.link);
  const candidateImages = [enriched.imageUrl, article.rssImage].filter(Boolean);

  let verifiedImage = null;
  for (const imgUrl of candidateImages) {
    if (await verifyHighResImage(imgUrl)) {
      verifiedImage = imgUrl;
      break;
    }
  }

  if (!verifiedImage) {
    return null;
  }

  return {
    ...article,
    link: enriched.resolvedUrl || article.link,
    imageUrl: verifiedImage,
    summary: enriched.excerpt && enriched.excerpt.length > article.summary.length
      ? enriched.excerpt
      : article.summary,
  };
}
