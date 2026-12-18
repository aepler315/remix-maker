// Warning badges. The tool warns and never blocks (spec Goals): a 3-octave
// shift, an 8x stretch or 40 stacked voices all render, each with a badge.

import { fitSegmentOf } from '../engine/rubberband.js';

/** Shifts beyond this many semitones (either way) get a badge. */
export const SHIFT_WARN_SEMITONES = 12;
/** Stretch ratios outside [STRETCH_MIN, STRETCH_MAX] get a badge. */
export const STRETCH_MIN = 0.25;
export const STRETCH_MAX = 4;
/** This many distinct voices sounding at once gets a badge. */
export const STACK_WARN_VOICES = 16;

const EPS = 1e-9;

function trimNum(x, decimals) {
  return String(Number(x.toFixed(decimals)));
}

/** `'shift +14 st'` / `'shift -15.5 st'` when |shift| > 12 semitones, else null. */
export function shiftWarning(shift) {
  if (!Number.isFinite(shift) || Math.abs(shift) <= SHIFT_WARN_SEMITONES + EPS) return null;
  const a = Math.abs(shift);
  // One decimal reads best, but never let rounding show a flagged shift as "12".
  const text = Number(a.toFixed(1)) > SHIFT_WARN_SEMITONES ? trimNum(a, 1) : trimNum(a, 2);
  return `shift ${shift > 0 ? '+' : '-'}${text} st`;
}

/**
 * The engine's tested pitch range (engine/rubberband.js: the pitch-scale snap
 * error is measured over ±36 semitones; it is not a hard limit, and the
 * Manual st field allows ±48). A shift past it, which ticks on top of a
 * Manual offset can reach, still renders but gets its own badge. The engine's
 * real limit, the stretch cap, already reads the total shift (capWarning).
 */
export const SHIFT_LIMIT_SEMITONES = 36;

/** `'shift past the engine's tested ±36 st'` when |shift| > 36, else null. */
export function shiftLimitWarning(shift) {
  if (!Number.isFinite(shift) || Math.abs(shift) <= SHIFT_LIMIT_SEMITONES + EPS) return null;
  return `shift past the engine's tested ±${SHIFT_LIMIT_SEMITONES} st`;
}

/** `'stretch 8×'` / `'stretch 0.2×'` when the ratio is outside [0.25, 4], else null. */
export function stretchWarning(ratio) {
  if (!Number.isFinite(ratio)) return null;
  if (ratio >= STRETCH_MIN - EPS && ratio <= STRETCH_MAX + EPS) return null;
  const text = ratio >= 10 ? trimNum(ratio, 0) : trimNum(ratio, 2);
  return `stretch ${text}×`;
}

/**
 * The engine's stretch cap for one plan entry, with the engine's own
 * arithmetic (engine/rubberband.js fitSegmentOf, as the renderer's fitCapOf):
 * the body after the anchor stretches at most MAX_SEGMENT_RATIO / max(1,
 * 2^(shift/12)) times, within an output budget of at most MAX_ENGINE_SECONDS
 * shared with the tail extension. A longer request fades out and is silent
 * from there. Lengths are the fit job's: leadIn + renderBody (crossfade tail
 * included) out of leadIn + naturalBody; audibleSec counts from audioStart.
 * @param {{ naturalBody: number, renderBody?: number, bodyOut?: number, leadIn?: number, shift?: number, sampleRate?: number }} e
 * @returns {{ capped: boolean, cap: number, audibleSec: number, wantSec: number }|null}
 */
export function stretchCap({ naturalBody, renderBody, bodyOut, leadIn = 0, shift = 0, sampleRate = 44100 } = {}) {
  const want = Number.isFinite(renderBody) ? renderBody : bodyOut;
  if (!(naturalBody > 0) || !Number.isFinite(want) || want <= 0 || !(sampleRate > 0)) return null;
  const sr = sampleRate;
  const lead = Number.isFinite(leadIn) && leadIn > 0 ? leadIn : 0;
  const leadN = Math.round(lead * sr);
  const n = leadN + Math.max(1, Math.round(naturalBody * sr));
  const seg = fitSegmentOf({
    samples: { length: n }, sampleRate: sr, leadIn: leadN, bodyOut: Math.max(1, Math.round(want * sr)),
    semitones: Number.isFinite(shift) ? shift : 0, quality: 'preview',
  });
  if (!seg) return null;
  return {
    capped: !!seg.capped,
    cap: seg.segIn > 0 ? seg.segOut / seg.segIn : 1,
    audibleSec: seg.keep / sr,
    wantSec: seg.outLen / sr,
  };
}

