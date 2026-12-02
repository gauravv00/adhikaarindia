import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './src/config.js';
import { fetchLatestNews, hydrateArticleMedia } from './src/newsFetcher.js';
import { loadPostedStore, isDuplicateArticle, recordArticle } from './src/deduplicator.js';
import { formatEditorialWithGemini, selectMostViralCandidates } from './src/aiFormatter.js';
import { renderPost } from './src/renderer.js';
import { requestTelegramApproval } from './src/telegramGate.js';
import { publishToInstagram } from './src/instagramPublisher.js';

function parseArgs(argv) {
  const flags = {
    auto: argv.includes('--auto'),
    dryRun: argv.includes('--dry-run'),
    renderOnly: argv.includes('--render-only'),
    maxPosts: config.maxPostsPerRun,
  };

  const maxArg = argv.find((a) => a.startsWith('--max-posts='));
  if (maxArg) {
    const n = Number(maxArg.split('=')[1]);
    if (Number.isInteger(n) && n > 0) flags.maxPosts = n;
  }

  return flags;
}

/**
 * Generates a realistic offline/live sample dry-run post (output/test_post.png)
 * without requiring any external API keys.
 */
async function runDryRun() {
  console.log('=== The Adhikar India — Local Dry-Run Test ===');

  const sampleArticle = {
    source: 'PIB India / The Hindu',
    link: 'https://pib.gov.in/PressReleasePage.aspx',
    title: 'Union Cabinet approves next phase of India Semiconductor Mission to boost domestic chip manufacturing',
  };

  const sampleEditorial = {
    category_tag: 'POLICY',
    headline: 'INDIA EXPANDS SEMICONDUCTOR MISSION FOR CHIP PLANTS',
    subheadline: 'Cabinet approves new incentives to boost domestic electronics supply chains',
    instagram_caption: [
      '• Union Cabinet clears expanded incentives under the India Semiconductor Mission to attract domestic chip fabrication and packaging facilities.',
      '• The initiative aims to strengthen India’s electronics supply chain and create high-skilled engineering jobs across partner states.',
      '• Officials confirmed fast-track approvals and academic research grants for next-generation semiconductor design.',
      '',
      `Source: ${sampleArticle.source}`,
      '',
      '#TheAdhikarIndia #IndiaNews #SemiconductorIndia #MakeInIndia #IndianEconomy #PolicyUpdate',
    ].join('\n'),
  };

  // Try fetching a clean public-domain high-res photo from Wikimedia; fall back to a crisp local newsroom backdrop if offline
  const samplePhotos = [
    'https://upload.wikimedia.org/wikipedia/commons/thumb/3/3e/Sansad_Bhavan%2C_New_Delhi.jpg/1280px-Sansad_Bhavan%2C_New_Delhi.jpg',
    'https://images.unsplash.com/photo-1587474260584-136574528ed5?auto=format&fit=crop&w=1200&q=85',
  ];

  let selectedImage = null;
  for (const url of samplePhotos) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
      });
      if (res.ok && (res.headers.get('content-type') || '').startsWith('image/')) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 20_000) {
          const mime = res.headers.get('content-type').split(';')[0];
          selectedImage = `data:${mime};base64,${buf.toString('base64')}`;
          console.log(`[dry-run] Loaded sample photo: ${url}`);
          break;
        }
      }
    } catch {
      // Try next sample photo
    }
  }

  if (!selectedImage) {
    console.log('[dry-run] Using offline architectural sample backdrop.');
    selectedImage = `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350">
        <defs>
          <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#e8e2d8"/>
            <stop offset="48%" stop-color="#c9bba8"/>
            <stop offset="100%" stop-color="#2c241e"/>
          </linearGradient>
        </defs>
        <rect width="1080" height="1350" fill="url(#sky)"/>
        <rect x="0" y="720" width="1080" height="630" fill="#5e4b3c" opacity="0.55"/>
        <circle cx="540" cy="480" r="180" fill="#d9a05b" opacity="0.28"/>
      </svg>`
    )}`;
  }

  const outputPath = path.join(config.outputDir, 'test_post.png');
  await renderPost({
    category: sampleEditorial.category_tag,
    headline: sampleEditorial.headline,
    subheadline: sampleEditorial.subheadline,
    imageUrl: selectedImage,
    outputPath,
  });

  console.log('\n[dry-run] Rendered graphic:', outputPath);
  console.log(`[dry-run] Headline (${sampleEditorial.headline.length} chars): ${sampleEditorial.headline}`);
  console.log(`[dry-run] Subheadline (${sampleEditorial.subheadline.length} chars): ${sampleEditorial.subheadline}`);
  console.log('\n[dry-run] Sample Instagram Caption:\n' + sampleEditorial.instagram_caption);
  console.log('\n=== Dry-Run Complete ===');
}

async function runPipeline(flags) {
  console.log(
    `=== The Adhikar India News Pipeline (mode=${flags.auto ? 'AUTO' : flags.renderOnly ? 'RENDER-ONLY' : 'TELEGRAM-APPROVAL'}) ===`
  );

  await fs.mkdir(config.outputDir, { recursive: true });
  const store = await loadPostedStore();
  const candidates = await fetchLatestNews();

  if (candidates.length === 0) {
    console.log('[pipeline] No fresh news articles found in RSS feeds. Exiting.');
    return;
  }

  // Filter out already-posted/skipped stories before viral ranking
  const freshUnique = candidates.filter((rawArticle) => {
    const dupCheck = isDuplicateArticle(rawArticle, store);
    if (dupCheck.duplicate) {
      return false;
    }
    return true;
  });

  if (freshUnique.length === 0) {
    console.log('[pipeline] All fresh RSS articles have already been posted or skipped. Exiting.');
    return;
  }

  console.log(`[pipeline] Ranking ${Math.min(freshUnique.length, 30)} unique stories for viral potential...`);
  const viralQueue = await selectMostViralCandidates(freshUnique);

  if (viralQueue.length === 0) {
    console.log('[pipeline] No stories met the viral quality threshold this cycle. Skipping post to keep feed high-impact.');
    return;
  }

  console.log('[pipeline] Top viral picks:');
  for (const pick of viralQueue.slice(0, 5)) {
    console.log(`  • [${pick.viralScore}/10] "${pick.title}" (${pick.source}) — ${pick.viralReason}`);
  }

  let publishedCount = 0;

  for (const rawArticle of viralQueue) {
    if (publishedCount >= flags.maxPosts) break;

    console.log(
      `[pipeline] Inspecting viral candidate (${rawArticle.viralScore}/10): "${rawArticle.title}" (${rawArticle.source})`
    );
    const article = await hydrateArticleMedia(rawArticle);
    if (!article) {
      console.log('[pipeline] Skipping article (no verified high-res image found).');
      continue;
    }

    // Re-check deduplication after redirect resolution (e.g. Google News -> canonical URL)
    const resolvedDup = isDuplicateArticle(article, store);
    if (resolvedDup.duplicate) {
      console.log(`[pipeline] Skipping resolved duplicate (${resolvedDup.reason}): ${article.link}`);
      continue;
    }

    console.log(`[pipeline] Formatting grounded editorial via ${config.geminiModel}...`);
    const editorial = await formatEditorialWithGemini(article);
    console.log(
      `[pipeline] Editorial ready -> [${editorial.category_tag}] "${editorial.headline}" (${editorial.headline.length} chars)`
    );

    const outputPath = path.join(config.outputDir, `post_${Date.now()}.png`);
    console.log('[pipeline] Rendering 1080x1350 Instagram graphic via Playwright...');
    await renderPost({
      category: editorial.category_tag,
      headline: editorial.headline,
      subheadline: editorial.subheadline,
      imageUrl: article.imageUrl,
      outputPath,
    });
    console.log(`[pipeline] Graphic saved: ${outputPath}`);

    if (flags.renderOnly) {
      console.log('\n[render-only] Instagram Caption:\n' + editorial.instagram_caption);
      publishedCount++;
      continue;
    }

    let telegramNotifier = null;

    if (!flags.auto) {
      const decision = await requestTelegramApproval({
        imagePath: outputPath,
        editorial,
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
          status: 'skipped',
        });
        await telegramNotifier('⏭️ Story skipped. Checking next news item...');
        continue;
      }
    }

    console.log('[pipeline] Publishing to Instagram via Cloudinary + Meta Graph API...');
    try {
      const result = await publishToInstagram({
        imagePath: outputPath,
        caption: editorial.instagram_caption,
      });

      await recordArticle(store, {
        url: article.link,
        title: article.title,
        headline: editorial.headline,
        source: article.source,
        status: 'published',
        instagramMediaId: result.mediaId,
      });

      publishedCount++;
      console.log(`[pipeline] Successfully published and logged to posted.json (IG ID: ${result.mediaId}).`);

      if (telegramNotifier) {
        await telegramNotifier(`✅ Published to Instagram!\nMedia ID: ${result.mediaId}`);
      }
    } catch (err) {
      if (telegramNotifier) {
        await telegramNotifier(`❌ Failed to publish to Instagram:\n${err.message}`);
      }
      throw err;
    }
  }

  if (publishedCount === 0) {
    console.log('[pipeline] Finished run with 0 posts published.');
  } else {
    console.log(`[pipeline] Completed run. Published ${publishedCount} post(s).`);
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.dryRun) {
    await runDryRun();
  } else {
    await runPipeline(flags);
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('[pipeline] Fatal error:', err);
    process.exit(1);
  });
