// No slice cut shorter than MIN_SYLLABLE_S (review 2026-12-19): per-segment
// alignment wrote 10-29 ms slices ("twenty-two" ending in a 10 ms "two";
// moth 29, the 25, a 20, of 20 ms on the rant) and a box with more syllables
// than its segment holds came back as 20 ms equal parts. Now the inner cuts
// move apart inside the segment (holdApart) and a crowded or empty box makes
// no slices: an error on its own segment, left out of the transcript. A
// one-syllable box is not cut: its slice is its segment, however short, as
// the Clips screen keeps it (second review 2026-12-19: refusing it deleted a
// hand-cut 25 ms word). Synthetic audio only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addVowel, addNoise, rng } from './helpers.js';
import {
  syllablesFromSegments, transcriptFromSegments, finishSegments, boxProblem, boxNeedsAlignment, envelopeSplit,
  segmentHolds, holdApart, cleanBoxText, MIN_SYLLABLE_S,
} from '../../src/speech/words.js';
import { syllablesForWords } from '../../src/speech/align/index.js';
import { buildClip, validateClip } from '../../src/speech/clip.js';
import { syllabify } from '../../src/speech/syllabify.js';
// The Clips screen's own build helpers (read only): its labels must stay one per slice with the engine's rules.
import { wordsWithSlices, spliceWordSlices, freshBySegment, segmentStatus } from '../../src/ui/screens/clips.js';

const SR = 16000;
const MIN_US = Math.round(MIN_SYLLABLE_S * 1e6);
const us = (x) => Math.round(x * 1e6);
const lenUs = (s) => us(s.end) - us(s.start);

/** A run of five vowels, 0.2-2.2 s, low noise floor. */
function speech(seconds = 2.6) {
  const x = new Float32Array(Math.round(seconds * SR));
  addNoise(x, SR, { amp: 0.0005 });
  for (let k = 0; k < 5; k++) addVowel(x, SR, { t0: 0.2 + 0.4 * k, t1: 0.55 + 0.4 * k, f0: 180 + 10 * k });
  return x;
}

/** Each box of several syllables: its slices tile [start, end] exactly and none is under MIN_SYLLABLE_S. */
function assertHeldApart(r, what) {
  for (const g of r.segments) {
    if (!g || g.count < 2) continue;
    const mine = r.slices.slice(g.first, g.first + g.count);
    assert.equal(mine[0].start, g.start, `${what}: "${g.text}" starts at its segment`);
    assert.equal(mine[mine.length - 1].end, g.end, `${what}: "${g.text}" ends at its segment`);
    for (let k = 0; k + 1 < mine.length; k++) assert.equal(mine[k].end, mine[k + 1].start, `${what}: "${g.text}" tiles its segment`);
    for (const [k, s] of mine.entries()) {
      assert.ok(lenUs(s) >= MIN_US, `${what}: "${g.text}" slice ${k} (${r.labels[g.first + k]}) is ${lenUs(s) / 1000} ms`);
    }
  }
}

test('holdApart: every slice at least MIN_SYLLABLE_S, each cut as close to the given one as that allows, in whole microseconds', () => {
  const at = (cuts, s, e) => holdApart(cuts, s, e, cuts.length).map(us);
  // Cuts that already leave 30 ms everywhere are kept exactly.
  assert.deepEqual(at([0.2, 0.3], 0.1, 0.5), [200000, 300000]);
  assert.deepEqual(at([0.13, 0.47], 0.1, 0.5), [130000, 470000]);
  // A lone cut too close to an edge moves to 30 ms from it (the review's "a" 20 ms, "two" 10 ms); the others stay.
  assert.deepEqual(at([0.12, 0.3], 0.1, 0.5), [130000, 300000]);
  assert.deepEqual(at([0.3, 0.49], 0.1, 0.5), [300000, 470000]);
  // Cuts too close together move apart symmetrically about their mean (any input order).
  assert.deepEqual(at([0.31, 0.3], 0.1, 0.5), [290000, 320000]);
  assert.deepEqual(at([0.3, 0.3, 0.3], 0.1, 0.5), [270000, 300000, 330000]);
  // A cluster pressed against the start: the smallest total move that fits (start + 30, + 60, + 90 ms).
  assert.deepEqual(at([0.11, 0.12, 0.13, 0.45], 0.1, 0.5), [130000, 160000, 190000, 450000]);
  // Exactly 30 ms after r6, even where float subtraction reads 0.0299999...
  const c = holdApart([2.505], 2.5, 2.6, 1)[0];
  assert.equal(Math.round(c * 1e6) / 1e6, 2.53);
  assert.equal(us(2.53) - us(2.5), MIN_US);
  // Room for exactly n slices of 30 ms: equal parts.
  assert.deepEqual(at([0.1, 0.1, 0.1], 0, 0.12), [30000, 60000, 90000]);
  // Too short for n slices of 30 ms (syllablesFromSegments never asks): each at least its n-th part.
  const tight = [0, ...at([0.01, 0.02], 0, 0.05), 50000];
  for (let k = 0; k + 1 < tight.length; k++) assert.ok(tight[k + 1] - tight[k] >= 16666, JSON.stringify(tight));
  assert.deepEqual(holdApart([], 0, 1, 0), []);
});

