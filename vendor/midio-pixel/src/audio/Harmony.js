// midio-pixel aa50582: src/audio/Harmony.js (copied unmodified apart from this line)
// Harmony read from the semitone spectrogram (PitchTracker.computePitchFeatures):
// a chord for every bar, and the key those chords sit in.
//
// The earlier path took a bar's three loudest pitch classes as its "chord"
// and matched a six-second chroma window against key profiles. Three loud
// classes are often a chord tone, its overtone and a melody note; and six
// seconds is about one chord loop, so the "key" followed the chords around
// and the relative minor regularly beat its major. Here a bar is matched
// against the 24 major and minor triads (with their overtones, and the bass
// register naming the root), and the key is chosen from the whole passage:
// its pitch-class profile, which chords it contains, and where the tonic
// chord sits. A modulation is a change that persists, found by a dynamic
// program over bars.
//
// Pure numeric; no DOM. All inputs are the pitch features plus bar times.
import { SEMITONE_LO } from './PitchTracker.js';
import { clamp, clamp01 } from '../utils/math.js';

const BASS_SEMITONES = 24; // C2..B3: where a bass line or a chord's lowest voice names the root

// A sounding note also puts energy on its overtones' pitch classes: the
// octaves on its own class, the 3rd and 6th harmonics a fifth up, the 5th a
// major third up. Weights follow 1/k for harmonics 1..6.
const NOTE_TEMPLATE = (() => {
  const t = new Float64Array(12);
  t[0] = 1 + 1 / 2 + 1 / 4; t[7] = 1 / 3 + 1 / 6; t[4] = 1 / 5;
  return t;
})();
const TRIADS = { major: [0, 4, 7], minor: [0, 3, 7] };
const CHORD_TEMPLATES = (() => {
  const out = [];
  for (const quality of ['major', 'minor']) {
    for (let root = 0; root < 12; root++) {
      const t = new Float64Array(12);
      for (const interval of TRIADS[quality]) for (let d = 0; d < 12; d++) t[(root + interval + d) % 12] += NOTE_TEMPLATE[d];
      let norm = 0;
      for (const v of t) norm += v * v;
      norm = Math.sqrt(norm);
      for (let i = 0; i < 12; i++) t[i] /= norm;
      out.push({ root, quality, template: t });
    }
  }
  return out;
})();

// Temperley's revision of the Krumhansl-Kessler probe-tone profiles.
const KEY_PROFILE = {
  major: [5, 2, 3.5, 2, 4.5, 4, 2, 4.5, 2, 3.5, 1.5, 4],
  minor: [5, 2, 3.5, 4.5, 2, 4, 2, 4.5, 3.5, 2, 1.5, 4],
};
// Triads that belong to a key, as [semitones above the tonic, quality]. The
// minor key admits both its natural v and the raised-leading-tone V.
const DIATONIC = {
  major: [[0, 'major'], [2, 'minor'], [4, 'minor'], [5, 'major'], [7, 'major'], [9, 'minor']],
  minor: [[0, 'minor'], [3, 'major'], [5, 'minor'], [7, 'minor'], [7, 'major'], [8, 'major'], [10, 'major']],
};
const IN_KEY = (() => {
  const table = new Map();
  for (const mode of ['major', 'minor']) for (const [interval, quality] of DIATONIC[mode]) table.set(`${mode}:${interval}:${quality}`, true);
  return (keyTonic, keyMode, chord) => table.has(`${keyMode}:${(chord.root - keyTonic + 12) % 12}:${chord.quality}`);
})();

/**
 * Chroma of an interval: every frame contributes its own pitch-class shape
 * (compressed and scaled to its loudest class), so one loud hit cannot
 * outvote a quiet sustained bar. `bass` is the same over the low register.
 * @returns {{ chroma: Float64Array, bass: Float64Array, weight: number }}
 */
