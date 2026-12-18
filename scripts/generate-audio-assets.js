import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AUDIO_DIR = path.resolve(__dirname, '..', 'assets', 'audio');

const SAMPLE_RATE = 44100;

function writeStereoWav(filePath, left, right) {
  const numSamples = left.length;
  const dataSize = numSamples * 4; // 16-bit stereo
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // Stereo
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const l = Math.max(-0.98, Math.min(0.98, left[i]));
    const r = Math.max(-0.98, Math.min(0.98, right[i]));
    buf.writeInt16LE(Math.round(l * 32767), offset);
    buf.writeInt16LE(Math.round(r * 32767), offset + 2);
    offset += 4;
  }
  return fs.writeFile(filePath, buf);
}

function encodeMp3(wavPath, mp3Path, extraAf = '') {
  const args = ['-y', '-i', wavPath];
  if (extraAf) args.push('-af', extraAf);
  args.push('-c:a', 'libmp3lame', '-b:a', '160k', '-ar', String(SAMPLE_RATE), '-ac', '2', mp3Path);
  execFileSync(ffmpegPath || 'ffmpeg', args, { stdio: 'ignore' });
}

// Deterministic pseudo-random generator for smooth pink/white percussion noise
function createRng(seed = 1337) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s / 0xffffffff) * 2 - 1;
  };
}

function softClip(x) {
  return Math.tanh(x * 1.15);
}

/**
 * Generates a warm, modern stereo broadcast bed (100% original procedural synthesis — zero Content ID claims).
 */
function synthesizeBed({ durationSec, bpm, chords, bassNotes, mood = 'urgent', seed = 101 }) {
  const totalSamples = Math.floor(durationSec * SAMPLE_RATE);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);
  const beatSec = 60 / bpm;
  const barSec = beatSec * 4;
  const rng = createRng(seed);

  let lpNoise = 0;
  let hpNoise = 0;
  let prevNoise = 0;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    const barIdx = Math.floor(t / barSec) % chords.length;
    const chord = chords[barIdx];
    const bassFreq = bassNotes[barIdx];

    const beatPos = (t % beatSec) / beatSec; // 0..1 within quarter note
    const eighthPos = (t % (beatSec / 2)) / (beatSec / 2);
    const sixteenthPos = (t % (beatSec / 4)) / (beatSec / 4);
    const barBeat = Math.floor((t % barSec) / beatSec); // 0, 1, 2, 3

    // 1. Warm analog-style sub/bass pulse
    const bassEnv =
      mood === 'urgent'
        ? Math.exp(-eighthPos * 4.5) * 0.72 + 0.28
        : Math.exp(-beatPos * 3.2) * 0.65 + 0.35;
    const bassWave =
      0.72 * Math.sin(2 * Math.PI * bassFreq * t) +
      0.22 * Math.sin(2 * Math.PI * bassFreq * 2 * t) +
      0.06 * Math.sin(2 * Math.PI * bassFreq * 3 * t);
    const bass = bassWave * bassEnv * 0.30;

    // 2. Warm stereo lush pad (slight L/R detuning for studio width)
    let padL = 0;
    let padR = 0;
    const swell = 0.68 + 0.32 * Math.sin((2 * Math.PI * t) / (barSec * 2));
    for (let c = 0; c < chord.length; c++) {
      const f = chord[c];
      padL += Math.sin(2 * Math.PI * (f * 0.9985) * t + c * 0.7) * 0.65;
      padL += Math.sin(2 * Math.PI * (f * 2) * t + c) * 0.14;
      padR += Math.sin(2 * Math.PI * (f * 1.0015) * t + c * 1.3) * 0.65;
      padR += Math.sin(2 * Math.PI * (f * 2) * t + c * 0.5) * 0.14;
    }
    padL = (padL / chord.length) * swell * 0.18;
    padR = (padR / chord.length) * swell * 0.18;

    // 3. Rhythmic modern newsroom pluck / marimba pulse
    const pluckStep = Math.floor(t / (beatSec / 2));
    const pluckNote = chord[pluckStep % chord.length] * 2;
    const pluckEnv = Math.exp(-eighthPos * (mood === 'urgent' ? 9.5 : 7.0));
    const pluckGain = mood === 'urgent' ? 0.11 : mood === 'pride' ? 0.13 : 0.09;
    const pluck =
      (Math.sin(2 * Math.PI * pluckNote * t) + 0.3 * Math.sin(2 * Math.PI * pluckNote * 2 * t)) *
      pluckEnv *
      pluckGain;
    const pan = (pluckStep % 2 === 0 ? 0.62 : 0.38);

    // 4. Soft studio kick on beats 0 & 2 (plus light syncopation on urgent)
    let kick = 0;
    if (barBeat === 0 || barBeat === 2 || (mood === 'urgent' && barBeat === 3 && beatPos >= 0.5)) {
      const kPos = barBeat === 3 ? (beatPos - 0.5) * 2 : beatPos;
      const kEnv = Math.exp(-kPos * 16);
      const kFreq = 46 + 90 * Math.exp(-kPos * 28);
      kick = Math.sin(2 * Math.PI * kFreq * kPos * beatSec) * kEnv * (mood === 'urgent' ? 0.28 : 0.20);
    }

    // 5. Crisp filtered shaker / newsroom tick on 16ths
    const white = rng();
    lpNoise = 0.85 * lpNoise + 0.15 * white;
    hpNoise = white - prevNoise;
    prevNoise = white;
    const tickEnv = Math.exp(-sixteenthPos * 22);
    const tickAccent = Math.floor(t / (beatSec / 4)) % 2 === 0 ? 1.0 : 0.45;
    const tick = hpNoise * tickEnv * tickAccent * (mood === 'urgent' ? 0.045 : 0.032);

    // Smooth loop edge fades (25ms)
    let edgeGain = 1;
    const fadeSamples = Math.floor(0.025 * SAMPLE_RATE);
    if (i < fadeSamples) edgeGain = i / fadeSamples;
    else if (i > totalSamples - fadeSamples) edgeGain = (totalSamples - i) / fadeSamples;

    left[i] = softClip((bass + padL + pluck * pan + kick + tick * 0.85) * edgeGain);
    right[i] = softClip((bass + padR + pluck * (1 - pan) + kick + tick * 1.15) * edgeGain);
  }

  return { left, right };
}

