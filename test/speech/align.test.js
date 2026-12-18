// Pure parts of the forced aligner (src/speech/align): Viterbi against a
// brute-force oracle, transcript normalisation, letter spans -> syllables,
// resampling and chunking, and the aligner-driven cuts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forcedAlign, greedyDecode, logSoftmaxRows, AlignmentError } from '../../src/speech/align/ctc.js';
import { buildTargets, numberWords, TranscriptError, vocabInfo } from '../../src/speech/align/normalize.js';
import { syllableSpans, syllabify } from '../../src/speech/syllabify.js';
import { resample, planChunks, framesFor, emissions, normalizeWave, FRAME_HOP } from '../../src/speech/align/features.js';
import { syllableFrames, syllableBoundaries } from '../../src/speech/align/syllables.js';
import { alignTranscript, suggestTranscript } from '../../src/speech/align/aligner.js';
import { VOCAB_960H, VOCAB_XLSR_EN, MODELS, modelUrl, DEFAULT_MODEL } from '../../src/speech/align/models.js';
import { cutsFromAlignment, proposeCuts } from '../../src/speech/cuts.js';
import { rng, addVowel } from './helpers.js';

// ---------------------------------------------------------------- Viterbi

/** Random log-softmaxed [T x V]. */
function randomLogp(T, V, seed) {
  const r = rng(seed);
  const x = new Float32Array(T * V);
  for (let i = 0; i < x.length; i++) x[i] = 4 * r() - 2;
  return logSoftmaxRows(x, T, V);
}

/** Best path score by enumerating every label sequence (tiny T, V only). */
function bruteForce(logp, T, V, tokens, { blank = 0, optional = null } = {}) {
  const L = tokens.length;
  // Every target a path may collapse to: drop any subset of optional tokens.
  const targets = new Set();
  const opt = [...Array(L).keys()].filter((k) => optional && optional[k]);
  for (let m = 0; m < 1 << opt.length; m++) {
    const drop = new Set(opt.filter((_, j) => m & (1 << j)));
    targets.add(tokens.filter((_, k) => !drop.has(k)).join(','));
  }
  let best = -Infinity;
  const seq = new Array(T).fill(0);
  const total = V ** T;
  for (let n = 0; n < total; n++) {
    let q = n;
    for (let t = 0; t < T; t++) { seq[t] = q % V; q = Math.floor(q / V); }
    const out = [];
    for (let t = 0; t < T; t++) if (seq[t] !== blank && (t === 0 || seq[t] !== seq[t - 1])) out.push(seq[t]);
    if (!targets.has(out.join(','))) continue;
    let s = 0;
    for (let t = 0; t < T; t++) s += logp[t * V + seq[t]];
    if (s > best) best = s;
  }
  return best;
}

/** Score of the path forcedAlign returned, recomputed from its states. */
function pathScore(logp, V, tokens, states, blank = 0) {
  let s = 0;
  for (let t = 0; t < states.length; t++) {
    const st = states[t];
    s += logp[t * V + (st & 1 ? tokens[(st - 1) >> 1] : blank)];
  }
  return s;
}

test('forcedAlign: best path equals brute force (repeats, required and optional tokens)', () => {
  const cases = [
    { V: 3, T: 5, tokens: [1, 2] },
    { V: 3, T: 6, tokens: [1, 1] }, // a repeat needs a blank between
    { V: 4, T: 6, tokens: [1, 3, 2] },
    { V: 4, T: 7, tokens: [1, 3, 2], optional: [0, 1, 0] }, // optional separator 3
    { V: 4, T: 7, tokens: [2, 3, 2], optional: [0, 1, 0] }, // skipping it joins two 2s: needs a blank
    { V: 3, T: 4, tokens: [1, 1, 1] }, // exactly enough frames: 1 _ 1 _ 1 needs 5, so infeasible
  ];
  let seed = 1;
  for (const c of cases) {
    for (let rep = 0; rep < 6; rep++) {
      const logp = randomLogp(c.T, c.V, seed++);
      const want = bruteForce(logp, c.T, c.V, c.tokens, { optional: c.optional });
      if (want === -Infinity) {
        assert.throws(() => forcedAlign(logp, c.T, c.V, c.tokens, { optional: c.optional }), AlignmentError);
        continue;
      }
      const r = forcedAlign(logp, c.T, c.V, c.tokens, { optional: c.optional });
      assert.ok(Math.abs(r.score - want) < 1e-4, `${JSON.stringify(c)} seed ${seed - 1}: ${r.score} vs ${want}`);
      assert.ok(Math.abs(pathScore(logp, c.V, c.tokens, r.states) - want) < 1e-4, 'returned path achieves the score');
    }
  }
});

