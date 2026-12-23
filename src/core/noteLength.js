// Note lengths of placed syllables, edited the way a tab editor does it:
// + makes a note one value faster (8th to 16th), - one value slower.
//
// A placement's explicit length is `len` (beats). Without one it runs to the
// next event in its voice, so its written length is that gap. Changing a
// length keeps the rhythm sequential inside the bar: events of the same voice
// that sit directly against the note move with its end. Other bars and other
// voices never move, and a gap the user left after a note stays a gap.
// A quarter note is one beat.

import { canonicalPos, sectionIndexAt, POS_EPSILON } from './grid.js';
import { addBeats } from './positions.js';
import { holdBeats } from './project.js';
import { chainOf, isJoined, keepJoins } from './join.js';

export const NOTE_MIN = 1 / 32;
export const NOTE_MAX = 6;
/** A longer gap with no explicit length is silence or a tail, not a written note value. */
const GAP_MAX = 4;
const EPS = POS_EPSILON;

const NAMES = new Map([[4, 'whole'], [2, 'half'], [1, 'quarter'], [1 / 2, '8th'], [1 / 4, '16th'], [1 / 8, '32nd'], [1 / 16, '64th'], [1 / 32, '128th']]);
const same = (a, b) => Math.abs(a - b) < 1e-6;

function kindOf(d) {
  for (const [v, name] of NAMES) {
    if (same(d, v)) return name;
    if (same(d, v * 1.5)) return `dotted ${name}`;
    if (same(d, (v * 2) / 3)) return `${name} triplet`;
  }
  return null;
}

/** '8th', 'dotted quarter', '16th triplet', or beats for anything else. */
export function noteName(d) {
  return kindOf(d) ?? `${Math.round(d * 1000) / 1000} beats`;
}

/** The compact form for the inspector: '1/8', '1/8.' dotted, '1/8T' triplet, '–' without a length. */
export function noteShort(d) {
  if (!(d > 0)) return '–';
  for (const v of NAMES.keys()) {
    const n = `1/${4 / v}`;
    if (same(d, v)) return n;
    if (same(d, v * 1.5)) return `${n}.`;
    if (same(d, (v * 2) / 3)) return `${n}T`;
  }
  return `${Math.round(d * 100) / 100}b`;
}

/**
 * The next note value: dir +1 is faster (half the length), -1 slower. Dotted
 * and triplet values keep their kind; an odd length goes to the nearest plain
 * value in that direction. Null past the shortest or longest.
 */
export function nextNoteLength(d, dir) {
  if (!(d > 0)) return null;
  const k = Math.log2(d);
  const v = kindOf(d) ? (dir > 0 ? d / 2 : d * 2) : 2 ** (dir > 0 ? Math.floor(k) : Math.ceil(k));
  return v < NOTE_MIN - 1e-9 || v > NOTE_MAX + 1e-9 ? null : v;
}

function around(project, ev) {
  const list = project.events.filter((e) => e.voice === ev.voice).sort((a, b) => a.pos - b.pos);
  const i = list.findIndex((e) => Math.abs(e.pos - ev.pos) <= EPS);
  return { later: list.slice(i + 1), next: list[i + 1] ?? null };
}

const sameSection = (sections, a, b) => !sections?.length || sectionIndexAt(sections, a) === sectionIndexAt(sections, b);

/** The written length of a placement in beats; `step` when nothing defines one (null to get null).
 * `sounds`: the beats it is heard for when it plays its natural length and rests after it. */
export function noteLength(project, ev, { sections = [], step = 1, sounds = null } = {}) {
  const { next } = around(project, ev);
  const gap = next ? next.pos - ev.pos : Infinity;
  if (isJoined(ev, next)) return gap;
  const own = holdBeats(ev.hold) || holdBeats(ev.len);
  if (own) return Math.min(own, gap);
  if (sounds > 0) return Math.min(sounds, gap);
  if (gap <= GAP_MAX + EPS && sameSection(sections, ev.pos, next.pos)) return gap;
  return step == null ? null : Math.min(step, gap);
}

/**
 * Give a placement the length L (mutates project events; call inside an
 * undoable edit). Refuses, changing nothing, when a longer note would push
 * anything over the bar line or run into the next bar's syllable.
 * @returns {{ ok: boolean, message: string|null, moved: number }}
 */
export function setNoteLength(project, ev, L, { grid, sections = [], step = 1, sounds = null }) {
  const cur = noteLength(project, ev, { sections, step, sounds });
  const { later, next } = around(project, ev);
  if (isJoined(ev, next)) {
    // The seam moves, and everything joined after it moves along.
    const chain = chainOf(project, ev);
    const rest = chain.slice(chain.indexOf(ev) + 1);
    const by = L - cur;
    const block = later[rest.length];
    if (by > 0 && block && block.pos <= rest[rest.length - 1].pos + by + EPS) return { ok: false, message: 'No room: the next one is in the way', moved: 0 };
    keepJoins(project, ev.voice, () => { for (const e of rest) e.pos = canonicalPos(e.pos + by); });
    return { ok: true, message: null, moved: rest.length };
  }
  const barEnd = grid.barAt(ev.pos).endPos;
  const movers = later.filter((e) => e.pos < barEnd - EPS);
  let shift = 0;
  if (next && L < cur && Math.abs(next.pos - ev.pos - cur) <= EPS) shift = L - cur;
  else if (next && ev.pos + L > next.pos + EPS) shift = ev.pos + L - next.pos;
  if (shift > 0) {
    if (!movers.length) return { ok: false, message: 'No room: the next bar starts with a syllable', moved: 0 };
    if (movers[movers.length - 1].pos + shift >= barEnd - EPS) return { ok: false, message: 'The bar is full: shorten or delete something in it first', moved: 0 };
  }
  if (shift !== 0) {
    const last = movers[movers.length - 1];
    const after = later[movers.length];
    // Pulled earlier, the bar's last syllable keeps its length instead of
    // stretching over the room this opened before the next bar.
    if (shift < 0 && last?.type === 'place' && after && !holdBeats(last.hold) && !holdBeats(last.len) && sameSection(sections, last.pos, after.pos)) {
      last.len = canonicalPos(after.pos - last.pos);
    }
    keepJoins(project, ev.voice, () => { for (const e of movers) e.pos = canonicalPos(addBeats(e.pos, shift)); });
  }
  delete ev.hold;
  ev.len = canonicalPos(L);
  return { ok: true, message: null, moved: shift !== 0 ? movers.length : 0 };
}
