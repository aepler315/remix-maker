// Renderer: a fitted, shaped AudioBuffer for every render-plan entry (UI.md
// "Services", spec "Engines").
//
// A keypress never waits on a render: the transport plays rawFor(entry) (the
// slice, detuned by Web Audio) until bufferFor(entry) has the fitted clip.
// Renders go through the shared FitClient, keyed by fitJobKey, so an entry
// whose job did not change is never rendered twice; only its fades are
// re-applied when those change (shapeClip is a copy plus two short ramps).
//
// The plan event only fires when somebody reads state.plan, so the renderer
// listens to every event that invalidates the plan and reads it itself, once
// per microtask however many events arrive together (a keypress emits
// `events` and `session` back to back).
//
// Rendering ahead is done by simulation: the pointer syllable is placed at
// the cursor in a scratch copy of the active voice and that voice is planned
// again. Every entry whose job differs from the current plan is prefetched,
// which covers the new syllable *and* the previous stretched syllable, whose
// body changes the moment the next one lands.
//
// Pure helpers (fitJobFor, shapeFor, expectedLength, predictNext) are shared
// with the exporter and the e2e Node reference, so preview, export and the
// reference build byte-identical jobs. Nothing here touches a browser global
// at module load, so Node can import it.

import { renderLengths, buildRenderPlan } from '../core/renderPlan.js';
import { putEvent } from '../core/project.js';
import {
  fitJobKey, shapeClip, pitchScaleFor, resolveEngineConfig, roundSemitones,
  TAIL_EXTEND, MAX_ENGINE_SECONDS, ENGINE_FLOOR_SECONDS, MAX_TAIL_OVERHEAD, MAX_SEGMENT_RATIO,
} from '../engine/rubberband.js';

/** Settled decisions: the job's source id, so fitJobKey never hashes samples. */
export function sourceKeyOf(entry) {
  return `${entry.syllableId}@${entry.sliceStart}-${entry.sliceEnd}`;
}

/** [s0, s1) sample bounds of an entry's slice in its clip, or null. */
export function sliceBounds(entry, sampleRate, clipLength) {
  if (!entry || entry.missing || entry.sliceStart == null || entry.sliceEnd == null) return null;
  const s0 = Math.max(0, Math.round(entry.sliceStart * sampleRate));
  const s1 = Math.min(clipLength, Math.round(entry.sliceEnd * sampleRate));
  return s1 > s0 ? [s0, s1] : null;
}

/** Semitones the engine shifts by: 0 for a skipped target (unvoiced, missing). */
export function shiftOf(entry) {
  const p = entry?.pitch;
  if (!p || p.skipped) return 0;
  const s = +p.shift;
  return Number.isFinite(s) ? s : 0;
}

/**
 * The fit job of a plan entry (ARCHITECTURE renderFit job + Settled decisions):
 * lengths from renderLengths (the body includes the crossfade tail), the
 * entry's shift and formant setting, and sourceKey for the cache key.
 *
 * `samples` is a copy of the slice, never a view of the clip: FitClient posts
 * it to a worker by structured clone, and a view would clone the whole clip.
 * Pass a Map as `slices` to reuse one copy per syllable.
 *
 * @param {object} entry plan entry
 * @param {Float32Array} mono the clip's mono samples
 * @param {number} sampleRate the clip's sample rate
 * @param {'preview'|'export'} [quality]
 * @param {Map<string, Float32Array>|null} [slices]
 * @returns {object|null} null for an entry that cannot render (missing syllable, empty slice)
 */
