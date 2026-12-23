import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BeatGrid } from '../../src/core/grid.js';
import { voiceSpots, nextSpot, leadBeats, tapEvents, emptyRepeats, validSnap } from '../../src/core/tapIn.js';

const grid = new BeatGrid(Array.from({ length: 201 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 })));
const sec = (label, a, b, r = null) => ({ label, start_beat: a, end_beat: b, repeat_of: r });
const song = [sec('A', 0, 16), sec('B', 16, 48), sec('C', 48, 52), sec('B′', 52, 132, 1), sec('D', 132, 140)];
const tap = (syllable, down, up, natural = 0.3) => ({ syllable, down, up, natural });

test('spots: section starts without the intro, the outro and scraps; long sections every 8 bars', () => {
  assert.deepEqual(voiceSpots(song, grid).map((s) => s.pos), [16, 52, 84]);
  assert.deepEqual(voiceSpots([sec('A', 0, 32)], grid).map((s) => s.pos), [0], 'one section is still a spot');
  assert.equal(voiceSpots([], grid)[0].pos, 0);
});

test('nextSpot: the next empty one, then an earlier one, then none', () => {
  const spots = voiceSpots(song, grid);
  const at = (...ps) => ps.map((pos) => ({ type: 'place', voice: 1, pos }));
  assert.equal(nextSpot(spots, at(17), 1, 20).pos, 52);
  assert.equal(nextSpot(spots, at(53, 90), 1, 60).pos, 16);
  assert.equal(nextSpot(spots, at(17, 53, 90), 1, 0), null);
  assert.equal(nextSpot(spots, at(17, 53, 90), 2, 0).pos, 16, 'another voice has its own');
});

test('leadBeats: whole bars, long enough to get ready', () => {
  assert.equal(leadBeats(grid, 16), 4);
  assert.equal(leadBeats(new BeatGrid(Array.from({ length: 41 }, (_, i) => ({ t: i * 0.3, downbeat: i % 4 === 0 }))), 16), 8);
});

test('taps: 1/64 beat, quick taps stay natural, a hold lasts to the release', () => {
  const ev = tapEvents([tap('a', 1.003, 1.1), tap('b', 1.5, 2.25), tap('c', 2.25, 2.3)], { grid, voice: 1 });
  assert.deepEqual(ev.map((e) => [e.pos, e.len]), [[2, undefined], [3, 1.5], [4.5, undefined]]);
  assert.equal(tapEvents([tap('a', 1.01, 1.1, 0.05)], { grid, voice: 1 })[0].len, undefined, 'a quick tap on a very short syllable');
  assert.equal(tapEvents([tap('a', 1.09, 1.1)], { grid, voice: 1, snap: 1 })[0].pos, 2, 'coarser');
  assert.equal(tapEvents([tap('a', 1.0011, 1.1)], { grid, voice: 1, snap: 0 })[0].pos.toFixed(4), '2.0022', 'off');
});

test('taps: two on one grid line both survive, in order, and never overlap', () => {
  const ev = tapEvents([tap('a', 1, 1.6), tap('b', 1.05, 1.06), tap('c', 1.1, 1.2)], { grid, voice: 1, snap: 0.5 });
  assert.deepEqual(ev.map((e) => e.pos), [2, 2.5, 3]);
  assert.equal(ev[0].len, 0.5);
  assert.equal(tapEvents([tap('a', -0.2, 0)], { grid, voice: 1 })[0].pos, 0);
  assert.equal(tapEvents([tap('a', 6, 6.1)], { grid, voice: 1, end: 10 }).length, 0);
});

test('emptyRepeats: same family, nothing in it', () => {
  assert.deepEqual(emptyRepeats(song, [{ pos: 17 }], 1), [3]);
  assert.deepEqual(emptyRepeats(song, [{ pos: 17 }, { pos: 60 }], 1), []);
  assert.deepEqual([0, 1 / 64, 'step', 'x', NaN, -1].map(validSnap), [true, true, true, false, false, false]);
});
