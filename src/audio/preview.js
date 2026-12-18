// PreviewEngine: one AudioContext that plays the bed and the vocal line on
// one clock (ARCHITECTURE "audio/*", spec "Playback, mix and export").
//
//   bed source ─► session bed gain (solo) ─► duck gain (automation) ─► song gain ─┐
//   vocal sources ─► per-source gain (cuts) ─► session vocal gain (solo) ─┐       │
//   auditions ─────────────────────────────────────────────────────────────┴► vocal gain ─► limiter ─► trim ─┤
//   metronome and scheduleClicks clicks ─► session click gain ─► click gain ─────────────────────────────────┴► master
//   auditionChord oscillators ─► chord gain ─────────────────────────────────────────────────────────────────────► master
//   master ─► master limiter ─► master trim ─► destination
//
// Scheduling is a lookahead scheduler: a 25 ms timer schedules every source
// that starts within the next 150 ms with AudioBufferSourceNode.start(when,
// offset), so starts are sample-accurate against the bed whatever the timer
// jitter. The timer runs in a tiny worker because Chrome throttles
// main-thread timers in a background tab to once a second, which would
// starve a 150 ms lookahead.
//
// The limiter is a DynamicsCompressorNode, and Chrome's compressor delays its
// output by a fixed 6 ms pre-delay and adds about +0.57 dB of make-up gain at
// any level. Both are measured once per context (an OfflineAudioContext
// render) and compensated: vocal sources start that much early and a trim
// gain undoes the make-up, so a syllable lands where the plan puts it.
//
// A second, identical limiter sits on the master, as the export's master
// limiter does (Settled decisions "Export loudness": the vocal-bus limiter
// alone lets a loud bed plus a +6 dB vocal clip). It delays bed, vocals and
// clicks alike, so alignment is untouched; currentTime() subtracts its delay
// so the playhead still shows what is heard, and a second trim undoes its
// make-up so the preview balance matches the file.
//
// Every play gets its own session: its own clock, gain nodes and duck
// automation. Stopping fades the session out and drops it, so a new play
// never inherits automation or stray sources from the last one.
//
// The pure parts (PassClock, windowStarts, beatRange, DuckPlanner) are
// exported for unit tests; nothing touches a browser global at module load.

import { dbToGain } from './mixdown.js';

export const SCHEDULE_INTERVAL_MS = 25;
export const LOOKAHEAD_S = 0.150;
export const DUCK_ATTACK_S = 0.010;
export const DUCK_RELEASE_S = 0.120;
export const MAX_DUCK_DB = 12;
/** Lead time of the first scheduled window: covers the compressor delay and one late timer tick. */
export const START_DELAY_S = 0.06;
/** A source cut at a pass end, a hard rest or a delete fades over this long. */
const CUT_FADE_S = 0.005;
const STOP_FADE_S = 0.008;
/** Chrome's DynamicsCompressor pre-delay and make-up gain, until measured. */
const COMP_DELAY_DEFAULT_S = 0.006;
const COMP_MAKEUP_DEFAULT = 1.0678;
const MAX_AUDITIONS = 8;
const TRACE_MAX = 4096;

// ---- pure scheduling helpers ------------------------------------------------

/**
 * Song time ↔ context time for one play. Pass 0 runs from `from` to the end
 * (`to`, or the loop end); with a loop [a, b], pass k ≥ 1 replays [a, b).
 * Pass 0 of a loop may start before `a` (a pre-roll for lead-ins), never at
 * or after `b`.
 */
export class PassClock {
  /** @param {{ t0: number, from: number, to?: number, loop?: [number, number]|null }} opts */
  constructor({ t0, from, to = Infinity, loop = null }) {
    this.t0 = t0;
    this.loop = loop && loop[1] > loop[0] ? { a: loop[0], b: loop[1] } : null;
    this.from = this.loop && from >= this.loop.b ? this.loop.a : from;
    this.to = this.loop ? this.loop.b : to;
    this._p0 = this._make(0);
  }

  _make(index) {
    if (index === 0) {
      return { index: 0, songStart: this.from, songEnd: this.to, ctxStart: this.t0, ctxEnd: this.t0 + (this.to - this.from) };
    }
    const { a, b } = this.loop;
    const len = b - a;
    const ctxStart = this.t0 + (b - this.from) + (index - 1) * len;
    return { index, songStart: a, songEnd: b, ctxStart, ctxEnd: ctxStart + len };
  }

  pass(index) {
    return index === 0 ? this._p0 : this._make(index);
  }

  /** Context time at which a non-looping play reaches its end (Infinity when looping or open-ended). */
  get endCtx() {
    return this.loop ? Infinity : this._p0.ctxEnd;
  }

  passIndexAt(c) {
    if (!this.loop || c < this._p0.ctxEnd) return 0;
    return 1 + Math.floor((c - this._p0.ctxEnd) / (this.loop.b - this.loop.a));
  }

  /** Song time heard at context time c (before t0: counts back from `from`). */
  songAt(c) {
    const p = this.pass(this.passIndexAt(c));
    return p.songStart + (c - p.ctxStart);
  }

  ctxAt(pass, song) {
    return pass.ctxStart + (song - pass.songStart);
  }

