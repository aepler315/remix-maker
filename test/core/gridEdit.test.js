import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shiftGrid, halveTempo, doubleTempo, setDownbeat, dragBeat, replaceRegion, inferMeter, fitTaps, MIN_BEAT_GAP_S,
  LONG_PAUSE_BEATS,
} from '../../src/core/gridEdit.js';
import { BeatGrid } from '../../src/core/grid.js';

// A uniform grid: n beats from t0 every p seconds, a downbeat every `meter`
// beats starting at index d0.
function grid(n, { p = 0.5, t0 = 0, meter = 4, d0 = 0 } = {}) {
  return Array.from({ length: n }, (_, i) => ({ t: t0 + i * p, downbeat: (((i - d0) % meter) + meter) % meter === 0 }));
}

// A drifting grid (tempo speeds up), like a real recording.
function driftGrid(n) {
  const out = [];
  let t = 0.31;
  for (let i = 0; i < n; i++) {
    out.push({ t, downbeat: i % 4 === 0 });
    t += 0.62 - 0.0009 * i + 0.004 * Math.sin(i * 1.7);
  }
  return out;
}

function lcg(seed) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5;
}

const flags = (beats) => beats.map((b) => (b.downbeat ? 1 : 0)).join('');
const downs = (beats) => beats.flatMap((b, i) => (b.downbeat ? [i] : []));
// A uniform grid whose downbeats are exactly `at`.
function flagged(n, at, p = 0.5) {
  const set = new Set(at);
  return Array.from({ length: n }, (_, i) => ({ t: i * p, downbeat: set.has(i) }));
}
const intervalsOf = (beats) => beats.slice(1).map((b, i) => b.t - beats[i].t);
const frozenCopy = (beats) => JSON.parse(JSON.stringify(beats));
function assertValidGrid(beats) {
  assert.doesNotThrow(() => new BeatGrid(beats));
}

test('shiftGrid moves every beat and keeps positions', () => {
  const b = driftGrid(20);
  const before = frozenCopy(b);
  const r = shiftGrid(b, -0.042);
  assert.deepEqual(b, before, 'input untouched');
  r.beats.forEach((x, i) => {
    assert.ok(Math.abs(x.t - (b[i].t - 0.042)) < 1e-12);
    assert.equal(x.downbeat, b[i].downbeat);
  });
  assert.equal(r.mapPos(3.75), 3.75);
  assert.deepEqual(r.warnings, []);
  assertValidGrid(r.beats);
});

test('doubleTempo inserts midpoints; mapPos = 2p keeps every moment exactly', () => {
  const b = driftGrid(30);
  const before = frozenCopy(b);
  const r = doubleTempo(b);
  assert.deepEqual(b, before);
  assert.equal(r.beats.length, 2 * b.length - 1);
  for (let i = 0; i < b.length; i++) {
    assert.equal(r.beats[2 * i].t, b[i].t);
    assert.equal(r.beats[2 * i].downbeat, b[i].downbeat, 'downbeats keep their beats');
    if (i + 1 < b.length) assert.equal(r.beats[2 * i + 1].downbeat, false);
  }
  const g0 = new BeatGrid(b), g1 = new BeatGrid(r.beats);
  for (const p of [-2.3, -0.5, 0, 0.25, 1.75, 7.333, 14.5, 28.9, 29, 31.25]) {
    assert.equal(r.mapPos(p), 2 * p);
    assert.ok(Math.abs(g0.timeAt(p) - g1.timeAt(r.mapPos(p))) < 1e-9, `p=${p}`);
  }
});

