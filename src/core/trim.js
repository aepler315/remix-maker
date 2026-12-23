// Q / W in the editor: cut a placed syllable at a point in song time.
//
// A cut removes audio from one placement only. `cut_in` and `cut_out` (seconds
// of the clip) come off the start and the end of its slice, and what is left
// keeps the place and the speed it had. The clip and other placements of the
// syllable do not change.

import { canonicalPos } from './grid.js';

/** Less than this is never left over, and a cut nearer an edge than 1 ms does nothing. */
export const MIN_KEEP_S = 0.01;
const EDGE_S = 0.001;

/** A valid cut in seconds, else 0. */
export function cutSeconds(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Where a placement's syllable begins and ends for navigation, in beats: its
 * position, and the end of its body. A body that runs into the next syllable
 * ends at that syllable's position, not at its lead-in.
 */
export function spanOf(entry, grid, nextPos = null) {
  if (entry.endReason === 'next' && nextPos != null) return { start: entry.pos, end: nextPos };
  const t = Math.min(entry.soundEnd, entry.anchorTime + entry.bodyOut);
  return { start: entry.pos, end: Math.max(entry.pos, canonicalPos(grid.posAt(t))) };
}

/**
 * Cut a placement at song time `t`.
 * @param {object} event the place event
 * @param {object} entry its plan entry
 * @param {number} t song seconds
 * @param {'start'|'end'} side the part that goes: before `t` or after it
 * @returns {{ event: object|null, message: string|null }} the new event (pos may differ)
 */
export function cutPlacement(event, entry, t, side, grid) {
  const no = (message) => ({ event: null, message });
  if (!entry || entry.missing) return no('This syllable has no audio to cut');
  if (t <= entry.audioStart + EDGE_S || t >= entry.soundEnd - EDGE_S) return no('The playhead is not inside the syllable');
  const rate = entry.naturalBody > 0 ? entry.renderBody / entry.naturalBody : 1;
  const anchorSrc = entry.sliceStart + entry.leadIn;
  const src = t < entry.anchorTime ? anchorSrc - (entry.anchorTime - t) : anchorSrc + (t - entry.anchorTime) / rate;
  const fill = entry.lengthMode === 'stretch' ? entry.fill : 1;
  // Anything not at natural speed needs its new length written down, or it would be refitted.
  const fixed = event.len != null || event.hold != null || entry.lengthMode === 'stretch' || Math.abs(rate - 1) > 1e-3;
  const lengthTo = (from, end) => canonicalPos(grid.posAt(from + (end - from) / fill) - grid.posAt(from));
  const out = { ...event };
  if (event.override) out.override = { ...event.override };
  if (side === 'end') {
    if (t - entry.anchorTime < MIN_KEEP_S) return no('Nothing would be left: the playhead is at the start of the syllable');
    out.cut_out = cutSeconds(event.cut_out) + (entry.sliceEnd - src);
    delete out.hold;
    delete out.len;
    if (fixed) out.len = lengthTo(entry.anchorTime, t);
    return { event: out, message: null };
  }
  const end = Math.min(entry.soundEnd, entry.anchorTime + entry.bodyOut);
  if (end - t < MIN_KEEP_S) return no('Nothing would be left: the playhead is at the end of the syllable');
  out.cut_in = cutSeconds(event.cut_in) + (src - entry.sliceStart);
  // Only the lead-in before the beat went: the syllable still lands where it did.
  if (t <= entry.anchorTime) return { event: out, message: null };
  out.pos = canonicalPos(grid.posAt(t));
  delete out.hold;
  delete out.len;
  if (fixed) out.len = lengthTo(t, end);
  return { event: out, message: null };
}
