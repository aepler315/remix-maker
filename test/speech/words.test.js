// Audio-first word flow (owner decision 2026-12-18): word detection from
// emissions and from the envelope, per-segment syllables, the derived
// transcript and the prefill. Synthetic audio and emissions only; the
// fixture and model checks are in words-model.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addVowel, addNoise, fixture, readWavMono } from './helpers.js';
import {
  detectWordsEnvelope, syllablesFromSegments, transcriptFromSegments, prefillSegmentText, finishSegments,
  segmentsNeedAlignment, wordPauses, PREROLL_S, boxProblem, reconcileSegments,
} from '../../src/speech/words.js';
import { numberMessage, buildTargets } from '../../src/speech/align/normalize.js';
import { detectWordsFromEmissions, segmentAligner } from '../../src/speech/align/words.js';
import { alignTranscript } from '../../src/speech/align/aligner.js';
import { syllabify } from '../../src/speech/syllabify.js';
import { framesFor, FRAME_S } from '../../src/speech/align/features.js';
import { VOCAB_960H } from '../../src/speech/align/models.js';

const SR = 16000;
const V = 32;

/** Three words: A 0.20-0.56 s and B 0.50-0.80 s run together (no dip),
 *  a pause, C 1.20-1.60 s. Low noise floor. */
function threeWords(seconds = 2) {
  const x = new Float32Array(Math.round(seconds * SR));
  addNoise(x, SR, { amp: 0.0005 });
  addVowel(x, SR, { t0: 0.2, t1: 0.56, f0: 180, releaseMs: 40 });
  addVowel(x, SR, { t0: 0.5, t1: 0.8, f0: 220, attackMs: 30 });
  addVowel(x, SR, { t0: 1.2, t1: 1.6, f0: 200 });
  return x;
}

/**
 * Emissions [T x V]: blank everywhere, with `marks` = [[seconds, char, p]]
 * putting probability p on a vocabulary symbol ('|' is the separator).
 */
function emissionsFor(mono, marks) {
  const T = framesFor(mono.length);
  const logp = new Float32Array(T * V);
  for (let t = 0; t < T; t++) {
    for (let v = 0; v < V; v++) logp[t * V + v] = Math.log(1e-4);
    logp[t * V + 0] = Math.log(1 - 1e-4 * (V - 1));
  }
  for (const [sec, ch, p = 0.9] of marks) {
    // p on the symbol, the rest on blank (as a CTC model does), a trace elsewhere.
    const t = Math.round(sec / FRAME_S);
    const v = VOCAB_960H[ch];
    for (let u = 0; u < V; u++) logp[t * V + u] = Math.log(1e-4);
    logp[t * V + v] = Math.log(p);
    logp[t * V + 0] = Math.log(1 - p - 1e-4 * (V - 2));
  }
  return { logp, T, V };
}

/** Letters for "mother" in A, "son" in B (a separator between), "bitch" in C,
 *  plus a stray letter inside the pause. */
function threeWordMarks() {
  return [
    ['0.26', 'M'], ['0.30', 'O'], ['0.34', 'T'], ['0.36', 'H'], ['0.42', 'E'], ['0.46', 'R'],
    ['0.52', '|', 0.95],
    ['0.58', 'S'], ['0.64', 'O'], ['0.72', 'N'],
    ['1.00', 'K', 0.8], // in the pause: the model "hears" a letter in near silence
    ['1.26', 'B'], ['1.32', 'I'], ['1.40', 'T'], ['1.44', 'C'], ['1.48', 'H'],
  ].map(([t, c, p]) => [Number(t), c, p]);
}

