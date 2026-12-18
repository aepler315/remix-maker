// Fractional positions: the subdivision ladder, offset parsing, rational
// approximation and the display strings the editor shows.
//
// A position is one number in beats (spec "Position storage"). Everything here
// is about turning that number into something a person reads or types
// ("beat 2 − 1/4", "+1/3", "-35 ms") and back, and about stepping a cursor
// along a lattice without accumulating float error.

import { canonicalPos, POS_EPSILON } from './grid.js';

/** The first rungs of the scroll-wheel subdivision ladder (spec "Beat zoom"). */
export const SUBDIVISIONS = Object.freeze([2, 3, 4, 6, 8, 12, 16, 24, 32]);

/** U+2212, the typographic minus used in every display string. */
export const MINUS = '−';

// The ladder is every 2^j and 3·2^j from 2 upward (2 3 4 6 8 12 16 24 32 48
// 64 96 …), so rung k is closed-form and the ladder never runs out.
function rung(k) {
  return (k & 1) === 0 ? 2 ** ((k >> 1) + 1) : 3 * 2 ** (k >> 1);
}

/** True when n sits on the subdivision ladder. */
export function isLadderSubdivision(n) {
  if (!Number.isInteger(n) || n < 2) return false;
  let m = n % 3 === 0 ? n / 3 : n;
  while (m > 1 && m % 2 === 0) m /= 2;
  return m === 1;
}

/**
 * The next subdivision along the ladder in direction `dir`. Past 32 it keeps
 * going with no upper limit (48, 64, 96, 128, …: alternately ×1.5 and ×4/3).
 * Below 2 it stops at 2. An off-ladder input steps to the adjacent rung.
 * @param {number} n current subdivision
 * @param {number} [dir=1] +1 finer, -1 coarser
 */
export function nextSubdivision(n, dir = 1) {
  if (Number.isNaN(n)) return 2;
  if (n === Infinity) return Infinity;
  if (dir >= 0) {
    let k = 0;
    while (rung(k) <= n) k++;
    return rung(k);
  }
  if (n <= 3) return 2;
  let k = 0;
  while (rung(k + 1) < n) k++;
  return rung(k);
}

// Exactness for the default display: positions are stored to 1e-9 beats, so
// a stored 1/3 is off by up to 5e-10. Below maxDen 64 distinct fractions are
// at least 2.4e-4 apart, so this cannot confuse two of them.
function defaultTol(maxDen) {
  return Math.min(1e-8, 0.25 / (maxDen * maxDen));
}

/**
 * Best rational approximation of x with a denominator no larger than maxDen
 * (continued fractions with the semiconvergent check, as in Python's
 * Fraction.limit_denominator).
 * @param {number} x
 * @param {number} [maxDen=64]
 * @param {number} [tol] how close num/den must be to x to count as exact
 * @returns {{ num: number, den: number, exact: boolean }}
 */
export function toFraction(x, maxDen = 64, tol = defaultTol(maxDen)) {
  if (!Number.isFinite(x)) return { num: NaN, den: 1, exact: false };
  const D = Math.max(1, Math.floor(maxDen));
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  let p0 = 0, q0 = 1, p1 = 1, q1 = 0;
  let v = a;
  let terminated = false;
  for (let iter = 0; iter < 64; iter++) {
    const ai = Math.floor(v);
    const q2 = q0 + ai * q1;
    if (q2 > D) break;
    const p2 = p0 + ai * p1;
    p0 = p1; q0 = q1; p1 = p2; q1 = q2;
    const frac = v - ai;
    // Float continued fractions blow up once the remainder is noise; a tiny
    // remainder means p1/q1 already is x to double precision.
    if (frac <= 1e-12 * Math.max(1, v)) { terminated = true; break; }
    v = 1 / frac;
  }
  let num = p1, den = q1;
  if (!terminated && q1 > 0) {
    const k = Math.floor((D - q0) / q1);
    const pb = p0 + k * p1, qb = q0 + k * q1;
    if (qb > 0 && Math.abs(pb / qb - a) < Math.abs(p1 / q1 - a)) { num = pb; den = qb; }
  }
  if (den === 0) { num = Math.round(a); den = 1; }
  const exact = Math.abs(num / den - a) <= tol;
  return { num: num === 0 ? 0 : sign * num, den, exact };
}

