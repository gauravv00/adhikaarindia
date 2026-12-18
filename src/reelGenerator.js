import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { config } from './config.js';
import { renderReelOverlays, resolveImageAsDataUri } from './renderer.js';
import { buildCaptionDisplayLines, generateReelVoiceover } from './voiceover.js';

const AUDIO_DIR = path.join(config.rootDir, 'assets', 'audio');
const FONTS_DIR = path.join(config.rootDir, 'assets', 'fonts');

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
      if (stderr.length > 5000) stderr = stderr.slice(-5000);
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
        reject(new Error(`FFmpeg exited with code ${code}:\n${stderr.slice(-1400)}`));
      }
    });
  });
}

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function escapeFfmpegFilterPath(filePath) {
  return path
    .resolve(filePath)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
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

function selectMusicBedPath(editorial = {}) {
  const cat = String(editorial.category_tag || '').toUpperCase();
  const series = String(editorial.series_franchise || '').toUpperCase();
  if (
    cat === 'BREAKING' ||
    series === 'RULE_CHANGE_ALERT' ||
    series === 'KNOW_YOUR_ADHIKAR'
  ) {
    return path.join(AUDIO_DIR, 'bed_urgent.mp3');
  }
  if (series === 'INDIA_POWER_PLAY' || series === 'SPORTS_PRIDE') {
    return path.join(AUDIO_DIR, 'bed_pride.mp3');
  }
  return path.join(AUDIO_DIR, 'bed_explainer.mp3');
}

/**
 * Prepares Studio Framed Editorial media plates:
 *  - 1 full-bleed 1080x1920 heavily blurred, darkened ambient studio backdrop
 *  - N crisp 1152x648 (1.2x oversampled 16:9) hero photo plates (zero 7.2x blurry vertical upscaling!)
 */
async function prepareStudioMediaPlates(imageSources, numPhases, outputDir, prefix) {
  const validSources = (Array.isArray(imageSources) ? imageSources : []).filter(Boolean);
  if (validSources.length === 0) {
    throw new Error('At least one image source is required to generate a Reel.');
  }

  const buffers = await Promise.all(validSources.map((src) => resolveBufferFromSource(src)));
  const studioBackdropPath = path.join(outputDir, `${prefix}_studio_bg.jpg`);

  await sharp(buffers[0])
    .rotate()
    .resize(1080, 1920, { fit: 'cover', position: 'centre' })
    .blur(26)
    .modulate({ brightness: 0.30, saturation: 1.12 })
    .jpeg({ quality: 88, mozjpeg: true })
    .toFile(studioBackdropPath);

  const cropPositions = ['attention', 'centre', 'north', 'entropy'];
  const cardPlatePaths = [];

  for (let i = 0; i < numPhases; i++) {
    const buf = buffers[i % buffers.length];
    const position = cropPositions[i % cropPositions.length];
    const platePath = path.join(outputDir, `${prefix}_card_plate_${i + 1}.jpg`);

    await sharp(buf)
      .rotate()
      .resize(1152, 648, { fit: 'cover', position })
      .jpeg({ quality: 92, mozjpeg: true })
      .toFile(platePath);

    cardPlatePaths.push(platePath);
  }

  return {
    studioBackdropPath,
    cardPlatePaths,
    distinctPhotoCount: buffers.length,
  };
}

function estimateWordWeight(word) {
  const expanded = String(word || '')
    .replace(/₹\s*([\d,]+)/g, '$1 rupees')
    .replace(/%/g, ' percent');
  const clean = expanded.replace(/[^a-zA-Z0-9\s]/g, '');
  const vowelGroups = (clean.toLowerCase().match(/[aeiouy]+/g) || []).length;
  // Multi-digit numbers like 76,000 take ~4-6 syllables when spoken aloud
  const numTokens = clean.match(/\d+/g) || [];
  const digitSyllables = numTokens.reduce((sum, n) => sum + Math.max(1, Math.min(6, n.length * 1.15)), 0);
  const syllables = Math.max(1, vowelGroups + digitSyllables);
  let pauseWeight = 0;
  if (/[,;:]$/.test(word)) pauseWeight = 0.85;
  else if (/[.?!]$/.test(word)) pauseWeight = 1.4;
  return syllables + pauseWeight;
}

/**
 * Compacts spoken WordBoundary sequences like ["76,000", "crore", "rupees"] -> ["₹76,000", "CRORE"]
 * and ["90", "percent"] -> ["90%"] while preserving exact millisecond start/end sync.
 */
function compactSpokenMarksForDisplay(wordMarks) {
  const out = [];
  for (let i = 0; i < wordMarks.length; i++) {
    const cur = wordMarks[i];
    const next = wordMarks[i + 1];
    const next2 = wordMarks[i + 2];

    if (
      /^[\d,.]+$/.test(cur.word) &&
      next &&
      /^(crore|crores|lakh|lakhs)$/i.test(next.word) &&
      next2 &&
      /^rupees?$/i.test(next2.word)
    ) {
      out.push({ word: `₹${cur.word}`, startSec: cur.startSec, endSec: cur.endSec });
      out.push({ word: next.word, startSec: next.startSec, endSec: next2.endSec });
      i += 2;
      continue;
    }

    if (/^[\d,.]+$/.test(cur.word) && next && /^rupees?$/i.test(next.word)) {
      out.push({ word: `₹${cur.word}`, startSec: cur.startSec, endSec: next.endSec });
      i += 1;
      continue;
    }

    if (/^[\d,.]+$/.test(cur.word) && next && /^percent$/i.test(next.word)) {
      out.push({ word: `${cur.word}%`, startSec: cur.startSec, endSec: next.endSec });
      i += 1;
      continue;
    }

    out.push(cur);
  }
  return out;
}

function formatAssTime(sec) {
  const clamped = Math.max(0, Number(sec) || 0);
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = Math.floor(clamped % 60);
  const cs = Math.min(99, Math.round((clamped - Math.floor(clamped)) * 100));
  return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, ' ');
}

