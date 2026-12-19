// Worker, client and entry points of the audio-first word flow: the detect
// and alignWords messages, the per-clip emissions cache (LRU), and the
// model-or-envelope choice the Clips screen calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAlignerHandler, EM_CACHE_SIZE } from '../../src/speech/align/worker-core.js';
import { AlignerClient } from '../../src/speech/align/client.js';
import { detectWordsWithAligner, syllablesForWords } from '../../src/speech/align/index.js';
import { framesFor } from '../../src/speech/align/features.js';
import { VOCAB_960H } from '../../src/speech/align/models.js';
import { rng, addVowel, addNoise } from './helpers.js';

const MODELS = { fake: { id: 'fake', vocab: VOCAB_960H, normalize: true, bytes: 0, repo: 'x/y', file: 'm.onnx', revision: 'r' } };
const SR = 16000;

function clip(seconds = 1.6, seed = 1) {
  const x = new Float32Array(Math.round(seconds * SR));
  addNoise(x, SR, { amp: 0.0005, seed });
  addVowel(x, SR, { t0: 0.2, t1: 0.5, f0: 200 });
  addVowel(x, SR, { t0: 0.9, t1: 1.3, f0: 220 });
  return x;
}

/** Logits: blank everywhere except letters over the two vowels and a separator between. */
function session() {
  const s = { runs: 0, backend: 'wasm', fallbackReason: null };
  s.run = async (samples) => {
    s.runs++;
    const frames = framesFor(samples.length), V = 32, r = rng(5);
    const data = new Float32Array(frames * V);
    for (let t = 0; t < frames; t++) {
      for (let v = 0; v < V; v++) data[t * V + v] = r() * 0.1;
      const sec = t * 0.02;
      const letter = (sec > 0.25 && sec < 0.45) || (sec > 0.95 && sec < 1.25);
      data[t * V + (letter && t % 2 ? 5 + (t % 20) : 0)] = 12;
    }
    return { data, frames, vocab: V };
  };
  s.release = async () => {};
  return s;
}

function harness() {
  const out = [], sess = session();
  const handle = createAlignerHandler({
    post: (m) => out.push(m),
    fetchModel: async () => ({ bytes: new Uint8Array(4), cached: true }),
    createSession: async () => sess,
    models: MODELS,
  });
  const result = (id) => out.find((m) => m.id === id && m.type !== 'progress');
  return { out, sess, handle, result };
}

test('worker detect: word segments from the model, with detect progress', async () => {
  const h = harness();
  const x = clip();
  await h.handle({ type: 'load', id: 1, model: 'fake' });
  await h.handle({ type: 'detect', id: 2, mono: x, sampleRate: SR, clipKey: 'a' });
  const r = h.result(2);
  assert.equal(r.type, 'result', JSON.stringify(r));
  assert.equal(r.result.source, 'aligner');
  assert.equal(r.result.model, 'fake');
  assert.equal(r.result.emissionsReused, false);
  assert.equal(r.result.segments.length, 2, JSON.stringify(r.result.segments));
  const [a, b] = r.result.segments;
  assert.ok(a.start < 0.25 && a.end > 0.45 && a.end <= b.start && b.start < 0.95 && b.end > 1.25, JSON.stringify(r.result.segments));
  for (const s of r.result.segments) assert.ok(typeof s.guess === 'string' && s.guess.length && s.confidence > 0);
  const prog = h.out.filter((m) => m.id === 2 && m.type === 'progress' && m.phase !== 'start');
  assert.ok(prog.length && prog.every((m) => m.phase === 'detect'), JSON.stringify(prog));
});

test('worker alignWords: per-segment errors come back in the result, never as a failed request', async () => {
  const h = harness();
  const x = clip();
  await h.handle({ type: 'load', id: 1, model: 'fake' });
  const segments = [{ start: 0.18, end: 0.55, text: 'mother' }, { start: 0.85, end: 1.35, text: 'Жson of' }, { start: 1.4, end: 1.5, text: '', skip: true }];
  await h.handle({ type: 'alignWords', id: 2, mono: x, sampleRate: SR, segments, clipKey: 'a' });
  const r = h.result(2);
  assert.equal(r.type, 'result', JSON.stringify(r));
  assert.equal(r.result.segments[0].method, 'aligner');
  assert.equal(r.result.segments[1].error.name, 'TranscriptError');
  assert.equal(r.result.segments[1].error.token, 'Жson');
  assert.equal(r.result.segments[1].count, 2);
  assert.equal(r.result.segments[2].status, 'skipped');
  assert.equal(r.result.slices.length, 4);
  assert.equal(r.result.transcript, 'mother Жson of');
});