test('halveTempo keeps every other beat from an even downbeat phase', () => {
  const b = grid(17);
  const r = halveTempo(b);
  assert.equal(r.phase, 0);
  assert.equal(r.beats.length, 9);
  assert.deepEqual(r.beats.map((x) => x.t), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(flags(r.beats), '101010101', '4/4 becomes bars of 2');
  for (const p of [0, 2, 4, 7, 16]) assert.equal(r.mapPos(p), p / 2);
  const g0 = new BeatGrid(b), g1 = new BeatGrid(r.beats);
  for (let i = 0; i < b.length; i += 2) assert.equal(g1.timeAt(r.mapPos(i)), g0.timeAt(i));
});

test('halveTempo from an odd downbeat phase maps (p − 1)/2, not p/2', () => {
  const b = grid(14, { d0: 1 }); // pickup beat, first downbeat on index 1
  const r = halveTempo(b);
  assert.equal(r.phase, 1);
  assert.deepEqual(r.beats.map((x) => x.t), [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5]);
  assert.ok(r.beats[0].downbeat, 'the first downbeat survives');
  assert.equal(r.mapPos(1), 0);
  assert.equal(r.mapPos(5), 2);
  assert.equal(r.mapPos(0), -0.5); // the pickup stays before beat 0
  const g0 = new BeatGrid(b), g1 = new BeatGrid(r.beats);
  for (const p of [0, 1, 3, 5.5, 9, 13]) assert.ok(Math.abs(g1.timeAt(r.mapPos(p)) - g0.timeAt(p)) < 1e-12, `p=${p}`);
});

test('halveTempo on an odd meter keeps the downbeats that land on kept beats', () => {
  const b = grid(19, { meter: 3 }); // downbeats 0 3 6 9 12 15 18
  const r = halveTempo(b);
  // Kept beats 0 2 4 … 18: old downbeats 0, 6, 12, 18 survive -> new 0, 3, 6, 9.
  assert.equal(flags(r.beats), '1001001001');
  assert.equal(inferMeter(r.beats), 3);
});

test('halveTempo keeps every bar of a 4/4 song with one 3/4 bar (review #2)', () => {
  const b = flagged(28, [0, 4, 8, 11, 15, 19, 23]);
  const r = halveTempo(b);
  const g0 = new BeatGrid(b), g1 = new BeatGrid(r.beats);
  assert.equal(g1.bars().filter((x) => !x.pickup).length, g0.bars().filter((x) => !x.pickup).length, 'bar count preserved');
  assert.deepEqual(r.rephasedAt, [11]);
  // Every downbeat keeps its exact time.
  const oldDownT = downs(b).map((i) => b[i].t);
  assert.deepEqual(downs(r.beats).map((i) => r.beats[i].t), oldDownT);
  // The 3/4 bar keeps its length: two slow beats, the second one short.
  assert.deepEqual(r.beats.slice(4, 8).map((x) => x.t), [4, 5, 5.5, 6.5]);
  // Kept beats keep their time through mapPos; the map is monotonic.
  for (let i = 0; i < b.length; i++) {
    const q = r.mapPos(i);
    if (Number.isInteger(q)) assert.equal(g1.timeAt(q), b[i].t, `old beat ${i}`);
  }
  for (let p = -2; p < 30; p += 0.25) assert.ok(r.mapPos(p + 0.25) > r.mapPos(p));
  assert.equal(r.mapPos(11), 6);
  assert.equal(r.mapPos(10.5), 5.5, 'slope 1 across the one-beat interval');
  assert.equal(r.mapPos(13), 7);
  // Halve then double keeps every downbeat time (indices cannot round-trip:
  // the 3/4 bar gains a midpoint).
  const d = doubleTempo(r.beats);
  assert.deepEqual(downs(d.beats).map((i) => d.beats[i].t), oldDownT);
});

test('halveTempo of a doubled 4/4 with a 7/8 bar keeps every later downbeat (review #2)', () => {
  // Eighth-note "beats": bars of 8 with one bar of 7 at 16.
  const b = flagged(56, [0, 8, 16, 23, 31, 39, 47], 0.25);
  const r = halveTempo(b);
  assert.deepEqual(downs(r.beats), [0, 4, 8, 12, 16, 20, 24]);
  assert.deepEqual(new BeatGrid(r.beats).bars().map((x) => x.meter), [4, 4, 4, 4, 4, 4, 4]);
  assert.deepEqual(downs(r.beats).map((i) => r.beats[i].t), [0, 8, 16, 23, 31, 39, 47].map((i) => i * 0.25));
});

test('halveTempo: in an odd meter only regular bars merge; an irregular bar re-phases', () => {
  // 3/4 with one 5/4 bar at 6: regular pairs merge, the 5/4 bar keeps its downbeat.
  const b = flagged(24, [0, 3, 6, 11, 14, 17, 20]);
  const r = halveTempo(b);
  assert.deepEqual(r.mergedAt, [3, 14, 20]);
  assert.deepEqual(r.rephasedAt, [11]);
  assert.deepEqual(downs(r.beats).map((i) => r.beats[i].t), [0, 6, 11, 17].map((i) => i * 0.5));
  for (let p = -1; p < 25; p += 0.5) assert.ok(r.mapPos(p + 0.5) > r.mapPos(p));
});

test('halveTempo refuses a grid too short to keep two beats', () => {
  const b = grid(2);
  const r = halveTempo(b);
  assert.equal(r.beats.length, 2);
  assert.equal(r.warnings.length, 1);
  assert.equal(r.mapPos(1), 1);
});

test('inferMeter is the most common downbeat spacing', () => {
  assert.equal(inferMeter(grid(40)), 4);
  assert.equal(inferMeter(grid(40, { meter: 3 })), 3);
  // A 2/4 bar slipped into 4/4.
  const b = grid(30);
  for (const x of b) x.downbeat = false;
  for (const i of [0, 4, 8, 10, 14, 18, 22]) b[i].downbeat = true;
  assert.equal(inferMeter(b), 4);
  assert.equal(inferMeter(grid(10).map((x) => ({ ...x, downbeat: false }))), 4);
  // Tie between 3 and 5: nearest 4, then the smaller.
  const t = grid(12).map((x) => ({ ...x, downbeat: false }));
  for (const i of [0, 3, 8]) t[i].downbeat = true;
  assert.equal(inferMeter(t), 3);
});

test('setDownbeat re-flags every meter beats through the index', () => {
  const b = grid(12);
  const r = setDownbeat(b, 2, 3);
  assert.equal(flags(r.beats), '001001001001');
  assert.deepEqual(r.range, [0, 12], 'a uniform grid is one run');
  assert.equal(r.mapPos(5.5), 5.5);
  assert.equal(r.meter, 3);
  assert.deepEqual(b.map((x) => x.downbeat), grid(12).map((x) => x.downbeat), 'input untouched');
  // Default meter is inferred (4 here).
  assert.equal(flags(setDownbeat(b, 1).beats), '010001000100');
  // Out of range index: clamped with a warning, never thrown.
  const bad = setDownbeat(b, 99, 4);
  assert.equal(bad.warnings.length, 1);
  assert.equal(bad.beats[11].downbeat, true);
  assertValidGrid(bad.beats);
});

test('setDownbeat leaves the bars before an irregular bar alone (review #6)', () => {
  // A 2/4 bar at 8 in 4/4; the user says beat 19 (not 18) is a downbeat.
  const b = flagged(26, [0, 4, 8, 10, 14, 18, 22]);
  const r = setDownbeat(b, 19);
  assert.equal(r.meter, 4);
  assert.deepEqual(downs(r.beats), [0, 4, 8, 11, 15, 19, 23], 'the irregular bar absorbs the change');
  assert.deepEqual(r.range, [10, 26]);
  for (let i = 0; i < 26; i++) assert.equal(r.beats[i].t, b[i].t);
  // The old whole-grid behaviour is still available.
  assert.deepEqual(downs(setDownbeat(b, 19, 4, { scope: 'all' }).beats), [3, 7, 11, 15, 19, 23]);
  // A correction before the irregular bar leaves it and the bars after it
  // alone; the bar ending at the irregular bar's downbeat absorbs the change.
  const early = setDownbeat(b, 1);
  assert.deepEqual(downs(early.beats), [1, 5, 8, 10, 14, 18, 22]);
  assert.deepEqual(early.range, [0, 8]);
});

test('setDownbeat extends into a pickup and a flagless tail', () => {
  // Bars start late (first downbeat at 9) and stop early (nothing after 17).
  const b = flagged(30, [9, 13, 17]);
  const r = setDownbeat(b, 13);
  assert.deepEqual(r.range, [0, 30]);
  assert.deepEqual(downs(r.beats), [1, 5, 9, 13, 17, 21, 25, 29]);
  // No downbeat information at all: the whole grid is one run.
  assert.deepEqual(downs(setDownbeat(flagged(10, []), 2, 4).beats), [2, 6]);
});

test('dragBeat linear mode with no pins re-interpolates against the grid ends', () => {
  const b = grid(11);
  const pins = new Set();
  const r = dragBeat(b, 5, 2.7, pins, { mode: 'linear' });
  assert.equal(pins.size, 0, 'input set untouched');
  assert.deepEqual([...r.pinned], [5]);
  assert.equal(r.beats[0].t, 0, 'first beat is a fixed anchor');
  assert.equal(r.beats[10].t, 5, 'last beat is a fixed anchor');
  assert.equal(r.beats[5].t, 2.7);
  for (let j = 1; j < 5; j++) assert.ok(Math.abs(r.beats[j].t - (2.7 * j) / 5) < 1e-12);
  for (let j = 6; j < 10; j++) assert.ok(Math.abs(r.beats[j].t - (2.7 + ((5 - 2.7) * (j - 5)) / 5)) < 1e-12);
  assert.equal(r.mapPos(4.5), 4.5);
  assertValidGrid(r.beats);
});

test('dragBeat linear mode only touches beats between the nearest pins', () => {
  const b = driftGrid(30);
  const r1 = dragBeat(b, 10, b[10].t + 0.05, new Set([4, 20]), { mode: 'linear' });
  for (let j = 0; j <= 4; j++) assert.equal(r1.beats[j].t, b[j].t);
  for (let j = 20; j < 30; j++) assert.equal(r1.beats[j].t, b[j].t);
  // Linear in index between pin 4 and the dragged beat.
  for (let j = 5; j < 10; j++) {
    const want = b[4].t + ((r1.beats[10].t - b[4].t) * (j - 4)) / 6;
    assert.ok(Math.abs(r1.beats[j].t - want) < 1e-12);
  }
  // A second drag uses the first as a pin.
  const r2 = dragBeat(r1.beats, 15, r1.beats[15].t - 0.03, r1.pinned, { mode: 'linear' });
  assert.deepEqual([...r2.pinned].sort((x, y) => x - y), [4, 10, 15, 20]);
  for (let j = 0; j <= 10; j++) assert.equal(r2.beats[j].t, r1.beats[j].t);
  for (let j = 20; j < 30; j++) assert.equal(r2.beats[j].t, b[j].t);
  assertValidGrid(r2.beats);
});

test('dragBeat clamps instead of crossing a pin, and handles the grid ends', () => {
  const b = grid(11);
  const r = dragBeat(b, 5, 9, new Set([7]));
  assert.equal(r.warnings.length, 1);
  assert.ok(Math.abs(r.beats[5].t - (3.5 - 2 * MIN_BEAT_GAP_S)) < 1e-12);
  assertValidGrid(r.beats);

  const first = dragBeat(b, 0, -0.2, new Set());
  assert.equal(first.beats[0].t, -0.2);
  assert.equal(first.beats[10].t, 5);
  assertValidGrid(first.beats);

  const last = dragBeat(b, 10, 5.4, new Set([3]));
  assert.equal(last.beats[10].t, 5.4);
  for (let j = 0; j <= 3; j++) assert.equal(last.beats[j].t, b[j].t);
  assertValidGrid(last.beats);

  const tooFar = dragBeat(b, 0, 99, new Set());
  assertValidGrid(tooFar.beats);
  // The clamp warning; the default taper may add its straight-line fallback.
  assert.match(tooFar.warnings[0], /clamped/);

  const outside = dragBeat(b, 40, 1, new Set());
  assert.equal(outside.warnings.length, 1);
  assert.deepEqual(outside.beats, b);
});

test('dragBeat ramp mode keeps the analysed drift between pins', () => {
  const b = driftGrid(30);
  const r = dragBeat(b, 10, b[10].t + 0.04, new Set([4, 20]), { mode: 'ramp' });
  assert.deepEqual(r.warnings, []);
  for (let j = 5; j < 10; j++) assert.ok(Math.abs(r.beats[j].t - (b[j].t + (0.04 * (j - 4)) / 6)) < 1e-12);
  for (let j = 11; j < 20; j++) assert.ok(Math.abs(r.beats[j].t - (b[j].t + (0.04 * (20 - j)) / 10)) < 1e-12);
  assertValidGrid(r.beats);
});

test('fitTaps survives a missed tap, a doubled tap and a stray tap', () => {
  const taps = [1.0, 1.5, 2.0, /* missed 2.5 */ 3.0, 3.5, 3.52, 4.0, 4.5, 4.77, 5.0, 5.5];
  const f = fitTaps(taps);
  assert.ok(Math.abs(f.period - 0.5) < 1e-9);
  assert.ok(Math.abs(f.phase - 1.0) < 1e-9);
  assert.equal(f.used.length, 9);
  assert.ok(f.dropped >= 2);
  assert.equal(fitTaps([1]), null);
  assert.equal(fitTaps([1, 9]), null, 'one interval of 8 s is not a beat');
});

test('replaceRegion: taps near the old tempo keep the beat count (mapPos identity)', () => {
  const b = grid(40);
  const rnd = lcg(3);
  const taps = [];
  for (let k = 10; k <= 20; k++) taps.push(k * 0.5 + 0.03 + rnd() * 0.016);
  const r = replaceRegion(b, 5, 10, taps);
  assert.equal(r.mode, 'keep');
  assert.equal(r.beats.length, 40);
  for (let i = 0; i < 10; i++) assert.equal(r.beats[i].t, b[i].t);
  for (let i = 21; i < 40; i++) assert.equal(r.beats[i].t, b[i].t);
  for (let i = 10; i <= 20; i++) {
    assert.ok(Math.abs(r.beats[i].t - (b[i].t + 0.03)) < 0.008, `beat ${i}: ${r.beats[i].t}`);
    assert.equal(r.beats[i].downbeat, b[i].downbeat);
  }
  // Region beats are on one straight line (period and phase from least squares).
  const d = r.beats[11].t - r.beats[10].t;
  for (let i = 11; i <= 20; i++) assert.ok(Math.abs(r.beats[i].t - r.beats[i - 1].t - d) < 1e-9);
  assert.equal(r.mapPos(12.25), 12.25);
  assert.ok(r.fit.anchorConfidence > 0, 'BeatAnchor judged the taps metrical');
  assert.equal(r.fit.anchorLevel, 1);
  assertValidGrid(r.beats);
});

test('replaceRegion: a different tempo re-indexes with a piecewise-linear, time-exact map', () => {
  const b = grid(40);
  const taps = [];
  for (let k = 0; k <= 12; k++) taps.push(5 + 0.4 * k);
  const r = replaceRegion(b, 5, 10, taps);
  assert.equal(r.mode, 'reindex');
  // The old region (beats 10..20, 5.0 … 10.0) leaves a hole between beat 9
  // (4.5) and beat 21 (10.5). The fitted line fills it with every beat at
  // least half a period clear of both: 5.0 … 10.2, 14 beats (+3).
  assert.equal(r.beats.length, 43);
  for (let i = 0; i < 10; i++) assert.equal(r.beats[i].t, b[i].t);
  for (let q = 0; q < 14; q++) assert.ok(Math.abs(r.beats[10 + q].t - (5 + 0.4 * q)) < 1e-9);
  for (let i = 21; i < 40; i++) assert.equal(r.beats[i + 3].t, b[i].t);
  // No edge interval outside [0.5, 1.5] fitted periods.
  for (const d of intervalsOf(r.beats)) assert.ok(d >= 0.2 - 1e-9 && d <= 0.6 + 1e-9, `interval ${d}`);
  // Exact offsets on the unchanged beats.
  assert.equal(r.mapPos(3.5), 3.5);
  assert.equal(r.mapPos(9), 9);
  assert.equal(r.mapPos(21), 24);
  assert.equal(r.mapPos(30.25), 33.25);
  // Inside the region the map keeps time, so it is not one straight line in
  // index: old beat 12 (6.0 s) lands on new position 12.5 (5 + 0.4 × 2.5).
  assert.ok(Math.abs(r.mapPos(12) - 12.5) < 1e-12);
  assert.ok(Math.abs(r.mapPos(20.125) - (10 + (10.0625 - 5) / 0.4)) < 1e-9);
  for (let p = -3; p < 45; p += 0.37) assert.ok(r.mapPos(p + 0.37) > r.mapPos(p), 'monotonic');
  // Every placement, inside the region or not, keeps the moment it sounds at.
  const g0 = new BeatGrid(b), g1 = new BeatGrid(r.beats);
  for (let p = -2; p < 42; p += 0.125) {
    assert.ok(Math.abs(g1.timeAt(r.mapPos(p)) - g0.timeAt(p)) < 1e-9, `p=${p}`);
  }
  // Downbeats in the region continue the bar count from beat 8.
  assert.deepEqual([10, 11, 12, 13, 14, 15, 16].map((q) => r.beats[q].downbeat), [false, false, true, false, false, false, true]);
  assert.ok(r.warnings.some((w) => /re-indexed/.test(w)));
  assertValidGrid(r.beats);
});

test('replaceRegion at the start of the grid (no beat before the region)', () => {
  const b = grid(20, { t0: 0.5 });
  const taps = [];
  for (let k = 0; k < 8; k++) taps.push(0.2 + 0.6 * k);
  const r = replaceRegion(b, 0, 4, taps);
  assert.equal(r.mode, 'reindex');
  assert.ok(Math.abs(r.beats[0].t - 0.2) < 1e-9);
  assertValidGrid(r.beats);
  // Beats after the region keep their times; their positions shift by the count change.
  const delta = r.beats.length - b.length;
  const g0 = new BeatGrid(b), g1 = new BeatGrid(r.beats);
  for (const p of [9, 12.5, 19]) {
    assert.equal(r.mapPos(p), p + delta);
    assert.ok(Math.abs(g1.timeAt(r.mapPos(p)) - g0.timeAt(p)) < 1e-9);
  }
});

test('replaceRegion re-indexes a long region whose slow taps hold fewer beats', () => {
  const b = grid(40);
  // 12% slow taps over 21 beats: the old span measures 18 fitted periods, not
  // 20, so the count follows the taps (19 beats) instead of overrunning beat 31.
  const taps = [];
  for (let k = 0; k <= 18; k++) taps.push(5 + 0.56 * k);
  const r = replaceRegion(b, 5, 15, taps);
  assert.equal(r.mode, 'reindex');
  assert.ok(r.warnings.some((w) => /the taps fit 19 beats where the grid had 21/.test(w)), r.warnings.join('|'));
  assert.equal(r.beats.length, 38);
  for (const d of intervalsOf(r.beats)) assert.ok(d >= 0.28 - 1e-9 && d <= 0.84 + 1e-9, `interval ${d}`);
  assertValidGrid(r.beats);
});

// Taps every `ratio` × 0.5 s from beat 10 (shifted by `off` of a beat), over
// the m old beats 10 .. 10+m−1 of a 0.5 s grid of 60 beats.
function tapRegion(m, ratio, off = 0) {
  const b = grid(60);
  const t0 = b[10].t - 0.01, t1 = b[10 + m - 1].t + 0.01;
  const taps = [];
  for (let t = b[10].t + off * 0.5; t <= t1 + 1e-9; t += 0.5 * ratio) taps.push(t);
  return { b, t0, t1, taps, r: replaceRegion(b, t0, t1, taps) };
}

test('replaceRegion: taps 10% fast over 20 beats re-index instead of leaving gaps (review #1)', () => {
  for (const ratio of [0.9, 0.87]) {
    const { b, taps, r } = tapRegion(20, ratio);
    const period = 0.5 * ratio;
    assert.equal(r.mode, 'reindex', `ratio ${ratio}`);
    assert.ok(r.warnings.some((w) => /where the grid had 20; re-indexed/.test(w)), r.warnings.join('|'));
    // Every tap, the first and the last included, is a beat of the new grid.
    for (const t of taps) assert.ok(r.beats.some((x) => Math.abs(x.t - t) < 1e-6), `tap ${t}`);
    // No interval exceeds 1.5 fitted periods (it was 0.95 s and 1.3 s).
    for (const d of intervalsOf(r.beats)) assert.ok(d <= 1.5 * period + 1e-9 && d >= 0.5 * period - 1e-9, `ratio ${ratio}: interval ${d}`);
    // Placements keep their time everywhere.
    const g0 = new BeatGrid(b), g1 = new BeatGrid(r.beats);
    for (let p = 0; p < 59; p += 0.25) assert.ok(Math.abs(g1.timeAt(r.mapPos(p)) - g0.timeAt(p)) < 1e-9);
    assertValidGrid(r.beats);
  }
  // The mirror case (10% slow) behaves the same way, by count.
  const slow = tapRegion(20, 1.1).r;
  assert.equal(slow.mode, 'reindex');
  assert.ok(slow.warnings.some((w) => /the taps fit 18 beats where the grid had 20/.test(w)));
  for (const d of intervalsOf(slow.beats)) assert.ok(d <= 1.5 * 0.55 + 1e-9, `interval ${d}`);
});

test('replaceRegion: a short region within 15% keeps its count when the grid stays sane', () => {
  // 5 beats tapped 12% slow: the fill between the neighbours holds only 4,
  // but the old span still measures 4 fitted periods and neither edge
  // collides or gapes, so the contract's keep applies.
  const { b, r } = tapRegion(5, 1.12);
  const period = 0.56;
  assert.equal(r.mode, 'keep');
  assert.equal(r.beats.length, 60);
  assert.ok(r.warnings.some((w) => /the taps fit 4 beats here; kept the old count of 5/.test(w)), r.warnings.join('|'));
  for (let i = 10; i < 15; i++) assert.ok(Math.abs(r.beats[i].t - (5 + period * (i - 10))) < 1e-9);
  for (const d of intervalsOf(r.beats)) assert.ok(d >= 0.35 * 0.5 && d <= 1.5 * period + 1e-9, `interval ${d}`);
  assert.equal(r.mapPos(12.5), 12.5);
  for (let i = 0; i < 10; i++) assert.equal(r.beats[i].t, b[i].t);
  // 5 beats tapped 10% fast: keeping 5 would leave a 0.7 s edge, 1.56 fitted
  // periods, so the region re-indexes (review: gap guard on the fitted period).
  const fast = tapRegion(5, 0.9).r;
  assert.equal(fast.mode, 'reindex');
  assert.ok(fast.warnings.some((w) => /leave a gap/.test(w)), fast.warnings.join('|'));
  for (const d of intervalsOf(fast.beats)) assert.ok(d <= 1.5 * 0.45 + 1e-9, `interval ${d}`);
  // The fill itself holds the old count: a plain keep with no warning.
  const plain = tapRegion(4, 0.92).r;
  assert.equal(plain.mode, 'keep');
  assert.deepEqual(plain.warnings, []);
});

test('replaceRegion: the collision and gap guards each re-index with their own reason', () => {
  const gap = tapRegion(5, 0.9, -0.2).r;
  assert.equal(gap.mode, 'reindex');
  assert.ok(gap.warnings.some((w) => /leave a gap/.test(w)), gap.warnings.join('|'));
  for (const d of intervalsOf(gap.beats)) assert.ok(d >= 0.5 * 0.45 - 1e-9 && d <= 1.5 * 0.45 + 1e-9, `interval ${d}`);
  const col = tapRegion(3, 1.11, 0.45).r;
  assert.equal(col.mode, 'reindex');
  assert.ok(col.warnings.some((w) => /collide/.test(w)), col.warnings.join('|'));
  for (const d of intervalsOf(col.beats)) assert.ok(d >= 0.5 * 0.555 - 1e-9 && d <= 1.5 * 0.555 + 1e-9, `interval ${d}`);
  assertValidGrid(gap.beats);
  assertValidGrid(col.beats);
});

test('replaceRegion: a phase error in the old region is fixed in place (count kept, indices stay)', () => {
  // The analysis put beats 10..17 0.3 s late; the beats around them are right.
  const b = grid(40);
  for (let i = 10; i < 18; i++) b[i].t += 0.3;
  const taps = [];
  for (let k = 10; k < 18; k++) taps.push(k * 0.5 + (k % 2 ? 0.004 : -0.004));
  const r = replaceRegion(b, 4.9, 8.9, taps);
  assert.equal(r.mode, 'keep');
  for (let i = 0; i < 40; i++) assert.ok(Math.abs(r.beats[i].t - i * 0.5) < 0.006, `beat ${i}: ${r.beats[i].t}`);
  assert.equal(r.mapPos(13.5), 13.5);
});

test('replaceRegion: mapPos is total and monotonic over all real positions', () => {
  const rnd = lcg(5);
  for (let trial = 0; trial < 200; trial++) {
    const b = driftGrid(40);
    const t0 = (rnd() + 0.5) * 30 - 3, t1 = t0 + 0.5 + (rnd() + 0.5) * 10;
    const period = 0.3 + (rnd() + 0.5) * 0.7;
    const taps = [];
    for (let t = t0 + rnd() * 0.3; t < t1; t += period) taps.push(t + rnd() * 0.02);
    const r = replaceRegion(b, t0, t1, taps);
    assertValidGrid(r.beats);
    let prev = -Infinity;
    for (const p of [-1e6, -500, -3.3, -1, -0.25, 0, 0.5]) {
      const q = r.mapPos(p);
      assert.ok(Number.isFinite(q) && q > prev, `trial ${trial} p=${p}`);
      prev = q;
    }
    for (let p = 0.75; p < 45; p += 0.25) {
      const q = r.mapPos(p);
      assert.ok(Number.isFinite(q) && q > prev, `trial ${trial} p=${p}`);
      prev = q;
    }
    for (const p of [100, 1e4, 1e6]) {
      const q = r.mapPos(p);
      assert.ok(Number.isFinite(q) && q > prev, `trial ${trial} p=${p}`);
      prev = q;
    }
  }
});

test('fitTaps links runs across a long pause with a period pooled inside the runs (review #3)', () => {
  // The true grid is 0.51 s; taps on beats 0..7 and 38..45 with ±6 ms
  // alternating jitter. Rounding the 31-beat pause by the median interval
  // lost a beat (k = 37, period 0.5236).
  const p = 0.51;
  const ks = [0, 1, 2, 3, 4, 5, 6, 7, 38, 39, 40, 41, 42, 43, 44, 45];
  const taps = ks.map((k, i) => 1 + k * p + (i % 2 ? 0.006 : -0.006));
  const f = fitTaps(taps);
  assert.equal(f.k[8] - f.k[0], 38);
  assert.ok(Math.abs(f.period - p) < 0.001, `period ${f.period}`);
  assert.equal(f.runs, 2);
  assert.equal(f.longestPauseBeats, 31);
  // replaceRegion over beats 0..45 of the already-correct grid keeps it.
  const beats = Array.from({ length: 80 }, (_, i) => ({ t: 1 + i * p, downbeat: i % 4 === 0 }));
  const r = replaceRegion(beats, beats[0].t - 0.05, beats[45].t + 0.05, taps);
  assert.equal(r.mode, 'keep');
  assert.equal(r.beats.length, 80);
  for (let i = 0; i < 80; i++) assert.ok(Math.abs(r.beats[i].t - beats[i].t) < 0.01, `beat ${i}`);
  assert.ok(LONG_PAUSE_BEATS < 31);
  assert.ok(r.warnings.some((w) => /pause for 31 beats/.test(w)), r.warnings.join('|'));
});

test('fitTaps: random jitter across pauses never loses a beat (500 seeds per case)', () => {
  const P = 0.756; // Hyrule Castle's beat
  let s = 12345;
  const uni = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const gauss = () => Math.sqrt(-2 * Math.log(uni() + 1e-12)) * Math.cos(2 * Math.PI * uni());
  for (const [gap, sd] of [[16, 0.015], [24, 0.015], [16, 0.025], [40, 0.02]]) {
    let wrong = 0;
    for (let seed = 0; seed < 500; seed++) {
      const ks = [];
      for (let k = 0; k < 8; k++) ks.push(k);
      for (let k = 8 + gap; k < 16 + gap; k++) ks.push(k);
      const f = fitTaps(ks.map((k) => 10 + k * P + gauss() * sd));
      if (!f || f.k[f.k.length - 1] - f.k[0] !== ks[ks.length - 1] - ks[0]) wrong++;
    }
    assert.equal(wrong, 0, `gap ${gap} beats at ${sd * 1000} ms: ${wrong}/500 wrong`);
  }
});

test('replaceRegion with too few taps changes nothing and warns', () => {
  const b = grid(20);
  for (const taps of [[], [3.0], [3.0, 3.01]]) {
    const r = replaceRegion(b, 2, 6, taps);
    assert.equal(r.mode, 'none');
    assert.deepEqual(r.beats, b);
    assert.equal(r.mapPos(4.5), 4.5);
    assert.equal(r.warnings.length, 1);
  }
});

test('replaceRegion on a drifting grid stays a valid, monotonic grid for random taps', () => {
  const b = driftGrid(80);
  const rnd = lcg(11);
  for (let trial = 0; trial < 60; trial++) {
    const t0 = 2 + (rnd() + 0.5) * 30;
    const t1 = t0 + 1 + (rnd() + 0.5) * 8;
    const period = 0.35 + (rnd() + 0.5) * 0.5;
    const taps = [];
    for (let t = t0 + rnd() * 0.2; t < t1; t += period) taps.push(t + rnd() * 0.03);
    const r = replaceRegion(b, t0, t1, taps);
    assertValidGrid(r.beats);
    for (let p = -1; p < 80; p += 0.5) assert.ok(r.mapPos(p + 0.5) > r.mapPos(p));
  }
});
