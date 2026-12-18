// midio-pixel aa50582: tools/lib/truth-songs.mjs (copied unmodified apart from this line)
// Synthetic songs whose musical facts are known exactly: every beat, bar,
// chord, melody note, key and section boundary is written down while the
// audio is rendered. The analysis benchmark (tools/bench-analysis.mjs)
// scores the real pipeline against these facts.
//
// The songs are arrangements of oscillators and noise. They establish whether
// the analysis recovers tempo, metre, key, harmony and form when those are
// unambiguous; they say nothing about how it copes with a dense real mix.
// Real annotated recordings remain the standard for that (see
// docs/analysis-evaluation.md).

const TWO_PI = 2 * Math.PI;
const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] };
const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);

const VOICES = {
  sine: (f, x) => Math.sin(TWO_PI * f * x),
  triangle: (f, x) => Math.sin(TWO_PI * f * x) - Math.sin(TWO_PI * 3 * f * x) / 9 + Math.sin(TWO_PI * 5 * f * x) / 25,
  saw: (f, x) => { let v = 0; for (let k = 1; k <= 8; k++) v += Math.sin(TWO_PI * f * k * x) / k; return v * 0.6; },
  bell: (f, x) => Math.sin(TWO_PI * f * x) + 0.5 * Math.sin(TWO_PI * f * 2.76 * x) * Math.exp(-x / 0.3),
};

// Sections by label. `prog` is scale degrees (0 = tonic), one chord per bar;
// `hook` is [degree, octave] or null per beat. Repeated labels repeat their
// material, which is what a form label means.
const ARRANGE = {
  major: {
    intro: { prog: [0, 5, 3, 4], pad: 'sine', padGain: 0.55 },
    verse: { prog: [5, 3, 0, 4], pad: 'pluck', padGain: 0.42, drums: 0.8, bass: 0.55, hook: [[5, 0], null, [0, 1], null, [2, 1], [1, 1], null, [0, 1]], lead: 'triangle', leadGain: 0.22 },
    chorus: { prog: [0, 4, 5, 3], pad: 'saw', padGain: 0.7, drums: 1, bass: 0.9, hook: [[2, 1], [4, 1], [2, 1], [1, 1], [0, 1], [1, 1], [2, 1], null], lead: 'saw', leadGain: 0.3, crash: true },
    bridge: { prog: [3, 1, 5, 4], pad: 'sine', padGain: 0.6, bass: 0.3, hook: [[0, 1], null, null, [5, 0], null, null, [4, 0], null], lead: 'bell', leadGain: 0.25 },
    outro: { prog: [0, 5, 3, 0], pad: 'sine', padGain: 0.5, drums: 0.4, bass: 0.2, fade: true },
  },
  minor: {
    intro: { prog: [0, 5, 2, 6], pad: 'sine', padGain: 0.55 },
    verse: { prog: [0, 5, 2, 6], pad: 'pluck', padGain: 0.42, drums: 0.8, bass: 0.55, hook: [[0, 1], null, [2, 1], null, [4, 1], [3, 1], null, [2, 1]], lead: 'triangle', leadGain: 0.22 },
    chorus: { prog: [0, 6, 5, 6], pad: 'saw', padGain: 0.7, drums: 1, bass: 0.9, hook: [[4, 1], [6, 1], [4, 1], [3, 1], [2, 1], [3, 1], [4, 1], null], lead: 'saw', leadGain: 0.3, crash: true },
    bridge: { prog: [3, 5, 0, 4], pad: 'sine', padGain: 0.6, bass: 0.3, hook: [[2, 1], null, null, [0, 1], null, null, [6, 0], null], lead: 'bell', leadGain: 0.25 },
    outro: { prog: [0, 5, 3, 0], pad: 'sine', padGain: 0.5, drums: 0.4, bass: 0.2, fade: true },
  },
};