function synthesizeWhoosh(durationSec = 0.28) {
  const totalSamples = Math.floor(durationSec * SAMPLE_RATE);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);
  const rng = createRng(777);

  let lp = 0;
  for (let i = 0; i < totalSamples; i++) {
    const p = i / totalSamples; // 0..1
    const env = Math.sin(Math.PI * p) ** 1.6;
    const cutoff = 0.04 + 0.42 * Math.sin(Math.PI * p);
    const white = rng();
    lp = lp + cutoff * (white - lp);
    const sub = Math.sin(2 * Math.PI * (90 - 45 * p) * (i / SAMPLE_RATE)) * Math.exp(-p * 6) * 0.28;
    const panL = 1.0 - 0.35 * p;
    const panR = 0.65 + 0.35 * p;
    left[i] = softClip((lp * env * 0.72 + sub) * panL);
    right[i] = softClip((lp * env * 0.72 + sub) * panR);
  }
  return { left, right };
}

function synthesizeImpact(durationSec = 0.42) {
  const totalSamples = Math.floor(durationSec * SAMPLE_RATE);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);
  const rng = createRng(999);

  let lp = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    const p = i / totalSamples;
    const attack = Math.min(1, t / 0.008);
    const subEnv = attack * Math.exp(-t * 8.5);
    const subFreq = 44 + 78 * Math.exp(-t * 22);
    const sub = Math.sin(2 * Math.PI * subFreq * t) * subEnv * 0.75;
    const click = rng();
    lp = 0.78 * lp + 0.22 * click;
    const air = lp * attack * Math.exp(-t * 18) * 0.32;
    const tailFade = p > 0.85 ? (1 - p) / 0.15 : 1;
    const sample = softClip((sub + air) * tailFade);
    left[i] = sample;
    right[i] = sample * 0.96;
  }
  return { left, right };
}

async function main() {
  await fs.mkdir(AUDIO_DIR, { recursive: true });

  const specs = [
    {
      name: 'bed_urgent',
      data: synthesizeBed({
        durationSec: 24,
        bpm: 120,
        // Dm -> Bb -> C -> Am broadcast tension
        chords: [
          [293.66, 349.23, 440.0],
          [233.08, 293.66, 349.23],
          [261.63, 329.63, 392.0],
          [220.0, 261.63, 329.63],
        ],
        bassNotes: [73.42, 58.27, 65.41, 55.0],
        mood: 'urgent',
        seed: 101,
      }),
      af: 'highpass=f=35,lowpass=f=5200,acompressor=threshold=-16dB:ratio=2.2',
    },
    {
      name: 'bed_explainer',
      data: synthesizeBed({
        durationSec: 24,
        bpm: 112,
        // Am9 -> Fmaj7 -> Cmaj7 -> G6 clean Finshots/Vox explainer groove
        chords: [
          [220.0, 261.63, 329.63, 392.0],
          [174.61, 220.0, 261.63, 329.63],
          [261.63, 329.63, 392.0, 493.88],
          [196.0, 246.94, 293.66, 329.63],
        ],
        bassNotes: [55.0, 43.65, 65.41, 49.0],
        mood: 'explainer',
        seed: 202,
      }),
      af: 'highpass=f=35,lowpass=f=4800,acompressor=threshold=-16dB:ratio=2',
    },
    {
      name: 'bed_pride',
      data: synthesizeBed({
        durationSec: 24,
        bpm: 116,
        // Cmaj7 -> G -> Am7 -> Fmaj7 uplifting India pride pulse
        chords: [
          [261.63, 329.63, 392.0, 493.88],
          [196.0, 246.94, 293.66, 392.0],
          [220.0, 261.63, 329.63, 392.0],
          [174.61, 220.0, 261.63, 329.63],
        ],
        bassNotes: [65.41, 49.0, 55.0, 43.65],
        mood: 'pride',
        seed: 303,
      }),
      af: 'highpass=f=35,lowpass=f=5400,acompressor=threshold=-16dB:ratio=2',
    },
    {
      name: 'sfx_whoosh',
      data: synthesizeWhoosh(0.28),
      af: 'highpass=f=80,lowpass=f=6500',
    },
    {
      name: 'sfx_impact',
      data: synthesizeImpact(0.42),
      af: 'highpass=f=32,lowpass=f=3200',
    },
  ];

  for (const item of specs) {
    const wavPath = path.join(AUDIO_DIR, `${item.name}.tmp.wav`);
    const mp3Path = path.join(AUDIO_DIR, `${item.name}.mp3`);
    await writeStereoWav(wavPath, item.data.left, item.data.right);
    encodeMp3(wavPath, mp3Path, item.af);
    await fs.unlink(wavPath);
    const st = await fs.stat(mp3Path);
    console.log(`[audio] Generated ${item.name}.mp3 (${Math.round(st.size / 1024)} KB)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
