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
  getRecentPublishedFormats,
  getRecentPublishedGenres,
  getRecentPublishedLanguages,
  getMinutesSinceLastPublish,
  getPublishCountInWindow,
} from './src/deduplicator.js';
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

function parseArgs(argv) {
  const flags = {
    auto: argv.includes('--auto'),
    dryRun: argv.includes('--dry-run'),
    renderOnly: argv.includes('--render-only'),
    force: argv.includes('--force') || process.env.FORCE_PUBLISH === 'true',
    maxPosts: config.maxPostsPerRun,
    format: config.postFormat,
    language: config.postLanguage,
  };

  const maxArg = argv.find((a) => a.startsWith('--max-posts='));
  if (maxArg) {
    const n = Number(maxArg.split('=')[1]);
    if (Number.isInteger(n) && n > 0) flags.maxPosts = n;
  }

  const fmtArg = argv.find((a) => a.startsWith('--format='));
  if (fmtArg) {
    const val = fmtArg.split('=')[1].trim().toLowerCase();
    if (['auto', 'carousel', 'reel', 'image'].includes(val)) {
      flags.format = val;
    }
  }

  const langArg = argv.find((a) => a.startsWith('--lang='));
  if (langArg) {
    const val = langArg.split('=')[1].trim().toLowerCase();
    if (['auto', 'en', 'hi'].includes(val)) {
      flags.language = val;
    }
  }

  return flags;
}

/**
 * Resolves standalone post language ('en' or 'hi').
 * In 'auto' mode, alternates cleanly against the most recently published post
 * so English and Hindi/Hinglish standalone Reels stay balanced for clear A/B telemetry.
 */
export function resolvePostLanguage(requestedLanguage, recentLanguages = []) {
  const req = String(requestedLanguage || 'auto').trim().toLowerCase();
  if (req === 'hi' || req === 'en') return req;
  const last = Array.isArray(recentLanguages) && recentLanguages.length > 0
    ? recentLanguages[recentLanguages.length - 1]
    : 'en';
  return last === 'hi' ? 'en' : 'hi';
}

