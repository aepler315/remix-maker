// Fit worker (module worker): renders fit jobs with Rubber Band.
//
// Protocol
//   out at start: { type: 'ready', info } or { type: 'ready', error }
//   in:  { id, job }            -> out: { id, samples, ms }   (samples' buffer transferred)
//                                  or   { id, error }
//   in:  { id, type: 'stats' }  -> out: { id, stats }
// `ms` is the time spent inside renderFit, so callers can tell engine cost from
// queueing and postMessage overhead.
//
// The wasm is fetched relative to this module and compiled from bytes, so the
// site needs no special headers and no application/wasm MIME type. Add
// `?warmup=0` to the worker URL to skip the warm-up render.

import { loadRubberBand, renderFit } from './rubberband.js';

const params = new URL(self.location.href).searchParams;
const WARMUP = params.get('warmup') !== '0';

// The wasm prints engine warnings through console.log; count them so a test
// harness can assert there were none.
const engineLog = [];
const consoleLog = console.log.bind(console);
console.log = (...args) => {
  const line = args.map(String).join(' ');
  if (line.startsWith('RubberBand')) {
    if (engineLog.length < 50) engineLog.push(line);
    else engineLog[49] = line;
    engineLog.count = (engineLog.count || 0) + 1;
  }
  consoleLog(...args);
};

/** A 150 ms voiced syllable stand-in, rendered once so V8 tiers up the hot
 *  wasm functions before the first real job. */
function warmUp(rb) {
  const sr = 44100;
  const n = Math.round(0.15 * sr);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    x[i] = 0.2 * (Math.sin(2 * Math.PI * 140 * t) + 0.5 * Math.sin(2 * Math.PI * 280 * t) + 0.25 * Math.sin(2 * Math.PI * 420 * t));
  }
  renderFit(rb, { samples: x, sampleRate: sr, leadIn: Math.round(0.04 * sr), bodyOut: Math.round(0.22 * sr), semitones: 3.5, quality: 'preview' });
}

const started = performance.now();
const enginePromise = (async () => {
  const url = new URL('../../vendor/rubberband-wasm/rubberband.wasm', import.meta.url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${url.pathname}: HTTP ${res.status}`);
  const bytes = await res.arrayBuffer();
  const fetchMs = performance.now() - started;
  const rb = await loadRubberBand(bytes);
  let warmupMs = 0;
  if (WARMUP) {
    const t = performance.now();
    warmUp(rb);
    warmupMs = performance.now() - t;
  }
  const info = {
    wasmUrl: url.pathname,
    wasmBytes: bytes.byteLength,
    contentType: res.headers.get('content-type'),
    fetchMs,
    compileMs: rb.timings.compileMs,
    instantiateMs: rb.timings.instantiateMs,
    warmupMs,
    readyMs: performance.now() - started,
    crossOriginIsolated: self.crossOriginIsolated === true,
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    workerType: typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope ? 'module worker' : 'unknown',
  };
  return { rb, info };
})();

enginePromise.then(
  ({ info }) => self.postMessage({ type: 'ready', info }),
  (err) => self.postMessage({ type: 'ready', error: String((err && err.message) || err) }),
);

self.onmessage = async (event) => {
  const msg = event.data || {};
  const id = msg.id;
  try {
    const { rb } = await enginePromise;
    if (msg.type === 'stats') {
      self.postMessage({
        id,
        stats: { counters: { ...rb.counters }, memoryBytes: rb.memoryBytes, lastRender: rb.lastRender, engineLogCount: engineLog.count || 0, engineLog: engineLog.slice() },
      });
      return;
    }
    const t = performance.now();
    const samples = renderFit(rb, msg.job);
    const ms = performance.now() - t;
    self.postMessage({ id, samples, ms, fresh: rb.lastRender ? rb.lastRender.fresh : null }, [samples.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