test('worker: emissions are kept per clip (LRU), so alternating clips does not rerun the model', async () => {
  const h = harness();
  const a = clip(1.6, 1), b = clip(1.6, 2);
  await h.handle({ type: 'load', id: 1, model: 'fake' });
  await h.handle({ type: 'detect', id: 2, mono: a, sampleRate: SR, clipKey: 'A' });
  await h.handle({ type: 'detect', id: 3, mono: b, sampleRate: SR, clipKey: 'B' });
  await h.handle({ type: 'alignWords', id: 4, mono: a, sampleRate: SR, clipKey: 'A', segments: [{ start: 0.18, end: 0.55, text: 'mother' }] });
  await h.handle({ type: 'align', id: 5, mono: b, sampleRate: SR, clipKey: 'B', transcript: 'son' });
  assert.equal(h.sess.runs, 2);
  assert.equal(h.result(4).result.emissionsReused, true);
  assert.equal(h.result(4).result.ms.model, 0);
  assert.equal(h.result(5).result.emissionsReused, true);
  // Past EM_CACHE_SIZE other clips the oldest is dropped and runs again.
  for (let k = 0; k < EM_CACHE_SIZE; k++) await h.handle({ type: 'detect', id: 10 + k, mono: clip(1.6, 10 + k), sampleRate: SR, clipKey: `K${k}` });
  const runs = h.sess.runs;
  await h.handle({ type: 'detect', id: 30, mono: a, sampleRate: SR, clipKey: 'A' });
  assert.equal(h.result(30).result.emissionsReused, false);
  assert.equal(h.sess.runs, runs + 1);
  // A dispose forgets them all.
  await h.handle({ type: 'dispose', id: 31 });
  await h.handle({ type: 'load', id: 32, model: 'fake' });
  await h.handle({ type: 'detect', id: 33, mono: a, sampleRate: SR, clipKey: 'A' });
  assert.equal(h.result(33).result.emissionsReused, false);
});

test('worker: a failed run is not cached for detect either', async () => {
  const h = harness();
  const x = clip();
  await h.handle({ type: 'load', id: 1, model: 'fake' });
  const run = h.sess.run;
  h.sess.run = async () => { throw new Error('device lost'); };
  await h.handle({ type: 'detect', id: 2, mono: x, sampleRate: SR, clipKey: 'k' });
  assert.equal(h.result(2).type, 'error');
  h.sess.run = run;
  await h.handle({ type: 'detect', id: 3, mono: x, sampleRate: SR, clipKey: 'k' });
  assert.equal(h.result(3).result.emissionsReused, false);
});

// ------------------------------------------------------------ client

class EchoWorker {
  static sent = [];
  constructor() { this.onmessage = null; }
  postMessage(msg) {
    EchoWorker.sent.push(msg);
    const send = (data) => queueMicrotask(() => this.onmessage?.({ data }));
    send({ type: 'progress', id: msg.id, phase: 'start' });
    const result = msg.type === 'load' ? { model: 'fake', backend: 'wasm', fallbackReason: null, cached: true, bytes: 1, ms: {} } : { echo: msg.type, segments: msg.segments ?? [] };
    send({ type: 'result', id: msg.id, result });
  }
  terminate() {}
}

test('client: detectWords and alignWords send their messages with copied samples and plain segments', async (t) => {
  const prev = globalThis.Worker;
  globalThis.Worker = EchoWorker;
  t.after(() => { globalThis.Worker = prev; });
  EchoWorker.sent = [];
  const a = new AlignerClient({ model: 'fake' });
  const x = clip();
  const d = await a.detectWords(x, SR, { clipKey: 'c1' });
  assert.equal(d.echo, 'detect');
  const w = await a.alignWords(x, SR, [{ start: 0.1, end: 0.5, text: 'mother', guess: 'ater', extra: { big: 1 } }], { clipKey: 'c1' });
  assert.equal(w.echo, 'alignWords');
  const msgs = EchoWorker.sent.filter((m) => m.type !== 'load');
  assert.deepEqual(msgs.map((m) => [m.type, m.clipKey, m.sampleRate]), [['detect', 'c1', SR], ['alignWords', 'c1', SR]]);
  assert.notEqual(msgs[0].mono, x);
  assert.equal(x.length, Math.round(1.6 * SR)); // the caller keeps its samples
  assert.deepEqual(msgs[1].segments, [{ start: 0.1, end: 0.5, text: 'mother', skip: false }]);
  a.dispose();
});