export function intervalChroma(features, fromMs, toMs) {
  const chroma = new Float64Array(12), bass = new Float64Array(12);
  if (!features?.frames?.length) return { chroma, bass, weight: 0 };
  const f0 = Math.max(0, Math.round((fromMs / 1000) * features.rate));
  const f1 = Math.min(features.frames.length - 1, Math.round((toMs / 1000) * features.rate) - 1);
  const frame = new Float64Array(12), low = new Float64Array(12);
  let weight = 0;
  for (let f = f0; f <= Math.max(f0, f1) && f < features.frames.length; f++) {
    const semis = features.frames[f];
    frame.fill(0); low.fill(0);
    let top = 0;
    for (let m = 0; m < semis.length; m++) {
      if (!(semis[m] > 0)) continue;
      const v = Math.sqrt(semis[m]), pc = (SEMITONE_LO + m) % 12;
      frame[pc] += v;
      if (m < BASS_SEMITONES) low[pc] += v;
    }
    for (const v of frame) if (v > top) top = v;
    if (top < 1e-9) continue;
    for (let pc = 0; pc < 12; pc++) { chroma[pc] += frame[pc] / top; bass[pc] += low[pc] / top; }
    weight++;
  }
  return { chroma, bass, weight };
}

/**
 * The triad that best explains a chroma, or null when the passage holds no
 * settled harmony. `confidence` is how far the winner stands clear of the
 * best chord with a different root.
 * @returns {{ root: number, quality: 'major'|'minor', confidence: number, fit: number }|null}
 */
export function chordFromChroma(chroma, bass = null) {
  let norm = 0, total = 0;
  for (const v of chroma) { norm += v * v; total += v; }
  if (!(total > 1e-9)) return null;
  norm = Math.sqrt(norm);
  let bassTotal = 0;
  if (bass) for (const v of bass) bassTotal += v;
  let best = null, rival = -Infinity;
  const scored = CHORD_TEMPLATES.map((c) => {
    let dot = 0;
    for (let pc = 0; pc < 12; pc++) dot += chroma[pc] * c.template[pc];
    const fit = dot / norm;
    // The lowest voice names the root far more often than the third or fifth.
    const low = bassTotal > 1e-9 ? bass[c.root] / bassTotal : 0;
    return { root: c.root, quality: c.quality, fit, score: fit + 0.35 * low };
  });
  for (const c of scored) if (!best || c.score > best.score) best = c;
  for (const c of scored) if (c.root !== best.root && c.score > rival) rival = c.score;
  // A flat chroma (noise, a drum break) fits every triad about equally.
  // A triad that is really sounding fits far better than the average triad
  // does; among the truth songs the weakest real chord clears it by 0.25,
  // and averaged noise never by more than 0.15.
  let meanFit = 0;
  for (const c of scored) meanFit += c.fit / scored.length;
  if (best.fit < 0.5 || best.fit - meanFit < 0.16) return null;
  return { root: best.root, quality: best.quality, fit: best.fit, confidence: clamp01((best.score - rival) / 0.25) };
}

/**
 * One chord per window (bars, or fixed steps for free-time audio).
 * @param {Array<[number, number]>} windows [fromMs, toMs]
 * @returns {Array<{ tMs: number, endMs: number, root: number, quality: string, confidence: number }|null>}
 *   aligned with `windows`; null where no chord was found.
 */
export function chordsForWindows(features, windows) {
  return windows.map(([fromMs, toMs]) => {
    const { chroma, bass, weight } = intervalChroma(features, fromMs, toMs);
    if (!weight) return null;
    const chord = chordFromChroma(chroma, bass);
    return chord ? { tMs: fromMs, endMs: toMs, root: chord.root, quality: chord.quality, confidence: chord.confidence } : null;
  });
}

function pearson(hist, profile, tonic) {
  let mh = 0, mp = 0;
  for (let d = 0; d < 12; d++) { mh += hist[d]; mp += profile[d]; }
  mh /= 12; mp /= 12;
  let num = 0, a = 0, b = 0;
  for (let d = 0; d < 12; d++) {
    const x = hist[(tonic + d) % 12] - mh, y = profile[d] - mp;
    num += x * y; a += x * x; b += y * y;
  }
  return a > 1e-12 ? num / Math.sqrt(a * b) : 0;
}