  /**
   * Song windows covered by the context window [c0, c1), one per pass it
   * touches. A loop pass k ≥ 1 is also touched `pre` seconds before it
   * begins, so the lead-ins of its first syllables (pickups) can start
   * before the pass, at the end of the previous one; songA is then below the
   * pass's songStart. atPassStart marks the window containing the pass start.
   * @returns {Array<{ pass: object, songA: number, songB: number, atPassStart: boolean, pre: number }>}
   */
  windows(c0, c1, pre = 0) {
    const out = [];
    if (!(c1 > c0)) return out;
    for (let i = this.passIndexAt(Math.max(c0, this.t0)); ; i++) {
      const p = this.pass(i);
      const lead = i > 0 ? pre : 0;
      if (p.ctxStart - lead >= c1) break;
      const x0 = Math.max(c0, p.ctxStart - lead);
      const x1 = Math.min(c1, p.ctxEnd);
      if (x1 > x0) {
        out.push({ pass: p, songA: p.songStart + (x0 - p.ctxStart), songB: p.songStart + (x1 - p.ctxStart), atPassStart: x0 <= p.ctxStart && p.ctxStart < x1, pre: lead });
      }
      if (!this.loop) break;
    }
    return out;
  }
}

/** First index with items[i].start >= t (items sorted by start). */
export function lowerBound(items, t) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].start < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** A lead-in that begins before `passStart` while its anchor lands in the pass. */
function isPickup(it, passStart, pre) {
  return pre > 0 && (it.anchor ?? it.start) >= passStart && it.start >= passStart - pre;
}

/**
 * The sources to start for one song window of a pass. Items (sorted by
 * `start`, song seconds) starting in [songA, songB) start at their own time.
 * Below the pass start (songA < passStart, a loop pass's pre-roll) only
 * pickups start: items whose anchor (`anchor`, song seconds) lies in the
 * pass. In the window holding the pass start, items already sounding there
 * that are not pickups (a tail from before the pass, or any lead-in when
 * there is no pre-roll) start at the pass start, `offset` seconds in.
 * @returns {Array<{ item: object, songStart: number, offset: number }>}
 */
export function windowStarts(items, songA, songB, passStart, atPassStart, pre = 0) {
  const out = [];
  if (songA < passStart) {
    const hi = Math.min(songB, passStart);
    for (let i = lowerBound(items, songA); i < items.length && items[i].start < hi; i++) {
      if (isPickup(items[i], passStart, pre)) out.push({ item: items[i], songStart: items[i].start, offset: 0 });
    }
  }
  if (atPassStart) {
    for (let i = 0; i < items.length && items[i].start < passStart; i++) {
      const it = items[i];
      if (isPickup(it, passStart, pre)) continue;
      const end = Math.min(it.end, it.stopAt ?? Infinity);
      if (end > passStart) out.push({ item: it, songStart: passStart, offset: passStart - it.start });
    }
  }
  for (let i = lowerBound(items, Math.max(songA, passStart)); i < items.length && items[i].start < songB; i++) {
    out.push({ item: items[i], songStart: items[i].start, offset: 0 });
  }
  return out;
}

/**
 * Every source start for the context window [c0, c1): what one scheduler
 * tick does, minus the Web Audio calls. Consecutive windows yield each item
 * once per pass.
 * @returns {Array<{ pass: object, item: object, songStart: number, offset: number }>}
 */
export function scheduleSpan(clock, items, c0, c1, pre = 0) {
  const out = [];
  for (const w of clock.windows(c0, c1, pre)) {
    for (const st of windowStarts(items, w.songA, w.songB, w.pass.songStart, w.atPassStart, w.pre)) {
      out.push({ pass: w.pass, ...st });
    }
  }
  return out;
}

/**
 * How far a loop pass pre-rolls: the longest lead-in among items (seconds,
 * capped), plus 1 ms so the longest one is not lost to rounding at the edge
 * of the pre-roll window. 0 when nothing has a lead-in.
 */
export function maxLeadIn(items, cap = 2) {
  let m = 0;
  for (const it of items) {
    const l = (it.anchor ?? it.start) - it.start;
    if (l > m) m = l;
  }
  return m > 0 ? Math.min(cap, m) + 0.001 : 0;
}

