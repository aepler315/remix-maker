// Words-first labeling in the Clips screen (owner decision 2026-12-18: "Make it
// just detect words, and have an interface for the user to quickly type the
// word, click to next, type the word, click to next"). The pure helpers behind
// the labeler: segment edits, statuses, keeping slices of unchanged words, the
// slice editor moving word edges, and prefilling boxes from an old clip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  segKey, setSegmentText, setSegmentSkip, skipRest, mergeWithNext, moveSegmentEdge, edgeLimits,
  segmentStatus, firstUnlabeled, labelerProgressText, assignToSegments, spliceWordSlices,
  freshBySegment, syncSegmentsToSlices, prefillFromSlices, boxSyllables, cloneSegments, MIN_SEGMENT_S, keptWordKeys,
} from '../../src/ui/screens/clips.js';
import { syllablesFromSegments } from '../../src/speech/words.js';
import { buildClip } from '../../src/speech/clip.js';

// clip1's detected words (.smoke/words/detect/eval-words.json, WebGPU).
const DETECTED = [
  { start: 0.128, end: 0.445, text: '', guess: 'ke' },
  { start: 0.446, end: 1.169, text: '', guess: 'ater' },
  { start: 1.169, end: 1.485, text: '', guess: 'olnl' },
  { start: 1.485, end: 1.706, text: '', guess: 'your' },
  { start: 1.706, end: 2.499, text: '', guess: 'so' },
  { start: 2.499, end: 3.265, text: '', guess: 'death' },
];
// clip_c1.json's labelled slices (hand cuts, word indices 0 0 1 1 2 3 4 5).
const C1 = {
  transcript: 'moth.er fuck.er son of a bitch',
  syllables: [
    ['moth', 0, 0.444, 0.803], ['er', 0, 0.803, 1.158], ['fuck', 1, 1.158, 1.49], ['er', 1, 1.49, 1.685],
    ['son', 2, 1.685, 2.085], ['of', 3, 2.085, 2.17], ['a', 4, 2.17, 2.495], ['bitch', 5, 2.495, 3.3],
  ].map(([label, word, start, end], i) => ({ id: `c1s${i + 1}`, label, word, start, end, kind: 'word' })),
};

test('segKey changes with the edges, the text and skip, not with the guess', () => {
  const s = { start: 0.5, end: 1, text: 'son of a' };
  assert.equal(segKey(s), segKey({ ...s, guess: 'so' }));
  assert.equal(segKey(s), segKey({ ...s, text: '  son  of a ' }), 'box text is compared cleaned');
  assert.notEqual(segKey(s), segKey({ ...s, end: 1.001 }));
  assert.notEqual(segKey(s), segKey({ ...s, text: 'son' }));
  assert.notEqual(segKey(s), segKey({ ...s, skip: true }));
});

test('setSegmentText cleans the box and keeps the word; empty text leaves skip alone', () => {
  const segs = [{ start: 0, end: 1, text: '', skip: true }, { start: 1, end: 2, text: '' }];
  const a = setSegmentText(segs, 0, '  Mother ');
  assert.equal(a[0].text, 'Mother');
  assert.equal(a[0].skip, undefined, 'typing un-skips');
  assert.equal(segs[0].skip, true, 'input untouched');
  assert.equal(setSegmentText(segs, 0, '')[0].skip, true);
});

test('setSegmentSkip and skipRest: skipRest only takes the empty boxes from i on', () => {
  const segs = [{ start: 0, end: 1, text: '' }, { start: 1, end: 2, text: 'bitch' }, { start: 2, end: 3, text: '' }, { start: 3, end: 4, text: '' }];
  assert.equal(setSegmentSkip(segs, 0)[0].skip, true);
  assert.equal(setSegmentSkip(setSegmentSkip(segs, 0), 0, false)[0].skip, undefined);
  const r = skipRest(segs, 1);
  assert.deepEqual(r.map((s) => !!s.skip), [false, false, true, true]);
});

test('mergeWithNext: one box with both texts, the outer edges and their manual flags', () => {
  const segs = [
    { start: 1.7, end: 2.08, text: 'son', start_manual: true, guess: 'so' },
    { start: 2.08, end: 2.5, text: 'of a', end_manual: true, guess: 'va' },
    { start: 2.5, end: 3.3, text: 'bitch' },
  ];
  const m = mergeWithNext(segs, 0);
  assert.equal(m.length, 2);
  assert.deepEqual(m[0], { start: 1.7, end: 2.5, text: 'son of a', start_manual: true, end_manual: true, guess: 'so va' });
  assert.equal(m[1].text, 'bitch');
  assert.equal(mergeWithNext(segs, 2), null, 'nothing after the last word');
  const sk = mergeWithNext([{ start: 0, end: 1, text: 'x', skip: true }, { start: 1, end: 2, text: 'bitch' }], 0);
  assert.equal(sk[0].text, 'bitch', 'a skipped box adds no text');
  assert.equal(sk[0].skip, undefined);
});

