import test from 'node:test';
import assert from 'node:assert/strict';
import { BeatGrid, sectionAt, sectionIndexAt, canonicalPos, samePos, POS_EPSILON } from '../../src/core/grid.js';

const beatsOf = (times, down = () => false) => times.map((t, i) => ({ t, downbeat: down(i) }));
const uniform = (n, p = 0.5, t0 = 0, meter = 4) => beatsOf(Array.from({ length: n }, (_, i) => t0 + i * p), (i) => i % meter === 0);

test('canonicalPos removes fraction noise and negative zero', () => {
  assert.equal(canonicalPos(1 / 3 + 1 / 3 + 1 / 3), 1);
  assert.equal(canonicalPos(0.1 + 0.2), 0.3);
  assert.ok(Object.is(canonicalPos(-0), 0));
  assert.ok(Object.is(canonicalPos(-1e-12), 0));
  assert.equal(canonicalPos(1.75), 1.75);
  assert.equal(canonicalPos(2 / 3), 0.666666667);
  assert.equal(canonicalPos(-2.25), -2.25);
  assert.equal(canonicalPos(canonicalPos(1 / 7)), canonicalPos(1 / 7), 'idempotent');
});

test('samePos uses POS_EPSILON', () => {
  assert.equal(POS_EPSILON, 1e-6);
  assert.ok(samePos(1, 1 + 5e-7));
  assert.ok(!samePos(1, 1 + 2e-6));
  assert.ok(samePos(1 / 3, 0.333333333));
});

test('BeatGrid rejects fewer than two beats and non-increasing times', () => {
  assert.throws(() => new BeatGrid([]), /two beats/);
  assert.throws(() => new BeatGrid([{ t: 0 }]), /two beats/);
  assert.throws(() => new BeatGrid(null), /two beats/);
  assert.throws(() => new BeatGrid(beatsOf([0, 1, 1])), /not after/);
  assert.throws(() => new BeatGrid(beatsOf([0, 2, 1])), /not after/);
  assert.throws(() => new BeatGrid(beatsOf([0, NaN, 2])), /not after/);
});

test('BeatGrid copies its input', () => {
  const b = uniform(4);
  const g = new BeatGrid(b);
  b[1].t = 99;
  assert.equal(g.timeAt(1), 0.5);
  assert.equal(g.count, 4);
  assert.equal(g.lastPos, 3);
});

test('timeAt interpolates linearly and extrapolates with the end intervals', () => {
  const g = new BeatGrid(beatsOf([0.5, 1.0, 2.0, 2.5]));
  assert.equal(g.timeAt(0), 0.5);
  assert.equal(g.timeAt(1.5), 1.5);
  assert.equal(g.timeAt(1.75), 1.75);
  assert.equal(g.timeAt(2.5), 2.25);
  assert.equal(g.timeAt(3), 2.5);
  assert.equal(g.timeAt(-1), 0.0, 'before the grid: first interval');
  assert.equal(g.timeAt(4), 3.0, 'after the grid: last interval');
});

test('posAt inverts timeAt everywhere, including outside the grid', () => {
  const times = [0.512];
  for (let i = 1; i < 300; i++) times.push(times[i - 1] + 0.75 + 0.05 * Math.sin(i));
  const g = new BeatGrid(beatsOf(times));
  for (let p = -3; p < 305; p += 0.37) {
    assert.ok(Math.abs(g.posAt(g.timeAt(p)) - p) < 1e-9, `p=${p}`);
  }
  for (let i = 0; i < 300; i++) assert.equal(g.posAt(times[i]), i);
});

test('periodAt is the interval containing the position, clamped at the ends', () => {
  const g = new BeatGrid(beatsOf([0, 1, 3, 6]));
  assert.equal(g.periodAt(0), 1);
  assert.equal(g.periodAt(1.5), 2);
  assert.equal(g.periodAt(2), 3);
  assert.equal(g.periodAt(3), 3);
  assert.equal(g.periodAt(-5), 1);
  assert.equal(g.periodAt(99), 3);
  assert.equal(g.msBetween(1, 2), 2000);
  assert.equal(g.msBetween(0, 0.5), 500);
});

test('bars come from downbeat flags, with a 2/4 bar slipped into 4/4', () => {
  const down = new Set([0, 4, 8, 10, 14]);
  const g = new BeatGrid(beatsOf(Array.from({ length: 19 }, (_, i) => i * 0.5), (i) => down.has(i)));
  const bars = g.bars();
  assert.deepEqual(bars.map((b) => [b.number, b.startPos, b.endPos, b.meter, b.pickup]), [
    [1, 0, 4, 4, false], [2, 4, 8, 4, false], [3, 8, 10, 2, false], [4, 10, 14, 4, false], [5, 14, 18, 4, false],
  ]);
  assert.deepEqual(bars.map((b) => b.index), [0, 1, 2, 3, 4]);
  assert.equal(g.bars(), bars, 'cached');
});