/** [i0, i1): indices of beat times in [a, b) (times ascending). */
export function beatRange(times, a, b) {
  const lb = (t) => {
    let lo = 0, hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  return [lb(a), lb(b)];
}

/**
 * Bed ducking as AudioParam automation, built incrementally while spans are
 * scheduled in time order. It follows mixdown's slew model exactly: the gain
 * falls toward `floor` at (1 − floor)/attack per second while any span
 * sounds, and climbs back at (1 − floor)/release per second after the last
 * one ends, so preview and export duck the same way.
 *
 * A merged span's release is only committed once the scheduler's horizon has
 * passed its end (no later span can still join it). Ops are plain records so
 * tests can replay them: { type: 'hold', t, v } (cancelAndHoldAtTime(t) then
 * setValueAtTime(v, t)) and { type: 'ramp', t, v } (linearRampToValueAtTime).
 */
export class DuckPlanner {
  constructor({ floor = 1, attack = DUCK_ATTACK_S, release = DUCK_RELEASE_S, t = 0 } = {}) {
    this.floor = floor;
    this.attack = attack;
    this.release = release;
    this.open = false;
    this.end = -Infinity;
    // The last ramp: (tA, vA) → (tB, vB), constant vB after tB.
    this.seg = { tA: t, vA: 1, tB: t, vB: 1 };
  }

  valueAt(t) {
    const s = this.seg;
    if (t <= s.tA) return s.vA;
    if (t >= s.tB) return s.vB;
    return s.vA + ((s.vB - s.vA) * (t - s.tA)) / (s.tB - s.tA);
  }

  /** A span [ws, we) of vocal sound. Spans must arrive in (roughly) ascending ws. */
  addSpan(ws, we) {
    if (!(we > ws) || this.floor >= 1) return [];
    if (this.open && ws <= this.end) {
      if (we > this.end) this.end = we;
      return [];
    }
    const ops = this.open ? this._release() : [];
    const t = Math.max(ws, this.seg.tA);
    const v = this.valueAt(t);
    // abs: after a shallower depth is set mid-play the gain can sit below the new floor.
    const reach = t + (this.attack * Math.abs(v - this.floor)) / (1 - this.floor);
    ops.push({ type: 'hold', t, v }, { type: 'ramp', t: reach, v: this.floor });
    this.seg = { tA: t, vA: v, tB: reach, vB: this.floor, floor: this.floor };
    this.open = true;
    this.end = Math.max(we, t);
    return ops;
  }

  /** Commit the release of the open span once nothing scheduled later can join it. */
  commit(horizon) {
    return this.open && this.end < horizon ? this._release() : [];
  }

  _release() {
    return this._releaseFrom(Math.max(this.end, this.seg.tA));
  }

  /**
   * Ducking switched off (floor 1) mid-play: release from `t` instead of at
   * the span's end, and drop any attack already queued after `t`. `v` is the
   * gain at `t` (the live param value when known).
   */
  cancel(t, v = this.valueAt(t)) {
    if (!this.open && this.seg.vB >= 1 && t >= this.seg.tA) return [];
    return this._releaseFrom(t, v);
  }

  _releaseFrom(t, v = this.valueAt(t)) {
    // The release slope belongs to the depth the span opened with; the
    // current floor may since have changed (to 1 when ducking is turned
    // off, where 1 − floor would make the ramp time infinite).
    const depth = 1 - (this.seg.floor ?? this.floor);
    const reach = depth > 1e-9 ? t + (this.release * Math.max(0, 1 - v)) / depth : t;
    this.seg = { tA: t, vA: v, tB: reach, vB: 1, floor: this.seg.floor };
    this.open = false;
    this.end = -Infinity;
    return [{ type: 'hold', t, v }, { type: 'ramp', t: reach, v: 1 }];
  }
}

/** Replays planner ops on an AudioParam; times in the past are moved to `now`. */
function applyDuckOps(param, ops, now) {
  for (const op of ops) {
    const t = Math.max(op.t, now);
    if (op.type === 'hold') {
      if (param.cancelAndHoldAtTime) param.cancelAndHoldAtTime(t);
      else param.cancelScheduledValues(t);
      param.setValueAtTime(op.v, t);
    } else {
      param.linearRampToValueAtTime(op.v, t);
    }
  }
}

/** A periodic tick from a worker (not throttled in background tabs), or setInterval if workers are unavailable. */
function makeTicker(ms, fn) {
  try {
    const src = 'let id=null;onmessage=(e)=>{clearInterval(id);id=e.data>0?setInterval(()=>postMessage(0),e.data):null;};';
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const w = new Worker(url);
    w.onmessage = fn;
    return { start: () => w.postMessage(ms), stop: () => w.postMessage(0), dispose: () => { w.terminate(); URL.revokeObjectURL(url); } };
  } catch {
    let id = null;
    return { start: () => { clearInterval(id); id = setInterval(fn, ms); }, stop: () => { clearInterval(id); id = null; }, dispose: () => clearInterval(id) };
  }
}

function sameSound(a, b) {
  return a.buffer === b.buffer && a.start === b.start && (a.detuneCents || 0) === (b.detuneCents || 0) && (a.stopAt ?? null) === (b.stopAt ?? null);
}

function rateOf(item) {
  return item.detuneCents ? 2 ** (item.detuneCents / 1200) : 1;
}

/** One short click per beat, louder and higher on downbeats. */
function clickBuffer(ctx, freq, amp) {
  const sr = ctx.sampleRate;
  const n = Math.round(0.03 * sr);
  const buf = ctx.createBuffer(1, n, sr);
  const x = buf.getChannelData(0);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr) * Math.exp(-i / (0.006 * sr));
  return buf;
}

/** Fade a gain to 0 over CUT_FADE_S from now and stop its sources just after (ended ones are ignored). */
function fadeStop(ctx, gain, nodes) {
  const now = ctx.currentTime;
  try {
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value, now);
    gain.gain.linearRampToValueAtTime(0, now + CUT_FADE_S);
  } catch { /* disconnected */ }
  for (const n of nodes) {
    try { n.stop(now + CUT_FADE_S + 0.001); } catch { /* ended */ }
  }
}

function compressor(ctx) {
  const c = ctx.createDynamicsCompressor();
  c.threshold.value = -1;
  c.knee.value = 0;
  c.ratio.value = 20;
  c.attack.value = 0.001;
  c.release.value = 0.1;
  return c;
}

// ---- engine -----------------------------------------------------------------

/**
 * Plan items given to setPlan: { key, start, end, anchor, buffer, detuneCents?,
 * stopAt?, duckStart, duckEnd, kind? }, song seconds. `anchor` is where the
 * syllable's anchor lands (pickups at a loop start are told apart by it). `start` is where buffer sample 0
 * plays and `end` where its last sample plays (start + duration / rate); the
 * duck span is the entry's own sound (audioStart … soundEnd) so the bed ducks
 * the same whether the raw or the fitted buffer plays. stopAt cuts it (a hard rest).
 */
