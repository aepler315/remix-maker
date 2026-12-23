import test from 'node:test';
import assert from 'node:assert/strict';
import { BeatGrid } from '../../src/core/grid.js';
import { createProject, putEvent, findEvent, clipIdOf, remapEvent } from '../../src/core/project.js';
import { chunksOf, chunkAt, sliceOf, runId, mapRun } from '../../src/core/slices.js';
import { chainOf, isJoined, joinChunks, moveChain, moveSeam, sizesOf, splitRun, unjoin } from '../../src/core/join.js';
import { setNoteLength } from '../../src/core/noteLength.js';
import { buildRenderPlan } from '../../src/core/renderPlan.js';
import { PlacementLoop } from '../../src/core/loop.js';

const syl = (n, label, word, start, end, more = {}) => ({ id: `c1s${n}`, label, word, phrase: 0, kind: 'word', start, end, anchor: start + 0.05, f0_hz: 200, f0_confident: true, voiced: 1, ...more });
const clip = () => ({ id: 'c1', sample_rate: 44100, syllables: [syl(1, 'moth', 0, 0, 0.3), syl(2, 'er', 0, 0.3, 0.7, { f0_hz: 300 }), syl(3, 'son', 1, 0.7, 1.2), syl(4, 'of', 2, 1.2, 1.4)] });
const beats = Array.from({ length: 65 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 }));
const grid = new BeatGrid(beats);
const song = { beats, sections: [{ label: 'A', start_beat: 0, end_beat: 64 }], chords: [], key: null };

function setup(...events) {
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  for (const [pos, syllable, more] of events) putEvent(project, { type: 'place', voice: 1, pos, syllable, ...more });
  const plan = () => buildRenderPlan({ project, song, clips: [clip()], grid });
  return { project, plan, at: (p) => findEvent(project, 1, p), ctx: () => ({ grid, sizeOf: sizesOf(plan()) }), pos: () => project.events.map((e) => e.pos), ids: () => project.events.map((e) => e.syllable) };
}
const near = (a, b, e = 0.01) => assert.ok(Math.abs(a - b) <= e, `${a} ≈ ${b}`);

test('a word is one slice named by its ends', () => {
  const c = clip();
  assert.deepEqual(chunksOf(c, 'word').map((x) => [x.slice.id, x.slice.label]), [['c1s1-2', 'mother'], ['c1s3', 'son'], ['c1s4', 'of']]);
  assert.equal(chunksOf(c, 'syllable').length, 4);
  assert.equal(chunkAt(c, 1, 'word').first, 0);
  const w = sliceOf(c, 'c1s1-2');
  assert.deepEqual([w.start, w.end, w.anchor, w.f0_hz], [0, 0.7, 0.05, 300]);
  assert.equal(clipIdOf('c1s1-2'), 'c1');
  assert.equal(runId('c1s1', 'c1s2'), 'c1s1-2');
  assert.equal(sliceOf(c, 'c1s1-9'), null);
  assert.equal(mapRun(new Map([['c1s2', 'c1s3']]), 'c1s1-2'), 'c1s1-3');
  assert.equal(mapRun(new Map([['c1s1', null], ['c1s2', null]]), 'c1s1-2'), null);
  assert.equal(mapRun(new Map([['c1s4', 'c1s5']]), 'c1s1-2'), undefined);
});

test('the loop places whole words by default, syllables on request', () => {
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  const loop = new PlacementLoop({ project, clips: [clip()], grid, sections: song.sections });
  loop.placeNext(); loop.placeNext(); loop.repeat();
  assert.deepEqual(project.events.map((e) => e.syllable), ['c1s1-2', 'c1s3', 'c1s3']);
  project.defaults.unit = 'syllable';
  loop.setPointer('c1', 0);
  loop.placeNext(); loop.placeNext();
  assert.deepEqual(project.events.slice(-2).map((e) => e.syllable), ['c1s1', 'c1s2']);
  const e = buildRenderPlan({ project, song, clips: [clip()], grid })[0];
  assert.equal(e.missing, false);
  near(e.naturalBody, 0.65, 1e-9);
});