export function fitJobFor(entry, mono, sampleRate, quality = 'preview', slices = null) {
  if (!mono || !(sampleRate > 0)) return null;
  const b = sliceBounds(entry, sampleRate, mono.length);
  if (!b) return null;
  const sourceKey = sourceKeyOf(entry);
  const sliceId = `${sourceKey}|${sampleRate}|${b[0]}|${b[1]}`;
  let samples = slices?.get(sliceId);
  if (!samples) {
    samples = mono.slice(b[0], b[1]);
    slices?.set(sliceId, samples);
  }
  const { leadIn, bodyOut } = renderLengths(entry, sampleRate);
  return {
    samples,
    sampleRate,
    leadIn,
    bodyOut,
    semitones: shiftOf(entry),
    formantPreserve: entry.formantPreserve !== false,
    quality,
    sourceKey,
  };
}

/** Output sample (from audioStart) where a hard rest cuts the entry, or null. */
export function truncateSampleOf(entry, sampleRate) {
  return entry.truncateAt == null || !Number.isFinite(+entry.truncateAt)
    ? null
    : Math.max(0, Math.round((entry.truncateAt - entry.audioStart) * sampleRate));
}

/** shapeClip options of an entry: its boundary fades and hard-rest cut. */
export function shapeFor(entry, sampleRate) {
  return {
    fadeInMs: Number.isFinite(entry.fadeInMs) ? entry.fadeInMs : 0,
    fadeOutMs: Number.isFinite(entry.fadeOutMs) ? entry.fadeOutMs : 0,
    truncateAtSample: truncateSampleOf(entry, sampleRate),
    sampleRate,
  };
}

/** The fitted render shaped for its entry (a new array). */
export function shapeEntry(entry, raw, sampleRate) {
  return shapeClip(raw, shapeFor(entry, sampleRate));
}

// renderFit's private constants (src/engine/rubberband.js), mirrored until the
// engine exports its own cap helper. test/audio/renderer.test.js checks this
// prediction against renderFit's lastRender.capped.
const TAIL_GUARD = 4096;
const MIN_ENGINE_BODY = 4;

/**
 * Whether the engine will hit its stretch cap on this job (renderFit's
 * lastRender.capped): the stretched segment is longer than the engine will
 * render (MAX_SEGMENT_RATIO times its input, or the output budget), so the
 * render stops early, fades out and is filled with silence to its length.
 * Pure; mirrors renderFit's segment and budget arithmetic exactly.
 *
 * @param {object} job a fit job (fitJobFor)
 * @returns {{ capped: boolean, segIn: number, segOut: number, want: number, audibleSamples: number, ratio: number }|null}
 *   segIn / segOut: input / rendered samples of the stretched segment; want:
 *   what the slot asked for; audibleSamples: samples from the job start that
 *   carry the render (the rest is silence when capped); ratio: want / segIn.
 *   null for a job that is not valid.
 */
export function fitCapOf(job) {
  const n = job?.samples?.length;
  const sr = job?.sampleRate;
  if (!Number.isInteger(n) || !(sr > 0)) return null;
  const leadIn = Math.min(n, Math.max(0, Math.round(+job.leadIn || 0)));
  const bodyOut = Math.max(0, Math.round(+job.bodyOut || 0));
  const outLen = leadIn + bodyOut;
  const semitones = roundSemitones(job.semitones);
  const none = { capped: false, segIn: n, segOut: outLen, want: outLen, audibleSamples: outLen, ratio: n ? outLen / n : 1 };
  if (outLen === 0 || n === 0) return none;
  if (outLen === n && semitones === 0) return none; // identity: a copy
  const cfg = resolveEngineConfig(job);
  const scale = pitchScaleFor(semitones, cfg.pitchSnap ?? undefined);
  const bodyIn = n - leadIn;
  const pin = cfg.pin !== false && leadIn > 0 && bodyIn > 0;
  const segStart = pin ? leadIn : 0;
  const segIn = n - segStart;
  const srScale = Math.max(1, sr / 48000);
  const extend = cfg.tail !== 'zero';
  const guard = Math.ceil(TAIL_GUARD * srScale);
  const ext = extend ? Math.max(guard - segIn, Math.ceil((cfg.tailExtend ?? TAIL_EXTEND) * srScale)) : Math.max(0, guard - segIn);
  const want = Math.max(outLen - segStart, MIN_ENGINE_BODY);
  const budget = Math.max(segIn + ext, Math.min(MAX_ENGINE_SECONDS * sr, Math.max(ENGINE_FLOOR_SECONDS * sr, MAX_TAIL_OVERHEAD * want)));
  const segOut = Math.min(want, Math.floor((segIn * MAX_SEGMENT_RATIO) / Math.max(1, scale)), Math.floor((budget * segIn) / (segIn + ext)));
  const capped = outLen - segStart > segOut;
  return { capped, segIn, segOut, want: outLen - segStart, audibleSamples: Math.min(outLen, segStart + segOut), ratio: segIn ? (outLen - segStart) / segIn : 1 };
}

