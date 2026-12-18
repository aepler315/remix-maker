// Grid corrections (spec "Grid verification"): shift, halve or double the
// tempo, set the downbeat, drag one beat, tap along to a region.
//
// Every function is pure: it takes a song.json `beats` array ([{t, downbeat}])
// and returns a new one plus `mapPos(oldPos) → newPos`. Positions are stored
// in beats, so a correction that keeps beat indices (shift, drag, downbeat)
// needs no remap at all; one that changes them (tempo, a re-indexed tap
// region) hands the caller the map that keeps each placement on the same
// musical moment. Every returned array is a valid BeatGrid input (two or more
// beats, strictly increasing): a correction that cannot produce one returns
// the input unchanged with a warning, because the tool warns and never blocks.

import { BeatAnchor } from '../../vendor/midio-pixel/src/sim/BeatAnchor.js';

const identity = (p) => p;

/** Smallest beat interval a correction may create (s). */
export const MIN_BEAT_GAP_S = 0.01;

function cloneBeats(beats) {
  const out = new Array(beats.length);
  for (let i = 0; i < beats.length; i++) out[i] = { t: +beats[i].t, downbeat: !!beats[i].downbeat };
  return out;
}

function unchanged(beats, warning, extra = {}) {
  return { beats: cloneBeats(beats), mapPos: identity, warnings: [warning], ...extra };
}

function median(xs) {
  const s = Float64Array.from(xs).sort();
  const n = s.length;
  if (!n) return NaN;
  const mid = n >> 1;
  return n & 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Move the whole grid earlier (dtSec < 0) or later. Beats may end up before
 * the song's start: preview and export already pad lead-ins with silence.
 * @returns {{ beats, mapPos, warnings: string[] }}
 */
export function shiftGrid(beats, dtSec) {
  const dt = +dtSec || 0;
  const out = cloneBeats(beats);
  for (const b of out) b.t += dt;
  return { beats: out, mapPos: identity, warnings: [] };
}

/**
 * Halve the tempo: keep every other beat, counted from the first downbeat so
 * downbeats survive. When that downbeat sits on an odd index the kept beats
 * are 1, 3, 5…, so the map is (p − phase)/2 rather than p/2.
 *
 * A downbeat that falls on a dropped beat is decided by the bar that ends
 * there:
 * - In an odd meter, a regular bar (length = the meter) is merged: its
 *   downbeat is dropped and the keep pattern runs on, so two 3/4 bars become
 *   one bar of 3 slow beats. That is the reading when the analysis had
 *   doubled a triple-meter tempo.
 * - Any other bar of odd length is irregular (a 7/8 bar in a doubled 4/4, a
 *   3/4 bar slipped into 4/4). There the keep pattern re-phases so the
 *   downbeat is kept. The bar keeps its true length, ending on one short
 *   beat, and every later downbeat survives (spec: "a song that slips a 2/4
 *   bar into 4/4 needs no special handling").
 *
 * On a grid with no re-phase, mapPos is exactly (p − phase)/2. Otherwise it is
 * piecewise linear through the kept beats (new beat j ↔ old beat K[j]), which
 * still has slope 1/2 wherever the pattern is regular and keeps every kept
 * beat at its exact time.
 * @returns {{ beats, mapPos, phase: 0|1, rephasedAt: number[], mergedAt: number[], warnings: string[] }}
 */
export function halveTempo(beats) {
  const n = beats.length;
  const d0 = beats.findIndex((b) => b.downbeat);
  const phase = d0 > 0 ? d0 % 2 : 0;
  const meter = inferMeter(beats);
  const keep = [];
  const rephasedAt = [], mergedAt = [];
  let par = phase, prevDown = -1;
  for (let i = 0; i < n; i++) {
    if (beats[i].downbeat) {
      if ((i & 1) !== par && prevDown >= 0) {
        const len = i - prevDown;
        if ((meter & 1) === 1 && len === meter) mergedAt.push(i);
        else { par = i & 1; rephasedAt.push(i); }
      }
      prevDown = i;
    }
    if ((i & 1) === par) keep.push(i);
  }
  if (keep.length < 2) return unchanged(beats, 'too few beats to halve the tempo', { phase, rephasedAt: [], mergedAt: [] });
  const out = new Array(keep.length);
  for (let j = 0; j < keep.length; j++) out[j] = { t: +beats[keep[j]].t, downbeat: !!beats[keep[j]].downbeat };
  const mapPos = rephasedAt.length ? knotMap(Float64Array.from(keep)) : (p) => (p - phase) / 2;
  return { beats: out, mapPos, phase, rephasedAt, mergedAt, warnings: [] };
}

// Piecewise-linear map from old positions to new beat indices through knots
// (new beat j sits on old position K[j]), extended past either end with the
// slope of the end segment. K is strictly increasing with at least 2 entries.
function knotMap(K) {
  const m = K.length;
  return (p) => {
    let j;
    if (p <= K[0]) j = 0;
    else if (p >= K[m - 1]) j = m - 2;
    else {
      let lo = 0, hi = m - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (K[mid] <= p) lo = mid; else hi = mid;
      }
      j = lo;
    }
    return j + (p - K[j]) / (K[j + 1] - K[j]);
  };
}