test('detectWordsFromEmissions: letter runs split at a separator and at a pause; letters in a pause are ignored', () => {
  const mono = threeWords();
  const r = detectWordsFromEmissions(emissionsFor(mono, threeWordMarks()), mono, SR, { vocab: VOCAB_960H });
  assert.equal(r.source, 'aligner');
  assert.deepEqual(r.segments.map((s) => s.guess), ['mother', 'son', 'bitch']);
  const [a, b, c] = r.segments;
  // A and B share one cut (no pause between them), inside the gap between their letters.
  assert.equal(a.end, b.start);
  assert.ok(a.end > 0.46 && a.end < 0.58, `shared cut ${a.end}`);
  // A starts near its sound onset (0.2 s), well before its first letter (0.26 s).
  assert.ok(a.start < 0.23 && a.start >= 0.15, `A start ${a.start}`);
  // C starts PREROLL_S before the pause ends; B ends before C starts.
  const pause = wordPauses(mono, SR).find((q) => q.start < 1.0 && q.end > 1.0);
  assert.ok(pause, 'the 0.8-1.2 s pause is detected');
  assert.ok(Math.abs(c.start - (pause.end - PREROLL_S)) < 1e-6, `C start ${c.start} vs pause end ${pause.end}`);
  assert.ok(b.end <= c.start && b.end > 0.78, `B end ${b.end}`);
  // C keeps its decay but stops before the clip ends.
  assert.ok(c.end > 1.58 && c.end < 2, `C end ${c.end}`);
  for (const s of r.segments) {
    assert.ok(s.confidence > 0.8 && s.confidence <= 1);
    assert.ok(s.level_db <= 0);
  }
});

test('detectWordsFromEmissions: a weak separator (below SEPARATOR_PROB) does not split', () => {
  const mono = threeWords();
  const marks = threeWordMarks().map((m) => (m[1] === '|' ? [m[0], '|', 0.3] : m));
  const r = detectWordsFromEmissions(emissionsFor(mono, marks), mono, SR, { vocab: VOCAB_960H });
  assert.deepEqual(r.segments.map((s) => s.guess), ['motherson', 'bitch']);
});

test('detectWordsFromEmissions: no letters, no segments', () => {
  const mono = threeWords();
  assert.deepEqual(detectWordsFromEmissions(emissionsFor(mono, []), mono, SR, { vocab: VOCAB_960H }).segments, []);
});

test('detectWordsEnvelope: islands between pauses, same segment shape, source envelope', () => {
  const mono = threeWords();
  const r = detectWordsEnvelope(mono, SR);
  assert.equal(r.source, 'envelope');
  assert.equal(r.segments.length, 2, JSON.stringify(r.segments)); // A+B run together (no dip), C
  const [ab, c] = r.segments;
  assert.ok(ab.start > 0.12 && ab.start < 0.22 && ab.end > 0.78 && ab.end <= c.start, JSON.stringify(ab));
  assert.ok(c.start > 1.1 && c.start < 1.22 && c.end > 1.58, JSON.stringify(c));
  for (const s of r.segments) { assert.equal(s.confidence, null); assert.equal(s.guess, ''); }
  // A deep dip inside an island splits it.
  const x = new Float32Array(2 * SR);
  addNoise(x, SR, { amp: 0.0005 });
  addVowel(x, SR, { t0: 0.2, t1: 0.5, f0: 180, releaseMs: 60 });
  addVowel(x, SR, { t0: 0.52, t1: 0.8, f0: 220, attackMs: 60 });
  for (let i = Math.round(0.49 * SR); i < Math.round(0.53 * SR); i++) x[i] *= 0.02;
  const r2 = detectWordsEnvelope(x, SR);
  assert.equal(r2.segments.length, 2, JSON.stringify(r2.segments));
  assert.ok(r2.segments[0].end <= r2.segments[1].start && r2.segments[0].end > 0.45 && r2.segments[1].start < 0.55, JSON.stringify(r2.segments));
  assert.deepEqual(detectWordsEnvelope(new Float32Array(0), SR).segments, []);
  // Digital silence is no island (it read as one -90 dB segment before ISLAND_FLOOR_DB).
  assert.deepEqual(detectWordsEnvelope(new Float32Array(SR), SR).segments, []);
});

test('finishSegments: a shared cut sits at the envelope minimum, pulled towards the model boundary', () => {
  const mono = threeWords();
  const cores = [{ first: 0.26, last: 0.48 }, { first: 0.58, last: 0.74 }];
  const free = finishSegments(mono, SR, cores, [{ pause: null, at: null }]);
  const pulled = finishSegments(mono, SR, cores, [{ pause: null, at: 0.575 }]);
  assert.equal(free[0].end, free[1].start);
  assert.ok(pulled[0].end >= free[0].end, `${pulled[0].end} >= ${free[0].end}`);
});

