// Count-in clicks for the grid screen's tap pass: the whole beats between
// `from` and the region's first beat that fall before the song starts
// (song time < 0, where the preview plays silence), each flagged as a bar
// downbeat or not.
//
// A beat inside the grid uses its own downbeat flag. A beat before the first
// grid beat (negative position, the usual count-in case) continues the bar
// pattern of the first full bar backwards: it is a downbeat when it lies a
// whole number of that bar's meters before the bar's start. So the accent
// lands on the real bar line, not on whichever beat the count-in begins with
// (a dragged region starts at a fractional position, so its count-in rarely
// begins on a bar line).

const EPS = 1e-6;

/**
 * Whether integer position k is a bar downbeat on the grid, extrapolating
 * the bar pattern outside the grid's beats.
 * @param {{ beats: Array<{downbeat: boolean}>, lastPos: number, bars: () => Array<{startPos: number, meter: number, pickup: boolean}> }} grid
 * @param {number} k
 */
export function isBarDownbeat(grid, k) {
  if (!Number.isInteger(k)) return false;
  const bars = typeof grid?.bars === 'function' ? grid.bars() : [];
  const hasFlags = !!grid?.beats?.some((b) => b.downbeat);
  if (hasFlags && k >= 0 && k <= grid.lastPos) return !!grid.beats[k].downbeat;
  if (!bars.length) return false;
  // Before the grid: the first full bar's pattern; after it: the last bar's.
  const ref = k < 0 ? (bars.find((b) => !b.pickup) || bars[0]) : bars[bars.length - 1];
  const m = Math.max(1, Math.round(ref.meter) || 1);
  return ((((k - ref.startPos) % m) + m) % m) === 0;
}

/**
 * The count-in clicks for a pass that starts at song time `from` with the
 * region's first beat at position `p0`.
 * @returns {Array<{t: number, downbeat: boolean}>}
 */
export function countInClicks(grid, from, p0) {
  const out = [];
  for (let k = Math.ceil(grid.posAt(from) - EPS); k < p0 - EPS; k++) {
    const t = grid.timeAt(k);
    if (t >= from - EPS && t < 0) out.push({ t, downbeat: isBarDownbeat(grid, k) });
  }
  return out;
}