// ------------------------------------------------------------ entry points

test('detectWordsWithAligner: the model when ready, else the envelope, saying why', async () => {
  const x = clip();
  const none = await detectWordsWithAligner(x, SR, { aligner: null });
  assert.equal(none.source, 'envelope');
  assert.equal(none.fallbackReason, null);
  assert.equal(none.segments.length, 2);
  const notReady = await detectWordsWithAligner(x, SR, { aligner: { ready: false, detectWords: () => assert.fail('not ready') } });
  assert.equal(notReady.source, 'envelope');
  const seg = [{ start: 0.2, end: 0.5, confidence: 0.5, guess: 'mother' }];
  const ok = await detectWordsWithAligner(x, SR, { aligner: { ready: true, detectWords: async (m, sr, o) => ({ segments: seg, model: 'fake', clipKey: o.clipKey }) }, clipKey: 'c' });
  assert.equal(ok.source, 'aligner');
  assert.equal(ok.segments, seg);
  assert.equal(ok.clipKey, 'c');
  const failed = await detectWordsWithAligner(x, SR, { aligner: { ready: true, detectWords: async () => { throw new Error('aligner did not answer within 21 s'); } } });
  assert.equal(failed.source, 'envelope');
  assert.match(failed.fallbackReason, /did not answer/);
  const deaf = await detectWordsWithAligner(x, SR, { aligner: { ready: true, detectWords: async () => ({ segments: [] }) } });
  assert.equal(deaf.source, 'envelope');
  assert.equal(deaf.fallbackReason, 'the model heard no words');
  const silent = await detectWordsWithAligner(new Float32Array(SR), SR, { aligner: { ready: true, detectWords: async () => ({ segments: [] }) } });
  assert.deepEqual(silent.segments, []);
});

test('syllablesForWords: one-syllable boxes skip the aligner; boxes of several use it; a failure falls back per segment', async () => {
  const x = clip();
  const segs1 = [{ start: 0.18, end: 0.55, text: 'moth' }, { start: 0.85, end: 1.35, text: 'son' }];
  const never = { ready: true, alignWords: () => assert.fail('the aligner must not be called') };
  const r1 = await syllablesForWords(x, SR, segs1, { aligner: never });
  assert.equal(r1.source, 'none');
  assert.deepEqual(r1.slices, [{ start: 0.18, end: 0.55 }, { start: 0.85, end: 1.35 }]);
  const segs2 = [{ start: 0.18, end: 0.55, text: 'mother' }, { start: 0.85, end: 1.35, text: 'son' }];
  let called = 0;
  const r2 = await syllablesForWords(x, SR, segs2, { aligner: { ready: true, alignWords: async (m, sr, s, o) => { called++; return { source: 'aligner', slices: [], segments: s, clipKey: o.clipKey }; } }, clipKey: 'k' });
  assert.equal(called, 1);
  assert.equal(r2.source, 'aligner');
  assert.equal(r2.clipKey, 'k');
  const r3 = await syllablesForWords(x, SR, segs2, { aligner: { ready: true, alignWords: async () => { throw new Error('aligner disposed'); } } });
  assert.equal(r3.source, 'envelope');
  assert.equal(r3.fallbackReason, 'aligner disposed');
  assert.deepEqual(r3.labels, ['moth', 'er', 'son']);
  const r4 = await syllablesForWords(x, SR, segs2, { aligner: null });
  assert.equal(r4.source, 'envelope');
  assert.equal(r4.fallbackReason, null);
});

// ------------------------------------------------------------ review 2026-12-18 (second builder)

/** The real worker-core in-process behind the client (structured clone skipped). */
class InProcessWorker {
  static session = null;
  static posted = [];
  static sent = [];
  constructor() {
    this.onmessage = null;
    this.handle = createAlignerHandler({
      post: (m) => { InProcessWorker.posted.push(m); queueMicrotask(() => this.onmessage?.({ data: m })); },
      fetchModel: async () => ({ bytes: new Uint8Array(4), cached: true }),
      createSession: async () => InProcessWorker.session,
      models: MODELS,
    });
  }
  postMessage(msg) { InProcessWorker.sent.push({ type: msg.type, clipKey: msg.clipKey, wantEmissions: msg.wantEmissions }); this.handle(msg); }
  terminate() {}
}

