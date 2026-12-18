// Model weights: download once, keep in Cache Storage, offline afterwards.
// Browser-only in practice (Cache Storage and fetch), but it degrades to a
// plain fetch where `caches` is missing (an insecure origin, Node).
//
// The cache name carries a version: bump CACHE_VERSION when the stored
// format changes and the old cache is deleted on the next load. Each entry
// is keyed by the model's URL, which pins a Hugging Face revision, so a new
// revision is a new entry rather than a silent swap.

export const CACHE_VERSION = 1;
export const CACHE_NAME = `remix-maker-aligner-v${CACHE_VERSION}`;
const CACHE_PREFIX = 'remix-maker-aligner-v';

/**
 * @param {string} url
 * @param {{ onProgress?: (p: { phase: 'download', loaded: number, total: number, cached: boolean }) => void,
 *   signal?: AbortSignal, expectBytes?: number }} [opts]
 * @returns {Promise<{ bytes: Uint8Array, cached: boolean }>}
 */
export async function fetchModel(url, { onProgress, signal, expectBytes = 0 } = {}) {
  const store = globalThis.caches ? await openCache() : null;
  if (store) {
    const hit = await store.match(url);
    if (hit) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      onProgress?.({ phase: 'download', loaded: bytes.length, total: bytes.length, cached: true });
      return { bytes, cached: true };
    }
  }
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`model download failed: ${res.status} ${res.statusText} (${url})`);
  const total = Number(res.headers.get('content-length')) || expectBytes;
  let bytes;
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    const parts = [];
    let loaded = 0, lastReport = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded += value.length;
      if (loaded - lastReport > 1 << 20) { lastReport = loaded; onProgress?.({ phase: 'download', loaded, total, cached: false }); }
    }
    bytes = new Uint8Array(loaded);
    let o = 0;
    for (const p of parts) { bytes.set(p, o); o += p.length; }
  } else {
    bytes = new Uint8Array(await res.arrayBuffer());
  }
  if (expectBytes && bytes.length !== expectBytes) {
    throw new Error(`model download incomplete: ${bytes.length} of ${expectBytes} bytes (${url})`);
  }
  onProgress?.({ phase: 'download', loaded: bytes.length, total: bytes.length, cached: false });
  if (store) {
    try {
      await store.put(url, new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) } }));
    } catch { /* quota: run from memory this time */ }
  }
  return { bytes, cached: false };
}

/** True when the model at `url` is already cached. */
export async function isModelCached(url) {
  if (!globalThis.caches) return false;
  const store = await openCache();
  return !!(await store.match(url));
}

/** Removes every cached model (all versions). */
export async function clearModelCache() {
  if (!globalThis.caches) return;
  for (const k of await caches.keys()) if (k.startsWith(CACHE_PREFIX)) await caches.delete(k);
}

async function openCache() {
  // Old versions go as soon as a new one is opened.
  for (const k of await caches.keys()) if (k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME) await caches.delete(k);
  return caches.open(CACHE_NAME);
}
