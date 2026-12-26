import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from './src/config.js';
import { fetchLatestNews, hydrateArticleMedia } from './src/newsFetcher.js';
import {
  loadPostedStore,
  isDuplicateArticle,
  recordArticle,
  getRecentTopics,
  getRecentPublishedGenres,
  getRecentPublishedLanguages,
  getMinutesSinceLastPublish,
  getBreakingPublishStats,
  getPublishCountInWindow,
} from './src/deduplicator.js';
import { resolvePostLanguage } from './index.js';
import { formatEditorialWithGemini, selectMostViralCandidates } from './src/aiFormatter.js';
import { renderPost, renderCarousel } from './src/renderer.js';
import { generateReel } from './src/reelGenerator.js';
import { requestTelegramApproval } from './src/telegramGate.js';
import {
  publishToInstagram,
  buildOpeningDebateComment,
  postOpeningComment,
} from './src/instagramPublisher.js';
import { publishShortToYouTube, isYoutubeConfigured } from './src/youtubePublisher.js';

const CACHE_FILE = path.join(config.outputDir, 'breaking_candidates.json');

// Deterministic safety tripwire: violent crime, riots, terror, or unverified allegations
// MUST NEVER auto-publish as unreviewed Breaking Reels (routed to Telegram sendVideo or skipped).
export const SENSITIVE_BREAKING_REGEX =
  /\b(shot\s+dead|murder(?:ed|s)?|killed|killing|rape(?:d)?|gangrape|riot(?:s|ing)?|communal|terror(?:ist|ism|ists)?|encounter|suicide|lynch(?:ed|ing)?|bomb\s+blast|blast\s+kills|molest(?:ed|ation)?|sexual\s+assault|allegedly|accused\s+of|arrested\s+for\s+(?:murder|rape|fraud))\b/i;

export function assessBreakingSafety(article = {}, editorial = {}) {
  const combined = [
    article.title,
    editorial.headline,
    editorial.subheadline,
    article.summary?.slice(0, 400),
  ]
    .filter(Boolean)
    .join(' ');
  const regexMatch = combined.match(SENSITIVE_BREAKING_REGEX);
  const geminiSensitive = String(article.sensitivityTier || '').toLowerCase() === 'sensitive_review';
  if (regexMatch || geminiSensitive) {
    const reasons = [];
    if (regexMatch) reasons.push(`keyword "${regexMatch[0]}"`);
    if (geminiSensitive) reasons.push('Gemini sensitivity_tier=sensitive_review');
    return { sensitive: true, reason: reasons.join(' + ') };
  }
  return { sensitive: false, reason: 'safe_auto' };
}

function parseArgs(argv) {
  const flags = {
    scanOnly: argv.includes('--scan-only'),
    publishCached: argv.includes('--publish-cached'),
    renderOnly: argv.includes('--render-only'),
    force: argv.includes('--force') || process.env.FORCE_BREAKING === 'true',
    format: config.breakingPostFormat,
    language: config.postLanguage,
    minOutlets: config.breakingMinOutlets,
    maxAgeMinutes: config.breakingMaxAgeMinutes,
  };

  const fmtArg = argv.find((a) => a.startsWith('--format='));
  if (fmtArg) {
    const val = fmtArg.split('=')[1].trim().toLowerCase();
    if (['image', 'carousel', 'reel'].includes(val)) flags.format = val;
  }

  const langArg = argv.find((a) => a.startsWith('--lang='));
  if (langArg) {
    const val = langArg.split('=')[1].trim().toLowerCase();
    if (['auto', 'en', 'hi'].includes(val)) flags.language = val;
  }

  const minOutletsArg = argv.find((a) => a.startsWith('--min-outlets='));
  if (minOutletsArg) {
    const n = Number(minOutletsArg.split('=')[1]);
    if (Number.isInteger(n) && n >= 2) flags.minOutlets = n;
  }

  const maxAgeArg = argv.find((a) => a.startsWith('--max-age-minutes='));
  if (maxAgeArg) {
    const n = Number(maxAgeArg.split('=')[1]);
    if (Number.isFinite(n) && n >= 15) flags.maxAgeMinutes = n;
  }

  return flags;
}