/** Length in samples of an entry's final shaped buffer: renderLengths total, cut by a hard rest. */
export function expectedLength(entry, sampleRate) {
  const { total } = renderLengths(entry, sampleRate);
  const cut = truncateSampleOf(entry, sampleRate);
  return cut == null ? total : Math.min(total, cut);
}

/** Cache key of a shaped buffer: the job plus what shapeClip does to it. */
function shapedKeyOf(jobKey, entry, sampleRate) {
  const s = shapeFor(entry, sampleRate);
  return `${jobKey}|fi${s.fadeInMs}|fo${s.fadeOutMs}|t${s.truncateAtSample ?? '-'}`;
}

/**
 * Plan entries of `voice` as they would be after placing `syllableId` at
 * `pos` on that voice (the loop's next keypress). Only that voice is planned:
 * slots never cross voices, and the other voices only feed stack warnings,
 * which do not change a render.
 * @returns {object[]} the hypothetical plan of that voice (empty when nothing can be placed)
 */
export function predictNext({ project, song, clips, grid, melodyNotes = null, voice, pos, syllableId }) {
  if (!project || !song || syllableId == null || !Number.isFinite(pos)) return [];
  const events = (project.events || []).filter((e) => e.voice === voice);
  const scratch = { ...project, events };
  try {
    putEvent(scratch, { type: 'place', voice, pos, syllable: syllableId });
  } catch {
    return [];
  }
  return buildRenderPlan({ project: scratch, song, clips, grid, melodyNotes });
}

/**
 * The raw slice of an entry for the instant preview: natural length with the
 * slice's own fades. Detune comes from the entry. Pure apart from `createBuffer`.
 * @returns {{ samples: Float32Array, sampleRate: number, detuneCents: number, leadIn: number }|null}
 */
export function rawSliceOf(entry, clip) {
  const mono = clip?.mono;
  const sr = clip?.buffer?.sampleRate ?? clip?.json?.sample_rate;
  if (!mono || !(sr > 0)) return null;
  const b = sliceBounds(entry, sr, mono.length);
  if (!b) return null;
  const syl = clip.json?.syllables?.find((s) => s.id === entry.syllableId);
  const samples = shapeClip(mono.subarray(b[0], b[1]), {
    fadeInMs: Number.isFinite(syl?.fade_in_ms) ? syl.fade_in_ms : 4,
    fadeOutMs: Number.isFinite(syl?.fade_out_ms) ? syl.fade_out_ms : 4,
    sampleRate: sr,
  });
  return { samples, sampleRate: sr, detuneCents: shiftOf(entry) * 100, leadIn: entry.leadIn };
}

/** new AudioBuffer from mono samples (browser). A zero-length clip becomes one silent sample: AudioBuffer cannot be empty. */
export function audioBufferOf(samples, sampleRate) {
  const buf = new AudioBuffer({ length: Math.max(1, samples.length), numberOfChannels: 1, sampleRate });
  if (samples.length) buf.copyToChannel(samples, 0);
  return buf;
}

/**
 * Raw-preview AudioBuffers by syllable slice. Used by the Renderer, and by the
 * Transport directly when there is no FitClient (so no Renderer).
 */