test('segmentHolds and boxProblem count whole microseconds: 60 ms holds two syllables even when e - s reads 0.05999...', () => {
  assert.ok(0.102 - 0.042 < 2 * MIN_SYLLABLE_S, 'the float trap this test is about');
  assert.equal(segmentHolds(0.042, 0.102, 2), true);
  assert.equal(boxProblem({ start: 0.042, end: 0.102, text: 'son of' }), null);
  assert.equal(boxNeedsAlignment({ start: 0.042, end: 0.102, text: 'son of' }), true);
  assert.equal(segmentHolds(0.042, 0.101999, 2), false);
  assert.equal(boxProblem({ start: 0.042, end: 0.101999, text: 'son of' }).kind, 'fit');
  assert.equal(boxNeedsAlignment({ start: 0.042, end: 0.101999, text: 'son of' }), false);
  // One syllable fits any segment that is not empty (its slice is the segment as drawn); an empty one holds nothing.
  assert.equal(segmentHolds(0, 0.03, 1), true);
  assert.equal(segmentHolds(0, 0.02, 1), true);
  assert.equal(segmentHolds(0, 0.0002, 1), true);
  assert.equal(segmentHolds(1, 1, 1), false);
  assert.equal(segmentHolds(1, 1.0001, 1), false);
  assert.equal(segmentHolds(0, 0.059999, 2), false);
  const r = syllablesFromSegments(speech(), SR, [{ start: 0.042, end: 0.102, text: 'son of' }]);
  assert.deepEqual([r.segments[0].status, r.segments[0].count], ['ok', 2]);
  assertHeldApart(r, 'float trap');
});

test('syllablesFromSegments: whatever the aligner says, no slice of a box of several syllables is under MIN_SYLLABLE_S', () => {
  const mono = speech();
  const segs = [
    { start: 0.18, end: 0.6, text: 'twenty-two' }, { start: 0.6, end: 0.95, text: 'a nail' },
    { start: 0.98, end: 1.4, text: 'go in the hole' }, { start: 1.4, end: 1.53, text: 'son of a bitch' }, // 4 in 130 ms: 32.5 ms each
    { start: 1.55, end: 2.3, text: 'the fucking' },
  ];
  // The review's shapes: a syllable squeezed against the start or the end, or two onto one instant.
  const squeeze = (mode) => ({ start, end }, text) => {
    const n = syllabify(text).syllables.length;
    return syllabify(text).syllables.map((x, k) => {
      let a, b;
      if (mode === 'start') { a = k === 0 ? start : start + 0.004 + (k - 1) * (end - start - 0.004) / (n - 1); b = k === 0 ? start + 0.003 : a + (end - start - 0.004) / (n - 1); }
      else if (mode === 'end') { a = k < n - 1 ? start + k * (end - start - 0.004) / (n - 1) : end - 0.003; b = k < n - 1 ? a + (end - start - 0.004) / (n - 1) : end; }
      else { a = (start + end) / 2 + k * 0.001; b = a + 0.001; }
      return { label: x.label, start: a, end: b, nucleus: (a + b) / 2, confidence: 0.5 };
    });
  };
  for (const mode of ['start', 'end', 'pile']) {
    const r = syllablesFromSegments(mono, SR, segs, { alignSegment: squeeze(mode) });
    assert.ok(r.segments.every((g) => g.count === syllabify(g.text).syllables.length), mode);
    assertHeldApart(r, mode);
  }
  // Random syllable times, any order and length, some outside the segment.
  const R = rng(19);
  const wild = ({ start, end }, text) => syllabify(text).syllables.map((x) => {
    const a = start - 0.02 + R() * (end - start + 0.04), b = a + R() * 0.05;
    return { label: x.label, start: a, end: b, nucleus: a + R() * (b - a) };
  });
  for (let trial = 0; trial < 25; trial++) assertHeldApart(syllablesFromSegments(mono, SR, segs, { alignSegment: wild }), `random ${trial}`);
  // The envelope split (no model) keeps the same minimum.
  assertHeldApart(syllablesFromSegments(mono, SR, segs), 'envelope');
  const b = envelopeSplit(mono, SR, 1.4, 1.53, 4);
  for (let k = 0; k + 1 < b.length; k++) assert.ok(us(b[k + 1]) - us(b[k]) >= MIN_US, JSON.stringify(b));
});