/**
 * Double the tempo: insert the midpoint of every interval. Old beat i becomes
 * new beat 2i, so mapPos = 2p is exact everywhere (linear interpolation and
 * the extrapolation past either end both commute with it). Downbeats keep
 * their beats; midpoints are never downbeats.
 * @returns {{ beats, mapPos, warnings: string[] }}
 */
export function doubleTempo(beats) {
  const n = beats.length;
  const out = new Array(Math.max(0, 2 * n - 1));
  for (let i = 0; i < n; i++) {
    out[2 * i] = { t: +beats[i].t, downbeat: !!beats[i].downbeat };
    if (i + 1 < n) out[2 * i + 1] = { t: (+beats[i].t + +beats[i + 1].t) / 2, downbeat: false };
  }
  return { beats: out, mapPos: (p) => 2 * p, warnings: [] };
}

/**
 * The most common spacing between consecutive downbeats. Ties go to the
 * spacing nearest 4, then the smaller. With fewer than two downbeats: 4.
 */
export function inferMeter(beats) {
  const counts = new Map();
  let prev = -1;
  for (let i = 0; i < beats.length; i++) {
    if (!beats[i].downbeat) continue;
    if (prev >= 0) counts.set(i - prev, (counts.get(i - prev) || 0) + 1);
    prev = i;
  }
  let best = 4, bestC = 0;
  for (const [m, c] of counts) {
    if (c > bestC || (c === bestC && (Math.abs(m - 4) < Math.abs(best - 4)
      || (Math.abs(m - 4) === Math.abs(best - 4) && m < best)))) { best = m; bestC = c; }
  }
  return best;
}

/**
 * Re-flag downbeats every `meter` beats through beat `index`.
 *
 * By default (`scope: 'local'`) only the run of bars around `index` that
 * agree with the song's own meter (inferMeter of the old flags) is
 * re-flagged. The run extends in both directions through regular bars,
 * through the pickup before the first downbeat and through the last bar, and
 * it stops at an irregular bar. The irregular bar keeps its flags and its
 * downbeat, and absorbs the change in length. So correcting the downbeats
 * after a 2/4 bar leaves every bar before it alone (spec: "a song that slips
 * a 2/4 bar into 4/4 needs no special handling"). The bar holding `index` is
 * always in the run. On a uniform grid the run is the whole grid.
 * `scope: 'all'` re-flags the whole grid.
 * @param {Array<{t: number, downbeat: boolean}>} beats
 * @param {number} index the beat that is a downbeat
 * @param {number} [meter] beats per bar from index on (default: inferred)
 * @param {{ scope?: 'local'|'all' }} [opts]
 * @returns {{ beats, mapPos, meter: number, range: [number, number], warnings: string[] }}
 *   range is the re-flagged beats [from, to) (to is exclusive).
 */
export function setDownbeat(beats, index, meter = inferMeter(beats), { scope = 'local' } = {}) {
  const n = beats.length;
  const warnings = [];
  let idx = Math.round(+index);
  if (!Number.isFinite(idx) || idx < 0 || idx >= n) {
    idx = Math.min(n - 1, Math.max(0, Number.isFinite(idx) ? idx : 0));
    warnings.push(`downbeat index ${index} is outside the grid; using ${idx}`);
  }
  let m = Math.round(+meter);
  if (!(m >= 1)) { warnings.push(`meter ${meter} is not a positive whole number; using 4`); m = 4; }
  const [from, to] = scope === 'all' ? [0, n] : regularRun(beats, idx);
  const out = cloneBeats(beats);
  for (let i = from; i < to; i++) out[i].downbeat = (((i - idx) % m) + m) % m === 0;
  return { beats: out, mapPos: identity, meter: m, range: [from, to], warnings };
}