// ------------------------------------------------------------ syllables

/** Labelled segments on the three-word clip. */
function labelled(texts) {
  return [
    { start: 0.2, end: 0.52, text: texts[0] },
    { start: 0.52, end: 0.82, text: texts[1] },
    { start: 1.17, end: 1.65, text: texts[2] },
  ];
}

test('syllablesFromSegments: one-syllable boxes are their segment; labels match syllabify(transcript) exactly', () => {
  const mono = threeWords();
  const segs = [...labelled(['mother', 'fuck in', 'son of a']), { start: 1.7, end: 1.9, text: '', skip: true }];
  const r = syllablesFromSegments(mono, SR, segs);
  assert.equal(r.transcript, 'mother fuck in son of a');
  assert.deepEqual(r.syllables, syllabify(r.transcript).syllables);
  assert.deepEqual(r.labels, ['moth', 'er', 'fuck', 'in', 'son', 'of', 'a']);
  assert.deepEqual(r.words, ['mother', 'fuck', 'in', 'son', 'of', 'a']);
  assert.equal(r.slices.length, 7);
  // Outer edges are the segment edges; slices tile each segment.
  assert.equal(r.slices[0].start, 0.2);
  assert.equal(r.slices[1].end, 0.52);
  assert.equal(r.slices[2].start, 0.52);
  assert.equal(r.slices[3].end, 0.82);
  assert.equal(r.slices[6].end, 1.65);
  for (let i = 0; i + 1 < r.slices.length; i++) assert.ok(r.slices[i].end <= r.slices[i + 1].start + 1e-9);
  assert.deepEqual(r.segmentOf, [0, 0, 1, 1, 2, 2, 2]);
  assert.deepEqual(r.segments.map((s) => s.status), ['ok', 'ok', 'ok', 'skipped']);
  assert.deepEqual(r.segments.map((s) => [s.first, s.count]), [[0, 2], [2, 2], [4, 3], [7, 0]]);
  // No aligner given: boxes of several syllables are split by the envelope.
  assert.equal(r.source, 'envelope');
  assert.deepEqual(r.segments.map((s) => s.method), ['envelope', 'envelope', 'envelope', null]);
  const single = syllablesFromSegments(mono, SR, labelled(['moth', 'son', 'bitch']));
  assert.equal(single.source, 'none');
  assert.deepEqual(single.slices, labelled(['', '', '']).map(({ start, end }) => ({ start, end })));
  assert.deepEqual(single.confidence, [null, null, null]);
});

test('syllablesFromSegments: a one-syllable box never calls the aligner', () => {
  const mono = threeWords();
  let calls = 0;
  const alignSegment = () => { calls++; throw new Error('must not be called'); };
  const r = syllablesFromSegments(mono, SR, labelled(['moth', 'son', 'bitch']), { alignSegment });
  assert.equal(calls, 0);
  assert.deepEqual(r.segments.map((s) => s.method), ['single', 'single', 'single']);
  assert.equal(r.segments.every((s) => s.error == null), true);
});

