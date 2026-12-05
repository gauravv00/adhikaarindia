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
 * Renders 3 transparent 1080x1920 Reel overlay PNGs (Hook, Fact Beat 1, Beat 2 + CTA)
 * plus 1 opaque 1080x1920 Reel Cover PNG for the Instagram profile grid.
 */
export async function renderReelOverlays({
  editorial,
  imageUrl,
  outputDir,
  prefix = `reel_${Date.now()}`,
}) {
  await fs.mkdir(outputDir, { recursive: true });

  const [logoDataUri, bgDataUri] = await Promise.all([
    ensureCleanLogo(),
    resolveImageAsDataUri(imageUrl),
  ]);

  const beats = Array.isArray(editorial.reel_beats) && editorial.reel_beats.length > 0
    ? editorial.reel_beats
    : [
        { tag: 'KEY FACT', stat: '', text: editorial.subheadline || editorial.headline },
        { tag: 'YOUR VERDICT', stat: '', text: editorial.cta_question || 'Drop your thoughts below!' },
      ];

  const beat1 = beats[0];
  const beat2 = beats[1] || {
    tag: 'YOUR VERDICT',
    stat: '',
    text: editorial.cta_question || 'Drop your take in the comments!',
  };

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
        category: editorial.category_tag,
        headline: editorial.headline,
        highlightWords: editorial.highlight_words || [],
        subheadline: editorial.subheadline,
        imageUrl: bgDataUri,
        logoUrl: logoDataUri,
      }
    );
    await page.waitForTimeout(150);
    await page.locator('#canvas').screenshot({ path: coverPath, type: 'png' });

    // 2. Transparent Overlay 1 (Hook: 0.0s - 3.6s)
    const overlay1Path = path.join(outputDir, `${prefix}_ov1.png`);
    await page.evaluate(
      async (payload) => {
        await window.setReelFrameData(payload);
      },
      {
        phase: 'hook',
        showBackground: false,
        category: editorial.category_tag,
        headline: editorial.headline,
        highlightWords: editorial.highlight_words || [],
        subheadline: editorial.subheadline,
        logoUrl: logoDataUri,
      }
    );
    await page.waitForTimeout(100);
    await page.locator('#canvas').screenshot({ path: overlay1Path, type: 'png', omitBackground: true });

    // 3. Transparent Overlay 2 (Beat 1: 3.6s - 7.0s)
    const overlay2Path = path.join(outputDir, `${prefix}_ov2.png`);
    await page.evaluate(
      async (payload) => {
        await window.setReelFrameData(payload);
      },
      {
        phase: 'beat',
        showBackground: false,
        category: editorial.category_tag,
        tag: beat1.tag,
        stat: beat1.stat,
        text: beat1.text,
        showCta: false,
        logoUrl: logoDataUri,
      }
    );
    await page.waitForTimeout(100);
    await page.locator('#canvas').screenshot({ path: overlay2Path, type: 'png', omitBackground: true });

    // 4. Transparent Overlay 3 (Beat 2 + Debate CTA: 7.0s - 10.0s)
    const overlay3Path = path.join(outputDir, `${prefix}_ov3.png`);
    await page.evaluate(
      async (payload) => {
        await window.setReelFrameData(payload);
      },
      {
        phase: 'beat',
        showBackground: false,
        category: editorial.category_tag,
        tag: beat2.tag || 'YOUR VERDICT',
        stat: beat2.stat || '',
        text: editorial.cta_question || beat2.text,
        showCta: true,
        logoUrl: logoDataUri,
      }
    );
    await page.waitForTimeout(100);
    await page.locator('#canvas').screenshot({ path: overlay3Path, type: 'png', omitBackground: true });

    return {
      coverPath,
      overlayPaths: [overlay1Path, overlay2Path, overlay3Path],
    };
  } finally {
    await browser.close();
  }
}
