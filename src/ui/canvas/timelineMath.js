// Pure geometry for the shared timeline view (src/ui/canvas/timeline.js):
// x <-> time <-> beat mapping, zoom about a point, clamping, line decimation,
// label strides, sticky section chips and hit tests. No DOM, so node --test
// covers every number the view draws or reports.
//
// Units: x is CSS pixels from the left edge of the timeline canvas, t is song
// seconds, pos is beats on a BeatGrid (core/grid.js). The view is the half-open
// span [t0, t1) laid across `w` pixels.

import { canonicalPos } from '../../core/grid.js';

/** Deepest zoom: one sample spans this many pixels (samples per pixel 0.1), so
 *  the sample line is drawn with room to see individual samples. */
export const MAX_PX_PER_SAMPLE = 10;

/** Plain beat lines closer than this are skipped (downbeats are always kept). */
export const MIN_BEAT_PX = 2;

/** Subdivision lines are drawn only when they are at least this far apart. */
export const MIN_SUB_PX = 3;

/** Wheel: one pixel of deltaY scales the span by exp(WHEEL_ZOOM_K). A 100 px
 *  notch is ×1.28, so whole song (249 s) to one beat is about 23 notches. */
export const WHEEL_ZOOM_K = 0.0025;

export function timeToX(t, t0, t1, w) {
  return ((t - t0) / (t1 - t0)) * w;
}

export function xToTime(x, t0, t1, w) {
  return t0 + (x / w) * (t1 - t0);
}

/** Shortest span the view zooms to at this width and sample rate. */
export function minSpanFor(width, sampleRate = 44100) {
  return Math.max(1, width) / MAX_PX_PER_SAMPLE / (sampleRate > 0 ? sampleRate : 44100);
}

/**
 * Scale the span by `factor` keeping `anchorT` at the same fraction of the
 * width (wheel zoom about the mouse). The span is clamped to [minSpan, maxSpan].
 * @returns {{ t0: number, t1: number }}
 */
export function zoomAbout(t0, t1, factor, anchorT, minSpan = 0, maxSpan = Infinity) {
  const span = t1 - t0;
  const next = Math.min(maxSpan, Math.max(minSpan, span * factor));
  const frac = (anchorT - t0) / span;
  const n0 = anchorT - frac * next;
  return { t0: n0, t1: n0 + next };
}

/**
 * Shift [t0, t1) into [lo, hi] without changing its span. A span wider than
 * the bounds is centered on them.
 * @returns {{ t0: number, t1: number }}
 */
export function clampToBounds(t0, t1, lo, hi) {
  const span = t1 - t0;
  if (span >= hi - lo) {
    const c = (lo + hi) / 2;
    return { t0: c - span / 2, t1: c + span / 2 };
  }
  if (t0 < lo) return { t0: lo, t1: lo + span };
  if (t1 > hi) return { t0: hi - span, t1: hi };
  return { t0, t1 };
}

/** Bounds a user may pan and zoom within: the song plus one beat of pickup
 *  before beat 0 and after the last beat, padded by 2%. */
export function viewBounds(duration, grid) {
  let lo = 0, hi = duration > 0 ? duration : 0;
  if (grid) {
    lo = Math.min(lo, grid.timeAt(-1));
    hi = Math.max(hi, grid.timeAt(grid.lastPos + 1));
  }
  if (!(hi > lo)) hi = lo + 1;
  const pad = (hi - lo) * 0.02;
  return { lo: lo - pad, hi: hi + pad };
}

/** The whole-song range: from the earlier of 0 and beat 0 to the end of the audio. */
export function wholeRange(duration, grid) {
  let t0 = 0, t1 = duration > 0 ? duration : 0;
  if (grid) {
    t0 = Math.min(t0, grid.times[0]);
    t1 = Math.max(t1, grid.times[grid.times.length - 1]);
  }
  if (!(t1 > t0)) t1 = t0 + 1;
  return { t0, t1 };
}

/** First index with a[i] >= v (a ascending). */
export function lowerBound(a, v, lo = 0, hi = a.length) {
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (a[m] < v) lo = m + 1; else hi = m;
  }
  return lo;
}

/** First index with a[i] > v (a ascending). */
export function upperBound(a, v, lo = 0, hi = a.length) {
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (a[m] <= v) lo = m + 1; else hi = m;
  }
  return lo;
}

/**
 * Integer beats whose timestamps fall inside [t0, t1]. Only real beats are
 * returned (0..lastPos): extrapolated positions before beat 0 or after the
 * last beat are never drawn as lines. Empty when first > last.
 * @param {Float64Array} times grid.times
 * @returns {{ first: number, last: number }}
 */