const within = (p, ms) => Promise.race([p, new Promise((res) => setTimeout(() => res('still waiting'), ms))]);

test('client: once detectWords brought a clip\'s model output back, alignWords answers on the main thread even while the worker is stuck on another clip', async (t) => {
  const prev = globalThis.Worker;
  globalThis.Worker = InProcessWorker;
  t.after(() => { globalThis.Worker = prev; });
  const sess = session();
  InProcessWorker.session = sess;
  InProcessWorker.posted = [];
  const a = new AlignerClient({ model: 'fake' });
  const A = clip(1.6, 1), B = clip(1.6, 2);
  const d = await a.detectWords(A, SR, { clipKey: 'A', timeoutMs: 0 });
  assert.equal(d.segments.length, 2);
  assert.equal('emissions' in d, false); // kept by the client, not handed to the screen
  assert.equal(a.hasEmissions(A, SR, 'A'), true);
  assert.equal(a.hasEmissions(B, SR, 'B'), false);
  assert.equal(a.hasEmissions(A, SR, null), false);
  // The worker is now stuck in clip B's model run (a slow WASM run, or a hung one).
  const runs = sess.runs;
  sess.run = () => new Promise(() => {});
  a.detectWords(B, SR, { clipKey: 'B', timeoutMs: 0 }).catch(() => {});
  const segs = [{ start: 0.18, end: 0.55, text: 'mother' }, { start: 0.85, end: 1.35, text: 'son' }];
  // Before: alignWords queued behind B's run in the worker and never answered.
  const r = await within(a.alignWords(A, SR, segs, { clipKey: 'A', timeoutMs: 0 }), 2000);
  assert.notEqual(r, 'still waiting');
  assert.equal(r.local, true);
  assert.equal(r.emissionsReused, true);
  assert.equal(r.segments[0].method, 'aligner');
  assert.deepEqual(r.labels, ['moth', 'er', 'son']);
  assert.equal(sess.runs, runs);
  // The same answer the worker gives for the same request.
  const h = harness();
  await h.handle({ type: 'load', id: 1, model: 'fake' });
  await h.handle({ type: 'alignWords', id: 2, mono: A, sampleRate: SR, segments: segs, clipKey: 'A' });
  const w = h.result(2).result;
  assert.deepEqual([r.slices, r.labels, r.confidence, r.segmentOf], [w.slices, w.labels, w.confidence, w.segmentOf]);
  // dispose drops the kept output.
  a.dispose();
  assert.equal(a.hasEmissions(A, SR, 'A'), false);
});

test('client: a clip first seen by alignWords (no detect) costs one worker run; the next call is local', async (t) => {
  const prev = globalThis.Worker;
  globalThis.Worker = InProcessWorker;
  t.after(() => { globalThis.Worker = prev; });
  InProcessWorker.session = session();
  InProcessWorker.sent = [];
  const a = new AlignerClient({ model: 'fake' });
  const A = clip(1.6, 1);
  const segs = [{ start: 0.18, end: 0.55, text: 'mother' }];
  const r1 = await a.alignWords(A, SR, segs, { clipKey: 'A', timeoutMs: 0 });
  assert.equal(r1.local, undefined);
  assert.equal('emissions' in r1, false);
  const r2 = await a.alignWords(A, SR, segs, { clipKey: 'A', timeoutMs: 0 });
  assert.equal(r2.local, true);
  assert.deepEqual(r2.slices, r1.slices);
  // Only the first call went to the worker (asking for the output); no clipKey: worker, nothing kept.
  assert.deepEqual(InProcessWorker.sent.filter((m) => m.type !== 'load'), [{ type: 'alignWords', clipKey: 'A', wantEmissions: true }]);
  await a.alignWords(A, SR, segs, { timeoutMs: 0 });
  assert.deepEqual(InProcessWorker.sent.at(-1), { type: 'alignWords', clipKey: null, wantEmissions: false });
  assert.equal(a._em.size, 1);
  a.dispose();
});

