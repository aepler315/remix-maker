// Aligner worker and client plumbing (review 2026-12-18): one request at a
// time in the worker, emissions reuse reported explicitly, a timeout that
// tears a stuck worker down and falls back to envelope cuts, an explicit
// WebGPU request with no adapter reported as WASM, and audio too short for
// the model refused before it runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAlignerHandler } from '../../src/speech/align/worker-core.js';
import { AlignerClient, alignTimeoutMs } from '../../src/speech/align/client.js';
import { proposeCutsWithAligner } from '../../src/speech/align/index.js';
import { resolveBackend } from '../../src/speech/align/runtime.js';
import { alignClip, clipEmissions } from '../../src/speech/align/aligner.js';
import { framesFor } from '../../src/speech/align/features.js';
import { VOCAB_960H } from '../../src/speech/align/models.js';
import { rng, addVowel } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MODELS = { fake: { id: 'fake', vocab: VOCAB_960H, normalize: true, bytes: 0, repo: 'x/y', file: 'm.onnx', revision: 'r' } };

function clip(seconds = 1, sr = 16000) {
  const x = new Float32Array(Math.round(seconds * sr));
  addVowel(x, sr, { t0: 0.2, t1: 0.5, f0: 200 });
  addVowel(x, sr, { t0: 0.6, t1: 0.9, f0: 220 });
  return { x, sr };
}

/** A model session that fails if two runs overlap (a WebGPU session hangs instead). */
function fakeSession() {
  const s = { runs: 0, overlaps: 0, busy: false };
  s.backend = 'wasm'; s.fallbackReason = null;
  s.run = async (samples) => {
    if (s.busy) { s.overlaps++; throw new Error('overlapping session.run'); }
    s.busy = true; s.runs++;
    await sleep(15);
    s.busy = false;
    const frames = framesFor(samples.length), V = 32, r = rng(3);
    const data = new Float32Array(frames * V);
    for (let i = 0; i < data.length; i++) data[i] = r();
    return { data, frames, vocab: V };
  };
  s.release = async () => {};
  return s;
}

function harness() {
  const out = [], session = fakeSession();
  const handle = createAlignerHandler({
    post: (m) => out.push(m),
    fetchModel: async () => ({ bytes: new Uint8Array(4), cached: true }),
    createSession: async () => session,
    models: MODELS,
  });
  const result = (id) => out.find((m) => m.id === id && m.type !== 'progress');
  return { out, session, handle, result };
}

test('worker: two align requests sent together never overlap the model (WebGPU hung on this)', async () => {
  const h = harness();
  const { x, sr } = clip();
  await h.handle({ type: 'load', id: 1, model: 'fake' });
  await Promise.all([
    h.handle({ type: 'align', id: 2, mono: x, sampleRate: sr, transcript: 'mother', clipKey: 'a' }),
    h.handle({ type: 'align', id: 3, mono: x, sampleRate: sr, transcript: 'mother', clipKey: 'b' }),
    h.handle({ type: 'suggest', id: 4, mono: x, sampleRate: sr, clipKey: 'c' }),
  ]);
  assert.equal(h.session.overlaps, 0);
  for (const id of [2, 3, 4]) assert.equal(h.result(id)?.type, 'result', JSON.stringify(h.result(id)));
  assert.equal(h.session.runs, 3);
});

test('worker: a transcript edit sent during the first model run reuses that run, and says so', async () => {
  const h = harness();
  const { x, sr } = clip();
  await h.handle({ type: 'load', id: 1, model: 'fake' });
  const first = h.handle({ type: 'align', id: 2, mono: x, sampleRate: sr, transcript: 'mother', clipKey: 'k' });
  const edit = h.handle({ type: 'align', id: 3, mono: x, sampleRate: sr, transcript: 'moth er', clipKey: 'k' });
  await Promise.all([first, edit]);
  assert.equal(h.session.runs, 1);
  assert.equal(h.result(2).result.emissionsReused, false);
  assert.equal(h.result(3).result.emissionsReused, true);
  assert.equal(h.result(3).result.ms.model, 0);
  assert.deepEqual(h.result(3).result.labels, ['moth', 'er']);
});

test('worker: a failed model run is not reused by the next request', async () => {
  const h = harness();
  const { x, sr } = clip();
  await h.handle({ type: 'load', id: 1, model: 'fake' });
  const run = h.session.run;
  h.session.run = async () => { throw new Error('device lost'); };
  await h.handle({ type: 'align', id: 2, mono: x, sampleRate: sr, transcript: 'mother', clipKey: 'k' });
  assert.equal(h.result(2).type, 'error');
  h.session.run = run;
  await h.handle({ type: 'align', id: 3, mono: x, sampleRate: sr, transcript: 'mother', clipKey: 'k' });
  assert.equal(h.result(3).type, 'result');
  assert.equal(h.result(3).result.emissionsReused, false);
});

// ------------------------------------------------------------ client

/** Stand-in for the module Worker: answers load, never answers align. */
class SilentWorker {
  static last = null;
  constructor() { this.terminated = false; this.onmessage = null; SilentWorker.last = this; }
  postMessage(msg) {
    queueMicrotask(() => this.onmessage?.({ data: { type: 'progress', id: msg.id, phase: 'start' } }));
    if (msg.type === 'load') queueMicrotask(() => this.onmessage?.({ data: { type: 'result', id: msg.id, result: { model: 'fake', backend: 'webgpu', fallbackReason: null, cached: true, bytes: 1, ms: {} } } }));
  }
  terminate() { this.terminated = true; }
}

