import Parser from 'rss-parser';
import * as cheerio from 'cheerio';
import sharp from 'sharp';
import { RSS_FEEDS, config } from './config.js';
import { assessImageCleanliness } from './aiFormatter.js';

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
  /sprite/i,
  /avatar/i,
  /author[-_]/i,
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

function extractRssImages(item) {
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

  const htmlChunk = item.contentEncoded || item.content || '';
  if (htmlChunk && htmlChunk.includes('<img')) {
    const $ = cheerio.load(htmlChunk);
    $('img').each((_, el) => {
      const imgSrc = $(el).attr('src') || $(el).attr('data-src');
      if (imgSrc) candidates.push(imgSrc);
    });
  }

  return [...new Set(candidates.filter(isValidCandidateImageUrl))];
}

function resolveUniqueAbsoluteUrls(rawList, baseUrl) {
  const out = [];
  const seen = new Set();
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      const absUrl = new URL(raw.trim(), baseUrl).href;
      if (isValidCandidateImageUrl(absUrl) && !seen.has(absUrl)) {
        seen.add(absUrl);
        out.push(absUrl);
      }
    } catch {
      // Ignore invalid URLs
    }
  }
  return out;
}

/**
 * Fetches an article page to extract multiple high-resolution candidate photos
 * (og:image, JSON-LD, and clean in-article <figure>/<img> photos) plus fuller paragraph context.
 */
async function enrichFromArticlePage(articleUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14000);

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

    if (!res.ok) return { resolvedUrl: articleUrl, imageCandidates: [], excerpt: '' };

    const finalUrl = res.url || articleUrl;
    const html = await res.text();
    const $ = cheerio.load(html);

    const rawCandidates = [
      $('meta[property="og:image:secure_url"]').attr('content'),
      $('meta[property="og:image"]').attr('content'),
      $('meta[name="twitter:image"]').attr('content'),
      $('meta[name="twitter:image:src"]').attr('content'),
      $('link[rel="image_src"]').attr('href'),
    ];

    // Inspect JSON-LD NewsArticle images
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const json = JSON.parse($(el).text());
        const items = Array.isArray(json) ? json : [json];
        for (const entry of items) {
          const img = entry?.image;
          if (typeof img === 'string') rawCandidates.push(img);
          else if (Array.isArray(img)) {
            for (const sub of img.slice(0, 3)) {
              if (typeof sub === 'string') rawCandidates.push(sub);
              else if (sub?.url) rawCandidates.push(sub.url);
            }
          } else if (img?.url) {
            rawCandidates.push(img.url);
          }
        }
      } catch {
        // Ignore malformed JSON-LD
      }
    });

    // Also harvest clean in-article photos (great fallback when og:image has baked-in headline text!)
    $('article figure img, article img, .story-element-image img, .custom-caption img, main figure img').each((_, el) => {
      const src =
        $(el).attr('data-src') ||
        $(el).attr('data-lazy-src') ||
        $(el).attr('src');
      if (src) rawCandidates.push(src);
    });

    const imageCandidates = resolveUniqueAbsoluteUrls(rawCandidates, finalUrl);

    const ogDescription = cleanText(
      $('meta[property="og:description"]').attr('content') ||
        $('meta[name="description"]').attr('content') ||
        ''
    );

    const paragraphs = [];
    const seenParagraphs = new Set();
    const boilerplateRe =
      /^(subscribe|sign up|read more|also read|published\s*-|updated\s*-|follow us|download the|click here|advertisement|copyright|catch all the)/i;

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

    const excerpt = [ogDescription, ...paragraphs].filter(Boolean).join('\n\n').slice(0, 3800);

    return { resolvedUrl: finalUrl, imageCandidates, excerpt };
  } catch {
    return { resolvedUrl: articleUrl, imageCandidates: [], excerpt: '' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Downloads and verifies a high-resolution image, returning its cached buffer & dataUri
 * so downstream Vision QA and Playwright rendering never need a second fragile HTTP fetch.
 */
async function downloadAndVerifyHighResImage(imageUrl) {
  if (!isValidCandidateImageUrl(imageUrl)) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14000);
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
    if (!res.ok) return null;
    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!contentType.startsWith('image/')) return null;

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 12_000) return null;

    const meta = await sharp(buf).metadata();
    if (!meta.width || !meta.height || meta.width < 520 || meta.height < 320) {
      return null;
    }

    // Normalize to clean high-quality JPEG buffer so Chromium & FFmpeg always handle WebP/AVIF/CMYK cleanly
    const normalizedJpeg = await sharp(buf)
      .rotate()
      .jpeg({ quality: 92, mozjpeg: true })
      .toBuffer();

    return {
      url: imageUrl,
      buffer: normalizedJpeg,
      mimeType: 'image/jpeg',
      dataUri: `data:image/jpeg;base64,${normalizedJpeg.toString('base64')}`,
      width: meta.width,
      height: meta.height,
    };
  } catch {
    return null;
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
        const rssImages = extractRssImages(item);
        return {
          title: cleanText(item.title || ''),
          summary: cleanText(item.contentSnippet || item.content || item.summary || ''),
          link: (item.link || '').trim(),
          source: feed.name,
          categoryHint: feed.categoryHint,
          genreHint: feed.genreHint || null,
          photoQualityPriority: feed.photoQualityPriority || 2,
          pubTimestamp: Number.isNaN(parsedTime) ? fallbackNoDateMs : parsedTime,
          rssImage: rssImages[0] || null,
          rssImages,
        };
      });
    })
  );

  const rawArticles = [];
  let succeededFeeds = 0;
  for (let i = 0; i < feedResults.length; i++) {
    const result = feedResults[i];
    if (result.status === 'fulfilled') {
      succeededFeeds++;
      rawArticles.push(...result.value);
    } else {
      const reasonMsg = result.reason?.message || String(result.reason);
      // Google News often returns 429 on shared cloud runner IPs; log cleanly as non-fatal
      console.warn(`[newsFetcher] Feed skipped (${RSS_FEEDS[i].name}): ${reasonMsg}`);
    }
  }

  const freshArticles = rawArticles
    .filter((a) => a.title && a.link && isPrimarilyEnglish(a.title) && a.pubTimestamp >= cutoffMs)
    .sort((a, b) => b.pubTimestamp - a.pubTimestamp);

  console.log(
    `[newsFetcher] Collected ${freshArticles.length} fresh English articles across ${succeededFeeds}/${RSS_FEEDS.length} active feeds.`
  );
  return freshArticles;
}

