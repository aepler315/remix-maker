// The placement loop (spec "Placement loop", "Loop behavior", "Voices"): the
// state machine behind Space / R / X / H / S, the tray, Tab, the number keys
// and Undo.
//
// The loop owns the cursor, the step and one syllable pointer per clip, and
// writes every placement into project.events through project.js, so the
// (voice, pos) uniqueness and the sort order live in one place. Each action
// pushes one history entry holding the loop state before and after it and the
// events it added and removed; Undo replays that entry backwards. History is
// unbounded and in memory only (spec: undo history is derived data).

import { canonicalPos, samePos, sectionAt, POS_EPSILON } from './grid.js';
import { putEvent, removeEvent, findEvent, normalizeEvent, voicesInUse, clipIdOf, holdBeats, remapEvent } from './project.js';
import { chunkAt, runEnds, sliceOf } from './slices.js';
import { addBeats, LATTICE_MAX_DEN } from './positions.js';

/**
 * Step limits for [ and ]. STEP_MIN is 1/2048 so its triplet (×2/3) is
 * 1/3072, the finest lattice addBeats steps exactly: any finer step drifts
 * past POS_EPSILON, and a position reached by stepping would no longer match
 * the same position reached by a click.
 */
export const STEP_MIN = 1.5 / LATTICE_MAX_DEN;
export const STEP_MAX = 256;

const clampStep = (b) => Math.min(STEP_MAX, Math.max(STEP_MIN, b));

const LENGTH_OPPOSITE = { natural: 'overlap', stretch: 'overlap', overlap: 'natural' };

function copyEvent(e) {
  const c = { ...e };
  if (e.override) c.override = { ...e.override };
  return c;
}

// Content signature for diffing applyEdit: the canonical event with its
// override keys sorted, so an in-place edit reads as remove + add.
function eventSig(e) {
  if (!validEvent(e)) return '\u0000invalid';
  const n = normalizeEvent(e);
  if (n.override) {
    const o = {};
    for (const k of Object.keys(n.override).sort()) o[k] = n.override[k];
    n.override = o;
  }
  return JSON.stringify(n);
}

// A number from a number or a numeric string; NaN for anything else
// (null, '', objects), so a hand-edited "pos": null is not read as 0.
function num(x) {
  if (typeof x === 'number') return x;
  if (typeof x === 'string' && x.trim() !== '') return Number(x);
  return NaN;
}

// An event the project can hold: a place or rest with a finite position, a
// whole voice from 1 up and, for a place, a syllable. project.js coerces the
// rest (NaN stays NaN, voice 0 becomes 1), and a NaN position breaks every
// sorted lookup, so the loop drops these instead.
function validEvent(e) {
  if (!e || typeof e !== 'object' || (e.type !== 'place' && e.type !== 'rest')) return false;
  const v = num(e.voice);
  if (!Number.isFinite(num(e.pos)) || !Number.isInteger(v) || v < 1) return false;
  return e.type === 'rest' || (e.syllable != null && e.syllable !== '');
}

function compareEvents(a, b) {
  return a.pos - b.pos || a.voice - b.voice;
}

/**
 * Canonicalize, sort by (pos, voice) and keep one event per (voice, pos)
 * within POS_EPSILON, in O(n log n) (project.js normalizeEvents is O(n²)).
 * Invalid events are dropped. Of two events at one voice and position, the
 * one with the higher priority wins, then the later one in the input.
 * @param {object[]} events
 * @param {ArrayLike<number>|null} [priority] per input event
 * @returns {{ events: object[], merged: number, invalid: number }}
 */
export function normalizeEventList(events, priority = null) {
  const items = [];
  let invalid = 0;
  for (let i = 0; i < events.length; i++) {
    if (!validEvent(events[i])) { invalid++; continue; }
    items.push({ e: normalizeEvent(events[i]), pr: priority ? priority[i] : 0, i });
  }
  items.sort((x, y) => x.e.voice - y.e.voice || x.e.pos - y.e.pos || x.i - y.i);
  const kept = [];
  let merged = 0;
  for (const it of items) {
    const last = kept[kept.length - 1];
    if (last && last.e.voice === it.e.voice && samePos(last.e.pos, it.e.pos)) {
      merged++;
      if (it.pr > last.pr || (it.pr === last.pr && it.i > last.i)) kept[kept.length - 1] = it;
      continue;
    }
    kept.push(it);
  }
  const out = new Array(kept.length);
  for (let i = 0; i < kept.length; i++) out[i] = kept[i].e;
  return { events: out.sort(compareEvents), merged, invalid };
}

