import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { config } from './config.js';
import { renderReelOverlays, resolveImageAsDataUri } from './renderer.js';
import { generateReelVoiceover } from './voiceover.js';

function runFfmpeg(args, timeoutMs = 150_000) {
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
 * Generates an Instagram-ready 1080x1920 30fps H.264/AAC Explanatory Motion Reel:
 *  - Smooth Ken Burns slow zoom-in on the verified news photo
 *  - Dynamic N timed kinetic Playwright overlays (default 5: Hook -> What Happened -> Context -> Impact -> Debate CTA)
 *  - Audio-synced English female anchor voiceover (Gemini Native TTS + Edge Neural fallback)
 *    mixed cleanly over a softly ducked copyright-free newsroom ambient pulse bed
 *  - Matching 1080x1920 cover image for the Instagram grid
 */
export async function generateReel({
  editorial,
  imageUrl,
  imageBuffer = null,
  outputDir,
  prefix = `reel_${Date.now()}`,
  durationSec = config.reelDurationSec,
  voiceoverProvider = config.reelVoiceProvider,
}) {
  await fs.mkdir(outputDir, { recursive: true });

  const fps = 30;
  const fadeDur = 0.25;

  const bgPlatePath = path.join(outputDir, `${prefix}_bg_plate.jpg`);
  const videoPath = path.join(outputDir, `${prefix}.mp4`);

  const [{ coverPath, overlayPaths }, , voiceover] = await Promise.all([
    renderReelOverlays({ editorial, imageUrl, outputDir, prefix }),
    prepareReelBackgroundPlate(imageBuffer || imageUrl, bgPlatePath),
    generateReelVoiceover({ editorial, outputDir, prefix, provider: voiceoverProvider }),
  ]);

  const numPhases = overlayPaths.length;
  const voTempFiles = voiceover?.segments?.map((s) => s.path) || [];

  // Compute video phase windows — synced 1-to-1 with voiceover segments when available
  const hasMatchingVo =
    voiceover && Array.isArray(voiceover.segments) && voiceover.segments.length === numPhases;

  let duration = Math.max(10, Math.min(30, Number(durationSec) || 18));
  const phaseWindows = [];
  let voTimings = null;

  if (hasMatchingVo) {
    const leadIn = 0.14;
    const gap = 0.22;
    const tail = 0.55;
    let cursor = 0;

    for (let i = 0; i < numPhases; i++) {
      const segDur = voiceover.segments[i].durationSec;
      const start = Number(cursor.toFixed(2));
      const padBefore = i === 0 ? leadIn : 0;
      const padAfter = i === numPhases - 1 ? tail : gap;
      cursor += padBefore + segDur + padAfter;
      phaseWindows.push({ start, end: Number(cursor.toFixed(2)) });
    }

    duration = Number(Math.max(10, Math.min(45, cursor)).toFixed(2));
    // Ensure final phase spans all the way to the clamped reel duration
    phaseWindows[numPhases - 1].end = duration;
    voTimings = { leadIn, gap, tail };
  } else {
    // Proportional visual pacing when voiceover is disabled (Hook 18%, Explainer beats equal share, CTA 16%)
    const weights =
      numPhases >= 3
        ? [0.18, ...Array(numPhases - 2).fill((1 - 0.34) / (numPhases - 2)), 0.16]
        : Array(numPhases).fill(1 / numPhases);
    let cursor = 0;
    for (let i = 0; i < numPhases; i++) {
      const start = Number(cursor.toFixed(2));
      cursor += duration * weights[i];
      const end = i === numPhases - 1 ? duration : Number(cursor.toFixed(2));
      phaseWindows.push({ start, end });
    }
  }

  const totalFrames = Math.round(duration * fps);
  const zoomStep = Math.max(0.00012, 0.14 / Math.max(1, totalFrames)).toFixed(6);

  // Synthesized subtle cinematic newsroom pulse (copyright-free: warm low drone + 120 BPM rhythmic pulse)
  // Quote expression so commas inside mod(t,x) are not parsed as FFmpeg filter separators
  const audioExpr =
    '0.14*sin(2*PI*110*t)*exp(-0.2*mod(t,2))+' +
    '0.07*sin(2*PI*165*t)*exp(-1.2*mod(t,0.5))+' +
    '0.04*sin(2*PI*220*t)*exp(-2.8*mod(t,0.5))+' +
    '0.03*sin(2*PI*330*t)*exp(-5.0*mod(t,1.0))';

  const videoFilters = [
    // Smooth Ken Burns zoom-in on high-res 9:16 photo plate scaled to exact reel duration
    `[0:v]zoompan=z='min(zoom+${zoomStep},1.14)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${totalFrames}:s=1080x1920:fps=${fps},format=rgba[bg]`,
  ];

  for (let i = 0; i < numPhases; i++) {
    const { start, end } = phaseWindows[i];
    const fadeOutStart = Number(Math.max(start + 0.35, end - fadeDur).toFixed(2));
    videoFilters.push(
      `[${i + 1}:v]format=rgba,fade=t=in:st=${start}:d=${fadeDur}:alpha=1,fade=t=out:st=${fadeOutStart}:d=${fadeDur}:alpha=1[o${i + 1}]`
    );
  }

  for (let i = 0; i < numPhases; i++) {
    const { start, end } = phaseWindows[i];
    const prevLabel = i === 0 ? 'bg' : `v${i}`;
    const outLabel = i === numPhases - 1 ? ',format=yuv420p[vout]' : `[v${i + 1}]`;
    videoFilters.push(`[${prevLabel}][o${i + 1}]overlay=0:0:enable='between(t,${start},${end})'${outLabel}`);
  }

  const bedInputIdx = numPhases + 1;
  const voBaseIdx = numPhases + 2;

  let audioFilters;
  const extraInputs = [];

  if (voTimings && hasMatchingVo) {
    const { leadIn, gap, tail } = voTimings;
    for (const seg of voiceover.segments) {
      extraInputs.push('-i', seg.path);
    }

    audioFilters = [];
    const concatParts = [];

    // Sample-accurate 44.1kHz stereo silence spacers + normalized voiceover segments
    audioFilters.push(`anullsrc=r=44100:cl=stereo:d=${leadIn}[s0]`);
    concatParts.push('[s0]');

    for (let i = 0; i < numPhases; i++) {
      audioFilters.push(
        `[${voBaseIdx + i}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[vseg${i + 1}]`
      );
      concatParts.push(`[vseg${i + 1}]`);

      const silenceDur = i === numPhases - 1 ? tail : gap;
      audioFilters.push(`anullsrc=r=44100:cl=stereo:d=${silenceDur}[s${i + 1}]`);
      concatParts.push(`[s${i + 1}]`);
    }

    audioFilters.push(
      `${concatParts.join('')}concat=n=${concatParts.length}:v=0:a=1[vo_concat]`,
      // Warm studio broadcast mic EQ + zero-lookahead broadcast compressor so the tail is never truncated
      `[vo_concat]highpass=f=85,equalizer=f=220:t=q:w=1.0:g=1.8,equalizer=f=3000:t=q:w=1.4:g=1.2,equalizer=f=7500:t=q:w=1.5:g=-2.0,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=140:makeup=3.5dB,aresample=44100[vo]`,
      // Subtle, warm low-end newsroom pulse bed underneath
      `[${bedInputIdx}:a]lowpass=f=520,afade=t=in:st=0:d=0.4,afade=t=out:st=${Math.max(0.5, duration - 0.8)}:d=0.8,volume=0.11,aresample=44100[bed]`,
      // Final broadcast master mix spanning the full video duration
      `[vo][bed]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.94:attack=5:release=50[aout]`
    );
  } else {
    // Fallback: ambient newsroom pulse only
    audioFilters = [
      `[${bedInputIdx}:a]lowpass=f=1200,afade=t=in:st=0:d=0.4,afade=t=out:st=${Math.max(0.5, duration - 0.6)}:d=0.6,volume=0.85[aout]`,
    ];
  }

  const filterComplex = [...videoFilters, ...audioFilters].join(';');

  const overlayInputs = [];
  for (const ovPath of overlayPaths) {
    overlayInputs.push('-loop', '1', '-t', String(duration), '-i', ovPath);
  }

  const ffmpegArgs = [
    '-y',
    '-i', bgPlatePath,
    ...overlayInputs,
    '-f', 'lavfi', '-t', String(duration), '-i', `aevalsrc=exprs='${audioExpr}|${audioExpr}':s=44100:c=stereo`,
    ...extraInputs,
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
      phaseCount: numPhases,
      voiceoverProvider: voiceover?.provider || null,
      voiceoverVoice: voiceover?.voice || null,
      phaseTimingsSec: phaseWindows,
    };
  } finally {
    // Clean up temporary plate, transparent overlays & voiceover WAVs; keep final MP4 and cover image
    await Promise.allSettled([bgPlatePath, ...overlayPaths, ...voTempFiles].map((p) => fs.unlink(p)));
  }
}