export class RawCache {
  constructor(createBuffer = audioBufferOf) {
    this.createBuffer = createBuffer;
    this._map = new Map();
  }

  /** { buffer, detuneCents, leadIn } for an entry of `clip` ({ json, buffer, mono }), or null. */
  get(entry, clip) {
    if (!entry || entry.missing || !clip) return null;
    const sr = clip.buffer?.sampleRate ?? clip.json?.sample_rate;
    const id = `${sourceKeyOf(entry)}|${sr}`;
    let buffer = this._map.get(id);
    if (!buffer) {
      const raw = rawSliceOf(entry, clip);
      if (!raw) return null;
      buffer = this.createBuffer(raw.samples, raw.sampleRate);
      this._map.set(id, buffer);
    }
    return { buffer, detuneCents: shiftOf(entry) * 100, leadIn: entry.leadIn };
  }

  clear() { this._map.clear(); }
}

/** Shaped buffers kept beyond the current plan, so undo/redo finds them again. */
const SPARE_SHAPED = 96;
/** Events that invalidate the plan (or, for session, the render-ahead guess). */
const SYNC_EVENTS = ['loaded', 'events', 'song', 'clips', 'project', 'session', 'plan', 'view'];

export class Renderer extends EventTarget {
  /**
   * @param {object} state AppState
   * @param {object} fit FitClient (render, prefetch, has, cache)
   * @param {{ createBuffer?: (samples: Float32Array, sampleRate: number) => any, auto?: boolean }} [opts]
   *   createBuffer: AudioBuffer factory (tests pass a plain one). auto: subscribe to state (default true).
   */
  constructor(state, fit, { createBuffer = audioBufferOf, auto = true } = {}) {
    super();
    this.state = state;
    this.fit = fit;
    this.createBuffer = createBuffer;
    /** The plan the renderer last synced to. */
    this.plan = [];
    /** shapedKey -> buffer, insertion order = recency */
    this._shaped = new Map();
    /** jobKey -> { promise, priority } of an in-flight render */
    this._inflight = new Map();
    /** jobKey -> entries of the current plan that use that render */
    this._byJob = new Map();
    /** entry object -> { job, jobKey, shapedKey, sampleRate } (entries are rebuilt with each plan) */
    this._info = new WeakMap();
    this._slices = new Map();
    this.raw = new RawCache(createBuffer);
    this._queued = false;
    this._syncing = false;
    this._lastGuess = '';
    this._planVersion = 0;
    /** Bumped on every project load: renders from an older load are never installed or kept. */
    this._gen = 0;
    /** jobKey -> { gen, done } of every FitClient call this renderer made (renders and prefetches) */
    this._fitPending = new Map();
    /** jobKey -> capped flag a render reported itself (raw.capped), when the FitClient passes it on */
    this._cappedSeen = new Map();
    this.stats = { requested: 0, rendered: 0, installed: 0, stale: 0, failed: 0, prefetched: 0, syncs: 0, lastError: null };
    this._unsub = auto && state?.subscribe ? state.subscribe(SYNC_EVENTS, (detail, type) => this._onState(type)) : null;
    if (auto && state?.isOpen) this.schedule();
  }

  _onState(type) {
    // Our own read of state.plan fires `plan`; that needs no second sync.
    if (type === 'plan' && this._syncing) return;
    if (type === 'loaded' || type === 'clips') {
      // Same clip ids and slice times can name different audio in another
      // project or after a clip is replaced, and sourceKey carries neither.
      this._slices.clear();
      this.raw.clear();
      this._shaped.clear();
      this._info = new WeakMap();
      this._cappedSeen.clear();
      if (type === 'loaded') {
        // fit.clear() only drops finished renders. Jobs still running for the
        // old project would land in the FitClient cache afterwards under a
        // sourceKey (`${syllableId}@${start}-${end}`) that the new project can
        // share, and a new request for that key would join the old task. So
        // old renders are forgotten here, evicted when they finish, and a new
        // request for the same key waits for that eviction (_fitCall).
        this._gen++;
        this._inflight.clear();
        this.fit?.clear?.();
      }
    }
    this.schedule();
  }