/**
 * Score all 24 keys for a passage. Three kinds of evidence, each in 0..1:
 *   profile   correlation of the pitch-class distribution with the key profile;
 *   diatonic  the share of chord time that belongs to the key, squared: a
 *             key a quarter of whose chords are foreign is a poor reading
 *             even when one of its own chords is heard a great deal;
 *   tonic     the share of chord time on the key's own tonic triad, with the
 *             passage's opening and closing chords counted extra.
 * The profile alone cannot separate a major key from its relative minor:
 * they share every note. Where the tonic chord sits is what does.
 * @returns {Float64Array} 24 scores: major keys 0..11, then minor keys 0..11
 */
export function keyScores(chroma, chords = [], { edges = true } = {}) {
  const scores = new Float64Array(24);
  const heard = chords.filter(Boolean);
  let chordTime = 0;
  for (const c of heard) chordTime += c.endMs - c.tMs;
  const first = edges ? heard[0] : null, last = edges ? heard.at(-1) : null;
  for (let k = 0; k < 24; k++) {
    const mode = k < 12 ? 'major' : 'minor', tonic = k % 12;
    const profile = (pearson(chroma, KEY_PROFILE[mode], tonic) + 1) / 2;
    let diatonic = 0, onTonic = 0;
    for (const c of heard) {
      const span = c.endMs - c.tMs;
      if (IN_KEY(tonic, mode, c)) diatonic += span;
      if (c.root === tonic && c.quality === mode) onTonic += span;
    }
    const isTonic = (c) => c && c.root === tonic && c.quality === mode;
    const edge = (isTonic(first) ? 0.5 : 0) + (isTonic(last) ? 0.5 : 0);
    scores[k] = chordTime > 0
      ? 0.4 * profile + 0.3 * (diatonic / chordTime) ** 2 + 0.2 * Math.min(1, 2 * onTonic / chordTime) + 0.1 * edge
      : profile;
  }
  return scores;
}

function keyFromIndex(k) { return { tonic: k % 12, mode: k < 12 ? 'major' : 'minor' }; }

function bestKey(scores) {
  let best = 0, second = -Infinity;
  for (let k = 1; k < 24; k++) if (scores[k] > scores[best]) best = k;
  for (let k = 0; k < 24; k++) if (k !== best && scores[k] > second) second = scores[k];
  return { index: best, ...keyFromIndex(best), confidence: clamp01((scores[best] - second) / 0.08) };
}

/** Major-versus-minor third balance at a tonic, -1..1, from a chroma. */
function thirdBalance(chroma, tonic) {
  const M = chroma[(tonic + 4) % 12], m = chroma[(tonic + 3) % 12];
  return clamp((M - m) / (M + m + 1e-6), -1, 1);
}

/**
 * The song's key, and where it changes.
 *
 * The whole-song key comes from all bars at once. Key regions come from a
 * dynamic program over bars: each bar scores the 24 keys from the passage
 * around it, and changing key costs enough that only a change which then
 * holds for several bars is taken. Songs that never modulate come back as one
 * region.
 *
 * @param {object} features pitch features
 * @param {Array<[number, number]>} windows the bars (or fixed steps)
 * @param {Array<object|null>} chords chordsForWindows(features, windows)
 * @returns {{ tonic: number, mode: string, majorness: number, confidence: number,
 *   regions: Array<{ tMs: number, endMs: number, tonic: number, mode: string, confidence: number }> }}
 */