test('forcedAlign: an optional separator the audio has no frame for is skipped, a required one steals a frame', () => {
  // Frames: a a b b, separator id 3 never likely. Target a | b.
  const V = 4, T = 4;
  const logp = new Float32Array(T * V).fill(Math.log(0.01));
  const hot = [1, 1, 2, 2];
  hot.forEach((v, t) => { logp[t * V + v] = Math.log(0.97); });
  const opt = forcedAlign(logp, T, V, [1, 3, 2], { optional: [0, 1, 0] });
  assert.equal(opt.spans[1], null);
  assert.deepEqual([opt.spans[0].start, opt.spans[0].end, opt.spans[2].start, opt.spans[2].end], [0, 2, 2, 4]);
  const req = forcedAlign(logp, T, V, [1, 3, 2]);
  assert.ok(req.spans[1], 'required separator takes a frame');
  assert.ok(req.score < opt.score);
});

test('forcedAlign: garbage edges let untranscribed speech before the first word stay unaligned', () => {
  // 6 frames: "x" "x" "x" then a b b; transcript is only "a b".
  const V = 4, T = 6;
  const logp = new Float32Array(T * V).fill(Math.log(0.02));
  [3, 3, 3, 1, 2, 2].forEach((v, t) => { logp[t * V + v] = Math.log(0.94); });
  // Blank is improbable in the x frames, so plain forced_align must start "a"
  // early (stretching it over the x frames is the cheapest option).
  const plain = forcedAlign(logp, T, V, [1, 2]);
  assert.equal(plain.spans[0].start, 0);
  const g = forcedAlign(logp, T, V, [1, 2], { garbage: 1 });
  assert.deepEqual([g.spans[0].start, g.spans[1].start], [3, 4]);
});

test('greedyDecode collapses repeats, drops blanks and reads the separator as a space', () => {
  const V = 4, chars = ['<pad>', 'A', 'B', '|'];
  const seq = [0, 1, 1, 0, 1, 3, 2, 2, 0];
  const logp = new Float32Array(seq.length * V).fill(-5);
  seq.forEach((v, t) => { logp[t * V + v] = 0; });
  const g = greedyDecode(logp, seq.length, V, chars, { blank: 0, separator: 3 });
  assert.equal(g.text, 'AA B');
  assert.deepEqual(g.words.map((w) => [w.start, w.end]), [[1, 5], [6, 8]]);
});

// ------------------------------------------------------------ normalisation

test('buildTargets: case, typographic apostrophes and per-letter token spans', () => {
  const { words } = syllableSpans('You’re won\'t two go');
  assert.deepEqual(words, ['You’re', "won't", 'two', 'go']);
  const t = buildTargets(words, VOCAB_960H);
  assert.equal(t.text, "YOU'RE|WON'T|TWO|GO");
  assert.deepEqual([...t.separator].map(String).join(''), '000000100000100010000'.slice(0, t.tokens.length));
  // The typographic apostrophe spans its one ' token.
  const [a, b] = t.chars[0][3];
  assert.equal(b - a + 1, 1);
  // Lower-case vocabularies get lower case.
  assert.equal(buildTargets(['Hi'], VOCAB_XLSR_EN).text, 'hi');
  // Accents fall back to their base letter.
  assert.equal(buildTargets(['café'], VOCAB_960H).text, 'CAFE');
  assert.equal(buildTargets(['a', 'b'], VOCAB_960H, { separator: false }).text, 'AB');
});