// The beats [from, to) of the run of bars around idx that agree with the
// grid's own meter (see setDownbeat). Bars are the spans between downbeat
// flags. The pickup before the first downbeat and the last bar carry no
// meter information to preserve, so they always join the run when adjacent.
function regularRun(beats, idx) {
  const n = beats.length;
  const down = [];
  for (let i = 0; i < n; i++) if (beats[i].downbeat) down.push(i);
  if (!down.length) return [0, n];
  const meter = inferMeter(beats);
  // Segment boundaries: 0, every downbeat, n (a pickup segment only when the
  // first downbeat is not beat 0).
  const bounds = down[0] > 0 ? [0, ...down, n] : [...down, n];
  const segs = bounds.length - 1;
  const lastSeg = segs - 1;
  const hasPickup = down[0] > 0;
  const regular = (s) => (hasPickup && s === 0) || s === lastSeg || bounds[s + 1] - bounds[s] === meter;
  let s = 0;
  while (s < lastSeg && bounds[s + 1] <= idx) s++;
  let a = s, b = s;
  while (a > 0 && regular(a - 1)) a--;
  while (b < lastSeg && regular(b + 1)) b++;
  return [bounds[a], bounds[b + 1]];
}

/**
 * Drag one beat to `newT` (owner's decision 2026-12-18, "Beat drag and nudge
 * warp, keeping detail").
 *
 * The beats between the nearest pinned beat on each side (or the grid's
 * first/last beat when no pin is there; those stay put) and the dragged beat
 * move too, but by default (`mode: 'taper'`) each keeps its own offset from
 * the old grid: beat j moves by d·w(j), where d is the dragged beat's move and
 * w is a raised-cosine taper in index, w = (1 − cos(π·u))/2 with u = 0 at the
 * pin (or grid end) and u = 1 at the dragged beat. So the move is largest at
 * the dragged beat, zero at the pins and smooth in between, and refined beats
 * keep their refinement. When the taper would put two beats closer than
 * MIN_BEAT_GAP_S it falls back to 'linear' with a warning.
 *
 * `mode: 'linear'` (Alt+drag) is the old straight-line re-spacing: the beats
 * in between re-interpolate linearly in index between the pins and the
 * dragged beat. `mode: 'ramp'` spreads the displacement linearly in index (a
 * triangular taper); it is kept for compatibility.
 *
 * The dragged beat becomes pinned. `newT` is clamped so every interval to a
 * pin stays at least MIN_BEAT_GAP_S per beat long.
 * @param {Array<{t: number, downbeat: boolean}>} beats
 * @param {number} index
 * @param {number} newT seconds
 * @param {Set<number>} [pinned] not mutated
 * @param {{ mode?: 'taper'|'linear'|'ramp' }} [opts]
 * @returns {{ beats, pinned: Set<number>, mapPos, warnings: string[] }}
 */
export function dragBeat(beats, index, newT, pinned = new Set(), { mode = 'taper' } = {}) {
  const n = beats.length;
  const pins = new Set(pinned || []);
  if (!Number.isInteger(index) || index < 0 || index >= n) {
    return { ...unchanged(beats, `beat ${index} is not in the grid`), pinned: pins };
  }
  if (!Number.isFinite(newT)) return { ...unchanged(beats, 'drag time is not a number'), pinned: pins };
  let L = -1, R = n;
  for (const p of pins) {
    if (!Number.isInteger(p)) continue;
    if (p < index && p > L) L = p;
    if (p > index && p < R) R = p;
  }
  if (L < 0 && index > 0) L = 0;
  if (R >= n && index < n - 1) R = n - 1;

  const out = cloneBeats(beats);
  const warnings = [];
  let t = newT;
  if (L >= 0) {
    const lo = out[L].t + MIN_BEAT_GAP_S * (index - L);
    if (t < lo) { t = lo; warnings.push('beat clamped: it cannot pass the pinned beat before it'); }
  }
  if (R < n) {
    const hi = out[R].t - MIN_BEAT_GAP_S * (R - index);
    if (t > hi) { t = hi; warnings.push('beat clamped: it cannot pass the pinned beat after it'); }
  }
  if (L >= 0 && R < n && out[R].t - out[L].t < MIN_BEAT_GAP_S * (R - L)) {
    return { ...unchanged(beats, 'no room to move this beat between its pins'), pinned: pins };
  }

  const old = cloneBeats(beats);
  const d = t - old[index].t;
  out[index].t = t;
  let warped = mode === 'taper' || mode === 'ramp';
  if (warped) {
    const w = mode === 'ramp' ? (u) => u : taperWeight;
    for (let j = L + 1; j < index; j++) out[j].t = old[j].t + d * w((j - L) / (index - L));
    for (let j = index + 1; j < R; j++) out[j].t = old[j].t + d * w((R - j) / (R - index));
    const a = Math.max(0, L), b = Math.min(n - 1, R);
    for (let j = a + 1; j <= b; j++) {
      if (!(out[j].t - out[j - 1].t >= MIN_BEAT_GAP_S - 1e-12)) { warped = false; break; }
    }
    if (!warped) warnings.push('keeping each beat\u2019s offset would reorder them; re-spaced them in a straight line instead');
  }
  if (!warped) {
    if (L >= 0) {
      const tL = old[L].t;
      for (let j = L + 1; j < index; j++) out[j].t = tL + (t - tL) * ((j - L) / (index - L));
    }
    if (R < n) {
      const tR = old[R].t;
      for (let j = index + 1; j < R; j++) out[j].t = t + (tR - t) * ((j - index) / (R - index));
    }
  }
  pins.add(index);
  return { beats: out, pinned: pins, mapPos: identity, warnings };
}

