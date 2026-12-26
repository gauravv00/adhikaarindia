import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { config } from './config.js';
import { stripEmDashes, VISUAL_TEMPLATES } from './aiFormatter.js';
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
 * Picks the strongest safe visual template given editorial metadata + real photo count:
 *  - KINETIC_STAT is disabled (analytics showed 67.1% skip rate & 42 median reach vs HERO_PHOTO)
 *  - SPLIT_CLASH strictly requires >= 2 distinct real photos (never renders fake placeholders!)
 *  - COURT_CIRCULAR_ZOOM requires a verified doc_quote
 *  - Otherwise defaults cleanly to full-bleed HERO_PHOTO
 */
export function resolveEffectiveVisualTemplate(editorial = {}, distinctPhotoCount = 1) {
  const requested = String(editorial.visual_template || 'HERO_PHOTO').trim().toUpperCase();
  const vc = editorial.visual_card && typeof editorial.visual_card === 'object' ? editorial.visual_card : {};

  if (requested === 'KINETIC_STAT') {
    return 'HERO_PHOTO';
  }
  if (requested === 'SPLIT_CLASH') {
    return distinctPhotoCount >= 2 ? 'SPLIT_CLASH' : 'HERO_PHOTO';
  }
  if (requested === 'COURT_CIRCULAR_ZOOM') {
    return vc.doc_quote ? 'COURT_CIRCULAR_ZOOM' : 'HERO_PHOTO';
  }
  return VISUAL_TEMPLATES.includes(requested) ? requested : 'HERO_PHOTO';
}

// Full-bleed 1080x1460 photo stage (top 76% of 9:16 screen, zero top letterbox bar)
const TEMPLATE_MEDIA_GEOMETRY = {
  HERO_PHOTO: { mode: 'single', plateW: 1296, plateH: 1752, outW: 1080, outH: 1460 },
  COURT_CIRCULAR_ZOOM: { mode: 'single', plateW: 1296, plateH: 1752, outW: 1080, outH: 1460 },
  SPLIT_CLASH: { mode: 'split', plateW: 642, plateH: 1752, outW: 535, outH: 1460 },
};

async function resolveImageItems(imageSources) {
  const validSources = (Array.isArray(imageSources) ? imageSources : []).filter(Boolean);
  if (validSources.length === 0) {
    throw new Error('At least one image source is required to generate a Reel.');
  }

  return Promise.all(
    validSources.map(async (src) => {
      const hasFace = Boolean(!Buffer.isBuffer(src) && src?.hasFace);
      const raw = Buffer.isBuffer(src) ? src : src?.buffer || src?.dataUri || src?.url || src;
      const buf = await resolveBufferFromSource(raw);
      const dataUri =
        typeof raw === 'string' && raw.startsWith('data:')
          ? raw
          : `data:image/jpeg;base64,${buf.toString('base64')}`;
      return { buf, dataUri, hasFace };
    })
  );
}

/**
 * Prepares crisp, exact-aspect media plates matching the active template's Band 2 cutout
 * (y=386..1046 on solid #0B0D12 canvas, ZERO gradients, ZERO overlap with header or subtitles).
 */
async function prepareTemplateMediaPlates(resolvedItems, effectiveTemplate, numPhases, outputDir, prefix) {
  const geom = TEMPLATE_MEDIA_GEOMETRY[effectiveTemplate] || TEMPLATE_MEDIA_GEOMETRY.HERO_PHOTO;
  const plates = [];

  if (geom.mode === 'split') {
    const leftItem = resolvedItems[0];
    const rightItem = resolvedItems[1] || resolvedItems[0];
    for (let i = 0; i < numPhases; i++) {
      const leftPos = leftItem.hasFace || i === 0 ? 'north' : 'attention';
      const rightPos = rightItem.hasFace || i === 0 ? 'north' : 'attention';
      const leftPath = path.join(outputDir, `${prefix}_split_l_${i + 1}.jpg`);
      const rightPath = path.join(outputDir, `${prefix}_split_r_${i + 1}.jpg`);

      await Promise.all([
        sharp(leftItem.buf)
          .rotate()
          .resize(geom.plateW, geom.plateH, { fit: 'cover', position: leftPos })
          .sharpen({ sigma: 0.8 })
          .jpeg({ quality: 92, mozjpeg: true })
          .toFile(leftPath),
        sharp(rightItem.buf)
          .rotate()
          .resize(geom.plateW, geom.plateH, { fit: 'cover', position: rightPos })
          .sharpen({ sigma: 0.8 })
          .jpeg({ quality: 92, mozjpeg: true })
          .toFile(rightPath),
      ]);

      plates.push({ mode: 'split', leftPath, rightPath, outW: geom.outW, outH: geom.outH });
    }
    return plates;
  }

  for (let i = 0; i < numPhases; i++) {
    const item = resolvedItems[i % resolvedItems.length];
    const position = item.hasFace || i === 0 ? 'north' : i % 2 === 1 ? 'attention' : 'centre';
    const platePath = path.join(outputDir, `${prefix}_hero_plate_${i + 1}.jpg`);

    await sharp(item.buf)
      .rotate()
      .resize(geom.plateW, geom.plateH, { fit: 'cover', position })
      .sharpen({ sigma: 0.8 })
      .jpeg({ quality: 92, mozjpeg: true })
      .toFile(platePath);

    plates.push({ mode: 'single', path: platePath, outW: geom.outW, outH: geom.outH });
  }

  return plates;
}