test('syllablesFromSegments: each box is aligned on its own segment; a wrong box changes no other slice', () => {
  const mono = threeWords();
  const em = emissionsFor(mono, threeWordMarks());
  const alignSegment = segmentAligner(em, { vocab: VOCAB_960H });
  const good = syllablesFromSegments(mono, SR, labelled(['mother', 'son of', 'bitch']), { alignSegment });
  assert.equal(good.source, 'aligner');
  assert.deepEqual(good.segments.map((s) => s.method), ['aligner', 'aligner', 'single']);
  assert.ok(good.confidence.slice(0, 4).every((c) => c > 0 && c <= 1));
  // moth|er falls between the T/H and E letters (0.36-0.42 s), inside segment A.
  const mothEr = good.slices[0].end;
  assert.ok(mothEr > 0.3 && mothEr < 0.46, `moth|er ${mothEr}`);
  // [text, slices]: a wrong box that fits keeps its own syllable count, so the clip builds; one with
  // more syllables than its 0.3 s segment holds at MIN_SYLLABLE_S each (13) makes none (2026-12-19).
  for (const [wrong, count] of [['supercalifragilistic expialidocious', 0], ['zzz qqq', 2], ['Жson of', 2]]) {
    const bad = syllablesFromSegments(mono, SR, labelled(['mother', wrong, 'bitch']), { alignSegment });
    const B = bad.segments[1];
    const others = (r) => r.slices.filter((_, k) => r.segmentOf[k] !== 1);
    assert.deepEqual(others(bad), others(good), wrong);
    assert.deepEqual(bad.segments[0], good.segments[0], wrong);
    assert.equal(B.count, count, wrong);
    assert.deepEqual(bad.syllables, syllabify(bad.transcript).syllables, wrong);
  }
  // Errors come back on the segment, never thrown.
  const crowded = syllablesFromSegments(mono, SR, labelled(['mother', 'supercalifragilistic expialidocious', 'bitch']), { alignSegment });
  assert.equal(crowded.segments[1].status, 'error');
  assert.equal(crowded.segments[1].error.name, 'AlignmentError');
  assert.match(crowded.segments[1].error.message, /syllables do not fit/);
  assert.equal(crowded.segments[1].method, null);
  assert.equal(crowded.segments[1].count, 0);
  assert.equal(crowded.transcript, 'mother bitch');
  // 18 letters in 2 syllables: more letters than the 0.3 s segment has model frames (15).
  const letters = syllablesFromSegments(mono, SR, labelled(['mother', 'strengths strengths', 'bitch']), { alignSegment });
  assert.equal(letters.segments[1].error.name, 'AlignmentError');
  assert.match(letters.segments[1].error.message, /letters do not fit/);
  assert.equal(letters.segments[1].method, 'envelope');
  assert.equal(letters.segments[1].count, 2);
  assert.deepEqual(letters.slices.filter((_, k) => letters.segmentOf[k] !== 1), good.slices.filter((_, k) => good.segmentOf[k] !== 1));
  const cyr = syllablesFromSegments(mono, SR, labelled(['mother', 'Жson of', 'bitch']), { alignSegment });
  assert.equal(cyr.segments[1].error.name, 'TranscriptError');
  assert.equal(cyr.segments[1].error.token, 'Жson');
  assert.equal(cyr.segments[0].error, null);
  const num = syllablesFromSegments(mono, SR, labelled(['mother', '20', 'bitch']), { alignSegment });
  assert.equal(num.segments[1].error.name, 'TranscriptError');
  assert.equal(num.segments[1].error.token, '20');
  assert.equal(num.segments[1].count, 1);
});

test('segmentAligner looks only at its own segment: the same box gives the same cuts whatever lies outside it', () => {
  const mono = threeWords();
  const em = emissionsFor(mono, threeWordMarks());
  // The same audio and letters for A, but different letters everywhere else.
  const marks2 = threeWordMarks().filter(([t]) => t < 0.5).concat([[0.6, 'Z'], [0.7, 'Q'], [1.3, 'X'], [1.4, 'J']]);
  const em2 = emissionsFor(mono, marks2);
  const seg = { start: 0.2, end: 0.52 };
  const a = segmentAligner(em, { vocab: VOCAB_960H })(seg, 'mother');
  const b = segmentAligner(em2, { vocab: VOCAB_960H })(seg, 'mother');
  assert.deepEqual(a, b);
  // Times are clip seconds: the same as a whole-clip alignment of the right words.
  const whole = alignTranscript(em, 'mother son bitch', { vocab: VOCAB_960H });
  const r9 = (x) => Math.round(x * 1e9) / 1e9;
  assert.deepEqual(a.map((s) => [r9(s.start), r9(s.end)]), whole.syllables.slice(0, 2).map((s) => [r9(s.start), r9(s.end)]));
});

