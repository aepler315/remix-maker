// Tap in: where a voice would come in, and taps turned into placements.

import { canonicalPos } from './grid.js';
import { isBarDownbeat } from '../audio/countIn.js';

/** Snap a project starts with: 1/64 of a beat (owner decision). 0 is off, 'step' the editor's step. */
export const DEFAULT_SNAP = 1 / 64;
export const SNAPS = Object.freeze([[0, 'Off'], [1 / 64, '1/64 beat'], [1 / 32, '1/32 beat'], [1 / 16, '1/16 beat'], [1 / 8, '1/8 beat'], [1 / 4, '1/4 beat'], [1 / 3, '1/3 beat'], [1 / 2, '1/2 beat'], [1, '1 beat'], ['step', 'Step']]);
export const validSnap = (v) => v === 'step' || (typeof v === 'number' && v >= 0 && v <= 16);

/** A press shorter than this is a tap, however short the syllable. */
const HOLD_S = 0.18;
const MIN_BARS = 2;
const LONG_BARS = 16;
const SPLIT_BARS = 8;

/**
 * Song positions where a vocal usually enters: the start of each section, and
 * every 8 bars inside one longer than 16. The opening section (the intro) and
 * a short last one (the outro) are left out when others remain, and so is
 * anything under two bars.
 * @returns {{ pos: number, section: number, label: string, bar: number }[]} in song order
 */
export function voiceSpots(sections, grid) {
  if (!grid) return [];
  const list = sections?.length ? sections : [{ label: 'Song', start_beat: 0, end_beat: grid.lastPos }];
  const meter = (pos) => Math.max(1, grid.barAt(pos)?.meter || 4);
  const bars = (s) => (s.end_beat - s.start_beat) / meter(s.start_beat);
  const all = list.map((s, i) => ({ s, i }));
  let use = all.filter(({ s, i }) => bars(s) >= MIN_BARS
    && !(i === 0 && list.length >= 3)
    && !(i === list.length - 1 && list.length >= 3 && bars(s) < 4));
  if (!use.length) use = all;
  const out = [];
  for (const { s, i } of use) {
    const n = bars(s), m = meter(s.start_beat);
    for (let b = 0; b === 0 || (n > LONG_BARS && n - b >= SPLIT_BARS); b += SPLIT_BARS) {
      out.push({ pos: canonicalPos(s.start_beat + b * m), section: i, label: s.label ?? String(i + 1), bar: b + 1 });
    }
  }
  return out;
}

/** The first empty spot at or after `after`, else the first empty one of the song, else null. */
export function nextSpot(spots, events, voice, after = 0) {
  const free = spots.filter((s, i) => {
    const end = spots[i + 1]?.pos ?? Infinity;
    return !events.some((e) => e.type === 'place' && e.voice === voice && e.pos >= s.pos - 1e-6 && e.pos < end - 1e-6);
  });
  return free.find((s) => s.pos >= after - 1e-6) ?? free[0] ?? null;
}

/** Beats of lead-in before a spot: whole bars, at least 1.8 seconds. */
export function leadBeats(grid, pos) {
  const m = Math.max(1, grid.barAt(pos)?.meter || 4);
  let n = m;
  while (grid.timeAt(pos) - grid.timeAt(pos - n) < 1.8 && n < 32) n += m;
  return n;
}

/** Click times from `from` up to (not including) `to`, in beats. */
export function leadClicks(grid, from, to) {
  const out = [];
  for (let k = Math.ceil(from - 1e-6); k < to - 1e-6; k++) out.push({ t: grid.timeAt(k), downbeat: isBarDownbeat(grid, k) });
  return out;
}

/**
 * Taps to place events. A tap lands the syllable's vowel where the key went
 * down. Holding longer than the syllable naturally lasts sustains it to the
 * release; a shorter press plays it at its natural length, so a quick tap
 * never squeezes a word.
 * @param {{ syllable: string, down: number, up: number, natural: number }[]} taps song seconds
 */
export function tapEvents(taps, { grid, voice, snap = DEFAULT_SNAP, end = Infinity }) {
  const unit = typeof snap === 'number' && snap > 0 ? snap : 0;
  const at = (t) => { const p = grid.posAt(t); return canonicalPos(unit ? Math.round(p / unit) * unit : p); };
  const least = unit || DEFAULT_SNAP;
  const out = [];
  for (const tap of taps) {
    const prev = out[out.length - 1];
    let pos = Math.max(0, at(tap.down));
    if (prev && pos < prev.pos + least - 1e-9) pos = canonicalPos(prev.pos + least);
    if (pos >= end) break;
    const ev = { type: 'place', voice, pos, syllable: tap.syllable };
    if (tap.up - tap.down > Math.max(HOLD_S, tap.natural)) ev.len = Math.max(least, canonicalPos(at(tap.up) - pos));
    if (prev?.len && prev.pos + prev.len > pos) prev.len = canonicalPos(pos - prev.pos);
    out.push(ev);
  }
  return out;
}

/** Sections that repeat section `i` (same family) and hold nothing yet. */
export function emptyRepeats(sections, events, i) {
  const root = (k) => { let r = k; for (let n = 0; n < 64 && Number.isInteger(sections[r]?.repeat_of); n++) r = sections[r].repeat_of; return r; };
  return sections.map((s, k) => k).filter((k) => k !== i && root(k) === root(i)
    && !events.some((e) => e.pos >= sections[k].start_beat - 1e-6 && e.pos < sections[k].end_beat - 1e-6));
}
