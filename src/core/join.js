// Joined chunks (owner decision 2026-12-23): dropping a placement on another
// of its voice joins them. They then sound without a gap, move together, and
// share a seam that can be dragged.
//
// The later one carries `join`: its distance in beats from the one before.
// It counts only while a placement sits exactly there with nothing between,
// so an edit that knows nothing about joins breaks one instead of stretching
// a chunk over whatever came between. The earlier chunk is fitted to end at
// the seam (renderPlan), whatever its own length.

import { canonicalPos } from './grid.js';
import { holdBeats, putEvent, removeEvent } from './project.js';

const EPS = 1e-6;
/** Joints land on this lattice, fine enough that a fresh joint does not audibly stretch anything. */
const FINE = 1 / 64;

/** True when `ev` is joined to `prev`, the event right before it in its voice. */
export function isJoined(prev, ev) {
  return prev?.type === 'place' && ev?.type === 'place' && ev.join > 0 && Math.abs(ev.pos - prev.pos - ev.join) <= EPS;
}

const voiceOf = (project, voice) => project.events.filter((e) => e.voice === voice).sort((a, b) => a.pos - b.pos);

/** The placements joined to `ev`, itself included, in order. */
export function chainOf(project, ev) {
  const list = voiceOf(project, ev.voice);
  const i = list.findIndex((e) => Math.abs(e.pos - ev.pos) <= EPS);
  if (i < 0) return [ev];
  let a = i, b = i;
  while (isJoined(list[a - 1], list[a])) a--;
  while (isJoined(list[b], list[b + 1])) b++;
  return list.slice(a, b + 1);
}

/** Run an edit that moves joined chunks by different amounts, then set each joint to its new distance. */
export function keepJoins(project, voice, fn) {
  const list = voiceOf(project, voice);
  const pairs = list.map((e, i) => [list[i - 1], e]).filter(([p, e]) => isJoined(p, e));
  const r = fn();
  for (const [p, e] of pairs) if (e.pos > p.pos) e.join = canonicalPos(e.pos - p.pos);
  return r;
}

/**
 * Sizes of the placements before an edit, by voice and position: seconds of
 * lead-in and body, and how far the body is stretched. One that is only
 * squeezed by its neighbour counts at its natural length.
 */
export function sizesOf(plan) {
  const map = new Map();
  for (const e of plan || []) {
    if (e.missing) continue;
    const own = e.joined || e.lenEnd != null || e.holdEnd != null || e.lengthMode !== 'natural';
    map.set(e.key, { lead: e.leadIn, body: own ? e.bodyOut : e.naturalBody, stretch: own ? e.stretch : 1 });
  }
  return (ev) => map.get(`${ev.voice}@${ev.pos}`) ?? { lead: 0, body: 0.1, stretch: 1 };
}

function take(project, list) {
  for (const e of list) removeEvent(project, e.voice, e.pos);
}

/** Move `ev` and everything joined to it by `delta` beats, onto `voice`. @returns the moved event */
export function moveChain(project, ev, delta, voice = ev.voice) {
  const chain = chainOf(project, ev);
  take(project, chain);
  let out = null;
  for (const e of chain) {
    const { event } = putEvent(project, { ...e, voice, pos: canonicalPos(e.pos + delta) });
    if (e === ev) out = event;
  }
  return out;
}

/** Separate `ev` from the chunks on both sides. Stretched ones keep the length they had. */
export function unjoin(project, ev, { grid, sizeOf }) {
  const chain = chainOf(project, ev);
  const i = chain.indexOf(ev);
  const freeze = (e) => {
    const s = sizeOf(e);
    if (Math.abs(s.stretch - 1) > 0.02) { delete e.hold; e.len = canonicalPos(grid.posAt(grid.timeAt(e.pos) + s.body) - e.pos); }
  };
  if (i > 0) { freeze(chain[i - 1]); delete ev.join; }
  if (i >= 0 && i < chain.length - 1) { freeze(ev); delete chain[i + 1].join; }
}

/**
 * Join `ev` (with everything joined to it) to `target`, just before or after
 * it. The target stays where it is; chunks after the joint make room. One
 * that would end up under the group joins its end.
 * @param {{ grid: object, sizeOf: (ev: object) => object }} ctx sizeOf from sizesOf(plan)
 * @returns {object|null} the moved event, null when both are already one group
 */