test('buildTargets: a word the model cannot spell names the typed token', () => {
  assert.throws(() => buildTargets(['nail', 'Привет'], VOCAB_960H), (e) => e instanceof TranscriptError && e.token === 'Привет' && /Привет/.test(e.message));
  assert.throws(() => buildTargets(['1000000'], VOCAB_960H), (e) => e instanceof TranscriptError && e.token === '1000000');
});

test('buildTargets: a token with digits asks for the number as words (review: 2nd -> TWOND, 20 = one slice)', () => {
  // Each typed token is one slicing unit, so a digit token cannot be spelled
  // behind the slicer's back: "20" would be one slice where "twenty" is two.
  for (const tok of ['20', '70s', '2nd']) {
    assert.throws(() => buildTargets(syllableSpans(`go ${tok}`).words, VOCAB_960H),
      (e) => e instanceof TranscriptError && e.token === tok && /as words/.test(e.message), tok);
  }
  assert.throws(() => buildTargets(['20'], VOCAB_960H), (e) => /"twenty"/.test(e.message));
  assert.throws(() => alignTranscript({ logp: new Float32Array(32 * 40), T: 40, V: 32 }, 'the 70s', { vocab: VOCAB_960H }),
    (e) => e.name === 'TranscriptError' && e.token === '70s');
});

test('numberWords reads integers below a million', () => {
  assert.deepEqual(numberWords(0), ['ZERO']);
  assert.deepEqual(numberWords(21), ['TWENTY', 'ONE']);
  assert.deepEqual(numberWords(1999), ['ONE', 'THOUSAND', 'NINE', 'HUNDRED', 'NINETY', 'NINE']);
  assert.equal(numberWords(1e6), null);
});

test('vocabInfo finds blank, separator and case', () => {
  const v = vocabInfo(VOCAB_960H);
  assert.equal(v.blank, 0); assert.equal(v.separator, 4); assert.equal(v.upper, true); assert.equal(v.size, 32);
  assert.equal(vocabInfo(VOCAB_XLSR_EN).upper, false);
});

// ------------------------------------------------------- letters -> syllables

test('syllableSpans: letter spans tile each word and match syllabify', () => {
  for (const text of ['moth.er fuck.er son of a bitch', 'Mother fucker, son-of-a-bitch!', "You're a nail", 'go in the fuck in hole you stew pid']) {
    const sp = syllableSpans(text);
    const plain = syllabify(text);
    assert.deepEqual(sp.words, plain.words);
    assert.deepEqual(sp.syllables.map((s) => [s.label, s.word]), plain.syllables.map((s) => [s.label, s.word]));
    for (const s of sp.syllables) assert.equal(sp.words[s.word].slice(s.start, s.end), s.label);
  }
  assert.deepEqual(syllableSpans('mother').syllables.map((s) => [s.start, s.end]), [[0, 4], [4, 6]]);
});

/** Log-probs that spell `text` (vocab 960h) one letter per `frames` frames from `at`, blank elsewhere. */
function spelled(T, placements) {
  const V = 32;
  const logp = new Float32Array(T * V).fill(Math.log(0.001));
  for (let t = 0; t < T; t++) logp[t * V] = Math.log(0.9);
  for (const [ch, t] of placements) { logp[t * V] = Math.log(0.001); logp[t * V + VOCAB_960H[ch]] = Math.log(0.9); }
  return { logp, T, V };
}

