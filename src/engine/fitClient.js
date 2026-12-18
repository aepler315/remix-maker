// Fit client: a pool of fit workers, a two-level priority queue and a
// byte-capped LRU cache of fitted clips (spec "Engines": a keypress never
// waits on a render; the next syllable is rendered ahead; least recently used
// renders are dropped past a size cap).
//
// Scheduling rules
// - 'now' jobs always run before queued 'ahead' jobs.
// - An 'ahead' job starts only when no 'now' job is queued or running, and at
//   most aheadLimitFor(live workers) = max(1, live - 2) run at once. On the
//   default 3-worker pool that keeps 2 workers free, so the two 'now' jobs a
//   placement produces (the new entry and the one whose slot it closes) both
//   start at once. Renders cannot be pre-empted, so this is the strongest
//   guarantee short of killing workers: more simultaneous 'now' jobs than free
//   workers can still wait behind a running 'ahead' render, and a 2-worker
//   pool keeps only one worker free. The pool has at least 2 workers.
// - Requests for a job already queued or running share its promise; a 'now'
//   request promotes a queued 'ahead' job.
// - A job posted to a worker that then fails to load goes back to the front of
//   its queue (it never ran). A worker that crashes after it was ready rejects
//   its job: that job may be what crashed it, and retrying could take down the
//   rest of the pool.
// - job.samples is copied to the worker, never transferred: the same slice is
//   rendered again and again. Only the result buffer is transferred back.
//
// Results are shared with the cache and with every caller of the same job:
// treat them as read-only and never transfer them (copy first).

import { fitJobKey } from './rubberband.js';

export const DEFAULT_CACHE_BYTES = 256 * 1024 * 1024;

/** Byte-capped least-recently-used map. Pure; values report their size via `sizeOf`. */
export class LruByteCache {
  /**
   * @param {number} maxBytes
   * @param {(value: any) => number} [sizeOf]
   */
  constructor(maxBytes, sizeOf = (v) => v.byteLength) {
    this.maxBytes = maxBytes;
    this.sizeOf = sizeOf;
    this.bytes = 0;
    this.evictions = 0;
    /** @type {Map<string, {value: any, size: number}>} insertion order = recency order */
    this._map = new Map();
  }

  get size() { return this._map.size; }

  /** Keys from least to most recently used. */
  keys() { return [...this._map.keys()]; }

  _usable(entry) {
    // A transferred (detached) array reports byteLength 0: it is gone.
    const v = entry.value;
    return !(v && v.buffer && v.buffer.byteLength === 0 && entry.size > 0);
  }

  has(key) {
    const e = this._map.get(key);
    return e !== undefined && this._usable(e);
  }

  /** Returns the value and marks it most recently used. */
  get(key) {
    const e = this._map.get(key);
    if (e === undefined) return undefined;
    if (!this._usable(e)) { this.delete(key); return undefined; }
    this._map.delete(key);
    this._map.set(key, e);
    return e.value;
  }

  /** Inserts or replaces; evicts least recently used entries past the cap. A value larger than the cap is not stored. */
  set(key, value) {
    this.delete(key);
    const size = this.sizeOf(value);
    if (size > this.maxBytes) return false;
    this._map.set(key, { value, size });
    this.bytes += size;
    while (this.bytes > this.maxBytes) {
      const oldest = this._map.keys().next().value;
      this.delete(oldest);
      this.evictions++;
    }
    return true;
  }

  delete(key) {
    const e = this._map.get(key);
    if (e === undefined) return false;
    this._map.delete(key);
    this.bytes -= e.size;
    return true;
  }

  clear() {
    this._map.clear();
    this.bytes = 0;
  }
}

/**
 * Most 'ahead' renders allowed at once with `live` workers: all but two, at
 * least one (prefetching must still happen on a 2-worker pool).
 */
export function aheadLimitFor(live) {
  return Math.max(1, live - 2);
}

/** navigator.hardwareConcurrency - 1, capped at 3, at least 1 (the contract's default). */
export function defaultPoolSize() {
  const hc = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2;
  return Math.min(3, Math.max(1, hc - 1));
}

function defaultWorkerFactory(index, { warmup = true } = {}) {
  const url = new URL(warmup ? './fitWorker.js' : './fitWorker.js?warmup=0', import.meta.url);
  return new Worker(url, { type: 'module', name: `fit-worker-${index}` });
}