export function analyzeKey(features, windows, chords, { contextBars = 8, switchCost = 0.9 } = {}) {
  const n = windows.length;
  const perBar = windows.map(([a, b]) => intervalChroma(features, a, b).chroma);
  const whole = new Float64Array(12);
  for (const c of perBar) for (let pc = 0; pc < 12; pc++) whole[pc] += c[pc];
  const songScores = keyScores(whole, chords);
  const song = bestKey(songScores);
  if (n === 0) return { tonic: 0, mode: 'major', majorness: 0, confidence: 0, regions: [] };

  // A major key and its relative minor share every note, so a few bars cannot
  // tell them apart. The dynamic program therefore tracks the 12 key
  // signatures (index = the major key's tonic); each region then takes its
  // mode from all of its own bars.
  const minorOf = (sig) => 12 + ((sig + 9) % 12);
  const local = new Array(n);
  const sum = new Float64Array(12);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - contextBars), hi = Math.min(n - 1, i + contextBars);
    sum.fill(0);
    for (let j = lo; j <= hi; j++) for (let pc = 0; pc < 12; pc++) sum[pc] += perBar[j][pc];
    const scores = keyScores(sum, chords.slice(lo, hi + 1), { edges: false });
    local[i] = Float64Array.from({ length: 12 }, (_, sig) => Math.max(scores[sig], scores[minorOf(sig)]));
  }
  // Viterbi: stay for free, switch for `switchCost`.
  const cost = Float64Array.from(local[0]), next = new Float64Array(12), back = new Array(n);
  for (let i = 1; i < n; i++) {
    let top = 0;
    for (let k = 1; k < 12; k++) if (cost[k] > cost[top]) top = k;
    back[i] = new Uint8Array(12);
    for (let k = 0; k < 12; k++) {
      const stay = cost[k], move = cost[top] - switchCost;
      if (stay >= move) { next[k] = stay + local[i][k]; back[i][k] = k; } else { next[k] = move + local[i][k]; back[i][k] = top; }
    }
    cost.set(next);
  }
  let k = 0;
  for (let j = 1; j < 12; j++) if (cost[j] > cost[k]) k = j;
  const path = new Uint8Array(n);
  for (let i = n - 1; i >= 0; i--) { path[i] = k; if (i > 0) k = back[i][k]; }

  const spans = [];
  for (let i = 0; i < n; i++) {
    if (spans.length && spans.at(-1).sig === path[i]) spans.at(-1).to = i;
    else spans.push({ sig: path[i], from: i, to: i });
  }
  const songSig = song.mode === 'major' ? song.tonic : (song.tonic + 3) % 12;
  const regions = spans.map(({ sig, from, to }) => {
    sum.fill(0);
    for (let j = from; j <= to; j++) for (let pc = 0; pc < 12; pc++) sum[pc] += perBar[j][pc];
    const scores = keyScores(sum, chords.slice(from, to + 1));
    const major = scores[sig], minor = scores[minorOf(sig)];
    // A region in the song's own signature keeps the song's mode unless its
    // own bars say otherwise clearly.
    const lean = sig === songSig ? (song.mode === 'major' ? 0.04 : -0.04) : 0;
    const index = major + lean >= minor ? sig : minorOf(sig);
    let rival = -Infinity;
    for (let j = 0; j < 24; j++) if (j !== sig && j !== minorOf(sig) && scores[j] > rival) rival = scores[j];
    return { tMs: windows[from][0], endMs: windows[to][1], ...keyFromIndex(index), confidence: clamp01((scores[index] - rival) / 0.08) };
  });
  if (regions.length) regions[0].tMs = Math.min(regions[0].tMs, 0);
  // The song's key is the key it spends longest in. Pooling a song that
  // modulates blends two scales into a third key that is never heard (C
  // major then D major together read as G major).
  const held = new Map();
  for (const r of regions) held.set(`${r.tonic}:${r.mode}`, (held.get(`${r.tonic}:${r.mode}`) || 0) + r.endMs - r.tMs);
  let home = regions[0];
  for (const r of regions) if (held.get(`${r.tonic}:${r.mode}`) > held.get(`${home.tonic}:${home.mode}`)) home = r;
  const single = regions.length === 1;
  return {
    tonic: home.tonic, mode: home.mode,
    confidence: single ? Math.min(song.confidence, home.confidence) : home.confidence,
    majorness: thirdBalance(whole, home.tonic),
    regions,
  };
}