function gcd(a, b) {
  a = Math.abs(a); b = Math.abs(b);
  while (b) { const t = a % b; a = b; b = t; }
  return a;
}

/**
 * Denominators up to here are recognised as a lattice when stepping. 3072 is
 * 3·2^10 (subdivision 1/3072); distinct fractions this fine are still 1e-7
 * apart, far wider than the 1e-9 storage rounding. A step finer than 1/this
 * drifts (loop.js ties STEP_MIN to it).
 */
export const LATTICE_MAX_DEN = 3072;

/**
 * pos + delta without float drift. When both numbers are fractions with a
 * small denominator (any ladder subdivision, a triplet step) the sum is done
 * in integers over their common denominator, so 3960 steps of 1/12 land
 * exactly on 330. Anything else (an Alt-drag position at sample resolution)
 * is a plain canonical sum.
 */
export function addBeats(pos, delta) {
  const raw = pos + delta;
  const fd = toFraction(delta, LATTICE_MAX_DEN);
  if (!fd.exact) return canonicalPos(raw);
  const fp = toFraction(pos, LATTICE_MAX_DEN);
  if (!fp.exact) return canonicalPos(raw);
  const D = (fp.den / gcd(fp.den, fd.den)) * fd.den;
  return canonicalPos((fp.num * (D / fp.den) + fd.num * (D / fd.den)) / D);
}

// Fraction text for a non-negative magnitude below 1, or null when it is not
// a clean fraction. Ladder denominators (2^j, 3·2^j) are accepted far past 64
// because the ladder has no upper limit; other denominators only up to 64.
function fractionText(mag) {
  const f = toFraction(mag, 64);
  if (f.exact) return `${f.num}/${f.den}`;
  const g = toFraction(mag, LATTICE_MAX_DEN);
  if (g.exact && isLadderSubdivision(g.den)) return `${g.num}/${g.den}`;
  return null;
}

// Four significant digits: enough that 0.4999 never reads as a clean 0.5.
function decimalText(mag) {
  return String(Number(mag.toPrecision(4)));
}

function signed(n) {
  return n < 0 ? `${MINUS}${-n}` : String(n);
}

/**
 * Display form of a position: "beat 3", "beat 2 − 1/4", "beat 2 + 1/3".
 * The beat is the nearest integer beat, ties to the later one (1.5 reads
 * "beat 2 − 1/2"). The default numbering follows the spec's own example,
 * where position 1.75 reads "beat 2 − 1/4" (the beat number is the integer
 * position); `oneBased: true` adds one, so position 0 reads "beat 1".
 * @param {number} pos
 * @param {{ oneBased?: boolean }} [opts]
 */
export function formatPosition(pos, { oneBased = false } = {}) {
  if (!Number.isFinite(pos)) return 'beat ?';
  const p = canonicalPos(pos);
  const beat = Math.floor(p + 0.5);
  const off = canonicalPos(p - beat);
  const label = `beat ${signed(beat + (oneBased ? 1 : 0))}`;
  if (Math.abs(off) < POS_EPSILON) return label;
  const mag = Math.abs(off);
  const text = fractionText(mag) ?? decimalText(mag);
  return `${label} ${off < 0 ? MINUS : '+'} ${text}`;
}

/**
 * The beat-zoom readout of an offset from a beat: as a fraction, in beats and
 * in milliseconds. An offset that is not a clean fraction (free Alt-drag)
 * shows its nearest 1/64 fraction marked "≈".
 * @param {number} offsetBeats
 * @param {number} periodMs length of the beat in milliseconds
 * @returns {{ fraction: string, beats: string, ms: string }}
 */
