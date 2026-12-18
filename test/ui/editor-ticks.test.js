// Editor semitone ticks: the block tag text and the multi-placement tick edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tickTag, applyTicks, syllableTickRequest } from '../../src/ui/screens/editor/rules.js';
import { createProject, putEvent, findEvent, transposeSt } from '../../src/core/project.js';
import { PlacementLoop } from '../../src/core/loop.js';
import { BeatGrid } from '../../src/core/grid.js';

test('tickTag: +2, −1 (U+2212), empty for 0; the same string object per value', () => {
  assert.equal(tickTag(2), '+2');
  assert.equal(tickTag(-1), '−1');
  assert.equal(tickTag(0), '');
  assert.equal(tickTag(undefined), '');
  assert.equal(tickTag(3), tickTag(3));
});

test('applyTicks: every selected placement moves one tick in one loop edit; rests and limits are skipped', () => {
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  putEvent(project, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
  putEvent(project, { type: 'place', voice: 2, pos: 0, syllable: 'c1s2', transpose_st: -1 });
  putEvent(project, { type: 'place', voice: 1, pos: 1, syllable: 'c1s1', transpose_st: 24 });
  putEvent(project, { type: 'rest', voice: 1, pos: 2, hard: false });
  const beats = Array.from({ length: 9 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 }));
  const clip = { id: 'c1', syllables: [{ id: 'c1s1', label: 'a', start: 0, end: 0.2, anchor: 0.01 }, { id: 'c1s2', label: 'b', start: 0.2, end: 0.4, anchor: 0.21 }] };
  const loop = new PlacementLoop({ project, clips: [clip], grid: new BeatGrid(beats) });
  const sels = [{ voice: 1, pos: 0 }, { voice: 2, pos: 0 }, { voice: 1, pos: 1 }, { voice: 1, pos: 2 }, { voice: 3, pos: 9 }];
  let changed;
  const ch = loop.applyEdit('tick up', (p) => { changed = applyTicks(p, sels, +1, transposeSt, findEvent); });
  assert.deepEqual(changed.map((c) => [c.voice, c.pos, c.from, c.to]), [[1, 0, 0, 1], [2, 0, -1, 0]]);
  assert.equal(findEvent(project, 1, 0).transpose_st, 1);
  assert.equal('transpose_st' in findEvent(project, 2, 0), false, 'back to 0 removes the field');
  assert.equal(findEvent(project, 1, 1).transpose_st, 24, 'at the limit');
  assert.equal(ch.added.length, 2);
  loop.undo();
  assert.equal('transpose_st' in findEvent(project, 1, 0), false, 'one undo restores both');
  assert.equal(findEvent(project, 2, 0).transpose_st, -1);
});

test('syllableTickRequest: the selected placement\'s syllable default moves one tick; rests, missing syllables and limits give null', () => {
  const ev = { type: 'place', voice: 1, pos: 0, syllable: 'c1s2' };
  assert.deepEqual(syllableTickRequest(ev, { id: 'c1s2' }, 'c1', 1, transposeSt), { clipId: 'c1', syllableId: 'c1s2', from: 0, to: 1 });
  assert.deepEqual(syllableTickRequest(ev, { id: 'c1s2', transpose_st: 2 }, 'c1', -1, transposeSt), { clipId: 'c1', syllableId: 'c1s2', from: 2, to: 1 });
  assert.equal(syllableTickRequest(ev, { id: 'c1s2', transpose_st: 24 }, 'c1', 1, transposeSt), null);
  assert.equal(syllableTickRequest({ type: 'rest', voice: 1, pos: 0 }, { id: 'c1s2' }, 'c1', 1, transposeSt), null);
  assert.equal(syllableTickRequest(ev, null, 'c1', 1, transposeSt), null);
  assert.equal(syllableTickRequest(null, { id: 'c1s2' }, 'c1', 1, transposeSt), null);
});
