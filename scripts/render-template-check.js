import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { renderPost } from '../src/renderer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

async function main() {
  const outPath = path.join(ROOT_DIR, 'output', 'template_verify.png');
  const comparePath = path.join(ROOT_DIR, 'output', 'template_side_by_side.png');

  // Render template.html with the exact copy from template.png
  await renderPost({
    category: 'NEWS UPDATE',
    headline: 'PM MODI INTERACTS WITH ALSTOM CEO MARTIN SION',
    subheadline: "Urging global tech giants to collaborate directly with India's youth",
    imageUrl: path.join(ROOT_DIR, 'template.png'),
    outputPath: outPath,
    readMoreMode: 'dark',
  });

  // Also create a clean light-background check (without underlying template.png text)
  const cleanBgSvg = `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#e9e4de"/>
          <stop offset="45%" stop-color="#b9afa6"/>
          <stop offset="100%" stop-color="#2c241e"/>
        </linearGradient>
      </defs>
      <rect width="1080" height="1350" fill="url(#bg)"/>
    </svg>`
  )}`;

  const cleanOutPath = path.join(ROOT_DIR, 'output', 'template_clean_preview.png');
  await renderPost({
    category: 'NEWS UPDATE',
    headline: 'PM MODI INTERACTS WITH ALSTOM CEO MARTIN SION',
    subheadline: "Urging global tech giants to collaborate directly with India's youth",
    imageUrl: cleanBgSvg,
    outputPath: cleanOutPath,
    readMoreMode: 'dark',
  });

  // Compose side-by-side comparison: left = template.png, right = clean preview
  const leftBuf = await sharp(path.join(ROOT_DIR, 'template.png')).resize(540, 675).toBuffer();
  const rightBuf = await sharp(cleanOutPath).resize(540, 675).toBuffer();

  await sharp({
    create: {
      width: 1090,
      height: 675,
      channels: 4,
      background: { r: 255, g: 255, b: 0, alpha: 1 },
    },
  })
    .composite([
      { input: leftBuf, left: 0, top: 0 },
      { input: rightBuf, left: 550, top: 0 },
    ])
    .png()
    .toFile(comparePath);

  console.log('[verify-template] Generated:', outPath);
  console.log('[verify-template] Generated side-by-side:', comparePath);
}

main().catch((err) => {
  console.error('[verify-template] Failed:', err);
  process.exit(1);
});