async function loadAccountFollowers() {
  try {
    const raw = await fs.readFile(config.performanceSummaryFile, 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.accountFollowers === 'number' ? parsed.accountFollowers : 0;
  } catch {
    return 0;
  }
}

/**
 * Reel-first smart format selection driven by Gemini's recommended_format,
 * locked to 100% Reels during cold-start (accountFollowers < carouselUnlockFollowers)
 * so zero-follower feed formats never kill high-potential stories.
 */
export function resolvePostFormat(
  requestedFormat,
  recentFormats,
  article,
  {
    maxConsecutiveCarousels = config.maxConsecutiveCarousels,
    maxConsecutiveReels = config.maxConsecutiveReels,
    accountFollowers = null,
    carouselUnlockFollowers = config.carouselUnlockFollowers,
  } = {}
) {
  if (requestedFormat && requestedFormat !== 'auto') {
    return {
      format: requestedFormat,
      overriddenByGuardrail: false,
      formatReason: `Explicit format override (${requestedFormat}).`,
    };
  }

  // Cold-start protection: keep auto mode 100% Reels until follower base crosses unlock threshold
  if (
    carouselUnlockFollowers > 0 &&
    typeof accountFollowers === 'number' &&
    accountFollowers < carouselUnlockFollowers
  ) {
    return {
      format: 'reel',
      overriddenByGuardrail: false,
      formatReason: `Cold-start Reels lock (followers=${accountFollowers} < ${carouselUnlockFollowers}).`,
    };
  }

  const preferred = article?.recommendedFormat === 'carousel' ? 'carousel' : 'reel';
  const streakLimit = preferred === 'carousel' ? maxConsecutiveCarousels : maxConsecutiveReels;
  const recentWindow = Array.isArray(recentFormats) ? recentFormats.slice(-streakLimit) : [];

  if (
    streakLimit > 0 &&
    recentWindow.length === streakLimit &&
    recentWindow.every((fmt) => fmt === preferred)
  ) {
    const flipped = preferred === 'reel' ? 'carousel' : 'reel';
    const guardrailReason =
      preferred === 'carousel'
        ? `max ${streakLimit} consecutive carousel(s)`
        : `max ${streakLimit} consecutive reel(s)`;
    const baseReason = `Guardrail override (${guardrailReason}): switched from ${preferred} to ${flipped}.`;
    return {
      format: flipped,
      overriddenByGuardrail: true,
      preferred,
      guardrailReason,
      formatReason: article?.formatReason
        ? `${baseReason} (AI originally suggested ${preferred}: ${article.formatReason})`
        : baseReason,
    };
  }

  return {
    format: preferred,
    overriddenByGuardrail: false,
    formatReason: article?.formatReason || `Smart auto-selected ${preferred}.`,
  };
}

/**
 * Generates an offline/live sample dry-run (Cover, 5-slide Carousel, and 10s Motion Reel)
 * without requiring any external API keys.
 */
async function runDryRun(flags) {
  const dryLang = flags.language === 'hi' ? 'hi' : 'en';
  console.log(`=== The Adhikar India — Local Dry-Run Test (lang=${dryLang.toUpperCase()}) ===`);
  await fs.mkdir(config.outputDir, { recursive: true });

  const sampleArticle = {
    source: 'PIB India / The Hindu',
    link: 'https://pib.gov.in/PressReleasePage.aspx',
    title: 'Union Cabinet approves next phase of India Semiconductor Mission to boost domestic chip manufacturing',
  };

  const sampleEditorial =
    dryLang === 'hi'
      ? {
          language: 'hi',
          category_tag: 'RULE CHANGE',
          series_franchise: 'RULE_CHANGE_ALERT',
          series_label: 'RULE CHANGE',
          hook_archetype: 'stat_shock',
          dm_send_prompt: 'BHEJO UNKO JO TECH FIELD MEIN HAIN',
          has_actionable_checklist: false,
          caption_pointer: '',
          headline: 'INDIA MEIN AB BANENGE APNE CHIP PLANTS',
          highlight_words: ['APNE CHIP PLANTS'],
          subheadline: 'Cabinet ne semiconductor mission ke naye phase ko di manzoori',
          carousel_slides: [
            {
              eyebrow: 'BADA FAISLA',
              stat: 'PHASE 2',
              title: 'DOMESTIC CHIP PLANTS KO NAYA BUDGET',
              body: 'Union Cabinet ne India mein chip fabrication aur packaging units lagane ke liye naye incentives pass kiye hain.',
            },
            {
              eyebrow: 'KYU ZARURI HAI',
              stat: '90% IMPORT',
              title: 'FOREIGN CHIPS PAR DEPENDENCY KAM HOGI',
              body: 'Abhi India apne phones, EVs aur defence systems ke liye zyada advanced chips bahar se mangata hai.',
            },
            {
              eyebrow: 'YOUTH KE LIYE',
              stat: 'TECH JOBS',
              title: 'ENGINEERS KE LIYE NAYE CAREER OPTIONS',
              body: 'Naye design grants aur fast-track approvals se Indian engineers ke liye high-paying tech jobs khulengi.',
            },
          ],
          cta_question: 'Kya India 5 saal mein global chip hub ban payega, YES ya NO?',
          opening_comment: 'क्या भारत अगले 5 साल में ग्लोबल चिप मैन्युफैक्चरिंग हब बन पाएगा? YES या NO के साथ अपनी वजह नीचे कमेंट में लिखें।',
          reel_beats: [
            {
              tag: 'KYA HUA',
              stat: 'PHASE 2',
              text: 'Cabinet ne naye domestic chip plants ko clear kiya.',
              detail: 'Partner states mein fabrication aur packaging plants ko fast-track approval milega.',
            },
            {
              tag: 'AAP PAR ASAR',
              stat: '90% IMPORT',
              text: 'India abhi 90% se zyada advanced chips import karta hai.',
              detail: 'Local fabs se phones, EVs aur defence tech saste aur safe honge, saath hi nayi tech jobs milengi.',
            },
          ],
          reel_voiceover: {
            hook: 'Bharat ne apne chip plants par bada faisla liya!',
            what_happened: 'Kendriya Cabinet ne chip banane ki nayi yojana ko manzoori di.',
            impact: 'Abhi 90% chips videsh se aate hain, ab nayi tech jobs khulengi.',
            cta: 'Kya Bharat global chip hub banega? Haan ya Naa, comment karo!',
          },
          reel_voiceover_tts: {
            hook: 'भारत ने अपने चिप प्लांट्स के लिए बड़ा फैसला लिया है!',
            what_happened: 'केंद्रीय कैबिनेट ने देश में चिप बनाने की नई योजना को मंजूरी दे दी है।',
            impact: 'अभी भारत 90 प्रतिशत चिप्स विदेश से मंगाता है, जिससे अब नई टेक नौकरियां खुलेंगी।',
            cta: 'क्या भारत बड़ा चिप हब बन पाएगा? हां या ना, नीचे कमेंट करें!',
          },
          instagram_caption: [
            'भारत ने अब अपने देश में सेमीकंडक्टर चिप्स बनाने के लिए बड़ा कदम उठा लिया है।',
            '',
            'केंद्रीय कैबिनेट ने India Semiconductor Mission के अगले फेज को मंजूरी दे दी है।',
            'इसका मकसद भारत में ही चिप फैब्रिकेशन, पैकेजिंग और डिजाइन रिसर्च को बढ़ावा देना है।',
            '',
            '• नए कैपिटल इंसेंटिव्स से ग्लोबल और भारतीय कंपनियों को देश में प्लांट लगाने में मदद मिलेगी।',
            '• पार्टनर राज्यों में इलेक्ट्रॉनिक्स सप्लाई चेन प्रोजेक्ट्स को फास्ट-ट्रैक अप्रूवल मिलेगा।',
            '• भारतीय इंजीनियरों को एडवांस्ड चिप डिजाइन की ट्रेनिंग के लिए रिसर्च ग्रांट दी जाएगी।',
            '',
            'यह क्यों जरूरी है:',
            'फिलहाल भारत अपने स्मार्टफोन, इलेक्ट्रिक कार और डिफेंस सिस्टम के लिए ज्यादातर चिप्स विदेश से मंगाता है।',
            'देश में चिप बनने से टेक्नोलॉजी सुरक्षित होगी और युवाओं को हाई-पेइंग टेक जॉब्स मिलेंगी।',
            '',
            'क्या भारत अगले 5 साल में ग्लोबल चिप हब बन पाएगा, YES या NO?',
            'नीचे कमेंट में अपनी राय दें और इसे अपने टेक वाले दोस्त को भेजें।',
            '',
            `Source: ${sampleArticle.source}`,
            'रोज़ाना तेज़ और सही खबरों के लिए @theadhikarindia को फॉलो करें।',
            '',
            '#TheAdhikarIndia #HindiNews #IndiaNews #SemiconductorIndia #MakeInIndia',
          ].join('\n'),
        }
      : {
          language: 'en',
          category_tag: 'POLICY',
          series_franchise: 'RULE_CHANGE_ALERT',
          series_label: 'RULE CHANGE',
          hook_archetype: 'entity_stakes',
          dm_send_prompt: 'SEND TO A FRIEND IN TECH',
          has_actionable_checklist: true,
          caption_pointer: 'FULL STEPS IN CAPTION ↓ • SAVE THIS',
          headline: 'INDIA BETS BIG: NEW CHIP PLANTS CLEARED',
          highlight_words: ['BIG:', 'CHIP PLANTS'],
          subheadline: 'Cabinet expands semiconductor incentives to build chips at home',
          carousel_slides: [
            {
              eyebrow: 'THE BIG DECISION',
              stat: 'PHASE 2',
              title: 'CABINET EXPANDS SEMICONDUCTOR MISSION',
              body: 'The Union Cabinet cleared fresh incentives to attract domestic chip fabrication and packaging facilities across India.',
            },
            {
              eyebrow: 'WHY IT MATTERS',
              stat: 'SUPPLY CHAIN',
              title: 'CUTTING DEPENDENCE ON FOREIGN CHIPS',
              body: 'Domestic fabs aim to shield smartphones, EVs, and defence electronics from global chip shortages.',
            },
            {
              eyebrow: 'YOUTH & JOBS',
              stat: 'FAST-TRACK',
              title: 'HIGH-SKILLED ENGINEERING JOBS',
              body: 'Officials confirmed faster approvals and academic research grants for next-generation chip design talent.',
            },
          ],
          cta_question: 'Can India become a global chip manufacturing hub in the next 5 years, YES or NO?',
          opening_comment: 'Can India really beat China & Taiwan on chip manufacturing within 5 years? Drop YES or NO + your reason below.',
          reel_beats: [
            {
              tag: 'WHAT HAPPENED',
              stat: 'PHASE 2',
              text: 'Cabinet clears fresh capital incentives for domestic chip fabs.',
              detail: 'New fabrication and packaging plants will be fast-tracked across partner Indian states.',
            },
            {
              tag: 'WHY IT MATTERS',
              stat: 'TECH JOBS',
              text: 'India still imports almost all advanced chips today.',
              detail: 'Domestic fabs aim to shield phones, EVs, and defence tech while creating high-skilled jobs.',
            },
          ],
          reel_voiceover: {
            hook: 'India just cleared Phase 2 for domestic chip plants.',
            what_happened: 'Cabinet approved fresh incentives to build chip fabs across India.',
            impact: 'India imports over 90% of advanced chips, so local fabs create tech jobs.',
            cta: 'Can India become a chip hub? Comment YES or NO.',
          },
          reel_voiceover_tts: { hook: '', what_happened: '', impact: '', cta: '' },
          instagram_caption: [
            'India just cleared the next big push to manufacture its own semiconductor chips at home.',
            '',
            'The Union Cabinet has approved expanded incentives under the India Semiconductor Mission.',
            'The move targets domestic chip fabrication, packaging, and next-generation design research.',
            '',
            '• Fresh capital support will attract global and domestic chip fabrication plants.',
            '• Fast-track approvals aim to speed up electronics supply-chain projects across partner states.',
            '• Academic research grants will train Indian engineers in advanced semiconductor design.',
            '',
            'Why it matters:',
            'Building chips domestically reduces import dependence for phones, cars, and defence tech while creating high-paying tech jobs.',
            '',
            'Can India become a global chip hub in the next 5 years, YES or NO?',
            'Drop your take below and send this to someone in tech.',
            '',
            `Source: ${sampleArticle.source}`,
            'Follow @theadhikarindia for sharp, verified Indian news.',
            '',
            '#TheAdhikarIndia #IndiaNews #SemiconductorIndia #MakeInIndia #IndianEconomy',
          ].join('\n'),
        };

  const samplePhotos = [
    'https://images.unsplash.com/photo-1587474260584-136574528ed5?auto=format&fit=crop&w=1200&q=85',
    'https://upload.wikimedia.org/wikipedia/commons/thumb/3/3e/Sansad_Bhavan%2C_New_Delhi.jpg/1280px-Sansad_Bhavan%2C_New_Delhi.jpg',
  ];

  let selectedImage = null;
  let selectedBuffer = null;
  for (const url of samplePhotos) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      });
      if (res.ok && (res.headers.get('content-type') || '').startsWith('image/')) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 20_000) {
          const mime = res.headers.get('content-type').split(';')[0];
          selectedBuffer = buf;
          selectedImage = `data:${mime};base64,${buf.toString('base64')}`;
          console.log(`[dry-run] Loaded sample photo: ${url}`);
          break;
        }
      }
    } catch {
      // Try next sample photo
    } finally {
      clearTimeout(timer);
    }
  }

  if (!selectedImage) {
    console.log('[dry-run] Using offline architectural sample backdrop.');
    selectedImage = `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350">
        <defs>
          <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#2b3a4a"/>
            <stop offset="55%" stop-color="#1b2430"/>
            <stop offset="100%" stop-color="#0b0e14"/>
          </linearGradient>
        </defs>
        <rect width="1080" height="1350" fill="url(#sky)"/>
        <circle cx="540" cy="460" r="240" fill="#DE192A" opacity="0.22"/>
      </svg>`
    )}`;
  }

  const fmt = flags.format === 'auto' ? 'all' : flags.format;

  if (fmt === 'all' || fmt === 'image') {
    const outputPath = path.join(config.outputDir, 'test_post.png');
    await renderPost({
      category: sampleEditorial.category_tag,
      headline: sampleEditorial.headline,
      highlightWords: sampleEditorial.highlight_words,
      subheadline: sampleEditorial.subheadline,
      imageUrl: selectedImage,
      outputPath,
    });
    console.log('[dry-run] Rendered single post:', outputPath);
  }

  if (fmt === 'all' || fmt === 'carousel') {
    const carousel = await renderCarousel({
      editorial: sampleEditorial,
      imageUrl: selectedImage,
      source: sampleArticle.source,
      outputDir: config.outputDir,
      prefix: 'dryrun_carousel',
    });
    console.log(`[dry-run] Rendered ${carousel.slideCount}-slide carousel:`, carousel.slidePaths.join(', '));
  }

  if (fmt === 'all' || fmt === 'reel') {
    const reel = await generateReel({
      editorial: sampleEditorial,
      imageUrl: selectedImage,
      imageBuffer: selectedBuffer,
      outputDir: config.outputDir,
      prefix: 'dryrun_reel',
      durationSec: 15,
    });
    const voTag = reel.voiceoverProvider ? ` with ${reel.voiceoverProvider} voiceover (${reel.voiceoverVoice})` : ' (ambient bed only)';
    console.log(`[dry-run] Rendered ${reel.durationSec}s Motion Reel${voTag}:`, reel.videoPath);
    console.log('[dry-run] Rendered Reel cover:', reel.coverPath);
  }

  console.log('\n[dry-run] Sample Instagram Caption:\n' + sampleEditorial.instagram_caption);
  console.log('\n=== Dry-Run Complete ===');
}

async function runPipeline(flags) {
  console.log(
    `=== The Adhikar India News Pipeline (mode=${flags.auto ? 'AUTO' : flags.renderOnly ? 'RENDER-ONLY' : 'TELEGRAM-APPROVAL'}, format=${flags.format}) ===`
  );

  await fs.mkdir(config.outputDir, { recursive: true });
  const store = await loadPostedStore();

  // Prevent accidental double-posting on regular scheduled slots while ensuring a
  // Breaking Radar card only pauses regular posts for a short buffer (default 25m, not 110m).
  if (flags.auto && !flags.renderOnly && !flags.force) {
    const publishedLast24h = getPublishCountInWindow(store, 24);
    if (publishedLast24h >= config.maxTotalPostsPerDay) {
      console.log(
        `[pipeline] Skipping auto run: daily total cap reached (${publishedLast24h}/${config.maxTotalPostsPerDay} posts in last 24h). Pass --force to override.`
      );
      return;
    }
    if (config.minPostIntervalMinutes > 0) {
      const minsSinceRegular = getMinutesSinceLastPublish(store, { excludeBreaking: true });
      if (minsSinceRegular < config.minPostIntervalMinutes) {
        console.log(
          `[pipeline] Skipping auto run: last scheduled post was ${Math.round(minsSinceRegular)} min ago (minimum spacing is ${config.minPostIntervalMinutes} min). Pass --force to override.`
        );
        return;
      }
    }
    if (config.minBreakingBeforeScheduledMinutes > 0) {
      const minsSinceAny = getMinutesSinceLastPublish(store);
      if (minsSinceAny < config.minBreakingBeforeScheduledMinutes) {
        console.log(
          `[pipeline] Skipping auto run: breaking post was published ${Math.round(minsSinceAny)} min ago (minimum buffer is ${config.minBreakingBeforeScheduledMinutes} min). Pass --force to override.`
        );
        return;
      }
    }
  }

  const candidates = await fetchLatestNews();

  if (candidates.length === 0) {
    console.log('[pipeline] No fresh news articles found in RSS feeds. Exiting.');
    return;
  }

  const freshUnique = candidates.filter((rawArticle) => {
    const dupCheck = isDuplicateArticle(rawArticle, store);
    return !dupCheck.duplicate;
  });

  if (freshUnique.length === 0) {
    console.log('[pipeline] All fresh RSS articles have already been posted or are in topic cooldown. Exiting.');
    return;
  }

  const recentTopics = getRecentTopics(store);
  const recentGenres = getRecentPublishedGenres(store, 6);
  console.log(
    `[pipeline] Ranking up to 50 weighted India-first stories across 6 pillars (${recentTopics.length} recent topics on cooldown${recentGenres.length ? `, last genre=${recentGenres[recentGenres.length - 1]}` : ''})...`
  );
  const viralQueue = await selectMostViralCandidates(freshUnique, { recentTopics, recentGenres });

  if (viralQueue.length === 0) {
    console.log('[pipeline] No stories passed the India-first emotional trigger quality gate this cycle. Skipping post to protect feed quality.');
    return;
  }

  console.log('[pipeline] Top viral picks:');
  for (const pick of viralQueue.slice(0, 5)) {
    const waveTag = pick.sourceClusterCount >= 2 ? ` | WAVE:${pick.sourceClusterCount}x` : '';
    const trendTag = pick.trendingTopic ? ` | TREND:"${pick.trendingTopic}"` : '';
    console.log(
      `  • [${pick.viralScore}/10 | ${pick.genre} | ${pick.triggerType} | ${pick.recommendedFormat}${waveTag}${trendTag} | ${pick.topicKey}] "${pick.title}" (${pick.source}) — ${pick.viralReason}`
    );
  }

  let publishedCount = 0;
  let lastError = null;

  for (const rawArticle of viralQueue) {
    if (publishedCount >= flags.maxPosts) break;

    const topicDup = isDuplicateArticle(rawArticle, store);
    if (topicDup.duplicate) {
      console.log(`[pipeline] Skipping candidate (${topicDup.reason}): "${rawArticle.title}"`);
      continue;
    }

    try {
      console.log(
        `[pipeline] Inspecting viral candidate (${rawArticle.viralScore}/10): "${rawArticle.title}" (${rawArticle.source})`
      );
      const article = await hydrateArticleMedia(rawArticle);
      if (!article) {
        console.log('[pipeline] Skipping article (no clean, verified high-res photo found).');
        continue;
      }

      const resolvedDup = isDuplicateArticle(article, store);
      if (resolvedDup.duplicate) {
        console.log(`[pipeline] Skipping resolved duplicate (${resolvedDup.reason}): ${article.link}`);
        continue;
      }

      const recentLanguages = getRecentPublishedLanguages(store, 4);
      const targetLanguage = resolvePostLanguage(flags.language, recentLanguages);
      console.log(
        `[pipeline] Formatting standalone ${targetLanguage === 'hi' ? 'HINDI/HINGLISH' : 'ENGLISH'} viral editorial package via ${config.geminiModel}...`
      );
      const editorial = await formatEditorialWithGemini(article, { language: targetLanguage });
      console.log(
        `[pipeline] Editorial ready -> [${editorial.category_tag} | ${editorial.language.toUpperCase()}] "${editorial.headline}" (${editorial.headline.length} chars, highlights=${JSON.stringify(editorial.highlight_words)}, slides=${editorial.carousel_slides.length})`
      );

      const guardrailWindow = Math.max(config.maxConsecutiveCarousels, config.maxConsecutiveReels);
      const recentFormats = getRecentPublishedFormats(store, guardrailWindow);
      const accountFollowers = await loadAccountFollowers();
      const formatDecision = resolvePostFormat(flags.format, recentFormats, article, {
        accountFollowers,
      });
      const targetFormat = formatDecision.format;
      if (formatDecision.overriddenByGuardrail) {
        console.log(
          `[pipeline] Format guardrail triggered (${formatDecision.guardrailReason}) -> switching from "${formatDecision.preferred}" to "${targetFormat}".`
        );
      } else if (flags.format === 'auto' && formatDecision.formatReason) {
        console.log(`[pipeline] Smart format selected: "${targetFormat}" (${formatDecision.formatReason})`);
      }
      const stamp = Date.now();
      const imageSource = article.imageDataUri || article.imageUrl;

      let renderResult = null;
      let previewImagePath = null;
      let reelTelemetry = {};

      if (targetFormat === 'reel') {
        console.log(
          `[pipeline] Generating 9:16 Fast-Cut Motion Reel via Playwright + FFmpeg (photos=${(article.images || []).length || 1}, voiceover=${config.enableReelVoiceover ? config.reelVoiceProvider : 'off'})...`
        );
        const reel = await generateReel({
          editorial,
          imageUrl: imageSource,
          imageBuffer: article.imageBuffer || null,
          images: article.images || [],
          outputDir: config.outputDir,
          prefix: `reel_${stamp}`,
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
        previewImagePath = reel.coverPath;
        const voSummary = reel.voiceoverProvider
          ? `, voiceover=${reel.voiceoverProvider}:${reel.voiceoverVoice}`
          : ', voiceover=none';
        console.log(
          `[pipeline] Reel saved (${reel.durationSec}s, ${reel.distinctPhotoCount || 1} photo cut(s)${voSummary}): ${reel.videoPath} (cover: ${reel.coverPath})`
        );
      } else if (targetFormat === 'carousel') {
        console.log('[pipeline] Rendering multi-slide Instagram Carousel via Playwright...');
        const carousel = await renderCarousel({
          editorial,
          imageUrl: imageSource,
          source: String(article.source || '').split(' - ')[0].trim(),
          outputDir: config.outputDir,
          prefix: `carousel_${stamp}`,
        });
        renderResult = {
          format: 'carousel',
          imagePaths: carousel.slidePaths,
          coverImagePath: carousel.coverPath,
        };
        previewImagePath = carousel.coverPath;
        console.log(`[pipeline] Carousel saved (${carousel.slideCount} slides): ${carousel.coverPath}`);
      } else {
        const outputPath = path.join(config.outputDir, `post_${stamp}.png`);
        console.log('[pipeline] Rendering 1080x1350 Instagram graphic via Playwright...');
        await renderPost({
          category: editorial.category_tag,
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
        previewImagePath = outputPath;
        console.log(`[pipeline] Graphic saved: ${outputPath}`);
      }

      if (flags.renderOnly) {
        console.log(`\n[render-only] Format: ${renderResult.format.toUpperCase()}`);
        console.log('[render-only] CTA Question:', editorial.cta_question);
        console.log('\n[render-only] Instagram Caption:\n' + editorial.instagram_caption);
        publishedCount++;
        continue;
      }

      let telegramNotifier = null;

      if (!flags.auto) {
        const decision = await requestTelegramApproval({
          imagePath: previewImagePath,
          videoPath: renderResult.format === 'reel' ? renderResult.videoPath : null,
          editorial: {
            ...editorial,
            category_tag: `${editorial.category_tag} · ${renderResult.format.toUpperCase()}`,
          },
          article,
        });

        telegramNotifier = decision.notifyResult;

        if (!decision.approved) {
          console.log('[pipeline] Story skipped by editor on Telegram. Logging and moving to next candidate...');
          await recordArticle(store, {
            url: article.link,
            title: article.title,
            headline: editorial.headline,
            source: article.source,
            format: renderResult.format,
            genre: article.genre,
            triggerType: article.triggerType,
            viralScore: article.viralScore,
            formatReason: formatDecision.formatReason,
            topicKey: article.topicKey,
            status: 'skipped',
          });
          await telegramNotifier('⏭️ Story skipped. Checking next news item...');
          continue;
        }
      }

      console.log(`[pipeline] Publishing ${renderResult.format.toUpperCase()} to Instagram via Cloudinary + Meta Graph API...`);
      try {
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
            console.log('[pipeline] Cross-posting 9:16 Reel to YouTube Shorts via Data API v3...');
            const yt = await publishShortToYouTube({
              videoPath: renderResult.videoPath,
              editorial,
              article,
            });
            if (!yt.skipped && yt.videoId) {
              ytResult = yt;
              console.log(
                `[pipeline] ✅ Published YouTube Short: ${yt.url} (cat=${yt.categoryId}, privacy=${yt.privacyStatus})`
              );
            }
          } catch (ytErr) {
            console.warn(
              `[pipeline] ⚠️ YouTube Shorts cross-post failed (non-fatal, IG already published): ${ytErr.message}`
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
          formatReason: formatDecision.formatReason,
          topicKey: article.topicKey,
          status: 'published',
          instagramMediaId: result.mediaId,
          openingCommentId: commentResult?.commentId || null,
          youtubeVideoId: ytResult?.videoId || null,
          youtubeUrl: ytResult?.url || null,
        });

        publishedCount++;
        console.log(
          `[pipeline] Successfully published ${renderResult.format.toUpperCase()} and logged to posted.json (IG ID: ${result.mediaId}${ytResult?.videoId ? `, YT ID: ${ytResult.videoId}` : ''}).`
        );

        if (telegramNotifier) {
          const ytLine = ytResult?.url ? `\nYouTube Short: ${ytResult.url}` : '';
          await telegramNotifier(
            `✅ Published ${renderResult.format.toUpperCase()} to Instagram!\nMedia ID: ${result.mediaId}${ytLine}`
          );
        }
      } catch (pubErr) {
        if (telegramNotifier) {
          await telegramNotifier(`❌ Failed to publish to Instagram:\n${pubErr.message}`);
        }
        throw pubErr;
      }
    } catch (err) {
      lastError = err;
      if (err.isFatalAccountError) {
        console.error(`[pipeline] Fatal Instagram account/auth error — stopping run: ${err.message}`);
        throw err;
      }
      console.error(`[pipeline] Candidate failed ("${rawArticle.title}"): ${err.message}`);
      console.log('[pipeline] Moving to next viral candidate...');
    }
  }

  if (publishedCount === 0) {
    if (lastError) {
      throw lastError;
    }
    console.log('[pipeline] Finished run with 0 posts published.');
  } else {
    console.log(`[pipeline] Completed run. Published ${publishedCount} post(s).`);
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.dryRun) {
    await runDryRun(flags);
  } else {
    await runPipeline(flags);
  }
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  main()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error('[pipeline] Fatal error:', err);
      process.exit(1);
    });
}