// Whether events already satisfy the project invariants (valid canonical
// events, sorted by pos then voice, one event per voice within POS_EPSILON),
// so the common edit does not rebuild every event object.
function isNormalized(events) {
  const lastPos = new Map();
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (!e || typeof e !== 'object') return false;
    if (e.pos !== canonicalPos(e.pos) || !Number.isInteger(e.voice) || e.voice < 1) return false;
    if (e.type === 'place' ? !(typeof e.syllable === 'string' && e.syllable) : (e.type !== 'rest' || typeof e.hard !== 'boolean')) return false;
    if (i && (events[i - 1].pos > e.pos || (events[i - 1].pos === e.pos && events[i - 1].voice >= e.voice))) return false;
    const lp = lastPos.get(e.voice);
    if (lp !== undefined && e.pos - lp < POS_EPSILON) return false;
    lastPos.set(e.voice, e.pos);
  }
  return true;
}

// Replace the contents of an array in place: other modules may hold a
// reference to project.events.
function setArray(arr, items) {
  arr.length = 0;
  for (let i = 0; i < items.length; i++) arr.push(items[i]);
}

function emptyChange(message = null, label = null) {
  return { added: [], removed: [], audition: null, message, label, wrapped: false };
}

/** A valid song end in beats: finite and >= 0, else no upper bound. */
function endOf(end) {
  const e = +end;
  return Number.isFinite(e) ? Math.max(0, e) : Infinity;
}

const STATE_KEYS = ['cursor', 'activeClip', 'activeVoice', 'pointers', 'lastUsed', 'clipVoices'];

/**
 * A Change: { added: Event[], removed: Event[], audition: Event|null,
 * message: string|null, label: string|null, wrapped: boolean }.
 * `wrapped` is true when the action took a pointer past the last syllable.
 */
export class PlacementLoop {
  /**
   * @param {{ project: object, clips?: object[], grid?: import('./grid.js').BeatGrid|null,
   *           sections?: object[], session?: object, end?: number }} opts
   *   clips are clip json objects in order; session defaults to project.session.
   *   end: the song's last position in beats (grid.posAt(song.duration_s));
   *   setCursor and the advance after Space/R/X/H stay between the song's
   *   start (see _bound) and end. Omitted: only the lower bound applies.
   */
  constructor({ project, clips = [], grid = null, sections = [], session, end = Infinity } = {}) {
    if (!project || typeof project !== 'object') throw new Error('PlacementLoop needs a project');
    if (!Array.isArray(project.events)) project.events = [];
    this.project = project;
    this.grid = grid;
    this.sections = sections || [];
    this.end = endOf(end);
    this._undo = [];
    this._redo = [];
    // Hold wins: the cursor a placement (or the H that last held it) left,
    // { voice, pos, until }. H measures contiguity from it, so a step or
    // triplet change between the placement and H still holds. Not saved in
    // the session; a reopened project falls back to the step rule.
    this._sounding = null;
    /** What opening the project had to repair (a hand-edited project.json). */
    this.repairs = [];
    if (!isNormalized(project.events)) {
      // putEvent's binary searches need sorted, unique, finite positions.
      const r = normalizeEventList(project.events);
      setArray(project.events, r.events);
      if (r.invalid) this.repairs.push(`${r.invalid} invalid event${r.invalid === 1 ? '' : 's'} dropped`);
      if (r.merged) this.repairs.push(`${r.merged} event${r.merged === 1 ? '' : 's'} sharing a voice and position merged`);
      if (!r.invalid && !r.merged) this.repairs.push('events sorted');
    }
    this._indexClips(clips);
    this._applySession(session === undefined ? project.session : session);
    this._sync();
  }

