// Transport: plays the song and the placed syllables on one clock (UI.md
// "Services"), and auditions each keypress.
//
// It is the policy layer over PreviewEngine, which owns the one lookahead
// scheduler (25 ms timer, 150 ms ahead, AudioBufferSourceNode.start(when,
// offset)). The transport turns the render plan into preview items, picking
// the fitted buffer of an entry when the Renderer has it and the raw slice
// detuned by Web Audio when it does not, and swaps a fitted render in as soon
// as it arrives. The engine's swap never double-plays: a raw source that has
// not started is cancelled, one that is sounding is left to finish.
//
// A raw slice played with detune also plays faster or slower (detune is a
// rate change), so it starts at anchorTime − leadIn / rate: its anchor still
// lands on the beat.
//
// Lead-ins: a play starts early enough for the lead-in of every syllable
// anchored at or after its start (paddedStart), so a syllable on the first
// beat is heard whole. From the song start that pads the start with silence
// (spec "Length": preview pads). A loop pass replays its first syllables'
// lead-ins over the end of the previous pass, as pickups.

import { RawCache } from './renderer.js';

/** Events after which a running play re-reads the plan. */
const STATE_EVENTS = ['loaded', 'events', 'song', 'clips', 'project', 'plan'];

/**
 * The preview item of a plan entry (PreviewEngine setPlan format).
 * @param {object} entry plan entry
 * @param {AudioBuffer|null} fitted the shaped fitted buffer, or null
 * @param {{ buffer: AudioBuffer, detuneCents: number, leadIn: number }|null} raw the instant preview
 * @returns {object|null}
 */
export function itemFor(entry, fitted, raw) {
  if (!entry || entry.missing) return null;
  const duckStart = entry.audioStart;
  const duckEnd = entry.soundEnd ?? entry.truncateAt ?? entry.audioEnd;
  if (fitted) {
    // Truncation and fades are baked into the fitted buffer.
    return { key: entry.key, kind: 'fit', buffer: fitted, detuneCents: 0, start: entry.audioStart, end: entry.audioStart + fitted.duration, anchor: entry.anchorTime, stopAt: null, duckStart, duckEnd };
  }
  if (raw?.buffer) {
    const cents = raw.detuneCents || 0;
    const rate = 2 ** (cents / 1200);
    const start = entry.anchorTime - (raw.leadIn ?? entry.leadIn) / rate;
    return { key: entry.key, kind: 'raw', buffer: raw.buffer, detuneCents: cents, start, end: start + raw.buffer.duration / rate, anchor: entry.anchorTime, stopAt: entry.truncateAt ?? null, duckStart, duckEnd };
  }
  return null;
}

/**
 * Where playback from `from` really starts: early enough for the lead-in of
 * every syllable whose anchor is at or after `from` (and before `until`), so
 * a syllable on the first beat is heard whole. From the song start (from ≤ 0)
 * every lead-in counts, which pads the start with silence (spec "Length").
 */
export function paddedStart(from, plan, until = Infinity) {
  if (!plan?.length) return from;
  let s = from;
  for (const e of plan) {
    if (e.missing || !(e.audioStart < s)) continue;
    if (from <= 0 || (e.anchorTime >= from && e.anchorTime < until)) s = e.audioStart;
  }
  return s;
}

export class Transport extends EventTarget {
  /**
   * @param {object} state AppState
   * @param {import('./preview.js').PreviewEngine} preview
   * @param {import('./renderer.js').Renderer|null} renderer
   */
  constructor(state, preview, renderer = null) {
    super();
    this.state = state;
    this.preview = preview;
    this.renderer = renderer;
    this.raw = renderer ? null : new RawCache();
    this._opts = null;
    this._queued = false;
    this._unsubs = [];
    if (state?.subscribe) {
      this._unsubs.push(state.subscribe(['loaded', 'bed'], (d, type) => {
        if (type === 'loaded') { this.stop(); this.raw?.clear(); }
        this.preview.setBed(state.bedOrSong || null);
        this._pushGains();
      }));
      this._unsubs.push(state.subscribe('mix', () => this._pushGains()));
      this._unsubs.push(state.subscribe(STATE_EVENTS, (d, type) => {
        if (type === 'clips') this.raw?.clear();
        if (this.playing) this._queueRefresh();
      }));
    }
    if (renderer) {
      const onRendered = (e) => this._onRendered(e.detail);
      renderer.addEventListener('rendered', onRendered);
      this._unsubs.push(() => renderer.removeEventListener('rendered', onRendered));
    }
    this._unsubs.push(preview.onTick((pos) => this.dispatchEvent(new CustomEvent('tick', { detail: { pos } }))));
    const onState = (e) => {
      if (!e.detail.playing) this._opts = null;
      this.dispatchEvent(new CustomEvent('state', { detail: e.detail }));
    };
    preview.addEventListener('state', onState);
    this._unsubs.push(() => preview.removeEventListener('state', onState));
    if (state?.isOpen) {
      preview.setBed(state.bedOrSong || null);
      this._pushGains();
    }
  }

  _pushGains() {
    const m = this.state?.project?.mix;
    if (m) this.preview.setGains({ songDb: m.song_gain_db ?? 0, vocalDb: m.vocal_gain_db ?? 0, duckDb: m.duck_db ?? 0 });
  }

