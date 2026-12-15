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

async function resolveBufferFromSource(imageSource) {
  if (Buffer.isBuffer(imageSource)) {
    return imageSource;
  }
  const dataUri = await resolveImageAsDataUri(imageSource);
  const match = dataUri.match(/^data:[^;]+;base64,(.+)$/);
  if (!match) {
    throw new Error('Could not decode image data URI for Reel background.');
  }
  return Buffer.from(match[1], 'base64');
}

/**
 * Prepares crisp 1296x2304 (1.2x oversampled) background plates for each visual cut
 * using distinct verified story photos (when available) + varied focal crops so every
 * 3-4 second phase delivers fresh visual motion instead of a frozen single frame.
 */
async function preparePhaseBackgroundPlates(imageSources, numPhases, outputDir, prefix) {
  const validSources = (Array.isArray(imageSources) ? imageSources : []).filter(Boolean);
  if (validSources.length === 0) {
    throw new Error('At least one image source is required to generate a Reel.');
  }

  const buffers = await Promise.all(validSources.map((src) => resolveBufferFromSource(src)));
  const cropPositions = ['attention', 'centre', 'north', 'entropy'];
  const platePaths = [];

  for (let i = 0; i < numPhases; i++) {
    const buf = buffers[i % buffers.length];
    const position = cropPositions[i % cropPositions.length];
    const platePath = path.join(outputDir, `${prefix}_bg_plate_${i + 1}.jpg`);

    await sharp(buf)
      .rotate()
      .resize(1296, 2304, { fit: 'cover', position })
      .jpeg({ quality: 92, mozjpeg: true })
      .toFile(platePath);

    platePaths.push(platePath);
  }

  return {
    platePaths,
    distinctPhotoCount: buffers.length,
  };
}

/**
 * Generates a high-retention 1080x1920 30fps H.264/AAC Fast-Cut Editorial Reel (~14-17s):
 *  - Multi-cut visual background across phases (switches between distinct verified story photos
 *    with alternating Ken Burns zoom-in / zoom-out / subtle pan motion every 3-4 seconds)
 *  - Dynamic N timed kinetic Playwright overlays (Hook -> Core Fact -> Real Impact -> Verdict CTA)
 *  - Tight, zero-dead-air English anchor voiceover (Gemini Native TTS + Edge Neural fallback)
 *    mixed cleanly over a softly ducked copyright-free newsroom pulse bed
 *  - Matching 1080x1920 cover image for the Instagram grid
 */