/** `'capped at 250×, silent after 9.3 s'` for an entry past the engine's stretch cap, else null. */
export function capWarning(entry) {
  const c = stretchCap(entry);
  if (!c?.capped) return null;
  const n = c.cap >= 10 ? trimNum(c.cap, 0) : trimNum(c.cap, 2);
  return `capped at ${n}×, silent after ${trimNum(c.audibleSec, 1)} s`;
}

/** `'16 voices stacked'` from STACK_WARN_VOICES simultaneously sounding voices, else null. */
export function stackWarning(n) {
  if (!(n >= STACK_WARN_VOICES)) return null;
  return `${n} voices stacked`;
}

/** Song time at which an entry stops sounding (a hard rest may cut it). */
function soundEndOf(e) {
  const end = e.truncateAt != null && e.truncateAt < e.audioEnd ? e.truncateAt : e.audioEnd;
  return end > e.audioStart ? end : e.audioStart;
}

/**
 * For each plan entry, the number of distinct voices sounding at its anchor
 * time, itself included. A voice counts once however many of its own
 * syllables ring there (crossfades and Overlap tails). Sweep line over sorted
 * starts and ends: O(n log n), so 2,000 placements stay cheap.
 * @param {Array<{voice: number, anchorTime: number, audioStart: number, audioEnd: number, truncateAt?: number|null, missing?: boolean}>} plan
 * @returns {Int32Array}
 */
export function stackCounts(plan) {
  const n = plan.length;
  const counts = new Int32Array(n);
  if (!n) return counts;
  const live = [];
  for (let i = 0; i < n; i++) if (!plan[i].missing) live.push(i);
  const m = live.length;
  // Dense voice slots, so any voice numbering indexes a typed array.
  const slotOf = new Map();
  const slot = new Int32Array(m);
  const starts = new Float64Array(m), ends = new Float64Array(m);
  const startOrder = new Int32Array(m), endOrder = new Int32Array(m);
  for (let k = 0; k < m; k++) {
    const e = plan[live[k]];
    let s = slotOf.get(e.voice);
    if (s === undefined) { s = slotOf.size; slotOf.set(e.voice, s); }
    slot[k] = s;
    starts[k] = e.audioStart;
    ends[k] = soundEndOf(e);
    startOrder[k] = k;
    endOrder[k] = k;
  }
  startOrder.sort((a, b) => starts[a] - starts[b]);
  endOrder.sort((a, b) => ends[a] - ends[b]);
  const queryOrder = Int32Array.from(live).sort((a, b) => plan[a].anchorTime - plan[b].anchorTime);

  const perVoice = new Int32Array(slotOf.size);
  let active = 0, si = 0, ei = 0;
  for (let q = 0; q < queryOrder.length; q++) {
    const idx = queryOrder[q];
    const t = plan[idx].anchorTime;
    // Sounding means start <= t < end, so every start and end at or before t
    // is applied before answering; per-voice counts make the order of the two
    // walks irrelevant.
    while (si < m && starts[startOrder[si]] <= t) {
      const v = slot[startOrder[si++]];
      if (perVoice[v]++ === 0) active++;
    }
    while (ei < m && ends[endOrder[ei]] <= t) {
      const v = slot[endOrder[ei++]];
      if (--perVoice[v] === 0) active--;
    }
    counts[idx] = active;
  }
  return counts;
}

/**
 * Warning badges for every entry of a render plan, aligned with the plan.
 * @param {Array} plan PlanEntry[] from buildRenderPlan
 * @returns {string[][]}
 */
export function planWarnings(plan) {
  const stacks = stackCounts(plan);
  const out = new Array(plan.length);
  for (let i = 0; i < plan.length; i++) {
    const e = plan[i];
    const w = [];
    if (e.missing) {
      w.push(`missing syllable ${e.syllableId}`);
      out[i] = w;
      continue;
    }
    if (e.pitch && !e.pitch.skipped) {
      const s = shiftWarning(e.pitch.shift);
      // Say when the semitone ticks are part of it: the mode alone may be fine.
      if (s) w.push(e.pitch.transposeSt ? `${s} (ticks ${e.pitch.transposeSt > 0 ? '+' : '-'}${Math.abs(e.pitch.transposeSt)})` : s);
      const lim = shiftLimitWarning(e.pitch.shift);
      if (lim) w.push(lim);
    }
    // A skipped syllable with ticks is no longer skipped (pitchTarget: ticks only), so it lands above.
    const r = stretchWarning(e.stretch);
    if (r) w.push(r);
    const c = capWarning({
      naturalBody: e.naturalBody, renderBody: e.renderBody, bodyOut: e.bodyOut, leadIn: e.leadIn,
      shift: e.pitch && !e.pitch.skipped ? e.pitch.shift : 0, sampleRate: e.sampleRate > 0 ? e.sampleRate : 44100,
    });
    if (c) w.push(c);
    const k = stackWarning(stacks[i]);
    if (k) w.push(k);
    out[i] = w;
  }
  return out;
}
