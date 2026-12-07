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
 * Generates an Instagram-ready 1080x1920 30fps H.264/AAC breaking-news Motion Reel:
 *  - Smooth Ken Burns slow zoom-in on the verified news photo
 *  - 3 timed kinetic Playwright overlays (Hook -> Shock Fact -> Debate CTA)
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

  const [ov1, ov2, ov3] = overlayPaths;
  const voTempFiles = voiceover?.segments?.map((s) => s.path) || [];

  // Compute video phase timings — synced directly to the 3 voiceover segments when available
  let duration = Math.max(7, Math.min(20, Number(durationSec) || 10));
  let t1 = Number((duration * 0.36).toFixed(2));
  let t2 = Number((duration * 0.70).toFixed(2));
  let voTimings = null;

  if (voiceover && Array.isArray(voiceover.segments) && voiceover.segments.length === 3) {
    const [seg1, seg2, seg3] = voiceover.segments;
    const leadIn = 0.14;
    const gap1 = 0.22;
    const gap2 = 0.22;
    const tail = 0.55;

    t1 = Number((leadIn + seg1.durationSec + gap1).toFixed(2));
    t2 = Number((t1 + seg2.durationSec + gap2).toFixed(2));
    duration = Number(Math.max(8, Math.min(30, t2 + seg3.durationSec + tail)).toFixed(2));

    voTimings = { leadIn, gap1, gap2, tail };
  }

  const totalFrames = Math.round(duration * fps);
  const zoomStep = Math.max(0.0002, 0.14 / Math.max(1, totalFrames)).toFixed(6);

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
    // Timed alpha-faded Playwright overlays synced to voiceover beats
    `[1:v]format=rgba,fade=t=in:st=0:d=${fadeDur}:alpha=1,fade=t=out:st=${Math.max(0.5, t1 - fadeDur)}:d=${fadeDur}:alpha=1[o1]`,
    `[2:v]format=rgba,fade=t=in:st=${t1}:d=${fadeDur}:alpha=1,fade=t=out:st=${Math.max(t1 + 0.5, t2 - fadeDur)}:d=${fadeDur}:alpha=1[o2]`,
    `[3:v]format=rgba,fade=t=in:st=${t2}:d=${fadeDur}:alpha=1,fade=t=out:st=${Math.max(t2 + 0.5, duration - fadeDur)}:d=${fadeDur}:alpha=1[o3]`,
    // Layer overlays sequentially onto background
    `[bg][o1]overlay=0:0:enable='between(t,0,${t1})'[v1]`,
    `[v1][o2]overlay=0:0:enable='between(t,${t1},${t2})'[v2]`,
    `[v2][o3]overlay=0:0:enable='between(t,${t2},${duration})',format=yuv420p[vout]`,
  ];

  let audioFilters;
  const extraInputs = [];

  if (voTimings && voiceover) {
    const { leadIn, gap1, gap2, tail } = voTimings;
    extraInputs.push(
      '-i', voiceover.segments[0].path,
      '-i', voiceover.segments[1].path,
      '-i', voiceover.segments[2].path
    );
    audioFilters = [
      // Sample-accurate 44.1kHz stereo silence spacers so voiceover plays cleanly to the very last frame
      `anullsrc=r=44100:cl=stereo:d=${leadIn}[s0]`,
      `anullsrc=r=44100:cl=stereo:d=${gap1}[s1]`,
      `anullsrc=r=44100:cl=stereo:d=${gap2}[s2]`,
      `anullsrc=r=44100:cl=stereo:d=${tail}[s3]`,
      `[5:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[vseg1]`,
      `[6:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[vseg2]`,
      `[7:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[vseg3]`,
      `[s0][vseg1][s1][vseg2][s2][vseg3][s3]concat=n=7:v=0:a=1[vo_concat]`,
      // Warm studio broadcast mic EQ (adds chest warmth, gentle vocal clarity, tames synthetic treble zing)
      // + zero-lookahead broadcast compressor so the tail is never truncated
      `[vo_concat]highpass=f=85,equalizer=f=220:t=q:w=1.0:g=1.8,equalizer=f=3000:t=q:w=1.4:g=1.2,equalizer=f=7500:t=q:w=1.5:g=-2.0,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=140:makeup=3.5dB,aresample=44100[vo]`,
      // Subtle, warm low-end newsroom pulse bed underneath (no bright metallic synth competing with voice)
      `[4:a]lowpass=f=520,afade=t=in:st=0:d=0.4,afade=t=out:st=${Math.max(0.5, duration - 0.8)}:d=0.8,volume=0.11,aresample=44100[bed]`,
      // Final broadcast master mix spanning the full video duration
      `[vo][bed]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.94:attack=5:release=50[aout]`,
    ];
  } else {
    // Fallback: ambient newsroom pulse only
    audioFilters = [
      `[4:a]lowpass=f=1200,afade=t=in:st=0:d=0.4,afade=t=out:st=${Math.max(0.5, duration - 0.6)}:d=0.6,volume=0.85[aout]`,
    ];
  }

  const filterComplex = [...videoFilters, ...audioFilters].join(';');

  const ffmpegArgs = [
    '-y',
    '-i', bgPlatePath,
    '-loop', '1', '-t', String(duration), '-i', ov1,
    '-loop', '1', '-t', String(duration), '-i', ov2,
    '-loop', '1', '-t', String(duration), '-i', ov3,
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
      voiceoverProvider: voiceover?.provider || null,
      voiceoverVoice: voiceover?.voice || null,
      phaseTimingsSec: { t1, t2, duration },
    };
  } finally {
    // Clean up temporary plate, transparent overlays & voiceover WAVs; keep final MP4 and cover image
    await Promise.allSettled([bgPlatePath, ...overlayPaths, ...voTempFiles].map((p) => fs.unlink(p)));
  }
}