test('a pickup before the first downbeat is bar 0', () => {
  const g = new BeatGrid(beatsOf(Array.from({ length: 12 }, (_, i) => i), (i) => i % 4 === 2));
  const bars = g.bars();
  assert.deepEqual(bars.map((b) => [b.number, b.startPos, b.endPos, b.meter, b.pickup]), [
    [0, 0, 2, 2, true], [1, 2, 6, 4, false], [2, 6, 10, 4, false], [3, 10, 11, 4, false],
  ]);
});

test('the final bar cut short by the recording keeps the previous meter', () => {
  const g = new BeatGrid(uniform(10)); // downbeats 0, 4, 8; last beat 9
  const last = g.bars().at(-1);
  assert.equal(last.startPos, 8);
  assert.equal(last.endPos, 9);
  assert.equal(last.meter, 4);
});

test('a downbeat on the last beat does not make an empty bar', () => {
  const g = new BeatGrid(uniform(9)); // downbeats 0, 4, 8 and lastPos 8
  assert.deepEqual(g.bars().map((b) => [b.startPos, b.endPos]), [[0, 4], [4, 8]]);
});

test('without downbeats, bars of four are guessed', () => {
  const g = new BeatGrid(beatsOf(Array.from({ length: 11 }, (_, i) => i)));
  assert.deepEqual(g.bars().map((b) => [b.number, b.startPos, b.endPos, b.meter]), [
    [1, 0, 4, 4], [2, 4, 8, 4], [3, 8, 10, 4],
  ]);
  const two = new BeatGrid(beatsOf([0, 1]));
  assert.equal(two.bars().length, 1);
});

test('barAt finds the bar holding a position', () => {
  const g = new BeatGrid(uniform(17));
  assert.equal(g.barAt(0).number, 1);
  assert.equal(g.barAt(3.999).number, 1);
  assert.equal(g.barAt(4).number, 2);
  assert.equal(g.barAt(4 - 1e-7).number, 2, 'within POS_EPSILON of a downbeat counts as on it');
  assert.equal(g.barAt(13.5).number, 4);
  assert.equal(g.barAt(-2).number, 1, 'clamped to the first bar');
  assert.equal(g.barAt(500).number, 4, 'clamped to the last bar');
});

test('snap rounds to a subdivision', () => {
  assert.equal(BeatGrid.snap(1.3, 4), 1.25);
  assert.equal(BeatGrid.snap(0.34, 3), canonicalPos(1 / 3));
  assert.equal(BeatGrid.snap(2.49), 2);
  assert.equal(BeatGrid.snap(-0.13, 4), -0.25);
  assert.equal(BeatGrid.snap(5.03, 32), 5.03125);
});

test('sectionAt and sectionIndexAt use [start_beat, end_beat)', () => {
  const sections = [
    { label: 'A', start_beat: 0, end_beat: 32 },
    { label: 'A′', start_beat: 32, end_beat: 64 },
    { label: 'B', start_beat: 64, end_beat: 96 },
  ];
  assert.equal(sectionAt(sections, 0).label, 'A');
  assert.equal(sectionAt(sections, 31.999).label, 'A');
  assert.equal(sectionAt(sections, 32).label, 'A′');
  assert.equal(sectionAt(sections, 32 - 1e-7).label, 'A′', 'within POS_EPSILON of a boundary is after it');
  assert.equal(sectionAt(sections, 95.5).label, 'B');
  assert.equal(sectionAt(sections, 96).label, 'B', 'past the end: the last section');
  assert.equal(sectionAt(sections, 400).label, 'B');
  assert.equal(sectionAt(sections, -1).label, 'A', 'before the start: the first section');
  assert.equal(sectionAt([], 3), null);
  assert.equal(sectionAt(null, 3), null);
  assert.equal(sectionIndexAt(sections, 70), 2);
  assert.equal(sectionIndexAt([], 70), -1);
  const gap = [{ label: 'A', start_beat: 0, end_beat: 8 }, { label: 'B', start_beat: 10, end_beat: 16 }];
  assert.equal(sectionAt(gap, 9), null);
  assert.equal(sectionIndexAt(gap, 9), -1);
});

test('positions follow a grid correction: same position, new time', () => {
  const a = new BeatGrid(uniform(8));
  const b = new BeatGrid(uniform(8, 0.5, 0.03));
  assert.ok(Math.abs(b.timeAt(2.75) - a.timeAt(2.75) - 0.03) < 1e-12);
});
