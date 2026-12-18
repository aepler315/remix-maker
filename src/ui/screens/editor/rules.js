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
 * audio and how many still play the instant detuned preview, and how many
 * hit the engine's stretch cap (renderer.cappedFor: silent after a point).
 * @param {{ fitted: number, total: number, capped?: number }} all every placement of the plan
 * @param {{ fitted: number, total: number }} [vis] the ones in view
 * @returns {{ text: string, state: 'none'|'pending'|'done', title: string, capped: number }}
 */
export function fitStatus(all, vis = null) {
  if (!all || !all.total) return { text: '', state: 'none', title: '', capped: 0 };
  const pending = all.total - all.fitted;
  const capped = Math.max(0, Math.floor(all.capped || 0));
  let title = 'Placements play the instant (detuned) preview until their fitted render is ready. Hatched blocks are still fitting.';
  const cap = capped ? ` · ${capped} capped` : '';
  if (capped) title += ` ${capped} placement${capped === 1 ? ' is' : 's are'} longer than the engine will stretch: ${capped === 1 ? 'it goes' : 'they go'} silent before the end of the slot (the darkened end of the block).`;
  if (!pending) return { text: `Fitted ${all.total}/${all.total}${cap}`, state: 'done', title, capped };
  const inView = vis && vis.total ? ` · ${vis.total - vis.fitted} in view` : '';
  return { text: `Fitting ${all.fitted}/${all.total}${inView}${cap}`, state: 'pending', title, capped };
}

/**
 * The engine's limiting stretch for a capped entry, from renderer.cappedFor's
 * { audibleSec, wantSec, renderedSec, ratio }: ratio is the requested stretch
 * of the engine segment (want / segIn), and the segment rendered renderedSec
 * of the want, so the cap is ratio · rendered / want (want measured from the
 * segment start, which is audibleSec − renderedSec into the render).
 * @returns {number} NaN when it cannot be told
 */
export function capRatio(c) {
  if (!c) return NaN;
  const segStart = c.audibleSec - c.renderedSec;
  const want = c.wantSec - segStart;
  if (!(want > 0) || !Number.isFinite(c.ratio)) return NaN;
  return c.ratio * (c.renderedSec / want);
}

/** The cap badge: 'capped at Nx, silent after X s' (X from the entry's audio start), or '' when not capped. */
export function capBadge(c) {
  if (!c?.capped) return '';
  const r = capRatio(c);
  const n = Number.isFinite(r) ? (r >= 10 ? r.toFixed(0) : r.toFixed(1)) : '?';
  return `capped at ${n}x, silent after ${Number.isFinite(c.audibleSec) ? c.audibleSec.toFixed(2) : '?'} s`;
}

/**
 * The warnings to show for a placement: the editor's cap badge first, and
 * core's own 'capped at N×, …' line (warnings.js capWarning) dropped when the
 * badge is shown, so the cap is listed once.
 * @param {string} badge capBadge() result ('' when not capped)
 * @param {string[]} [warnings] entry.warnings
 * @returns {string[]}
 */
export function warningList(badge, warnings) {
  const ws = Array.isArray(warnings) ? warnings : [];
  if (!badge) return [...ws];
  return [badge, ...ws.filter((w) => !/^capped at\b/.test(String(w)))];
}

/**
 * The geometry of a recorded hold (H) on a placement's block, in song seconds.
 * The bar runs from the anchor to where the syllable actually goes silent
 * (soundEnd, else audioEnd): a hold shorter than the natural Stretch body
 * keeps the natural length, so the sound runs past the recorded hold, and a
 * hard rest still cuts it. holdEnd (beats) is only the recorded hold: tHold
 * marks it.
 * @param {object} entry plan entry
 * @param {{ timeAt: (pos: number) => number }} grid
 * @returns {{ tStart: number, tEnd: number, tHold: number, past: boolean }|null}
 *   past: the sound runs on past the recorded hold
 */