test('alignTranscript: a multi-syllable word splits at its syllabify letter split; typed tokens are units', () => {
  // M O T H E R at frames 10..15, then | , F U C K at 30..33, I N at 40..41.
  const em = spelled(60, [['M', 10], ['O', 11], ['T', 12], ['H', 13], ['E', 16], ['R', 17], ['F', 30], ['U', 31], ['C', 32], ['K', 33], ['I', 40], ['N', 41]]);
  const a = alignTranscript(em, 'mother fuck in', { vocab: VOCAB_960H });
  assert.deepEqual(a.syllables.map((s) => s.label), ['moth', 'er', 'fuck', 'in']);
  const fr = (s) => [Math.round(s.start / 0.02), Math.round(s.end / 0.02)];
  assert.deepEqual(a.syllables.map(fr), [[10, 14], [16, 18], [30, 34], [40, 42]]);
  // Nucleus: middle of the first vowel letter's frame (o of moth at 11).
  assert.ok(Math.abs(a.syllables[0].nucleus - 0.23) < 1e-9);
  // Per-character times.
  assert.equal(a.words[0].chars[4].char, 'e');
  assert.ok(Math.abs(a.words[0].chars[4].start - 0.32) < 1e-9);
  const b = syllableBoundaries(syllableFrames(
    a.tokens.map((t) => (t ? { start: Math.round(t.start / 0.02), end: Math.round(t.end / 0.02), score: t.score } : null)),
    buildTargets(syllableSpans('mother fuck in').words, VOCAB_960H), syllableSpans('mother fuck in'),
  ), { rule: 'mid' });
  assert.ok(Math.abs(b.cuts[0] - 0.30) < 1e-9, `moth|er boundary ${b.cuts[0]}`);
});

test('alignTranscript: an empty transcript and an unspellable word are TranscriptErrors', () => {
  const em = spelled(20, []);
  assert.throws(() => alignTranscript(em, '  ,. ', { vocab: VOCAB_960H }), TranscriptError);
  assert.throws(() => alignTranscript(em, 'go Жx', { vocab: VOCAB_960H }), (e) => e instanceof TranscriptError && e.token === 'Жx');
});

test('suggestTranscript decodes without a transcript', () => {
  const em = spelled(30, [['G', 5], ['O', 6], ['|', 10], ['I', 15], ['N', 16]]);
  assert.equal(suggestTranscript(em, VOCAB_960H).text, 'go in');
});

// ------------------------------------------------------------ features

test('resample: length as torchaudio, a 1 kHz tone keeps its level and frequency', () => {
  const sr = 44100, n = sr;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * 1000 * i / sr);
  const y = resample(x, sr, 16000);
  assert.equal(y.length, Math.ceil(16000 * n / sr));
  let err = 0;
  for (let i = 2000; i < 14000; i++) err = Math.max(err, Math.abs(y[i] - 0.5 * Math.sin(2 * Math.PI * 1000 * i / 16000)));
  assert.ok(err < 0.01, `max error ${err}`);
  // Above the new Nyquist is removed.
  for (let i = 0; i < n; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * 12000 * i / sr);
  const z = resample(x, sr, 16000);
  let peak = 0;
  for (let i = 2000; i < 14000; i++) peak = Math.max(peak, Math.abs(z[i]));
  assert.ok(peak < 0.01, `12 kHz leaks ${peak}`);
});

test('normalizeWave: zero mean, unit variance', () => {
  const y = normalizeWave(Float32Array.from([1, 2, 3, 4]));
  const m = y.reduce((a, b) => a + b) / 4;
  const v = y.reduce((a, b) => a + (b - m) ** 2, 0) / 4;
  assert.ok(Math.abs(m) < 1e-6 && Math.abs(v - 1) < 1e-4);
});

test('planChunks: kept frames tile the whole input, each window within its length', () => {
  for (const n of [16000, 16000 * 31, 16000 * 75 + 123]) {
    const plan = planChunks(n, { chunkS: 30, overlapS: 2 });
    const total = framesFor(n);
    let next = 0;
    for (const p of plan) {
      assert.equal(p.keepFrom, next);
      assert.ok(p.keepTo > p.keepFrom);
      assert.equal(p.start, p.frame0 * FRAME_HOP);
      assert.ok(p.end - p.start <= 30 * 16000 + 400);
      assert.ok(p.keepFrom >= p.frame0 && framesFor(p.end - p.start) + p.frame0 >= p.keepTo);
      next = p.keepTo;
    }
    assert.equal(next, total);
  }
  assert.equal(planChunks(16000 * 10).length, 1);
});

