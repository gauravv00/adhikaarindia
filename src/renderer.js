import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { processLogo } from '../scripts/process-logo.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const COVER_TEMPLATE_PATH = path.join(ROOT_DIR, 'template.html');
const CAROUSEL_TEMPLATE_PATH = path.join(ROOT_DIR, 'template-carousel.html');
const REEL_TEMPLATE_PATH = path.join(ROOT_DIR, 'template-reel.html');
const CLEAN_LOGO_PATH = path.join(ROOT_DIR, 'assets', 'logo-clean.png');

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fileToDataUri(filePath, fallbackMime = 'image/png') {
  const buf = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
  };
  const mime = mimeMap[ext] || fallbackMime;
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export async function resolveImageAsDataUri(imageUrl) {
  if (!imageUrl) {
    throw new Error('imageUrl is required to render a post');
  }
  if (imageUrl.startsWith('data:')) {
    return imageUrl;
  }
  if (imageUrl.startsWith('http://') || imageUrl.startsWith('https://')) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(imageUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          Referer: new URL(imageUrl).origin + '/',
        },
        redirect: 'follow',
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching image: ${imageUrl}`);
      }
      const contentType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
      if (!contentType.startsWith('image/')) {
        throw new Error(`URL did not return an image (got ${contentType}): ${imageUrl}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 4096) {
        throw new Error(`Image too small (${buf.length} bytes), likely a tracking pixel: ${imageUrl}`);
      }
      return `data:${contentType};base64,${buf.toString('base64')}`;
    } finally {
      clearTimeout(timer);
    }
  }

  const resolved = path.isAbsolute(imageUrl) ? imageUrl : path.resolve(ROOT_DIR, imageUrl);
  return fileToDataUri(resolved);
}

async function ensureCleanLogo() {
  try {
    await fs.access(CLEAN_LOGO_PATH);
  } catch {
    await processLogo();
  }
  return fileToDataUri(CLEAN_LOGO_PATH, 'image/png');
}

async function loadLocalTemplate(page, templatePath) {
  const templateUrl = pathToFileURL(templatePath).href;
  await page.goto(templateUrl, { waitUntil: 'networkidle', timeout: 25000 }).catch(async () => {
    await page.goto(templateUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
  });
}

/**
 * Renders a single Instagram post cover (1080x1350 PNG) using template.html and Playwright.
 */
export async function renderPost({
  category = 'NEWS UPDATE',
  headline,
  highlightWords = [],
  subheadline = '',
  imageUrl,
  outputPath,
  isCarousel = false,
  slideCount = 1,
}) {
  if (!headline) throw new Error('headline is required to render a post');
  if (!outputPath) throw new Error('outputPath is required to render a post');

  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  const [logoDataUri, bgDataUri] = await Promise.all([
    ensureCleanLogo(),
    resolveImageAsDataUri(imageUrl),
  ]);

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1080, height: 1350 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    await loadLocalTemplate(page, COVER_TEMPLATE_PATH);
    await page.evaluate(
      async (payload) => {
        await window.setPostData(payload);
      },
      {
        category,
        headline,
        highlightWords,
        subheadline,
        imageUrl: bgDataUri,
        logoUrl: logoDataUri,
        isCarousel,
        slideCount,
      }
    );

    await page.waitForTimeout(150);
    await page.locator('#canvas').screenshot({ path: outputPath, type: 'png' });
    return outputPath;
  } finally {
    await browser.close();
  }
}

/**
 * Renders a full multi-slide Instagram Carousel (Cover + 3-4 Fact Slides + Final Debate CTA Slide)
 * in a single shared Chromium session for speed and low memory usage.
 */