export function parseTrafficNumber(raw = '') {
  const s = String(raw || '').trim().toUpperCase().replace(/,/g, '').replace(/\+/g, '');
  if (!s) return 0;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([KM])?$/);
  if (!m) {
    const digits = s.replace(/[^\d]/g, '');
    return digits ? Number(digits) : 0;
  }
  const base = Number(m[1]);
  if (m[2] === 'M') return Math.round(base * 1_000_000);
  if (m[2] === 'K') return Math.round(base * 1_000);
  return Math.round(base);
}

async function writeGithubOutput(key, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  try {
    await fs.appendFile(outPath, `${key}=${value}\n`, 'utf8');
  } catch (err) {
    console.warn(`[breaking] Could not write GITHUB_OUTPUT: ${err.message}`);
  }
}

/**
 * Deduplicates breaking wave articles that represent the same event (detected via shared corroborating links
 * or distinctive title tokens) and keeps the cleanest, highest-photo-priority representative per event.
 */
function pickDistinctBreakingWaves(candidates) {
  const ranked = [...candidates].sort((a, b) => {
    const waveDiff = (b.sourceClusterCount || 1) - (a.sourceClusterCount || 1);
    if (waveDiff !== 0) return waveDiff;
    const prioDiff = (a.photoQualityPriority || 2) - (b.photoQualityPriority || 2);
    if (prioDiff !== 0) return prioDiff;
    return (b.pubTimestamp || 0) - (a.pubTimestamp || 0);
  });

  const picked = [];
  const seenLinks = new Set();

  for (const item of ranked) {
    if (seenLinks.has(item.link)) continue;
    const overlapsExisting = (item.corroboratingLinks || []).some((u) => seenLinks.has(u));
    if (overlapsExisting) continue;

    picked.push(item);
    seenLinks.add(item.link);
    for (const u of item.corroboratingLinks || []) {
      seenLinks.add(u);
    }
    if (picked.length >= 6) break;
  }

  return picked;
}

/**
 * Zero-Gemini-cost Tier-1 Breaking News Radar scan.
 * Triggers ONLY when an unposted ultra-fresh story crosses either:
 *   A) Multi-source wave: >= BREAKING_MIN_OUTLETS (default 4) distinct Indian publications within 90 min
 *   B) Mega Google Trends India spike: traffic >= 20,000+ AND >= 2 confirming Indian outlets within 90 min
 */