test('syllablesFromSegments: unlabeled, skipped, punctuation-only, empty and crowded segments', () => {
  const mono = threeWords();
  const r = syllablesFromSegments(mono, SR, [
    { start: 0.2, end: 0.52, text: '' },
    { start: 0.52, end: 0.82, text: 'son', skip: true },
    { start: 0.9, end: 0.95, text: 'mother fucker son of a bitch' }, // 8 syllables in 50 ms
    { start: 1.17, end: 1.17, text: 'bitch' },
    { start: 1.2, end: 1.65, text: '!!!' },
  ]);
  assert.deepEqual(r.segments.map((s) => s.status), ['unlabeled', 'skipped', 'error', 'error', 'error']);
  // A crowded box and an empty one make no slices (were 6 ms equal parts and a zero-length slice, 2026-12-19).
  assert.equal(r.segments[2].count, 0);
  assert.equal(r.segments[2].method, null);
  assert.match(r.segments[2].error.message, /do not fit/);
  assert.equal(r.segments[3].count, 0);
  assert.match(r.segments[3].error.message, /empty/);
  assert.equal(r.segments[4].count, 0);
  assert.equal(r.slices.length, 0);
  // A box with no syllable makes no slice and stays out of the transcript (review 2026-12-18: "!!!" went in);
  // so do the crowded and the empty box.
  assert.equal(r.transcript, '');
  assert.deepEqual(r.syllables, syllabify(r.transcript).syllables);
});

test('syllablesFromSegments: input order is free and overlaps are clamped, results stay in time order', () => {
  const mono = threeWords();
  const segs = labelled(['mother', 'son', 'bitch']);
  const shuffled = [segs[2], segs[0], { ...segs[1], start: 0.4 }];
  const r = syllablesFromSegments(mono, SR, shuffled);
  assert.equal(r.transcript, 'mother son bitch');
  assert.deepEqual(r.labels, ['moth', 'er', 'son', 'bitch']);
  assert.deepEqual(r.segmentOf, [1, 1, 2, 0]);
  assert.equal(r.segments[2].start, 0.52); // raised to the end of the segment before it
  for (let i = 0; i + 1 < r.slices.length; i++) assert.ok(r.slices[i].end <= r.slices[i + 1].start + 1e-9);
});

// ------------------------------------------------------------ labels

test('transcriptFromSegments: time order, skipped and empty boxes left out, whitespace collapsed', () => {
  assert.equal(transcriptFromSegments([
    { start: 2, end: 2.4, text: ' bitch ' }, { start: 0, end: 0.4, text: 'mother' }, { start: 1, end: 1.4, text: 'son  of\ta' }, { start: 0.5, end: 0.9, text: 'x', skip: true }, { start: 1.5, end: 1.9, text: '' },
  ]), 'mother son of a bitch');
  assert.equal(transcriptFromSegments(null), '');
  assert.equal(transcriptFromSegments([]), '');
});

test('prefillSegmentText: fills boxes in order when the word count matches, never overwrites', () => {
  const segs = [{ start: 0.5, text: '' }, { start: 0, text: '' }, { start: 1, text: '', skip: true }, { start: 2, text: '' }];
  const r = prefillSegmentText(segs, 'moth.er fuck.er son');
  assert.equal(r.applied, true);
  assert.equal(r.segments[1].text, 'mother'); // the earliest segment gets the first word
  assert.equal(r.segments[0].text, 'fucker');
  assert.equal(r.segments[3].text, 'son');
  assert.equal(r.segments[2].text, '');
  assert.equal(segs[0].text, ''); // the input is not mutated
  assert.equal(prefillSegmentText(segs, 'mother fucker').applied, false);
  assert.equal(prefillSegmentText(segs, '').applied, false);
  const typed = prefillSegmentText([{ start: 0, text: 'mom' }, { start: 1, text: '' }], 'mother son');
  assert.deepEqual(typed.segments.map((s) => s.text), ['mom', 'son']);
});

test('segmentsNeedAlignment: only boxes of several syllables need the model', () => {
  assert.equal(segmentsNeedAlignment([{ text: 'moth' }, { text: 'son' }, { text: '' }]), false);
  assert.equal(segmentsNeedAlignment([{ text: 'mother', skip: true }]), false);
  assert.equal(segmentsNeedAlignment([{ text: 'son of' }]), true);
  assert.equal(segmentsNeedAlignment([{ text: 'mother' }]), true);
  assert.equal(segmentsNeedAlignment(null), false);
});