export class PreviewEngine extends EventTarget {
  /** @param {{ sampleRate?: number|null, latencyHint?: string }} [opts] */
  constructor({ sampleRate = null, latencyHint = 'interactive' } = {}) {
    super();
    this._opts = { sampleRate, latencyHint };
    this._ctx = null;
    this._bed = null;
    this._items = [];
    this._byKey = new Map();
    this._gains = { songDb: 0, vocalDb: 0, duckDb: 0 };
    this._session = null;
    this._lastPos = 0;
    this._ticks = new Set();
    this._raf = 0;
    this._auditions = [];
    this._ticker = null;
    /** Seconds the vocal limiter delays its output (measured per context). */
    this.vocalLatency = COMP_DELAY_DEFAULT_S;
    this.makeupGain = COMP_MAKEUP_DEFAULT;
    this.measured = null;
    /** Debug: when true, every scheduled vocal source is logged to `trace`. */
    this.tracing = false;
    this.trace = [];
    this.lastAudition = null;
    this.lastChordAudition = null;
  }

  /** The AudioContext, created on first use (so no autoplay warning before the user acts). */
  get ctx() {
    if (!this._ctx) this._build();
    return this._ctx;
  }

  get context() { return this.ctx; }

  _build() {
    const o = { latencyHint: this._opts.latencyHint };
    const sr = this._opts.sampleRate || this._bed?.sampleRate;
    if (sr) o.sampleRate = sr;
    let ctx;
    try { ctx = new AudioContext(o); } catch { ctx = new AudioContext(); }
    this._ctx = ctx;
    this._master = ctx.createGain();
    this._masterLimiter = compressor(ctx);
    this._masterTrim = ctx.createGain();
    this._masterTrim.gain.value = 1 / this.makeupGain;
    this._master.connect(this._masterLimiter);
    this._masterLimiter.connect(this._masterTrim);
    this._masterTrim.connect(ctx.destination);
    this._songGain = ctx.createGain();
    this._songGain.connect(this._master);
    this._vocalGain = ctx.createGain();
    this._limiter = compressor(ctx);
    this._trim = ctx.createGain();
    this._trim.gain.value = 1 / this.makeupGain;
    this._vocalGain.connect(this._limiter);
    this._limiter.connect(this._trim);
    this._trim.connect(this._master);
    this._clickGain = ctx.createGain();
    this._clickGain.gain.value = 0.5;
    this._clickGain.connect(this._master);
    this._applyGains(0);
    this._clicks = null;
    this._ticker = makeTicker(SCHEDULE_INTERVAL_MS, () => this._schedule());
    this.measured = this._measureLimiter().catch((e) => { console.warn('limiter measurement failed:', e?.message || e); return null; });
    if (typeof document !== 'undefined' && ctx.state !== 'running') {
      // Autoplay policy: the first gesture resumes a context made without one.
      const kick = () => {
        if (ctx.state === 'running') { document.removeEventListener('pointerdown', kick, true); document.removeEventListener('keydown', kick, true); return; }
        ctx.resume().catch(() => {});
      };
      document.addEventListener('pointerdown', kick, true);
      document.addEventListener('keydown', kick, true);
    }
  }

  /** Resume the context if the browser suspended it (call from a user gesture). */
  resume() {
    const ctx = this.ctx;
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    return ctx;
  }

  /**
   * Delay and gain of the limiter at low level, from a seeded noise burst
   * through an identical compressor offline (cross-correlation peak).
   */
  async _measureLimiter() {
    const sr = this._ctx.sampleRate;
    const n = 4096;
    const maxLag = Math.min(2048, Math.round(0.03 * sr));
    // A fresh compressor's detector starts at zero and spends its first
    // ~0.1 s releasing up to unity; the live one has long settled when a
    // syllable plays. Lead with silence so the probe sees the settled gain.
    const settle = Math.round(0.5 * sr);
    const oc = new OfflineAudioContext(1, settle + n + maxLag, sr);
    const buf = oc.createBuffer(1, n, sr);
    const x = buf.getChannelData(0);
    let s = 0x2545f491;
    for (let i = 0; i < n; i++) {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
      x[i] = 0.05 * (((s >>> 0) / 4294967296) * 2 - 1);
    }
    const src = oc.createBufferSource();
    src.buffer = buf;
    src.connect(compressor(oc)).connect(oc.destination);
    src.start(settle / sr);
    const y = (await oc.startRendering()).getChannelData(0).subarray(settle);
    let best = 0, bestLag = 0;
    for (let lag = 0; lag <= maxLag; lag++) {
      let acc = 0;
      for (let i = 0; i < n; i++) acc += x[i] * y[i + lag];
      if (acc > best) { best = acc; bestLag = lag; }
    }
    let ex = 0, ey = 0;
    for (let i = 0; i < n; i++) { ex += x[i] * x[i]; ey += y[i + bestLag] * y[i + bestLag]; }
    const gain = ex > 0 ? Math.sqrt(ey / ex) : 1;
    this.vocalLatency = bestLag / sr;
    if (gain > 0.5 && gain < 2) {
      this.makeupGain = gain;
      this._trim.gain.value = 1 / gain;
      this._masterTrim.gain.value = 1 / gain;
    }
    return { latencySamples: bestLag, latency: this.vocalLatency, makeup: this.makeupGain, sampleRate: sr };
  }

  /** The bed (song or instrumental AudioBuffer, or null). A change while playing restarts from the same spot. */
  setBed(buffer) {
    if (buffer === this._bed) return;
    this._bed = buffer || null;
    if (this._session) {
      const s = this._session;
      this.playFrom(this.currentTime(), s.opts);
    }
  }

  get bed() { return this._bed; }

