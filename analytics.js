import fs from 'node:fs/promises';
import { config, requireEnv } from './src/config.js';
import { loadPostedStore, savePostedStore } from './src/deduplicator.js';

const GRAPH_TIMEOUT_MS = 25_000;
const MIN_AGE_MS = 24 * 60 * 60 * 1000; // Only query posts at least 24 hours old

function round2(n) {
  return Number((Number(n) || 0).toFixed(2));
}

function avg(values) {
  if (!values.length) return 0;
  return round2(values.reduce((sum, v) => sum + v, 0) / values.length);
}

/**
 * Weighted engagement score emphasizing high-intent Instagram viral signals:
 * Shares (4x) > Saves (3x) > Comments (2x) > Likes (1x), normalized by Reach.
 */
export function computeEngagementScore({ shares = 0, saved = 0, comments = 0, likes = 0, reach = 0 }) {
  const weighted = shares * 4 + saved * 3 + comments * 2 + likes;
  return round2((weighted / Math.max(reach, 1)) * 100);
}

async function graphGet(endpoint, params = {}) {
  const url = new URL(`https://graph.facebook.com/${config.igGraphVersion}/${endpoint.replace(/^\/+/, '')}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }
  url.searchParams.set('access_token', config.igAccessToken);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GRAPH_TIMEOUT_MS);

  try {
    const res = await fetch(url, { signal: controller.signal });
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 300) };
    }
    if (!res.ok || json.error) {
      const errMsg = json?.error?.message || `HTTP ${res.status}`;
      const err = new Error(errMsg);
      err.code = json?.error?.code;
      err.subcode = json?.error?.error_subcode;
      err.httpStatus = res.status;
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

function parseInsightsArray(data = []) {
  const out = {};
  for (const item of data) {
    if (!item?.name) continue;
    const val = item?.values?.[0]?.value;
    if (typeof val === 'number') {
      out[item.name] = val;
    } else if (val && typeof val === 'object') {
      // Some breakdown metrics return an object; sum numeric values if present
      const nums = Object.values(val).filter((x) => typeof x === 'number');
      if (nums.length > 0) {
        out[item.name] = nums.reduce((a, b) => a + b, 0);
      }
    }
  }
  return out;
}

/**
 * Fetches metrics from GET /{media_id}/insights with resilient batch -> single-metric fallback
 * so differences between IMAGE, CAROUSEL_ALBUM, and REELS API support never crash the run.
 */
async function fetchMetricsSafely(mediaId, metricNames, state = {}) {
  if (!metricNames.length || state.insightsPermissionDenied) return {};

  try {
    const res = await graphGet(`${mediaId}/insights`, { metric: metricNames.join(',') });
    return parseInsightsArray(res.data || []);
  } catch (batchErr) {
    if (batchErr.code === 190) {
      throw batchErr;
    }
    // Code 10 = missing instagram_manage_insights scope on the access token; no point retrying per-metric
    if (batchErr.code === 10) {
      if (!state.insightsPermissionDenied) {
        state.insightsPermissionDenied = true;
        console.warn(
          `[analytics] Missing Meta permission for /{media_id}/insights (${batchErr.message}). Add the "instagram_manage_insights" permission to IG_ACCESS_TOKEN to unlock reach/saved/shares/watch_time. Continuing with public like_count & comments_count...`
        );
      }
      return {};
    }
    // Deleted or inaccessible media object — skip per-metric retries
    if (/does not exist|cannot be loaded/i.test(batchErr.message || '')) {
      return {};
    }

    // Some media types reject one metric inside a batch; retry each metric individually
    const collected = {};
    for (const metric of metricNames) {
      try {
        const res = await graphGet(`${mediaId}/insights`, { metric });
        Object.assign(collected, parseInsightsArray(res.data || []));
      } catch (singleErr) {
        if (singleErr.code === 190) {
          throw singleErr;
        }
        if (singleErr.code === 10) {
          state.insightsPermissionDenied = true;
          break;
        }
      }
    }
    if (Object.keys(collected).length === 0) {
      console.warn(`[analytics] Insights unavailable for ${mediaId}: ${batchErr.message}`);
    }
    return collected;
  }
}

async function fetchMediaInsights(entry, state = {}) {
  const mediaId = entry.instagramMediaId;

  // 1. Fetch reliable base fields (like_count, comments_count, media_type, media_product_type, permalink)
  let baseMeta = {};
  try {
    baseMeta = await graphGet(mediaId, {
      fields: 'media_type,media_product_type,like_count,comments_count,permalink,timestamp',
    });
  } catch (err) {
    if (err.code === 190) throw err;
    console.warn(`[analytics] Base metadata fetch failed for ${mediaId}: ${err.message}`);
    if (/does not exist|cannot be loaded/i.test(err.message || '')) {
      return null;
    }
  }

  const isReel =
    entry.format === 'reel' ||
    String(baseMeta.media_product_type || '').toUpperCase() === 'REELS';

  // 2. Fetch core engagement metrics via /{media_id}/insights
  const coreMetrics = await fetchMetricsSafely(
    mediaId,
    ['reach', 'saved', 'shares', 'likes', 'comments'],
    state
  );

  // 3. For Reels, also fetch watch time & plays (with graceful fallback to views if plays is deprecated)
  let reelMetrics = {};
  if (isReel && !state.insightsPermissionDenied) {
    reelMetrics = await fetchMetricsSafely(mediaId, ['ig_reels_avg_watch_time', 'plays'], state);
    if (reelMetrics.plays === undefined && !state.insightsPermissionDenied) {
      const viewsFallback = await fetchMetricsSafely(mediaId, ['views'], state);
      if (viewsFallback.views !== undefined) {
        reelMetrics.plays = viewsFallback.views;
      }
    }
  }

  const reach = Number(coreMetrics.reach ?? 0);
  const saved = Number(coreMetrics.saved ?? 0);
  const shares = Number(coreMetrics.shares ?? 0);
  const likes = Number(coreMetrics.likes ?? baseMeta.like_count ?? 0);
  const comments = Number(coreMetrics.comments ?? baseMeta.comments_count ?? 0);

  // If we got zero metadata AND zero metrics, skip overwriting existing insights
  const hasAnySignal =
    Object.keys(coreMetrics).length > 0 ||
    Object.keys(reelMetrics).length > 0 ||
    Object.keys(baseMeta).length > 0;
  if (!hasAnySignal) {
    return null;
  }

  const engagement_score = computeEngagementScore({ shares, saved, comments, likes, reach });

  const insights = {
    reach,
    saved,
    shares,
    likes,
    comments,
    engagement_score,
    ...(isReel && reelMetrics.plays !== undefined ? { plays: Number(reelMetrics.plays) } : {}),
    ...(isReel && reelMetrics.ig_reels_avg_watch_time !== undefined
      ? { ig_reels_avg_watch_time: Number(reelMetrics.ig_reels_avg_watch_time) }
      : {}),
    ...(baseMeta.media_type ? { media_type: baseMeta.media_type } : {}),
    ...(baseMeta.media_product_type ? { media_product_type: baseMeta.media_product_type } : {}),
    ...(baseMeta.permalink ? { permalink: baseMeta.permalink } : {}),
    ...(state.insightsPermissionDenied ? { insightsPartial: true } : {}),
    lastChecked: new Date().toISOString(),
  };

  // Backfill format on older pre-format entries if Meta returned media_type/media_product_type
  let detectedFormat = entry.format || null;
  if (!detectedFormat && baseMeta.media_product_type) {
    if (String(baseMeta.media_product_type).toUpperCase() === 'REELS') {
      detectedFormat = 'reel';
    } else if (String(baseMeta.media_type).toUpperCase() === 'CAROUSEL_ALBUM') {
      detectedFormat = 'carousel';
    } else {
      detectedFormat = 'image';
    }
  }

  return { insights, detectedFormat };
}

function pearsonCorrelation(xs, ys) {
  if (xs.length < 3 || xs.length !== ys.length) return null;
  const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
  const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  return denom === 0 ? null : round2(num / denom);
}

function summarizeGroup(entries, keyFn, keyName) {
  const buckets = new Map();
  for (const e of entries) {
    const key = keyFn(e);
    if (!key) continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(e);
  }

  return [...buckets.entries()]
    .map(([key, items]) => {
      const ins = items.map((i) => i.insights);
      return {
        [keyName]: key,
        posts: items.length,
        avgEngagementScore: avg(ins.map((x) => x.engagement_score || 0)),
        avgReach: avg(ins.map((x) => x.reach || 0)),
        avgShares: avg(ins.map((x) => x.shares || 0)),
        avgSaved: avg(ins.map((x) => x.saved || 0)),
        avgLikes: avg(ins.map((x) => x.likes || 0)),
        avgComments: avg(ins.map((x) => x.comments || 0)),
      };
    })
    .sort((a, b) => {
      if (b.avgEngagementScore !== a.avgEngagementScore) {
        return b.avgEngagementScore - a.avgEngagementScore;
      }
      if (b.avgShares !== a.avgShares) return b.avgShares - a.avgShares;
      return b.avgSaved - a.avgSaved;
    });
}

function buildPerformanceSummary(store) {
  const allPosts = (store.posted || []).filter((e) => e.status !== 'skipped');
  const analyzed = allPosts.filter((e) => e.insights && typeof e.insights.engagement_score === 'number');

  const topGenres = summarizeGroup(
    analyzed.filter((e) => e.genre && e.genre !== 'unclassified'),
    (e) => e.genre,
    'genre'
  );

  const topTriggerTypes = summarizeGroup(
    analyzed.filter((e) => e.triggerType && e.triggerType !== 'unclassified'),
    (e) => e.triggerType,
    'trigger_type'
  );

  const formatGroups = {};
  for (const fmt of ['reel', 'carousel', 'image']) {
    const items = analyzed.filter((e) => (e.format || 'image') === fmt);
    const ins = items.map((i) => i.insights);
    const plays = ins.map((x) => x.plays).filter((v) => typeof v === 'number');
    const watchTimes = ins.map((x) => x.ig_reels_avg_watch_time).filter((v) => typeof v === 'number');

    formatGroups[fmt] = {
      posts: items.length,
      avgReach: avg(ins.map((x) => x.reach || 0)),
      avgSaved: avg(ins.map((x) => x.saved || 0)),
      avgShares: avg(ins.map((x) => x.shares || 0)),
      avgLikes: avg(ins.map((x) => x.likes || 0)),
      avgComments: avg(ins.map((x) => x.comments || 0)),
      avgEngagementScore: avg(ins.map((x) => x.engagement_score || 0)),
      ...(fmt === 'reel' && plays.length > 0 ? { avgPlays: avg(plays) } : {}),
      ...(fmt === 'reel' && watchTimes.length > 0 ? { avgWatchTimeMs: avg(watchTimes) } : {}),
    };
  }

  // Calibration: compare Gemini's initial viralScore (1-10) vs actual engagement_score
  const calibrated = analyzed.filter((e) => Number.isFinite(Number(e.viralScore)));
  const byScoreMap = new Map();
  for (const e of calibrated) {
    const score = Math.round(Number(e.viralScore));
    if (!byScoreMap.has(score)) byScoreMap.set(score, []);
    byScoreMap.get(score).push(e);
  }
  const byPredictedScore = [...byScoreMap.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([viralScore, items]) => ({
      viralScore,
      posts: items.length,
      avgEngagementScore: avg(items.map((x) => x.insights.engagement_score || 0)),
      avgReach: avg(items.map((x) => x.insights.reach || 0)),
      avgShares: avg(items.map((x) => x.insights.shares || 0)),
      avgSaved: avg(items.map((x) => x.insights.saved || 0)),
    }));

  const highPredicted = calibrated.filter((e) => Number(e.viralScore) >= 9);
  const midPredicted = calibrated.filter((e) => Number(e.viralScore) >= 7 && Number(e.viralScore) < 9);
  const correlation = pearsonCorrelation(
    calibrated.map((e) => Number(e.viralScore)),
    calibrated.map((e) => e.insights.engagement_score)
  );

  let calibrationInsight = 'Not enough posts with saved viralScore yet; calibration will populate automatically as new posts mature past 24h.';
  if (calibrated.length >= 3) {
    const highAvg = avg(highPredicted.map((e) => e.insights.engagement_score));
    const midAvg = avg(midPredicted.map((e) => e.insights.engagement_score));
    if (highPredicted.length > 0 && midPredicted.length > 0) {
      calibrationInsight =
        highAvg >= midAvg
          ? `Well-calibrated: 9-10 picks average ${highAvg} engagement vs ${midAvg} for 7-8 picks (r=${correlation ?? 'n/a'}).`
          : `Recalibrate needed: 7-8 picks (${midAvg}) are outperforming 9-10 picks (${highAvg}); favor real audience triggers (r=${correlation ?? 'n/a'}).`;
    } else {
      calibrationInsight = `Tracked ${calibrated.length} scored posts (Pearson r=${correlation ?? 'n/a'}).`;
    }
  }

  const topPosts = [...analyzed]
    .sort((a, b) => (b.insights.engagement_score || 0) - (a.insights.engagement_score || 0))
    .slice(0, 5)
    .map((e) => ({
      headline: e.headline || e.title,
      format: e.format || 'image',
      genre: e.genre || 'unclassified',
      triggerType: e.triggerType || 'unclassified',
      viralScore: e.viralScore ?? null,
      reach: e.insights.reach,
      saved: e.insights.saved,
      shares: e.insights.shares,
      likes: e.insights.likes,
      comments: e.insights.comments,
      engagement_score: e.insights.engagement_score,
      postedAt: e.postedAt,
    }));

  return {
    generatedAt: new Date().toISOString(),
    totalPublished: allPosts.length,
    analyzedPosts: analyzed.length,
    scoringFormula: '((shares * 4) + (saved * 3) + (comments * 2) + likes) / Math.max(reach, 1) * 100',
    topGenres,
    topTriggerTypes,
    formatComparison: formatGroups,
    viralScoreCalibration: {
      calibratedPosts: calibrated.length,
      pearsonCorrelation: correlation,
      highScoreAvgEngagement: avg(highPredicted.map((e) => e.insights.engagement_score)),
      midScoreAvgEngagement: avg(midPredicted.map((e) => e.insights.engagement_score)),
      byPredictedScore,
      insight: calibrationInsight,
    },
    topPosts,
  };
}

async function runAnalytics() {
  requireEnv(['IG_ACCESS_TOKEN']);
  console.log('=== The Adhikar India — Meta Graph API Analytics Sync ===');

  const store = await loadPostedStore();
  const nowMs = Date.now();

  const eligible = (store.posted || []).filter((entry) => {
    if (!entry.instagramMediaId) return false;
    if (entry.status === 'skipped') return false;
    const ts = entry.postedAt ? Date.parse(entry.postedAt) : 0;
    return ts > 0 && nowMs - ts >= MIN_AGE_MS;
  });

  console.log(
    `[analytics] Found ${eligible.length} published post(s) >= 24h old with Instagram Media IDs (out of ${store.posted.length} total records).`
  );

  let updatedCount = 0;
  let failedCount = 0;
  const runState = { insightsPermissionDenied: false };

  for (const entry of eligible) {
    try {
      const result = await fetchMediaInsights(entry, runState);
      if (result?.insights) {
        entry.insights = result.insights;
        if (!entry.format && result.detectedFormat) {
          entry.format = result.detectedFormat;
        }
        updatedCount++;
        const r = result.insights;
        const reelExtra =
          r.plays !== undefined || r.ig_reels_avg_watch_time !== undefined
            ? ` | plays=${r.plays ?? '-'} avgWatch=${r.ig_reels_avg_watch_time ? `${(r.ig_reels_avg_watch_time / 1000).toFixed(1)}s` : '-'}`
            : '';
        console.log(
          `  • [${entry.format || 'image'}] "${(entry.headline || entry.title || '').slice(0, 48)}" -> reach=${r.reach} shares=${r.shares} saved=${r.saved} likes=${r.likes} comments=${r.comments} score=${r.engagement_score}${reelExtra}`
        );
      }
    } catch (err) {
      failedCount++;
      console.warn(`[analytics] Failed for media ${entry.instagramMediaId}: ${err.message}`);
      if (err.code === 190) {
        console.error('[analytics] IG_ACCESS_TOKEN appears invalid or expired. Stopping further API calls.');
        break;
      }
    }

    // Polite small delay to stay well inside Meta Graph API rate limits
    await new Promise((r) => setTimeout(r, 250));
  }

  await savePostedStore(store, config.postedFile);

  const summary = buildPerformanceSummary(store);
  await fs.writeFile(config.performanceSummaryFile, JSON.stringify(summary, null, 2) + '\n', 'utf8');

  console.log(
    `[analytics] Saved insights for ${updatedCount}/${eligible.length} post(s) (${failedCount} failed) to posted.json.`
  );
  console.log(
    `[analytics] Wrote performance_summary.json (analyzed=${summary.analyzedPosts}, reelAvgScore=${summary.formatComparison.reel.avgEngagementScore}, carouselAvgScore=${summary.formatComparison.carousel.avgEngagementScore}).`
  );
}

runAnalytics()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[analytics] Fatal error:', err.message);
    process.exit(1);
  });