// ------------------------------------------------------------ review 2026-12-18 (second builder)

test('finishSegments: in steady noise a word ends where it meets the noise floor, not TAIL_S into it', () => {
  // Noise about 25 dB under the vowels: their level never falls DROP_DB (30 dB) under the peak,
  // and the pauses are still found (closer noise hides them: activityEnvelope's SILENCE_MAX_DB cap).
  const mono = threeWords(2.4);
  addNoise(mono, SR, { amp: 0.02, seed: 3 });
  const env = detectWordsEnvelope(mono, SR).segments;
  const model = detectWordsFromEmissions(emissionsFor(mono, threeWordMarks()), mono, SR, { vocab: VOCAB_960H }).segments;
  const lastEnv = env[env.length - 1], lastModel = model[model.length - 1];
  // C sounds 1.20-1.60 s; before the floor its end ran to its last letter + TAIL_S (about 2.0 s).
  assert.ok(lastEnv.end > 1.55 && lastEnv.end < 1.7, `envelope C end ${lastEnv.end}`);
  assert.ok(lastModel.end > 1.55 && lastModel.end < 1.7, `model C end ${lastModel.end}`);
  // The clean clip keeps its ends (the floor lies far below every DROP_DB stop there).
  const clean = detectWordsFromEmissions(emissionsFor(threeWords(), threeWordMarks()), threeWords(), SR, { vocab: VOCAB_960H }).segments;
  assert.ok(clean[2].end > 1.58, `clean C end ${clean[2].end}`);
});

test('detectWordsEnvelope: steady noise with no word in it gives no segment (was one segment as long as the clip)', () => {
  const noise = addNoise(new Float32Array(3 * SR), SR, { amp: 0.1, seed: 11 });
  assert.deepEqual(detectWordsEnvelope(noise, SR).segments, []);
  // A word in the same noise, 20 dB over it, is still found.
  const word = addNoise(new Float32Array(3 * SR), SR, { amp: 0.01, seed: 11 });
  addVowel(word, SR, { t0: 1.0, t1: 1.5, f0: 200 });
  const r = detectWordsEnvelope(word, SR).segments;
  assert.equal(r.length, 1, JSON.stringify(r));
  assert.ok(r[0].start < 1.02 && r[0].end > 1.48, JSON.stringify(r));
  // A held note cropped to fill the clip has no quiet either (it is its own floor), but it is voiced: still one word.
  const held = addVowel(new Float32Array(SR), SR, { t0: 0, t1: 1, f0: 220, attackMs: 1, releaseMs: 1 });
  assert.deepEqual(detectWordsEnvelope(held, SR).segments.map((s) => [s.start, s.end]), [[0, 1]]);
});

test('detectWordsEnvelope + finishSegments on clip1 in padded noise: the last word ends near its truth end (was +408 ms)',
  { skip: !fixture('clip1.wav') && 'fixture missing: clip1.wav' }, () => {
    const c1 = readWavMono(fixture('clip1.wav'));
    // The review's signal: 1 s of white noise before and after, the whole at -41 dBFS RMS (about 20 dB under the speech).
    const pad = c1.sampleRate, m = new Float32Array(c1.mono.length + 2 * pad);
    m.set(c1.mono, pad);
    let seed = 9;
    const g = 10 ** (-41 / 20) * Math.sqrt(12);
    for (let i = 0; i < m.length; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; m[i] += (seed / 4294967296 - 0.5) * g; }
    const segs = detectWordsEnvelope(m, c1.sampleRate).segments;
    const end = segs[segs.length - 1].end - 1; // clip1 seconds; truth end of "bitch" 3.300
    assert.ok(Math.abs(end - 3.3) < 0.1, `end of the last word ${end.toFixed(3)} s vs 3.300`);
  });