/** The fields a worker needs; anything else on the job (callbacks, ids) stays here. */
function wireJob(job) {
  return {
    samples: job.samples,
    sampleRate: job.sampleRate,
    leadIn: job.leadIn,
    bodyOut: job.bodyOut,
    semitones: job.semitones,
    formantPreserve: job.formantPreserve,
    quality: job.quality,
    engineConfig: job.engineConfig,
  };
}

export class FitClient {
  /**
   * @param {{poolSize?: number, maxCacheBytes?: number, warmup?: boolean,
   *          workerFactory?: (index: number, opts: object) => Worker,
   *          onRender?: (info: {key: string, priority: string, ms: number, waitMs: number, totalMs: number, worker: number}) => void}} [opts]
   */
  constructor({ poolSize = defaultPoolSize(), maxCacheBytes = DEFAULT_CACHE_BYTES, warmup = true, workerFactory = defaultWorkerFactory, onRender = null } = {}) {
    this.poolSize = Math.max(2, Math.floor(poolSize) || 0);
    this.aheadLimit = aheadLimitFor(this.poolSize);
    this.cache = new LruByteCache(maxCacheBytes);
    this.onRender = onRender;
    this.stats = { hits: 0, misses: 0, shared: 0, promoted: 0, renders: 0, errors: 0, requeued: 0 };
    this._nowQ = [];
    this._aheadQ = [];
    /** @type {Map<string, object>} queued or running task per job key */
    this._tasks = new Map();
    this._aheadRunning = 0;
    this._nowRunning = 0;
    this._nextId = 1;
    this._fatal = null;
    this._workers = [];
    const readies = [];
    for (let i = 0; i < this.poolSize; i++) {
      const w = { index: i, worker: null, task: null, alive: true, ready: false, info: null };
      readies.push(new Promise((resolve) => { w.readyResolve = resolve; }));
      w.worker = workerFactory(i, { warmup });
      w.worker.onmessage = (ev) => this._onMessage(w, ev.data);
      w.worker.onerror = (ev) => {
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
        this._onWorkerFailure(w, (ev && ev.message) || 'worker failed to load');
      };
      w.worker.onmessageerror = () => this._onWorkerFailure(w, 'worker message could not be deserialized');
      this._workers.push(w);
    }
    /** Resolves with one { index, info } or { index, error } per worker once each has reported. */
    this.ready = Promise.all(readies);
  }

  /**
   * Renders (or returns the cached render of) a fit job.
   * @returns {Promise<Float32Array>} shared, read-only result
   */
  render(job, { priority = 'now' } = {}) {
    const key = fitJobKey(job);
    const hit = this.cache.get(key);
    if (hit) { this.stats.hits++; return Promise.resolve(hit); }
    if (this._fatal) return Promise.reject(new Error(this._fatal));
    const pending = this._tasks.get(key);
    if (pending) {
      this.stats.shared++;
      if (priority === 'now' && pending.priority === 'ahead' && !pending.worker) {
        const i = this._aheadQ.indexOf(pending);
        if (i >= 0) this._aheadQ.splice(i, 1);
        pending.priority = 'now';
        this._nowQ.push(pending);
        this.stats.promoted++;
        this._pump();
      }
      return pending.promise;
    }
    this.stats.misses++;
    const task = { id: this._nextId++, key, job: wireJob(job), priority: priority === 'ahead' ? 'ahead' : 'now', worker: null, queuedAt: now(), startedAs: null };
    task.promise = new Promise((resolve, reject) => { task.resolve = resolve; task.reject = reject; });
    this._tasks.set(key, task);
    (task.priority === 'now' ? this._nowQ : this._aheadQ).push(task);
    this._pump();
    return task.promise;
  }

  /** Queues a background render. Failures are swallowed here; the returned promise still reports them. */
  prefetch(job) {
    const p = this.render(job, { priority: 'ahead' });
    p.catch(() => {});
    return p;
  }

  /** True when the job's render is cached. */
  has(job) {
    return this.cache.has(fitJobKey(job));
  }

  /** Drops every cached render. Queued and running jobs are unaffected. */
  clear() {
    this.cache.clear();
  }

  /** Engine statistics from every live worker. */
  async workerStats() {
    return Promise.all(this._workers.filter((w) => w.alive).map((w) => this._request(w, { type: 'stats' })));
  }