  /**
   * A loop restored from a saved project.json `session`. Takes either
   * (session, { project, clips, grid, sections }) or one options object
   * { project, clips, grid, sections, session } (session defaults to
   * project.session).
   */
  static fromSession(session, opts) {
    if (opts === undefined && session && typeof session === 'object' && 'project' in session) {
      return new PlacementLoop(session);
    }
    // An undefined session falls back to project.session; only an explicit
    // null means "open without one".
    return new PlacementLoop(session === undefined ? { ...opts } : { ...opts, session });
  }

  // ---- clips and session --------------------------------------------------

  _indexClips(clips) {
    this.clips = Array.isArray(clips) ? clips : [];
    this.clipIds = [];
    this._clipById = new Map();
    this._syl = new Map(); // syllable id -> { clipId, index, syllable }
    this.clips.forEach((clip, i) => {
      const id = clip.id ?? clipIdOf(clip.syllables?.[0]?.id) ?? `c${i + 1}`;
      this.clipIds.push(id);
      this._clipById.set(id, clip);
      (clip.syllables || []).forEach((s, index) => this._syl.set(s.id, { clipId: id, index, syllable: s }));
    });
  }

  /** What one keypress places: 'word' or 'syllable'. */
  get unit() { return this.project.defaults?.unit; }

  /** { clipId, index, last, syllable } of a syllable or word id, or null. index and last are syllable indices. */
  _find(id) {
    const [a, b] = runEnds(id);
    const x = this._syl.get(a), y = this._syl.get(b);
    if (!x || !y) return null;
    const syllable = a === b ? x.syllable : sliceOf(this._clipById.get(x.clipId), id);
    return syllable && { clipId: x.clipId, index: x.index, last: y.index, syllable };
  }

  _sylCount(clipId) {
    return this._clipById.get(clipId)?.syllables?.length || 0;
  }

  _applySession(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    const defStep = +this.project.defaults?.step;
    this.step = clampStep(s.step > 0 ? +s.step : defStep > 0 ? defStep : 1);
    this.triplet = !!s.triplet;
    // Bounded like setCursor: a session saved with the cursor past the song
    // end (older held-Space walks) must not open there.
    this.cursor = this._bound(Number.isFinite(s.cursor) ? s.cursor : 0);
    this.pointers = {};
    this.lastUsed = {};
    this.clipVoices = {};
    this.clipIds.forEach((id, i) => {
      const n = this._sylCount(id);
      const p = s.pointers?.[id];
      this.pointers[id] = Number.isInteger(p) && n > 0 ? ((p % n) + n) % n : 0;
      // Any clip's syllable: a tray pick from another clip is what R repeats.
      const lu = s.last_used?.[id];
      this.lastUsed[id] = typeof lu === 'string' && this._find(lu) ? lu : null;
      const v = s.clip_voices?.[id];
      this.clipVoices[id] = Number.isInteger(v) && v >= 1 ? v : i + 1;
    });
    this.activeClip = this.clipIds.includes(s.active_clip) ? s.active_clip : (this.clipIds[0] ?? null);
    const av = s.active_voice;
    this.activeVoice = Number.isInteger(av) && av >= 1
      ? av
      : (this.activeClip ? this.clipVoices[this.activeClip] : 1);
  }

  /**
   * Swap in re-sliced clips. Pointers and lastUsed survive when their
   * syllable still exists; a pointer past the new end wraps.
   */
  setClips(clips) {
    const session = this.toSession();
    this._indexClips(clips);
    this._applySession(session);
    this._sync();
  }

  /** After a grid correction: the grid and sections the loop reports against
   *  (and, when given, the song's end position in beats). */
  setGrid(grid, sections = this.sections, end = undefined) {
    this.grid = grid;
    this.sections = sections || [];
    if (end !== undefined) this.end = endOf(end);
    this.cursor = this._bound(this.cursor);
    this._sync();
  }

  /**
   * A cursor position kept inside the song: from its start (beat 0, or the
   * earlier song time 0 when the first beat comes after it, so a pickup
   * before beat 0 stays reachable) to `end`.
   */
  _bound(pos) {
    const t0 = this.grid ? this.grid.posAt(0) : 0;
    const lo = Number.isFinite(t0) ? Math.min(0, t0) : 0;
    return canonicalPos(Math.max(lo, Math.min(this.end, pos)));
  }