  /** Coalesce sync requests into one per microtask. */
  schedule() {
    if (this._queued) return;
    this._queued = true;
    queueMicrotask(() => {
      this._queued = false;
      try { this.sync(); } catch (e) { console.warn('renderer sync failed:', e); }
    });
  }

  _clipOf(entry) {
    return this.state?.clipById?.(entry.clipId) ?? null;
  }

  /** Job, keys and rate of an entry at preview quality (memoized per entry object). */
  infoFor(entry) {
    if (!entry) return null;
    let info = this._info.get(entry);
    if (info !== undefined) return info;
    const clip = this._clipOf(entry);
    const sr = clip?.buffer?.sampleRate ?? clip?.json?.sample_rate;
    const job = clip ? fitJobFor(entry, clip.mono, sr, 'preview', this._slices) : null;
    info = job ? { job, jobKey: fitJobKey(job), shapedKey: null, sampleRate: sr } : null;
    if (info) info.shapedKey = shapedKeyOf(info.jobKey, entry, sr);
    this._info.set(entry, info);
    return info;
  }

  /** The final shaped audio of an entry (lead-in, body, fades, truncation), or null while it renders. */
  bufferFor(entry) {
    const info = this.infoFor(entry);
    if (!info) return null;
    const buf = this._shaped.get(info.shapedKey);
    if (buf) return buf;
    // A render the FitClient still caches (undo, an identical slot elsewhere,
    // a render-ahead hit) is shaped on the spot instead of waiting a tick.
    const raw = this.fit?.cache?.get?.(info.jobKey);
    return raw ? this._install(entry, info, raw) : null;
  }

  /**
   * The engine's stretch cap for an entry (renderFit lastRender.capped):
   * null when the entry cannot render, else { capped, audibleSec, wantSec,
   * renderedSec, ratio }. When capped, the slot is longer than the engine
   * will stretch the syllable: the render fades out after audibleSec (from
   * the entry's audioStart) and is silent to the end of the slot. A render
   * that reports its own `capped` (a FitClient result carrying the flag)
   * overrides the prediction. Pure apart from the memoised job; cheap enough
   * to call for every plan entry on each redraw.
   */
  cappedFor(entry) {
    const info = this.infoFor(entry);
    if (!info) return null;
    if (info.cap === undefined) {
      const c = fitCapOf(info.job);
      const sr = info.sampleRate;
      info.cap = c ? {
        capped: c.capped,
        audibleSec: c.audibleSamples / sr,
        wantSec: (info.job.leadIn + info.job.bodyOut) / sr,
        renderedSec: c.segOut / sr,
        ratio: c.ratio,
      } : null;
    }
    const seen = this._cappedSeen.get(info.jobKey);
    if (info.cap && seen !== undefined && seen !== info.cap.capped) return { ...info.cap, capped: seen };
    return info.cap;
  }

  /** Plan entries of the current plan that hit the engine's stretch cap: [{ key, entry, ...cappedFor(entry) }]. */
  cappedEntries() {
    const out = [];
    for (const e of this.plan) {
      const c = this.cappedFor(e);
      if (c?.capped) out.push({ key: e.key, entry: e, ...c });
    }
    return out;
  }

  /** The instant preview: { buffer, detuneCents, leadIn } of the raw slice, or null. */
  rawFor(entry) {
    return this.raw.get(entry, this._clipOf(entry));
  }

  /** True when every entry of the current plan that can render has its buffer. */
  get idle() {
    return this._inflight.size === 0 && this.plan.every((e) => !this.infoFor(e) || this.bufferFor(e));
  }