test('syllablesFromSegments: a box with more syllables than its segment holds makes no slices; the other boxes and the labels are untouched', () => {
  const mono = speech();
  const crowdedText = 'mother fucker son of a bitch'; // 8 syllables
  const segs = [
    { start: 0.18, end: 0.6, text: 'mother' },
    { start: 0.6, end: 0.83, text: crowdedText }, // 230 ms < 8 x 30 ms
    { start: 0.98, end: 1.4, text: 'son of a' },
  ];
  let crowdedCalls = 0; // counted, not asserted here: syllablesFromSegments catches what the aligner throws
  const alignSegment = ({ start, end }, text) => {
    if (text === crowdedText) crowdedCalls++;
    const n = syllabify(text).syllables.length;
    return syllabify(text).syllables.map((x, k) => ({ label: x.label, start: start + (k * (end - start)) / n, end: start + ((k + 1) * (end - start)) / n, nucleus: start + ((k + 0.5) * (end - start)) / n }));
  };
  for (const opts of [{}, { alignSegment }]) {
    const r = syllablesFromSegments(mono, SR, segs, opts);
    const B = r.segments[1];
    assert.equal(B.status, 'error');
    assert.equal(B.error.name, 'AlignmentError');
    assert.match(B.error.message, /^8 syllables do not fit in 230 ms/);
    assert.equal(B.count, 0);
    assert.equal(B.method, null);
    assert.equal(r.slices.length, 5);
    assert.deepEqual(r.labels, ['moth', 'er', 'son', 'of', 'a']);
    assert.deepEqual(r.segmentOf, [0, 0, 2, 2, 2]);
    assert.equal(r.transcript, 'mother son of a');
    assert.deepEqual(r.syllables, syllabify(r.transcript).syllables);
    assert.equal(transcriptFromSegments(segs), r.transcript);
    // The same slices as with the crowded box skipped.
    const skipped = syllablesFromSegments(mono, SR, segs.map((s, j) => (j === 1 ? { ...s, skip: true } : s)), opts);
    assert.deepEqual(r.slices, skipped.slices);
    assert.ok(r.slices.every((s) => lenUs(s) >= MIN_US));
  }
  assert.equal(crowdedCalls, 0, 'the crowded box is never aligned');
  // buildClip on the engine's slices and the segments alone labels every slice from its own box.
  const r = syllablesFromSegments(mono, SR, segs);
  const clip = buildClip({ id: 'c', audio: 'c.wav', sampleRate: SR, slices: r.slices, mono, wordSegments: segs });
  assert.equal(clip.transcript, 'mother son of a');
  assert.deepEqual(clip.syllables.map((s) => s.label), ['moth', 'er', 'son', 'of', 'a']);
  const v = validateClip(JSON.parse(JSON.stringify(clip)));
  assert.equal(v.ok, true);
  assert.deepEqual(v.warnings, [`word segment 2 "${crowdedText}": 8 syllables do not fit in 230 ms: split the box, widen the segment or merge it with the next`]);
});

test('syllablesFromSegments: an empty segment, or a crowded one behind a number, makes no slices either', () => {
  const mono = speech();
  const r = syllablesFromSegments(mono, SR, [
    { start: 0.2, end: 0.5, text: 'mother' },
    { start: 0.6, end: 0.6, text: 'bitch' }, // empty: was one zero-length slice
    { start: 0.7, end: 0.8, text: 'son 2 of a' }, // 4 units in 100 ms, reported as the number
    { start: 1.0, end: 1.3, text: '2' }, // a number that fits is still built (the screen leaves it out: wordsWithSlices)
  ]);
  assert.deepEqual(r.segments.map((g) => g.status), ['ok', 'error', 'error', 'error']);
  assert.deepEqual(r.segments.map((g) => g.count), [2, 0, 0, 1]);
  assert.match(r.segments[1].error.message, /empty/);
  assert.match(r.segments[2].error.message, /type numbers as words/);
  assert.deepEqual(r.labels, ['moth', 'er', '2']);
  assert.equal(r.transcript, 'mother 2');
  assert.ok(r.slices.every((s) => lenUs(s) > 0));
});

