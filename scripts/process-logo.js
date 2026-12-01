import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const INPUT_LOGO = path.join(ROOT_DIR, 'logo.png');
const OUTPUT_DIR = path.join(ROOT_DIR, 'assets');
const OUTPUT_LOGO = path.join(OUTPUT_DIR, 'logo-clean.png');

/**
 * Strips pure/near-black background pixels with smooth anti-aliased alpha
 * and trims surrounding transparent padding.
 */
export async function processLogo(inputPath = INPUT_LOGO, outputPath = OUTPUT_LOGO) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  const { data, info } = await sharp(inputPath)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const lowThreshold = 10;
  const highThreshold = 34;

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];

    if (a === 0) continue;

    const maxChannel = Math.max(r, g, b);

    if (maxChannel <= lowThreshold) {
      data[i + 3] = 0;
    } else if (maxChannel < highThreshold) {
      const factor = (maxChannel - lowThreshold) / (highThreshold - lowThreshold);
      data[i + 3] = Math.round(a * factor);
    }
  }

  const trimmedBuffer = await sharp(data, {
    raw: {
      width: info.width,
      height: info.height,
      channels: 4,
    },
  })
    .trim({ threshold: 2 })
    .extend({
      top: 2,
      bottom: 2,
      left: 2,
      right: 2,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png({ compressionLevel: 9 })
    .toBuffer();

  await fs.writeFile(outputPath, trimmedBuffer);
  const outMeta = await sharp(trimmedBuffer).metadata();

  console.log(
    `[process-logo] Processed ${path.basename(inputPath)} (${info.width}x${info.height}) -> ${path.relative(ROOT_DIR, outputPath)} (${outMeta.width}x${outMeta.height})`
  );

  return outputPath;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  processLogo().catch((err) => {
    console.error('[process-logo] Failed:', err);
    process.exit(1);
  });
}