  /**
   * Render these entries (or make sure they are rendered).
   * @param {object[]} entries plan entries
   * @param {'now'|'ahead'} [priority]
   * @returns {Promise<Array<any|null>>} their buffers (null where a render failed or cannot exist)
   */
  ensure(entries, priority = 'now') {
    const list = Array.isArray(entries) ? entries : [entries];
    return Promise.all(list.map((e) => {
      const ready = this.bufferFor(e);
      if (ready) return ready;
      const info = this.infoFor(e);
      if (!info) return null;
      return this._request(info, priority).then(() => this.bufferFor(e), () => null);
    }));
  }

  /** Resolves once the current plan is fully rendered (renders that fail count as done). */
  async whenIdle() {
    for (;;) {
      while (this._queued) await new Promise((r) => setTimeout(r, 0));
      if (!this._inflight.size) return;
      await Promise.allSettled([...this._inflight.values()].map((f) => f.promise));
    }
  }

  /** Re-read the plan, install cached renders and queue the missing ones. */
  sync() {
    this.stats.syncs++;
    const st = this.state;
    this._syncing = true;
    let plan;
    try { plan = st?.isOpen ? st.plan || [] : []; } finally { this._syncing = false; }
    if (plan !== this.plan) this._planVersion++;
    this.plan = plan;
    this._byJob = new Map();
    const live = new Set();
    const missing = [];
    for (const entry of plan) {
      const info = this.infoFor(entry);
      if (!info) continue;
      live.add(info.shapedKey);
      const list = this._byJob.get(info.jobKey);
      if (list) list.push(entry); else this._byJob.set(info.jobKey, [entry]);
      if (this._shaped.has(info.shapedKey)) continue;
      const raw = this.fit?.cache?.get?.(info.jobKey);
      if (raw) { this._install(entry, info, raw); this._emit(entry.key); continue; }
      missing.push(entry);
    }
    if (missing.length) this._queueMissing(missing);
    this._prune(live);
    this._renderAhead();
  }

  _queueMissing(missing) {
    const st = this.state;
    const sec = Number.isInteger(st?.view?.section) ? st.view.section : 0;
    const cursorT = st?.loop && st.grid ? st.grid.timeAt(st.loop.cursor ?? 0) : 0;
    // The visible two sections render first, nearest the cursor first.
    const now = [];
    const ahead = [];
    for (const e of missing) (e.section === sec || e.section === sec + 1 ? now : ahead).push(e);
    const near = (a, b) => Math.abs(a.anchorTime - cursorT) - Math.abs(b.anchorTime - cursorT);
    now.sort(near);
    ahead.sort(near);
    for (const e of now) this._request(this.infoFor(e), 'now');
    for (const e of ahead) this._request(this.infoFor(e), 'ahead');
  }

  _request(info, priority) {
    const key = info.jobKey;
    const pending = this._inflight.get(key);
    if (pending) {
      if (priority === 'now' && pending.priority === 'ahead') {
        // FitClient shares the task and moves a queued 'ahead' job to 'now'.
        pending.priority = 'now';
        this.fit.render(info.job, { priority: 'now' }).catch(() => {});
      }
      return pending.promise;
    }
    this.stats.requested++;
    const gen = this._gen;
    const rec = { promise: null, priority };
    const p = this._fitCall(info.job, key, priority, false).then((raw) => {
      if (this._inflight.get(key) === rec) this._inflight.delete(key);
      this.stats.rendered++;
      if (typeof raw?.capped === 'boolean') this._cappedSeen.set(key, raw.capped);
      if (gen !== this._gen) { this.stats.stale++; return raw; }
      // Install for every current entry that uses this render. An entry that
      // changed while it rendered no longer lists this key: the result stays
      // in the FitClient cache only (stale for now, maybe useful after undo).
      const users = this._byJob.get(key);
      if (!users) { this.stats.stale++; return raw; }
      for (const entry of users) {
        const info2 = this.infoFor(entry);
        if (info2 && !this._shaped.has(info2.shapedKey)) {
          this._install(entry, info2, raw);
          this._emit(entry.key);
        }
      }
      return raw;
    }, (err) => {
      if (this._inflight.get(key) === rec) this._inflight.delete(key);
      if (gen !== this._gen) throw err;
      this.stats.failed++;
      this.stats.lastError = String(err?.message || err);
      // Warn, never block: the raw preview keeps playing for this entry.
      console.warn('fit render failed:', this.stats.lastError);
      throw err;
    });
    p.catch(() => {});
    rec.promise = p;
    this._inflight.set(key, rec);
    return p;
  }

