import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import ffmpegPath from 'ffmpeg-static';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { config } from './config.js';

const GEMINI_TTS_MODELS = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-3.1-flash-tts-preview',
];

const EDGE_FALLBACK_VOICES = [
  'en-IN-NeerjaExpressiveNeural',
  'en-IN-NeerjaNeural',
];

function runFfmpeg(args, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const bin = ffmpegPath || 'ffmpeg';
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`FFmpeg audio normalization timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 3000) stderr = stderr.slice(-3000);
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
        reject(new Error(`FFmpeg audio step exited with code ${code}: ${stderr.slice(-600)}`));
      }
    });
  });
}

function sanitizeForSpeech(text) {
  return String(text || '')
    .replace(/₹\s*(\d[\d,]*(?:\.\d+)?)\s*(cr|crore|crores)\b/gi, '$1 crore rupees')
    .replace(/₹\s*(\d[\d,]*(?:\.\d+)?)\s*(lakh|lakhs)\b/gi, '$1 lakh rupees')
    .replace(/₹\s*(\d[\d,]*(?:\.\d+)?)/g, '$1 rupees')
    .replace(/\bRs\.?\s*(\d[\d,]*(?:\.\d+)?)\s*(cr|crore|crores)\b/gi, '$1 crore rupees')
    .replace(/\bRs\.?\s*(\d[\d,]*(?:\.\d+)?)/g, '$1 rupees')
    .replace(/%/g, ' percent')
    .replace(/[•|*_~`#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanDisplayCaption(text) {
  return String(text || '')
    .replace(/[•|*_~`#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractVoiceoverRawLines(editorial = {}) {
  const vo =
    editorial.reel_voiceover && typeof editorial.reel_voiceover === 'object'
      ? editorial.reel_voiceover
      : {};
  const rawBeats = Array.isArray(editorial.reel_beats) ? editorial.reel_beats : [];
  const slides = Array.isArray(editorial.carousel_slides) ? editorial.carousel_slides : [];
  const maxBeats = 2;

  const beats =
    rawBeats.length > 0
      ? rawBeats.slice(0, maxBeats).map((b, i) => ({
          stat: b.stat || '',
          text: b.text || '',
          detail: b.detail || slides[i]?.body || '',
        }))
      : slides.slice(0, maxBeats).map((s) => ({
          stat: s.stat || '',
          text: s.title || '',
          detail: s.body || '',
        }));

  if (beats.length === 0) {
    beats.push({
      stat: '',
      text: editorial.subheadline || editorial.headline || '',
      detail: '',
    });
  }

  const beatFallback = (beat, fallback = 'Here is what you need to know right now.') =>
    [beat?.stat, beat?.text, beat?.detail].filter(Boolean).join('. ') || fallback;

  const hook = cleanDisplayCaption(
    vo.hook || `${editorial.headline || 'Breaking news from India'}. ${editorial.subheadline || ''}`
  );

  const beatLines = beats.map((beat, idx) => {
    if (idx === 0) {
      return cleanDisplayCaption(
        vo.what_happened || vo.beat1 || beatFallback(beat, editorial.subheadline)
      );
    }
    return cleanDisplayCaption(
      vo.impact || vo.context || beatFallback(beat, editorial.subheadline)
    );
  });

  const cta = cleanDisplayCaption(
    vo.cta ||
      vo.beat2_cta ||
      `${editorial.cta_question || 'What is your take?'} Comment below.`
  );

  return [hook, ...beatLines, cta].map((line) => line || 'Stay tuned with The Adhikar India.');
}

/**
 * Returns crisp display caption lines preserving visual symbols (₹80 CR, 84%) aligned 1-to-1 with Reel phases.
 */
export function buildCaptionDisplayLines(editorial = {}, options = {}) {
  return extractVoiceoverRawLines(editorial, options);
}

/**
 * Builds ordered English explainer voiceover lines (sanitized for speech pronunciation) aligned 1-to-1
 * with Reel visual phases: [Hook, Beat 1, Beat 2, Verdict CTA].
 */
export function buildVoiceoverScript(editorial = {}, options = {}) {
  return extractVoiceoverRawLines(editorial, options).map(
    (line) => sanitizeForSpeech(line) || 'Stay tuned with The Adhikar India.'
  );
}

/**
 * Parses exact duration (in seconds) of a standard PCM WAV file by locating its `data` chunk.
 */
async function readWavDurationSec(wavPath) {
  const buf = await fs.readFile(wavPath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error(`Invalid WAV file generated: ${wavPath}`);
  }

  let offset = 12;
  let byteRate = 44100 * 2 * 2;
  let dataSize = buf.length - 44;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkId === 'fmt ' && offset + 20 <= buf.length) {
      byteRate = buf.readUInt32LE(offset + 16) || byteRate;
    } else if (chunkId === 'data') {
      dataSize = chunkSize;
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  return Number((dataSize / byteRate).toFixed(3));
}

/**
 * Normalizes any TTS output (WAV, raw PCM, or MP3) into a natural 44.1kHz stereo PCM WAV.
 * Uses a gentle -52dB silence trim (preserving soft consonants and human breath tails)
 * and avoids pitch/tempo warping so the anchor sounds genuinely human.
 */
async function normalizeClipToWav(rawPath, outWavPath, rawInputArgs = []) {
  const trimFilter =
    'silenceremove=start_periods=1:start_duration=0.02:start_threshold=-52dB:detection=peak,' +
    'areverse,' +
    'silenceremove=start_periods=1:start_duration=0.04:start_threshold=-52dB:detection=peak,' +
    'areverse';

  await runFfmpeg([
    '-y',
    ...rawInputArgs,
    '-i', rawPath,
    '-af', trimFilter,
    '-ar', '44100',
    '-ac', '2',
    '-c:a', 'pcm_s16le',
    outWavPath,
  ]);

  let durationSec = await readWavDurationSec(outWavPath);
  // Safety fallback: if silence trim clipped an ultra-quiet segment, re-decode untrimmed
  if (durationSec < 0.6) {
    await runFfmpeg([
      '-y',
      ...rawInputArgs,
      '-i', rawPath,
      '-ar', '44100',
      '-ac', '2',
      '-c:a', 'pcm_s16le',
      outWavPath,
    ]);
    durationSec = await readWavDurationSec(outWavPath);
  }

  return durationSec;
}

/**
 * Synthesizes voiceover segments using Gemini Native TTS (human broadcast inflection).
 * Caches completed segment WAVs across model fallbacks so a 429 on segment 3 resumes cleanly
 * on the next model instead of deleting and re-burning quota for segments 1-2.
 */
async function synthesizeWithGemini(lines, outputDir, prefix) {
  if (!config.geminiApiKey) {
    throw new Error('GEMINI_API_KEY is not configured');
  }

  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  const voiceName = config.geminiTtsVoice || 'Aoede';
  const modelCandidates = [config.geminiTtsModel, ...GEMINI_TTS_MODELS].filter(
    (m, i, arr) => m && arr.indexOf(m) === i
  );

  const completedSegments = new Array(lines.length).fill(null);
  const usedModels = [];
  let lastErr = null;

  for (const model of modelCandidates) {
    const rawFiles = [];
    try {
      for (let i = 0; i < lines.length; i++) {
        if (completedSegments[i]) continue; // Reuse already-synthesized segment WAV across 429 fallback!

        // Explicitly lock Indian English BCP-47 locale so Gemini TTS stays consistent across segments
        const response = await ai.models.generateContent({
          model,
          contents: lines[i],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              languageCode: 'en-IN',
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName,
                },
              },
            },
            httpOptions: { timeout: 30_000 },
          },
        });

        const part = response?.candidates?.[0]?.content?.parts?.find((p) => p?.inlineData?.data);
        if (!part?.inlineData?.data) {
          throw new Error(`Gemini TTS model ${model} returned no audio payload for segment ${i + 1}`);
        }

        const mimeType = String(part.inlineData.mimeType || 'audio/wav').toLowerCase();
        const audioBuf = Buffer.from(part.inlineData.data, 'base64');
        if (audioBuf.length < 1000) {
          throw new Error(`Gemini TTS model ${model} returned empty audio for segment ${i + 1}`);
        }

        const isRawPcm = mimeType.includes('pcm') || mimeType.includes('l16');
        const rateMatch = mimeType.match(/rate=(\d+)/);
        const pcmRate = rateMatch ? rateMatch[1] : '24000';

        const rawPath = path.join(outputDir, `${prefix}_vo_raw_${i + 1}.${isRawPcm ? 'pcm' : 'wav'}`);
        const wavPath = path.join(outputDir, `${prefix}_vo_${i + 1}.wav`);
        rawFiles.push(rawPath);

        await fs.writeFile(rawPath, audioBuf);
        const rawInputArgs = isRawPcm ? ['-f', 's16le', '-ar', pcmRate, '-ac', '1'] : [];
        const durationSec = await normalizeClipToWav(rawPath, wavPath, rawInputArgs);
        completedSegments[i] = { path: wavPath, durationSec, text: lines[i] };
        if (!usedModels.includes(model)) usedModels.push(model);
      }

      await Promise.allSettled(rawFiles.map((f) => fs.unlink(f)));
      return {
        provider: 'gemini',
        model: usedModels.join('+') || model,
        voice: voiceName,
        segments: completedSegments,
      };
    } catch (err) {
      lastErr = err;
      await Promise.allSettled(rawFiles.map((f) => fs.unlink(f)));
      const doneCount = completedSegments.filter(Boolean).length;
      console.warn(
        `[voiceover] Gemini TTS (${model}) failed (${doneCount}/${lines.length} segs cached): ${err.message}`
      );
    }
  }

  // Clean up any partial WAVs only if ALL Gemini models failed
  await Promise.allSettled(
    completedSegments.filter(Boolean).map((seg) => fs.unlink(seg.path))
  );
  throw lastErr || new Error('All Gemini TTS models failed');
}

/**
 * Synthesizes segments using Microsoft Edge Neural TTS (Indian English female anchor).
 */
async function synthesizeWithEdge(lines, outputDir, prefix) {
  const voiceCandidates = [config.edgeTtsVoice, ...EDGE_FALLBACK_VOICES].filter(
    (v, i, arr) => v && arr.indexOf(v) === i
  );
  const rate = config.edgeTtsRate || '+10%';

  let lastErr = null;

  for (const voice of voiceCandidates) {
    const rawFiles = [];
    const wavFiles = [];
    const tts = new MsEdgeTTS();

    try {
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3, {
        wordBoundaryEnabled: true,
      });
      const segments = [];

      for (let i = 0; i < lines.length; i++) {
        const { audioBuf, rawMarks } = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error(`Edge TTS timed out on segment ${i + 1}`));
          }, 18_000);

          (async () => {
            try {
              const { audioStream, metadataStream } = tts.toStream(lines[i], { rate });
              const collectedMarks = [];
              if (metadataStream) {
                metadataStream.on('data', (metaChunk) => {
                  try {
                    const parsed = JSON.parse(metaChunk.toString('utf8'));
                    for (const m of parsed.Metadata || []) {
                      if (m.Type === 'WordBoundary' && m.Data?.text?.Text) {
                        collectedMarks.push({
                          word: String(m.Data.text.Text).trim(),
                          startSec: Number(m.Data.Offset || 0) / 10_000_000,
                          endSec:
                            (Number(m.Data.Offset || 0) + Number(m.Data.Duration || 0)) / 10_000_000,
                        });
                      }
                    }
                  } catch {
                    // Ignore partial metadata frames
                  }
                });
                metadataStream.on('error', () => {
                  // Never fail audio synthesis if metadataStream aborts on close
                });
              }

              const chunks = [];
              for await (const chunk of audioStream) {
                chunks.push(chunk);
              }
              clearTimeout(timer);
              resolve({ audioBuf: Buffer.concat(chunks), rawMarks: collectedMarks });
            } catch (streamErr) {
              clearTimeout(timer);
              reject(streamErr);
            }
          })();
        });

        if (audioBuf.length < 1000) {
          throw new Error(`Edge TTS returned empty audio for segment ${i + 1}`);
        }

        const rawPath = path.join(outputDir, `${prefix}_vo_raw_${i + 1}.mp3`);
        const wavPath = path.join(outputDir, `${prefix}_vo_${i + 1}.wav`);
        rawFiles.push(rawPath);
        wavFiles.push(wavPath);

        await fs.writeFile(rawPath, audioBuf);
        const durationSec = await normalizeClipToWav(rawPath, wavPath);

        // Anchor raw WordBoundary timestamps cleanly onto the trimmed WAV [0, durationSec]
        let wordMarks = null;
        if (rawMarks.length > 0) {
          const firstStart = rawMarks[0].startSec;
          const lastEnd = rawMarks[rawMarks.length - 1].endSec;
          const rawSpan = Math.max(0.2, lastEnd - firstStart);
          const scale = durationSec / rawSpan;
          wordMarks = rawMarks
            .filter((m) => m.word)
            .map((m) => ({
              word: m.word,
              startSec: Math.max(0, Number(((m.startSec - firstStart) * scale).toFixed(3))),
              endSec: Math.min(durationSec, Number(((m.endSec - firstStart) * scale).toFixed(3))),
            }));
        }

        segments.push({ path: wavPath, durationSec, text: lines[i], wordMarks });
      }

      await Promise.allSettled(rawFiles.map((f) => fs.unlink(f)));
      return {
        provider: 'edge',
        model: 'msedge-neural',
        voice,
        segments,
      };
    } catch (err) {
      lastErr = err;
      await Promise.allSettled([...rawFiles, ...wavFiles].map((f) => fs.unlink(f)));
      console.warn(`[voiceover] Edge Neural TTS (${voice}) failed: ${err.message}`);
    } finally {
      try {
        tts.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  throw lastErr || new Error('All Edge Neural TTS voices failed');
}

/**
 * Generates 3 tightly trimmed, broadcast-ready English female anchor voiceover WAV clips
 * aligned with Hook -> Beat 1 -> Beat 2 / CTA.
 * Automatically falls back across Gemini Native TTS <-> Edge Neural Indian English TTS.
 * Returns null if voiceover is disabled or all providers fail (caller falls back to ambient bed).
 */
export async function generateReelVoiceover({
  editorial,
  outputDir,
  prefix = `reel_${Date.now()}`,
  provider = config.reelVoiceProvider,
  fastBreakingMode = false,
}) {
  if (!config.enableReelVoiceover) {
    return null;
  }

  await fs.mkdir(outputDir, { recursive: true });
  const lines = buildVoiceoverScript(editorial, { fastBreakingMode });
  const displayLines = buildCaptionDisplayLines(editorial, { fastBreakingMode });

  const requested = String(provider || 'auto').toLowerCase();
  // Default 'auto' uses Gemini Native TTS (human broadcast inflection, zero robotic TTS feel)
  // when GEMINI_API_KEY is configured, falling back to Edge Neural only if Gemini TTS is unavailable
  const order =
    requested === 'edge'
      ? ['edge', 'gemini']
      : requested === 'gemini'
        ? ['gemini', 'edge']
        : config.geminiApiKey
          ? ['gemini', 'edge']
          : ['edge', 'gemini'];

  for (const name of order) {
    try {
      const result =
        name === 'gemini'
          ? await synthesizeWithGemini(lines, outputDir, prefix)
          : await synthesizeWithEdge(lines, outputDir, prefix);

      result.segments = result.segments.map((seg, i) => ({
        ...seg,
        displayText: displayLines[i] || seg.text,
      }));

      const totalSpeechSec = Number(
        result.segments.reduce((acc, s) => acc + s.durationSec, 0).toFixed(2)
      );
      console.log(
        `[voiceover] Generated ${result.segments.length}-part English anchor VO via ${result.provider} (${result.voice}, speech=${totalSpeechSec}s: ${result.segments.map((s) => `${s.durationSec.toFixed(1)}s`).join(' + ')})`
      );
      return result;
    } catch (err) {
      console.warn(`[voiceover] Provider "${name}" unavailable (${err.message}); trying fallback...`);
    }
  }

  console.warn('[voiceover] Both TTS providers failed; falling back to ambient newsroom audio bed only.');
  return null;
}