export function formatReadout(offsetBeats, periodMs) {
  const x = Number(offsetBeats);
  const haveMs = Number.isFinite(periodMs);
  if (!Number.isFinite(x) || Math.abs(x) < POS_EPSILON) {
    return { fraction: '0', beats: '0.000', ms: haveMs ? '0.0 ms' : '' };
  }
  const sign = x < 0 ? MINUS : '+';
  const mag = Math.abs(x);
  let fraction;
  const clean = fractionText(mag);
  if (clean) {
    fraction = `${sign}${clean}`;
  } else {
    // The nearest 1/64 reads better than a best approximation such as 7/57.
    const n64 = Math.round(mag * 64);
    const g = gcd(n64, 64);
    const num = n64 / g, den = 64 / g;
    fraction = `≈${sign}${num === 0 ? 0 : den === 1 ? num : `${num}/${den}`}`;
  }
  // An offset of a whole number of beats or more reads as a mixed number.
  if (clean && mag >= 1) {
    const whole = Math.floor(mag + 1e-9);
    const rest = canonicalPos(mag - whole);
    const restText = rest < POS_EPSILON ? '' : ` ${fractionText(rest)}`;
    fraction = `${sign}${whole}${restText}`;
  }
  const ms = haveMs ? `${sign}${(mag * periodMs).toFixed(1)} ms` : '';
  return { fraction, beats: `${sign}${mag.toFixed(3)}`, ms };
}

const NUM = '(\\d+(?:\\.\\d*)?|\\.\\d+)';
const RE_MS = new RegExp(`^([+-])?\\s*${NUM}\\s*ms$`, 'i');
const RE_FRAC = /^([+-])?\s*(?:(\d+)\s+)?(\d+)\s*\/\s*(\d+)$/;
const RE_DEC = new RegExp(`^([+-])?\\s*${NUM}\\s*(?:b|beats?)?$`, 'i');

/**
 * Parse the beat-zoom numeric field.
 * Accepts a fraction (`+1/3`, `-3/16`, `1/4`, `1 1/2`), a decimal in beats
 * (`0.25`, `-.5`, `0.5 beats`) or milliseconds (`120ms`, `-35 ms`, `12.5ms`).
 * U+2212 and en dashes count as minus signs, since the display emits them.
 * @param {string} text
 * @param {{ periodMs?: number }} [opts] beat length, needed for milliseconds
 * @returns {{ beats: number, kind: 'fraction'|'decimal'|'ms', num?: number, den?: number } | { error: string }}
 */
export function parseOffset(text, { periodMs } = {}) {
  const s = String(text ?? '').trim().replace(/[−–]/g, '-');
  if (!s) return { error: 'empty' };
  let m = RE_MS.exec(s);
  if (m) {
    if (!(periodMs > 0)) return { error: 'milliseconds need the beat length' };
    const sg = m[1] === '-' ? -1 : 1;
    return { beats: (sg * parseFloat(m[2])) / periodMs, kind: 'ms' };
  }
  m = RE_FRAC.exec(s);
  if (m) {
    const sg = m[1] === '-' ? -1 : 1;
    const whole = m[2] ? parseInt(m[2], 10) : 0;
    const n = parseInt(m[3], 10), d = parseInt(m[4], 10);
    if (d === 0) return { error: 'division by zero' };
    const num = sg * (whole * d + n);
    return { beats: num / d, kind: 'fraction', num, den: d };
  }
  m = RE_DEC.exec(s);
  if (m) {
    const sg = m[1] === '-' ? -1 : 1;
    const v = sg * parseFloat(m[2]);
    return { beats: v === 0 ? 0 : v, kind: 'decimal' };
  }
  return { error: `not a fraction, beat or ms value: ${s}` };
}

/** Text for a step length: "1 beat", "4 beats", "1/4 beat", plus " triplet". */
export function stepLabel(step, triplet = false) {
  let base;
  if (Number.isInteger(step)) base = `${step} beat${step === 1 ? '' : 's'}`;
  else {
    const f = toFraction(step, LATTICE_MAX_DEN);
    base = f.exact ? `${f.den === 1 ? f.num : `${f.num}/${f.den}`} beat` : `${decimalText(step)} beat`;
  }
  return triplet ? `${base} triplet` : base;
}

/** Entries of the step-size selector. `[` and `]` halve and double past these;
 *  T toggles triplets (×2/3) on any of them. */
export const stepOptions = Object.freeze([4, 2, 1, 1 / 2, 1 / 4, 1 / 8, 1 / 16, 1 / 32]
  .map((beats) => Object.freeze({ beats, label: stepLabel(beats) })));