test('a one-syllable box is its segment however short: no fit error, one slice, in the transcript (the screen keeps it)', () => {
  // Second review 2026-12-19: a 30 ms rule on one-syllable boxes deleted a hand-cut 25 ms "moth" (the
  // slice editor allows 20 ms word slices) on the next unrelated edit, and an old clip's on the first Enter.
  const mono = speech();
  const segs = [{ start: 0.2, end: 0.5, text: 'mother' }, { start: 0.5, end: 0.52, text: 'a' }, { start: 0.6, end: 0.625, text: 'moth' }];
  assert.equal(boxProblem(segs[1]), null);
  assert.equal(boxProblem(segs[2]), null);
  assert.deepEqual(segmentStatus(segs[2]), { status: 'ok', error: null, count: 1 });
  assert.equal(boxNeedsAlignment(segs[2]), false);
  const r = syllablesFromSegments(mono, SR, segs);
  assert.deepEqual(r.segments.map((g) => [g.status, g.count, g.method]), [['ok', 2, 'envelope'], ['ok', 1, 'single'], ['ok', 1, 'single']]);
  assert.deepEqual(r.slices.slice(2), [{ start: 0.5, end: 0.52 }, { start: 0.6, end: 0.625 }]);
  assert.deepEqual(r.labels, ['moth', 'er', 'a', 'moth']);
  assert.equal(r.transcript, 'mother a moth');
  assert.equal(transcriptFromSegments(segs), r.transcript);
  // Cuts still keep 30 ms: two syllables need 60 ms, and an empty segment holds nothing.
  assert.equal(boxProblem({ start: 0, end: 0.05, text: 'son of' }).kind, 'fit');
  const empty = syllablesFromSegments(mono, SR, [{ start: 0.6, end: 0.6, text: 'a' }]);
  assert.deepEqual([empty.segments[0].status, empty.segments[0].count, empty.transcript], ['error', 0, '']);
});

/** The Clips screen's build (clips.js buildWords): engine slices for the boxes that need them, the
 *  boxes with no problem make slices (kept ones keep theirs), the transcript from those boxes. */
function screenBuild(mono, segs, { oldWords = [], basis = null } = {}) {
  const sorted = segs.map((s) => ({ ...s })).sort((a, b) => a.start - b.start || a.end - b.end);
  const todo = sorted.filter((s) => !s.skip && cleanBoxText(s.text));
  const fresh = freshBySegment(todo, syllablesFromSegments(mono, SR, todo));
  const made = wordsWithSlices(sorted);
  const transcript = transcriptFromSegments(made);
  const { words } = spliceWordSlices({ oldWords, basis, segs: made, fresh });
  return { transcript, words };
}

test('Clips screen: a hand-cut 25 ms one-syllable word keeps its slice through an unrelated edit and an old clip\'s first build', () => {
  const mono = speech();
  // The user dragged the moth|er cut to 25 ms in the slice editor; the segments followed it.
  const basis = [
    { start: 0.18, end: 0.5, text: 'son' },
    { start: 0.5, end: 0.525, text: 'moth', end_manual: true },
    { start: 0.525, end: 0.9, text: 'er' },
  ];
  const oldWords = basis.map((s) => ({ start: s.start, end: s.end, kind: 'word' }));
  // ...then typed another word: only "son" changes.
  const edited = basis.map((s, j) => (j === 0 ? { ...s, text: 'uh' } : s));
  const a = screenBuild(mono, edited, { oldWords, basis });
  assert.equal(a.transcript, 'uh moth er');
  assert.deepEqual(a.words.map((w) => [w.start, w.end]), [[0.18, 0.5], [0.5, 0.525], [0.525, 0.9]]);
  // An old clip (slices, no word segments) prefilled into the same boxes: the first build keeps them all.
  const b = screenBuild(mono, basis, { oldWords, basis: null });
  assert.equal(b.transcript, 'son moth er');
  assert.equal(b.words.length, 3);
  assert.deepEqual(b.words[1], { start: 0.5, end: 0.525, kind: 'word' });
});