  /** project.json `session` (plus `last_used`, an addition to the documented shape). */
  toSession() {
    return {
      cursor: this.cursor,
      pointers: { ...this.pointers },
      active_clip: this.activeClip,
      active_voice: this.activeVoice,
      step: this.step,
      triplet: this.triplet,
      clip_voices: { ...this.clipVoices },
      last_used: { ...this.lastUsed },
    };
  }

  // The project carries the live session so a save never needs the loop.
  _sync() {
    this.project.session = this.toSession();
  }

  // ---- state ----------------------------------------------------------------

  /** A copy: mutating it does not touch the loop. */
  get state() {
    return {
      cursor: this.cursor,
      step: this.step,
      triplet: this.triplet,
      activeClip: this.activeClip,
      activeVoice: this.activeVoice,
      pointers: { ...this.pointers },
      lastUsed: { ...this.lastUsed },
      clipVoices: { ...this.clipVoices },
    };
  }

  get effectiveStep() {
    return this.step * (this.triplet ? 2 / 3 : 1);
  }

  get canUndo() { return this._undo.length > 0; }
  get canRedo() { return this._redo.length > 0; }
  /** Labels of the undo stack, oldest first. */
  get history() { return this._undo.map((e) => e.label); }

  /** The section holding the cursor, or null. */
  get section() { return sectionAt(this.sections, this.cursor); }

  /** The word or syllable "place next" would use for a clip. */
  pointerSyllable(clipId = this.activeClip) {
    const clip = this._clipById.get(clipId);
    const syls = clip?.syllables;
    if (!syls?.length) return null;
    return chunkAt(clip, this.pointers[clipId] ?? 0, this.unit)?.slice ?? null;
  }

  /** The syllable "repeat" would use: lastUsed, else the pointer syllable. */
  repeatSyllable(clipId = this.activeClip) {
    const id = this.lastUsed[clipId];
    return (id && this._find(id)?.syllable) || this.pointerSyllable(clipId);
  }

  /** Find a syllable object by id in any clip. */
  syllable(id) {
    return this._find(id)?.syllable ?? null;
  }

  /** Song time of the cursor (null without a grid). */
  cursorTime() {
    return this.grid ? this.grid.timeAt(this.cursor) : null;
  }

  /**
   * Where P starts: one bar before the cursor (the length of the bar before
   * the cursor's bar), never before the start of the song.
   */
  playFromPos() {
    if (!this.grid) return this.cursor - 4;
    const bars = this.grid.bars();
    const bar = this.grid.barAt(this.cursor);
    const prev = bars[bar.index - 1] ?? bar;
    const len = prev.endPos - prev.startPos || prev.meter || 4;
    return Math.max(this.cursor - len, this.grid.posAt(0));
  }

  _snap() {
    return {
      sounding: this._sounding,
      cursor: this.cursor,
      activeClip: this.activeClip,
      activeVoice: this.activeVoice,
      pointers: { ...this.pointers },
      lastUsed: { ...this.lastUsed },
      clipVoices: { ...this.clipVoices },
    };
  }

  _restore(snap, keys = STATE_KEYS) {
    for (const k of keys) {
      const v = snap[k];
      this[k] = v && typeof v === 'object' ? { ...v } : v;
    }
  }

  // ---- history --------------------------------------------------------------

  _record(label, before, added, removed, { kind = 'action', keys = STATE_KEYS, hooks = null } = {}) {
    this._undo.push({
      label, kind, keys, hooks, before, after: this._snap(),
      added: added.map(copyEvent), removed: removed.map(copyEvent),
    });
    this._redo.length = 0;
    this._sync();
  }

  _advance() {
    this.cursor = this._bound(addBeats(this.cursor, this.effectiveStep));
  }

  _advancePointer(clipId, fromIndex) {
    const n = this._sylCount(clipId);
    const chunk = chunkAt(this._clipById.get(clipId), fromIndex, this.unit);
    const next = (chunk?.last ?? fromIndex) + 1;
    this.pointers[clipId] = next >= n ? 0 : next;
    return next >= n;
  }

  _placeEvent(syllableId, opposite) {
    const ev = { type: 'place', voice: this.activeVoice, pos: this.cursor, syllable: syllableId };
    // Replacing a joined chunk keeps its joint.
    const old = findEvent(this.project, ev.voice, ev.pos);
    if (old?.join) ev.join = old.join;
    if (opposite) {
      const def = this.project.defaults?.length_mode === 'overlap' ? 'overlap' : 'natural';
      ev.override = { length_mode: LENGTH_OPPOSITE[def] };
    }
    return putEvent(this.project, ev);
  }