  get playing() { return this.preview.playing; }

  /** Song seconds being heard (the last position after a stop). */
  position() { return this.preview.currentTime(); }

  _rawFor(entry) {
    if (this.renderer) return this.renderer.rawFor(entry);
    return this.raw.get(entry, this.state?.clipById?.(entry.clipId));
  }

  _itemFor(entry) {
    const fitted = this.renderer?.bufferFor(entry) || null;
    return itemFor(entry, fitted, fitted ? null : this._rawFor(entry));
  }

  _items() {
    const plan = this.state?.isOpen ? this.state.plan || [] : [];
    const out = [];
    for (const e of plan) {
      const it = this._itemFor(e);
      if (it) out.push(it);
    }
    return out;
  }

  /**
   * Play the bed and the vocal line.
   * @param {{ from?: number, to?: number|null, loop?: boolean, solo?: 'vocal'|'song'|null, metronome?: boolean }} [opts]
   *   from defaults to the cursor. loop: repeat [from, to] (to defaults to the
   *   end of the section containing from).
   */
  play({ from = null, to = null, loop = false, solo = null, metronome = false } = {}) {
    const st = this.state;
    const plan = st?.isOpen ? st.plan || [] : [];
    let start = Number.isFinite(from) ? from : (st?.grid && st.loop ? st.grid.timeAt(st.loop.cursor ?? 0) : 0);
    let end = Number.isFinite(to) ? to : null;
    if (loop && end == null && st?.grid) {
      const pos = st.grid.posAt(start);
      const sec = st.sections.find((s) => pos >= s.start_beat - 1e-6 && pos < s.end_beat - 1e-6) || st.sections[st.sections.length - 1];
      if (sec) end = st.grid.timeAt(sec.end_beat);
    }
    const loopRegion = loop && end != null && end > start ? [start, end] : null;
    start = paddedStart(start, plan, loopRegion ? end : Infinity);
    // Fitted renders of what is about to play jump the queue.
    if (this.renderer && plan.length) {
      const upTo = end ?? Infinity;
      const soon = plan.filter((e) => !e.missing && e.soundEnd > start && e.audioStart < upTo && !this.renderer.bufferFor(e));
      if (soon.length) this.renderer.ensure(soon, 'now');
    }
    this.preview.setPlan(this._items());
    this._opts = { from: start, to: end, loop: !!loop, solo, metronome };
    return this.preview.playFrom(start, {
      to: end,
      loop: loopRegion,
      solo,
      metronome,
      grid: st?.grid ? { times: st.grid.times, beats: st.grid.beats } : null,
    });
  }

  stop() {
    this.preview.stop();
    this._opts = null;
  }

  /** Play / stop. */
  toggle(opts) {
    if (this.playing) { this.stop(); return null; }
    return this.play(opts);
  }

  /** Spec P: play from one bar before `pos` (beats). */
  playContext(pos, opts = {}) {
    const g = this.state?.grid;
    if (!g) return null;
    const p = Number.isFinite(pos) ? pos : (this.state.loop?.cursor ?? 0);
    const bar = g.barAt(p);
    return this.play({ ...opts, from: g.timeAt(p - (bar?.meter || 4)) });
  }

  /** Play (or loop) one section by index. */
  playSection(index, { loop = false, solo = null, metronome = false } = {}) {
    const st = this.state;
    const sec = st?.sections?.[index];
    if (!sec || !st.grid) return null;
    return this.play({ from: st.grid.timeAt(sec.start_beat), to: st.grid.timeAt(sec.end_beat), loop, solo, metronome });
  }

  /**
   * The keypress playback: the fitted buffer when it is ready, else the raw
   * slice detuned to the target. Accepts a plan entry or a place event
   * ({ voice, pos }), e.g. a loop Change's `audition`.
   * @returns {{ kind: 'fit'|'raw', calledAt: number, when: number, duration: number }|null}
   */
  audition(entryOrEvent) {
    const entry = this._entryOf(entryOrEvent);
    if (!entry || entry.missing) return null;
    const fitted = this.renderer?.bufferFor(entry) || null;
    if (fitted) {
      const info = this.preview.audition(fitted);
      return info && { kind: 'fit', key: entry.key, ...info };
    }
    const raw = this._rawFor(entry);
    if (!raw) return null;
    const info = this.preview.audition({ buffer: raw.buffer, detuneCents: raw.detuneCents });
    return info && { kind: 'raw', key: entry.key, ...info };
  }

  _entryOf(x) {
    if (!x) return null;
    if (Number.isFinite(x.audioStart) && x.key != null) return x;
    if (!Number.isFinite(+x.pos) || x.voice == null) return null;
    const key = `${x.voice}@${+x.pos}`;
    return (this.state?.plan || []).find((e) => e.key === key) || null;
  }

  _onRendered(key) {
    if (!this.playing) return;
    const entry = (this.state?.plan || []).find((e) => e.key === key);
    const item = entry ? this._itemFor(entry) : null;
    if (item) this.preview.updateItem(key, item);
  }

  _queueRefresh() {
    if (this._queued) return;
    this._queued = true;
    queueMicrotask(() => {
      this._queued = false;
      if (this.playing) this.preview.setPlan(this._items());
    });
  }

  dispose() {
    for (const u of this._unsubs.splice(0)) u();
  }
}