test('moveSegmentEdge: a shared edge moves both words, a gap edge only its own, clamped', () => {
  const segs = [{ start: 0.4, end: 1.0, text: 'mother' }, { start: 1.0, end: 1.5, text: 'fuck' }, { start: 1.8, end: 2.4, text: 'er' }];
  const a = moveSegmentEdge(segs, 0, 'end', 1.1);
  assert.equal(a[0].end, 1.1);
  assert.equal(a[1].start, 1.1, 'shared edge: the neighbour follows');
  assert.ok(a[0].end_manual && a[1].start_manual);
  const b = moveSegmentEdge(segs, 1, 'end', 1.7);
  assert.equal(b[1].end, 1.7);
  assert.equal(b[2].start, 1.8, 'a pause between: the next word stays');
  assert.equal(moveSegmentEdge(segs, 1, 'end', 2.0)[1].end, 1.8, 'not past the next word');
  assert.ok(Math.abs(moveSegmentEdge(segs, 0, 'end', 0.1)[0].end - (0.4 + MIN_SEGMENT_S)) < 1e-6, 'not past its own start');
  assert.ok(Math.abs(moveSegmentEdge(segs, 0, 'end', 1.6)[0].end - (1.5 - MIN_SEGMENT_S)) < 1e-6, 'a shared edge keeps the neighbour minLen');
  assert.equal(moveSegmentEdge(segs, 0, 'start', -1)[0].start, 0);
  assert.equal(moveSegmentEdge(segs, 2, 'end', 9, { duration: 3 })[2].end, 3);
  const lim = edgeLimits(segs, 2, 'start');
  assert.deepEqual([lim.lo, lim.shared], [1.5, false]);
});

test('segmentStatus: the checks the screen makes before the model', () => {
  assert.equal(segmentStatus({ start: 0, end: 1, text: '' }).status, 'unlabeled');
  assert.equal(segmentStatus({ start: 0, end: 1, text: 'x', skip: true }).status, 'skipped');
  assert.deepEqual(segmentStatus({ start: 0, end: 1, text: 'son of a' }), { status: 'ok', error: null, count: 3 });
  const d = segmentStatus({ start: 0, end: 1, text: 'take 5' });
  assert.equal(d.status, 'error');
  assert.equal(d.error.token, '5');
  const short = segmentStatus({ start: 0, end: 0.05, text: 'son of a' });
  assert.equal(short.status, 'error');
  assert.match(short.error.message, /do not fit in 50 ms/);
  assert.equal(segmentStatus({ start: 0, end: 0.02, text: 'a' }).status, 'ok', 'one syllable fits any segment');
  assert.equal(segmentStatus({ start: 0, end: 1, text: '...' }).status, 'error');
});

test('firstUnlabeled skips typed and skipped words; labelerProgressText', () => {
  const segs = [{ text: 'a' }, { text: '', skip: true }, { text: '' }, { text: '' }];
  assert.equal(firstUnlabeled(segs), 2);
  assert.equal(firstUnlabeled(segs, 3), 3);
  assert.equal(firstUnlabeled([{ text: 'a' }]), -1);
  assert.equal(labelerProgressText(2, 6), 'Word 3 of 6');
  assert.equal(labelerProgressText(0, 0), 'No words');
});

test('assignToSegments: each slice to the word it overlaps most; skipped words own none', () => {
  const segs = [{ start: 0, end: 1, text: 'a' }, { start: 1, end: 2, text: '', skip: true }, { start: 2, end: 3, text: 'b' }];
  assert.deepEqual(assignToSegments([{ start: 0.9, end: 1.05 }, { start: 1.2, end: 1.8 }, { start: 1.9, end: 2.6 }], segs), [0, -1, 2]);
});