async function runRadarScan(store, flags) {
  if (!flags.force && !flags.renderOnly) {
    const publishedLast24h = getPublishCountInWindow(store, 24);
    if (publishedLast24h >= config.maxTotalPostsPerDay) {
      console.log(
        `[breaking] Total daily post cap reached (${publishedLast24h}/${config.maxTotalPostsPerDay} in last 24h). Exiting silently.`
      );
      return { triggered: false, candidates: [] };
    }
    const breakingStats = getBreakingPublishStats(store, 24);
    if (breakingStats.countInWindow >= config.maxBreakingPerDay) {
      console.log(
        `[breaking] Daily breaking cap reached (${breakingStats.countInWindow}/${config.maxBreakingPerDay} in last 24h). Exiting silently.`
      );
      return { triggered: false, candidates: [] };
    }
    if (breakingStats.minutesSinceLastBreaking < config.minBreakingIntervalMinutes) {
      console.log(
        `[breaking] Breaking cooldown active (last breaking post ${Math.round(breakingStats.minutesSinceLastBreaking)}m ago; min ${config.minBreakingIntervalMinutes}m). Exiting silently.`
      );
      return { triggered: false, candidates: [] };
    }
    const minsSinceAny = getMinutesSinceLastPublish(store);
    if (minsSinceAny < config.minAnyPostBeforeBreakingMinutes) {
      console.log(
        `[breaking] Regular post published ${Math.round(minsSinceAny)}m ago (< ${config.minAnyPostBeforeBreakingMinutes}m buffer). Waiting for next scan.`
      );
      return { triggered: false, candidates: [] };
    }
  }

  // Fetch articles within maxAgeHours slightly wider than breaking window so multi-source clustering
  // captures outlets that broke the story 30-90 mins earlier, then strictly filter by maxAgeMinutes
  const fetchWindowHours = Math.max(2, Math.ceil((flags.maxAgeMinutes * 1.5) / 60));
  const freshArticles = await fetchLatestNews({
    maxAgeHours: fetchWindowHours,
    allowExtendedFallback: false,
  });

  if (freshArticles.length === 0) {
    console.log('[breaking] No ultra-fresh articles in radar window. Exiting silently.');
    return { triggered: false, candidates: [] };
  }

  const now = Date.now();
  const maxAgeMs = flags.maxAgeMinutes * 60 * 1000;
  let maxWaveSeen = 1;

  const qualifying = [];

  for (const article of freshArticles) {
    if (article.sourceClusterCount > maxWaveSeen) {
      maxWaveSeen = article.sourceClusterCount;
    }

    const ageMs = Math.max(0, now - (article.pubTimestamp || 0));
    if (ageMs > maxAgeMs) continue;

    const dupCheck = isDuplicateArticle(article, store);
    if (dupCheck.duplicate) continue;

    const trafficNum = parseTrafficNumber(article.trendTraffic);
    const isMultiSourceWave = (article.sourceClusterCount || 1) >= flags.minOutlets;
    const isMegaTrendConfirmed =
      Boolean(article.trendingTopic) &&
      trafficNum >= config.breakingMinTrendTraffic &&
      (article.sourceClusterCount || 1) >= 2;

    if (isMultiSourceWave || isMegaTrendConfirmed) {
      qualifying.push({
        ...article,
        ageMinutes: Math.round(ageMs / 60000),
        breakingTriggerReason: isMultiSourceWave
          ? `WAVE:${article.sourceClusterCount}x outlets in ${Math.round(ageMs / 60000)}m`
          : `TREND:"${article.trendingTopic}" (${article.trendTraffic}) + ${article.sourceClusterCount}x outlets`,
      });
    }
  }

  const distinctWaves = pickDistinctBreakingWaves(qualifying);

  if (distinctWaves.length === 0) {
    console.log(
      `[breaking] Radar clear — scanned ${freshArticles.length} fresh articles (max wave=${maxWaveSeen}x, threshold=${flags.minOutlets}x within ${flags.maxAgeMinutes}m). 0 Gemini calls used.`
    );
    return { triggered: false, candidates: [] };
  }

  console.log(`[breaking] 🚨 TIER-1 BREAKING RADAR TRIGGERED (${distinctWaves.length} distinct wave(s)):`);
  for (const w of distinctWaves) {
    console.log(`  • [${w.breakingTriggerReason}] "${w.title}" (${w.source})`);
  }

  return { triggered: true, candidates: distinctWaves };
}

