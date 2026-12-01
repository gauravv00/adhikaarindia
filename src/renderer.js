import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { processLogo } from '../scripts/process-logo.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const TEMPLATE_PATH = path.join(ROOT_DIR, 'template.html');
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

async function resolveImageAsDataUri(imageUrl) {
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
      const arrayBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      if (buf.length < 4096) {
        throw new Error(`Image too small (${buf.length} bytes), likely a tracking pixel: ${imageUrl}`);
      }
      return `data:${contentType};base64,${buf.toString('base64')}`;
    } finally {
      clearTimeout(timer);
    }
  }

  // Local file path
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

/**
 * Renders an Instagram post (1080x1350 PNG) using template.html and Playwright.
 */
export async function renderPost({
  category = 'NEWS UPDATE',
  headline,
  subheadline = '',
  imageUrl,
  outputPath,
  readMoreMode,
}) {
  if (!headline) {
    throw new Error('headline is required to render a post');
  }
  if (!outputPath) {
    throw new Error('outputPath is required to render a post');
  }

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

    const templateUrl = pathToFileURL(TEMPLATE_PATH).href;
    await page.goto(templateUrl, { waitUntil: 'networkidle', timeout: 30000 }).catch(async () => {
      // Fallback if Google Fonts CDN is slow/offline: load with domcontentloaded
      await page.goto(templateUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    });

    await page.evaluate(
      async (payload) => {
        await window.setPostData(payload);
      },
      {
        category,
        headline,
        subheadline,
        imageUrl: bgDataUri,
        logoUrl: logoDataUri,
        readMoreMode,
      }
    );

    // Give layout and fonts a brief frame to paint cleanly
    await page.waitForTimeout(150);

    const canvas = page.locator('#canvas');
    await canvas.screenshot({
      path: outputPath,
      type: 'png',
    });

    return outputPath;
  } finally {
    await browser.close();
  }
}