  /** Levels in dB; duck is the bed reduction under vocals, clamped to 0–12 dB. */
  setGains({ songDb, vocalDb, duckDb } = {}) {
    if (Number.isFinite(+songDb)) this._gains.songDb = +songDb;
    if (Number.isFinite(+vocalDb)) this._gains.vocalDb = +vocalDb;
    if (Number.isFinite(+duckDb)) this._gains.duckDb = Math.min(MAX_DUCK_DB, Math.max(0, +duckDb));
    if (this._ctx) this._applyGains(0.01);
    const s = this._session;
    if (s) {
      const floor = dbToGain(-this._gains.duckDb);
      if (floor >= 1 && s.duck.floor < 1 && this._ctx) {
        // Turning ducking off mid-play: release the bed now. Waiting for the
        // open span's commit would never happen (no span opens at floor 1)
        // and would leave the bed at the old depth until stop.
        const param = s.duckGain.gain;
        const now = this._ctx.currentTime;
        if (param.cancelAndHoldAtTime) param.cancelAndHoldAtTime(now);
        else param.cancelScheduledValues(now);
        const v = Math.min(1, Math.max(0, param.value));
        applyDuckOps(param, s.duck.cancel(now, v), now);
      }
      s.duck.floor = floor;
    }
  }

  _applyGains(tc) {
    const now = this._ctx.currentTime;
    const set = (param, v) => {
      const g = Number.isFinite(v) ? v : 0;
      if (tc > 0) param.setTargetAtTime(g, now, tc); else param.value = g;
    };
    set(this._songGain.gain, dbToGain(this._gains.songDb));
    set(this._vocalGain.gain, dbToGain(this._gains.vocalDb));
  }

  /**
   * The vocal items to play (see the class comment). While playing, changed
   * items swap in without double-play: a source that has not started yet is
   * cancelled and rescheduled; one already sounding keeps playing.
   */
  setPlan(items) {
    const list = (items || []).filter((it) => it && it.buffer && Number.isFinite(it.start) && Number.isFinite(it.end));
    list.sort((a, b) => a.start - b.start);
    this._items = list;
    this._byKey = new Map(list.map((it) => [it.key, it]));
    if (this._session) {
      if (this._session.clock.loop) this._session.pre = Math.max(this._session.pre, maxLeadIn(list));
      this._reconcile(null);
    }
  }

  /** Replace (or add) one item, e.g. a fitted render arriving for a raw preview. */
  updateItem(key, item) {
    const i = this._items.findIndex((it) => it.key === key);
    if (item && item.buffer) {
      if (i >= 0) this._items[i] = item; else this._items.push(item);
      if (i < 0 || (i > 0 && this._items[i - 1].start > item.start) || (i + 1 < this._items.length && this._items[i + 1].start < item.start)) {
        this._items.sort((a, b) => a.start - b.start);
      }
      this._byKey.set(key, item);
    } else if (i >= 0) {
      this._items.splice(i, 1);
      this._byKey.delete(key);
    }
    if (this._session) this._reconcile(new Set([key]));
  }

  get items() { return this._items; }

  get playing() { return !!this._session; }

  /**
   * Play from song time `sec`.
   * @param {number} sec
   * @param {{ loop?: [number, number]|null, to?: number|null, solo?: 'vocal'|'song'|null,
   *           metronome?: boolean, grid?: { times: ArrayLike<number>, beats?: Array<{downbeat: boolean}> }|null }} [opts]
   */
  playFrom(sec, opts = {}) {
    this.stop({ quiet: true });
    const ctx = this.resume();
    const { loop = null, solo = null, metronome = false, grid = null } = opts;
    const bedDur = this._bed ? this._bed.duration : 0;
    let lastEnd = 0;
    for (const it of this._items) lastEnd = Math.max(lastEnd, Math.min(it.end, it.stopAt ?? Infinity));
    const to = opts.to != null && Number.isFinite(+opts.to) ? +opts.to : Math.max(bedDur, lastEnd);
    const from = Number.isFinite(+sec) ? +sec : 0;
    const t0 = ctx.currentTime + START_DELAY_S;
    const clock = new PassClock({ t0, from, to: Math.max(to, from), loop: loop && loop[1] > loop[0] ? [loop[0], loop[1]] : null });

    const s = {
      opts: { ...opts },
      clock,
      solo,
      frontier: t0,
      sched: new Map(),
      clicks: new Set(),
      beats: metronome && grid?.times?.length ? grid : null,
      bedOut: ctx.createGain(),
      duckGain: ctx.createGain(),
      vocOut: ctx.createGain(),
      clickOut: ctx.createGain(),
      duck: new DuckPlanner({ floor: dbToGain(-this._gains.duckDb), t: t0 }),
      pre: clock.loop ? maxLeadIn(this._items) : 0,
      bedSrc: null,
      startedAt: performance.now(),
    };
    s.bedOut.connect(s.duckGain).connect(this._songGain);
    s.vocOut.connect(this._vocalGain);
    s.clickOut.connect(this._clickGain);
    if (solo === 'vocal') s.bedOut.gain.value = 0;
    if (solo === 'song') s.vocOut.gain.value = 0;
    s.duckGain.gain.setValueAtTime(1, t0);

    if (this._bed && solo !== 'vocal') {
      const src = ctx.createBufferSource();
      src.buffer = this._bed;
      src.connect(s.bedOut);
      const f = clock.from;
      // A lead-in before the song plays over silence: the bed starts late.
      const when = t0 + Math.max(0, -f);
      const offset = Math.max(0, f);
      if (clock.loop) {
        src.loop = true;
        src.loopStart = Math.max(0, clock.loop.a);
        src.loopEnd = Math.min(bedDur, clock.loop.b);
      }
      if (offset < bedDur || clock.loop) {
        src.start(when, Math.min(offset, bedDur));
        if (!clock.loop && Number.isFinite(clock.endCtx)) src.stop(Math.max(when, clock.endCtx));
        s.bedSrc = src;
      }
    }
    this._session = s;
    this._schedule();
    this._ticker.start();
    this._startTicks();
    this.dispatchEvent(new CustomEvent('state', { detail: { playing: true, from: clock.from } }));
    return { t0, from: clock.from, to: clock.to };
  }

