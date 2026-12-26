import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { config, requireEnv } from './src/config.js';
import { loadPostedStore, savePostedStore } from './src/deduplicator.js';
import { fetchYoutubeVideoStats, isYoutubeConfigured } from './src/youtubePublisher.js';

const GRAPH_TIMEOUT_MS = 25_000;
const MIN_AGE_MS = 6 * 60 * 60 * 1000; // Poll posts >= 6h old so new Reels get fresh insights on the next run
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // Stop re-polling posts older than 30 days to respect Meta rate limits
export const MIN_RELIABLE_REACH = 50; // Confidence ramp reaches 1.0 at >= 50 reach
export const MIN_QUALIFIED_REACH = 25; // Minimum organic distribution for top winners & viralScore calibration

// Map pre-overhaul legacy genre slugs into current India-first pillars so historical analytics are never silently dropped
export const LEGACY_GENRE_MAP = {
  government_governance: 'wallet_policy',
  business_economy: 'wallet_policy',
  national_india: 'wallet_policy',
  economy_markets: 'wallet_policy',
  law_judiciary: 'law_civic_outrage',
  civic_issues: 'law_civic_outrage',
  science_innovation: 'tech_isro_future',
  tech_ai: 'tech_isro_future',
  sports_strategy: 'india_sports_pride',
  cricket_sports: 'india_sports_pride',
  cinema_film: 'culture_cinema_creators',
  geopolitics_world: 'india_geopolitics',
};

export function normalizeCanonicalGenre(rawGenre) {
  if (!rawGenre || rawGenre === 'unclassified') return null;
  const g = String(rawGenre).trim().toLowerCase();
  return LEGACY_GENRE_MAP[g] || g;
}

function round2(n) {
  return Number((Number(n) || 0).toFixed(2));
}

function avg(values) {
  if (!values.length) return 0;
  return round2(values.reduce((sum, v) => sum + v, 0) / values.length);
}

/**
 * Bayesian-smoothed weighted engagement rate (%):
 * Shares (4x) > Saves (3x) > Comments (2x) > Likes (1x), smoothed with +200 reach prior
 * so a 106-reach/3-like post cannot artificially outrank a 1,261-reach/8-like/1-share breakout.
 */
export function computeEngagementRate({ shares = 0, saved = 0, comments = 0, likes = 0, reach = 0 }) {
  const r = Math.max(0, Number(reach) || 0);
  if (r <= 0) return 0;
  const weighted =
    (Number(shares) || 0) * 4 +
    (Number(saved) || 0) * 3 +
    (Number(comments) || 0) * 2 +
    (Number(likes) || 0);
  return round2((weighted / (r + 200)) * 100);
}

/**
 * Composite viral performance score combining Bayesian-smoothed engagement rate,
 * logarithmic organic reach scaling (1.5 * log10(reach/10)), and bounded Reel retention bonus.
 */