test('spliceWordSlices keeps an unchanged word\'s slices (hand cuts, anchor, ticks) and rebuilds a changed one', () => {
  const basis = [{ start: 0.4, end: 1.2, text: 'mother' }, { start: 1.2, end: 1.7, text: 'fuck' }];
  const oldWords = [
    { start: 0.4, end: 0.83, kind: 'word', anchor: 0.5, anchor_manual: true },
    { start: 0.83, end: 1.2, kind: 'word', transpose_st: 2 },
    { start: 1.2, end: 1.7, kind: 'word', f0_manual: true, f0_hz: 220 },
  ];
  // The second word is relabelled "fuck er": two syllables now.
  const segs = [{ start: 0.4, end: 1.2, text: 'mother' }, { start: 1.2, end: 1.7, text: 'fuck er' }];
  const fresh = new Map([
    [segKey(segs[0]), { slices: [{ start: 0.4, end: 0.8 }, { start: 0.8, end: 1.2 }] }],
    [segKey(segs[1]), { slices: [{ start: 1.2, end: 1.49 }, { start: 1.49, end: 1.7 }] }],
  ]);
  const r = spliceWordSlices({ oldWords, basis, segs, fresh });
  assert.equal(r.words.length, 4);
  assert.equal(r.words[0].end, 0.83, 'the hand cut inside "mother" stays');
  assert.equal(r.words[0].anchor_manual, true);
  assert.equal(r.words[1].transpose_st, 2);
  assert.deepEqual(r.keptKeys, [segKey(segs[0])]);
  assert.deepEqual(r.madeKeys, [segKey(segs[1])]);
  assert.equal(r.words[2].end, 1.49, '"fuck er" takes its fresh split');
  assert.equal(r.words[2].f0_manual, true, 'manual pitch carries over by time');
  // The aligner's refinement replaces even an unchanged word.
  const re = spliceWordSlices({ oldWords, basis, segs, fresh, replace: new Set([segKey(segs[0])]) });
  assert.equal(re.words[0].end, 0.8);
  assert.equal(re.words[0].anchor_manual, true, 'carried');
});

test('spliceWordSlices: no basis, a skipped or empty box makes no slices; a count mismatch rebuilds', () => {
  const segs = [{ start: 0, end: 1, text: '' }, { start: 1, end: 2, text: 'x', skip: true }, { start: 2, end: 3, text: 'son of a' }];
  const fresh = new Map([[segKey(segs[2]), { slices: [{ start: 2, end: 2.3 }, { start: 2.3, end: 2.6 }, { start: 2.6, end: 3 }] }]]);
  const r = spliceWordSlices({ oldWords: [], basis: null, segs, fresh });
  assert.equal(r.words.length, 3);
  assert.ok(r.words.every((w) => w.kind === 'word' && w.start >= 2));
  // Basis says the same word but it holds 1 old slice for 3 syllables: rebuilt.
  const r2 = spliceWordSlices({ oldWords: [{ start: 2, end: 3, kind: 'word' }], basis: [segs[2]], segs, fresh });
  assert.equal(r2.words.length, 3);
  assert.deepEqual(r2.madeKeys, [segKey(segs[2])]);
  // No fresh slices either: equal parts keep the labels in step.
  const r3 = spliceWordSlices({ oldWords: [], basis: null, segs, fresh: new Map() });
  assert.equal(r3.words.length, 3);
});