  /** Stop playback (fades out over 8 ms). */
  stop({ quiet = false, ended = false } = {}) {
    const s = this._session;
    if (!s) return;
    this._lastPos = this.currentTime();
    this._session = null;
    this._ticker?.stop();
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    const ctx = this._ctx;
    const now = ctx.currentTime;
    for (const g of [s.bedOut, s.vocOut, s.clickOut]) {
      g.gain.cancelScheduledValues(now);
      g.gain.setValueAtTime(g.gain.value, now);
      g.gain.linearRampToValueAtTime(0, now + STOP_FADE_S);
    }
    const t = now + STOP_FADE_S + 0.002;
    const stopAt = (node) => { try { node.stop(t); } catch { /* already stopped */ } };
    if (s.bedSrc) stopAt(s.bedSrc);
    for (const rec of s.sched.values()) stopAt(rec.node);
    for (const c of s.clicks) stopAt(c);
    setTimeout(() => {
      for (const n of [s.bedOut, s.duckGain, s.vocOut, s.clickOut]) n.disconnect();
    }, 200);
    if (!quiet || ended) this.dispatchEvent(new CustomEvent('state', { detail: { playing: false, pos: this._lastPos, ended } }));
  }

  /** Song position being heard now (latency compensated); the last position when stopped. */
  currentTime() {
    const s = this._session;
    if (!s) return this._lastPos;
    const ctx = this._ctx;
    let c = ctx.currentTime;
    const ts = ctx.getOutputTimestamp?.();
    if (ts && ts.performanceTime > 0 && ts.contextTime > 0) {
      c = ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
    }
    // The master limiter delays everything by its pre-delay (same compressor as the vocal one).
    c -= this.vocalLatency;
    return s.clock.songAt(Math.max(c, s.clock.t0 - START_DELAY_S));
  }

  /** cb(songPos) on every animation frame while playing. Returns a remover. */
  onTick(cb) {
    this._ticks.add(cb);
    return () => this._ticks.delete(cb);
  }