function groupWordsIntoChunks(words, maxWords = 3, maxChars = 22) {
  const chunks = [];
  let cur = [];
  let curLen = 0;

  for (const w of words) {
    const nextLen = curLen + (cur.length ? 1 : 0) + w.length;
    const hitLimit = cur.length >= maxWords || (cur.length >= 2 && nextLen > maxChars);
    if (hitLimit) {
      chunks.push(cur);
      cur = [w];
      curLen = w.length;
    } else {
      cur.push(w);
      curLen = nextLen;
    }
    if (/[.?!]$/.test(w) && cur.length >= 2) {
      chunks.push(cur);
      cur = [];
      curLen = 0;
    }
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/**
 * Generates per-beat .ass kinetic word-pop captions across ALL phases (Hook -> Beats -> CTA).
 * Uses millisecond-exact Edge TTS WordBoundary timestamps when available (falling back to spoken-syllable
 * timing for Gemini TTS), centered cleanly at y=1028 between the framed photo (y=948) and lower card (y>=1150).
 */
async function buildKineticAssSubtitles({ phaseWindows, speechWindows, displayLines, segments, outputPath }) {
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    // Alignment=8 (top-center), MarginL=72, MarginR=72, MarginV=1028 -> dead-center in the open gap below framed photo
    'Style: Kinetic,Inter Black,52,&H00FFFFFF,&H0000D4FF,&H0008080A,&H78000000,-1,0,0,0,100,100,0,0,1,5,2,8,72,72,1028,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events = [];

  for (let i = 0; i < phaseWindows.length; i++) {
    const segStart = speechWindows?.[i]?.start ?? phaseWindows[i].start + 0.04;
    const segEnd = speechWindows?.[i]?.end ?? phaseWindows[i].end - 0.04;
    const segDur = Math.max(0.4, segEnd - segStart);

    const rawMarks = segments?.[i]?.wordMarks;
    let wordTimings = [];

    if (Array.isArray(rawMarks) && rawMarks.length > 0) {
      const compacted = compactSpokenMarksForDisplay(rawMarks);
      wordTimings = compacted.map((m, idx) => {
        const start = segStart + m.startSec;
        // Bridge tiny inter-word gaps cleanly so captions never flicker off between words
        const nextStart =
          idx < compacted.length - 1 ? segStart + compacted[idx + 1].startSec : segEnd;
        const end = Math.max(start + 0.04, Math.min(segEnd, nextStart));
        return { word: m.word, start, end };
      });
    } else {
      const rawLine = String(displayLines[i] || '').trim();
      const words = rawLine.split(/\s+/).filter(Boolean);
      if (words.length === 0) continue;

      const weights = words.map(estimateWordWeight);
      const totalWeight = weights.reduce((a, b) => a + b, 0) || words.length;
      let cursor = segStart;
      for (let wIdx = 0; wIdx < words.length; wIdx++) {
        const wDur = (weights[wIdx] / totalWeight) * segDur;
        const wStart = cursor;
        const wEnd = wIdx === words.length - 1 ? segEnd : cursor + wDur;
        wordTimings.push({ word: words[wIdx], start: wStart, end: wEnd });
        cursor = wEnd;
      }
    }

    if (wordTimings.length === 0) continue;

    // Keep each chunk strictly 1 clean centered line (max 3 words, max 20 chars)
    const chunks = groupWordsIntoChunks(
      wordTimings.map((w) => w.word),
      3,
      20
    );
    let globalWordIdx = 0;

    for (const chunkWords of chunks) {
      const chunkItems = wordTimings.slice(globalWordIdx, globalWordIdx + chunkWords.length);
      globalWordIdx += chunkWords.length;

      for (let activeIdx = 0; activeIdx < chunkItems.length; activeIdx++) {
        const active = chunkItems[activeIdx];
        if (active.end - active.start < 0.03) continue;

        const rendered = chunkItems
          .map((item, idx) => {
            const safe = escapeAssText(item.word.toUpperCase());
            if (idx === activeIdx) {
              // Rock-steady electric gold color pop (no scale-jump wobble)
              return `{\\c&H00D4FF&}${safe}{\\c&H00FFFFFF&}`;
            }
            return safe;
          })
          .join(' ');

        events.push(
          `Dialogue: 0,${formatAssTime(active.start)},${formatAssTime(active.end)},Kinetic,,0,0,0,,${rendered}`
        );
      }
    }
  }

  if (events.length === 0) return null;

  await fs.writeFile(outputPath, [...header, ...events, ''].join('\n'), 'utf8');
  return outputPath;
}

/**
 * Generates a high-retention 1080x1920 30fps H.264/AAC Studio Broadcast Reel (~11-13s default, ~9-11s Breaking Flash):
 *  - Studio Framed 960x540 16:9 Editorial Card over blurred dark ambient studio backdrop (zero 7.2x upscaling)
 *  - Safe-zone Playwright overlays (Series Desk Badge + Hook + Compact Lower-Thirds + DM/Checklist CTAs)
 *  - Per-beat kinetic .ass word-pop karaoke captions synced to exact WAV beat boundaries (0ms cut drift)
 *  - Indian-English-first anchor voiceover mixed with real copyright-free MP3 broadcast beds (sidechain ducked) + SFX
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
  fastBreakingMode = false,
}) {
  await fs.mkdir(outputDir, { recursive: true });

  const fps = 30;
  const fadeDur = 0.14;
  const videoPath = path.join(outputDir, `${prefix}.mp4`);
  const assPath = path.join(outputDir, `${prefix}_captions.ass`);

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
    renderReelOverlays({ editorial, imageUrl, outputDir, prefix, fastBreakingMode }),
    generateReelVoiceover({ editorial, outputDir, prefix, provider: voiceoverProvider, fastBreakingMode }),
  ]);

  const numPhases = overlayPaths.length;
  const { studioBackdropPath, cardPlatePaths, distinctPhotoCount } = await prepareStudioMediaPlates(
    bgSources,
    numPhases,
    outputDir,
    prefix
  );
  const voTempFiles = voiceover?.segments?.map((s) => s.path) || [];

  const hasMatchingVo =
    voiceover && Array.isArray(voiceover.segments) && voiceover.segments.length === numPhases;

  let duration = Math.max(9, Math.min(20, Number(durationSec) || 12));
  const phaseWindows = [];
  const speechWindows = [];
  let voTimings = null;

  if (hasMatchingVo) {
    const leadIn = 0.06;
    const gap = 0.07;
    const tail = 0.20;
    let cursor = 0;

    for (let i = 0; i < numPhases; i++) {
      const segDur = voiceover.segments[i].durationSec;
      const start = Number(cursor.toFixed(3));
      const padBefore = i === 0 ? leadIn : 0;
      const padAfter = i === numPhases - 1 ? tail : gap;
      const speechStart = Number((cursor + padBefore).toFixed(3));
      const speechEnd = Number((speechStart + segDur).toFixed(3));
      cursor += padBefore + segDur + padAfter;
      phaseWindows.push({ start, end: Number(cursor.toFixed(3)) });
      speechWindows.push({ start: speechStart, end: speechEnd });
    }

    duration = Number(Math.max(8, Math.min(28, cursor)).toFixed(2));
    phaseWindows[numPhases - 1].end = duration;
    voTimings = { leadIn, gap, tail };
  } else {
    const weights =
      numPhases >= 3
        ? [0.24, ...Array(numPhases - 2).fill((1 - 0.44) / (numPhases - 2)), 0.20]
        : Array(numPhases).fill(1 / numPhases);
    let cursor = 0;
    for (let i = 0; i < numPhases; i++) {
      const start = Number(cursor.toFixed(3));
      cursor += duration * weights[i];
      const end = i === numPhases - 1 ? duration : Number(cursor.toFixed(3));
      phaseWindows.push({ start, end });
      speechWindows.push({ start: start + 0.05, end: Math.max(start + 0.2, end - 0.05) });
    }
  }

  const displayLines = hasMatchingVo
    ? voiceover.segments.map((s) => s.displayText || s.text)
    : buildCaptionDisplayLines(editorial, { fastBreakingMode });

  const generatedAssPath = await buildKineticAssSubtitles({
    phaseWindows,
    speechWindows,
    displayLines,
    segments: hasMatchingVo ? voiceover.segments : null,
    outputPath: assPath,
  });

  // Resolve bundled copyright-free MP3 broadcast bed & SFX
  const preferredBedPath = selectMusicBedPath(editorial);
  const hasBedMp3 = await fileExists(preferredBedPath);
  const whooshPath = path.join(AUDIO_DIR, 'sfx_whoosh.mp3');
  const impactPath = path.join(AUDIO_DIR, 'sfx_impact.mp3');
  const hasWhoosh = await fileExists(whooshPath);
  const hasImpact = await fileExists(impactPath);

  // Input index map:
  //   0                      = studioBackdropPath (1080x1920 blurred dark backdrop)
  //   1 .. numPhases         = cardPlatePaths (1152x648 crisp hero plates)
  //   numPhases+1 .. 2*numPhases = overlayPaths (Playwright transparent overlays)
  //   bedInputIdx            = broadcast MP3 bed (or fallback lavfi)
  //   sfx inputs (optional)  = impact + whoosh
  //   voBaseIdx ..           = per-beat WAV segments
  const ffmpegInputs = ['-loop', '1', '-t', String(duration), '-i', studioBackdropPath];
  for (const cardPath of cardPlatePaths) {
    ffmpegInputs.push('-i', cardPath);
  }
  for (const ovPath of overlayPaths) {
    ffmpegInputs.push('-loop', '1', '-t', String(duration), '-i', ovPath);
  }

  const cardBaseIdx = 1;
  const overlayBaseIdx = 1 + numPhases;
  const bedInputIdx = 1 + numPhases * 2;

  if (hasBedMp3) {
    ffmpegInputs.push('-stream_loop', '-1', '-t', String(duration), '-i', preferredBedPath);
  } else {
    ffmpegInputs.push(
      '-f',
      'lavfi',
      '-t',
      String(duration),
      '-i',
      `aevalsrc=exprs='0.08*sin(2*PI*110*t)|0.08*sin(2*PI*110*t)':s=44100:c=stereo`
    );
  }

  let nextIdx = bedInputIdx + 1;
  let impactIdx = null;
  let whooshIdx = null;

  if (hasImpact) {
    impactIdx = nextIdx++;
    ffmpegInputs.push('-i', impactPath);
  }
  if (hasWhoosh && numPhases > 1) {
    whooshIdx = nextIdx++;
    ffmpegInputs.push('-i', whooshPath);
  }

  const voBaseIdx = nextIdx;
  if (voTimings && hasMatchingVo) {
    for (const seg of voiceover.segments) {
      ffmpegInputs.push('-i', seg.path);
    }
  }

  // --- VIDEO FILTERGRAPH ---
  const videoFilters = [];
  const cardConcatInputs = [];

  for (let i = 0; i < numPhases; i++) {
    const { start, end } = phaseWindows[i];
    const phaseFrames = Math.max(12, Math.round((end - start) * fps));
    const step = (0.07 / phaseFrames).toFixed(6);

    let zoomExpr;
    if (i % 2 === 0) {
      zoomExpr = `min(zoom+${step},1.08)`;
    } else {
      zoomExpr = `if(eq(on,1),1.08,max(zoom-${step},1.01))`;
    }

    videoFilters.push(
      `[${cardBaseIdx + i}:v]zoompan=z='${zoomExpr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${phaseFrames}:s=960x540:fps=${fps},setsar=1,pad=964:544:2:2:color=white@0.26,format=rgba[card${i + 1}]`
    );
    cardConcatInputs.push(`[card${i + 1}]`);
  }

  videoFilters.push(`${cardConcatInputs.join('')}concat=n=${numPhases}:v=1:a=0,format=rgba[cards]`);
  videoFilters.push(`[0:v]format=rgba[studio_bg]`);
  videoFilters.push(`[studio_bg][cards]overlay=58:404:shortest=1[base_frame]`);

  for (let i = 0; i < numPhases; i++) {
    const { start, end } = phaseWindows[i];
    const fadeOutStart = Number(Math.max(start + 0.2, end - fadeDur).toFixed(3));
    videoFilters.push(
      `[${overlayBaseIdx + i}:v]format=rgba,fade=t=in:st=${start}:d=${fadeDur}:alpha=1,fade=t=out:st=${fadeOutStart}:d=${fadeDur}:alpha=1[o${i + 1}]`
    );
  }

  for (let i = 0; i < numPhases; i++) {
    const { start, end } = phaseWindows[i];
    const prevLabel = i === 0 ? 'base_frame' : `v${i}`;
    const isLast = i === numPhases - 1;
    const outLabel = isLast ? '[v_pre_sub]' : `[v${i + 1}]`;
    videoFilters.push(`[${prevLabel}][o${i + 1}]overlay=0:0:enable='between(t,${start},${end})'${outLabel}`);
  }

  if (generatedAssPath) {
    const escapedAss = escapeFfmpegFilterPath(generatedAssPath);
    const escapedFonts = escapeFfmpegFilterPath(FONTS_DIR);
    videoFilters.push(
      `[v_pre_sub]ass='${escapedAss}':fontsdir='${escapedFonts}',format=yuv420p[vout]`
    );
  } else {
    videoFilters.push(`[v_pre_sub]format=yuv420p[vout]`);
  }

  // --- AUDIO FILTERGRAPH ---
  const audioFilters = [];
  const mixInputs = [];

  if (voTimings && hasMatchingVo) {
    const { leadIn, gap, tail } = voTimings;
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
      `[vo_concat]highpass=f=85,equalizer=f=220:t=q:w=1.0:g=1.8,equalizer=f=3000:t=q:w=1.4:g=1.5,equalizer=f=7500:t=q:w=1.5:g=-1.8,acompressor=threshold=-18dB:ratio=2.5:attack=12:release=130:makeup=3.5dB,aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[vo_mix][vo_sc]`,
      `[${bedInputIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,afade=t=in:st=0:d=0.25,afade=t=out:st=${Math.max(0.4, duration - 0.5)}:d=0.5,volume=0.26[bed_pre]`,
      `[bed_pre][vo_sc]sidechaincompress=threshold=0.03:ratio=6:attack=15:release=250[bed_ducked]`
    );
    mixInputs.push('[vo_mix]', '[bed_ducked]');
  } else {
    audioFilters.push(
      `[${bedInputIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,afade=t=in:st=0:d=0.25,afade=t=out:st=${Math.max(0.4, duration - 0.5)}:d=0.5,volume=0.65[bed_only]`
    );
    mixInputs.push('[bed_only]');
  }

  // Mix subtle broadcast impact SFX at t=0 and whoosh SFX at each beat transition
  const sfxLabels = [];
  if (impactIdx !== null) {
    audioFilters.push(
      `[${impactIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0.26[sfx_imp]`
    );
    sfxLabels.push('[sfx_imp]');
  }
  if (whooshIdx !== null) {
    const cutCount = numPhases - 1;
    if (cutCount === 1) {
      const ms = Math.max(0, Math.round(phaseWindows[1].start * 1000));
      audioFilters.push(
        `[${whooshIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,adelay=${ms}|${ms},volume=0.22[sfx_w1]`
      );
      sfxLabels.push('[sfx_w1]');
    } else if (cutCount > 1) {
      const splitOuts = Array.from({ length: cutCount }, (_, k) => `[wsrc${k + 1}]`).join('');
      audioFilters.push(
        `[${whooshIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=${cutCount}${splitOuts}`
      );
      for (let k = 0; k < cutCount; k++) {
        const ms = Math.max(0, Math.round(phaseWindows[k + 1].start * 1000));
        audioFilters.push(`[wsrc${k + 1}]adelay=${ms}|${ms},volume=0.20[sfx_w${k + 1}]`);
        sfxLabels.push(`[sfx_w${k + 1}]`);
      }
    }
  }

  const allAudioInputs = [...mixInputs, ...sfxLabels];
  if (allAudioInputs.length > 1) {
    audioFilters.push(
      `${allAudioInputs.join('')}amix=inputs=${allAudioInputs.length}:duration=first:normalize=0,alimiter=limit=0.94:attack=5:release=50[aout]`
    );
  } else {
    audioFilters.push(`${allAudioInputs[0]}alimiter=limit=0.94:attack=5:release=50[aout]`);
  }

  const filterComplex = [...videoFilters, ...audioFilters].join(';');

  const ffmpegArgs = [
    '-y',
    ...ffmpegInputs,
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-t',
    String(duration),
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '22',
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(fps),
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '44100',
    '-ac',
    '2',
    '-movflags',
    '+faststart',
    videoPath,
  ];

  const tempFiles = [
    studioBackdropPath,
    ...cardPlatePaths,
    ...overlayPaths,
    ...voTempFiles,
    ...(generatedAssPath ? [generatedAssPath] : []),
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
      musicBed: hasBedMp3 ? path.basename(preferredBedPath) : 'fallback',
      hasKineticCaptions: Boolean(generatedAssPath),
      phaseTimingsSec: phaseWindows,
    };
  } finally {
    await Promise.allSettled(tempFiles.map((p) => fs.unlink(p)));
  }
}