/**
 * Resolves a verified, clean (no baked-in headline text / garbled AI text) high-res image
 * and fuller factual excerpt for a candidate article.
 */
export async function hydrateArticleMedia(article) {
  const enriched = await enrichFromArticlePage(article.link);
  const candidateUrls = [
    ...enriched.imageCandidates,
    ...(article.rssImages || []),
    article.rssImage,
  ].filter(Boolean);

  const uniqueUrls = [...new Set(candidateUrls)].slice(0, 5);

  let selectedImage = null;

  for (const imgUrl of uniqueUrls) {
    const downloaded = await downloadAndVerifyHighResImage(imgUrl);
    if (!downloaded) continue;

    if (config.enableVisionQa) {
      const qa = await assessImageCleanliness(downloaded.buffer, downloaded.mimeType);
      if (!qa.clean) {
        console.log(`[newsFetcher] Rejected cluttered/text-overlay image (${qa.reason}): ${imgUrl.slice(0, 90)}`);
        continue;
      }
      console.log(`[newsFetcher] Vision QA passed (${qa.reason || 'clean photo'}).`);
    }

    selectedImage = downloaded;
    break;
  }

  if (!selectedImage) {
    return null;
  }

  return {
    ...article,
    link: enriched.resolvedUrl || article.link,
    imageUrl: selectedImage.url,
    imageDataUri: selectedImage.dataUri,
    imageBuffer: selectedImage.buffer,
    summary:
      enriched.excerpt && enriched.excerpt.length > article.summary.length
        ? enriched.excerpt
        : article.summary,
  };
}