  _startTicks() {
    if (typeof requestAnimationFrame !== 'function') return;
    const loop = () => {
      if (!this._session) { this._raf = 0; return; }
      const pos = this.currentTime();
      for (const cb of this._ticks) {
        try { cb(pos); } catch (e) { console.error(e); }
      }
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
  }

  /**
   * Play a clip now on the vocal bus (the keypress preview). Starts at the
   * next render quantum; never waits on anything.
   * @param {AudioBuffer|{buffer: AudioBuffer, detuneCents?: number}|{samples: Float32Array, sampleRate: number, detuneCents?: number}} src
   * @returns {{ calledAt: number, when: number, duration: number, detuneCents: number }|null}
   */
  audition(src) {
    const ctx = this.resume();
    let buffer = null;
    let detune = 0;
    if (typeof AudioBuffer !== 'undefined' && src instanceof AudioBuffer) buffer = src;
    else if (src?.buffer) { buffer = src.buffer; detune = +src.detuneCents || 0; }
    else if (src?.samples?.length) {
      buffer = ctx.createBuffer(1, src.samples.length, src.sampleRate || ctx.sampleRate);
      buffer.copyToChannel(src.samples, 0);
      detune = +src.detuneCents || 0;
    }
    if (!buffer) return null;
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    if (detune) node.detune.value = detune;
    const g = ctx.createGain();
    node.connect(g).connect(this._vocalGain);
    const calledAt = ctx.currentTime;
    node.start(0);
    const rec = { node, gain: g };
    this._auditions.push(rec);
    node.onended = () => {
      const i = this._auditions.indexOf(rec);
      if (i >= 0) this._auditions.splice(i, 1);
      node.disconnect();
      g.disconnect();
    };
    if (this._auditions.length > MAX_AUDITIONS) {
      // A burst of keypresses: fade the oldest instead of stacking without bound.
      const old = this._auditions.shift();
      old.gain.gain.setValueAtTime(old.gain.gain.value, calledAt);
      old.gain.gain.linearRampToValueAtTime(0, calledAt + CUT_FADE_S);
      try { old.node.stop(calledAt + CUT_FADE_S + 0.001); } catch { /* ended */ }
    }
    const info = {
      calledAt, when: calledAt, duration: buffer.duration / 2 ** (detune / 1200), detuneCents: detune, sampleRate: buffer.sampleRate, length: buffer.length,
      /** Fade this audition out now (CUT_FADE_S); harmless once it has ended. */
      stop: () => {
        const i = this._auditions.indexOf(rec);
        if (i >= 0) this._auditions.splice(i, 1);
        fadeStop(ctx, g, [node]);
      },
    };
    this.lastAudition = info;
    return info;
  }

  /**
   * Metronome clicks at song times on the current play session's click bus
   * (click gain, then the master limiter, like the metronome), e.g. a
   * count-in before the song starts. Times map through the session's first
   * pass, so they line up with the bed at the start play really used; times
   * already past are skipped. Stopping playback stops them too.
   * @param {Array<number|{t: number, downbeat?: boolean}>} songTimes
   * @returns {{ times: number[], when: number[], downbeats: boolean[], stop: () => void }|null} null when
   *   nothing is playing; downbeats[i] says whether click i got the downbeat sound
   */
  scheduleClicks(songTimes) {
    const s = this._session;
    if (!s) return null;
    const ctx = this._ctx;
    if (!this._clicks) this._clicks = { down: clickBuffer(ctx, 1760, 0.9), beat: clickBuffer(ctx, 1175, 0.6) };
    const pass = s.clock.pass(0);
    const now = ctx.currentTime;
    const times = [], when = [], downbeats = [], nodes = [];
    for (const x of songTimes || []) {
      const t = typeof x === 'number' ? x : +x?.t;
      if (!Number.isFinite(t)) continue;
      const at = s.clock.ctxAt(pass, t);
      if (at < now) continue;
      const src = ctx.createBufferSource();
      const down = typeof x === 'object' && !!x?.downbeat;
      src.buffer = down ? this._clicks.down : this._clicks.beat;
      src.connect(s.clickOut);
      src.start(at);
      s.clicks.add(src);
      src.onended = () => { s.clicks.delete(src); src.disconnect(); };
      nodes.push(src);
      times.push(t);
      when.push(at);
      downbeats.push(down);
    }
    return {
      times, when, downbeats,
      stop: () => {
        for (const n of nodes) {
          try { n.stop(); } catch { /* ended */ }
          s.clicks.delete(n);
        }
      },
    };
  }

  /**
   * A short chord now on the master bus (master limiter and trim, not the
   * vocal bus, so it neither ducks nor is ducked): triangle oscillators at
   * the MIDI notes, `cents` tuning applied, a 20 ms attack, held to `holdS`,
   * released by `durationS`. Never waits on anything.
   * @param {number[]} midi
   * @param {{ cents?: number, level?: number, holdS?: number, durationS?: number }} [opts]
   * @returns {{ calledAt: number, when: number, duration: number, midi: number[], stop: () => void }|null}
   */
  auditionChord(midi, { cents = 0, level = 0.22, holdS = 0.6, durationS = 1.1 } = {}) {
    const notes = (midi || []).filter((m) => Number.isFinite(m));
    if (!notes.length) return null;
    const ctx = this.resume();
    const calledAt = ctx.currentTime;
    const at = calledAt + 0.02;
    const c = Number.isFinite(cents) ? cents : 0;
    // exponentialRampToValueAtTime throws for a target <= 0, so a level of 0
    // (or a bad one) becomes the ramp floor (silent) instead of a RangeError
    // after the gain is already on the master bus.
    level = Number.isFinite(level) ? Math.max(1e-4, level) : 0.22;
    const out = ctx.createGain();
    out.gain.setValueAtTime(0.0001, at);
    out.gain.exponentialRampToValueAtTime(level, at + 0.02);
    out.gain.setValueAtTime(level, at + holdS);
    out.gain.exponentialRampToValueAtTime(0.0001, at + durationS);
    out.connect(this._master);
    const oscs = [];
    for (const m of notes) {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = 440 * 2 ** ((m + c / 100 - 69) / 12);
      osc.connect(out);
      osc.start(at);
      osc.stop(at + durationS + 0.05);
      oscs.push(osc);
    }
    let left = oscs.length;
    for (const osc of oscs) osc.onended = () => { osc.disconnect(); if (--left === 0) out.disconnect(); };
    const info = { calledAt, when: at, duration: durationS, midi: notes, cents: c, stop: () => fadeStop(ctx, out, oscs) };
    this.lastChordAudition = info;
    return info;
  }

  /** The lookahead scheduler: one call per timer tick. */
  _schedule() {
    const s = this._session;
    if (!s) return;
    const ctx = this._ctx;
    const now = ctx.currentTime;
    if (now >= s.clock.endCtx + 0.05) { this.stop({ ended: true }); return; }
    const horizon = now + LOOKAHEAD_S;
    if (horizon <= s.frontier) return;
    const vocals = s.solo !== 'song';
    const wins = s.clock.windows(s.frontier, horizon, s.pre);
    if (vocals && wins.length === 1) {
      const w = wins[0];
      for (const { item, songStart, offset } of windowStarts(this._items, w.songA, w.songB, w.pass.songStart, w.atPassStart, w.pre)) {
        if (!s.sched.has(`${w.pass.index}|${item.key}`)) this._startItem(s, w.pass, item, songStart, offset, true);
      }
    } else if (vocals && wins.length > 1) {
      // At a loop wrap the next pass's pre-roll overlaps the end of this
      // one: start in context-time order so duck spans arrive in order.
      const starts = scheduleSpan(s.clock, this._items, s.frontier, horizon, s.pre);
      starts.sort((x, y) => s.clock.ctxAt(x.pass, x.songStart) - s.clock.ctxAt(y.pass, y.songStart));
      for (const { pass, item, songStart, offset } of starts) {
        if (!s.sched.has(`${pass.index}|${item.key}`)) this._startItem(s, pass, item, songStart, offset, true);
      }
    }
    if (s.beats) for (const w of wins) if (w.songB > w.pass.songStart) this._clicksIn(s, w);
    s.frontier = horizon;
    // Unconditional: a span opened before ducking was turned down still needs its release.
    applyDuckOps(s.duckGain.gain, s.duck.commit(horizon), now);
  }

  _startItem(s, pass, item, songStart, offsetSong, duck) {
    const ctx = this._ctx;
    const rate = rateOf(item);
    const planned = s.clock.ctxAt(pass, songStart) - this.vocalLatency;
    let when = planned;
    let off = offsetSong * rate;
    const now = ctx.currentTime;
    if (when < now) { off += (now - when) * rate; when = now; }
    if (off >= item.buffer.duration) return null;
    const src = ctx.createBufferSource();
    src.buffer = item.buffer;
    if (item.detuneCents) src.detune.value = item.detuneCents;
    const g = ctx.createGain();
    src.connect(g).connect(s.vocOut);
    src.start(when, off);
    const cutSong = Math.min(item.stopAt ?? Infinity, pass.songEnd);
    if (cutSong < item.end) {
      const cut = s.clock.ctxAt(pass, cutSong) - this.vocalLatency;
      const fadeFrom = Math.max(when, cut - CUT_FADE_S);
      g.gain.setValueAtTime(1, fadeFrom);
      g.gain.linearRampToValueAtTime(0, Math.max(fadeFrom, cut));
      src.stop(Math.max(when, cut) + 0.001);
    }
    const id = `${pass.index}|${item.key}`;
    const rec = { key: item.key, item, pass: pass.index, node: src, gain: g, when, songStart };
    s.sched.set(id, rec);
    src.onended = () => {
      if (s.sched.get(id) === rec) s.sched.delete(id);
      src.disconnect();
      g.disconnect();
    };
    if (this.tracing) {
      if (this.trace.length >= TRACE_MAX) this.trace.shift();
      rec.trace = { key: item.key, kind: item.kind || null, pass: pass.index, songStart, offset: off, when, planned, late: when - planned, latency: this.vocalLatency, rate, sampleRate: item.buffer.sampleRate, length: item.buffer.length, cancelled: false };
      this.trace.push(rec.trace);
    }
    if (duck && this._gains.duckDb > 0 && s.solo !== 'vocal') {
      // A source joining mid-sound (offset) ducks from where it joins.
      const ds = offsetSong > 0 ? songStart : (item.duckStart ?? item.start);
      const de = Math.min(item.duckEnd ?? item.end, cutSong);
      if (de > ds) applyDuckOps(s.duckGain.gain, s.duck.addSpan(s.clock.ctxAt(pass, ds), s.clock.ctxAt(pass, de)), now);
    }
    return rec;
  }

  _clicksIn(s, w) {
    const ctx = this._ctx;
    const grid = s.beats;
    if (!this._clicks) this._clicks = { down: clickBuffer(ctx, 1760, 0.9), beat: clickBuffer(ctx, 1175, 0.6) };
    const [i0, i1] = beatRange(grid.times, Math.max(w.songA, w.pass.songStart), w.songB);
    for (let i = i0; i < i1; i++) {
      const src = ctx.createBufferSource();
      src.buffer = grid.beats?.[i]?.downbeat ? this._clicks.down : this._clicks.beat;
      src.connect(s.clickOut);
      src.start(Math.max(ctx.currentTime, s.clock.ctxAt(w.pass, grid.times[i])));
      s.clicks.add(src);
      src.onended = () => { s.clicks.delete(src); src.disconnect(); };
    }
  }

  /**
   * Bring scheduled sources in line with the current items. `keys`: only
   * these keys (null = all). A source not yet started is swapped; one that
   * is sounding is left alone (or faded if its item was removed), so nothing
   * ever plays twice.
   */
  _reconcile(keys) {
    const s = this._session;
    const ctx = this._ctx;
    const now = ctx.currentTime;
    // Anything starting before this is treated as already sounding.
    const guard = now + 0.003;
    for (const [id, rec] of [...s.sched]) {
      if (keys && !keys.has(rec.key)) continue;
      const it = this._byKey.get(rec.key);
      if (it === rec.item) continue;
      if (it && sameSound(it, rec.item)) { rec.item = it; continue; }
      if (rec.when > guard) {
        if (rec.trace) rec.trace.cancelled = true;
        rec.node.onended = null;
        try { rec.node.stop(); } catch { /* not started */ }
        rec.node.disconnect();
        rec.gain.disconnect();
        s.sched.delete(id);
        if (it) {
          const pass = s.clock.pass(rec.pass);
          // A pickup keeps its place before the pass; anything else joins at the pass start.
          const whole = it.start >= pass.songStart || isPickup(it, pass.songStart, rec.pass > 0 ? s.pre : 0);
          const songStart = whole ? it.start : pass.songStart;
          this._startItem(s, pass, it, songStart, songStart - it.start, false);
        }
      } else if (!it) {
        rec.gain.gain.cancelScheduledValues(now);
        rec.gain.gain.setValueAtTime(rec.gain.gain.value, now);
        rec.gain.gain.linearRampToValueAtTime(0, now + CUT_FADE_S);
        try { rec.node.stop(now + CUT_FADE_S + 0.001); } catch { /* ended */ }
      }
    }
    if (s.solo === 'song') return;
    // Items that start between now and the frontier were never seen by a
    // window scan (added or moved after it ran): start the ones still ahead.
    for (const w of s.clock.windows(guard + this.vocalLatency, s.frontier, s.pre)) {
      for (const { item, songStart, offset } of windowStarts(this._items, w.songA, w.songB, w.pass.songStart, false, w.pre)) {
        if (keys && !keys.has(item.key)) continue;
        if (!s.sched.has(`${w.pass.index}|${item.key}`)) this._startItem(s, w.pass, item, songStart, offset, true);
      }
    }
  }

  /** Debug tap: an AnalyserNode on what is heard, after the master limiter (created on demand). */
  tap() {
    if (!this._tap) {
      this._tap = this.ctx.createAnalyser();
      this._tap.fftSize = 2048;
      this._masterTrim.connect(this._tap);
    }
    return this._tap;
  }

  dispose() {
    this.stop({ quiet: true });
    this._ticker?.dispose();
    this._ctx?.close();
    this._ctx = null;
  }
}