  // ---- actions --------------------------------------------------------------

  /** Space: place the pointer syllable at the cursor; the pointer moves on. */
  placeNext({ opposite = false } = {}) {
    const clipId = this.activeClip;
    const syl = this.pointerSyllable(clipId);
    if (!syl) return emptyChange('No syllables loaded', 'place');
    const before = this._snap();
    const { event, replaced } = this._placeEvent(syl.id, opposite);
    const wrapped = this._advancePointer(clipId, this.pointers[clipId]);
    this.lastUsed[clipId] = syl.id;
    this._advance();
    this._sounding = { voice: event.voice, pos: event.pos, until: this.cursor };
    const removed = replaced ? [replaced] : [];
    this._record('place', before, [event], removed);
    return { added: [copyEvent(event)], removed: removed.map(copyEvent), audition: copyEvent(event), message: null, label: 'place', wrapped };
  }

  /** R: place the last-used syllable again; the pointer stays. */
  repeat({ opposite = false } = {}) {
    const clipId = this.activeClip;
    const lastId = this.lastUsed[clipId];
    const last = lastId ? this._find(lastId)?.syllable : null;
    const syl = last || this.pointerSyllable(clipId);
    if (!syl) return emptyChange('No syllables loaded', 'repeat');
    const before = this._snap();
    const { event, replaced } = this._placeEvent(syl.id, opposite);
    this.lastUsed[clipId] = syl.id;
    this._advance();
    this._sounding = { voice: event.voice, pos: event.pos, until: this.cursor };
    const removed = replaced ? [replaced] : [];
    this._record('repeat', before, [event], removed);
    const message = last ? null : `Nothing to repeat yet: placed ${syl.label ?? syl.id}, the pointer syllable, and left the pointer on it`;
    return { added: [copyEvent(event)], removed: removed.map(copyEvent), audition: copyEvent(event), message, label: 'repeat', wrapped: false };
  }

  /** X: a rest on the active voice (Shift+X: hard, which also silences what rings). */
  rest({ hard = false } = {}) {
    const before = this._snap();
    const { event, replaced } = putEvent(this.project, { type: 'rest', voice: this.activeVoice, pos: this.cursor, hard: !!hard });
    this._advance();
    const removed = replaced ? [replaced] : [];
    const label = hard ? 'hard rest' : 'rest';
    this._record(label, before, [event], removed);
    return { added: [copyEvent(event)], removed: removed.map(copyEvent), audition: null, message: null, label, wrapped: false };
  }

  /**
   * Ctrl+Shift+X: a hard rest on every voice in use and on the active voice,
   * replacing whatever is at the cursor there. Like every action it then
   * advances the cursor.
   */
  fullStop() {
    const before = this._snap();
    const voices = new Set(voicesInUse(this.project));
    voices.add(this.activeVoice);
    const added = [], removed = [];
    for (const voice of [...voices].sort((a, b) => a - b)) {
      const { event, replaced } = putEvent(this.project, { type: 'rest', voice, pos: this.cursor, hard: true });
      added.push(event);
      if (replaced) removed.push(replaced);
    }
    this._advance();
    this._record('full stop', before, added, removed);
    return {
      added: added.map(copyEvent), removed: removed.map(copyEvent), audition: null,
      message: `Full stop on ${voices.size} voice${voices.size === 1 ? '' : 's'}`, label: 'full stop', wrapped: false,
    };
  }