// A second set of progressions and hooks, so a result cannot depend on one
// chord loop. Sections keep the voices of the first set.
const ALT = {
  major: {
    intro: { prog: [0, 3, 0, 4] },
    verse: { prog: [0, 3, 5, 4], hook: [[4, 0], [2, 1], null, [1, 1], [0, 1], null, [1, 1], null] },
    chorus: { prog: [3, 0, 4, 5], hook: [[5, 1], null, [4, 1], [2, 1], [4, 1], null, [1, 1], [2, 1]] },
    bridge: { prog: [1, 4, 0, 5], hook: [[3, 1], null, [1, 1], null, [0, 1], null, null, null] },
    outro: { prog: [3, 4, 0, 0] },
  },
  minor: {
    intro: { prog: [0, 3, 0, 4] },
    verse: { prog: [0, 3, 6, 2], hook: [[4, 0], [2, 1], null, [1, 1], [0, 1], null, [1, 1], null] },
    chorus: { prog: [5, 6, 0, 0], hook: [[7, 1], null, [4, 1], [2, 1], [4, 1], null, [1, 1], [2, 1]] },
    bridge: { prog: [3, 6, 2, 4], hook: [[3, 1], null, [1, 1], null, [0, 1], null, null, null] },
    outro: { prog: [5, 6, 0, 0] },
  },
};
for (const mode of ['major', 'minor']) for (const label of Object.keys(ALT[mode])) ALT[mode][label] = { ...ARRANGE[mode][label], ...ALT[mode][label] };

// Drum patterns as [positionInBeats, voice, gain] per bar.
function drumPattern(style, beatsPerBar) {
  if (style === 'none') return [];
  if (beatsPerBar === 3) return [[0, 'kick', 1], [1, 'snare', 0.45], [2, 'snare', 0.45], [0.5, 'hat', 0.3], [1.5, 'hat', 0.3], [2.5, 'hat', 0.3]];
  const hats = [0.5, 1.5, 2.5, 3.5].map((p) => [p, 'hat', 0.3]);
  switch (style) {
    case 'four': return [[0, 'kick', 1], [1, 'kick', 1], [2, 'kick', 1], [3, 'kick', 1], [1, 'snare', 0.55], [3, 'snare', 0.55], ...hats.map(([p]) => [p, 'openhat', 0.4])];
    case 'half': return [[0, 'kick', 1], [2, 'snare', 0.6], ...hats, [0, 'hat', 0.2], [1, 'hat', 0.2], [3, 'hat', 0.2]];
    case 'sync': return [[0, 'kick', 1], [1.5, 'kick', 0.8], [2.5, 'kick', 0.8], [1, 'snare', 0.6], [3, 'snare', 0.6], ...hats];
    default: return [[0, 'kick', 1], [2, 'kick', 0.9], [1, 'snare', 0.55], [3, 'snare', 0.55], ...hats];
  }
}

/** The benchmark's songs. Each isolates something the analysis must get right. */
export const TRUTH_SONGS = [
  { id: 'pop-C-120', bpm: 120, tonic: 0, mode: 'major', drums: 'rock', form: [['intro', 4], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['bridge', 8], ['chorus', 8], ['outro', 4]] },
  { id: 'edm-Am-128', bpm: 128, tonic: 9, mode: 'minor', drums: 'four', form: [['intro', 8], ['verse', 8], ['chorus', 16], ['bridge', 8], ['chorus', 16], ['outro', 8]] },
  { id: 'ballad-Eb-72', bpm: 72, tonic: 3, mode: 'major', drums: 'half', form: [['intro', 4], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['outro', 4]] },
  { id: 'dnb-Fsm-174', bpm: 174, tonic: 6, mode: 'minor', drums: 'sync', form: [['intro', 8], ['verse', 16], ['chorus', 16], ['bridge', 8], ['verse', 16], ['chorus', 16], ['outro', 8]] },
  { id: 'waltz-G-96', bpm: 96, beatsPerBar: 3, tonic: 7, mode: 'major', drums: 'rock', form: [['intro', 4], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['bridge', 8], ['chorus', 8], ['outro', 4]] },
  { id: 'swing-Dm-88', bpm: 88, tonic: 2, mode: 'minor', drums: 'sync', swing: 0.62, form: [['intro', 4], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['outro', 4]] },
  { id: 'pickup-E-140', bpm: 140, tonic: 4, mode: 'major', drums: 'rock', offsetSec: 0.43, form: [['intro', 8], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['bridge', 8], ['chorus', 8], ['outro', 8]] },
  { id: 'acoustic-D-104', bpm: 104, tonic: 2, mode: 'major', drums: 'none', form: [['intro', 4], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['bridge', 8], ['chorus', 8], ['outro', 4]] },
  { id: 'drift-A-110', bpm: 110, tonic: 9, mode: 'major', drums: 'rock', drift: 0.05, form: [['intro', 4], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['bridge', 8], ['chorus', 8], ['outro', 4]] },
  { id: 'keychange-C-D-116', bpm: 116, tonic: 0, mode: 'major', drums: 'rock', form: [['intro', 4], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['bridge', 8], ['chorus', 16, { shift: 2 }], ['outro', 4, { shift: 2 }]] },
  { id: 'slow-Bbm-60', bpm: 60, tonic: 10, mode: 'minor', drums: 'half', form: [['intro', 4], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['outro', 4]] },
  { id: 'alt-F-100', bpm: 100, tonic: 5, mode: 'major', drums: 'rock', alt: true, form: [['intro', 4], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['bridge', 8], ['chorus', 8], ['outro', 4]] },
  { id: 'alt-Gm-132', bpm: 132, tonic: 7, mode: 'minor', drums: 'four', alt: true, form: [['intro', 8], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['bridge', 8], ['chorus', 8], ['outro', 8]] },
  { id: 'alt-Ab-84', bpm: 84, tonic: 8, mode: 'major', drums: 'half', alt: true, offsetSec: 0.8, form: [['intro', 4], ['verse', 8], ['chorus', 8], ['verse', 8], ['chorus', 8], ['outro', 4]] },
  { id: 'alt-Cm-150', bpm: 150, tonic: 0, mode: 'minor', drums: 'sync', alt: true, form: [['intro', 8], ['verse', 16], ['chorus', 16], ['verse', 16], ['chorus', 16], ['bridge', 8], ['chorus', 16], ['outro', 8]] },
  { id: 'fast-B-160', bpm: 160, tonic: 11, mode: 'major', drums: 'four', offsetSec: 1.2, form: [['intro', 8], ['verse', 16], ['chorus', 16], ['verse', 16], ['chorus', 16], ['bridge', 8], ['chorus', 16], ['outro', 8]] },
];