export async function generateReel({
  editorial,
  imageUrl,
  imageBuffer = null,
  images = [],
  outputDir,
  prefix = `reel_${Date.now()}`,
  durationSec = config.reelDurationSec,
  voiceoverProvider = config.reelVoiceProvider,
}) {
  await fs.mkdir(outputDir, { recursive: true });

  const fps = 30;
  const fadeDur = 0.16;

  const videoPath = path.join(outputDir, `${prefix}.mp4`);

  // Collect up to 3 distinct editorial photo sources (buffers preferred over URLs)
  const bgSources = [];
  if (Array.isArray(images) && images.length > 0) {
    for (const img of images) {
      const src = img?.buffer || img?.dataUri || img?.url || (Buffer.isBuffer(img) ? img : null);
      if (src) bgSources.push(src);
    }
  }
  if (bgSources.length === 0) {
    bgSources.push(imageBuffer || imageUrl);
  }

  const [{ coverPath, overlayPaths }, voiceover] = await Promise.all([
    renderReelOverlays({ editorial, imageUrl, outputDir, prefix }),
    generateReelVoiceover({ editorial, outputDir, prefix, provider: voiceoverProvider }),
  ]);

  const numPhases = overlayPaths.length;
  const { platePaths, distinctPhotoCount } = await preparePhaseBackgroundPlates(
    bgSources,
    numPhases,
    outputDir,
    prefix
  );
  const voTempFiles = voiceover?.segments?.map((s) => s.path) || [];

  // Compute tight, zero-dead-air phase windows synced 1-to-1 with voiceover segments
  const hasMatchingVo =
    voiceover && Array.isArray(voiceover.segments) && voiceover.segments.length === numPhases;

  let duration = Math.max(10, Math.min(24, Number(durationSec) || 15));
  const phaseWindows = [];
  let voTimings = null;

  if (hasMatchingVo) {
    const leadIn = 0.08;
    const gap = 0.14;
    const tail = 0.35;
    let cursor = 0;

    for (let i = 0; i < numPhases; i++) {
      const segDur = voiceover.segments[i].durationSec;
      const start = Number(cursor.toFixed(2));
      const padBefore = i === 0 ? leadIn : 0;
      const padAfter = i === numPhases - 1 ? tail : gap;
      cursor += padBefore + segDur + padAfter;
      phaseWindows.push({ start, end: Number(cursor.toFixed(2)) });
    }

    duration = Number(Math.max(9, Math.min(34, cursor)).toFixed(2));
    phaseWindows[numPhases - 1].end = duration;
    voTimings = { leadIn, gap, tail };
  } else {
    // Proportional fast-cut visual pacing when voiceover is disabled
    const weights =
      numPhases >= 3
        ? [0.22, ...Array(numPhases - 2).fill((1 - 0.40) / (numPhases - 2)), 0.18]
        : Array(numPhases).fill(1 / numPhases);
    let cursor = 0;
    for (let i = 0; i < numPhases; i++) {
      const start = Number(cursor.toFixed(2));
      cursor += duration * weights[i];
      const end = i === numPhases - 1 ? duration : Number(cursor.toFixed(2));
      phaseWindows.push({ start, end });
    }
  }

  // Synthesized subtle modern newsroom pulse (copyright-free)
  const audioExpr =
    '0.14*sin(2*PI*110*t)*exp(-0.2*mod(t,2))+' +
    '0.07*sin(2*PI*165*t)*exp(-1.2*mod(t,0.5))+' +
    '0.04*sin(2*PI*220*t)*exp(-2.8*mod(t,0.5))+' +
    '0.03*sin(2*PI*330*t)*exp(-5.0*mod(t,1.0))';

  const videoFilters = [];
  const bgConcatInputs = [];

  // Build alternating Ken Burns motion per phase (zoom-in / subtle zoom-out / slight drift)
  // so every 3-4s cut visually refreshes the viewer's attention!
  for (let i = 0; i < numPhases; i++) {
    const { start, end } = phaseWindows[i];
    const phaseFrames = Math.max(15, Math.round((end - start) * fps));
    const step = (0.10 / phaseFrames).toFixed(6);

    let zoomExpr;
    let xExpr;
    let yExpr;

    if (i % 3 === 0) {
      // Punchy slow zoom-in on center subject
      zoomExpr = `min(zoom+${step},1.14)`;
      xExpr = 'iw/2-(iw/zoom/2)';
      yExpr = 'ih/2-(ih/zoom/2)';
    } else if (i % 3 === 1) {
      // Gentle pull-back zoom-out for visual contrast on Beat 1
      zoomExpr = `if(eq(on,1),1.13,max(zoom-${step},1.02))`;
      xExpr = 'iw/2-(iw/zoom/2)';
      yExpr = 'ih/2-(ih/zoom/2)';
    } else {
      // Subtle zoom-in with slight upward-center editorial tilt on Beat 2
      zoomExpr = `min(zoom+${step},1.13)`;
      xExpr = 'iw/2-(iw/zoom/2)';
      yExpr = 'ih*0.44-(ih/zoom/2)';
    }

    videoFilters.push(
      `[${i}:v]zoompan=z='${zoomExpr}':x='${xExpr}':y='${yExpr}':d=${phaseFrames}:s=1080x1920:fps=${fps},setsar=1,format=rgba[bg${i + 1}]`
    );
    bgConcatInputs.push(`[bg${i + 1}]`);
  }

  videoFilters.push(`${bgConcatInputs.join('')}concat=n=${numPhases}:v=1:a=0,format=rgba[bg]`);

  // Overlay input indices start right after the `numPhases` background plate inputs
  const overlayBaseIdx = numPhases;

  for (let i = 0; i < numPhases; i++) {
    const { start, end } = phaseWindows[i];
    const fadeOutStart = Number(Math.max(start + 0.25, end - fadeDur).toFixed(2));
    videoFilters.push(
      `[${overlayBaseIdx + i}:v]format=rgba,fade=t=in:st=${start}:d=${fadeDur}:alpha=1,fade=t=out:st=${fadeOutStart}:d=${fadeDur}:alpha=1[o${i + 1}]`
    );
  }

  for (let i = 0; i < numPhases; i++) {
    const { start, end } = phaseWindows[i];
    const prevLabel = i === 0 ? 'bg' : `v${i}`;
    const outLabel = i === numPhases - 1 ? ',format=yuv420p[vout]' : `[v${i + 1}]`;
    videoFilters.push(`[${prevLabel}][o${i + 1}]overlay=0:0:enable='between(t,${start},${end})'${outLabel}`);
  }

  const bedInputIdx = numPhases * 2;
  const voBaseIdx = bedInputIdx + 1;

  let audioFilters;
  const extraInputs = [];

  if (voTimings && hasMatchingVo) {
    const { leadIn, gap, tail } = voTimings;
    for (const seg of voiceover.segments) {
      extraInputs.push('-i', seg.path);
    }

    audioFilters = [];
    const concatParts = [];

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
      `[vo_concat]highpass=f=85,equalizer=f=220:t=q:w=1.0:g=1.8,equalizer=f=3000:t=q:w=1.4:g=1.3,equalizer=f=7500:t=q:w=1.5:g=-2.0,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=140:makeup=3.5dB,aresample=44100[vo]`,
      `[${bedInputIdx}:a]lowpass=f=520,afade=t=in:st=0:d=0.3,afade=t=out:st=${Math.max(0.4, duration - 0.6)}:d=0.6,volume=0.11,aresample=44100[bed]`,
      `[vo][bed]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.94:attack=5:release=50[aout]`
    );
  } else {
    audioFilters = [
      `[${bedInputIdx}:a]lowpass=f=1200,afade=t=in:st=0:d=0.3,afade=t=out:st=${Math.max(0.4, duration - 0.5)}:d=0.5,volume=0.85[aout]`,
    ];
  }

  const filterComplex = [...videoFilters, ...audioFilters].join(';');

  const plateInputs = [];
  for (const platePath of platePaths) {
    plateInputs.push('-i', platePath);
  }

  const overlayInputs = [];
  for (const ovPath of overlayPaths) {
    overlayInputs.push('-loop', '1', '-t', String(duration), '-i', ovPath);
  }

  const ffmpegArgs = [
    '-y',
    ...plateInputs,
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
      distinctPhotoCount,
      voiceoverProvider: voiceover?.provider || null,
      voiceoverVoice: voiceover?.voice || null,
      phaseTimingsSec: phaseWindows,
    };
  } finally {
    await Promise.allSettled([...platePaths, ...overlayPaths, ...voTempFiles].map((p) => fs.unlink(p)));
  }
}
