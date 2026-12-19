// New detected words onto words the user has started on (the Clips labeler,
// owner decision 2026-12-18 "Make it just detect words, and have an
// interface for the user to quickly type the word, click to next").
// Regressions from the labeler review:
//   finding 2: "Use them" moved the typed words onto the model's edges but
//     kept the slices built on the envelope's (the basis was the new words
//     themselves), so slices fell outside their word and a retype overlapped;
//     an old clip's confirmed words kept hand cuts outside the word edges.
//   finding 6: "Use them" dropped the skips.
//   finding 8: a box with a problem still wrote its slices.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planWords, carryOneToOne, carrySkips, carryUnbuilt, snapToSlices, bestOverlap, wordsWithSlices, segmentStatus,
  keptWordKeys, spliceWordSlices, freshBySegment, segKey, cloneSegments, setSegmentText, MIN_SEGMENT_S,
} from '../../src/ui/screens/clips.js';
import { syllablesFromSegments, boxProblem } from '../../src/speech/words.js';

const SR = 16000;
// Deterministic noise: the envelope split needs some signal, not real speech.
const MONO = (() => {
  const a = new Float32Array(Math.round(3.4 * SR));
  let x = 12345;
  for (let i = 0; i < a.length; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; a[i] = ((x / 0x7fffffff) - 0.5) * 0.1 * (1 + Math.sin(i / 900)); }
  return a;
})();

const seg = ([start, end, text = '', skip = false]) => ({ start, end, text, ...(skip ? { skip: true } : {}) });
// clip1 as the review's offer probe typed it on the envelope's words (.smoke/words/review-labeler/offer.json).
const ENV = [[0.128, 0.445, '', true], [0.446, 0.791, 'moth'], [0.791, 1.169, 'er'], [1.169, 1.78, 'fucker'], [1.78, 2.499, 'son of a'], [2.499, 3.265, 'bitch']].map(seg);
const ENV_SLICES = [
  ['moth', 0, 0.446236, 0.79102], ['er', 1, 0.79102, 1.168912], ['fuck', 2, 1.168912, 1.484512], ['er', 2, 1.484512, 1.779955],
  ['son', 3, 1.779955, 2.078844], ['of', 4, 2.078844, 2.166757], ['a', 5, 2.166757, 2.499184], ['bitch', 6, 2.499184, 3.264943],
].map(([label, word, start, end], i) => ({ id: `c2s${i + 1}`, label, word, start, end, kind: 'word' }));
const LABELLED = { id: 'c2', transcript: 'moth er fucker son of a bitch', syllables: ENV_SLICES, word_segments: ENV, word_source: 'envelope' };
// The model's words: the envelope's with the fucker|son edge 74 ms earlier (what the real model did on clip1).
const MODEL = ENV.map((s, i) => ({ start: s.start, end: i === 3 ? 1.706 : s.end, text: '', guess: 'la' })).map((s, i) => (i === 4 ? { ...s, start: 1.706 } : s));

/** buildWords' core: unchanged words keep their slices, the others are split inside their own edges. */
function build(oldWords, basis, segs) {
  const keep = keptWordKeys({ oldWords, basis, segs });
  const todo = segs.filter((s) => !s.skip && s.text && !keep.has(segKey(s)));
  const fresh = freshBySegment(todo, syllablesFromSegments(MONO, SR, todo));
  const made = wordsWithSlices(segs);
  return { words: spliceWordSlices({ oldWords, basis, segs: made, fresh }).words, keep };
}
const outside = (words, segs) => words.filter((x) => !segs.some((g) => !g.skip && x.start >= g.start - 0.002 && x.end <= g.end + 0.002));
const overlaps = (words) => words.slice(1).filter((x, i) => x.start < words[i].end - 1e-6);