test('dropping one on another joins them at natural length, on either side', () => {
  for (const side of ['after', 'before']) {
    const s = setup([8, 'c1s1-2'], [20, 'c1s3']);
    const moved = joinChunks(s.project, s.at(20), s.at(8), side, s.ctx());
    const [a, b] = s.project.events;
    assert.ok(isJoined(a, b));
    assert.equal(moved.syllable, 'c1s3');
    assert.equal(s.at(8).syllable, 'c1s1-2', 'the target stays put');
    const p = s.plan();
    assert.ok(p[0].joined && p[1].joinedPrev);
    near(p[0].stretch, 1, 0.03);
    near(p[0].anchorTime + p[0].bodyOut, p[1].audioStart, 1e-9);
  }
});

test('dropping between two joined chunks makes room', () => {
  const s = setup([8, 'c1s1-2'], [12, 'c1s3'], [20, 'c1s4']);
  joinChunks(s.project, s.at(12), s.at(8), 'after', s.ctx());
  joinChunks(s.project, s.at(20), s.at(8), 'after', s.ctx());
  assert.deepEqual(s.ids(), ['c1s1-2', 'c1s4', 'c1s3']);
  assert.equal(chainOf(s.project, s.at(8)).length, 3);
  for (const e of s.plan()) near(e.stretch, 1, 0.05);
});

test('a chunk that would end up underneath joins the end instead of being lost', () => {
  const s = setup([8, 'c1s1-2'], [10, 'c1s4'], [20, 'c1s3']);
  joinChunks(s.project, s.at(20), s.at(8), 'after', s.ctx());
  assert.deepEqual(s.ids(), ['c1s1-2', 'c1s3', 'c1s4']);
  assert.equal(chainOf(s.project, s.at(8)).length, 3);
});

test('no joint ever pushes a chunk before the song starts', () => {
  const s = setup([0, 'c1s3'], [20, 'c1s1-2']);
  joinChunks(s.project, s.at(20), s.at(0), 'before', s.ctx());
  assert.deepEqual(s.ids(), ['c1s1-2', 'c1s3']);
  assert.ok(s.pos()[0] >= 0);
  assert.ok(isJoined(...s.project.events));
});

test('joined chunks move together, the seam moves alone, a new length carries the rest along', () => {
  const s = setup([8, 'c1s1-2'], [10, 'c1s3', { join: 2 }], [12, 'c1s4', { join: 2 }]);
  moveChain(s.project, s.at(10), 1.5);
  assert.deepEqual(s.pos(), [9.5, 11.5, 13.5]);
  moveSeam(s.project, s.at(11.5), 12.25);
  assert.deepEqual(s.pos(), [9.5, 12.25, 13.5]);
  assert.equal(chainOf(s.project, s.at(9.5)).length, 3);
  moveSeam(s.project, s.at(12.25), 99);
  assert.ok(s.pos()[1] < 13.5);
  const r = setNoteLength(s.project, s.at(9.5), 1, { grid });
  assert.deepEqual([r.ok, r.moved, s.pos()[1]], [true, 2, 10.5]);
  assert.equal(chainOf(s.project, s.at(9.5)).length, 3);
});

test('separating keeps a stretched chunk as long as it was', () => {
  const s = setup([8, 'c1s1-2'], [12, 'c1s3', { join: 4 }]);
  const was = s.plan()[0].bodyOut;
  unjoin(s.project, s.at(12), s.ctx());
  const p = s.plan();
  assert.equal(p[0].joined, false);
  near(p[0].bodyOut, was, 1e-6);
});

test('an edit that knows nothing about joins breaks one, never stretches over a hole', () => {
  const s = setup([8, 'c1s1-2'], [10, 'c1s3', { join: 2 }], [12, 'c1s4', { join: 2 }]);
  s.project.events.splice(1, 1);
  assert.equal(s.plan()[0].joined, false);
  assert.deepEqual(remapEvent({ type: 'place', voice: 1, pos: 10, syllable: 'c1s3', join: 2 }, (p) => p * 2).join, 4);
});

test('a word splits into joined syllables that sound at the same times', () => {
  const s = setup([8, 'c1s1-2'], [10, 'c1s3', { join: 2 }]);
  const before = s.plan()[0];
  const n = splitRun(s.project, s.at(8), before, clip().syllables.slice(0, 2), grid);
  assert.equal(n, 2);
  assert.deepEqual(s.ids(), ['c1s1', 'c1s2', 'c1s3']);
  assert.equal(chainOf(s.project, s.at(8)).length, 3);
  const p = s.plan();
  near(p[0].audioStart, before.audioStart, 1e-6);
  near(p[1].anchorTime, before.anchorTime + 0.3 * before.stretch, 1e-6);
});