/**
 * Render one song and its ground truth.
 * @returns {{ spec: object, sampleRate: number, samples: Float32Array, truth: object }}
 */
export function renderTruthSong(spec, sampleRate = 22050) {
  const beatsPerBar = spec.beatsPerBar || 4, offset = spec.offsetSec || 0, swing = spec.swing || 0.5;
  const totalBars = spec.form.reduce((n, [, bars]) => n + bars, 0), totalBeats = totalBars * beatsPerBar;
  // Beat k starts at beatAt(k); a drift of d ends the song (1 + d) times slower.
  const beatTimes = new Float64Array(totalBeats + 1);
  beatTimes[0] = offset;
  for (let k = 0; k < totalBeats; k++) beatTimes[k + 1] = beatTimes[k] + (60 / spec.bpm) * (1 + (spec.drift || 0) * k / totalBeats);
  const at = (beats) => {
    const k = Math.min(totalBeats - 1, Math.max(0, Math.floor(beats))), frac = beats - k;
    // Swing delays the off-beat eighth inside each beat.
    const swung = frac >= 0.5 ? swing + (frac - 0.5) * (1 - swing) / 0.5 : frac * swing / 0.5;
    return beatTimes[k] + (beatTimes[k + 1] - beatTimes[k]) * (swing === 0.5 ? frac : swung);
  };
  const durationSec = beatTimes[totalBeats] + 1.5;
  const n = Math.floor(durationSec * sampleRate), data = new Float32Array(n);
  let seed = 315;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const add = (t0, dur, fn) => {
    const s = Math.floor(t0 * sampleRate), e = Math.min(n, s + Math.floor(dur * sampleRate));
    for (let i = Math.max(0, s); i < e; i++) data[i] += fn((i - s) / sampleRate);
  };
  const drum = {
    kick: (t, a) => add(t, 0.14, (x) => a * 0.9 * Math.exp(-x / 0.055) * Math.sin(TWO_PI * (120 * Math.exp(-x / 0.015) + 46) * x)),
    snare: (t, a) => add(t, 0.2, (x) => a * Math.exp(-x / 0.055) * (0.65 * (rand() * 2 - 1) + 0.35 * Math.sin(TWO_PI * 185 * x))),
    hat: (t, a) => add(t, 0.05, (x) => a * 0.4 * Math.exp(-x / 0.012) * (rand() * 2 - 1)),
    openhat: (t, a) => add(t, 0.25, (x) => a * 0.4 * Math.exp(-x / 0.09) * (rand() * 2 - 1)),
  };

  const truth = {
    id: spec.id, bpm: spec.bpm, beatsPerBar, durationMs: durationSec * 1000,
    beatsMs: Array.from(beatTimes.subarray(0, totalBeats), (t) => t * 1000),
    downbeatsMs: [], sections: [], chords: [], melody: [], keys: [],
  };
  const pattern = drumPattern(spec.drums, beatsPerBar);
  let bar = 0;
  for (const [label, bars, extra = {}] of spec.form) {
    const arr = (spec.alt ? ALT : ARRANGE)[spec.mode][label], scale = SCALES[spec.mode];
    const tonic = (spec.tonic + (extra.shift || 0)) % 12;
    const startBeat = bar * beatsPerBar, t0 = at(startBeat), t1 = beatTimes[startBeat + bars * beatsPerBar];
    truth.sections.push({ label, startMs: t0 * 1000, endMs: t1 * 1000 });
    if (!truth.keys.length || truth.keys.at(-1).tonic !== tonic) truth.keys.push({ tMs: t0 * 1000, tonic, mode: spec.mode });
    // Scale degree (with octave carry) to a MIDI note above `base`.
    const note = (degree, base) => base + tonic + scale[((degree % 7) + 7) % 7] + 12 * Math.floor(degree / 7);
    const fade = (t) => (arr.fade ? Math.max(0, 1 - (t - t0) / (t1 - t0)) : 1);
    for (let b = 0; b < bars; b++, bar++) {
      const beat0 = bar * beatsPerBar, t = at(beat0), tEnd = beatTimes[beat0 + beatsPerBar], d = tEnd - t, f = fade(t);
      const degree = arr.prog[b % arr.prog.length];
      const triad = [note(degree, 48), note(degree + 2, 48), note(degree + 4, 48)];
      truth.downbeatsMs.push(t * 1000);
      truth.chords.push({ tMs: t * 1000, endMs: tEnd * 1000, root: triad[0] % 12, pcs: triad.map((m) => m % 12) });
      const g = arr.padGain * 0.08 * f;
      if (arr.pad === 'pluck') {
        for (let k = 0; k < beatsPerBar * 2; k++) {
          const m = triad[k % 3] + (k >= beatsPerBar ? 12 : 0), tk = at(beat0 + k / 2);
          add(tk, d / (beatsPerBar * 2), (x) => g * 1.6 * Math.exp(-x / 0.12) * VOICES.triangle(hz(m), x));
        }
      } else {
        const voice = VOICES[arr.pad], fs = triad.map(hz);
        add(t, d, (x) => g * Math.min(1, x / 0.35) * Math.min(1, (d - x) / 0.25) * fs.reduce((v, fq) => v + voice(fq, x), 0));
      }
      if (arr.bass) {
        const fq = hz(triad[0] - 12);
        for (let k = 0; k < beatsPerBar; k++) {
          const tk = at(beat0 + k), len = (beatTimes[beat0 + k + 1] - beatTimes[beat0 + k]) * 0.9;
          add(tk, len, (x) => arr.bass * 0.3 * f * Math.min(1, x / 0.01) * Math.exp(-x / 0.5) * (Math.sin(TWO_PI * fq * x) + 0.3 * Math.sin(TWO_PI * 2 * fq * x)));
        }
      }
      if (arr.drums) for (const [pos, voice, gain] of pattern) drum[voice](at(beat0 + pos), gain * arr.drums * f);
      if (arr.hook) {
        for (let k = 0; k < beatsPerBar; k++) {
          const step = arr.hook[(b * beatsPerBar + k) % arr.hook.length];
          if (!step) continue;
          const m = note(step[0] + 7 * step[1], 60), tk = at(beat0 + k), len = (beatTimes[beat0 + k + 1] - beatTimes[beat0 + k]) * 0.85;
          truth.melody.push({ tMs: tk * 1000, durMs: len * 1000, pitch: m });
          add(tk, len, (x) => arr.leadGain * 0.2 * f * Math.min(1, x / 0.008) * Math.exp(-x / (len * 0.7)) * VOICES[arr.lead](hz(m), x));
        }
      }
    }
    if (arr.crash) add(t0, 2.6, (x) => 0.5 * Math.exp(-x / 0.8) * (rand() * 2 - 1));
  }
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(data[i]));
  if (peak > 0.98) for (let i = 0; i < n; i++) data[i] *= 0.98 / peak;
  return { spec, sampleRate, samples: data, truth };
}