test('syllablesForWords: local when the output is kept (even with the model unloaded); wait: false never waits on the worker', async () => {
  const x = clip();
  const segs = [{ start: 0.18, end: 0.55, text: 'mother' }, { start: 0.85, end: 1.35, text: 'son' }];
  // Not ready, but the clip's output is kept: still aligned.
  let calls = 0;
  const kept = { ready: false, hasEmissions: () => true, alignWords: async () => { calls++; return { source: 'aligner', local: true, slices: [] }; } };
  const r1 = await syllablesForWords(x, SR, segs, { aligner: kept, clipKey: 'k' });
  assert.equal(calls, 1);
  assert.equal(r1.local, true);
  // wait: false and nothing kept: the envelope split at once, the aligner's answer later.
  let release;
  const slow = { ready: true, hasEmissions: () => false, alignWords: () => new Promise((res) => { release = res; }) };
  const r2 = await within(syllablesForWords(x, SR, segs, { aligner: slow, clipKey: 'k', wait: false }), 500);
  assert.notEqual(r2, 'still waiting');
  assert.equal(r2.source, 'envelope');
  assert.equal(r2.fallbackReason, null);
  assert.deepEqual(r2.labels, ['moth', 'er', 'son']);
  assert.ok(r2.pending instanceof Promise);
  release({ source: 'aligner', slices: [{ start: 0.18, end: 0.3 }], labels: ['x'] });
  const later = await r2.pending;
  assert.equal(later.source, 'aligner');
  assert.equal(later.fallbackReason, null);
  // ...and a failure arrives as the envelope result with the reason.
  const bad = { ready: true, hasEmissions: () => false, alignWords: async () => { throw new Error('aligner disposed'); } };
  const r3 = await syllablesForWords(x, SR, segs, { aligner: bad, wait: false });
  const failed = await r3.pending;
  assert.equal(failed.source, 'envelope');
  assert.equal(failed.fallbackReason, 'aligner disposed');
  // wait: false with the output kept answers directly (no pending).
  const r4 = await syllablesForWords(x, SR, segs, { aligner: kept, clipKey: 'k', wait: false });
  assert.equal(r4.pending, undefined);
  assert.equal(r4.local, true);
  // A crowded box (39 syllables in 0.37 s) needs no aligner: an error with no slices, no call (were 9 ms equal parts).
  const crowded = [{ start: 0.18, end: 0.55, text: Array(13).fill('son of a').join(' ') }];
  const never = { ready: true, hasEmissions: () => false, alignWords: () => assert.fail('no box needs the aligner') };
  const rc = await syllablesForWords(x, SR, crowded, { aligner: never });
  assert.deepEqual([rc.segments[0].status, rc.segments[0].count, rc.segments[0].method, rc.slices.length], ['error', 0, null, 0]);
});

test('detectWordsWithAligner: `previous` keeps the typed and hand-edged segments; steady noise gives no words from either detector', async () => {
  const x = clip();
  const seg = [{ start: 0.15, end: 0.55, confidence: 0.5, guess: 'mother' }, { start: 0.85, end: 1.35, confidence: 0.6, guess: 'son' }];
  const model = { ready: true, detectWords: async () => ({ segments: seg.map((s) => ({ ...s })), model: 'fake' }) };
  const previous = [{ start: 0.2, end: 0.5, text: 'moth' }, { start: 0.9, end: 1.3, text: '' }];
  const r = await detectWordsWithAligner(x, SR, { aligner: model, previous });
  assert.equal(r.source, 'aligner');
  assert.deepEqual(r.segments.map((s) => [s.start, s.end, s.text ?? null]), [[0.2, 0.5, 'moth'], [0.85, 1.35, null]]);
  assert.deepEqual(r.reconciled, { kept: 1, added: 1, trimmed: 0, dropped: 1 });
  // Without previous: unchanged.
  assert.equal((await detectWordsWithAligner(x, SR, { aligner: model })).reconciled, undefined);
  // Steady noise: the model hears no words and neither does the envelope (it gave one 3 s word).
  const noise = addNoise(new Float32Array(3 * SR), SR, { amp: 0.1, seed: 11 });
  const deaf = { ready: true, detectWords: async () => ({ segments: [] }) };
  assert.deepEqual(await detectWordsWithAligner(noise, SR, { aligner: deaf }), { segments: [], source: 'aligner', fallbackReason: null });
  assert.deepEqual((await detectWordsWithAligner(noise, SR, { aligner: null })).segments, []);
});
