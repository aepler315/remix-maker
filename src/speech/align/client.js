// Main-thread handle on the aligner Worker. Browser-only.
//
//   const aligner = new AlignerClient();                    // DEFAULT_MODEL from Hugging Face
//   await aligner.load({ onProgress });                     // download once (Cache Storage), compile
//   const cuts = await aligner.align(mono, sampleRate, transcript, { clipKey: 'c1' });
//   cuts.slices / cuts.labels / cuts.confidence             // proposeCuts' shape plus extras
//   aligner.dispose();
//
// Errors reject with an Error whose `name` is 'TranscriptError' (with
// `token`, the typed word the model cannot spell), 'AlignmentError' (more
// letters than the audio has frames), 'AlignerTimeout' (the worker did not
// answer in time; it is torn down and the next call loads it again, from
// Cache Storage) or a load/runtime failure.
import { DEFAULT_MODEL } from './models.js';
import { emissionsKey } from './aligner.js';
import { segmentAligner } from './words.js';
import { EM_CACHE_SIZE } from './worker-core.js';
import { syllablesFromSegments } from '../words.js';

const now = () => (globalThis.performance?.now?.() ?? Date.now());

/**
 * How long align()/suggest() wait for the worker before giving up on it.
 * Measured model times on the 27 s rant: 0.73 s WebGPU, 23 s WASM (one
 * thread, RTX 3060 host); this allows a slow CPU about four times that.
 * @param {number} seconds clip length
 * @param {string|null|undefined} backend the loaded backend ('webgpu' | 'wasm')
 * @returns {number} milliseconds
 */
export function alignTimeoutMs(seconds, backend) {
  return Math.round(20000 + Math.max(0, seconds) * (backend === 'webgpu' ? 1000 : 4000));
}

/** The worker did not answer in time. */
export class AlignerTimeout extends Error {
  constructor(message) { super(message); this.name = 'AlignerTimeout'; }
}

export class AlignerClient {
  /**
   * @param {{ model?: string, baseUrl?: string|null, backend?: 'auto'|'webgpu'|'wasm' }} [opts]
   *   baseUrl: a local mirror of the weights (tools/eval-align.mjs); null = Hugging Face.
   */
  constructor({ model = DEFAULT_MODEL, baseUrl = null, backend = 'auto' } = {}) {
    this.model = model;
    this.baseUrl = baseUrl;
    this.backend = backend;
    /** Set after load(): { model, backend, fallbackReason, cached, bytes, ms }. */
    this.info = null;
    this._worker = null;
    this._next = 1;
    this._pending = new Map();
    this._loading = null;
    // `${model}|${emissionsKey}` -> { logp, T, V, vocab }: the model output of the last
    // EM_CACHE_SIZE clips, least recently used first (about 170 KB for a 27 s clip).
    // detectWords / alignWords bring it back from the worker once per clip; alignWords
    // then runs on the main thread (a few ms for every box of the 27 s rant) and never
    // waits in the worker's queue behind another clip's model run (review 2026-12-18:
    // 23 s on WASM). Kept across a timeout teardown (the same model reloads), dropped
    // by dispose().
    this._em = new Map();
  }

  _emKey(mono, sampleRate, clipKey) {
    const k = emissionsKey(clipKey, mono, sampleRate);
    return k == null ? null : `${this.model}|${k}`;
  }

  /**
   * True when this clip's model output is held here, so alignWords() answers on
   * the main thread at once (no worker, no model run, no queue). Needs a clipKey.
   * @param {Float32Array} mono
   * @param {number} sampleRate
   * @param {string|null} clipKey
   */
  hasEmissions(mono, sampleRate, clipKey = null) {
    const k = this._emKey(mono, sampleRate, clipKey);
    return k != null && this._em.has(k);
  }

  /** Keeps a result's emissions (worker-core postWithEmissions) and takes them off the result. */
  _keepEmissions(key, result) {
    if (!result || typeof result !== 'object') return result;
    const em = result.emissions;
    delete result.emissions;
    if (key != null && em?.logp && em.T > 0 && em.V > 0 && em.vocab) {
      this._em.delete(key);
      this._em.set(key, em);
      while (this._em.size > EM_CACHE_SIZE) this._em.delete(this._em.keys().next().value);
    }
    return result;
  }

  /** True once load() has finished. */
  get ready() { return !!this.info; }