export function visibleBeats(times, t0, t1) {
  return { first: lowerBound(times, t0), last: upperBound(times, t1) - 1 };
}

/** Smallest power-of-two stride s with s × pxPerUnit ≥ minPx (bar-number thinning). */
export function labelStride(pxPerUnit, minPx) {
  if (!(pxPerUnit > 0)) return Infinity;
  let s = 1;
  while (s * pxPerUnit < minPx && s < 1 << 30) s *= 2;
  return s;
}

/**
 * The subdivision lines of beat interval [k, k+1) that lie on screen: indices
 * i in [i0, i1] (1..n-1) of the lines at k + i/n, given the interval's pixel
 * edges. Empty (i0 > i1) when the lines would be closer than minPx, so the
 * work is bounded by pixels, never by n: subdivision 3072 costs nothing when
 * it cannot be seen.
 * @returns {{ i0: number, i1: number, step: number }}
 */
export function subLineRange(xa, xb, n, w, minPx = MIN_SUB_PX) {
  const step = (xb - xa) / n;
  if (!(n >= 2) || !(step >= minPx)) return { i0: 1, i1: 0, step };
  const i0 = Math.max(1, Math.ceil((0 - xa) / step));
  const i1 = Math.min(n - 1, Math.floor((w - xa) / step));
  return { i0, i1, step };
}

/**
 * Which subdivision lines to draw when they are `step` px apart: every k-th
 * line (k = 1 draws all), or 0 for none. Lines too dense to see thin out
 * instead of vanishing all at once, so 1/384 in a beat zoom still shows a
 * lattice. k is preferably a divisor of n, so the lines drawn are a coarser
 * lattice of real fractions (1/384 thinned by 2 is the 1/192 lattice); when no
 * divisor is close (n prime-ish), every kmin-th line is drawn, which leaves a
 * shorter last gap before the beat, but only when there are enough lines per
 * beat (≥ 8) for that gap not to read as a pattern. A k that leaves no line
 * inside the beat returns 0.
 * @param {number} n subdivision (lines at i/n of a beat)
 * @param {number} step px between adjacent lines (narrowest visible beat / n)
 */
export function subStride(n, step, minPx = MIN_SUB_PX) {
  if (!(n >= 2) || !(step > 0)) return 0;
  if (step >= minPx) return 1;
  const kmin = Math.ceil(minPx / step);
  if (kmin >= n) return 0;
  const lim = Math.min(n - 1, 2 * kmin);
  for (let d = kmin; d <= lim; d++) if (n % d === 0) return d;
  return n / kmin >= 8 ? kmin : 0;
}

/** Steps between the closest pair of "major" subdivision lines (the half
 *  beat and the thirds, drawn stronger so 3/8 reads against 1/2), counting
 *  the beat lines themselves; Infinity when n has none. */
export function majorGap(n) {
  if (n % 6 === 0) return n / 6;
  if (n % 3 === 0) return n / 3;
  if (n % 2 === 0) return n / 2;
  return Infinity;
}

/** True for line i of n that is a major line (half beat or a third). */
export function isMajorSub(i, n) {
  return (2 * i) % n === 0 || (n % 3 === 0 && (3 * i) % n === 0);
}

/**
 * Rows of the view, top to bottom: header, wave, lanes. Lanes keep their
 * requested heights while they fit with the wave at its minimum; past that
 * they are scaled down together (cumulative rounding, so they tile exactly)
 * rather than laid out below the canvas where nobody can see or click them.
 * @param {number} H view height (CSS px)
 * @param {{ header: number, waveHeight: number|null, minWave: number }} o
 * @param {ArrayLike<number>} heights requested lane heights
 * @returns {{ header: {y,h}, wave: {y,h}, lanes: {y,h}[], laneBudget: number, overflow: number }}
 *   laneBudget: px the lanes may use with the wave at its minimum (or at
 *   waveHeight); overflow: requested px beyond it (> 0 means lanes were shrunk)
 */
export function layoutRows(H, { header, waveHeight = null, minWave = 48 }, heights) {
  const hd = Math.max(0, Math.min(header, H));
  const room = H - hd;
  let want = 0;
  for (let i = 0; i < heights.length; i++) want += Math.max(0, heights[i] || 0);
  const minW = waveHeight != null ? Math.max(0, Math.min(waveHeight, room)) : Math.max(0, Math.min(minWave, room));
  const laneBudget = Math.max(0, room - minW);
  const fit = Math.min(want, laneBudget);
  const waveH = waveHeight != null ? minW : Math.max(minW, room - fit);
  const k = want > laneBudget ? laneBudget / want : 1;
  const lanes = [];
  const top = hd + waveH;
  let cum = 0, y = top;
  for (let i = 0; i < heights.length; i++) {
    cum += Math.max(0, heights[i] || 0);
    const next = k === 1 ? top + cum : top + Math.round(cum * k);
    lanes.push({ y, h: next - y });
    y = next;
  }
  return { header: { y: 0, h: hd }, wave: { y: hd, h: waveH }, lanes, laneBudget, overflow: Math.max(0, want - laneBudget) };
}

