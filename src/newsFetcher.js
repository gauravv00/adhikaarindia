import Parser from 'rss-parser';
import * as cheerio from 'cheerio';
import sharp from 'sharp';
import { GOOGLE_TRENDS_INDIA_RSS, RSS_FEEDS, config } from './config.js';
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
      ['ht:approx_traffic', 'approxTraffic'],
      ['ht:news_item', 'trendNewsItems', { keepArray: true }],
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
  /ads?\./i,
];

const CLUSTER_STOP_WORDS = new Set([
  'the', 'a', 'an', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from',
  'and', 'or', 'is', 'are', 'was', 'were', 'be', 'as', 'it', 'its', 'that',
  'this', 'over', 'after', 'into', 'new', 'says', 'say', 'will', 'has', 'have',
  'not', 'out', 'all', 'but', 'how', 'why', 'what', 'who', 'when', 'where',
  'india', 'indian', 'govt', 'government', 'centre', 'union', 'state', 'states',
  'minister', 'chief', 'prime', 'report', 'reports', 'today', 'live', 'updates',
  'update', 'news', 'breaking', 'amid', 'against', 'under', 'between', 'during',
  'about', 'their', 'there', 'could', 'would', 'should', 'national', 'public',
  'people', 'year', 'years', 'day', 'days', 'month', 'case', 'order', 'watch',
  'video', 'here', 'know', 'check', 'latest', 'first', 'world', 'global', 'after',
  'before', 'more', 'most', 'says', 'said', 'gets', 'make', 'makes', 'takes',
]);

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

function tokenizeDistinctive(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !CLUSTER_STOP_WORDS.has(w))
  );
}

