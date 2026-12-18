// Pure rules the editor screen applies to positions, numbers and labels.
// No DOM, so node:test covers them directly (test/ui/editor-rules.test.js).

import { canonicalPos } from '../../../core/grid.js';

/**
 * The last position the editor lets the cursor reach: the song's end (its
 * duration on the grid), or the last grid beat when the duration is unknown.
 * @param {{ posAt: (t: number) => number, lastPos: number }|null} grid
 * @param {number} [durationS]
 * @returns {number} beats (Infinity without a grid)
 */
export function songEndPos(grid, durationS) {
  if (!grid) return Infinity;
  if (Number.isFinite(durationS) && durationS > 0) {
    const p = grid.posAt(durationS);
    if (Number.isFinite(p)) return Math.max(0, p);
  }
  return Number.isFinite(grid.lastPos) ? Math.max(0, grid.lastPos) : Infinity;
}

/**
 * A cursor position kept inside the song: [0, endPos]. Non-finite input is
 * returned as is (the loop rejects it).
 */
export function clampCursor(pos, endPos = Infinity) {
  if (!Number.isFinite(pos)) return pos;
  const hi = Number.isFinite(endPos) ? endPos : Infinity;
  return canonicalPos(Math.max(0, Math.min(hi, pos)));
}

/**
 * Where the beat-zoom offset field moves the cursor: zoomK + beats, clamped
 * to the song. `clamped` says which edge stopped it ('start' | 'end' | null).
 * @returns {{ pos: number, clamped: 'start'|'end'|null }|{ error: string }}
 */
export function offsetTarget(zoomK, beats, endPos = Infinity) {
  const want = zoomK + beats;
  if (!Number.isFinite(want)) return { error: 'not a usable offset' };
  if (want < 0) return { pos: 0, clamped: 'start' };
  if (Number.isFinite(endPos) && want > endPos) return { pos: clampCursor(endPos, endPos), clamped: 'end' };
  return { pos: canonicalPos(want), clamped: null };
}

/**
 * A number field's value clamped to [min, max]: null for an empty or
 * unreadable entry (the override is cleared), else a finite number.
 * @param {string|number} raw
 * @param {number} [min]
 * @param {number} [max]
 * @returns {number|null}
 */
export function clampNumber(raw, min = -Infinity, max = Infinity) {
  if (raw === '' || raw == null) return null;
  const v = typeof raw === 'number' ? raw : Number(String(raw).trim().replace(/^[−–]/, '-'));
  if (!Number.isFinite(v)) return null;
  const lo = Number.isFinite(Number(min)) && min !== '' ? Number(min) : -Infinity;
  const hi = Number.isFinite(Number(max)) && max !== '' ? Number(max) : Infinity;
  return Math.max(lo, Math.min(hi, v));
}

/**
 * The syllable each clip last placed in a list of events (the latest place
 * event by position, then by voice): what lastUsed becomes after a rhythm
 * copy, so R repeats the last syllable the copy placed.
 * @param {object[]} events
 * @param {(sid: string) => string|null} clipOf syllable id -> clip id
 * @returns {Record<string, string>}
 */
export function lastPlacedByClip(events, clipOf) {
  const best = new Map();
  for (const e of events || []) {
    if (!e || e.type !== 'place' || !e.syllable) continue;
    const clip = clipOf(e.syllable);
    if (!clip) continue;
    const b = best.get(clip);
    if (!b || e.pos > b.pos + 1e-9 || (Math.abs(e.pos - b.pos) <= 1e-9 && e.voice > b.voice)) best.set(clip, e);
  }
  const out = {};
  for (const [clip, e] of best) out[clip] = e.syllable;
  return out;
}

/**
 * Where a block's label goes (spec "Look": labels stay readable).
 * The lane-number chip covers [0, inset) at the lane's top; a block anchored
 * under it moves its label below the chip when the lane is tall enough,
 * rather than losing it. A label too wide for its room is drawn in a smaller
 * font, then as its first letter.
 * @param {{ xa: number, x1: number, inset: number, y: number, hh: number, w: number, chipBottom?: number }} o
 *   xa anchor x, x1 block end x, y/hh the block's top and height, w the label width at the full font,
 *   chipBottom the y where the lane chip ends.
 * @returns {{ x: number, y: number, fit: 'full'|'small'|'initial'|'none' }}
 */
export function labelPlacement({ xa, x1, inset, y, hh, w, chipBottom = -Infinity }) {
  const mid = y + hh / 2 + 0.5;
  let x = Math.max(xa + 4, inset + 2);
  let ly = mid;
  let room = x1 - x - 3;
  if (x > xa + 4 && room < w) {
    // Under the chip: the label fits better from the anchor, below the chip.
    const below = Math.max(mid, chipBottom + 7);
    if (below + 5 <= y + hh) {
      const r2 = x1 - (xa + 4) - 3;
      if (r2 > room) { x = xa + 4; ly = below; room = r2; }
    }
  }
  if (room <= 6) return { x, y: ly, fit: 'none' };
  if (w <= room) return { x, y: ly, fit: 'full' };
  if (w * SMALL_LABEL <= room) return { x, y: ly, fit: 'small' };
  return { x, y: ly, fit: room > 9 ? 'initial' : 'none' };
}
/** Width ratio of the small block-label font to the full one (9 px vs 11 px). */
export const SMALL_LABEL = 9 / 11;

/**
 * The fitting status line: how many of the placements render as the fitted
 * audio and how many still play the instant detuned preview.
 * @param {{ fitted: number, total: number }} all every placement of the plan
 * @param {{ fitted: number, total: number }} [vis] the ones in view
 * @returns {{ text: string, state: 'none'|'pending'|'done', title: string }}
 */
export function fitStatus(all, vis = null) {
  if (!all || !all.total) return { text: '', state: 'none', title: '' };
  const pending = all.total - all.fitted;
  const title = 'Placements play the instant (detuned) preview until their fitted render is ready. Hatched blocks are still fitting.';
  if (!pending) return { text: `Fitted ${all.total}/${all.total}`, state: 'done', title };
  const inView = vis && vis.total ? ` · ${vis.total - vis.fitted} in view` : '';
  return { text: `Fitting ${all.fitted}/${all.total}${inView}`, state: 'pending', title };
}

/**
 * Whether the propagation chooser is offered for section k right now.
 * Offers come when the cursor arrives in an empty section that some other
 * earlier section could fill; a section the user dismissed stays quiet until
 * the cursor leaves it.
 * @param {{ k: number, empty: boolean, hasCandidates: boolean, dismissed: boolean }} o
 */
export function shouldOffer({ k, empty, hasCandidates, dismissed }) {
  return k >= 1 && empty && hasCandidates && !dismissed;
}