/**
 * Nearest beat line to x within tolPx, or null. Beats are the grid's real
 * beats (0..lastPos). `map` supplies xToPos and posToX (the view).
 * @returns {{ index: number, pos: number, x: number, dx: number } | null}
 */
export function nearestBeat(grid, x, map, tolPx) {
  if (!grid) return null;
  const p = map.xToPos(x);
  if (!Number.isFinite(p)) return null;
  const last = grid.lastPos;
  const a = Math.min(last, Math.max(0, Math.floor(p)));
  const b = Math.min(last, a + 1);
  const xa = map.posToX(a), xb = map.posToX(b);
  const da = Math.abs(xa - x), db = Math.abs(xb - x);
  const [index, bx, dx] = db < da ? [b, xb, db] : [a, xa, da];
  return dx <= tolPx ? { index, pos: index, x: bx, dx } : null;
}

/**
 * Nearest subdivision line to x within tolPx, or null. The lattice is
 * k + i/n for every real beat interval; i = 0 is the beat itself (onBeat).
 * Each beat interval maps linearly to time, so tempo drift is respected: a
 * third of a long beat is wider than a third of a short one.
 *
 * stride/majors restrict the candidates to the lines the view DRAWS when it
 * thins a dense lattice (every stride-th i, plus the half beat and thirds
 * when majors): a mouse reports whole pixels, so at 1/3072 (0.3 px apart)
 * the nearest full-lattice point to a click on a drawn line is usually an
 * undrawn neighbour. The result is still in 1/n units. stride 1 = every line.
 * @returns {{ pos: number, beat: number, index: number, n: number, x: number, dx: number, onBeat: boolean } | null}
 */
export function nearestSubdivision(grid, x, n, map, tolPx, stride = 1, majors = false) {
  if (!grid || !(n >= 1)) return null;
  const p = map.xToPos(x);
  if (!Number.isFinite(p)) return null;
  const maxM = grid.lastPos * n;
  if (!(stride > 1)) {
    const m0 = Math.min(maxM, Math.max(0, Math.floor(p * n)));
    const m1 = Math.min(maxM, m0 + 1);
    const x0 = map.posToX(m0 / n), x1 = map.posToX(m1 / n);
    const d0 = Math.abs(x0 - x), d1 = Math.abs(x1 - x);
    const m = d1 < d0 ? m1 : m0;
    const dx = d1 < d0 ? d1 : d0;
    if (dx > tolPx) return null;
    return subHit(m, n, d1 < d0 ? x1 : x0, dx);
  }
  // Candidates: the drawn lines either side of p inside its beat, for the
  // stride lattice and (when drawn) the half-beat and third lattices. The
  // beat lines themselves (i = 0 and i = n) are always among them.
  const a = Math.min(grid.lastPos, Math.max(0, Math.floor(p)));
  const f = Math.min(n, Math.max(0, (p - a) * n));
  let best = -1, bx = 0, bd = Infinity;
  for (let c = 0; c < 3; c++) {
    let s = stride;
    if (c === 1) { if (!majors || n % 2) continue; s = n / 2; }
    if (c === 2) { if (!majors || n % 3) continue; s = n / 3; }
    const lo = Math.floor(f / s) * s;
    for (let j = 0; j < 2; j++) {
      const m = Math.min(maxM, a * n + Math.min(n, lo + j * s));
      if (m === best) continue;
      const xm = map.posToX(m / n), d = Math.abs(xm - x);
      if (d < bd) { bd = d; bx = xm; best = m; }
    }
  }
  if (best < 0 || bd > tolPx) return null;
  return subHit(best, n, bx, bd);
}

function subHit(m, n, x, dx) {
  const beat = Math.floor(m / n);
  const index = m - beat * n;
  return { pos: canonicalPos(m / n), beat, index, n, x, dx, onBeat: index === 0 };
}

/**
 * Sticky section chips along the top. Chip i is placed at its section's left
 * edge, or pinned to the view's left edge while its section is still on
 * screen, and pushed out by the section's right edge. A chip crowded by the
 * one before it slides right within its section, or is hidden when it cannot.
 * @param {ArrayLike<number>} startX section start in px
 * @param {ArrayLike<number>} endX section end in px
 * @param {ArrayLike<number>} widths chip width in px
 * @param {number} w view width
 * @param {Array<{ i: number, x: number, w: number }>} out reused; filled from 0
 * @returns {number} chips placed (out[0..count))
 */