  /**
   * H: advance over a step with nothing placed. Owner decision "Hold wins"
   * (2026-12-18): the active voice's previous syllable (its last event at
   * or before the cursor, when that is a placement) keeps sounding through
   * the held step, so its `hold` is extended to the new cursor and saved in
   * project.json. No new event is written. When the voice's previous event
   * is a rest, or there is none, Hold only advances.
   * The Change reports the held placement as removed (old) and added (new),
   * so the plan is rebuilt; `audition` stays null.
   */
  hold() {
    const before = this._snap();
    const from = this.cursor;
    this._advance();
    const prev = this._lastEventAtOrBefore(this.activeVoice, from);
    // Only a syllable still sounding into this step is held: the step starts
    // where the placement (or the last H on it) left the cursor, whatever the
    // step is now, or within one current step of the placement or of its
    // hold's end. A cursor moved far past it holds nothing (the gap was
    // never held).
    const isPlace = !!prev && prev.type === 'place';
    const a = this._sounding;
    const contiguous = isPlace && !!a && a.voice === prev.voice
      && Math.abs(a.pos - prev.pos) <= POS_EPSILON && Math.abs(a.until - from) <= POS_EPSILON;
    const reach = isPlace ? (holdBeats(prev.hold) > 0 ? prev.pos + holdBeats(prev.hold) : prev.pos) + this.effectiveStep : -Infinity;
    if (isPlace && (contiguous || from <= reach + POS_EPSILON)) {
      this._sounding = { voice: prev.voice, pos: prev.pos, until: this.cursor };
      const want = holdBeats(this.cursor - prev.pos);
      const had = holdBeats(prev.hold);
      if (want > had) {
        const { event, replaced } = putEvent(this.project, { ...copyEvent(prev), hold: want });
        const removed = replaced ? [replaced] : [];
        this._record('hold', before, [event], removed);
        return { ...emptyChange(null, 'hold'), added: [copyEvent(event)], removed: removed.map(copyEvent) };
      }
    }
    this._record('hold', before, [], []);
    return emptyChange(null, 'hold');
  }