test('emissions: a chunked run stitches to the same frames as one pass', async () => {
  // A fake "model" whose logits depend only on the input sample at each frame's start.
  const V = 3;
  const run = async (s) => {
    const frames = framesFor(s.length);
    const data = new Float32Array(frames * V);
    for (let f = 0; f < frames; f++) { data[f * V] = s[f * FRAME_HOP]; data[f * V + 1] = -s[f * FRAME_HOP]; data[f * V + 2] = 0.5; }
    return { data, frames, vocab: V };
  };
  const x = new Float32Array(16000 * 75);
  const r = rng(5);
  for (let i = 0; i < x.length; i++) x[i] = r() - 0.5;
  const one = await emissions(x, run, { chunkS: 1000 });
  const many = await emissions(x, run, { chunkS: 20, overlapS: 2 });
  assert.equal(one.T, many.T);
  let d = 0;
  for (let i = 0; i < one.logp.length; i++) d = Math.max(d, Math.abs(one.logp[i] - many.logp[i]));
  assert.ok(d < 1e-6, `max diff ${d}`);
});

// ------------------------------------------------------------ models

test('models: the default exists, every entry pins a revision and stays under 400 MB', () => {
  assert.ok(MODELS[DEFAULT_MODEL]);
  for (const m of Object.values(MODELS)) {
    assert.match(m.revision, /^[0-9a-f]{40}$/);
    assert.ok(m.bytes <= 400e6, m.id);
  }
  assert.match(modelUrl(DEFAULT_MODEL), /^https:\/\/huggingface\.co\/Xenova\/hubert-large-ls960-ft\/resolve\/[0-9a-f]{40}\/onnx\/model_q4\.onnx$/);
  assert.equal(modelUrl('base-960h-q8', '/models/'), '/models/Xenova_wav2vec2-base-960h/onnx/model_quantized.onnx');
});

// ------------------------------------------------------------ cuts

/** Two vowels with a 60 ms near-silent gap at 0.50-0.56 s. */
function twoVowels() {
  const sr = 16000;
  const x = new Float32Array(sr);
  addVowel(x, sr, { t0: 0.2, t1: 0.5, f0: 200 });
  addVowel(x, sr, { t0: 0.56, t1: 0.85, f0: 220 });
  return { sr, x };
}

test('cutsFromAlignment: the cut moves from the aligner boundary to the dip between nuclei', () => {
  const { sr, x } = twoVowels();
  // The aligner's letters put the boundary at 0.62 (late, as CTC spikes are).
  const aligned = { syllables: [
    { label: 'a', start: 0.24, end: 0.60, nucleus: 0.35, confidence: 0.8 },
    { label: 'b', start: 0.64, end: 0.80, nucleus: 0.70, confidence: 0.6 },
  ] };
  const r = cutsFromAlignment(x, sr, aligned);
  assert.equal(r.cuts.length, 1);
  assert.ok(r.cuts[0] >= 0.495 && r.cuts[0] <= 0.565, `cut ${r.cuts[0]}`);
  assert.deepEqual(r.labels, ['a', 'b']);
  assert.deepEqual(r.confidence, [0.8, 0.6]);
  assert.equal(r.slices.length, 2);
  assert.equal(r.slices[0].end, r.slices[1].start);
  assert.equal(r.mismatch, 0);
  assert.equal(r.source, 'aligner');
  assert.ok(Math.abs(r.aligned[0] - 0.62) < 1e-9);
  // Without refinement the aligner boundary stands.
  const raw = cutsFromAlignment(x, sr, aligned, { refine: false });
  assert.ok(Math.abs(raw.cuts[0] - 0.62) < 1e-9);
  // Speech extent covers both vowels.
  assert.ok(r.speech.start <= 0.24 && r.speech.end >= 0.8, JSON.stringify(r.speech));
});