test('transcriptFromSegments judges each box on its own edges, as boxProblem does, so the screen\'s labels stay one per slice', () => {
  const mono = speech();
  // Overlaps only come from old or hand-edited files. "son of" fits its own 60 ms; the engine raises its
  // start to 0.52, where 40 ms is too little for two syllables, so it makes no slices there.
  const segs = [
    { start: 0.2, end: 0.52, text: 'mother' },
    { start: 0.5, end: 0.56, text: 'son of' },
    { start: 0.6, end: 0.9, text: 'bitch' },
    { start: 1.0, end: 1.0, text: 'fuck' }, // empty
    { start: 1.1, end: 1.15, text: 'son of a' }, // crowded
  ];
  assert.equal(transcriptFromSegments(segs), 'mother son of bitch');
  const r = syllablesFromSegments(mono, SR, segs);
  assert.deepEqual(r.segments.map((g) => g.count), [2, 0, 1, 0, 0]);
  assert.equal(r.transcript, 'mother bitch');
  // The screen keeps "son of" (no box problem) with equal parts of its own segment: labels in step.
  const s = screenBuild(mono, segs);
  assert.equal(s.transcript, 'mother son of bitch');
  assert.equal(s.words.length, syllabify(s.transcript).syllables.length);
  // Segments that do not overlap: the engine's transcript, every typed box that fits.
  assert.equal(transcriptFromSegments([{ start: 1, end: 1.4, text: 'son of a' }, { start: 0, end: 0.5, text: ' mother ' }]), 'mother son of a');
  // Random boxes (overlaps, empty, crowded, short, digits, punctuation, skips): the screen's words number the
  // transcript's syllables, and without overlaps the engine gives the same transcript.
  const R = rng(1219);
  const texts = ['a', 'moth', 'mother', 'son of a', 'twenty-two', 'fuck.er', '2', 'take 5', '!!!', '', 'mother fucker son of a bitch'];
  for (let trial = 0; trial < 300; trial++) {
    const list = [];
    let t = 0.1 + R() * 0.1;
    const overlap = trial % 2 === 0;
    for (let k = 0, n = 2 + Math.floor(R() * 5); k < n; k++) {
      const len = R() < 0.3 ? R() * 0.04 : 0.02 + R() * 0.28; // at most 6 boxes: inside the 2.6 s clip
      const start = overlap ? Math.max(0, t - R() * 0.06) : t;
      list.push({ start: Math.round(start * 1e6) / 1e6, end: Math.round((start + len) * 1e6) / 1e6, text: texts[Math.floor(R() * texts.length)], skip: R() < 0.1 });
      t = start + len + (overlap ? 0 : R() * 0.05);
    }
    const scr = screenBuild(mono, list);
    assert.equal(scr.words.length, syllabify(scr.transcript).syllables.length, `trial ${trial}: ${JSON.stringify(list)}`);
    const made = wordsWithSlices(list);
    assert.equal(syllabify(transcriptFromSegments(made)).syllables.length, made.reduce((a, x) => a + syllabify(cleanBoxText(x.text)).syllables.length, 0), `trial ${trial}`);
    if (!overlap) {
      const eng = syllablesFromSegments(mono, SR, list);
      assert.equal(eng.transcript, transcriptFromSegments(list), `trial ${trial}: ${JSON.stringify(list)}`);
      assert.ok(eng.slices.every((x, i) => lenUs(x) >= MIN_US || eng.segments[eng.segmentOf[i]].method === 'single'), `trial ${trial}`);
    }
  }
});

test('syllablesForWords: a crowded box (39 syllables in 793 ms) is an error with no slices and never reaches the aligner', async () => {
  const mono = speech();
  const segs = [{ start: 0.18, end: 0.6, text: 'bitch' }, { start: 1.0, end: 1.793, text: Array(13).fill('son of a').join(' ') }];
  const never = { ready: true, hasEmissions: () => true, alignWords: () => assert.fail('no box needs the aligner') };
  const r = await syllablesForWords(mono, SR, segs, { aligner: never });
  assert.deepEqual([r.segments[1].status, r.segments[1].count, r.segments[1].method], ['error', 0, null]);
  assert.match(r.segments[1].error.message, /^39 syllables do not fit in 793 ms/);
  assert.deepEqual(r.labels, ['bitch']);
  assert.equal(r.transcript, 'bitch');
});