  _ensureWorker() {
    if (this._worker) return this._worker;
    const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }) => {
      const p = this._pending.get(data.id);
      if (!p) return;
      if (data.type === 'progress') {
        if (data.phase === 'start') p.started?.();
        else p.onProgress?.(data);
        return;
      }
      this._pending.delete(data.id);
      if (data.type === 'result') p.resolve(data.result);
      else {
        const e = new Error(data.error?.message || 'aligner error');
        e.name = data.error?.name || 'Error';
        e.token = data.error?.token ?? null;
        p.reject(e);
      }
    };
    w.onerror = (ev) => {
      const e = new Error(`aligner worker failed: ${ev.message || 'unknown error'}`);
      for (const p of this._pending.values()) p.reject(e);
      this._pending.clear();
    };
    this._worker = w;
    return w;
  }

  _call(msg, { onProgress, transfer, timeoutMs = 0 } = {}) {
    const w = this._ensureWorker();
    const id = this._next++;
    return new Promise((resolve, reject) => {
      let timer = null;
      const done = (f) => (v) => { if (timer) clearTimeout(timer); f(v); };
      // The clock starts when the worker takes the request off its queue
      // ('start'), so waiting behind other clips never counts against it. A
      // worker stuck on an earlier request trips that request's timer, and
      // the teardown rejects everything queued behind it.
      const started = timeoutMs > 0 ? () => {
        timer ??= setTimeout(() => {
          // A worker that stops answering stays stuck (an overlapped WebGPU
          // run never returned): end it, so the next call starts a fresh one.
          this._teardown(new AlignerTimeout(`aligner did not answer within ${Math.round(timeoutMs / 1000)} s; it will reload on the next call`));
        }, timeoutMs);
      } : null;
      this._pending.set(id, { resolve: done(resolve), reject: done(reject), onProgress, started });
      w.postMessage({ ...msg, id }, transfer ?? []);
    });
  }

  /** Ends the worker, rejects everything pending with `err`, forgets the model. */
  _teardown(err) {
    this._worker?.terminate();
    this._worker = null;
    const pending = [...this._pending.values()];
    this._pending.clear();
    this.info = null;
    this._loading = null;
    for (const p of pending) p.reject(err);
  }

  /**
   * Downloads (or reads from Cache Storage) and compiles the model.
   * @param {{ onProgress?: (p: { phase: 'download'|'compile', loaded?: number, total?: number, cached?: boolean }) => void }} [opts]
   */
  load({ onProgress } = {}) {
    if (this.info) return Promise.resolve(this.info);
    this._loading ??= this._call({ type: 'load', model: this.model, baseUrl: this.baseUrl, backend: this.backend }, { onProgress })
      .then((info) => { this.info = info; return info; })
      .finally(() => { this._loading = null; });
    return this._loading;
  }

  /**
   * Aligns `transcript` to the clip and returns cutsFromAlignment's result
   * (proposeCuts' shape plus labels, confidence, alignment, model, backend, ms).
   * The samples are copied, never transferred, so the caller keeps them.
   * @param {Float32Array} mono
   * @param {number} sampleRate
   * @param {string} transcript
   * @param {{ clipKey?: string, onProgress?: Function, opts?: Object }} [o]
   *   clipKey: same key + same audio = reuse the model output (a transcript edit costs only the Viterbi)
   * @param {number} [o.timeoutMs] default alignTimeoutMs(clip seconds, backend); 0 = wait for ever
   */
  async align(mono, sampleRate, transcript, { clipKey = null, onProgress, opts = {}, timeoutMs } = {}) {
    await this.load();
    const copy = Float32Array.from(mono);
    timeoutMs ??= alignTimeoutMs(mono.length / sampleRate, this.info?.backend);
    return this._call({ type: 'align', mono: copy, sampleRate, transcript, clipKey, opts }, { onProgress, transfer: [copy.buffer], timeoutMs });
  }

  /**
   * A transcript suggestion from the model alone (greedy decode), for a clip
   * with none typed. Never write it over what the user typed.
   * @returns {Promise<{ text: string, words: Array<{ text: string, start: number, end: number }> }>}
   */
  async suggest(mono, sampleRate, { clipKey = null, onProgress, timeoutMs } = {}) {
    await this.load();
    const copy = Float32Array.from(mono);
    timeoutMs ??= alignTimeoutMs(mono.length / sampleRate, this.info?.backend);
    return this._call({ type: 'suggest', mono: copy, sampleRate, clipKey }, { onProgress, transfer: [copy.buffer], timeoutMs });
  }

  /**
   * Word segments found in the clip by the model alone, no transcript
   * (detectWordsFromEmissions). The model output is kept per clipKey, so a
   * later alignWords() on the same clip costs only the per-segment Viterbi.
   * Progress: { phase: 'detect', done, total } per 30 s chunk of the model run.
   * @param {Float32Array} mono copied, never transferred
   * @param {number} sampleRate
   * @param {{ clipKey?: string, onProgress?: Function, opts?: { letterMass?: number, separatorProb?: number },
   *   timeoutMs?: number }} [o] timeoutMs: default alignTimeoutMs(clip seconds, backend); 0 = wait for ever
   * @returns {Promise<{ segments: Array<{ start: number, end: number, confidence: number, guess: string,
   *   letters: number, level_db: number|null }>, source: 'aligner', model: string, backend: string,
   *   emissionsReused: boolean, ms: { model: number, detect: number } }>}
   */
  async detectWords(mono, sampleRate, { clipKey = null, onProgress, opts = {}, timeoutMs } = {}) {
    await this.load();
    const key = this._emKey(mono, sampleRate, clipKey);
    const copy = Float32Array.from(mono);
    timeoutMs ??= alignTimeoutMs(mono.length / sampleRate, this.info?.backend);
    const r = await this._call({ type: 'detect', mono: copy, sampleRate, clipKey, opts, wantEmissions: key != null && !this._em.has(key) },
      { onProgress, transfer: [copy.buffer], timeoutMs });
    return this._keepEmissions(key, r);
  }

  /**
   * Syllable slices for labelled word segments (syllablesFromSegments with the
   * per-segment aligner): each box's text is aligned against its own segment's
   * emissions only. Per-segment errors come back on result.segments[i].error;
   * the promise rejects only for worker failures (timeout, load, model).
   *
   * When this clip's model output is held here (hasEmissions: after a
   * detectWords or alignWords with the same clipKey and audio) it runs on the
   * main thread at once, with no worker round trip and no model load
   * (`local: true`; measured 2026-12-19: every box of the typed 27 s rant in one
   * call 46 ms in Chrome with a cold envelope, about 3 ms warm; see the header
   * of speech/align/words.js). Otherwise the worker runs
   * the model once for the clip (0.3-0.7 s WebGPU, up to 23 s WASM for the
   * rant), behind whatever it is already doing, and sends its output back for
   * the next call.
   * @param {Float32Array} mono copied, never transferred
   * @param {number} sampleRate
   * @param {Array<{ start: number, end: number, text?: string, skip?: boolean }>} segments
   * @param {{ clipKey?: string, onProgress?: Function, opts?: { marginS?: number }, timeoutMs?: number }} [o]
   * @returns {Promise<Object>} syllablesFromSegments' result plus model, backend, emissionsReused,
   *   ms { model, align }, local (true when computed here)
   */
  async alignWords(mono, sampleRate, segments, { clipKey = null, onProgress, opts = {}, timeoutMs } = {}) {
    const plain = (segments || []).map((s) => ({ start: s?.start, end: s?.end, text: s?.text ?? '', skip: !!s?.skip }));
    const key = this._emKey(mono, sampleRate, clipKey);
    const em = key != null ? this._em.get(key) : null;
    if (em) {
      this._em.delete(key); this._em.set(key, em); // most recently used
      const t0 = now();
      const r = syllablesFromSegments(mono, sampleRate, plain, { alignSegment: segmentAligner(em, { ...opts, vocab: em.vocab }) });
      return { ...r, model: this.info?.model ?? this.model, backend: this.info?.backend ?? null, emissionsReused: true, local: true, ms: { model: 0, align: now() - t0 } };
    }
    await this.load();
    const copy = Float32Array.from(mono);
    timeoutMs ??= alignTimeoutMs(mono.length / sampleRate, this.info?.backend);
    const r = await this._call({ type: 'alignWords', mono: copy, sampleRate, segments: plain, clipKey, opts, wantEmissions: key != null },
      { onProgress, transfer: [copy.buffer], timeoutMs });
    return this._keepEmissions(key, r);
  }

  /** Ends the worker and frees the model (and the model output kept here). */
  dispose() {
    this._em.clear();
    this._teardown(new Error('aligner disposed'));
  }
}