/** The drag taper: 0 at a pin (u = 0), 1 at the dragged beat (u = 1), smooth at both. */
export function taperWeight(u) {
  return u <= 0 ? 0 : u >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * u);
}

/**
 * Nudge one beat by `dtSec` (the ±1 / ±10 ms keys and buttons). Only that
 * beat moves (owner's decision 2026-12-18): it is clamped to stay at least
 * MIN_BEAT_GAP_S from both neighbours, and it becomes pinned, like a dragged
 * beat, so a later drag does not undo the hand correction.
 * @param {Array<{t: number, downbeat: boolean}>} beats
 * @param {number} index
 * @param {number} dtSec
 * @param {Set<number>} [pinned] not mutated
 * @returns {{ beats, pinned: Set<number>, mapPos, warnings: string[] }}
 */
export function nudgeBeat(beats, index, dtSec, pinned = new Set()) {
  const n = beats.length;
  const pins = new Set(pinned || []);
  if (!Number.isInteger(index) || index < 0 || index >= n) {
    return { ...unchanged(beats, `beat ${index} is not in the grid`), pinned: pins };
  }
  const dt = +dtSec;
  if (!Number.isFinite(dt)) return { ...unchanged(beats, 'nudge is not a number'), pinned: pins };
  const out = cloneBeats(beats);
  const warnings = [];
  const old = out[index].t;
  let t = old + dt;
  if (index > 0 && t < out[index - 1].t + MIN_BEAT_GAP_S) {
    const lo = out[index - 1].t + MIN_BEAT_GAP_S;
    t = old < lo ? old : lo;
    warnings.push('beat clamped: it cannot pass the beat before it');
  }
  if (index < n - 1 && t > out[index + 1].t - MIN_BEAT_GAP_S) {
    const hi = out[index + 1].t - MIN_BEAT_GAP_S;
    t = old > hi ? old : hi;
    warnings.push('beat clamped: it cannot pass the beat after it');
  }
  out[index].t = t;
  pins.add(index);
  return { beats: out, pinned: pins, mapPos: identity, warnings };
}

// Whole-beat spans ---------------------------------------------------------