test('a moved edge: the typed words carry over one to one and the changed words are split inside the model\'s edges', () => {
  const carried = carryOneToOne(MODEL, ENV);
  assert.ok(carried, 'every typed or skipped word has one clear match');
  assert.deepEqual(carried.map((s) => [s.text, !!s.skip]), [['', true], ['moth', false], ['er', false], ['fucker', false], ['son of a', false], ['bitch', false]]);
  const plan = planWords(carried, LABELLED, { oldSegs: ENV, prefill: false });
  assert.deepEqual(plan.basis.map((s) => [s.start, s.end]), ENV.map((s) => [s.start, s.end]), 'the basis is what the slices were built from (the envelope\'s words)');
  const { words, keep } = build(ENV_SLICES, plan.basis, plan.segs);
  assert.equal(keep.size, 3, 'moth, er and bitch kept their slices; fucker and son of a are split again');
  assert.deepEqual(outside(words, plan.segs), [], 'no slice outside its word');
  assert.deepEqual(overlaps(words), []);
  const son = words.find((x) => Math.abs(x.start - 1.706) < 1e-6);
  assert.ok(son, `"son" starts at the model's edge 1.706 (${words.map((x) => x.start.toFixed(3)).join(' ')})`);
  // The old code took the new words as their own basis: "fucker" kept its old
  // slices, the second of which ends 74 ms past the word.
  const old = keptWordKeys({ oldWords: ENV_SLICES, basis: plan.segs, segs: plan.segs });
  assert.ok(old.has(segKey(plan.segs[3])), 'control: with the new words as basis the old slices would be kept');
  // A retype of word 5 after it: split inside its edges, no overlap with "er" before it.
  const retyped = setSegmentText(plan.segs, 4, 'sun of a');
  const after = build(words, plan.segs, retyped).words;
  assert.deepEqual(overlaps(after), []);
  assert.deepEqual(outside(after, retyped), []);
});

test('"Use them" (planWords with prefill): the boxes come from the slices, the skip stays, the basis is the clip\'s own words', () => {
  const plan = planWords(MODEL, LABELLED, { oldSegs: ENV });
  assert.equal(plan.prefill, 'slices');
  assert.deepEqual(plan.segs.map((s) => [s.text, !!s.skip]), [['', true], ['moth', false], ['er', false], ['fucker', false], ['son of a', false], ['bitch', false]]);
  const { words } = build(ENV_SLICES, plan.basis, plan.segs);
  assert.deepEqual(outside(words, plan.segs), []);
  assert.deepEqual(overlaps(words), []);
});

test('carryOneToOne: a typed word split or joined, or an edge dragged by hand, is not carried (the model\'s words are offered)', () => {
  const split = [...MODEL.slice(0, 4), { start: 1.706, end: 2.08, text: '' }, { start: 2.08, end: 2.499, text: '' }, MODEL[5]];
  assert.equal(carryOneToOne(split, ENV), null, '"son of a" split in two');
  const joined = [MODEL[0], { start: 0.446, end: 1.169, text: '' }, ...MODEL.slice(3)];
  assert.equal(carryOneToOne(joined, ENV), null, '"moth" and "er" joined');
  const hand = ENV.map((s, i) => (i === 2 ? { ...s, end_manual: true } : s));
  assert.equal(carryOneToOne(MODEL, hand), null, 'a dragged edge');
  // Untyped words do not constrain it: the model may split or join those freely.
  const untyped = ENV.map((s, i) => (i >= 4 ? { ...s, text: '' } : s));
  assert.ok(carryOneToOne(split, untyped));
});

test('carrySkips and carryUnbuilt: skips stay, a typed box that made no slices ("bitch5") is not lost', () => {
  const segs = [{ start: 0.1, end: 0.44, text: '' }, { start: 0.44, end: 1.2, text: 'mother' }, { start: 2.5, end: 3.2, text: '' }];
  const old = [{ start: 0.128, end: 0.445, text: '', skip: true }, { start: 0.446, end: 1.169, text: 'mother' }, { start: 2.499, end: 3.265, text: 'bitch5' }];
  assert.deepEqual(carrySkips(segs, old).map((s) => !!s.skip), [true, false, false]);
  const json = { syllables: [{ label: 'moth', start: 0.446, end: 0.8, kind: 'word' }, { label: 'er', start: 0.8, end: 1.169, kind: 'word' }] };
  assert.deepEqual(carryUnbuilt(segs, old, json).map((s) => s.text), ['', 'mother', 'bitch5']);
});

test('bestOverlap: the labeler stays on the new word over the one it was on', () => {
  assert.equal(bestOverlap(MODEL, ENV[4]), 4);
  assert.equal(bestOverlap(MODEL, { start: 5, end: 6 }), -1);
  assert.equal(bestOverlap(MODEL, null), -1);
});