test('client: an align the worker never answers times out, ends the worker and falls back to envelope cuts', { timeout: 10000 }, async (t) => {
  const prev = globalThis.Worker;
  globalThis.Worker = SilentWorker;
  t.after(() => { globalThis.Worker = prev; });
  const a = new AlignerClient({ model: 'fake' });
  await a.load();
  assert.equal(a.ready, true);
  const stuck = SilentWorker.last;
  const { x, sr } = clip();
  const t0 = Date.now();
  const r = await proposeCutsWithAligner(x, sr, 'mother', { aligner: a, timeoutMs: 60 });
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(r.source, 'envelope');
  assert.match(r.fallbackReason, /did not answer/);
  assert.equal(stuck.terminated, true);
  assert.equal(a.ready, false);
  // A request queued behind the stuck one is rejected too, not left hanging.
  await a.load();
  const p1 = a.align(x, sr, 'mother', { timeoutMs: 60 });
  const p2 = a.align(x, sr, 'mother', { timeoutMs: 0 });
  await assert.rejects(p1, (e) => e.name === 'AlignerTimeout');
  await assert.rejects(p2, (e) => e.name === 'AlignerTimeout');
  // The next call loads a fresh worker.
  await a.load();
  assert.notEqual(SilentWorker.last, stuck);
  a.dispose();
});

/** Stand-in for a healthy worker that runs one request at a time, 80 ms each. */
class QueueWorker {
  constructor() { this.queue = []; this.busy = false; this.onmessage = null; }
  postMessage(msg) { this.queue.push(msg); this._next(); }
  _next() {
    if (this.busy || !this.queue.length) return;
    const msg = this.queue.shift();
    this.busy = true;
    const send = (data) => this.onmessage?.({ data });
    send({ type: 'progress', id: msg.id, phase: 'start' });
    const result = msg.type === 'load' ? { model: 'fake', backend: 'wasm', fallbackReason: null, cached: true, bytes: 1, ms: {} } : { cuts: [], n: msg.id };
    setTimeout(() => { this.busy = false; send({ type: 'result', id: msg.id, result }); this._next(); }, msg.type === 'load' ? 0 : 80);
  }
  terminate() {}
}

test('client: time spent queued behind other clips does not count against a request\'s timeout', { timeout: 10000 }, async (t) => {
  const prev = globalThis.Worker;
  globalThis.Worker = QueueWorker;
  t.after(() => { globalThis.Worker = prev; });
  const a = new AlignerClient({ model: 'fake' });
  await a.load();
  const { x, sr } = clip(0.1);
  // Each takes 80 ms of its own against a 130 ms budget; the third waits 160 ms in the queue first.
  const rs = await Promise.all([1, 2, 3].map(() => a.align(x, sr, 'a', { timeoutMs: 130 })));
  assert.equal(rs.length, 3);
  assert.equal(a.ready, true);
  a.dispose();
});

test('alignTimeoutMs leaves room for the measured WASM time (23 s on the 27 s rant)', () => {
  assert.ok(alignTimeoutMs(27, 'wasm') >= 4 * 23000);
  assert.ok(alignTimeoutMs(27, 'webgpu') >= 20 * 730);
  assert.ok(alignTimeoutMs(3.3, 'webgpu') <= 30000);
});

// ------------------------------------------------------------ backend

test('resolveBackend: an explicit WebGPU request with no adapter runs, and says, WASM', async () => {
  const none = async () => 'wasm', gpu = async () => 'webgpu';
  assert.deepEqual(await resolveBackend('webgpu', { detect: gpu }), { backend: 'webgpu', fallbackReason: null });
  const r = await resolveBackend('webgpu', { detect: none });
  assert.equal(r.backend, 'wasm');
  assert.match(r.fallbackReason, /no WebGPU adapter/);
  assert.deepEqual(await resolveBackend('auto', { detect: none }), { backend: 'wasm', fallbackReason: null });
  assert.deepEqual(await resolveBackend('wasm', { detect: gpu }), { backend: 'wasm', fallbackReason: null });
});

// ------------------------------------------------------------ short audio

test('alignClip: audio shorter than a model frame, or than its letters, is an AlignmentError before the model runs', async () => {
  const run = () => assert.fail('the model must not run');
  for (const [mono, sr, text] of [[new Float32Array(0), 44100, 'a'], [new Float32Array(441), 44100, 'a'], [new Float32Array(4410), 44100, 'mother fucker son']]) {
    await assert.rejects(alignClip(mono, sr, text, { run, vocab: VOCAB_960H }), (e) => e.name === 'AlignmentError' && /too short/.test(e.message), `${mono.length} ${text}`);
  }
});

test('clipEmissions: under one model frame (25 ms) is an AlignmentError, not an ORT shape error', async () => {
  const run = () => assert.fail('the model must not run');
  for (const n of [0, 441, 1000]) {
    await assert.rejects(clipEmissions(new Float32Array(n), 44100, run), (e) => e.name === 'AlignmentError', String(n));
  }
});
