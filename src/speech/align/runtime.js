// onnxruntime-web session for one aligner model, WebGPU when the browser
// has an adapter, else WASM. Browser-only (it imports the vendored runtime
// by URL); Node tests build the same `run` function from node_modules.
//
// The site has no COOP/COEP, so SharedArrayBuffer is unavailable and WASM
// runs single-threaded unless the page happens to be cross-origin isolated.
// The WebGPU bundle also carries the WASM CPU provider (any operator WebGPU
// lacks falls back to it); the WASM-only bundle is half the download, so it
// is the one used when WebGPU is not.

const VENDOR = new URL('../../../vendor/onnxruntime-web/', import.meta.url).href;

/** 'webgpu' when navigator.gpu gives an adapter, else 'wasm'. */
export async function detectBackend() {
  try {
    const gpu = globalThis.navigator?.gpu;
    if (gpu && await gpu.requestAdapter()) return 'webgpu';
  } catch { /* no adapter */ }
  return 'wasm';
}

/**
 * The backend to try for a requested one. An explicit 'webgpu' with no
 * adapter must not reach ORT: given ['webgpu', 'wasm'] it quietly runs every
 * node on the CPU and the session still looks like WebGPU (reproduced with
 * Chrome --disable-gpu: load() said 'webgpu', fallbackReason null).
 * @param {'auto'|'webgpu'|'wasm'} requested
 * @param {{ detect?: () => Promise<'webgpu'|'wasm'> }} [deps]
 * @returns {Promise<{ backend: 'webgpu'|'wasm', fallbackReason: string|null }>}
 */
export async function resolveBackend(requested, { detect = detectBackend } = {}) {
  if (requested === 'wasm') return { backend: 'wasm', fallbackReason: null };
  const found = await detect();
  if (found === 'webgpu') return { backend: 'webgpu', fallbackReason: null };
  return { backend: 'wasm', fallbackReason: requested === 'webgpu' ? 'no WebGPU adapter in this browser' : null };
}

const runtimes = new Map();
async function loadOrt(backend) {
  if (!runtimes.has(backend)) {
    runtimes.set(backend, (async () => {
      const ort = await import(VENDOR + (backend === 'webgpu' ? 'ort.webgpu.min.mjs' : 'ort.wasm.min.mjs'));
      ort.env.wasm.wasmPaths = VENDOR;
      ort.env.wasm.numThreads = globalThis.crossOriginIsolated ? Math.min(4, globalThis.navigator?.hardwareConcurrency || 1) : 1;
      ort.env.wasm.proxy = false;
      return ort;
    })());
  }
  return runtimes.get(backend);
}

/**
 * @param {Uint8Array} bytes the .onnx file
 * @param {{ backend?: 'auto'|'webgpu'|'wasm' }} [opts]
 * @returns {Promise<{ backend: 'webgpu'|'wasm', fallbackReason: string|null,
 *   run: (samples: Float32Array) => Promise<{ data: Float32Array, frames: number, vocab: number }>,
 *   release: () => Promise<void> }>}
 */
export async function createSession(bytes, { backend = 'auto' } = {}) {
  let { backend: want, fallbackReason } = await resolveBackend(backend);
  let ort, session;
  try {
    ort = await loadOrt(want);
    session = await ort.InferenceSession.create(bytes, {
      executionProviders: want === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm'],
      graphOptimizationLevel: 'all',
    });
  } catch (e) {
    if (want !== 'webgpu') throw e;
    fallbackReason = String(e?.message || e);
    want = 'wasm';
    ort = await loadOrt('wasm');
    session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  }
  const input = session.inputNames[0], output = session.outputNames[0];
  return {
    backend: want,
    fallbackReason,
    async run(samples) {
      const r = await session.run({ [input]: new ort.Tensor('float32', samples, [1, samples.length]) });
      const o = r[output];
      const data = o.data instanceof Float32Array ? new Float32Array(o.data) : Float32Array.from(o.data);
      o.dispose?.();
      return { data, frames: o.dims[1], vocab: o.dims[2] };
    },
    release: () => session.release(),
  };
}