export async function renderCarousel({
  editorial,
  imageUrl,
  source = '',
  outputDir,
  prefix = `carousel_${Date.now()}`,
}) {
  await fs.mkdir(outputDir, { recursive: true });

  const [logoDataUri, bgDataUri] = await Promise.all([
    ensureCleanLogo(),
    resolveImageAsDataUri(imageUrl),
  ]);

  const factSlides = Array.isArray(editorial.carousel_slides) && editorial.carousel_slides.length > 0
    ? editorial.carousel_slides.slice(0, 4)
    : [
        {
          eyebrow: 'THE STORY',
          stat: '',
          title: editorial.headline,
          body: editorial.subheadline,
        },
      ];

  // Slide 1 (cover) + N fact slides + 1 final debate CTA slide
  const totalSlides = 1 + factSlides.length + 1;
  const slidePaths = [];

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1080, height: 1350 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    // Slide 1: High-impact Cover
    const coverPath = path.join(outputDir, `${prefix}_slide_01.png`);
    await loadLocalTemplate(page, COVER_TEMPLATE_PATH);
    await page.evaluate(
      async (payload) => {
        await window.setPostData(payload);
      },
      {
        category: editorial.category_tag,
        headline: editorial.headline,
        highlightWords: editorial.highlight_words || [],
        subheadline: editorial.subheadline,
        imageUrl: bgDataUri,
        logoUrl: logoDataUri,
        isCarousel: true,
        slideCount: totalSlides,
      }
    );
    await page.waitForTimeout(150);
    await page.locator('#canvas').screenshot({ path: coverPath, type: 'png' });
    slidePaths.push(coverPath);

    // Slides 2..N+1: Fact Cards + Final CTA Slide using template-carousel.html
    await loadLocalTemplate(page, CAROUSEL_TEMPLATE_PATH);

    for (let i = 0; i < factSlides.length; i++) {
      const slideNum = i + 2;
      const slidePath = path.join(outputDir, `${prefix}_slide_${String(slideNum).padStart(2, '0')}.png`);
      const fact = factSlides[i];

      await page.evaluate(
        async (payload) => {
          await window.setSlideData(payload);
        },
        {
          mode: 'fact',
          category: editorial.category_tag,
          slideIndex: slideNum,
          slideCount: totalSlides,
          eyebrow: fact.eyebrow,
          stat: fact.stat,
          title: fact.title,
          body: fact.body,
          source,
          imageUrl: bgDataUri,
          logoUrl: logoDataUri,
        }
      );
      await page.waitForTimeout(120);
      await page.locator('#canvas').screenshot({ path: slidePath, type: 'png' });
      slidePaths.push(slidePath);
    }

    // Final Slide: Binary Debate CTA
    const ctaPath = path.join(outputDir, `${prefix}_slide_${String(totalSlides).padStart(2, '0')}.png`);
    await page.evaluate(
      async (payload) => {
        await window.setSlideData(payload);
      },
      {
        mode: 'cta',
        category: editorial.category_tag,
        slideIndex: totalSlides,
        slideCount: totalSlides,
        ctaQuestion: editorial.cta_question,
        imageUrl: bgDataUri,
        logoUrl: logoDataUri,
      }
    );
    await page.waitForTimeout(120);
    await page.locator('#canvas').screenshot({ path: ctaPath, type: 'png' });
    slidePaths.push(ctaPath);

    return {
      slidePaths,
      coverPath,
      slideCount: totalSlides,
    };
  } finally {
    await browser.close();
  }
}

/**
 * Renders transparent 1080x1920 Reel overlay PNGs (Hook + 3 Explainer Beats + Debate CTA = 5 overlays)
 * plus 1 opaque 1080x1920 Reel Cover PNG for the Instagram profile grid.
 */
