// Section propagation: how a new section starts (spec "Section propagation").
//
//   blank   nothing; the loop continues from the current pointer
//   rhythm  the source section's positions, rests, repeats and holds, with the
//           syllables continuing from the pointer of the clip each source
//           syllable came from (a main line and its ad-libs each continue
//           through their own clip)
//   exact   the source section's positions and syllables
//
// Copies are ordinary events. Pitches are not copied: the render plan works a
// target out per position, so a copy follows its new section's chords or
// melody automatically. Overrides (manual pitch, length mode, fill) are
// copied with their events.
//
// Alignment is by bars (spec: "truncated or looped by whole bars"; bars come
// from the downbeat flags, so meters may mix). Each source event is stored as
// (bar k counted from the source's first downbeat, beats into that bar) and
// laid on target bar k counted from the target's first downbeat, so a 3/4 bar
// in either section never shifts what follows it. A first section that opens
// with pickup beats (beat 0 is often a pickup) still lands bar-for-bar on a
// later section cut on a downbeat. Pickup events (before the source's first
// downbeat) keep their place relative to the section start (ARCHITECTURE:
// the pattern is relative to the section start): when the source and target
// open with the same number of pickup beats, bar alignment does that and the
// pickups lead into the first pass only; when they differ, the whole pattern
// is laid out beat for beat from the target's start, as in the contract rule
// below, rather than dropping the pickups (acceptance journey: A opens with a
// 3-beat pickup and A′ on a downbeat, and Copy exactly lost "moth er fuck").
//
// Repeats (Copy rhythm) are detected per clip, like the loop's R, which
// repeats the active clip's last-used syllable on whatever voice is active:
// a source placement is a repeat when its syllable equals the previous
// placement of the same clip, on any voice.
//
// Holds (a place event's `hold`, owner decision "Hold wins") copy with their
// events in both modes; they are relative to the event, so they need no
// re-alignment. So do a placement's semitone ticks (`transpose_st`).
//
// When the target is shorter the pattern is cut at its end. When it is
// longer, pass p starts on target bar p × (source bar count), always a real
// downbeat. Section ends are rounded to the nearest beat, not to a bar, so a
// source can end part way through a bar: that bar still counts as a whole
// bar (nothing the user placed is lost), its missing beats stay empty in
// every pass, and a warning says so. An event past the end of a shorter
// target bar is dropped with a warning rather than spilling into the next.
// Grids with no downbeat flags, or a section with no downbeat in it, align
// on the anchors and loop every source length in beats (the contract rule).

import { BeatGrid, canonicalPos, POS_EPSILON } from './grid.js';
import { normalizeEvent, putEvent, removeEvent, clipIdOf } from './project.js';
import { chunkAt } from './slices.js';

