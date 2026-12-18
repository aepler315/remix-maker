// The aligner Worker's message handling, with its dependencies injected, so
// Node tests drive it with a fake model session (worker.js wires it to
// `self`, the real Cache Storage fetch and onnxruntime-web).
//
// Messages run strictly one at a time. Two overlapping session.run() calls
// on one WebGPU session never return (reproduced 2026-12-18: two concurrent
// align() calls on one AlignerClient hung for good, and every later call on
// that worker with them), so a second request waits for the first. A clip's
// emissions are also shared while they are being computed: a transcript edit
// made during the clip's first model run waits for that run instead of
// starting a second one.
//
// In:  { type: 'load', id, model, baseUrl?, backend? }
//      { type: 'align', id, mono, sampleRate, transcript, clipKey?, opts? }
//      { type: 'suggest', id, mono, sampleRate, clipKey? }
//      { type: 'dispose', id }
// Out: { type: 'progress', id, phase: 'start' } when the request leaves the queue,
//      { type: 'progress', id, phase: 'download'|'compile'|'align', ... }
//      { type: 'result', id, result }  |  { type: 'error', id, error: { name, message, token } }
import { MODELS, DEFAULT_MODEL, modelUrl } from './models.js';
import { alignClip, clipEmissions, emissionsKey, suggestTranscript } from './aligner.js';

const now = () => (globalThis.performance?.now?.() ?? Date.now());

/**
 * @param {{ post: (msg: Object, transfer?: Transferable[]) => void,
 *   fetchModel: (url: string, o: Object) => Promise<{ bytes: Uint8Array, cached: boolean }>,
 *   createSession: (bytes: Uint8Array, o: { backend: string }) => Promise<{ backend: string,
 *     fallbackReason: string|null, run: Function, release: () => Promise<void> }>,
 *   models?: Record<string, Object> }} deps
 * @returns {(msg: Object) => Promise<void>} handles one message; calls are queued
 */
export function createAlignerHandler({ post, fetchModel, createSession, models = MODELS }) {
  let loaded = null; // { model, session, info }
  let lastEm = null; // { key, em: Promise<emissions> } the last clip's model output

  async function load({ id, model = DEFAULT_MODEL, baseUrl = null, backend = 'auto' }) {
    const m = models[model];
    if (!m) throw new Error(`unknown aligner model ${model}`);
    if (loaded?.model.id === model && (backend === 'auto' || loaded.info.backend === backend)) return loaded.info;
    if (loaded) { await loaded.session.release().catch(() => {}); loaded = null; lastEm = null; }
    const url = modelUrl(m, baseUrl);
    const t0 = now();
    const { bytes, cached } = await fetchModel(url, {
      expectBytes: baseUrl ? 0 : m.bytes,
      onProgress: (p) => post({ type: 'progress', id, ...p, model }),
    });
    const t1 = now();
    post({ type: 'progress', id, phase: 'compile', model });
    const session = await createSession(bytes, { backend });
    const t2 = now();
    const info = { model, backend: session.backend, fallbackReason: session.fallbackReason, cached, bytes: bytes.length, ms: { download: t1 - t0, compile: t2 - t1 } };
    loaded = { model: m, session, info };
    return info;
  }

  /** @returns {Promise<{ em: Object, reused: boolean }>} */
  async function emissionsFor(mono, sampleRate, clipKey, id) {
    const key = emissionsKey(clipKey, mono, sampleRate);
    if (key != null && lastEm?.key === key) return { em: await lastEm.em, reused: true };
    const p = clipEmissions(mono, sampleRate, (s) => loaded.session.run(s), {
      normalize: loaded.model.normalize,
      onProgress: (pr) => post({ type: 'progress', id, ...pr }),
    });
    const entry = key != null ? { key, em: p } : null;
    lastEm = entry;
    try {
      return { em: await p, reused: false };
    } catch (e) {
      if (lastEm === entry) lastEm = null; // never reuse a failed run
      throw e;
    }
  }

  async function handle(msg) {
    const { id } = msg;
    // The request leaves the queue now: the client's timeout counts from here.
    post({ type: 'progress', id, phase: 'start' });
    try {
      if (msg.type === 'load') { post({ type: 'result', id, result: await load(msg) }); return; }
      if (msg.type === 'dispose') {
        if (loaded) await loaded.session.release().catch(() => {});
        loaded = null; lastEm = null;
        post({ type: 'result', id, result: true });
        return;
      }
      if (!loaded) throw new Error('aligner model not loaded');
      if (msg.type === 'align') {
        const t0 = now();
        const { em, reused } = await emissionsFor(msg.mono, msg.sampleRate, msg.clipKey, id);
        const t1 = now();
        const r = await alignClip(msg.mono, msg.sampleRate, msg.transcript, {
          ...msg.opts, emissions: em, vocab: loaded.model.vocab,
        });
        const result = {
          ...r.cuts,
          alignment: {
            words: r.alignment.words, syllables: r.alignment.syllables, target: r.alignment.target,
            score: r.alignment.score,
          },
          model: loaded.model.id, backend: loaded.info.backend,
          emissionsReused: reused,
          ms: { model: reused ? 0 : t1 - t0, align: now() - t1 },
        };
        post({ type: 'result', id, result });
        return;
      }
      if (msg.type === 'suggest') {
        const { em } = await emissionsFor(msg.mono, msg.sampleRate, msg.clipKey, id);
        post({ type: 'result', id, result: suggestTranscript(em, loaded.model.vocab) });
        return;
      }
      throw new Error(`unknown message ${msg.type}`);
    } catch (e) {
      post({ type: 'error', id, error: { name: e?.name || 'Error', message: String(e?.message || e), token: e?.token ?? null } });
    }
  }

  // One message at a time, in arrival order.
  let tail = Promise.resolve();
  return (msg) => {
    const run = tail.then(() => handle(msg));
    tail = run.catch(() => {});
    return run;
  };
}