/**
 * The key timeline the live directors read: one row a second, each carrying
 * the key region in force at that moment and the local major/minor colour of
 * the last few seconds at that region's tonic. The tonic changes only at a
 * region boundary; `majorness` keeps moving with the chords.
 */
export function keyTimeline(features, key, { durationMs, hopMs = 1000, colourWindowMs = 6000 } = {}) {
  const regions = key?.regions || [];
  if (!features?.frames?.length || !regions.length || !(durationMs > 0)) return [];
  const out = [];
  let r = 0;
  const row = (tMs) => {
    while (r + 1 < regions.length && regions[r + 1].tMs <= tMs) r++;
    const region = regions[r];
    const { chroma } = intervalChroma(features, Math.max(0, tMs - colourWindowMs), Math.max(tMs, 1));
    return { tMs, tonic: region.tonic, mode: region.mode, majorness: thirdBalance(chroma, region.tonic), confidence: region.confidence };
  };
  for (let tMs = 0; tMs <= durationMs; tMs += hopMs) out.push(row(tMs));
  if (out.at(-1).tMs < durationMs) out.push(row(durationMs));
  return out;
}

/** Display name of a chord or key: "F#m", "Bb". */
export function harmonyName({ root, tonic, quality, mode }) {
  const names = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  return `${names[root ?? tonic]}${(quality ?? mode) === 'minor' ? 'm' : ''}`;
}

/**
 * Which beat of the bar the harmony changes on. Chords change on the bar
 * line far more often than inside the bar, so the beat phase with the
 * largest average change in harmony between the beat before and the beat
 * after is the likeliest downbeat. Drum accents alone cannot say: a kick on
 * every beat marks all four alike.
 *
 * @param {number[]} beatsMs consecutive beat times
 * @returns {{ phase: number, confidence: number }} phase in 0..beatsPerBar-1,
 *   counted from beatsMs[0]; confidence 0 when the harmony gives no answer.
 */
export function downbeatPhaseFromHarmony(features, beatsMs, beatsPerBar) {
  const count = beatsMs.length - 1;
  if (!features?.frames?.length || count < beatsPerBar * 4) return { phase: 0, confidence: 0 };
  const shapes = [];
  for (let i = 0; i < count; i++) {
    const { chroma, bass } = intervalChroma(features, beatsMs[i], beatsMs[i + 1]);
    // The bass register counts double: a root moving is the clearest change.
    const v = new Float64Array(24);
    let norm = 0;
    for (let pc = 0; pc < 12; pc++) { v[pc] = chroma[pc]; v[12 + pc] = 2 * bass[pc]; }
    for (const x of v) norm += x * x;
    norm = Math.sqrt(norm);
    if (norm > 1e-9) for (let j = 0; j < 24; j++) v[j] /= norm;
    shapes.push(norm > 1e-9 ? v : null);
  }
  const sums = new Float64Array(beatsPerBar), counts = new Float64Array(beatsPerBar);
  for (let i = 1; i < count; i++) {
    const a = shapes[i - 1], b = shapes[i];
    if (!a || !b) continue;
    let dot = 0;
    for (let j = 0; j < 24; j++) dot += a[j] * b[j];
    sums[i % beatsPerBar] += 1 - dot;
    counts[i % beatsPerBar]++;
  }
  const means = Array.from(sums, (s, i) => (counts[i] ? s / counts[i] : 0));
  const ranked = means.map((score, phase) => ({ score, phase })).sort((x, y) => y.score - x.score);
  if (!(ranked[0].score > 1e-6)) return { phase: 0, confidence: 0 };
  return { phase: ranked[0].phase, confidence: clamp01((ranked[0].score - ranked[1].score) / ranked[0].score) };
}