function publisherRoot(sourceName = '') {
  return String(sourceName || '').split(' - ')[0].trim().toLowerCase();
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
 * Fetches live Google Trends India RSS topics as non-fatal viral signal boosters.
 */
export async function fetchGoogleTrendsIndia() {
  if (!config.enableGoogleTrends) return [];
  try {
    const feed = await parser.parseURL(GOOGLE_TRENDS_INDIA_RSS);
    const trends = (feed.items || [])
      .map((item) => {
        const topic = cleanText(item.title || '');
        const traffic = cleanText(item.approxTraffic || '');
        const tokens = tokenizeDistinctive(topic);
        return { topic, traffic, tokens };
      })
      .filter((t) => t.topic && t.tokens.size > 0);
    if (trends.length > 0) {
      console.log(
        `[newsFetcher] Loaded ${trends.length} live Google Trends India signals: ${trends
          .slice(0, 6)
          .map((t) => `${t.topic}${t.traffic ? ` (${t.traffic})` : ''}`)
          .join(', ')}`
      );
    }
    return trends;
  } catch (err) {
    console.warn(`[newsFetcher] Google Trends India unavailable (non-fatal): ${err.message}`);
    return [];
  }
}

/**
 * Clusters breaking stories covered across multiple independent Indian publications and matches
 * live Google Trends India signals, computing a deterministic `heatScore` per article.
 */
function annotateBreakingWavesAndTrends(articles, trends = []) {
  const now = Date.now();
  const tokenCache = articles.map((a) => tokenizeDistinctive(a.title));

  // Pre-build multi-source consensus clusters across distinct publishers
  const clusters = articles.map((a, idx) => ({
    publishers: new Set([publisherRoot(a.source)]),
    sources: [a.source],
    corroboratingLinks: [],
    idx,
  }));

  for (let i = 0; i < articles.length; i++) {
    const tokensA = tokenCache[i];
    if (tokensA.size < 2) continue;
    const pubA = publisherRoot(articles[i].source);

    for (let j = i + 1; j < articles.length; j++) {
      const pubB = publisherRoot(articles[j].source);
      if (pubA === pubB) continue;

      const tokensB = tokenCache[j];
      if (tokensB.size < 2) continue;

      let shared = 0;
      let hasLongAnchor = false;
      for (const tok of tokensA) {
        if (tokensB.has(tok)) {
          shared++;
          if (tok.length >= 8) hasLongAnchor = true;
        }
      }

      const union = tokensA.size + tokensB.size - shared;
      const jaccard = union > 0 ? shared / union : 0;

      if (shared >= 3 || (shared >= 2 && (jaccard >= 0.28 || hasLongAnchor))) {
        if (!clusters[i].publishers.has(pubB)) {
          clusters[i].publishers.add(pubB);
          clusters[i].sources.push(articles[j].source);
          if (clusters[i].corroboratingLinks.length < 3) {
            clusters[i].corroboratingLinks.push(articles[j].link);
          }
        }
        if (!clusters[j].publishers.has(pubA)) {
          clusters[j].publishers.add(pubA);
          clusters[j].sources.push(articles[i].source);
          if (clusters[j].corroboratingLinks.length < 3) {
            clusters[j].corroboratingLinks.push(articles[i].link);
          }
        }
      }
    }
  }

  let waveStories = 0;
  let trendMatches = 0;

  const annotated = articles.map((article, idx) => {
    const titleLower = article.title.toLowerCase();
    const titleTokens = tokenCache[idx];
    const c = clusters[idx];
    const sourceClusterCount = c.publishers.size;
    if (sourceClusterCount >= 2) waveStories++;

    // Match against live Google Trends India queries
    let matchedTrend = null;
    for (const trend of trends) {
      const phrase = trend.topic.toLowerCase();
      if (phrase.length >= 4 && titleLower.includes(phrase)) {
        matchedTrend = trend;
        break;
      }
      if (trend.tokens.size >= 2) {
        let overlap = 0;
        for (const tok of trend.tokens) {
          if (titleTokens.has(tok)) overlap++;
        }
        if (overlap >= 2 && overlap / trend.tokens.size >= 0.66) {
          matchedTrend = trend;
          break;
        }
      }
    }
    if (matchedTrend) trendMatches++;

    // Freshness score (0..40, decays cleanly over 24h)
    const ageHours = Math.max(0, (now - article.pubTimestamp) / (1000 * 60 * 60));
    const freshnessScore = Math.max(0, 40 - ageHours * 1.6);
    const waveScore = Math.min(45, (sourceClusterCount - 1) * 18);
    const trendScore = matchedTrend ? 24 : 0;
    const photoBonus = article.photoQualityPriority === 1 ? 3 : 0;

    return {
      ...article,
      sourceClusterCount,
      corroboratingSources: c.sources.slice(0, 5),
      corroboratingLinks: c.corroboratingLinks,
      trendingTopic: matchedTrend ? matchedTrend.topic : null,
      trendTraffic: matchedTrend ? matchedTrend.traffic : null,
      heatScore: Number((freshnessScore + waveScore + trendScore + photoBonus).toFixed(1)),
    };
  });

  console.log(
    `[newsFetcher] Breaking wave detector: ${waveStories} multi-source articles, ${trendMatches} Google Trends India matches.`
  );

  return annotated.sort((a, b) => b.heatScore - a.heatScore || b.pubTimestamp - a.pubTimestamp);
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

    const pageTitle = cleanText(
      $('meta[property="og:title"]').attr('content') ||
        $('article h1, main h1, h1').first().text() ||
        $('title').text() ||
        ''
    );

    // Remove navigation, sidebars, related-story widgets, and trending carousels before reading body <p> tags
    // (fixes NDTV/portal bug where bare `, p` scraped unrelated trending stories ahead of the actual article)
    $(
      'nav, header, footer, aside, script, style, noscript, ' +
        '[class*="sidebar"], [class*="related"], [class*="trending"], [class*="most-read"], ' +
        '[class*="also-read"], [class*="recommended"], [class*="widget"], [class*="ticker"], [class*="footer"]'
    ).remove();

    const paragraphs = [];
    const seenParagraphs = new Set();
    const boilerplateRe =
      /^(subscribe|sign up|read more|also read|published\s*-|updated\s*-|follow us|download the|click here|advertisement|copyright|catch all the|disclaimer)/i;

    const scopedSelectors = [
      '[itemprop="articleBody"] p',
      '.ins_storybody p',
      '.sp-cn p',
      '.articlebodycontent p',
      '.story-element-text p',
      '.full-details p',
      'article p',
      'main p',
    ];

    for (const sel of scopedSelectors) {
      if (paragraphs.length >= 4) break;
      $(sel).each((_, el) => {
        const text = cleanText($(el).text());
        if (
          text.length >= 55 &&
          !boilerplateRe.test(text) &&
          !seenParagraphs.has(text) &&
          paragraphs.length < 10
        ) {
          seenParagraphs.add(text);
          paragraphs.push(text);
        }
      });
    }

    const excerpt = [ogDescription, ...paragraphs].filter(Boolean).join('\n\n').slice(0, 4200);

    return { resolvedUrl: finalUrl, pageTitle, imageCandidates, excerpt };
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
async function downloadAndVerifyHighResImage(imageUrl, { minWidth = 800, minHeight = 450 } = {}) {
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
    if (!meta.width || !meta.height || meta.width < minWidth || meta.height < minHeight) {
      return null;
    }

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
      byteSize: normalizedJpeg.length,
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
 * Fetches latest India-first news articles across curated RSS feeds, enriches them with
 * live Google Trends India signals and multi-source breaking wave consensus scores.
 */
export async function fetchLatestNews({
  maxAgeHours = config.maxArticleAgeHours,
  allowExtendedFallback = true,
} = {}) {
  const primaryCutoffMs = Date.now() - maxAgeHours * 60 * 60 * 1000;
  const extendedCutoffMs = Date.now() - Math.max(maxAgeHours, 36) * 60 * 60 * 1000;
  const fallbackNoDateMs = Date.now() - 8 * 60 * 60 * 1000;

  const [trends, ...feedResults] = await Promise.all([
    fetchGoogleTrendsIndia(),
    ...RSS_FEEDS.map((feed) =>
      parser
        .parseURL(feed.url)
        .then((parsed) => ({
          status: 'fulfilled',
          feed,
          items: (parsed.items || []).slice(0, 12).map((item) => {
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
          }),
        }))
        .catch((reason) => ({ status: 'rejected', feed, reason }))
    ),
  ]);

  const rawArticles = [];
  let succeededFeeds = 0;
  for (const result of feedResults) {
    if (result.status === 'fulfilled') {
      succeededFeeds++;
      rawArticles.push(...result.items);
    } else {
      const reasonMsg = result.reason?.message || String(result.reason);
      console.warn(`[newsFetcher] Feed skipped (${result.feed.name}): ${reasonMsg}`);
    }
  }

  const englishArticles = rawArticles.filter((a) => a.title && a.link && isPrimarilyEnglish(a.title));
  let freshArticles = englishArticles.filter((a) => a.pubTimestamp >= primaryCutoffMs);

  // Graceful fallback to 36h window only if overnight news volume is unusually sparse
  if (allowExtendedFallback && freshArticles.length < 25) {
    freshArticles = englishArticles.filter((a) => a.pubTimestamp >= extendedCutoffMs);
  }

  console.log(
    `[newsFetcher] Collected ${freshArticles.length} fresh English articles across ${succeededFeeds}/${RSS_FEEDS.length} active feeds.`
  );

  return annotateBreakingWavesAndTrends(freshArticles, trends);
}

/**
 * Resolves up to `maxImages` (default 3) verified, clean high-res photos (harvesting both
 * primary article photos and corroborating wave sibling photos for multi-cut Reels!)
 * plus fuller factual excerpt context.
 */
export async function hydrateArticleMedia(article, { maxImages = 3 } = {}) {
  const enriched = await enrichFromArticlePage(article.link);
  const candidateUrls = [
    ...enriched.imageCandidates,
    ...(article.rssImages || []),
    article.rssImage,
  ].filter(Boolean);

  // If this story is a multi-source wave, harvest clean hero photos from up to 2 sibling outlets
  // ONLY append sibling text if the sibling's headline shares >= 2 distinctive tokens with the primary article
  const siblingExcerpts = [];
  const primaryTokens = new Set(
    String(article.title || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !['india', 'indian', 'news', 'says', 'after', 'over', 'with', 'from', 'that', 'this', 'will'].includes(w))
  );

  if (Array.isArray(article.corroboratingLinks) && article.corroboratingLinks.length > 0) {
    const siblingResults = await Promise.allSettled(
      article.corroboratingLinks.slice(0, 2).map((u) => enrichFromArticlePage(u))
    );
    for (const res of siblingResults) {
      if (res.status === 'fulfilled' && res.value) {
        const sibTokens = new Set(
          String(res.value.pageTitle || '')
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, ' ')
            .split(/\s+/)
            .filter((w) => w.length >= 4)
        );
        let sharedCount = 0;
        for (const t of primaryTokens) {
          if (sibTokens.has(t)) sharedCount++;
        }
        if (sharedCount < 2 && primaryTokens.size >= 2) {
          continue;
        }
        if (res.value.imageCandidates?.length > 0) {
          candidateUrls.push(res.value.imageCandidates[0]);
        }
        if (res.value.excerpt && res.value.excerpt.length > 140) {
          siblingExcerpts.push(res.value.excerpt.slice(0, 600));
        }
      }
    }
  }

  const uniqueUrls = [...new Set(candidateUrls)].slice(0, 7);
  const selectedImages = [];
  const fallbackCandidates = [];
  const seenByteSizes = new Set();

  for (const imgUrl of uniqueUrls) {
    if (selectedImages.length >= maxImages) break;

    // Fetch down to 720x405 so we can strictly prefer >=800x450 HD shots and only fall back to 720x405 if zero HD exist
    const downloaded = await downloadAndVerifyHighResImage(imgUrl, { minWidth: 720, minHeight: 405 });
    if (!downloaded) continue;

    // Skip near-identical duplicate re-crops/mirrors
    if (seenByteSizes.has(downloaded.byteSize)) continue;

    const meetsHdBar = downloaded.width >= 800 && downloaded.height >= 450;
    if (!meetsHdBar) {
      if (fallbackCandidates.length < 2) {
        fallbackCandidates.push({ imgUrl, downloaded });
      }
      continue;
    }

    if (config.enableVisionQa) {
      const qa = await assessImageCleanliness(downloaded.buffer, downloaded.mimeType, {
        title: article.title,
      });
      if (!qa.clean) {
        console.log(`[newsFetcher] Rejected image (${qa.reason}): ${imgUrl.slice(0, 90)}`);
        continue;
      }
      console.log(
        `[newsFetcher] Vision QA passed #${selectedImages.length + 1} (face=${qa.has_face ?? '?'}, ${qa.reason || 'clean photo'}).`
      );
      downloaded.hasFace = Boolean(qa.has_face);
    }

    seenByteSizes.add(downloaded.byteSize);
    selectedImages.push(downloaded);
  }

  // Graceful fallback to 720x405 only if no >=800x450 HD image passed for this story
  if (selectedImages.length === 0 && fallbackCandidates.length > 0) {
    for (const { imgUrl, downloaded } of fallbackCandidates) {
      if (config.enableVisionQa) {
        const qa = await assessImageCleanliness(downloaded.buffer, downloaded.mimeType, {
          title: article.title,
        });
        if (!qa.clean) {
          console.log(`[newsFetcher] Rejected fallback image (${qa.reason}): ${imgUrl.slice(0, 90)}`);
          continue;
        }
        downloaded.hasFace = Boolean(qa.has_face);
      }
      console.log(
        `[newsFetcher] Using 720x405 fallback photo (${downloaded.width}x${downloaded.height}): ${imgUrl.slice(0, 80)}`
      );
      selectedImages.push(downloaded);
      break;
    }
  }

  // Prioritize face-present photo as primary hero image (Video Forensics: face in Frame 0 cuts <3s swipes)
  if (selectedImages.length > 1 && !selectedImages[0].hasFace) {
    const faceIdx = selectedImages.findIndex((img) => img.hasFace);
    if (faceIdx > 0) {
      const [faceImg] = selectedImages.splice(faceIdx, 1);
      selectedImages.unshift(faceImg);
    }
  }

  if (selectedImages.length === 0) {
    return null;
  }

  const primary = selectedImages[0];
  const baseExcerpt =
    enriched.excerpt && enriched.excerpt.length > article.summary.length
      ? enriched.excerpt
      : article.summary;
  const mergedSummary = [baseExcerpt, ...siblingExcerpts].filter(Boolean).join('\n\n').slice(0, 4400);

  return {
    ...article,
    link: enriched.resolvedUrl || article.link,
    imageUrl: primary.url,
    imageDataUri: primary.dataUri,
    imageBuffer: primary.buffer,
    images: selectedImages,
    summary: mergedSummary,
  };
}