export function computeEngagementScore({
  shares = 0,
  saved = 0,
  comments = 0,
  likes = 0,
  reach = 0,
  ig_reels_avg_watch_time = null,
  reelDurationSec = null,
  plays = null,
}) {
  const r = Math.max(0, Number(reach) || 0);
  const rate = computeEngagementRate({ shares, saved, comments, likes, reach: r });
  const reachBonus = r >= MIN_QUALIFIED_REACH ? 1.5 * Math.log10(r / 10) : 0;

  let retentionBonus = 0;
  const watchMs = Number(ig_reels_avg_watch_time);
  const durSec = Number(reelDurationSec) || 15;
  if (r >= MIN_QUALIFIED_REACH && Number.isFinite(watchMs) && watchMs > 0 && durSec > 0) {
    const completionRatio = Math.min(1.5, watchMs / (durSec * 1000));
    retentionBonus += completionRatio * 1.0;
  }
  const p = Number(plays);
  if (r >= MIN_QUALIFIED_REACH && Number.isFinite(p) && p > r) {
    const rewatchLift = Math.min(0.4, (p / r - 1) * 0.4);
    retentionBonus += rewatchLift;
  }

  return round2(rate + reachBonus + retentionBonus);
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
    if ((err.code === 100 && err.subcode === 33) || /does not exist|cannot be loaded/i.test(err.message || '')) {
      return { deleted: true };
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

  // 3. For Reels, fetch watch time + views (replaces deprecated `plays` on v21.0) + live `reels_skip_rate`
  let reelMetrics = {};
  if (isReel && !state.insightsPermissionDenied) {
    reelMetrics = await fetchMetricsSafely(mediaId, ['ig_reels_avg_watch_time', 'views'], state);
    if (reelMetrics.views !== undefined) {
      reelMetrics.plays = reelMetrics.views;
    }
    if (!state.insightsPermissionDenied) {
      const skipRes = await fetchMetricsSafely(mediaId, ['reels_skip_rate'], state);
      if (skipRes.reels_skip_rate !== undefined) {
        reelMetrics.reels_skip_rate = skipRes.reels_skip_rate;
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

  const engagement_rate = computeEngagementRate({ shares, saved, comments, likes, reach });
  const engagement_score = computeEngagementScore({
    shares,
    saved,
    comments,
    likes,
    reach,
    ig_reels_avg_watch_time: isReel ? reelMetrics.ig_reels_avg_watch_time : null,
    reelDurationSec: entry.reelDurationSec || null,
    plays: isReel ? reelMetrics.plays : null,
  });

  const insights = {
    reach,
    saved,
    shares,
    likes,
    comments,
    engagement_rate,
    engagement_score,
    ...(isReel && reelMetrics.plays !== undefined ? { plays: Number(reelMetrics.plays) } : {}),
    ...(isReel && reelMetrics.ig_reels_avg_watch_time !== undefined
      ? { ig_reels_avg_watch_time: Number(reelMetrics.ig_reels_avg_watch_time) }
      : {}),
    ...(isReel && reelMetrics.reels_skip_rate !== undefined
      ? { reels_skip_rate: Number(reelMetrics.reels_skip_rate) }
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

function normalizeInsightsScores(ins = {}, entry = null) {
  const reach = Number(ins.reach ?? 0);
  const saved = Number(ins.saved ?? 0);
  const shares = Number(ins.shares ?? 0);
  const likes = Number(ins.likes ?? 0);
  const comments = Number(ins.comments ?? 0);
  const isReel =
    entry?.format === 'reel' ||
    String(ins.media_product_type || '').toUpperCase() === 'REELS' ||
    typeof ins.ig_reels_avg_watch_time === 'number';
  return {
    ...ins,
    reach,
    saved,
    shares,
    likes,
    comments,
    engagement_rate: computeEngagementRate({ shares, saved, comments, likes, reach }),
    engagement_score: computeEngagementScore({
      shares,
      saved,
      comments,
      likes,
      reach,
      ig_reels_avg_watch_time: isReel ? ins.ig_reels_avg_watch_time : null,
      reelDurationSec: entry?.reelDurationSec || null,
      plays: isReel ? ins.plays : null,
    }),
  };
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
      const qualified = ins.filter((x) => (x.reach || 0) >= MIN_QUALIFIED_REACH);
      return {
        [keyName]: key,
        posts: items.length,
        qualifiedPosts: qualified.length,
        avgEngagementScore: avg(ins.map((x) => x.engagement_score || 0)),
        avgEngagementRate: avg(ins.map((x) => x.engagement_rate || 0)),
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
      if (b.avgReach !== a.avgReach) return b.avgReach - a.avgReach;
      if (b.avgShares !== a.avgShares) return b.avgShares - a.avgShares;
      return b.avgSaved - a.avgSaved;
    });
}

async function fetchAccountStats() {
  if (!config.igUserId) return {};
  try {
    const res = await graphGet(config.igUserId, { fields: 'followers_count,media_count' });
    return {
      accountFollowers: typeof res.followers_count === 'number' ? res.followers_count : null,
      accountMediaCount: typeof res.media_count === 'number' ? res.media_count : null,
    };
  } catch (err) {
    console.warn(`[analytics] Could not fetch account followers_count: ${err.message}`);
    return {};
  }
}

async function readExistingAccountStats() {
  try {
    const raw = await fs.readFile(config.performanceSummaryFile, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      accountFollowers: typeof parsed.accountFollowers === 'number' ? parsed.accountFollowers : null,
      accountMediaCount: typeof parsed.accountMediaCount === 'number' ? parsed.accountMediaCount : null,
    };
  } catch {
    return { accountFollowers: null, accountMediaCount: null };
  }
}

export function buildPerformanceSummary(store, accountStats = {}) {
  const allPosts = (store.posted || []).filter((e) => e.status !== 'skipped');
  const analyzed = allPosts
    .filter((e) => e.insights && typeof e.insights.reach === 'number')
    .map((e) => ({ ...e, insights: normalizeInsightsScores(e.insights, e) }));

  const v2ReelsAnalyzed = analyzed.filter(
    (e) => e.format === 'reel' && e.engineVersion === 'v2'
  ).length;

  const topGenres = summarizeGroup(
    analyzed.filter((e) => Boolean(normalizeCanonicalGenre(e.genre))),
    (e) => normalizeCanonicalGenre(e.genre),
    'genre'
  );

  const topTriggerTypes = summarizeGroup(
    analyzed.filter((e) => e.triggerType && e.triggerType !== 'unclassified'),
    (e) => e.triggerType,
    'trigger_type'
  );

  const topSeriesFranchises = summarizeGroup(
    analyzed.filter((e) => Boolean(e.seriesFranchise)),
    (e) => e.seriesFranchise,
    'series_franchise'
  );

  const topHookArchetypes = summarizeGroup(
    analyzed.filter((e) => Boolean(e.hookArchetype)),
    (e) => e.hookArchetype,
    'hook_archetype'
  );

  // Per-template retention breakdown across v2 Reels (legacy v2 Reels without visualTemplate bucket as HERO_PHOTO)
  const v2Reels = analyzed.filter((e) => e.format === 'reel' && e.engineVersion === 'v2' && !e.deleted);
  const templateBuckets = new Map();
  for (const e of v2Reels) {
    const tpl = String(e.visualTemplate || 'HERO_PHOTO').toUpperCase();
    if (!templateBuckets.has(tpl)) templateBuckets.set(tpl, []);
    templateBuckets.get(tpl).push(e);
  }
  const topVisualTemplates = [...templateBuckets.entries()]
    .map(([visual_template, items]) => {
      const ins = items.map((i) => i.insights);
      const qualified = ins.filter((x) => (x.reach || 0) >= MIN_QUALIFIED_REACH);
      const skipRates = ins.map((x) => x.reels_skip_rate).filter((v) => typeof v === 'number');
      const watchTimes = ins.map((x) => x.ig_reels_avg_watch_time).filter((v) => typeof v === 'number');
      const completions = items
        .filter((e) => typeof e.insights.ig_reels_avg_watch_time === 'number' && e.insights.ig_reels_avg_watch_time > 0)
        .map((e) => (e.insights.ig_reels_avg_watch_time / ((Number(e.reelDurationSec) || 15) * 1000)) * 100);
      return {
        visual_template,
        posts: items.length,
        qualifiedPosts: qualified.length,
        avgEngagementScore: avg(ins.map((x) => x.engagement_score || 0)),
        avgReach: avg(ins.map((x) => x.reach || 0)),
        avgWatchTimeMs: watchTimes.length > 0 ? avg(watchTimes) : null,
        avgSkipRatePct: skipRates.length > 0 ? avg(skipRates) : null,
        avgCompletionPct: completions.length > 0 ? avg(completions) : null,
        avgShares: avg(ins.map((x) => x.shares || 0)),
        avgSaved: avg(ins.map((x) => x.saved || 0)),
      };
    })
    .sort((a, b) => {
      // Favor lower skip rate when both have skip data, otherwise higher engagement score
      if (typeof a.avgSkipRatePct === 'number' && typeof b.avgSkipRatePct === 'number' && a.avgSkipRatePct !== b.avgSkipRatePct) {
        return a.avgSkipRatePct - b.avgSkipRatePct;
      }
      return b.avgEngagementScore - a.avgEngagementScore;
    });

  // Retention-driven coaching summary (arms automatically once v2ReelsAnalyzed >= 15)
  const qualifiedV2Reels = v2Reels.filter((e) => (e.insights.reach || 0) >= MIN_QUALIFIED_REACH);
  const v2SkipRates = qualifiedV2Reels
    .map((e) => e.insights.reels_skip_rate)
    .filter((v) => typeof v === 'number');
  const v2WatchTimes = qualifiedV2Reels
    .map((e) => e.insights.ig_reels_avg_watch_time)
    .filter((v) => typeof v === 'number');
  const v2Completions = qualifiedV2Reels
    .filter((e) => typeof e.insights.ig_reels_avg_watch_time === 'number' && e.insights.ig_reels_avg_watch_time > 0)
    .map((e) => (e.insights.ig_reels_avg_watch_time / ((Number(e.reelDurationSec) || 15) * 1000)) * 100);

  const mapCoachEntry = (e) => ({
    headline: e.headline || e.title,
    seriesFranchise: e.seriesFranchise || 'BIG_STORY',
    hookArchetype: e.hookArchetype || 'entity_stakes',
    visualTemplate: String(e.visualTemplate || 'HERO_PHOTO').toUpperCase(),
    reach: e.insights.reach || 0,
    skipRatePct: typeof e.insights.reels_skip_rate === 'number' ? round2(e.insights.reels_skip_rate) : null,
    watchTimeSec:
      typeof e.insights.ig_reels_avg_watch_time === 'number'
        ? round2(e.insights.ig_reels_avg_watch_time / 1000)
        : null,
    shares: e.insights.shares || 0,
    saved: e.insights.saved || 0,
    score: e.insights.engagement_score || 0,
  });

  const reelsWithSkip = qualifiedV2Reels.filter((e) => typeof e.insights.reels_skip_rate === 'number');
  const winnerCandidates =
    reelsWithSkip.length >= 2
      ? [...reelsWithSkip].sort(
          (a, b) =>
            a.insights.reels_skip_rate - b.insights.reels_skip_rate ||
            (b.insights.ig_reels_avg_watch_time || 0) - (a.insights.ig_reels_avg_watch_time || 0)
        )
      : [...qualifiedV2Reels].sort(
          (a, b) =>
            (b.insights.engagement_score || 0) - (a.insights.engagement_score || 0) ||
            (b.insights.reach || 0) - (a.insights.reach || 0)
        );

  const retentionWinners = winnerCandidates.slice(0, 3).map(mapCoachEntry);
  const winnerHeadlines = new Set(retentionWinners.map((w) => w.headline));
  const loserCandidates =
    reelsWithSkip.length >= 2
      ? [...reelsWithSkip]
          .filter((e) => !winnerHeadlines.has(e.headline || e.title))
          .sort(
            (a, b) =>
              b.insights.reels_skip_rate - a.insights.reels_skip_rate ||
              (a.insights.ig_reels_avg_watch_time || 0) - (b.insights.ig_reels_avg_watch_time || 0)
          )
      : [...qualifiedV2Reels]
          .filter((e) => !winnerHeadlines.has(e.headline || e.title))
          .sort((a, b) => (a.insights.engagement_score || 0) - (b.insights.engagement_score || 0));

  const retentionLosers = loserCandidates.slice(0, 3).map(mapCoachEntry);

  const retentionCoaching = {
    active: v2ReelsAnalyzed >= 15,
    minV2ReelsRequired: 15,
    v2ReelsAnalyzed,
    avgV2SkipRatePct: v2SkipRates.length > 0 ? avg(v2SkipRates) : null,
    avgV2WatchTimeMs: v2WatchTimes.length > 0 ? avg(v2WatchTimes) : null,
    avgV2CompletionPct: v2Completions.length > 0 ? avg(v2Completions) : null,
    winners: retentionWinners,
    losers: retentionLosers,
  };

  // YouTube Shorts cross-platform rollup (populated when YT Shorts stats are synced)
  const ytTracked = allPosts.filter((e) => e.youtubeVideoId && e.youtubeInsights);
  const ytTotalViews = ytTracked.reduce((sum, e) => sum + Number(e.youtubeInsights.views || 0), 0);
  const ytTotalLikes = ytTracked.reduce((sum, e) => sum + Number(e.youtubeInsights.likes || 0), 0);
  const ytTotalComments = ytTracked.reduce((sum, e) => sum + Number(e.youtubeInsights.comments || 0), 0);
  const youtubeSummary = {
    totalShortsTracked: ytTracked.length,
    totalViews: ytTotalViews,
    avgViews: ytTracked.length > 0 ? round2(ytTotalViews / ytTracked.length) : 0,
    totalLikes: ytTotalLikes,
    totalComments: ytTotalComments,
    topShorts: [...ytTracked]
      .sort((a, b) => (b.youtubeInsights.views || 0) - (a.youtubeInsights.views || 0))
      .slice(0, 5)
      .map((e) => ({
        headline: e.headline || e.title,
        youtubeVideoId: e.youtubeVideoId,
        youtubeUrl: e.youtubeUrl || `https://www.youtube.com/shorts/${e.youtubeVideoId}`,
        visualTemplate: String(e.visualTemplate || 'HERO_PHOTO').toUpperCase(),
        views: Number(e.youtubeInsights.views || 0),
        likes: Number(e.youtubeInsights.likes || 0),
        comments: Number(e.youtubeInsights.comments || 0),
        privacyStatus: e.youtubeInsights.privacyStatus || null,
      })),
  };

  const languageComparison = {};
  for (const lang of ['en', 'hi']) {
    const items = analyzed.filter(
      (e) => (e.format || 'image') === 'reel' && !e.deleted && (e.language === 'hi' ? 'hi' : 'en') === lang
    );
    const ins = items.map((i) => i.insights);
    const qualified = ins.filter((x) => (x.reach || 0) >= MIN_QUALIFIED_REACH);
    const watchTimes = ins.map((x) => x.ig_reels_avg_watch_time).filter((v) => typeof v === 'number');
    const skipRates = ins.map((x) => x.reels_skip_rate).filter((v) => typeof v === 'number');
    const completionPcts = items
      .filter((e) => typeof e.insights.ig_reels_avg_watch_time === 'number' && e.insights.ig_reels_avg_watch_time > 0)
      .map((e) => (e.insights.ig_reels_avg_watch_time / ((Number(e.reelDurationSec) || 15) * 1000)) * 100);
    languageComparison[lang] = {
      posts: items.length,
      qualifiedPosts: qualified.length,
      avgReach: avg(ins.map((x) => x.reach || 0)),
      avgLikes: avg(ins.map((x) => x.likes || 0)),
      avgComments: avg(ins.map((x) => x.comments || 0)),
      avgShares: avg(ins.map((x) => x.shares || 0)),
      avgSaved: avg(ins.map((x) => x.saved || 0)),
      avgEngagementScore: avg(ins.map((x) => x.engagement_score || 0)),
      ...(watchTimes.length > 0 ? { avgWatchTimeMs: avg(watchTimes) } : {}),
      ...(skipRates.length > 0 ? { avgSkipRatePct: avg(skipRates) } : {}),
      ...(completionPcts.length > 0 ? { avgCompletionPct: avg(completionPcts) } : {}),
    };
  }

  const formatGroups = {};
  for (const fmt of ['reel', 'carousel', 'image']) {
    const items = analyzed.filter((e) => (e.format || 'image') === fmt);
    const ins = items.map((i) => i.insights);
    const qualified = ins.filter((x) => (x.reach || 0) >= MIN_QUALIFIED_REACH);
    const plays = ins.map((x) => x.plays).filter((v) => typeof v === 'number');
    const watchTimes = ins.map((x) => x.ig_reels_avg_watch_time).filter((v) => typeof v === 'number');
    const skipRates = ins.map((x) => x.reels_skip_rate).filter((v) => typeof v === 'number');
    const completionPcts = items
      .filter((e) => typeof e.insights.ig_reels_avg_watch_time === 'number' && e.insights.ig_reels_avg_watch_time > 0)
      .map((e) => (e.insights.ig_reels_avg_watch_time / ((Number(e.reelDurationSec) || 15) * 1000)) * 100);
    const rewatchRatios = items
      .filter((e) => typeof e.insights.plays === 'number' && (e.insights.reach || 0) >= MIN_QUALIFIED_REACH)
      .map((e) => e.insights.plays / e.insights.reach);

    formatGroups[fmt] = {
      posts: items.length,
      qualifiedPosts: qualified.length,
      avgReach: avg(ins.map((x) => x.reach || 0)),
      avgSaved: avg(ins.map((x) => x.saved || 0)),
      avgShares: avg(ins.map((x) => x.shares || 0)),
      avgLikes: avg(ins.map((x) => x.likes || 0)),
      avgComments: avg(ins.map((x) => x.comments || 0)),
      avgEngagementRate: avg(ins.map((x) => x.engagement_rate || 0)),
      avgEngagementScore: avg(ins.map((x) => x.engagement_score || 0)),
      ...(fmt === 'reel' && plays.length > 0 ? { avgPlays: avg(plays) } : {}),
      ...(fmt === 'reel' && watchTimes.length > 0 ? { avgWatchTimeMs: avg(watchTimes) } : {}),
      ...(fmt === 'reel' && skipRates.length > 0 ? { avgSkipRatePct: avg(skipRates) } : {}),
      ...(fmt === 'reel' && completionPcts.length > 0 ? { avgCompletionPct: avg(completionPcts) } : {}),
      ...(fmt === 'reel' && rewatchRatios.length > 0 ? { avgRewatchRatio: avg(rewatchRatios) } : {}),
    };
  }

  let formatInsight = '';
  const reelStats = formatGroups.reel;
  const carouselStats = formatGroups.carousel;
  if (reelStats.posts > 0 && carouselStats.posts > 0) {
    const reachRatio = carouselStats.avgReach > 0 ? round2(reelStats.avgReach / carouselStats.avgReach) : null;
    if (reelStats.avgReach >= Math.max(25, carouselStats.avgReach * 3) && carouselStats.avgSaved < 1) {
      formatInsight = `Reels strongly dominate discovery (${reelStats.avgReach} avg reach${reachRatio ? `, ~${reachRatio}x` : ''} vs Carousels at ${carouselStats.avgReach} avg reach; score ${reelStats.avgEngagementScore} vs ${carouselStats.avgEngagementScore}). Default to "reel" and reserve "carousel" only for rare high-save multi-point explainers.`;
    } else if (carouselStats.avgEngagementScore > reelStats.avgEngagementScore && carouselStats.qualifiedPosts > 0) {
      formatInsight = `Carousels are competing strongly (score ${carouselStats.avgEngagementScore}, avgReach ${carouselStats.avgReach}, avgSaved ${carouselStats.avgSaved}) vs Reels (score ${reelStats.avgEngagementScore}, avgReach ${reelStats.avgReach}).`;
    } else {
      formatInsight = `Reels average ${reelStats.avgReach} reach (score ${reelStats.avgEngagementScore}) vs Carousels at ${carouselStats.avgReach} reach (score ${carouselStats.avgEngagementScore}).`;
    }
  }

  // Calibration: compare Gemini's initial viralScore (1-10) vs actual engagement_score
  // Exclude low-reach format failures (< MIN_QUALIFIED_REACH) so 1-reach carousels do not distort headline calibration.
  const allScored = analyzed.filter((e) => Number.isFinite(Number(e.viralScore)));
  const calibrated = allScored.filter((e) => (e.insights.reach || 0) >= MIN_QUALIFIED_REACH);
  const excludedLowReachPosts = allScored.length - calibrated.length;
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
      avgEngagementRate: avg(items.map((x) => x.insights.engagement_rate || 0)),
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

  let calibrationInsight = `Not enough reach-qualified posts (reach >= ${MIN_QUALIFIED_REACH}) with saved viralScore yet; calibration will populate automatically as posts mature past 24h.`;
  if (calibrated.length >= 3) {
    const highAvg = avg(highPredicted.map((e) => e.insights.engagement_score));
    const midAvg = avg(midPredicted.map((e) => e.insights.engagement_score));
    const excludedNote =
      excludedLowReachPosts > 0 ? ` (${excludedLowReachPosts} low-reach post(s) excluded)` : '';
    if (highPredicted.length > 0 && midPredicted.length > 0) {
      calibrationInsight =
        highAvg >= midAvg
          ? `Well-calibrated on reach-qualified posts: 9-10 picks average ${highAvg} score vs ${midAvg} for 7-8 picks (r=${correlation ?? 'n/a'})${excludedNote}.`
          : `Recalibrate needed: 7-8 picks (${midAvg}) are outperforming 9-10 picks (${highAvg}) on reach-qualified posts; favor real audience triggers (r=${correlation ?? 'n/a'})${excludedNote}.`;
    } else {
      calibrationInsight = `Tracked ${calibrated.length} reach-qualified scored posts (Pearson r=${correlation ?? 'n/a'})${excludedNote}.`;
    }
  }

  const qualifiedForWinners = analyzed.filter((e) => (e.insights.reach || 0) >= MIN_QUALIFIED_REACH);
  const winnerPool = qualifiedForWinners.length > 0 ? qualifiedForWinners : analyzed;
  const topPosts = [...winnerPool]
    .sort((a, b) => {
      if ((b.insights.engagement_score || 0) !== (a.insights.engagement_score || 0)) {
        return (b.insights.engagement_score || 0) - (a.insights.engagement_score || 0);
      }
      return (b.insights.reach || 0) - (a.insights.reach || 0);
    })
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
      engagement_rate: e.insights.engagement_rate,
      engagement_score: e.insights.engagement_score,
      postedAt: e.postedAt,
    }));

  return {
    generatedAt: new Date().toISOString(),
    accountFollowers: accountStats.accountFollowers ?? null,
    accountMediaCount: accountStats.accountMediaCount ?? null,
    totalPublished: allPosts.length,
    analyzedPosts: analyzed.length,
    v2ReelsAnalyzed,
    minQualifiedReach: MIN_QUALIFIED_REACH,
    minReliableReach: MIN_RELIABLE_REACH,
    scoringFormula:
      'rate = ((shares*4 + saved*3 + comments*2 + likes) / (reach + 200)) * 100; score = rate + (reach >= 25 ? 1.5*log10(reach/10) + reelRetentionBonus : 0)',
    formatInsight,
    topGenres,
    topTriggerTypes,
    topSeriesFranchises,
    topHookArchetypes,
    topVisualTemplates,
    retentionCoaching,
    youtubeSummary,
    languageComparison,
    formatComparison: formatGroups,
    viralScoreCalibration: {
      calibratedPosts: calibrated.length,
      excludedLowReachPosts,
      pearsonCorrelation: correlation,
      highScoreAvgEngagement: avg(highPredicted.map((e) => e.insights.engagement_score)),
      midScoreAvgEngagement: avg(midPredicted.map((e) => e.insights.engagement_score)),
      byPredictedScore,
      insight: calibrationInsight,
    },
    topPosts,
  };
}

export async function runAnalytics({ recomputeOnly = false } = {}) {
  const store = await loadPostedStore();
  const prevAccountStats = await readExistingAccountStats();

  if (recomputeOnly) {
    console.log('=== The Adhikar India — Offline Analytics Recompute ===');
    let recomputedCount = 0;
    for (const entry of store.posted || []) {
      if (entry.insights && typeof entry.insights.reach === 'number') {
        entry.insights = normalizeInsightsScores(entry.insights, entry);
        recomputedCount++;
      }
    }
    await savePostedStore(store, config.postedFile);
    const summary = buildPerformanceSummary(store, prevAccountStats);
    await fs.writeFile(config.performanceSummaryFile, JSON.stringify(summary, null, 2) + '\n', 'utf8');
    console.log(
      `[analytics] Recomputed scores for ${recomputedCount} post(s) in posted.json and regenerated performance_summary.json (reelAvgScore=${summary.formatComparison.reel.avgEngagementScore}, avgCompletion=${summary.formatComparison.reel.avgCompletionPct ?? 'n/a'}%, carouselAvgScore=${summary.formatComparison.carousel.avgEngagementScore}).`
    );
    return summary;
  }

  requireEnv(['IG_ACCESS_TOKEN']);
  console.log('=== The Adhikar India — Meta Graph API Analytics Sync ===');

  const liveAccountStats = await fetchAccountStats();
  const accountStats = {
    accountFollowers: liveAccountStats.accountFollowers ?? prevAccountStats.accountFollowers ?? null,
    accountMediaCount: liveAccountStats.accountMediaCount ?? prevAccountStats.accountMediaCount ?? null,
  };
  if (accountStats.accountFollowers !== null) {
    console.log(
      `[analytics] Account stats: followers=${accountStats.accountFollowers}, media=${accountStats.accountMediaCount ?? 'n/a'}`
    );
  }

  const nowMs = Date.now();

  const eligible = (store.posted || []).filter((entry) => {
    if (!entry.instagramMediaId) return false;
    if (entry.status === 'skipped' || entry.deleted) return false;
    const ts = entry.postedAt ? Date.parse(entry.postedAt) : 0;
    if (ts <= 0) return false;
    const ageMs = nowMs - ts;
    if (ageMs < MIN_AGE_MS) return false;
    // Cap active daily re-polling to 30 days (allow one-time backfill only if insights are missing)
    return ageMs <= MAX_AGE_MS || !entry.insights;
  });

  console.log(
    `[analytics] Found ${eligible.length} published post(s) in active 6h-30d window with Instagram Media IDs (out of ${store.posted.length} total records).`
  );

  let updatedCount = 0;
  let failedCount = 0;
  const runState = { insightsPermissionDenied: false };

  for (const entry of eligible) {
    try {
      const result = await fetchMediaInsights(entry, runState);
      if (result?.deleted) {
        entry.deleted = true;
        console.log(
          `  • [DELETED] Marked media ${entry.instagramMediaId} ("${(entry.headline || entry.title || '').slice(0, 42)}") as deleted — will skip future polls.`
        );
        continue;
      }
      if (result?.insights) {
        entry.insights = result.insights;
        if (!entry.format && result.detectedFormat) {
          entry.format = result.detectedFormat;
        }
        updatedCount++;
        const r = result.insights;
        const reelExtra =
          r.plays !== undefined || r.ig_reels_avg_watch_time !== undefined
            ? ` | views=${r.plays ?? '-'} avgWatch=${r.ig_reels_avg_watch_time ? `${(r.ig_reels_avg_watch_time / 1000).toFixed(1)}s` : '-'}${r.reels_skip_rate !== undefined ? ` skip=${r.reels_skip_rate}%` : ''}`
            : '';
        console.log(
          `  • [${entry.format || 'image'}] "${(entry.headline || entry.title || '').slice(0, 48)}" -> reach=${r.reach} shares=${r.shares} saved=${r.saved} likes=${r.likes} comments=${r.comments} rate=${r.engagement_rate} score=${r.engagement_score}${reelExtra}`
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

  // Ensure any pre-existing analyzed records not refreshed in this pass also use the current formula
  for (const entry of store.posted || []) {
    if (entry.insights && typeof entry.insights.reach === 'number') {
      entry.insights = normalizeInsightsScores(entry.insights, entry);
    }
  }

  // Sync YouTube Shorts views/likes/comments in a single 1-unit batch API call (non-fatal)
  if (isYoutubeConfigured()) {
    const ytEntries = (store.posted || []).filter((e) => e.youtubeVideoId && e.status !== 'skipped' && !e.deleted);
    if (ytEntries.length > 0) {
      try {
        const ytStats = await fetchYoutubeVideoStats(ytEntries.map((e) => e.youtubeVideoId));
        let ytUpdated = 0;
        for (const entry of ytEntries) {
          if (ytStats[entry.youtubeVideoId]) {
            entry.youtubeInsights = ytStats[entry.youtubeVideoId];
            ytUpdated++;
          }
        }
        console.log(`[analytics] Synced YouTube Shorts stats for ${ytUpdated}/${ytEntries.length} Short(s) (1 quota unit).`);
      } catch (ytErr) {
        console.warn(`[analytics] YouTube Shorts stats sync skipped (non-fatal): ${ytErr.message}`);
      }
    }
  }

  await savePostedStore(store, config.postedFile);

  const summary = buildPerformanceSummary(store, accountStats);
  await fs.writeFile(config.performanceSummaryFile, JSON.stringify(summary, null, 2) + '\n', 'utf8');

  console.log(
    `[analytics] Saved insights for ${updatedCount}/${eligible.length} post(s) (${failedCount} failed) to posted.json.`
  );
  console.log(
    `[analytics] Wrote performance_summary.json (analyzed=${summary.analyzedPosts}, reelAvgScore=${summary.formatComparison.reel.avgEngagementScore}, carouselAvgScore=${summary.formatComparison.carousel.avgEngagementScore}).`
  );
  return summary;
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const recomputeOnly = process.argv.includes('--recompute');
  runAnalytics({ recomputeOnly })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[analytics] Fatal error:', err.message);
      process.exit(1);
    });
}