const PRIMES = /[′″‴⁗'’"`]+$/u;

/** Section label without its primes, for matching repeats: "A′" → "A". */
export function baseLabel(label) {
  return String(label ?? '').trim().replace(PRIMES, '').trim().toUpperCase();
}

/** Whether a position lies in a section's [start_beat, end_beat). Unlike
 *  grid.sectionAt this does not clamp positions outside the song into the
 *  first or last section. */
export function inSection(pos, section) {
  return pos >= section.start_beat - POS_EPSILON && pos < section.end_beat - POS_EPSILON;
}

function voiceFilter(voices) {
  if (voices === 'all' || voices == null) return null;
  const v = Math.round(+voices);
  return Number.isFinite(v) ? v : null;
}

/** Events of a project inside a section, in the selected voices ('all' or one voice number). */
export function eventsInSection(project, section, voices = 'all') {
  const sel = voiceFilter(voices);
  const out = [];
  if (!section) return out;
  for (const e of project?.events || []) {
    if (sel !== null && e.voice !== sel) continue;
    if (inSection(e.pos, section)) out.push(e);
  }
  return out;
}

/**
 * The option to preselect when the view reaches section `toIndex`: Copy
 * exactly from the most recent earlier section with the same base letter
 * (A and A′), else Blank.
 * @param {Array<{label: string, start_beat: number, end_beat: number}>} sections
 * @param {number} toIndex
 * @param {{ project?: object }} [opts] with a project, a matching section that
 *   holds events is preferred over a more recent empty one
 * @returns {{ mode: 'exact', from: number } | { mode: 'blank' }}
 */
export function suggestSource(sections, toIndex, { project = null } = {}) {
  const target = sections?.[toIndex];
  if (!target) return { mode: 'blank' };
  const base = baseLabel(target.label);
  if (!base) return { mode: 'blank' };
  let fallback = -1;
  for (let i = toIndex - 1; i >= 0; i--) {
    if (baseLabel(sections[i].label) !== base) continue;
    if (!project) return { mode: 'exact', from: i };
    if (eventsInSection(project, sections[i]).length) return { mode: 'exact', from: i };
    if (fallback < 0) fallback = i;
  }
  return fallback >= 0 ? { mode: 'exact', from: fallback } : { mode: 'blank' };
}

/** First downbeat in [s0, s1) on the grid, else s0. Only real downbeat flags
 *  count: BeatGrid's guessed 4-beat bars would shift a pattern for nothing. */
export function barAnchor(grid, s0, s1) {
  const beats = grid?.beats;
  if (!Array.isArray(beats)) return s0;
  const from = Math.max(0, Math.ceil(s0 - POS_EPSILON));
  for (let i = from; i < beats.length && i < s1 - POS_EPSILON; i++) if (beats[i].downbeat) return i;
  return s0;
}

function indexClips(clips) {
  const byId = new Map();
  const clipOfSyl = new Map();
  const add = (clip, hint) => {
    if (!clip || !Array.isArray(clip.syllables)) return;
    const id = clip.id ?? hint ?? clipIdOf(clip.syllables[0]?.id);
    byId.set(id, clip);
    for (const s of clip.syllables) if (s?.id != null) clipOfSyl.set(String(s.id), id);
  };
  if (Array.isArray(clips?.syllables)) add(clips, null);
  else if (Array.isArray(clips)) for (const c of clips) add(c, null);
  else if (clips instanceof Map) for (const [k, c] of clips) add(c, k);
  else if (clips && typeof clips === 'object') for (const k of Object.keys(clips)) add(clips[k], k);
  return { byId, clipOfSyl };
}

const plural = (n, one, many) => (n === 1 ? one : many);
const beatsText = (x) => `${+x.toFixed(3)} ${plural(+x.toFixed(3), 'beat', 'beats')}`;

/** Whether integer position p is a flagged downbeat on the grid. */
function isDownbeat(grid, p) {
  return Number.isInteger(p) && !!grid?.beats?.[p]?.downbeat;
}

/** Each clip's last placement before `limit`, on any voice: clip id → syllable id
 *  (the syllable R would repeat there). Events are sorted by (pos, voice). */
function lastPlacesBefore(project, limit, clipOf) {
  const syl = new Map();
  for (const e of project?.events || []) {
    if (e.type !== 'place') continue;
    if (!(e.pos < limit - POS_EPSILON)) break;
    syl.set(clipOf(e.syllable), String(e.syllable));
  }
  return syl;
}

/**
 * Events for section `toIndex` copied from section `fromIndex`.
 * @param {{ project: object, song: object, grid?: BeatGrid, clips: any, fromIndex: number, toIndex: number,
 *   mode: 'blank'|'rhythm'|'exact', voices?: 'all'|number, pointers?: Record<string, number> }} args
 *   pointers default to project.session.pointers.
 * @returns {{ events: object[], pointers: Record<string, number>, warnings: string[],
 *   info: { sourceAnchor: number, targetAnchor: number, barAligned: boolean, period: number,
 *     periodBars: number, passes: number, dropped: number, shortBar: number } }}
 *   `events` are new events for the target section only, sorted. The caller removes the target
 *   section's events in the selected voices and puts these (applyPropagation does both). `pointers`
 *   is a new object; Rhythm advances it, Blank and Exact leave it as it was.
 *   info: `period` is the loop length in beats from the source's first downbeat (its bars' meters
 *   summed, a partial last bar counted whole), `periodBars` the bar count (0 when not bar-aligned),
 *   `dropped` the events lost in the first pass (no room for a pickup, or past the target end),
 *   `shortBar` the events dropped in any pass for landing past the end of a shorter target bar.
 */
export function propagate({ project, song, grid = null, clips, fromIndex, toIndex, mode, voices = 'all', pointers = null }) {
  const outPtr = { ...(pointers ?? project?.session?.pointers ?? {}) };
  const warnings = [];
  const info = { sourceAnchor: NaN, targetAnchor: NaN, barAligned: false, period: 0, periodBars: 0, passes: 0, dropped: 0, shortBar: 0 };
  if (!mode || mode === 'blank') return { events: [], pointers: outPtr, warnings, info };
  if (mode !== 'rhythm' && mode !== 'exact') throw new Error(`Unknown propagation mode: ${mode}`);

  const sections = song?.sections || [];
  const src = sections[fromIndex], dst = sections[toIndex];
  if (!src || !dst) {
    warnings.push(!src ? `No section ${fromIndex} to copy from` : `No section ${toIndex} to copy to`);
    return { events: [], pointers: outPtr, warnings, info };
  }
  const g = grid ?? (Array.isArray(song?.beats) && song.beats.length >= 2 ? new BeatGrid(song.beats) : null);
  const s0 = +src.start_beat, s1 = +src.end_beat, t0 = +dst.start_beat, t1 = +dst.end_beat;
  let sA = barAnchor(g, s0, s1), tA = barAnchor(g, t0, t1);
  const pattern = eventsInSection(project, src, voices);
  // Pickup events stay relative to the section start: with a pickup of a
  // different length in the target, align beat for beat from the starts.
  // Decided over every voice of the source, so a voice lands in the same
  // place whichever voices are copied.
  const pickupMismatch = Math.abs((sA - s0) - (tA - t0)) > POS_EPSILON
    && (voiceFilter(voices) === null ? pattern : eventsInSection(project, src, 'all')).some((e) => e.pos < sA - POS_EPSILON);
  if (pickupMismatch) { sA = s0; tA = t0; }
  // Bars only when both sections hold a real downbeat; otherwise beats.
  const bars = !pickupMismatch && g && isDownbeat(g, sA) && isDownbeat(g, tA) && typeof g.bars === 'function' ? g.bars() : null;
  let srcBar0 = 0, srcBars = 1, tgtBar0 = 0, period = s1 - sA, partialIn = 0, partialMissing = 0;
  if (bars) {
    srcBar0 = g.barAt(sA).index;
    tgtBar0 = g.barAt(tA).index;
    srcBars = 0;
    while (srcBar0 + srcBars < bars.length && bars[srcBar0 + srcBars].startPos < s1 - POS_EPSILON) srcBars++;
    const last = bars[srcBar0 + srcBars - 1];
    period = last.startPos + last.meter - sA;
    if (last.startPos + last.meter > s1 + POS_EPSILON) {
      partialIn = s1 - last.startPos;
      partialMissing = last.startPos + last.meter - s1;
    }
  }
  Object.assign(info, { sourceAnchor: sA, targetAnchor: tA, barAligned: !!bars, period, periodBars: bars ? srcBars : 0 });

  if (pickupMismatch) {
    warnings.push(`${src.label ?? fromIndex} opens with ${beatsText(barAnchor(g, s0, s1) - s0)} before its first downbeat and ${dst.label ?? toIndex} with ${beatsText(barAnchor(g, t0, t1) - t0)}: copied beat for beat from the section start`);
  }
  if (!pattern.length) {
    const which = voiceFilter(voices) === null ? '' : ` on voice ${voiceFilter(voices)}`;
    warnings.push(`Section ${src.label ?? fromIndex} has nothing${which} to copy`);
    return { events: [], pointers: outPtr, warnings, info };
  }
  pattern.sort((a, b) => a.pos - b.pos || a.voice - b.voice);

  // Where each source event sits: bar k (−1 for a pickup before the first
  // downbeat) and its offset in beats from that bar's downbeat (from the
  // first downbeat for a pickup, so it is negative).
  //
  // A repeat is a placement of the same syllable as the voice's previous
  // placement, rests between not breaking it (R in the loop). The previous
  // placement may sit before the source section, so a section that opens on
  // R is still a repeat. Every pass of a looped pattern replays the same
  // Space/R sequence and moves on through the syllables.
  const n = pattern.length;
  const barK = new Int32Array(n);
  const off = new Float64Array(n);
  const isRepeat = new Uint8Array(n);
  const { byId, clipOfSyl } = indexClips(clips);
  const clipOf = (sylId) => clipOfSyl.get(String(sylId)) ?? clipIdOf(sylId);
  // Repeat detection reads every voice of the source, as the loop's R did
  // when it was typed, even when only one voice is copied.
  const prevSyl = mode === 'rhythm' ? lastPlacesBefore(project, s0, clipOf) : new Map();
  if (mode === 'rhythm') {
    const all = voiceFilter(voices) === null ? pattern : eventsInSection(project, src, 'all').sort((a, b) => a.pos - b.pos || a.voice - b.voice);
    const repeatOf = new Set();
    for (const e of all) {
      if (e.type !== 'place') continue;
      const id = String(e.syllable), c = clipOf(id);
      if (prevSyl.get(c) === id) repeatOf.add(e);
      prevSyl.set(c, id);
    }
    for (let k = 0; k < n; k++) if (repeatOf.has(pattern[k])) isRepeat[k] = 1;
  }
  for (let k = 0; k < n; k++) {
    const e = pattern[k];
    if (e.pos < sA - POS_EPSILON) { barK[k] = -1; off[k] = e.pos - sA; }
    else if (bars) { const b = g.barAt(e.pos); barK[k] = b.index - srcBar0; off[k] = e.pos - b.startPos; }
    else { barK[k] = 0; off[k] = e.pos - sA; }
  }

  const unloaded = new Set();
  // The pointer syllable of the source syllable's clip; `advance` moves the
  // pointer on (Space), otherwise it is only read (R with nothing to repeat).
  const fromPointer = (sourceSyl, advance = true) => {
    const clipId = clipOf(sourceSyl);
    const clip = byId.get(clipId);
    const len = clip?.syllables?.length ?? 0;
    if (!len) { unloaded.add(clipId); return sourceSyl; }
    let p = Math.trunc(+outPtr[clipId]);
    if (!Number.isFinite(p)) p = 0;
    p = ((p % len) + len) % len;
    const chunk = chunkAt(clip, p, project?.defaults?.unit);
    if (advance) outPtr[clipId] = (chunk.last + 1) % len;
    return chunk.slice.id;
  };
  // R repeats the clip's previous placement, which for the target's opening
  // events is whatever the clip placed before the target section (it is kept;
  // only the target section is replaced). Carried across passes.
  const lastCopied = mode === 'rhythm' ? lastPlacesBefore(project, t0, clipOf) : new Map();

  // Start of the target bar that source bar k lands on in a pass, and its
  // meter; NaN when the target has no such bar.
  let slotStart = NaN, slotMeter = Infinity;
  const slot = (pass, k) => {
    if (bars) {
      const j = tgtBar0 + pass * srcBars + k;
      if (j >= bars.length) { slotStart = NaN; return; }
      slotStart = bars[j].startPos;
      slotMeter = bars[j].meter;
    } else {
      slotStart = tA + pass * period;
      slotMeter = Infinity;
    }
  };

  const out = [];
  let dropped = 0, shortBar = 0, usedPasses = 0;
  for (let pass = 0; ; pass++) {
    if (pass > 0) {
      if (!(period > POS_EPSILON)) break;
      slot(pass, 0);
      if (!(slotStart < t1 - POS_EPSILON)) break;
    }
    let emitted = false;
    for (let k = 0; k < n; k++) {
      let pos;
      if (barK[k] < 0) {
        // Pickup events lead into the first pass only.
        if (pass > 0) continue;
        pos = canonicalPos(tA + off[k]);
        if (pos < t0 - POS_EPSILON) { dropped++; continue; }
      } else {
        slot(pass, barK[k]);
        pos = canonicalPos(slotStart + off[k]);
        // Past the target end (or no bar there): a cut, a loss only in the first pass.
        if (!(pos < t1 - POS_EPSILON)) { if (pass === 0) dropped++; continue; }
        if (off[k] >= slotMeter - POS_EPSILON) { shortBar++; continue; }
      }
      const e = pattern[k];
      emitted = true;
      if (e.type === 'rest') { out.push({ type: 'rest', voice: e.voice, pos, hard: !!e.hard }); continue; }
      let syllable = e.syllable;
      if (mode === 'rhythm') {
        const c = clipOf(e.syllable);
        if (!isRepeat[k]) syllable = fromPointer(e.syllable);
        else syllable = lastCopied.has(c) ? lastCopied.get(c) : fromPointer(e.syllable, false);
        lastCopied.set(c, syllable);
      }
      const ev = { type: 'place', voice: e.voice, pos, syllable };
      if (e.override && Object.keys(e.override).length) ev.override = structuredClone(e.override);
      if (e.hold !== undefined) ev.hold = e.hold;
      if (e.len !== undefined) ev.len = e.len;
      if (e.join !== undefined) ev.join = e.join;
      // Cuts belong to the syllable's own audio: a different syllable does not take them.
      if (syllable === e.syllable) for (const k of ['cut_in', 'cut_out']) if (e[k] !== undefined) ev[k] = e[k];
      // A placement's own semitone ticks copy with it in both modes, like an
      // override (the syllable's default tick comes from the clip anyway).
      if (e.transpose_st !== undefined) ev.transpose_st = e.transpose_st;
      out.push(ev);
    }
    if (emitted) usedPasses = pass + 1;
  }
  info.passes = usedPasses;
  info.dropped = dropped;
  info.shortBar = shortBar;

  const srcName = src.label ?? `section ${fromIndex}`, dstName = dst.label ?? `section ${toIndex}`;
  if (dropped) warnings.push(`${dropped} ${plural(dropped, 'event', 'events')} from ${srcName} did not fit in ${dstName} and ${plural(dropped, 'was', 'were')} dropped`);
  if (shortBar) warnings.push(`${shortBar} ${plural(shortBar, 'event', 'events')} from ${srcName} fell past the end of a shorter bar in ${dstName} and ${plural(shortBar, 'was', 'were')} dropped`);
  if (usedPasses > 1) {
    warnings.push(`${srcName} is shorter than ${dstName}: its pattern repeats to fill it`);
    if (partialMissing > 0) {
      warnings.push(`${srcName} ends ${beatsText(partialIn)} into its last bar: it repeats as ${srcBars} whole ${plural(srcBars, 'bar', 'bars')}, leaving ${beatsText(partialMissing)} empty before each repeat`);
    }
  }
  for (const c of unloaded) warnings.push(`Clip ${c} is not loaded: its syllables were copied unchanged`);

  const events = out.map(normalizeEvent).sort((a, b) => a.pos - b.pos || a.voice - b.voice);
  return { events, pointers: outPtr, warnings, info };
}

/**
 * Apply a propagation result: remove the target section's events in the
 * selected voices, then put the new ones. Mutates project.events; meant to
 * run inside loop.applyEdit so it is one undoable step. Not for Blank, which
 * leaves a section's existing events alone.
 * @returns {{ added: object[], removed: object[] }}
 */
export function applyPropagation(project, song, { toIndex, voices = 'all', events }) {
  const dst = song?.sections?.[toIndex];
  const removed = [];
  for (const e of eventsInSection(project, dst, voices)) {
    const r = removeEvent(project, e.voice, e.pos);
    if (r) removed.push(r);
  }
  const added = [];
  for (const e of events || []) {
    const { event, replaced } = putEvent(project, e);
    added.push(event);
    if (replaced) removed.push(replaced);
  }
  return { added, removed };
}