test('finishSegments: a detected word is at least MIN_SYLLABLE_S long where the clip leaves room (was 20 ms)', () => {
  const mono = new Float32Array(SR);
  for (let i = 0; i < Math.round(0.008 * SR); i++) mono[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / SR);
  const [g] = finishSegments(mono, SR, [{ first: 0, last: 0.008 }]);
  assert.equal(g.start, 0);
  assert.ok(lenUs(g) >= MIN_US, `${lenUs(g) / 1000} ms`);
});

test('buildClip: moving an edge to a zero crossing never leaves a 30 ms word slice shorter (was 26 ms here); the slices still meet', () => {
  // Steady +0.3 with sign changes only at 0.102, 0.128 and 0.303 s: the nearest crossings to 0.1 and 0.13 lie inside the middle slice.
  const mono = new Float32Array(SR / 2).fill(0.3);
  for (let i = Math.round(0.102 * SR); i < Math.round(0.128 * SR); i++) mono[i] = -0.3;
  for (let i = Math.round(0.303 * SR); i < mono.length; i++) mono[i] = -0.3;
  const slices = [{ start: 0.05, end: 0.1 }, { start: 0.1, end: 0.13 }, { start: 0.13, end: 0.2 }, { start: 0.2, end: 0.3 }];
  const clip = buildClip({ id: 'z', audio: 'z.wav', sampleRate: SR, transcript: 'a b c d', slices, mono });
  const got = clip.syllables.map((s) => [s.start, s.end]);
  assert.deepEqual(got.slice(0, 3), [[0.05, 0.1], [0.1, 0.13], [0.13, 0.2]], JSON.stringify(got));
  assert.equal(lenUs(clip.syllables[1]), MIN_US);
  // Elsewhere edges still go to the nearest zero crossing (0.3 -> 0.303).
  assert.deepEqual(got[3], [0.2, 0.303]);
  // A slice already under 30 ms (or a region) is trimmed as before.
  const short = buildClip({ id: 'z', audio: 'z.wav', sampleRate: SR, transcript: 'a', slices: [{ start: 0.1, end: 0.125 }], mono });
  assert.deepEqual([short.syllables[0].start, short.syllables[0].end], [0.102, 0.128]);
});

test('buildClip: a 30 ms word keeps meeting its neighbours when a region sorts between them (the neighbour is found by the shared edge)', () => {
  // Second review 2026-12-19: the neighbour was items[k - 1] in start order, here the region, so "a" stayed at
  // the crossing 0.203 while "b" went back to 0.2: the two words overlapped by 3 ms.
  const mono = new Float32Array(SR / 2).fill(0.3);
  for (let i = Math.round(0.203 * SR); i < Math.round(0.227 * SR); i++) mono[i] = -0.3;
  for (let i = Math.round(0.4 * SR); i < mono.length; i++) mono[i] = -0.3;
  const words = [{ start: 0.1, end: 0.2 }, { start: 0.2, end: 0.23 }, { start: 0.23, end: 0.3 }];
  const build = (slices) => buildClip({ id: 'z', audio: 'z.wav', sampleRate: SR, transcript: 'a b c', slices, mono }).syllables;
  const span = (list, label) => { const s = list.find((x) => x.label === label); return [s.start, s.end]; };
  const plain = build(words);
  for (const regions of [[{ start: 0.15, end: 0.35, kind: 'region' }], [{ start: 0.15, end: 0.35, kind: 'region' }, { start: 0.2, end: 0.45, kind: 'region' }]]) {
    const got = build([words[0], ...regions, words[1], words[2]]);
    assert.deepEqual(['a', 'b', 'c'].map((l) => span(got, l)), [[0.1, 0.2], [0.2, 0.23], [0.23, 0.3]], JSON.stringify(got));
    assert.deepEqual(['a', 'b', 'c'].map((l) => span(got, l)), ['a', 'b', 'c'].map((l) => span(plain, l)));
    assert.equal(lenUs({ start: span(got, 'b')[0], end: span(got, 'b')[1] }), MIN_US);
    // A region that started where "b" starts (its crossing was 0.203) still starts with it; the other
    // region has no crossing within 5 ms of its edges.
    const r = got.filter((x) => x.kind === 'region');
    assert.deepEqual([r[0].start, r[0].end], [0.15, 0.35]);
    if (r[1]) assert.deepEqual([r[1].start, r[1].end], [0.2, 0.45]);
  }
});