export function layoutChips(startX, endX, widths, w, out, pad = 3, gap = 4) {
  let count = 0;
  let right = -Infinity;
  for (let i = 0; i < startX.length; i++) {
    const a = startX[i], b = endX[i], cw = widths[i];
    if (!(b > 0) || !(a < w)) continue;
    let x = Math.max(a, 0) + pad;
    if (x + cw + pad > b) x = Math.max(a + pad, b - cw - pad);
    if (x < right + gap) {
      // Crowded by the chip before: slide right inside its own section, or hide.
      x = right + gap;
      if (x + cw + pad > b) continue;
    }
    const slot = out[count] || (out[count] = { i: 0, x: 0, w: 0 });
    slot.i = i; slot.x = x; slot.w = cw;
    count++;
    right = x + cw;
  }
  return count;
}

/** Tick step in seconds (1-2-5 series) so labels sit at least minPx apart. */
export function niceTimeStep(span, w, minPx = 80) {
  const raw = (span * minPx) / Math.max(1, w);
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw - 1e-15) return m * p;
  return 10 * p;
}

/** Tick label for time t at a tick step: "1:05", "12.5 s", "0.125 s", "3.20 ms". */
export function formatTick(t, step) {
  if (step >= 1 && Math.abs(t) >= 60) {
    const s = Math.abs(t), m = Math.floor(s / 60);
    const sec = Math.round(s - m * 60);
    return `${t < 0 ? '-' : ''}${m}:${String(sec).padStart(2, '0')}`;
  }
  if (step < 0.001) return `${(t * 1000).toFixed(decimalsOf(step * 1000))} ms`;
  return `${t.toFixed(decimalsOf(step))} s`;
}

// Decimals needed to write the step exactly (0.025 → 3), so ticks never round.
function decimalsOf(step) {
  for (let d = 0; d < 9; d++) {
    const v = step * 10 ** d;
    if (Math.abs(v - Math.round(v)) < 1e-9 * Math.max(1, v)) return d;
  }
  return 9;
}

/** Exponential approach of cur toward target over dt with time constant tau
 *  (smooth wheel zoom: frame-rate independent). */
export function approach(cur, target, dt, tau) {
  if (!(tau > 0)) return target;
  return target + (cur - target) * Math.exp(-Math.max(0, dt) / tau);
}

/** Wheel delta in pixels, whatever the deltaMode (0 px, 1 lines, 2 pages). */
export function wheelPixels(delta, deltaMode, pageSize = 800) {
  return deltaMode === 1 ? delta * 16 : deltaMode === 2 ? delta * pageSize : delta;
}

/** Span factor for a vertical wheel delta in pixels (positive = zoom out). */
export function wheelZoomFactor(dyPx) {
  return Math.exp(dyPx * WHEEL_ZOOM_K);
}

/** Ease-out cubic. */
export function easeOut(u) {
  const v = 1 - Math.min(1, Math.max(0, u));
  return 1 - v * v * v;
}

/**
 * Interpolates between two ranges in (center, log span) space, so a zoom from
 * the whole song into one beat moves at a steady perceived rate.
 * @returns {{ t0: number, t1: number }}
 */
export function lerpRange(a, b, u) {
  const ca = (a.t0 + a.t1) / 2, cb = (b.t0 + b.t1) / 2;
  const la = Math.log(a.t1 - a.t0), lb = Math.log(b.t1 - b.t0);
  const span = Math.exp(la + (lb - la) * u);
  // The center follows the span's progress so a zoom keeps the target in view.
  const k = la === lb ? u : (Math.exp(la) - span) / (Math.exp(la) - Math.exp(lb));
  const c = ca + (cb - ca) * (Number.isFinite(k) ? k : u);
  return { t0: c - span / 2, t1: c + span / 2 };
}

/** Pixel x snapped so a line of lineWidth CSS px covers whole device pixels. */
export function crispX(x, lineWidth, dpr) {
  const dw = Math.max(1, Math.round(lineWidth * dpr));
  return (Math.round(x * dpr - (dw & 1 ? 0.5 : 0)) + (dw & 1 ? 0.5 : 0)) / dpr;
}

/** Line width in CSS px that is a whole number of device pixels (≥ 1). */
export function crispWidth(lineWidth, dpr) {
  return Math.max(1, Math.round(lineWidth * dpr)) / dpr;
}