test('freshBySegment maps a syllablesFromSegments result to each word; the build labels every slice right', () => {
  const sr = 16000;
  const mono = new Float32Array(sr * 3);
  for (let i = 0; i < mono.length; i++) mono[i] = Math.sin(i * 0.07) * (0.2 + 0.2 * Math.sin(i / 900));
  const segs = [
    { start: 0.1, end: 0.4, text: '' },
    { start: 0.45, end: 1.15, text: 'mother' },
    { start: 1.15, end: 1.5, text: 'fuck' },
    { start: 1.5, end: 1.7, text: 'er' },
    { start: 1.7, end: 2.5, text: 'son of a' },
    { start: 2.5, end: 2.95, text: 'bitch' },
  ];
  segs[0].skip = true;
  const res = syllablesFromSegments(mono, sr, segs);
  const fresh = freshBySegment(segs, res);
  assert.equal(fresh.get(segKey(segs[4])).slices.length, 3);
  assert.equal(fresh.get(segKey(segs[0])).slices.length, 0);
  const { words } = spliceWordSlices({ oldWords: [], basis: null, segs, fresh });
  const json = buildClip({ id: 'c9', audio: 'x.wav', sampleRate: sr, transcript: res.transcript, slices: words, mono, wordSegments: segs, wordSource: 'envelope' });
  assert.deepEqual(json.syllables.map((s) => s.label), ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch']);
  assert.equal(json.transcript, 'mother fuck er son of a bitch');
  assert.equal(json.word_segments.length, 6);
  assert.equal(json.word_segments[0].skip, true);
  for (const s of json.syllables) {
    const seg = json.word_segments.find((w) => !w.skip && s.start >= w.start - 0.006 && s.end <= w.end + 0.006);
    assert.ok(seg, `${s.label} lies inside its word`);
  }
});

test('syncSegmentsToSlices: a moved outer cut moves its word\'s edge; an inner cut does not', () => {
  const segs = [{ start: 0.4, end: 1.2, text: 'mother' }, { start: 1.2, end: 1.7, text: 'fuck' }];
  const old = [{ start: 0.4, end: 0.8, kind: 'word' }, { start: 0.8, end: 1.2, kind: 'word' }, { start: 1.2, end: 1.7, kind: 'word' }];
  const inner = [{ start: 0.4, end: 0.75, kind: 'word' }, { start: 0.75, end: 1.2, kind: 'word' }, { start: 1.2, end: 1.7, kind: 'word' }];
  assert.equal(syncSegmentsToSlices(segs, old, inner), segs, 'unchanged: same array');
  const outer = [{ start: 0.4, end: 0.8, kind: 'word' }, { start: 0.8, end: 1.25, kind: 'word' }, { start: 1.25, end: 1.7, kind: 'word' }];
  const r = syncSegmentsToSlices(segs, old, outer);
  assert.equal(r[0].end, 1.25);
  assert.equal(r[1].start, 1.25);
  assert.ok(r[0].end_manual && r[1].start_manual);
  const edge = [{ start: 0.3, end: 0.8, kind: 'word' }, ...old.slice(1)];
  assert.equal(syncSegmentsToSlices(segs, old, edge)[0].start, 0.3, 'a dragged outer edge');
});

test('prefillFromSlices: clip1\'s labelled slices fill the detected words\' boxes', () => {
  const r = prefillFromSlices(cloneSegments(DETECTED), C1);
  assert.equal(r.applied, true);
  assert.deepEqual(r.segs.map((s) => s.text), ['', 'mother', 'fuck', 'er', 'son of a', 'bitch']);
  // Each box makes as many slices as the old ones it took, so they can be kept.
  const own = assignToSegments(C1.syllables, r.segs);
  r.segs.forEach((s, j) => assert.equal(boxSyllables(s.text), own.filter((x) => x === j).length, `box ${j}`));
  // A box already typed is left alone; no labelled slices: nothing to do.
  const typed = cloneSegments(DETECTED);
  typed[1].text = 'mum';
  assert.equal(prefillFromSlices(typed, C1).segs[1].text, 'mum');
  assert.equal(prefillFromSlices(cloneSegments(DETECTED), { syllables: [] }).applied, false);
});

test('prefillFromSlices: a word split across two boxes keeps a dot where the syllabifier would split it otherwise', () => {
  const segs = [{ start: 0, end: 0.5, text: '' }, { start: 0.5, end: 1, text: '' }];
  const json = { syllables: [{ label: 'mo', word: 0, start: 0, end: 0.3 }, { label: 'ther', word: 0, start: 0.3, end: 0.5 }, { label: 'x', word: 1, start: 0.5, end: 1 }] };
  const r = prefillFromSlices(segs, json);
  assert.equal(r.segs[0].text, 'mo.ther', 'syllabify("mother") is moth|er, so the dot keeps mo|ther');
  assert.equal(boxSyllables(r.segs[0].text), 2);
});

// Performance: a typed word must cost one word's split, not the whole clip's
// (a 60 s clip took 99 ms in syllablesFromSegments for every Enter).
test('keptWordKeys: only words unchanged since their slices were built are kept', () => {
  const basis = [{ start: 0, end: 1, text: 'mother' }, { start: 1, end: 2, text: '' }, { start: 2, end: 3, text: 'son of a' }];
  const oldWords = [{ start: 0, end: 0.5, kind: 'word' }, { start: 0.5, end: 1, kind: 'word' }, { start: 2, end: 3, kind: 'word' }];
  const segs = [{ start: 0, end: 1, text: 'mother' }, { start: 1, end: 2, text: 'fuck' }, { start: 2, end: 3, text: 'son of a' }];
  const keep = keptWordKeys({ oldWords, basis, segs });
  assert.deepEqual([...keep], [segKey(segs[0])], '"mother" keeps its 2 slices; "fuck" is new; "son of a" has 1 slice for 3 syllables');
  assert.equal(keptWordKeys({ oldWords, basis: null, segs }).size, 0);
  const r = spliceWordSlices({ oldWords, basis, segs, fresh: new Map() });
  assert.deepEqual(r.keptKeys, [...keep], 'the same decision as spliceWordSlices');
});