// clip_c1.json's hand cuts (an old clip: slices, no word_segments) and clip1's detected words.
const C1 = {
  transcript: 'moth.er fuck.er son of a bitch',
  syllables: [
    ['moth', 0, 0.444, 0.803], ['er', 0, 0.803, 1.158], ['fuck', 1, 1.158, 1.49], ['er', 1, 1.49, 1.685],
    ['son', 2, 1.685, 2.085], ['of', 3, 2.085, 2.17], ['a', 4, 2.17, 2.495], ['bitch', 5, 2.495, 3.3],
  ].map(([label, word, start, end], i) => ({ id: `c1s${i + 1}`, label, word, start, end, kind: 'word' })),
};
const DETECTED = [[0.128, 0.445], [0.446, 1.169], [1.169, 1.485], [1.485, 1.706], [1.706, 2.499], [2.499, 3.265]].map(([start, end]) => ({ start, end, text: '' }));

test('an old clip: the prefilled words snap to their hand cuts, so confirming keeps them inside the word and a retype cannot overlap', () => {
  const plan = planWords(DETECTED, C1, { oldSegs: null });
  assert.equal(plan.prefill, 'slices');
  assert.deepEqual(plan.segs.map((s) => [s.start, s.end, s.text]), [
    [0.128, 0.444, ''], [0.444, 1.158, 'mother'], [1.158, 1.49, 'fuck'], [1.49, 1.685, 'er'], [1.685, 2.495, 'son of a'], [2.495, 3.3, 'bitch'],
  ]);
  const { words, keep } = build(C1.syllables, plan.basis, plan.segs);
  assert.equal(keep.size, 5, 'every confirmed word keeps its hand cuts');
  assert.deepEqual(words.map((x) => [x.start, x.end]), C1.syllables.map((x) => [x.start, x.end]));
  assert.deepEqual(outside(words, plan.segs), []);
  // Retype "er" as "uh": split inside [1.49, 1.685], touching fuck and son, overlapping neither.
  const retyped = setSegmentText(plan.segs, 3, 'uh');
  const after = build(words, plan.segs, retyped).words;
  assert.deepEqual(overlaps(after), []);
  assert.deepEqual(outside(after, retyped), []);
});

test('snapToSlices: a word with no slices is clamped off its snapped neighbours, a sliver dropped', () => {
  const segs = [{ start: 0.40, end: 0.46, text: '' }, { start: 0.46, end: 1.2, text: 'mother' }, { start: 1.2, end: 1.25, text: '' }, { start: 1.25, end: 2, text: 'fuck' }];
  const json = { syllables: [{ label: 'moth', start: 0.444, end: 0.8, kind: 'word' }, { label: 'er', start: 0.8, end: 1.23, kind: 'word' }, { label: 'fuck', start: 1.23, end: 1.9, kind: 'word' }] };
  const out = snapToSlices(segs, json);
  assert.deepEqual(out.map((s) => [s.start, s.end, s.text]), [[0.4, 0.444, ''], [0.444, 1.23, 'mother'], [1.23, 1.9, 'fuck']]);
  assert.ok(out.every((s) => s.end - s.start >= MIN_SEGMENT_S));
  assert.deepEqual(cloneSegments(out), out, 'in time order');
});

test('a box with a problem makes no slices and is left out of the transcript; segmentStatus says what the engine says', () => {
  const segs = [{ start: 0, end: 0.5, text: 'mother' }, { start: 0.5, end: 0.7, text: 'bitch5' }, { start: 0.7, end: 0.72, text: 'son of a' }, { start: 0.8, end: 1, text: '' }, { start: 1, end: 1.2, text: 'x', skip: true }];
  assert.deepEqual(wordsWithSlices(segs).map((s) => s.text), ['mother']);
  const st = segmentStatus(segs[1]);
  assert.equal(st.status, 'error');
  assert.equal(st.error.kind, 'number');
  assert.match(st.error.message, /type numbers as words/);
  assert.equal(st.error.message, boxProblem(segs[1]).message, 'the engine\'s message (validateClip and the aligner say the same)');
  assert.equal(segmentStatus(segs[2]).error.kind, 'fit');
});