  /** Terminates the workers and rejects everything still pending. */
  dispose() {
    this._fail('FitClient disposed');
    for (const w of this._workers) { w.alive = false; w.worker.terminate(); }
  }

  get queued() { return this._nowQ.length + this._aheadQ.length; }

  _request(w, msg) {
    // Side-channel requests (stats) bypass the job queue; ids are negative.
    const id = -this._nextId++;
    return new Promise((resolve) => {
      (w.side ||= new Map()).set(id, resolve);
      w.worker.postMessage({ ...msg, id });
    });
  }

  _pump() {
    for (const w of this._workers) {
      if (!w.alive || w.task) continue;
      let task = this._nowQ.shift();
      // 'ahead' waits for every 'now' job to finish, so a burst of 'now' jobs
      // finds the reserved workers still free.
      if (!task && this._nowRunning === 0 && this._aheadRunning < this.aheadLimit) task = this._aheadQ.shift();
      if (!task) return;
      this._start(w, task);
    }
  }

  _start(w, task) {
    w.task = task;
    task.worker = w;
    task.startedAs = task.priority;
    task.startedAt = now();
    if (task.startedAs === 'ahead') this._aheadRunning++;
    else this._nowRunning++;
    w.worker.postMessage({ id: task.id, job: task.job });
  }

  _finish(w) {
    const task = w.task;
    w.task = null;
    if (task) {
      if (task.startedAs === 'ahead') this._aheadRunning--;
      else this._nowRunning--;
      this._tasks.delete(task.key);
    }
    return task;
  }

  _onMessage(w, msg) {
    if (!msg) return;
    if (msg.type === 'ready') {
      w.info = msg.info || null;
      w.ready = !msg.error;
      w.readyResolve(msg.error ? { index: w.index, error: msg.error } : { index: w.index, info: msg.info });
      if (msg.error) this._onWorkerFailure(w, msg.error);
      return;
    }
    if (msg.id < 0 && w.side && w.side.has(msg.id)) {
      const resolve = w.side.get(msg.id);
      w.side.delete(msg.id);
      resolve(msg.stats ? { index: w.index, ...msg.stats } : { index: w.index, error: msg.error });
      return;
    }
    if (!w.task || w.task.id !== msg.id) return;
    const task = this._finish(w);
    if (msg.error) {
      this.stats.errors++;
      task.reject(new Error(msg.error));
    } else {
      this.stats.renders++;
      this.cache.set(task.key, msg.samples);
      const end = now();
      if (this.onRender) {
        try {
          this.onRender({ key: task.key, priority: task.startedAs, ms: msg.ms, fresh: msg.fresh, waitMs: task.startedAt - task.queuedAt, totalMs: end - task.queuedAt, worker: w.index });
        } catch { /* a listener must not break scheduling */ }
      }
      task.resolve(msg.samples);
    }
    this._pump();
  }

  _onWorkerFailure(w, message) {
    if (!w.alive) return;
    w.alive = false;
    w.readyResolve({ index: w.index, error: message });
    const task = this._finish(w);
    if (task) {
      if (!w.ready) {
        // Posted before the worker was ready (app code renders without
        // awaiting `ready`): it never ran, so another worker takes it.
        // With no worker left, _fail below rejects it with the queue.
        task.worker = null;
        task.startedAs = null;
        this._tasks.set(task.key, task);
        (task.priority === 'now' ? this._nowQ : this._aheadQ).unshift(task);
        this.stats.requeued++;
      } else {
        this.stats.errors++;
        task.reject(new Error(message));
      }
    }
    try { w.worker.terminate(); } catch { /* already gone */ }
    const live = this._workers.filter((x) => x.alive).length;
    if (!live) this._fail(`no fit worker could start: ${message}`);
    else {
      this.aheadLimit = aheadLimitFor(live);
      this._pump();
    }
  }

  _fail(message) {
    this._fatal = message;
    const pending = [...this._nowQ, ...this._aheadQ];
    this._nowQ.length = 0;
    this._aheadQ.length = 0;
    for (const t of pending) { this._tasks.delete(t.key); t.reject(new Error(message)); }
    for (const w of this._workers) {
      const t = this._finish(w);
      if (t) t.reject(new Error(message));
    }
  }
}

function now() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