  /**
   * fit.render / fit.prefetch, tracked by load generation. A call for a key
   * whose render from an older load is still running waits until that one
   * has finished and been evicted, so it renders the new audio instead of
   * sharing the old task.
   */
  _fitCall(job, key, priority, prefetch) {
    const gen = this._gen;
    const go = () => (prefetch ? this.fit.prefetch(job) : this.fit.render(job, { priority }));
    const prior = this._fitPending.get(key);
    const p = prior && prior.gen !== gen ? prior.done.then(go) : go();
    const rec = { gen, done: null };
    const settle = () => {
      if (rec.gen !== this._gen) this.fit?.cache?.delete?.(key);
      if (this._fitPending.get(key) === rec) this._fitPending.delete(key);
    };
    rec.done = p.then(settle, settle);
    // A same-generation call shares the FitClient task; keep the first record.
    if (!prior || prior.gen !== gen) this._fitPending.set(key, rec);
    return p;
  }

  _install(entry, info, raw) {
    const shaped = shapeEntry(entry, raw, info.sampleRate);
    const buf = this.createBuffer(shaped, info.sampleRate);
    this._shaped.delete(info.shapedKey);
    this._shaped.set(info.shapedKey, buf);
    this.stats.installed++;
    return buf;
  }

  _emit(key) {
    this.dispatchEvent(new CustomEvent('rendered', { detail: key }));
  }

  /** Keep the current plan's buffers plus the most recent spares. */
  _prune(live) {
    let spare = this._shaped.size - live.size - SPARE_SHAPED;
    if (spare <= 0) return;
    for (const k of this._shaped.keys()) {
      if (spare <= 0) break;
      if (!live.has(k)) { this._shaped.delete(k); spare--; }
    }
  }

  /** Prefetch what the next Place keypress will need (spec: "the next syllable in line is rendered ahead"). */
  _renderAhead() {
    const st = this.state;
    const loop = st?.loop;
    if (!loop || !st.isOpen || !this.fit?.prefetch) return;
    const syl = loop.pointerSyllable?.();
    const voice = loop.activeVoice ?? loop.state?.activeVoice;
    const pos = loop.cursor ?? loop.state?.cursor;
    if (!syl || !Number.isInteger(voice) || !Number.isFinite(pos)) return;
    const guessId = `${voice}@${pos}|${syl.id}|${this._planVersion}`;
    if (guessId === this._lastGuess) return;
    this._lastGuess = guessId;
    let entries;
    try {
      entries = predictNext({ project: st.project, song: st.song, clips: st.clipJsons, grid: st.grid, melodyNotes: st.melodyNotes, voice, pos, syllableId: syl.id });
    } catch (e) {
      console.warn('render-ahead guess failed:', e);
      return;
    }
    for (const e of entries) {
      const info = this.infoFor(e);
      if (!info || this._byJob.has(info.jobKey) || this._inflight.has(info.jobKey) || this.fit.has?.(info.job)) continue;
      this.stats.prefetched++;
      this._fitCall(info.job, info.jobKey, 'ahead', true).catch(() => {});
    }
  }

  /** Stop listening to the state. */
  dispose() {
    this._unsub?.();
    this._unsub = null;
  }
}