test('boxProblem: one wording per problem, shared with the aligner; syllablesFromSegments reports it', () => {
  assert.equal(boxProblem({ start: 0, end: 1, text: 'mother' }), null);
  assert.equal(boxProblem({ start: 0, end: 1, text: '' }), null);
  assert.equal(boxProblem({ start: 0, end: 1, text: '2', skip: true }), null);
  assert.equal(boxProblem({ start: 0, end: 1, text: '!!!' }).kind, 'letters');
  assert.equal(boxProblem({ start: 1, end: 1, text: 'bitch' }).kind, 'empty');
  assert.equal(boxProblem({ start: 0, end: 0.1, text: 'son of a bitch' }).kind, 'fit');
  const two = boxProblem({ start: 0, end: 1, text: 'son 2' });
  assert.equal(two.kind, 'number');
  assert.equal(two.token, '2');
  // The same words as the aligner's TranscriptError (they differed: "one unit per syllable" vs "for example").
  assert.equal(two.message, numberMessage('2'));
  assert.equal(two.message, '"2": type numbers as words (for example "two")');
  assert.throws(() => buildTargets(['2'], VOCAB_960H), (e) => e.message === two.message);
  const r = syllablesFromSegments(threeWords(), SR, [{ start: 0.2, end: 0.5, text: '2' }]);
  assert.equal(r.segments[0].status, 'error');
  assert.equal(r.segments[0].error.message, two.message);
  assert.equal(r.slices.length, 1); // still built, one unit
});

/** clip1-like detected segments (the review's model run) and the old clip's labelled slices. */
const C1_MODEL_SEGS = [[0.128, 0.445], [0.446, 1.169], [1.169, 1.485], [1.485, 1.706], [1.706, 2.499], [2.499, 3.265]]
  .map(([start, end]) => ({ start, end, text: '' }));
const C1_SYLLABLES = [
  ['moth', 0, 0.444331, 0.80322], ['er', 0, 0.80322, 1.158027], ['fuck', 1, 1.158027, 1.489955], ['er', 1, 1.489955, 1.685034],
  ['son', 2, 1.685034, 2.08483], ['of', 3, 2.08483, 2.169977], ['a', 4, 2.169977, 2.495306], ['bitch', 5, 2.495306, 3.299932],
].map(([label, word, start, end]) => ({ label, word, start, end, kind: 'word' }));

test('prefillSegmentText: with the old clip\'s slices, words go where their slices are, not one box late', () => {
  // Review 2026-12-18: in order, the counts matched by coincidence and every word landed one box late.
  const byOrder = prefillSegmentText(C1_MODEL_SEGS, 'moth.er fuck.er son of a bitch');
  assert.equal(byOrder.method, 'order');
  assert.deepEqual(byOrder.segments.map((s) => s.text), ['mother', 'fucker', 'son', 'of', 'a', 'bitch']);
  const r = prefillSegmentText(C1_MODEL_SEGS, 'moth.er fuck.er son of a bitch', { syllables: C1_SYLLABLES });
  assert.equal(r.applied, true);
  assert.equal(r.method, 'time');
  assert.deepEqual(r.segments.map((s) => s.text), ['', 'mother', 'fuck', 'er', 'son of a', 'bitch']);
  assert.equal(r.placed, 8);
  assert.equal(r.lost, 0);
  // The boxes make the old slices' syllables, in order.
  assert.deepEqual(syllabify(transcriptFromSegments(r.segments)).syllables.map((s) => s.label), C1_SYLLABLES.map((s) => s.label));
  // A word the syllabifier splits otherwise keeps its split with a dot; typed and skipped boxes are left alone.
  const odd = [{ label: 'mo', word: 0, start: 0.45, end: 0.8 }, { label: 'ther', word: 0, start: 0.8, end: 1.15 }, { label: 'son', word: 1, start: 1.7, end: 2.0 }];
  const segs = [{ start: 0.4, end: 1.2, text: '' }, { start: 1.6, end: 2.1, text: 'sun' }, { start: 2.2, end: 2.5, text: '', skip: true }];
  const o = prefillSegmentText(segs, '', { syllables: odd });
  assert.deepEqual(o.segments.map((s) => s.text), ['mo.ther', 'sun', '']);
  assert.equal(syllabify('mo.ther').syllables.length, 2);
  // Regions and unlabelled slices carry no words; nothing placed = not applied.
  assert.equal(prefillSegmentText(segs, '', { syllables: [{ label: 'laugh', kind: 'region', start: 0.5, end: 1 }] }).method, null);
});