export async function renderReelOverlays({
  editorial,
  imageUrl,
  secondImageUrl = null,
  visualTemplate = null,
  outputDir,
  prefix = `reel_${Date.now()}`,
  fastBreakingMode = false,
}) {
  await fs.mkdir(outputDir, { recursive: true });

  const [logoDataUri, bgDataUri, secondBgDataUri] = await Promise.all([
    ensureCleanLogo(),
    resolveImageAsDataUri(imageUrl),
    secondImageUrl ? resolveImageAsDataUri(secondImageUrl).catch(() => null) : Promise.resolve(null),
  ]);

  const effectiveTemplate = String(visualTemplate || editorial.visual_template || 'HERO_PHOTO').toUpperCase();
  const visualCard = editorial.visual_card || {};

  const rawBeats = Array.isArray(editorial.reel_beats) ? editorial.reel_beats : [];
  const slides = Array.isArray(editorial.carousel_slides) ? editorial.carousel_slides : [];
  const defaultTags = ['WHAT HAPPENED', 'WHY IT MATTERS'];
  const maxBeats = 2;

  const beats =
    rawBeats.length > 0
      ? rawBeats.slice(0, maxBeats).map((b, i) => ({
          tag: b.tag || defaultTags[i] || 'KEY FACT',
          stat: b.stat || '',
          text: b.text || editorial.subheadline || editorial.headline,
          detail: b.detail || slides[i]?.body || '',
        }))
      : slides.slice(0, maxBeats).map((s, i) => ({
          tag: s.eyebrow || defaultTags[i] || 'KEY FACT',
          stat: s.stat || '',
          text: s.title || editorial.subheadline || editorial.headline,
          detail: s.body || '',
        }));

  if (beats.length === 0) {
    beats.push({
      tag: 'WHAT HAPPENED',
      stat: '',
      text: editorial.subheadline || editorial.headline,
      detail: '',
    });
  }

  // Total visual phases: 1 (Hook) + beats.length (typically 2 explainer cards) + 1 (Debate CTA)
  const totalSteps = beats.length + 2;
  const seriesFranchise = editorial.series_franchise || '';
  const seriesLabel =
    String(editorial.category_tag || '').toUpperCase() === 'BREAKING'
      ? 'BREAKING'
      : editorial.series_label || editorial.category_tag;
  const dmSendPrompt = editorial.dm_send_prompt || 'SEND THIS TO SOMEONE AFFECTED';
  const captionPointer = editorial.has_actionable_checklist
    ? editorial.caption_pointer || 'FULL CHECKLIST IN CAPTION ↓ • SAVE THIS'
    : '';

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1080, height: 1920 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await loadLocalTemplate(page, REEL_TEMPLATE_PATH);

    // 1. Opaque Reel Cover (1080x1920) for Instagram Grid
    const coverPath = path.join(outputDir, `${prefix}_cover.png`);
    await page.evaluate(
      async (payload) => {
        await window.setReelFrameData(payload);
      },
      {
        phase: 'hook',
        showBackground: true,
        visualTemplate: effectiveTemplate,
        visualCard,
        category: editorial.category_tag,
        seriesFranchise,
        seriesLabel,
        headline: editorial.headline,
        highlightWords: editorial.highlight_words || [],
        subheadline: editorial.subheadline,
        imageUrl: bgDataUri,
        secondImageUrl: secondBgDataUri,
        logoUrl: logoDataUri,
      }
    );
    await page.waitForTimeout(150);
    await page.locator('#canvas').screenshot({ path: coverPath, type: 'png' });

    const overlayPaths = [];

    // 2. Transparent Overlay 1 (Hook — crisp headline only, no subheadline clutter on Frame 0)
    const overlay1Path = path.join(outputDir, `${prefix}_ov1.png`);
    await page.evaluate(
      async (payload) => {
        await window.setReelFrameData(payload);
      },
      {
        phase: 'hook',
        showBackground: false,
        isVideoOverlay: true,
        visualTemplate: effectiveTemplate,
        visualCard,
        category: editorial.category_tag,
        seriesFranchise,
        seriesLabel,
        headline: editorial.headline,
        highlightWords: editorial.highlight_words || [],
        subheadline: editorial.subheadline,
        stepIndex: 1,
        totalSteps,
        logoUrl: logoDataUri,
      }
    );
    await page.waitForTimeout(100);
    await page.locator('#canvas').screenshot({ path: overlay1Path, type: 'png', omitBackground: true });
    overlayPaths.push(overlay1Path);

    // 3. Transparent Explainer Beat Overlays (2 .. beats.length + 1)
    for (let i = 0; i < beats.length; i++) {
      const beat = beats[i];
      const stepIndex = i + 2;
      const ovPath = path.join(outputDir, `${prefix}_ov${stepIndex}.png`);
      await page.evaluate(
        async (payload) => {
          await window.setReelFrameData(payload);
        },
        {
          phase: 'beat',
          showBackground: false,
          visualTemplate: effectiveTemplate,
          visualCard,
          category: editorial.category_tag,
          seriesFranchise,
          seriesLabel,
          tag: beat.tag,
          stat: beat.stat,
          text: beat.text,
          detail: beat.detail,
          stepIndex,
          totalSteps,
          showCta: false,
          captionPointer: i === 0 ? captionPointer : '',
          logoUrl: logoDataUri,
        }
      );
      await page.waitForTimeout(100);
      await page.locator('#canvas').screenshot({ path: ovPath, type: 'png', omitBackground: true });
      overlayPaths.push(ovPath);
    }

    // 4. Final Transparent Overlay (Debate CTA + DM Send Trigger + Optional Utility Caption Pointer)
    const ctaPath = path.join(outputDir, `${prefix}_ov${totalSteps}.png`);
    await page.evaluate(
      async (payload) => {
        await window.setReelFrameData(payload);
      },
      {
        phase: 'beat',
        showBackground: false,
        visualTemplate: effectiveTemplate,
        visualCard,
        category: editorial.category_tag,
        seriesFranchise,
        seriesLabel,
        tag: 'YOUR VERDICT',
        stat: '',
        text: editorial.cta_question || 'What is your take on this development?',
        detail: '',
        stepIndex: totalSteps,
        totalSteps,
        showCta: true,
        language: editorial.language || 'en',
        dmSendPrompt,
        captionPointer,
        logoUrl: logoDataUri,
      }
    );
    await page.waitForTimeout(100);
    await page.locator('#canvas').screenshot({ path: ctaPath, type: 'png', omitBackground: true });
    overlayPaths.push(ctaPath);

    return {
      coverPath,
      overlayPaths,
    };
  } finally {
    await browser.close();
  }
}
