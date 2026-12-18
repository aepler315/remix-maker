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

  /** Ends the worker and frees the model. */
  dispose() {
    this._teardown(new Error('aligner disposed'));
  }
}