test('reconcileSegments: detecting again keeps every typed, skipped or hand-edged segment exactly; the new ones fill the gaps', () => {
  // The review's probe2: boxes typed on clip1's envelope segments, then the model's segments arrive.
  const env = [[0.128, 0.445], [0.446, 0.791], [0.791, 1.169], [1.169, 1.78], [1.78, 2.499], [2.499, 3.265]];
  const typed = [{ skip: true, text: '' }, { text: 'moth' }, { text: 'er' }, { text: 'fucker' }, { text: 'son of a' }, { text: 'bitch' }]
    .map((t, i) => ({ start: env[i][0], end: env[i][1], ...t }));
  const all = reconcileSegments(typed, C1_MODEL_SEGS);
  assert.deepEqual(all.segments, typed); // before: the typed words had nowhere to go (prefill applied: false)
  assert.deepEqual([all.kept, all.added, all.dropped], [6, 0, 6]);
  // Partly typed: two boxes typed, one edge dragged (no text), the rest untouched.
  const part = typed.map((s, i) => (i < 2 ? { ...s } : i === 3 ? { start: s.start, end: 1.75, text: '', end_manual: true } : { start: s.start, end: s.end, text: '' }));
  const m = reconcileSegments(part, C1_MODEL_SEGS.map((s) => ({ ...s, guess: 'x', confidence: 0.5 })));
  const key = (s) => `${s.start}|${s.end}|${s.skip ? 1 : 0}|${s.text}|${s.start_manual ? 1 : 0}${s.end_manual ? 1 : 0}`;
  for (const k of [part[0], part[1], part[3]]) assert.ok(m.segments.some((s) => key(s) === key(k)), `kept ${key(k)}`);
  for (let i = 0; i + 1 < m.segments.length; i++) assert.ok(m.segments[i].end <= m.segments[i + 1].start + 1e-9, `overlap at ${i}: ${JSON.stringify(m.segments)}`);
  // 0.446-1.169 is trimmed to 0.791-1.169 (after "moth"); 1.169-1.485 and 1.485-1.706 lie inside the dragged one;
  // 1.706-2.499 is trimmed to 1.75-2.499; 2.499-3.265 comes in whole. The untyped envelope boxes are gone.
  assert.deepEqual(m.segments.map((s) => [s.start, s.end]), [[0.128, 0.445], [0.446, 0.791], [0.791, 1.169], [1.169, 1.75], [1.75, 2.499], [2.499, 3.265]]);
  assert.deepEqual([m.kept, m.added, m.trimmed, m.dropped], [3, 3, 2, 3]);
  assert.equal(m.segments[2].guess, 'x'); // a new segment keeps the detector's fields
  // No previous work: the detection as it is.
  assert.deepEqual(reconcileSegments(null, C1_MODEL_SEGS).segments, C1_MODEL_SEGS);
});

test('prefillSegmentText by time gives the Clips screen\'s boxes (prefillFromSlices) on clip_c1.json',
  { skip: !(fixture('clip1.wav') && fixture('clip_c1.json')) && 'fixtures missing: clip1.wav, clip_c1.json' }, async () => {
    const { prefillFromSlices } = await import('../../src/ui/screens/clips.js');
    const json = JSON.parse((await import('node:fs')).readFileSync(fixture('clip_c1.json'), 'utf8'));
    const c1 = readWavMono(fixture('clip1.wav'));
    const env = detectWordsEnvelope(c1.mono, c1.sampleRate).segments.map((s) => ({ start: s.start, end: s.end, text: '' }));
    for (const segs of [env, C1_MODEL_SEGS]) {
      const mine = prefillSegmentText(segs, json.transcript, { syllables: json.syllables });
      const screen = prefillFromSlices(segs, json);
      assert.equal(mine.method, 'time');
      assert.deepEqual(mine.segments.map((s) => s.text), screen.segs.map((s) => s.text));
    }
  });