export function joinChunks(project, ev, target, side, { grid, sizeOf }) {
  const moving = chainOf(project, ev), home = chainOf(project, target);
  if (moving.includes(target)) return null;
  const voice = target.voice;
  const at = home.indexOf(target) + (side === 'after' ? 1 : 0);
  const order = [...home.slice(0, at), ...moving, ...home.slice(at)];
  const size = new Map(order.map((e) => [e, sizeOf(e)]));
  const near = [moving, home];
  // Two chunks that were joined to each other keep their distance.
  const kept = (a, b) => near.some((c) => c.indexOf(b) > 0 && c[c.indexOf(b) - 1] === a);
  const fine = (p) => canonicalPos(Math.round(p / FINE) * FINE);
  const after = (a, pa, b) => (kept(a, b) ? canonicalPos(pa + b.join)
    : Math.max(canonicalPos(pa + FINE), fine(grid.posAt(grid.timeAt(pa) + size.get(a).body + size.get(b).lead))));
  const before = (a, b, pb) => (kept(a, b) ? canonicalPos(pb - b.join)
    : Math.min(canonicalPos(pb - FINE), fine(grid.posAt(grid.timeAt(pb) - size.get(b).lead - size.get(a).body))));

  let start = home[0].pos;
  if (at === 0) {
    for (let i = moving.length - 1; i >= 0; i--) start = before(order[i], order[i + 1], start);
    // Not over the chunk before it, nor before the song.
    const prev = voiceOf(project, voice).filter((e) => !order.includes(e) && e.pos < home[0].pos - EPS).at(-1);
    const end = !prev ? 0 : prev.type !== 'place' ? prev.pos + FINE
      : grid.posAt(grid.timeAt(prev.pos) + sizeOf(prev).body + size.get(order[0]).lead);
    start = canonicalPos(Math.max(start, Math.min(home[0].pos, end)));
  }

  let pos;
  for (;;) {
    pos = [start];
    for (let i = 1; i < order.length; i++) pos.push(after(order[i - 1], pos[i - 1], order[i]));
    const last = order[order.length - 1], tail = pos[pos.length - 1];
    const room = grid.timeAt(tail) + size.get(last).body * 0.75;
    const under = voiceOf(project, voice).find((e) => e.type === 'place' && !order.includes(e) && e.pos > start - EPS
      && (e.pos <= tail + EPS || grid.timeAt(e.pos) - sizeOf(e).lead < room));
    if (!under) break;
    const more = chainOf(project, under);
    for (const e of more) size.set(e, sizeOf(e));
    near.push(more);
    order.push(...more);
  }

  const tail = pos[pos.length - 1];
  for (const e of voiceOf(project, voice)) if (e.type === 'rest' && e.pos > start - EPS && e.pos < tail + EPS) removeEvent(project, voice, e.pos);
  take(project, order);
  let out = null;
  order.forEach((e, i) => {
    const n = { ...e, voice, pos: pos[i] };
    delete n.join;
    if (i > 0) n.join = canonicalPos(pos[i] - pos[i - 1]);
    if (i < order.length - 1) { delete n.len; delete n.hold; }
    const { event } = putEvent(project, n);
    if (e === ev) out = event;
  });
  return out;
}

/** Room for the seam in front of `ev`: { min, max } beats, or null when it has none. */
export function seamRange(project, ev) {
  const list = voiceOf(project, ev.voice);
  const i = list.findIndex((e) => Math.abs(e.pos - ev.pos) <= EPS);
  if (!isJoined(list[i - 1], list[i])) return null;
  return { min: canonicalPos(list[i - 1].pos + FINE), max: list[i + 1] ? canonicalPos(list[i + 1].pos - FINE) : Infinity };
}

/** Move the seam in front of `ev`. Every other seam stays where it is. @returns the event */
export function moveSeam(project, ev, pos) {
  const r = seamRange(project, ev);
  if (!r) return ev;
  keepJoins(project, ev.voice, () => { ev.pos = canonicalPos(Math.min(r.max, Math.max(r.min, pos))); });
  return ev;
}

/**
 * Break a placed run of syllables into one placement per syllable, joined and
 * sounding at the same times.
 * @param {object[]} syllables the run's syllables (slices.syllablesIn)
 * @returns {number} how many placements it became
 */
export function splitRun(project, ev, entry, syllables, grid) {
  const anchor = entry.sliceStart + entry.leadIn;
  const rate = entry.naturalBody > 0 ? entry.bodyOut / entry.naturalBody : 1;
  const parts = [];
  for (const s of syllables) {
    const from = Math.max(s.start, entry.sliceStart), to = Math.min(s.end, entry.sliceEnd);
    if (to - from < 0.01) continue;
    const a = Math.min(to, Math.max(from, s.anchor ?? from));
    const pos = parts.length ? canonicalPos(grid.posAt(entry.anchorTime + (a - anchor) * rate)) : ev.pos;
    if (parts.length && pos <= parts[parts.length - 1].pos + EPS) continue;
    parts.push({ s, from, to, pos });
  }
  if (parts.length < 2) return 1;
  const list = voiceOf(project, ev.voice);
  const next = list[list.indexOf(ev) + 1];
  const joinedNext = isJoined(ev, next);
  const end = holdBeats(ev.len) || holdBeats(ev.hold);
  removeEvent(project, ev.voice, ev.pos);
  parts.forEach((p, i) => {
    const n = { ...ev, pos: p.pos, syllable: p.s.id };
    for (const k of ['len', 'hold', 'cut_in', 'cut_out']) delete n[k];
    if (p.from - p.s.start > 1e-4) n.cut_in = p.from - p.s.start;
    if (p.s.end - p.to > 1e-4) n.cut_out = p.s.end - p.to;
    if (i > 0) n.join = canonicalPos(p.pos - parts[i - 1].pos);
    else if (end && ev.pos + end <= parts[parts.length - 1].pos) n.len = end;
    if (i === parts.length - 1 && end && ev.pos + end > p.pos) n.len = canonicalPos(ev.pos + end - p.pos);
    putEvent(project, n);
  });
  if (joinedNext) next.join = canonicalPos(next.pos - parts[parts.length - 1].pos);
  return parts.length;
}