function estimateWordWeight(word) {
  const raw = String(word || '').trim();
  let pauseWeight = 0;
  if (/[,;:]$/.test(raw)) pauseWeight = 0.85;
  else if (/[.?!]$/.test(raw)) pauseWeight = 1.4;

  // Spelled-out uppercase acronyms (RBI, UPI, GST, BCCI, NCPCR, FIR, SMS, PSL, UIDAI, EU, US)
  // take ~1 syllable per letter rather than 1 vowel group — prevents 0.5-1.2s caption sprint-ahead on Gemini TTS!
  const alphaOnly = raw.replace(/[^a-zA-Z]/g, '');
  if (/^[A-Z]{2,6}s?$/.test(alphaOnly) && !/^(IN|ON|AT|TO|OF|OR|IS|BY|AS|IT|NO|UP|SO|IF|AN|WE|HE|MY|DO|GO)$/.test(alphaOnly)) {
    const coreLen = alphaOnly.endsWith('s') ? alphaOnly.length - 1 : alphaOnly.length;
    return coreLen * 1.15 + pauseWeight;
  }

  const expanded = raw
    .replace(/₹\s*([\d,]+)/g, '$1 rupees')
    .replace(/\$\s*([\d,]+)/g, '$1 dollars')
    .replace(/%/g, ' percent');
  const clean = expanded.replace(/[^a-zA-Z0-9\s]/g, '');
  const vowelGroups = (clean.toLowerCase().match(/[aeiouy]+/g) || []).length;
  // Multi-digit numbers like 76,000 take ~4-6 syllables when spoken aloud
  const numTokens = clean.match(/\d+/g) || [];
  const digitSyllables = numTokens.reduce((sum, n) => sum + Math.max(1, Math.min(6, n.length * 1.15)), 0);
  const syllables = Math.max(1, vowelGroups + digitSyllables);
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
  return stripEmDashes(String(text || ''))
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
 * Generates per-beat .ass kinetic word-pop captions on Explainer Beats & Final CTA (i >= 1).
 * Intentionally skips Phase 0 (Hook) to eliminate double-text collision with the Frame-0 hook headline!
 * Uses millisecond-exact Edge TTS WordBoundary timestamps when available (falling back to acronym-aware
 * spoken-syllable timing for Gemini TTS), centered cleanly at y=1060 right above the lower-third card.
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
    // Alignment=8 (top-center), MarginL=72, MarginR=72, MarginV=1076 -> strictly inside Band 3 (y=1076..1138),
    // guaranteed 30px below Band 2 (y=1046) and 36px above Band 4 (y=1174) with ZERO overlap!
    'Style: Kinetic,Inter Black,54,&H00FFFFFF,&H0000D4FF,&H0008080A,&H78000000,-1,0,0,0,100,100,0,0,1,5.0,2,8,72,72,1076,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events = [];

  // Start at i = 1 (skip Phase 0 Hook so Frame 0 has one clean, uncontested focal headline)
  for (let i = 1; i < phaseWindows.length; i++) {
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
      if (img && (img.buffer || img.dataUri || img.url || Buffer.isBuffer(img))) {
        bgSources.push(img);
      }
    }
  }
  if (bgSources.length === 0) {
    bgSources.push(imageBuffer || imageUrl);
  }

  const resolvedItems = await resolveImageItems(bgSources);
  const distinctPhotoCount = resolvedItems.length;
  const effectiveTemplate = resolveEffectiveVisualTemplate(editorial, distinctPhotoCount);

  const [{ coverPath, overlayPaths }, voiceover] = await Promise.all([
    renderReelOverlays({
      editorial,
      imageUrl: resolvedItems[0]?.dataUri || imageUrl,
      secondImageUrl: resolvedItems[1]?.dataUri || null,
      visualTemplate: effectiveTemplate,
      outputDir,
      prefix,
      fastBreakingMode,
    }),
    generateReelVoiceover({ editorial, outputDir, prefix, provider: voiceoverProvider, fastBreakingMode }),
  ]);

  const numPhases = overlayPaths.length;
  const mediaPlates = await prepareTemplateMediaPlates(
    resolvedItems,
    effectiveTemplate,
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
    const leadIn = 0.04;
    const gap = 0.05;
    const tail = 0.15;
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
  //   media inputs (1 per phase for single-photo templates, 2 per phase for SPLIT_CLASH)
  //   overlayBaseIdx ..          = overlayPaths (Playwright transparent overlays)
  //   bedInputIdx                = broadcast MP3 bed (or fallback lavfi)
  //   sfx inputs (optional)      = impact + whoosh
  //   voBaseIdx ..               = per-beat WAV segments
  const ffmpegInputs = [];
  const plateInputIndices = [];
  let inputCursor = 0;

  for (const plate of mediaPlates) {
    if (plate.mode === 'split') {
      const leftIdx = inputCursor++;
      ffmpegInputs.push('-i', plate.leftPath);
      const rightIdx = inputCursor++;
      ffmpegInputs.push('-i', plate.rightPath);
      plateInputIndices.push({ mode: 'split', leftIdx, rightIdx, outW: plate.outW, outH: plate.outH });
    } else {
      const idx = inputCursor++;
      ffmpegInputs.push('-i', plate.path);
      plateInputIndices.push({ mode: 'single', idx, outW: plate.outW, outH: plate.outH });
    }
  }

  const overlayBaseIdx = inputCursor;
  for (const ovPath of overlayPaths) {
    ffmpegInputs.push('-loop', '1', '-t', String(duration), '-i', ovPath);
    inputCursor++;
  }

  const bedInputIdx = inputCursor++;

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
  const heroConcatInputs = [];

  for (let i = 0; i < numPhases; i++) {
    const { start, end } = phaseWindows[i];
    const phaseFrames = Math.max(12, Math.round((end - start) * fps));
    // Punchier Frame-0 zoom-in for immediate 0-2s visual hook; smooth editorial motion on beats
    const zoomSpan = i === 0 ? 0.10 : 0.07;
    const maxZoom = (1 + zoomSpan).toFixed(2);
    const step = (zoomSpan / phaseFrames).toFixed(6);
    const zoomInExpr = `min(zoom+${step},${maxZoom})`;
    const zoomOutExpr = `if(eq(on,1),${maxZoom},max(zoom-${step},1.01))`;
    const pInfo = plateInputIndices[i];

    if (pInfo.mode === 'split') {
      // Two side-by-side full-bleed photos (y=0..1460) with opposing motion
      videoFilters.push(
        `[${pInfo.leftIdx}:v]zoompan=z='${i % 2 === 0 ? zoomInExpr : zoomOutExpr}':x='iw/2-(iw/zoom/2)':y='ih*0.30-(ih/zoom/2)':d=${phaseFrames}:s=${pInfo.outW}x${pInfo.outH}:fps=${fps},setsar=1,pad=${pInfo.outW + 10}:${pInfo.outH}:0:0:color=#0B0D12[sp_l${i + 1}]`,
        `[${pInfo.rightIdx}:v]zoompan=z='${i % 2 === 0 ? zoomOutExpr : zoomInExpr}':x='iw/2-(iw/zoom/2)':y='ih*0.30-(ih/zoom/2)':d=${phaseFrames}:s=${pInfo.outW}x${pInfo.outH}:fps=${fps},setsar=1[sp_r${i + 1}]`,
        `[sp_l${i + 1}][sp_r${i + 1}]hstack=inputs=2,pad=1080:1920:0:0:color=#0B0D12,format=rgba[hero${i + 1}]`
      );
    } else {
      const zoomExpr = i % 2 === 0 ? zoomInExpr : zoomOutExpr;
      // Full-bleed dynamic photo filling y=0..1460 (top 76% of frame, zero top black bar)
      videoFilters.push(
        `[${pInfo.idx}:v]zoompan=z='${zoomExpr}':x='iw/2-(iw/zoom/2)':y='ih*0.30-(ih/zoom/2)':d=${phaseFrames}:s=${pInfo.outW}x${pInfo.outH}:fps=${fps},setsar=1,pad=1080:1920:0:0:color=#0B0D12,format=rgba[hero${i + 1}]`
      );
    }
    heroConcatInputs.push(`[hero${i + 1}]`);
  }

  videoFilters.push(`${heroConcatInputs.join('')}concat=n=${numPhases}:v=1:a=0,format=rgba[base_frame]`);

  // Zero-Delay Frame 0: NO fade-in on i===0 so Frame 0 headline+badge is 100% opaque at t=0.000s!
  // Crisp 0.06s fade-in on beats (i>0) with NO fade-out ghost overlap.
  for (let i = 0; i < numPhases; i++) {
    const { start } = phaseWindows[i];
    if (i === 0) {
      videoFilters.push(`[${overlayBaseIdx + i}:v]format=rgba[o${i + 1}]`);
    } else {
      videoFilters.push(
        `[${overlayBaseIdx + i}:v]format=rgba,fade=t=in:st=${start}:d=0.06:alpha=1[o${i + 1}]`
      );
    }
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
      `[${bedInputIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,lowpass=f=1100,afade=t=in:st=0:d=0.25,afade=t=out:st=${Math.max(0.4, duration - 0.5)}:d=0.5,volume=0.14[bed_pre]`,
      `[bed_pre][vo_sc]sidechaincompress=threshold=0.025:ratio=6:attack=12:release=180[bed_ducked]`
    );
    mixInputs.push('[vo_mix]', '[bed_ducked]');
  } else {
    audioFilters.push(
      `[${bedInputIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,lowpass=f=1800,afade=t=in:st=0:d=0.25,afade=t=out:st=${Math.max(0.4, duration - 0.5)}:d=0.5,volume=0.55[bed_only]`
    );
    mixInputs.push('[bed_only]');
  }

  // Mix subtle broadcast impact SFX at t=0 (trimmed to 0.18s so voice onset stays crisp) and whoosh SFX at beat cuts
  const sfxLabels = [];
  if (impactIdx !== null) {
    audioFilters.push(
      `[${impactIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:0.18,afade=t=out:st=0.08:d=0.10,volume=0.15[sfx_imp]`
    );
    sfxLabels.push('[sfx_imp]');
  }
  if (whooshIdx !== null) {
    const cutCount = numPhases - 1;
    if (cutCount === 1) {
      const ms = Math.max(0, Math.round(phaseWindows[1].start * 1000));
      audioFilters.push(
        `[${whooshIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,adelay=${ms}|${ms},volume=0.14[sfx_w1]`
      );
      sfxLabels.push('[sfx_w1]');
    } else if (cutCount > 1) {
      const splitOuts = Array.from({ length: cutCount }, (_, k) => `[wsrc${k + 1}]`).join('');
      audioFilters.push(
        `[${whooshIdx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=${cutCount}${splitOuts}`
      );
      for (let k = 0; k < cutCount; k++) {
        const ms = Math.max(0, Math.round(phaseWindows[k + 1].start * 1000));
        audioFilters.push(`[wsrc${k + 1}]adelay=${ms}|${ms},volume=0.14[sfx_w${k + 1}]`);
        sfxLabels.push(`[sfx_w${k + 1}]`);
      }
    }
  }

  const allAudioInputs = [...mixInputs, ...sfxLabels];
  if (allAudioInputs.length > 1) {
    audioFilters.push(
      `${allAudioInputs.join('')}amix=inputs=${allAudioInputs.length}:duration=first:normalize=0,alimiter=limit=0.89:attack=5:release=50[aout]`
    );
  } else {
    audioFilters.push(`${allAudioInputs[0]}alimiter=limit=0.89:attack=5:release=50[aout]`);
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

  const plateTempFiles = mediaPlates.flatMap((p) =>
    p.mode === 'split' ? [p.leftPath, p.rightPath] : [p.path]
  );
  const tempFiles = [
    ...plateTempFiles,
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
      visualTemplate: effectiveTemplate,
      voiceoverProvider: voiceover?.provider || null,
      voiceoverModel: voiceover?.model || null,
      voiceoverVoice: voiceover?.voice || null,
      musicBed: hasBedMp3 ? path.basename(preferredBedPath) : 'fallback',
      hasKineticCaptions: Boolean(generatedAssPath),
      phaseTimingsSec: phaseWindows,
    };
  } finally {
    await Promise.allSettled(tempFiles.map((p) => fs.unlink(p)));
  }
}