  /** The last event of a voice at or before pos (within POS_EPSILON), or null. */
  _lastEventAtOrBefore(voice, pos) {
    const ev = this.project.events;
    let lo = 0, hi = ev.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ev[mid].pos <= pos + POS_EPSILON / 2) lo = mid + 1; else hi = mid;
    }
    for (let i = lo - 1; i >= 0; i--) if (ev[i].voice === voice) return ev[i];
    return null;
  }

  /**
   * A click in the tray: place that syllable at the cursor on the active
   * voice. The pointer of the syllable's own clip moves to the one after it;
   * the active clip (and so the active voice) does not change.
   *
   * R places "the last-used syllable again" (spec), so a pick becomes what R
   * repeats: lastUsed is set for the active clip as well as for the picked
   * syllable's clip, even when that syllable comes from another clip.
   */
  pick(syllableId, { opposite = false } = {}) {
    const hit = this._find(syllableId);
    if (!hit) return emptyChange(`Unknown syllable ${syllableId}`, 'pick');
    const before = this._snap();
    const { event, replaced } = this._placeEvent(syllableId, opposite);
    const wrapped = this._advancePointer(hit.clipId, hit.last);
    this.lastUsed[hit.clipId] = syllableId;
    if (this.activeClip) this.lastUsed[this.activeClip] = syllableId;
    this._advance();
    this._sounding = { voice: event.voice, pos: event.pos, until: this.cursor };
    const removed = replaced ? [replaced] : [];
    this._record('pick', before, [event], removed);
    return { added: [copyEvent(event)], removed: removed.map(copyEvent), audition: copyEvent(event), message: null, label: 'pick', wrapped };
  }

  /** S: the pointer moves to the next syllable; nothing is placed, the cursor stays. */
  skip() {
    const clipId = this.activeClip;
    if (!this._sylCount(clipId)) return emptyChange('No syllables loaded', 'skip');
    const before = this._snap();
    const wrapped = this._advancePointer(clipId, this.pointers[clipId]);
    this._record('skip', before, [], []);
    return { ...emptyChange(null, 'skip'), wrapped };
  }

  /** Ctrl+Z / Backspace. Returns the Change it made (the action's added and removed swapped). */
  undo() {
    const entry = this._undo.pop();
    if (!entry) return emptyChange('Nothing to undo');
    // Remove what the action added before restoring what it replaced: both
    // can sit at the same (voice, pos).
    for (const e of entry.added) removeEvent(this.project, e.voice, e.pos);
    for (const e of entry.removed) putEvent(this.project, e);
    entry.hooks?.undo?.();
    this._restore(entry.before, entry.keys);
    this.cursor = this._bound(this.cursor);
    this._sounding = entry.before.sounding ?? null;
    this._redo.push(entry);
    this._sync();
    return {
      added: entry.removed.map(copyEvent), removed: entry.added.map(copyEvent), audition: null,
      message: `Undo ${entry.label}`, label: entry.label, wrapped: false,
    };
  }

  /** Ctrl+Shift+Z / Ctrl+Y. */
  redo() {
    const entry = this._redo.pop();
    if (!entry) return emptyChange('Nothing to redo');
    for (const e of entry.removed) removeEvent(this.project, e.voice, e.pos);
    for (const e of entry.added) putEvent(this.project, e);
    entry.hooks?.redo?.();
    this._restore(entry.after, entry.keys);
    this.cursor = this._bound(this.cursor);
    this._sounding = entry.after.sounding ?? null;
    this._undo.push(entry);
    this._sync();
    return {
      added: entry.added.map(copyEvent), removed: entry.removed.map(copyEvent), audition: null,
      message: `Redo ${entry.label}`, label: entry.label, wrapped: false,
    };
  }

  // ---- navigation (not undoable) -----------------------------------------

  /** Click on a beat or a fractional position. @returns the new cursor */
  setCursor(pos) {
    const p = +pos;
    if (Number.isFinite(p)) this.cursor = this._bound(p);
    this._sync();
    return this.cursor;
  }

  /** Any step length in beats (clamped to [STEP_MIN, STEP_MAX]). @returns the new step */
  setStep(beats) {
    const b = +beats;
    if (b > 0) this.step = clampStep(b);
    this._sync();
    return this.step;
  }

  /** [ */
  halveStep() { return this.setStep(this.step / 2); }

  /** ] */
  doubleStep() { return this.setStep(this.step * 2); }

  /** T: triplets make the effective step 2/3 of the step. @returns the new flag */
  toggleTriplet() {
    this.triplet = !this.triplet;
    this._sync();
    return this.triplet;
  }

  /** Tab: the active clip cycles; the active voice follows that clip's voice. */
  switchClip(dir = +1) {
    const n = this.clipIds.length;
    if (n < 2) return emptyChange(n ? 'Only one clip' : 'No clips', 'switch clip');
    const i = this.clipIds.indexOf(this.activeClip);
    const step = dir < 0 ? -1 : 1;
    this.activeClip = this.clipIds[(((i < 0 ? 0 : i) + step) % n + n) % n];
    this.activeVoice = this.clipVoices[this.activeClip] ?? 1;
    this._sync();
    return emptyChange(`Clip ${this.activeClip} on voice ${this.activeVoice}`, 'switch clip');
  }

  /** Number keys: the active voice, recorded as the active clip's voice. */
  setVoice(n) {
    const v = Math.round(+n);
    if (!(v >= 1)) return emptyChange(`Voice ${n} does not exist`, 'voice');
    this.activeVoice = v;
    if (this.activeClip) this.clipVoices[this.activeClip] = v;
    this._sync();
    // Spec-compliant, but say when two clips now share a home voice: Tab no
    // longer separates them and one clip's placement replaces the other's.
    const sharing = this.clipIds.filter((id) => id !== this.activeClip && this.clipVoices[id] === v);
    if (sharing.length) {
      const list = sharing.join(', ');
      return emptyChange(`Voice ${v}, shared with clip ${list}: Tab no longer separates them, and a placement replaces the other clip's at the same position`, 'voice');
    }
    return emptyChange(`Voice ${v}`, 'voice');
  }

  /** Point a clip's pointer at a syllable index (wraps). Use inside applyEdit to make it undoable. */
  setPointer(clipId, index) {
    const n = this._sylCount(clipId);
    if (!n) return;
    const i = Math.round(+index);
    this.pointers[clipId] = ((i % n) + n) % n;
    this._sync();
  }

  /**
   * Record the syllable R repeats for a clip (any clip's syllable, as a tray
   * pick allows), or clear it with null. Unknown ids are ignored. Use inside
   * applyEdit to make it undoable.
   */
  setLastUsed(clipId, syllableId) {
    if (!this.clipIds.includes(clipId)) return;
    if (syllableId === null) this.lastUsed[clipId] = null;
    else if (this._find(syllableId)) this.lastUsed[clipId] = syllableId;
    else return;
    this._sync();
  }

  // ---- editor commands --------------------------------------------------

  /**
   * Run an editor command as one undoable step: `fn(project, loop)` may add,
   * remove or mutate events (drag, delete, swap, override, propagation) and
   * may move pointers or the cursor through the loop. The events it changed
   * are found by diffing, so an in-place edit is recorded as remove + add.
   * Undo restores only the loop fields fn changed.
   *
   * When fn leaves two events at one (voice, pos), the one it changed or
   * added wins over the one it left alone, so an in-place drag onto an
   * occupied position replaces what was there in either direction (spec
   * "Voices"). Invalid events (no finite pos, voice below 1, a place without
   * a syllable) are dropped and the Change message says so.
   *
   * `hooks.undo` / `hooks.redo` run on undo and redo for state outside the
   * project, such as the song's beats after a grid correction.
   * If fn throws, the project and loop are restored and the error rethrown.
   * @returns {object} a Change
   */
  applyEdit(label, fn, hooks = null) {
    const events = this.project.events;
    const beforeEvents = events.map(copyEvent);
    const beforeSigs = beforeEvents.map(eventSig);
    const before = this._snap();
    try {
      fn(this.project, this);
    } catch (err) {
      if (this.project.events !== events) this.project.events = events;
      setArray(events, beforeEvents);
      this._restore(before);
      this._sync();
      throw err;
    }
    // fn may have replaced the array; keep the original identity.
    if (this.project.events !== events) {
      const replacement = this.project.events;
      this.project.events = events;
      setArray(events, Array.isArray(replacement) ? replacement : []);
    }
    let dropped = 0;
    if (!isNormalized(events)) {
      const counts = new Map();
      for (const s of beforeSigs) counts.set(s, (counts.get(s) || 0) + 1);
      const changed = new Uint8Array(events.length);
      for (let i = 0; i < events.length; i++) {
        if (!validEvent(events[i])) continue;
        const s = eventSig(events[i]);
        const c = counts.get(s) || 0;
        if (c > 0) counts.set(s, c - 1); else changed[i] = 1;
      }
      const r = normalizeEventList(events, changed);
      setArray(events, r.events);
      dropped = r.invalid;
    }

    const afterSigs = events.map(eventSig);
    const pool = new Map();
    beforeSigs.forEach((s, i) => {
      if (!pool.has(s)) pool.set(s, []);
      pool.get(s).push(i);
    });
    const added = [];
    afterSigs.forEach((s, i) => {
      const list = pool.get(s);
      if (list?.length) list.pop(); else added.push(events[i]);
    });
    const removed = [];
    for (const list of pool.values()) for (const i of list) removed.push(beforeEvents[i]);

    const message = dropped ? `${dropped} invalid event${dropped === 1 ? '' : 's'} dropped` : null;
    const after = this._snap();
    const keys = STATE_KEYS.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    if (!added.length && !removed.length && !keys.length && !hooks) {
      this._sync();
      return emptyChange(message, label);
    }
    this._record(label, before, added, removed, { kind: 'edit', keys, hooks });
    return { added: added.map(copyEvent), removed: removed.map(copyEvent), audition: null, message, label, wrapped: false };
  }

  /**
   * Move every event and the cursor through a gridEdit `mapPos`, as one
   * undoable step, so placements keep their musical moment after a tempo
   * change or a re-indexed tap region. Two events of one voice that land on
   * the same position keep the later one, and the message says how many
   * were merged.
   */
  remapPositions(label, mapPos, hooks = null) {
    let merged = 0;
    const change = this.applyEdit(label, (project, loop) => {
      // remapEvent also scales a hold, so it keeps its musical end.
      const moved = project.events.map((e) => remapEvent(e, mapPos));
      const r = normalizeEventList(moved);
      merged = r.merged;
      setArray(project.events, r.events);
      loop.cursor = canonicalPos(mapPos(loop.cursor));
      // The Hold anchor is in the old beats: move it with everything else.
      const a = loop._sounding;
      if (a) loop._sounding = { voice: a.voice, pos: canonicalPos(mapPos(a.pos)), until: canonicalPos(mapPos(a.until)) };
    }, hooks);
    if (merged) change.message = `${merged} event${merged === 1 ? '' : 's'} merged onto a shared position`;
    return change;
  }
}