export function holdBar(entry, grid) {
  if (!entry || entry.missing || entry.holdEnd == null || !grid) return null;
  const tHold = grid.timeAt(entry.holdEnd);
  const tEnd = entry.soundEnd ?? (entry.truncateAt != null && entry.truncateAt < entry.audioEnd ? entry.truncateAt : entry.audioEnd);
  if (!Number.isFinite(tHold) || !Number.isFinite(tEnd)) return null;
  return { tStart: entry.anchorTime, tEnd, tHold, past: tEnd > tHold + 1e-3 };
}

/**
 * The inspector's hold line for a held placement, or '' without a hold.
 * @param {{ pos: number, hold?: number }} event
 * @param {object|null} entry its plan entry
 * @param {{ timeAt: (pos: number) => number }|null} grid
 * @param {(pos: number) => string} fmtPos
 */
export function holdText(event, entry, grid, fmtPos) {
  const h = Number(event?.hold);
  if (!(h > 0)) return '';
  const n = String(Math.round(h * 1000) / 1000);
  const beats = `${n} beat${Math.abs(h - 1) < 1e-9 ? '' : 's'}, to ${fmtPos(event.pos + h)}`;
  const bar = entry && grid ? holdBar(entry, grid) : null;
  if (!bar) return beats;
  if (entry.endReason === 'hard-rest' && bar.tEnd < bar.tHold - 1e-3) return `${beats}, cut by a hard rest`;
  if (bar.past) return `${beats}, sounds on: the natural length is longer`;
  return beats;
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

/**
 * The small tag a transposed block shows (and the inspector's tick value):
 * '+2', '−1' (U+2212), '' for 0. Cached per value, so a redraw allocates
 * nothing per block.
 * @param {number} st whole semitones
 * @returns {string}
 */
export function tickTag(st) {
  const n = Math.round(+st || 0);
  if (!n) return '';
  let s = TICK_TAGS.get(n);
  if (s === undefined) { s = `${n > 0 ? '+' : '−'}${Math.abs(n)}`; TICK_TAGS.set(n, s); }
  return s;
}
const TICK_TAGS = new Map();

/**
 * Add `delta` semitone ticks to the placement tick (`transpose_st`) of every
 * selected place event, inside one loop edit (one undo step). Rests and
 * missing events are skipped; each tick is clamped by `clamp` (core
 * transposeSt: ±24) and 0 removes the field.
 * @param {object} project mutated in place (call from state.edit)
 * @param {Array<{voice: number, pos: number}>} sels the selection, one or many
 * @param {number} delta +1 / −1
 * @param {(v: number) => number} clamp core/project.js transposeSt
 * @param {(project: object, voice: number, pos: number) => object|null} find core/project.js findEvent
 * @returns {Array<{ voice: number, pos: number, from: number, to: number }>} the placements changed
 */
export function applyTicks(project, sels, delta, clamp, find) {
  const out = [];
  for (const s of sels || []) {
    const e = s ? find(project, s.voice, s.pos) : null;
    if (!e || e.type !== 'place') continue;
    const from = clamp(e.transpose_st);
    const to = clamp(from + delta);
    if (to === from) continue;
    if (to) e.transpose_st = to; else delete e.transpose_st;
    out.push({ voice: e.voice, pos: e.pos, from, to });
  }
  return out;
}

/**
 * The syllable-default tick request for a selected placement (Alt+Shift+↑/↓
 * and the inspector's syl ▼/▲): which clip syllable to change and to what.
 * The default (clip json syllables[i].transpose_st) applies to every
 * placement of the syllable; state.setSyllableTranspose makes it one undo step.
 * @param {object|null} event the selected event
 * @param {object|null} syl its clip syllable (state.syllableById)
 * @param {string|null} clipId the clip holding it (core clipIdOf)
 * @param {number} delta +1 / −1
 * @param {(v: number) => number} clamp core/project.js transposeSt
 * @returns {{ clipId: string, syllableId: string, from: number, to: number }|null}
 *   null for a rest, a missing syllable or a default already at its limit
 */
export function syllableTickRequest(event, syl, clipId, delta, clamp) {
  if (!event || event.type !== 'place' || !syl || !clipId) return null;
  const from = clamp(syl.transpose_st);
  const to = clamp(from + delta);
  return to === from ? null : { clipId, syllableId: event.syllable, from, to };
}