const PRIMES = /[\u2032\u2033\u2034']+$/;
const zero = (x) => x + 0; // −0 → 0

/**
 * Put span boundaries back on whole beats after a re-indexing map (a tempo
 * change, a re-indexed tap region). Sections, chords and key regions sit on
 * whole beats (ARCHITECTURE "Sections"), but a piecewise-linear map leaves
 * them at fractional positions (245.0256) or before beat 0 (−0.5 after a
 * phase-1 halve). Each boundary is rounded to the nearest beat and clamped to
 * beat 0 or later; spans that rounding collapses are dropped.
 *
 * `tile: true` (sections) also makes the list tile [start, end] with no gaps:
 * the first span starts at `start`, the last ends at `end`, and each span
 * starts where the one before it ends. When a span is dropped, `repeat_of`
 * is recomputed from the labels (first span with the same base letter).
 * Melody notes and placements are not spans and keep their exact moments.
 * @param {Array<{start_beat: number, end_beat: number}>} list
 * @param {{ tile?: boolean, start?: number, end?: number }} [opts]
 * @returns {Array} new span objects (other fields copied)
 */
export function snapSpans(list, { tile = false, start = 0, end = null } = {}) {
  if (!Array.isArray(list)) return list;
  const r = (x) => (Number.isFinite(x) ? zero(Math.max(0, Math.round(x))) : x);
  let out = list.map((o) => ({ ...o, start_beat: r(o.start_beat), end_beat: r(o.end_beat) }));
  if (tile && out.length) {
    out[0].start_beat = zero(Math.round(start));
    if (Number.isFinite(end)) out[out.length - 1].end_beat = zero(Math.round(end));
    for (let i = 1; i < out.length; i++) out[i].start_beat = out[i - 1].end_beat;
  }
  const before = out.length;
  out = out.filter((o) => o.end_beat > o.start_beat);
  if (tile && out.length && out.length < before) {
    // Re-tile over a dropped span and re-point repeat_of.
    out[0].start_beat = zero(Math.round(start));
    for (let i = 1; i < out.length; i++) out[i].start_beat = out[i - 1].end_beat;
    if (out.some((o) => 'repeat_of' in o)) {
      const first = new Map();
      out.forEach((o, i) => {
        const base = String(o.label ?? '').replace(PRIMES, '');
        if (first.has(base)) o.repeat_of = first.get(base);
        else { first.set(base, i); if ('repeat_of' in o) o.repeat_of = null; }
      });
    }
  }
  return out;
}

// Tap fitting ------------------------------------------------------------

const IOI_MIN_S = 0.1, IOI_MAX_S = 3.0; // BeatAnchor's plausible tap interval
const KEEP_TOLERANCE = 0.15;            // contract: keep the count within 15%
const OUTLIER_FRACTION = 0.35;          // of a period: farther taps are dropped
const NEIGHBOR_GUARD = 0.35;            // fitted beat this close to a kept beat is the same beat
const GAP_GUARD = 1.5;                  // an edge interval longer than this many periods is a gap
const MAX_FILL = 1e6;                   // beats one tap region may hold (bounds the allocation)

const RUN_GAP = 2.5;                    // in median intervals: a longer pause splits the taps into runs
export const LONG_PAUSE_BEATS = 8;      // pauses this long in the taps are reported

function lsq(T, K) {
  const m = T.length;
  let sk = 0, st = 0;
  for (let i = 0; i < m; i++) { sk += K[i]; st += T[i]; }
  const mk = sk / m, mt = st / m;
  let skk = 0, skt = 0;
  for (let i = 0; i < m; i++) { const dk = K[i] - mk; skk += dk * dk; skt += dk * (T[i] - mt); }
  const period = skk > 0 ? skt / skk : NaN;
  return { period, phase: mt - period * mk };
}

/**
 * Fit t = phase + period·k to tap times.
 *
 * The taps are first split into runs at pauses longer than 2.5 median
 * intervals. Inside a run, integer k comes from rounding each interval by the
 * median, so a missed tap (about two periods) or a doubled tap (well under
 * one) does not derail the count. Across a pause, rounding by the median
 * would multiply its bias by the pause length (two tap runs 30 beats apart
 * with ±6 ms alternating jitter lost a beat). So the runs are instead linked
 * with a period pooled from inside the runs by least squares, with a phase
 * per run, which is unbiased by the pause. A global least-squares fit then
 * gives period and phase, and the links are re-checked against it until
 * they stop changing. Finally, taps farther than 0.35 of a period from the
 * line are dropped and the line refit.
 * @param {number[]} tapTimes seconds
 * @returns {{ period, phase, k: number[], used: number[], residualMs, dropped, runs: number, longestPauseBeats: number } | null}
 */
export function fitTaps(tapTimes) {
  const taps = Float64Array.from(tapTimes.filter(Number.isFinite)).sort();
  if (taps.length < 2) return null;
  const iois = [];
  for (let i = 1; i < taps.length; i++) {
    const d = taps[i] - taps[i - 1];
    if (d >= IOI_MIN_S && d <= IOI_MAX_S) iois.push(d);
  }
  if (!iois.length) return null;
  const p0 = median(iois);

  // Runs of taps with local indices (from 0 in each run).
  const runs = [{ t: [taps[0]], k: [0] }];
  for (let i = 1; i < taps.length; i++) {
    const run = runs[runs.length - 1];
    const d = taps[i] - run.t[run.t.length - 1];
    if (d < 0.5 * p0) continue; // a doubled tap or flam
    if (d > RUN_GAP * p0) { runs.push({ t: [taps[i]], k: [0] }); continue; }
    run.t.push(taps[i]);
    run.k.push(run.k[run.k.length - 1] + Math.max(1, Math.round(d / p0)));
  }
  const used = runs.reduce((s, r) => s + r.t.length, 0);
  if (used < 2) return null;

  // Pooled within-run slope: each run contributes its own centred sums, so
  // no run's unknown offset enters the period.
  const mk = new Float64Array(runs.length), mt = new Float64Array(runs.length);
  let sxx = 0, sxy = 0;
  runs.forEach((r, j) => {
    const m = r.t.length;
    let sk = 0, st = 0;
    for (let i = 0; i < m; i++) { sk += r.k[i]; st += r.t[i]; }
    mk[j] = sk / m; mt[j] = st / m;
    for (let i = 0; i < m; i++) { const dk = r.k[i] - mk[j]; sxx += dk * dk; sxy += dk * (r.t[i] - mt[j]); }
  });
  let period = sxx > 0 ? sxy / sxx : p0;
  if (!(period > 0)) period = p0;

  // Link the runs: run j's local k = 0 sits at global index off[j].
  const off = new Float64Array(runs.length);
  const link = (b) => {
    let changed = false;
    for (let j = 1; j < runs.length; j++) {
      const prev = runs[j - 1].k;
      const gap = (mt[j] - mt[j - 1]) / b - (mk[j] - mk[j - 1]);
      const o = off[j - 1] + Math.max(prev[prev.length - 1] + 1, Math.round(gap));
      if (o !== off[j]) { off[j] = o; changed = true; }
    }
    return changed;
  };
  let ts = [], ks = [], phase = NaN;
  link(period);
  for (let iter = 0; iter < 6; iter++) {
    ts = []; ks = [];
    runs.forEach((r, j) => { for (let i = 0; i < r.t.length; i++) { ts.push(r.t[i]); ks.push(off[j] + r.k[i]); } });
    ({ period, phase } = lsq(ts, ks));
    if (!(period > 0) || runs.length < 2 || iter === 5 || !link(period)) break;
  }
  if (!(period > 0)) return null;
  // Two refinement passes over every tap, not only the chain's survivors (a
  // stray tap can take a real tap's place in the chain): index each against
  // the fitted line, drop the ones off it, keep the closer of two on one
  // beat, refit.
  for (let pass = 0; pass < 2 && period > 0; pass++) {
    const T = [], K = [];
    for (let i = 0; i < taps.length; i++) {
      const k = Math.round((taps[i] - phase) / period);
      const r = taps[i] - (phase + period * k);
      if (Math.abs(r) > OUTLIER_FRACTION * period) continue;
      if (K.length && K[K.length - 1] === k) {
        const rPrev = T[T.length - 1] - (phase + period * k);
        if (Math.abs(r) < Math.abs(rPrev)) T[T.length - 1] = taps[i];
        continue;
      }
      T.push(taps[i]); K.push(k);
    }
    if (T.length < 2 || T.length < 0.5 * ts.length) break;
    ts = T; ks = K;
    ({ period, phase } = lsq(ts, ks));
  }
  if (!(period > 0)) return null;
  const dropped = taps.length - ts.length;
  let ss = 0, longest = 0;
  for (let i = 0; i < ts.length; i++) {
    const r = ts[i] - (phase + period * ks[i]);
    ss += r * r;
    if (i && ks[i] - ks[i - 1] > longest) longest = ks[i] - ks[i - 1];
  }
  return {
    period, phase, k: ks, used: ts, residualMs: Math.sqrt(ss / ts.length) * 1000, dropped,
    runs: runs.length, longestPauseBeats: longest,
  };
}

// BeatAnchor is midio-pixel's live phase follower: its period is always the
// song beat times a ladder rung (0.5, 1, 2, 4) and only commits a new rung
// after 6–12 consistent taps, so it cannot measure a corrected tempo. What it
// does give is its tap-quality judgement: a confidence that rises with each
// tap metrical against the old grid's beat, and the rung it settled on.
function anchorReport(taps, oldPeriodS) {
  const a = new BeatAnchor(oldPeriodS * 1000);
  for (const t of taps) a.tap(t * 1000);
  return { confidence: a.confidence, level: a.periodMs / a.songBeatMs };
}

/**
 * Tap along to a region to replace its beats (spec "Grid verification",
 * midio-pixel's BeatAnchor). Period and phase come from fitTaps (median
 * interval, then least squares).
 *
 * The old beats in [t0, t1] leave a hole between the unchanged neighbour on
 * each side. The fitted beats that fill the hole are those strictly inside
 * it, at least half a fitted period clear of each neighbour. Every edge
 * interval is therefore between 0.5 and 1.5 fitted periods. At a grid end
 * with no neighbour, the fill runs to the region edge and at least to the
 * fitted beat nearest the old end beat.
 *
 * - When the fitted period is within 15% of the region's old period, the
 *   region keeps its beat count, indices stay and mapPos is the identity:
 *   - the fill itself, when it holds the old count;
 *   - otherwise the old count on the fitted line, aligned to the old beats by
 *     least squares, but only when the old span still measures the same
 *     number of fitted periods and neither edge interval collides (under
 *     0.35 of a period) or gapes (over 1.5 periods). Over a long region a
 *     tempo error of a few percent adds up to a whole beat, so the count
 *     follows the taps there instead.
 * - Otherwise the region is re-indexed: it holds the fill, later beats shift
 *   index by the count change, and mapPos is piecewise linear. It is exact
 *   offsets on the unchanged beats and exact in time across the region
 *   (old position → old time → new position), so every placement keeps the
 *   moment it sounds at.
 * @param {Array<{t: number, downbeat: boolean}>} beats
 * @param {number} t0 region start (s)
 * @param {number} t1 region end (s)
 * @param {number[]} tapTimes song seconds
 * @param {{ keepTolerance?: number }} [opts]
 * @returns {{ beats, mapPos, mode: 'keep'|'reindex'|'none', fit, warnings: string[] }}
 */
export function replaceRegion(beats, t0, t1, tapTimes, { keepTolerance = KEEP_TOLERANCE } = {}) {
  const n = beats.length;
  if (t1 < t0) [t0, t1] = [t1, t0];
  if (!(t1 - t0 > 0)) return { ...unchanged(beats, 'the region is empty'), mode: 'none', fit: null };
  const fit = fitTaps(Array.isArray(tapTimes) ? tapTimes : []);
  if (!fit) return { ...unchanged(beats, 'need at least two taps a plausible beat apart'), mode: 'none', fit: null };

  // Old beats in the region and their outside neighbours.
  let i0 = 0;
  while (i0 < n && beats[i0].t < t0) i0++;
  let i1 = i0 - 1;
  while (i1 + 1 < n && beats[i1 + 1].t <= t1) i1++;
  const iL = i0 - 1, iR = i1 + 1;
  const m = i1 - i0 + 1;

  let oldPeriod;
  if (m >= 2) oldPeriod = (beats[i1].t - beats[i0].t) / (m - 1);
  else {
    const a = Math.max(0, Math.min(n - 2, iL >= 0 ? iL : 0));
    oldPeriod = beats[a + 1].t - beats[a].t;
  }
  const { period: b, phase: a } = fit;
  const ratio = b / oldPeriod;
  const anchor = anchorReport(fit.used, oldPeriod);
  const fitInfo = { ...fit, oldPeriod, ratio, anchorConfidence: anchor.confidence, anchorLevel: anchor.level };
  const warnings = [];
  if (fit.dropped > 0) warnings.push(`${fit.dropped} tap${fit.dropped === 1 ? '' : 's'} ignored as doubled or off the beat`);
  if (fit.longestPauseBeats > LONG_PAUSE_BEATS) {
    warnings.push(`the taps pause for ${fit.longestPauseBeats} beats; check the beat count across the pause`);
  }
  const guard = NEIGHBOR_GUARD * Math.min(b, oldPeriod);
  const gapLimit = GAP_GUARD * b;

  // The fill: fitted beats kFirst..kLast.
  let kFirst, kLast;
  if (iL >= 0) kFirst = Math.round((beats[iL].t - a) / b) + 1;
  else {
    kFirst = Math.ceil((t0 - a) / b - 1e-9);
    if (m >= 1) kFirst = Math.min(kFirst, Math.round((beats[i0].t - a) / b));
  }
  if (iR < n) kLast = Math.round((beats[iR].t - a) / b) - 1;
  else {
    kLast = Math.floor((t1 - a) / b + 1e-9);
    if (m >= 1) kLast = Math.max(kLast, Math.round((beats[i1].t - a) / b));
  }
  const c = Math.max(0, kLast - kFirst + 1);
  if (c > MAX_FILL) return { ...unchanged(beats, `the taps would put ${c} beats in the region`), mode: 'none', fit: fitInfo };
  if (!c && !m) return { ...unchanged(beats, 'the region holds no beat and the taps add none'), mode: 'none', fit: fitInfo };

  if (m >= 1 && Math.abs(ratio - 1) <= keepTolerance) {
    if (c === m) {
      const out = cloneBeats(beats);
      for (let j = 0; j < m; j++) out[i0 + j].t = a + b * (kFirst + j);
      return { beats: out, mapPos: identity, mode: 'keep', fit: fitInfo, warnings };
    }
    let s = 0;
    for (let j = 0; j < m; j++) s += (beats[i0 + j].t - a) / b - j;
    const k0 = Math.round(s / m);
    const first = a + b * k0, last = a + b * (k0 + m - 1);
    const dl = iL >= 0 ? first - beats[iL].t : b;
    const dr = iR < n ? beats[iR].t - last : b;
    const countOk = Math.round((m - 1) / ratio) === m - 1;
    if (countOk && dl >= guard && dr >= guard && dl <= gapLimit && dr <= gapLimit) {
      const out = cloneBeats(beats);
      for (let j = 0; j < m; j++) out[i0 + j].t = a + b * (k0 + j);
      warnings.push(`the taps fit ${c} beat${c === 1 ? '' : 's'} here; kept the old count of ${m}`);
      return { beats: out, mapPos: identity, mode: 'keep', fit: fitInfo, warnings };
    }
    if (!countOk) warnings.push(`the taps fit ${c} beat${c === 1 ? '' : 's'} where the grid had ${m}; re-indexed`);
    else if (dl < guard || dr < guard) warnings.push('keeping the beat count would collide with the beats around the region; re-indexed instead');
    else warnings.push('keeping the beat count would leave a gap at the edge of the region; re-indexed instead');
  }

  const out = [];
  for (let i = 0; i <= iL; i++) out.push({ t: +beats[i].t, downbeat: !!beats[i].downbeat });
  const regionStart = out.length;
  for (let k = kFirst; k <= kLast; k++) out.push({ t: a + b * k, downbeat: false });
  for (let i = iR; i < n; i++) out.push({ t: +beats[i].t, downbeat: !!beats[i].downbeat });
  if (out.length < 2) return { ...unchanged(beats, 'the tapped region would leave fewer than two beats'), mode: 'none', fit: fitInfo };
  for (let i = 1; i < out.length; i++) {
    if (!(out[i].t > out[i - 1].t)) return { ...unchanged(beats, 'the tapped beats do not fit between their neighbours'), mode: 'none', fit: fitInfo };
  }
  const delta = c - m;
  flagRegionDownbeats(beats, out, { iL, iR, regionStart, count: c, delta });

  // Exact index offsets where the beats are unchanged (including the
  // extrapolation past a grid end when the two end beats are unchanged), and
  // old position → old time → new position everywhere else. Both are
  // continuous at iL and iR, so the whole map is monotonic.
  const mapPos = (p) => {
    if (iL >= 1 && p <= iL) return p;
    if (iR <= n - 2 && p >= iR) return p + delta;
    return posAtTime(out, timeAtPos(beats, p));
  };
  if (Math.abs(ratio - 1) > keepTolerance) {
    const r = ratio < 1 ? `${(1 / ratio).toFixed(2)}× faster` : `${ratio.toFixed(2)}× slower`;
    warnings.push(`taps run ${r} than the old grid; the region was re-indexed (${delta >= 0 ? '+' : ''}${delta} beats)`);
  }
  return { beats: out, mapPos, mode: 'reindex', fit: fitInfo, warnings };
}

// Downbeats inside a re-indexed region continue the bar count from the last
// downbeat before it; failing that, they take their phase from the first old
// downbeat inside the region, then from the first one after it.
function flagRegionDownbeats(oldBeats, out, { iL, iR, regionStart, count, delta }) {
  if (!count) return;
  const meter = inferMeter(oldBeats);
  let ref = -1;
  for (let i = Math.min(iL, out.length - 1); i >= 0; i--) if (out[i].downbeat) { ref = i; break; }
  if (ref < 0) {
    for (let i = iL + 1; i < iR; i++) {
      if (!oldBeats[i].downbeat) continue;
      const t = oldBeats[i].t;
      let best = regionStart, bestD = Infinity;
      for (let q = regionStart; q < regionStart + count; q++) {
        const dd = Math.abs(out[q].t - t);
        if (dd < bestD) { bestD = dd; best = q; }
      }
      ref = best;
      break;
    }
  }
  if (ref < 0) {
    for (let i = iR; i < oldBeats.length; i++) if (oldBeats[i].downbeat) { ref = i + delta; break; }
  }
  if (ref < 0) return;
  for (let q = regionStart; q < regionStart + count; q++) {
    out[q].downbeat = (((q - ref) % meter) + meter) % meter === 0;
  }
}

// Same interpolation as BeatGrid.timeAt, on a raw beats array.
function timeAtPos(beats, p) {
  const n = beats.length;
  if (p <= 0) return beats[0].t + p * (beats[1].t - beats[0].t);
  if (p >= n - 1) return beats[n - 1].t + (p - (n - 1)) * (beats[n - 1].t - beats[n - 2].t);
  const i = Math.floor(p);
  return beats[i].t + (p - i) * (beats[i + 1].t - beats[i].t);
}

// Same interpolation as BeatGrid.posAt, on a raw beats array.
function posAtTime(beats, t) {
  const n = beats.length;
  if (n < 2) return 0;
  if (t <= beats[0].t) return (t - beats[0].t) / (beats[1].t - beats[0].t);
  if (t >= beats[n - 1].t) return n - 1 + (t - beats[n - 1].t) / (beats[n - 1].t - beats[n - 2].t);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (beats[mid].t <= t) lo = mid; else hi = mid;
  }
  return lo + (t - beats[lo].t) / (beats[lo + 1].t - beats[lo].t);
}