async function publishBreakingCandidates(candidates, store, flags) {
  await fs.mkdir(config.outputDir, { recursive: true });

  const recentTopics = getRecentTopics(store);
  const recentGenres = getRecentPublishedGenres(store, 6);

  console.log(
    `[breaking] Verifying ${candidates.length} breaking wave(s) via Gemini (strict bar >= ${config.breakingMinViralScore}/10)...`
  );
  const verifiedQueue = await selectMostViralCandidates(candidates, {
    minScore: config.breakingMinViralScore,
    maxInspect: candidates.length,
    recentTopics,
    recentGenres,
  });

  if (verifiedQueue.length === 0) {
    console.log(
      `[breaking] No candidate cleared the strict >= ${config.breakingMinViralScore}/10 India-first breaking gate. Skipping publish.`
    );
    return false;
  }

  const targetFormat = flags.format || 'reel';

  for (const rawArticle of verifiedQueue) {
    const dupCheck = isDuplicateArticle(rawArticle, store);
    if (dupCheck.duplicate) {
      console.log(`[breaking] Skipping duplicate (${dupCheck.reason}): "${rawArticle.title}"`);
      continue;
    }

    try {
      console.log(
        `[breaking] Hydrating media for Tier-1 pick (${rawArticle.viralScore}/10 | ${rawArticle.breakingTriggerReason}): "${rawArticle.title}"`
      );
      const maxImages = targetFormat === 'reel' ? 3 : 1;
      const article = await hydrateArticleMedia(rawArticle, { maxImages });
      if (!article) {
        console.log('[breaking] Skipping candidate (no clean verified high-res photo).');
        continue;
      }

      const resolvedDup = isDuplicateArticle(article, store);
      if (resolvedDup.duplicate) {
        console.log(`[breaking] Skipping resolved duplicate (${resolvedDup.reason}): ${article.link}`);
        continue;
      }

      const recentLanguages = getRecentPublishedLanguages(store, 4);
      const targetLanguage = resolvePostLanguage(flags.language, recentLanguages);
      const editorial = await formatEditorialWithGemini(
        {
          ...article,
          categoryHint: 'BREAKING',
        },
        { language: targetLanguage }
      );
      // Always stamp crimson BREAKING badge for instant Story-share urgency
      editorial.category_tag = 'BREAKING';

      console.log(
        `[breaking] Editorial ready -> [BREAKING | ${editorial.language.toUpperCase()}] "${editorial.headline}" (${editorial.headline.length} chars, highlights=${JSON.stringify(editorial.highlight_words)})`
      );

      const stamp = Date.now();
      const imageSource = article.imageDataUri || article.imageUrl;
      let renderResult = null;
      let reelTelemetry = {};

      if (targetFormat === 'reel') {
        const reel = await generateReel({
          editorial,
          imageUrl: imageSource,
          imageBuffer: article.imageBuffer || null,
          images: article.images || [],
          outputDir: config.outputDir,
          prefix: `breaking_reel_${stamp}`,
          fastBreakingMode: true,
        });
        renderResult = {
          format: 'reel',
          videoPath: reel.videoPath,
          coverImagePath: reel.coverPath,
        };
        reelTelemetry = {
          reelDurationSec: reel.durationSec,
          distinctPhotoCount: reel.distinctPhotoCount,
          visualTemplate: reel.visualTemplate,
          voiceoverProvider: reel.voiceoverProvider,
          voiceoverModel: reel.voiceoverModel,
          voiceoverVoice: reel.voiceoverVoice,
        };
        console.log(
          `[breaking] Breaking Flash Reel saved (${reel.durationSec}s, bed=${reel.musicBed}, captions=${reel.hasKineticCaptions}): ${reel.videoPath}`
        );
      } else if (targetFormat === 'carousel') {
        const carousel = await renderCarousel({
          editorial,
          imageUrl: imageSource,
          source: String(article.source || '').split(' - ')[0].trim(),
          outputDir: config.outputDir,
          prefix: `breaking_carousel_${stamp}`,
        });
        renderResult = {
          format: 'carousel',
          imagePaths: carousel.slidePaths,
          coverImagePath: carousel.coverPath,
        };
        console.log(`[breaking] Breaking Carousel saved (${carousel.slideCount} slides): ${carousel.coverPath}`);
      } else {
        const outputPath = path.join(config.outputDir, `breaking_${stamp}.png`);
        await renderPost({
          category: 'BREAKING',
          headline: editorial.headline,
          highlightWords: editorial.highlight_words,
          subheadline: editorial.subheadline,
          imageUrl: imageSource,
          outputPath,
        });
        renderResult = {
          format: 'image',
          imagePath: outputPath,
        };
        console.log(`[breaking] Fast 4:5 BREAKING Card saved: ${outputPath}`);
      }

      if (flags.renderOnly) {
        console.log(`\n[breaking:render-only] Format: ${renderResult.format.toUpperCase()}`);
        console.log('[breaking:render-only] Trigger:', rawArticle.breakingTriggerReason);
        console.log('\n[breaking:render-only] Caption:\n' + editorial.instagram_caption);
        return true;
      }

      // Optional sensitive breaking review (OFF by default — all Breaking Radar waves auto-publish directly)
      const safety = config.breakingRequireSensitiveReview
        ? assessBreakingSafety(article, editorial)
        : { sensitive: false, reason: 'direct_auto' };
      let telegramNotifier = null;
      if (safety.sensitive) {
        console.log(
          `[breaking] ⚠️ Sensitive breaking wave flagged (${safety.reason}) — blocking blind auto-publish.`
        );
        if (!config.telegramBotToken || !config.telegramChatId) {
          console.warn(
            '[breaking] Telegram approval credentials not configured; safely skipping unreviewed sensitive breaking story.'
          );
          await recordArticle(store, {
            url: article.link,
            title: article.title,
            headline: editorial.headline,
            source: article.source,
            format: renderResult.format,
            engineVersion: 'v2',
            genre: article.genre,
            seriesFranchise: editorial.series_franchise,
            hookArchetype: editorial.hook_archetype,
            triggerType: article.triggerType,
            viralScore: article.viralScore,
            ...reelTelemetry,
            formatReason: `Skipped sensitive breaking (${safety.reason}; Telegram unconfigured)`,
            isBreaking: true,
            waveOutlets: article.sourceClusterCount,
            topicKey: article.topicKey,
            status: 'skipped',
          });
          continue;
        }

        try {
          const decision = await requestTelegramApproval({
            imagePath: renderResult.coverImagePath || renderResult.imagePath,
            videoPath: renderResult.format === 'reel' ? renderResult.videoPath : null,
            editorial: {
              ...editorial,
              category_tag: `BREAKING · ${renderResult.format.toUpperCase()}`,
            },
            article,
            headerNotice: `⚠️ SENSITIVE BREAKING REVIEW (${safety.reason})\nAuto-publish blocked — tap Approve to publish or Skip.`,
          });
          telegramNotifier = decision.notifyResult;
          if (!decision.approved) {
            console.log('[breaking] Sensitive breaking story skipped by editor on Telegram.');
            await recordArticle(store, {
              url: article.link,
              title: article.title,
              headline: editorial.headline,
              source: article.source,
              format: renderResult.format,
              engineVersion: 'v2',
              genre: article.genre,
              seriesFranchise: editorial.series_franchise,
              hookArchetype: editorial.hook_archetype,
              triggerType: article.triggerType,
              viralScore: article.viralScore,
              ...reelTelemetry,
              formatReason: `Skipped by editor on Telegram (${safety.reason})`,
              isBreaking: true,
              waveOutlets: article.sourceClusterCount,
              topicKey: article.topicKey,
              status: 'skipped',
            });
            await telegramNotifier('⏭️ Sensitive breaking story skipped.');
            continue;
          }
        } catch (gateErr) {
          console.warn(`[breaking] Sensitive breaking review did not approve (${gateErr.message}); safely skipping.`);
          continue;
        }
      }

      console.log(`[breaking] Publishing ${renderResult.format.toUpperCase()} BREAKING post to Instagram...`);
      const result = await publishToInstagram({
        ...renderResult,
        caption: editorial.instagram_caption,
      });

      const openingCommentMsg = buildOpeningDebateComment(editorial);
      const commentResult = openingCommentMsg
        ? await postOpeningComment({ mediaId: result.mediaId, message: openingCommentMsg })
        : { commentId: null };

      let ytResult = null;
      if (renderResult.format === 'reel' && renderResult.videoPath && isYoutubeConfigured()) {
        try {
          console.log('[breaking] Cross-posting BREAKING Reel to YouTube Shorts...');
          const yt = await publishShortToYouTube({
            videoPath: renderResult.videoPath,
            editorial,
            article,
          });
          if (!yt.skipped && yt.videoId) {
            ytResult = yt;
            console.log(`[breaking] ✅ Published BREAKING YouTube Short: ${yt.url}`);
          }
        } catch (ytErr) {
          console.warn(
            `[breaking] ⚠️ YouTube Shorts cross-post failed (non-fatal, IG already published): ${ytErr.message}`
          );
        }
      }

      await recordArticle(store, {
        url: article.link,
        title: article.title,
        headline: editorial.headline,
        source: article.source,
        format: renderResult.format,
        language: editorial.language || targetLanguage,
        engineVersion: 'v2',
        genre: article.genre,
        seriesFranchise: editorial.series_franchise,
        hookArchetype: editorial.hook_archetype,
        hasActionableChecklist: editorial.has_actionable_checklist,
        triggerType: article.triggerType,
        viralScore: article.viralScore,
        ...reelTelemetry,
        formatReason: `Tier-1 Breaking Radar (${rawArticle.breakingTriggerReason})`,
        isBreaking: true,
        waveOutlets: article.sourceClusterCount,
        topicKey: article.topicKey,
        status: 'published',
        instagramMediaId: result.mediaId,
        openingCommentId: commentResult?.commentId || null,
        youtubeVideoId: ytResult?.videoId || null,
        youtubeUrl: ytResult?.url || null,
      });

      console.log(
        `[breaking] ✅ Published BREAKING ${renderResult.format.toUpperCase()} to Instagram (IG ID: ${result.mediaId}${ytResult?.videoId ? `, YT ID: ${ytResult.videoId}` : ''}).`
      );
      if (telegramNotifier) {
        const ytLine = ytResult?.url ? `\nYouTube Short: ${ytResult.url}` : '';
        await telegramNotifier(
          `✅ Published BREAKING ${renderResult.format.toUpperCase()}!\nMedia ID: ${result.mediaId}${ytLine}`
        );
      }
      return true;
    } catch (err) {
      if (err.isFatalAccountError) throw err;
      console.error(`[breaking] Candidate failed ("${rawArticle.title}"): ${err.message}`);
    }
  }

  console.log('[breaking] Finished breaking publish attempt with 0 posts published.');
  return false;
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const modeLabel = flags.scanOnly
    ? 'SCAN-ONLY'
    : flags.publishCached
      ? 'PUBLISH-CACHED'
      : flags.renderOnly
        ? 'RENDER-ONLY'
        : 'RADAR+PUBLISH';
  console.log(
    `=== The Adhikar India — Breaking News Radar (mode=${modeLabel}, format=${flags.format}, wave>=${flags.minOutlets}x, window=${flags.maxAgeMinutes}m) ===`
  );

  await fs.mkdir(config.outputDir, { recursive: true });
  const store = await loadPostedStore();

  if (flags.scanOnly) {
    const scan = await runRadarScan(store, flags);
    if (scan.triggered) {
      await fs.writeFile(CACHE_FILE, JSON.stringify(scan.candidates, null, 2), 'utf8');
      await writeGithubOutput('triggered', 'true');
      await writeGithubOutput('wave_count', String(scan.candidates.length));
    } else {
      await fs.unlink(CACHE_FILE).catch(() => {});
      await writeGithubOutput('triggered', 'false');
    }
    return;
  }

  let candidates = [];
  if (flags.publishCached) {
    try {
      const raw = await fs.readFile(CACHE_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        candidates = parsed;
        console.log(`[breaking] Loaded ${candidates.length} cached breaking wave(s) from scan step.`);
      }
    } catch {
      console.log('[breaking] No cached radar payload found; running fresh scan...');
    }
  }

  if (candidates.length === 0) {
    const scan = await runRadarScan(store, flags);
    if (!scan.triggered) return;
    candidates = scan.candidates;
  }

  await publishBreakingCandidates(candidates, store, flags);
  await fs.unlink(CACHE_FILE).catch(() => {});
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[breaking] Fatal error:', err);
      process.exit(1);
    });
}
