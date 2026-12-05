import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { config } from './config.js';
import { renderReelOverlays, resolveImageAsDataUri } from './renderer.js';

function runFfmpeg(args, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const bin = ffmpegPath || 'ffmpeg';
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`FFmpeg timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg exited with code ${code}:\n${stderr.slice(-1200)}`));
      }
    });
  });
}

async function prepareReelBackgroundPlate(imageSource, outputPlatePath) {
  let buf;
  if (Buffer.isBuffer(imageSource)) {
    buf = imageSource;
  } else {
    const dataUri = await resolveImageAsDataUri(imageSource);
    const match = dataUri.match(/^data:[^;]+;base64,(.+)$/);
    if (!match) {
      throw new Error('Could not decode image data URI for Reel background.');
    }
    buf = Buffer.from(match[1], 'base64');
  }

  // Render at 1.2x (1296x2304) so the Ken Burns slow zoom stays razor sharp
  await sharp(buf)
    .rotate()
    .resize(1296, 2304, { fit: 'cover', position: 'attention' })
    .jpeg({ quality: 92, mozjpeg: true })
    .toFile(outputPlatePath);
}

/**
 * Generates an Instagram-ready 1080x1920 30fps H.264/AAC breaking-news Motion Reel:
 *  - Smooth Ken Burns slow zoom-in on the verified news photo
 *  - 3 timed kinetic Playwright overlays (Hook -> Shock Fact -> Debate CTA)
 *  - Synthesized copyright-free newsroom ambient pulse audio bed
 *  - Matching 1080x1920 cover image for the Instagram grid
 */
export async function generateReel({
  editorial,
  imageUrl,
  imageBuffer = null,
  outputDir,
  prefix = `reel_${Date.now()}`,
  durationSec = config.reelDurationSec,
}) {
  await fs.mkdir(outputDir, { recursive: true });

  const duration = Math.max(7, Math.min(20, Number(durationSec) || 10));
  const fps = 30;
  const totalFrames = Math.round(duration * fps);
  const t1 = Number((duration * 0.36).toFixed(2));
  const t2 = Number((duration * 0.70).toFixed(2));
  const fadeDur = 0.25;

  const bgPlatePath = path.join(outputDir, `${prefix}_bg_plate.jpg`);
  const videoPath = path.join(outputDir, `${prefix}.mp4`);

  const [{ coverPath, overlayPaths }] = await Promise.all([
    renderReelOverlays({ editorial, imageUrl, outputDir, prefix }),
    prepareReelBackgroundPlate(imageBuffer || imageUrl, bgPlatePath),
  ]);

  const [ov1, ov2, ov3] = overlayPaths;

  // Synthesized subtle cinematic newsroom pulse (copyright-free: warm low drone + 120 BPM rhythmic pulse)
  // Quote expression so commas inside mod(t,x) are not parsed as FFmpeg filter separators
  const audioExpr =
    '0.14*sin(2*PI*110*t)*exp(-0.2*mod(t,2))+' +
    '0.07*sin(2*PI*165*t)*exp(-1.2*mod(t,0.5))+' +
    '0.04*sin(2*PI*220*t)*exp(-2.8*mod(t,0.5))+' +
    '0.03*sin(2*PI*330*t)*exp(-5.0*mod(t,1.0))';

  const filterComplex = [
    // Smooth Ken Burns zoom-in on high-res 9:16 photo plate
    `[0:v]zoompan=z='min(zoom+0.00045,1.14)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${totalFrames}:s=1080x1920:fps=${fps},format=rgba[bg]`,
    // Timed alpha-faded Playwright overlays
    `[1:v]format=rgba,fade=t=in:st=0:d=${fadeDur}:alpha=1,fade=t=out:st=${Math.max(0.5, t1 - fadeDur)}:d=${fadeDur}:alpha=1[o1]`,
    `[2:v]format=rgba,fade=t=in:st=${t1}:d=${fadeDur}:alpha=1,fade=t=out:st=${Math.max(t1 + 0.5, t2 - fadeDur)}:d=${fadeDur}:alpha=1[o2]`,
    `[3:v]format=rgba,fade=t=in:st=${t2}:d=${fadeDur}:alpha=1,fade=t=out:st=${Math.max(t2 + 0.5, duration - fadeDur)}:d=${fadeDur}:alpha=1[o3]`,
    // Layer overlays sequentially onto background
    `[bg][o1]overlay=0:0:enable='between(t,0,${t1})'[v1]`,
    `[v1][o2]overlay=0:0:enable='between(t,${t1},${t2})'[v2]`,
    `[v2][o3]overlay=0:0:enable='between(t,${t2},${duration})',format=yuv420p[vout]`,
    // Gentle low-pass + fade-in/out on synthesized newsroom audio bed
    `[4:a]lowpass=f=1200,afade=t=in:st=0:d=0.4,afade=t=out:st=${Math.max(0.5, duration - 0.6)}:d=0.6,volume=0.85[aout]`,
  ].join(';');

  const ffmpegArgs = [
    '-y',
    '-i', bgPlatePath,
    '-loop', '1', '-t', String(duration), '-i', ov1,
    '-loop', '1', '-t', String(duration), '-i', ov2,
    '-loop', '1', '-t', String(duration), '-i', ov3,
    '-f', 'lavfi', '-t', String(duration), '-i', `aevalsrc=exprs='${audioExpr}|${audioExpr}':s=44100:c=stereo`,
    '-filter_complex', filterComplex,
    '-map', '[vout]',
    '-map', '[aout]',
    '-t', String(duration),
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '22',
    '-pix_fmt', 'yuv420p',
    '-r', String(fps),
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '2',
    '-movflags', '+faststart',
    videoPath,
  ];

  try {
    await runFfmpeg(ffmpegArgs);
    return {
      videoPath,
      coverPath,
      durationSec: duration,
    };
  } finally {
    // Clean up temporary plate & transparent overlays; keep final MP4 and cover image
    await Promise.allSettled([bgPlatePath, ...overlayPaths].map((p) => fs.unlink(p)));
  }
}