test('cutsFromAlignment: same output keys as proposeCuts, cuts in order even when the aligner crosses them', () => {
  const { sr, x } = twoVowels();
  const keys = Object.keys(proposeCuts(x, sr, { expected: 2 }));
  const r = cutsFromAlignment(x, sr, { syllables: [
    { start: 0.3, end: 0.5, nucleus: 0.4 }, { start: 0.45, end: 0.46, nucleus: 0.455 }, { start: 0.44, end: 0.8, nucleus: 0.7 },
  ] });
  for (const k of keys) assert.ok(k in r, k);
  for (let i = 1; i < r.cuts.length; i++) assert.ok(r.cuts[i] > r.cuts[i - 1]);
  assert.equal(r.slices.length, 3);
  for (const s of r.slices) assert.ok(s.end > s.start);
});

// ------------------------------------------------------------ fallback

test('proposeCutsWithAligner: aligner result when ready, envelope cuts otherwise or on failure', async () => {
  const { proposeCutsWithAligner } = await import('../../src/speech/align/index.js');
  const { sr, x } = twoVowels();
  const fake = (impl) => ({ ready: true, align: impl });
  const ok = await proposeCutsWithAligner(x, sr, 'a b', { aligner: fake(async () => ({ cuts: [0.5], slices: [], labels: ['a', 'b'] })) });
  assert.equal(ok.source, 'aligner');
  assert.deepEqual(ok.labels, ['a', 'b']);
  // Not loaded yet: no wait, envelope cuts with the expected count.
  const notReady = await proposeCutsWithAligner(x, sr, 'a b', { aligner: { ready: false, align: () => assert.fail('must not align') } });
  assert.equal(notReady.source, 'envelope');
  assert.equal(notReady.fallbackReason, null);
  assert.equal(notReady.mismatch, notReady.slices.length - 2);
  // A word the model cannot spell: fallback, with the token.
  const bad = await proposeCutsWithAligner(x, sr, 'a Жb', { aligner: fake(async () => { const e = new Error('"Жb": the model cannot spell "Ж"'); e.name = 'TranscriptError'; e.token = 'Жb'; throw e; }) });
  assert.equal(bad.source, 'envelope');
  assert.equal(bad.token, 'Жb');
  assert.match(bad.fallbackReason, /cannot spell/);
  // No transcript: envelope, never the aligner.
  const none = await proposeCutsWithAligner(x, sr, '', { aligner: fake(() => assert.fail('must not align')) });
  assert.equal(none.source, 'envelope');
  assert.equal(none.fallbackReason, 'no transcript');
});

test('alignTranscript: untranscribed speech before the first word is garbage by default', async () => {
  const { DEFAULT_GARBAGE } = await import('../../src/speech/align/aligner.js');
  assert.equal(DEFAULT_GARBAGE, 0.5);
  // "D A M" spikes the transcript does not mention, then "GO" typed.
  const em = spelled(40, [['D', 3], ['A', 4], ['M', 5], ['G', 20], ['O', 21]]);
  const def = alignTranscript(em, 'go', { vocab: VOCAB_960H });
  const plain = alignTranscript(em, 'go', { vocab: VOCAB_960H, garbage: null });
  assert.ok(def.score > plain.score + 1, `${def.score} vs ${plain.score}`);
  assert.ok(Math.abs(def.syllables[0].start - 0.40) < 1e-9, `starts ${def.syllables[0].start}`);
});

test('emissionsKey: same clip id with replaced audio gets a new key', async () => {
  const { emissionsKey } = await import('../../src/speech/align/aligner.js');
  const a = Float32Array.from({ length: 4800 }, (_, i) => Math.sin(i / 7));
  const b = a.map((x) => -x);
  assert.equal(emissionsKey(null, a, 48000), null);
  assert.equal(emissionsKey('c1', a, 48000), emissionsKey('c1', a.slice(), 48000));
  assert.notEqual(emissionsKey('c1', a, 48000), emissionsKey('c1', b, 48000));
  assert.notEqual(emissionsKey('c1', a, 48000), emissionsKey('c1', a.subarray(0, 4000), 48000));
  assert.notEqual(emissionsKey('c1', a, 48000), emissionsKey('c1', a, 44100));
  assert.notEqual(emissionsKey('c1', a, 48000), emissionsKey('c2', a, 48000));
});
