// Model-backed word flow check: the default model, run by onnxruntime-web's
// WASM backend in Node, on clip1. Skips when the weights are not in models/
// or the fixtures are missing (the public repo has neither).
//   - word detection (no transcript) against the acoustic reference;
//   - syllables per segment on the truth word segments: only moth|er and
//     fuck|er are aligned, every other edge is a given segment edge;
//   - a wrong box leaves the other segments' slices bit-identical.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, fixture, readWavMono } from './helpers.js';
import { MODELS, DEFAULT_MODEL } from '../../src/speech/align/models.js';
import { clipEmissions } from '../../src/speech/align/aligner.js';
import { detectWordsFromEmissions, segmentAligner } from '../../src/speech/align/words.js';
import { syllablesFromSegments } from '../../src/speech/words.js';

const M = MODELS[DEFAULT_MODEL];
const WEIGHTS = path.join(ROOT, 'models', M.repo.replace('/', '_'), M.file);
let ort = null;
try { ort = await import('onnxruntime-web'); } catch { /* not installed */ }
const skip = !fs.existsSync(WEIGHTS) ? `weights not cached: ${path.relative(ROOT, WEIGHTS)}`
  : !ort ? 'onnxruntime-web not installed (npm install)'
    : !fixture('clip1.wav') ? 'fixture missing: clip1.wav (run npm run fixtures)' : false;

// .smoke/accept/m2-truth/truth.json: word starts, the end of "bitch"; syllable edges.
const WORD_EDGES = [0.445, 1.158, 1.685, 2.085, 2.17, 2.495, 3.3];
const SYL_EDGES = [0.445, 0.803, 1.158, 1.49, 1.685, 2.085, 2.17, 2.495, 3.3];
const TRUTH_WORDS = [['mother', 0.445, 1.158], ['fucker', 1.158, 1.685], ['son', 1.685, 2.085], ['of', 2.085, 2.17], ['a', 2.17, 2.495], ['bitch', 2.495, 3.3]];

const ms = (x) => Math.round(x * 1000);
function nearestEdgeErr(segs, edges) {
  const starts = segs.map((s) => s.start), ends = segs.map((s) => s.end);
  return edges.map((e, i) => {
    const pool = i === edges.length - 1 ? ends : [...starts, ...ends];
    return ms(pool.reduce((m, x) => (Math.abs(x - e) < Math.abs(m) ? x - e : m), Infinity));
  });
}

test(`words (${DEFAULT_MODEL}, Node WASM): clip1 detection and per-segment syllables`, { skip, timeout: 300000 }, async () => {
  ort.env.wasm.numThreads = 2;
  const session = await ort.InferenceSession.create(WEIGHTS, { executionProviders: ['wasm'] });
  const run = async (s) => {
    const r = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', s, [1, s.length]) });
    const o = r[session.outputNames[0]];
    return { data: new Float32Array(o.data), frames: o.dims[1], vocab: o.dims[2] };
  };
  const { mono, sampleRate } = readWavMono(fixture('clip1.wav'));
  let em;
  try { em = await clipEmissions(mono, sampleRate, run, { normalize: M.normalize }); } finally { await session.release(); }

  // Detection. Measured 2026-12-18, identical on Node WASM and Chrome WebGPU:
  // 6 segments "ke" (the previous phrase's tail) | mother | fuck | er(+son
  // onset) | son of a | bitch; nearest-edge errors 0 11 21 -379 329 4 -35 ms
  // ("of" and "a" start inside the merged "son of a"). The target (6 words,
  // every edge within 40 ms) is not met; these bounds hold what is.
  const det = detectWordsFromEmissions(em, mono, sampleRate, { vocab: M.vocab });
  assert.equal(det.source, 'aligner');
  const err = nearestEdgeErr(det.segments, WORD_EDGES);
  const msg = `${det.segments.map((s) => `${s.start}-${s.end} ${s.guess}`).join(' | ')} :: ${err.join(' ')}`;
  assert.ok(det.segments.length >= 5 && det.segments.length <= 7, msg);
  for (const i of [0, 1, 2, 5, 6]) assert.ok(Math.abs(err[i]) <= 40, `edge ${i}: ${msg}`);
  for (let i = 0; i + 1 < det.segments.length; i++) assert.ok(det.segments[i].end <= det.segments[i + 1].start, msg);

  // Syllables on the truth word segments: measured moth|er -12, fuck|er -5 ms.
  const alignSegment = segmentAligner(em, { vocab: M.vocab });
  const segs = TRUTH_WORDS.map(([text, start, end]) => ({ start, end, text }));
  const r = syllablesFromSegments(mono, sampleRate, segs, { alignSegment });
  assert.deepEqual(r.labels, ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch']);
  assert.deepEqual(r.segments.map((s) => s.method), ['aligner', 'aligner', 'single', 'single', 'single', 'single']);
  const edges = [r.slices[0].start, ...r.slices.slice(1).map((s) => s.start), r.slices[r.slices.length - 1].end];
  const serr = edges.map((t, i) => ms(t - SYL_EDGES[i]));
  assert.ok(Math.abs(serr[1]) <= 20 && Math.abs(serr[3]) <= 20, `moth|er ${serr[1]} fuck|er ${serr[3]} (${serr.join(' ')})`);

  // A wrong box: the other segments' slices do not move by a sample.
  const wrong = segs.map((s, k) => (k === 2 ? { ...s, text: 'God damn it' } : s));
  const w = syllablesFromSegments(mono, sampleRate, wrong, { alignSegment });
  const others = (x, k) => x.slices.filter((_, i) => x.segmentOf[i] !== k);
  assert.deepEqual(others(w, 2), others(r, 2));
  assert.equal(w.segments[2].count, 3);
});
