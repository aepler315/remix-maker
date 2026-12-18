import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BeatGrid, canonicalPos } from '../../src/core/grid.js';
import {
  timeToX, xToTime, minSpanFor, zoomAbout, clampToBounds, viewBounds, wholeRange, lowerBound, upperBound,
  visibleBeats, labelStride, subLineRange, nearestBeat, nearestSubdivision, layoutChips, niceTimeStep,
  formatTick, approach, wheelPixels, wheelZoomFactor, easeOut, lerpRange, crispX, crispWidth,
  subStride, majorGap, isMajorSub, layoutRows, MAX_PX_PER_SAMPLE, WHEEL_ZOOM_K, MIN_SUB_PX,
} from '../../src/ui/canvas/timelineMath.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SONG = path.join(ROOT, 'fixtures/hyrule_castle.song.json');

const beatsOf = (times, down = () => false) => times.map((t, i) => ({ t, downbeat: down(i) }));
const uniform = (n, p = 0.5, t0 = 0, meter = 4) => beatsOf(Array.from({ length: n }, (_, i) => t0 + i * p), (i) => i % meter === 0);

/** A plain mapping object like the view: range [t0, t1) over w px on a grid. */
function mapping(grid, t0, t1, w) {
  return {
    xToPos: (x) => grid.posAt(xToTime(x, t0, t1, w)),
    posToX: (p) => timeToX(grid.timeAt(p), t0, t1, w),
  };
}

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (tol ${tol})`);

test('timeToX and xToTime are inverses at every zoom, including negative times', () => {
  for (const [t0, t1] of [[0, 248.79], [-0.567, 0.97], [100, 100.0045], [240, 260], [-3, -1]]) {
    for (const w of [1366, 1920, 3840]) {
      for (let k = 0; k <= 50; k++) {
        const x = (k / 50) * w;
        near(timeToX(xToTime(x, t0, t1, w), t0, t1, w), x, 1e-6 * w, `x round trip ${t0}..${t1}`);
      }
      assert.equal(timeToX(t0, t0, t1, w), 0);
      near(timeToX(t1, t0, t1, w), w, 1e-9 * w, 'right edge');
    }
  }
});

test('beat mapping round-trips through a drifting grid, before beat 0 and after the last beat', () => {
  // Tempo drift: periods grow from 0.5 s to about 0.6 s.
  const times = [];
  let t = 0.2;
  for (let i = 0; i < 200; i++) { times.push(t); t += 0.5 + i * 0.0005; }
  const grid = new BeatGrid(beatsOf(times, (i) => i % 4 === 0));
  const w = 1920;
  for (const [t0, t1] of [[0, t], [-1, 2], [50, 51], [t - 3, t + 2], [30, 30.004]]) {
    const m = mapping(grid, t0, t1, w);
    for (let k = 0; k <= 64; k++) {
      const x = (k / 64) * w;
      near(m.posToX(m.xToPos(x)), x, 1e-6, `x→pos→x on ${t0}..${t1}`);
    }
  }
  const m = mapping(grid, -1, t + 2, w);
  for (const p of [-1.5, -0.25, 0, 0.5, 13.75, 100 + 1 / 3, 198.9, 199, 200.5]) {
    near(m.xToPos(m.posToX(p)), p, 1e-9, `pos→x→pos ${p}`);
  }
});

test('minSpanFor reaches the sample line with room to spare', () => {
  const s = minSpanFor(1920, 44100);
  near(s, 1920 / MAX_PX_PER_SAMPLE / 44100, 1e-15, 'formula');
  assert.ok((s * 44100) / 1920 < 2, 'min span is below Peaks.draw\'s sample-line threshold (spp < 2)');
  near((s * 44100) / 1920, 0.1, 1e-12, 'spp 0.1 at the deepest zoom');
  assert.ok(minSpanFor(0, 44100) > 0, 'zero width is safe');
  assert.ok(minSpanFor(100, 0) > 0, 'zero sample rate falls back');
});

test('zoomAbout keeps the anchor fixed and clamps the span', () => {
  const w = 1000;
  const r = zoomAbout(10, 20, 0.5, 13, 0.001, 100);
  near(r.t1 - r.t0, 5, 1e-12, 'span halves');
  near(xToTime(300, r.t0, r.t1, w), 13, 1e-12, 'anchor at 30% stays at 30%');
  const r2 = zoomAbout(10, 20, 1e-9, 15, 0.25, 100);
  near(r2.t1 - r2.t0, 0.25, 1e-12, 'min span');
  near((15 - r2.t0) / 0.25, 0.5, 1e-12, 'anchor fraction kept at min span');
  const r3 = zoomAbout(10, 20, 1e6, 12, 0.25, 40);
  near(r3.t1 - r3.t0, 40, 1e-12, 'max span');
  // Repeated wheel steps compose: in then out returns to the start.
  let a = { t0: 10, t1: 20 };
  for (let i = 0; i < 20; i++) a = zoomAbout(a.t0, a.t1, wheelZoomFactor(-100), 17.3, 0, Infinity);
  for (let i = 0; i < 20; i++) a = zoomAbout(a.t0, a.t1, wheelZoomFactor(100), 17.3, 0, Infinity);
  near(a.t0, 10, 1e-9, 'in/out t0'); near(a.t1, 20, 1e-9, 'in/out t1');
});

test('clampToBounds shifts without rescaling and centers an oversize span', () => {
  assert.deepEqual(clampToBounds(-5, 5, 0, 100), { t0: 0, t1: 10 });
  assert.deepEqual(clampToBounds(95, 105, 0, 100), { t0: 90, t1: 100 });
  assert.deepEqual(clampToBounds(20, 30, 0, 100), { t0: 20, t1: 30 });
  assert.deepEqual(clampToBounds(-50, 150, 0, 100), { t0: -50, t1: 150 });
  assert.deepEqual(clampToBounds(0, 300, 0, 100), { t0: -100, t1: 200 });
});

test('viewBounds and wholeRange cover the song and one beat either side', () => {
  const grid = new BeatGrid(uniform(9, 0.5, 0.25));
  const b = viewBounds(4.5, grid);
  assert.ok(b.lo < grid.timeAt(-1) && b.hi > grid.timeAt(grid.lastPos + 1), 'pickup beats inside');
  assert.ok(b.lo < 0 && b.hi > 4.5);
  assert.deepEqual(wholeRange(4.5, grid), { t0: 0, t1: 4.5 });
  assert.deepEqual(wholeRange(3, grid), { t0: 0, t1: 4.25 }, 'grid past the audio');
  assert.deepEqual(wholeRange(0, null), { t0: 0, t1: 1 }, 'nothing loaded');
  const early = new BeatGrid(uniform(4, 0.5, -0.5));
  assert.equal(wholeRange(10, early).t0, -0.5, 'beat 0 before the audio starts');
});

test('lowerBound / upperBound on typed arrays', () => {
  const a = Float64Array.from([0, 1, 1, 2, 5]);
  assert.equal(lowerBound(a, 1), 1);
  assert.equal(upperBound(a, 1), 3);
  assert.equal(lowerBound(a, -1), 0);
  assert.equal(lowerBound(a, 9), 5);
  assert.equal(upperBound(a, 5), 5);
  assert.equal(lowerBound(a, 1.5), 3);
});

test('visibleBeats returns only real beats inside the range', () => {
  const grid = new BeatGrid(uniform(10, 0.5, 1));
  assert.deepEqual(visibleBeats(grid.times, 0, 100), { first: 0, last: 9 });
  assert.deepEqual(visibleBeats(grid.times, 1.6, 2.9), { first: 2, last: 3 });
  assert.deepEqual(visibleBeats(grid.times, 2, 2.5), { first: 2, last: 3 }, 'closed at both ends');
  const none = visibleBeats(grid.times, 1.6, 1.9);
  assert.ok(none.first > none.last, 'inside one beat: empty');
  const before = visibleBeats(grid.times, -5, 0.5);
  assert.ok(before.first > before.last, 'before beat 0: no extrapolated lines');
  const after = visibleBeats(grid.times, 6, 9);
  assert.ok(after.first > after.last, 'after the last beat: none');
});

test('labelStride is the smallest power of two that clears minPx', () => {
  assert.equal(labelStride(40, 34), 1);
  assert.equal(labelStride(17, 34), 2);
  assert.equal(labelStride(16.9, 34), 4);
  assert.equal(labelStride(1, 34), 64);
  assert.equal(labelStride(0, 34), Infinity);
});

test('subLineRange bounds the work by pixels, not by n', () => {
  // A beat 400 px wide, quartered: lines at 100, 200, 300.
  assert.deepEqual(subLineRange(0, 400, 4, 1000), { i0: 1, i1: 3, step: 100 });
  // Partly off screen to the left: only on-screen lines.
  const r = subLineRange(-250, 150, 4, 1000);
  assert.equal(r.i0, 3); assert.equal(r.i1, 3);
  // Partly off to the right.
  const r2 = subLineRange(900, 1300, 4, 1000);
  assert.equal(r2.i0, 1); assert.equal(r2.i1, 1);
  // Too dense: nothing at all, whatever n is.
  const dense = subLineRange(0, 400, 3072, 1000);
  assert.ok(dense.i0 > dense.i1);
  // n = 3072 on a 1e7 px beat (deep zoom): only the ~W/step lines on screen.
  const deep = subLineRange(-5e6, 5e6, 3072, 1920);
  assert.ok(deep.i1 - deep.i0 + 1 <= Math.ceil(1920 / deep.step) + 1);
  assert.ok(deep.i1 >= deep.i0, 'some lines are visible');
  assert.ok(subLineRange(0, 400, 1, 1000).i0 > subLineRange(0, 400, 1, 1000).i1, 'n < 2 draws nothing');
});

test('nearestBeat finds the closest real beat within tolerance', () => {
  const grid = new BeatGrid(uniform(20, 0.5, 0.2));
  const w = 1000;
  const m = mapping(grid, 0, 5, w); // 200 px per second, 100 px per beat
  const x10 = m.posToX(10);
  assert.deepEqual(nearestBeat(grid, x10 + 3, m, 6), { index: 10, pos: 10, x: x10, dx: 3 });
  const hit = nearestBeat(grid, x10 - 5.5, m, 6);
  assert.equal(hit.index, 10);
  near(hit.dx, 5.5, 1e-9, 'dx');
  assert.equal(nearestBeat(grid, x10 + 7, m, 6), null, 'outside tolerance');
  assert.equal(nearestBeat(grid, m.posToX(10.6), m, 60).index, 11, 'rounds to the nearer beat');
  // Before beat 0 and after the last beat: only real beats are hit.
  assert.equal(nearestBeat(grid, m.posToX(-0.5), m, 1000).index, 0);
  const far = mapping(grid, 9, 12, w);
  assert.equal(nearestBeat(grid, far.posToX(25), far, 1e6).index, 19);
  assert.equal(nearestBeat(null, 10, m, 6), null);
});

test('nearestSubdivision respects tempo drift and float noise', () => {
  // Beat 0 lasts 1 s, beat 1 lasts 2 s: a third of each differs in pixels.
  const grid = new BeatGrid(beatsOf([0, 1, 3, 4], (i) => i === 0));
  const w = 400;
  const m = mapping(grid, 0, 4, w); // 100 px per second
  const h1 = nearestSubdivision(grid, 33.3 + 2, 3, m, 6);
  assert.equal(h1.pos, canonicalPos(1 / 3));
  assert.equal(h1.beat, 0); assert.equal(h1.index, 1); assert.equal(h1.n, 3); assert.equal(h1.onBeat, false);
  const h2 = nearestSubdivision(grid, 100 + 66.7 - 1, 3, m, 6);
  assert.equal(h2.pos, canonicalPos(1 + 1 / 3), 'second beat is twice as wide');
  assert.equal(h2.beat, 1); assert.equal(h2.index, 1);
  const on = nearestSubdivision(grid, 101, 3, m, 6);
  assert.equal(on.pos, 1); assert.equal(on.onBeat, true);
  assert.equal(nearestSubdivision(grid, 50, 3, m, 6), null, 'between lines');
  // Positions are canonical: 100.75 found from a pixel that maps to 100.7499999.
  const g2 = new BeatGrid(uniform(200, 0.7, 0.2));
  const m2 = mapping(g2, g2.timeAt(100), g2.timeAt(102), 1920);
  const s = nearestSubdivision(g2, m2.posToX(100.75) - 1e-7, 4, m2, 6);
  assert.equal(s.pos, 100.75);
  assert.equal(s.index, 3); assert.equal(s.beat, 100);
  // Deep ladder rungs work the same.
  const s96 = nearestSubdivision(g2, m2.posToX(101 + 37 / 96) + 0.2, 96, m2, 6);
  assert.equal(s96.pos, canonicalPos(101 + 37 / 96));
  // Never past the grid.
  assert.equal(nearestSubdivision(g2, m2.posToX(-3), 4, mapping(g2, -5, 5, 1000), 1e9).pos, 0);
  assert.equal(nearestSubdivision(grid, 10, 0, m, 6), null, 'no subdivision');
});

test('nearestSubdivision on the fixture song lands on the lattice at every zoom', { skip: !fs.existsSync(SONG) && 'fixtures/ missing (npm run fixtures)' }, () => {
  const song = JSON.parse(fs.readFileSync(SONG, 'utf8'));
  const grid = new BeatGrid(song.beats);
  for (const [p0, p1] of [[99, 101], [100, 101], [47, 115]]) {
    const m = mapping(grid, grid.timeAt(p0), grid.timeAt(p1), 1920);
    for (const n of [2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64]) {
      const target = canonicalPos(100 + 5 % n / n);
      const hit = nearestSubdivision(grid, m.posToX(target) + 0.4, n, m, 3);
      const spacing = m.posToX(100 + 1 / n) - m.posToX(100);
      if (spacing < 1) continue;
      assert.ok(hit, `hit n=${n} on ${p0}..${p1}`);
      assert.equal(hit.pos, target, `n=${n}`);
    }
  }
});

test('layoutChips pins to the left edge, pushes out, and hides overlaps', () => {
  const out = [];
  // Three sections: [-200, 100], [100, 400], [400, 900] in a 600 px view.
  let n = layoutChips([-200, 100, 400], [100, 400, 900], [30, 30, 30], 600, out);
  assert.equal(n, 3);
  assert.deepEqual(out.slice(0, n).map((c) => [c.i, c.x]), [[0, 3], [1, 103], [2, 403]]);
  // Section 0 nearly scrolled away: its chip is pushed left by its own end.
  n = layoutChips([-200, 20, 400], [20, 400, 900], [30, 30, 30], 600, out);
  assert.equal(out[0].i, 0);
  assert.ok(out[0].x + out[0].w + 3 <= 20 + 1e-9 || out[0].x === -200 + 3, 'chip stays inside its section');
  // Off-screen sections are skipped.
  n = layoutChips([-500, 700], [-100, 900], [30, 30], 600, out);
  assert.equal(n, 0);
  // Narrow sections: a chip with no room is hidden, one with room slides right.
  n = layoutChips([0, 10, 20], [10, 20, 600], [30, 30, 30], 600, out);
  assert.deepEqual(out.slice(0, n).map((c) => [c.i, c.x]), [[0, 3], [2, 37]]);
  for (let k = 1; k < n; k++) assert.ok(out[k].x >= out[k - 1].x + out[k - 1].w + 4, 'no overlap');
  // Reuses slots.
  const before = out[0];
  layoutChips([0], [100], [30], 600, out);
  assert.equal(out[0], before);
});

test('niceTimeStep and formatTick give readable rulers', () => {
  assert.equal(niceTimeStep(3.4, 1600, 80), 0.2);
  assert.equal(niceTimeStep(248.8, 1920, 80), 20);
  assert.equal(niceTimeStep(0.004, 1920, 80), 0.0002);
  assert.equal(formatTick(65, 10), '1:05');
  assert.equal(formatTick(12.5, 0.5), '12.5 s');
  assert.equal(formatTick(0.125, 0.025), '0.125 s');
  assert.equal(formatTick(0.0032, 0.0002), '3.2 ms');
  assert.equal(formatTick(2, 1), '2 s');
});

test('approach, wheel helpers, easing and range interpolation', () => {
  near(approach(0, 1, 55, 55), 1 - Math.exp(-1), 1e-12, 'one time constant');
  assert.equal(approach(0, 1, 10, 0), 1);
  // Frame-rate independence: two 8 ms steps equal one 16 ms step.
  near(approach(approach(0, 1, 8, 55), 1, 8, 55), approach(0, 1, 16, 55), 1e-12, 'composes');
  assert.equal(wheelPixels(3, 1), 48);
  assert.equal(wheelPixels(1, 2, 900), 900);
  assert.equal(wheelPixels(-120, 0), -120);
  near(wheelZoomFactor(100), Math.exp(100 * WHEEL_ZOOM_K), 1e-12, 'notch');
  assert.ok(wheelZoomFactor(-100) < 1 && wheelZoomFactor(100) > 1);
  assert.equal(easeOut(0), 0); assert.equal(easeOut(1), 1); assert.equal(easeOut(2), 1);
  const a = { t0: 0, t1: 248 }, b = { t0: 100, t1: 101 };
  const start = lerpRange(a, b, 0);
  near(start.t0, 0, 1e-9, 'u=0 t0'); near(start.t1, 248, 1e-9, 'u=0 t1');
  const end = lerpRange(a, b, 1);
  near(end.t0, 100, 1e-9, 't0'); near(end.t1, 101, 1e-9, 't1');
  for (let u = 0.05; u < 1; u += 0.05) {
    const r = lerpRange(a, b, u);
    assert.ok(r.t0 <= 100 + 1e-9 && r.t1 >= 101 - 1e-9, `target stays in view at u=${u.toFixed(2)}`);
  }
  const pan = lerpRange({ t0: 0, t1: 10 }, { t0: 20, t1: 30 }, 0.5);
  near(pan.t0, 10, 1e-9, 'pure pan is linear');
});

test('crispX lands lines on device pixels', () => {
  assert.equal(crispX(10.2, 1, 1), 10.5, '1 px line centered on a pixel');
  assert.equal(crispX(10.7, 2, 1), 11, '2 px line on a pixel edge');
  assert.equal(crispX(10.2, 1, 2), 10, 'DPR 2: a 1 px line is 2 device px, on a pixel edge');
  assert.equal(crispX(10.2, 0.5, 2), 10.25, 'DPR 2: one device pixel, centered');
  near(crispWidth(1, 1.5), 4 / 3, 1e-12, 'DPR 1.5: 2 device px');
  assert.equal(crispWidth(0.2, 1), 1, 'never thinner than one device pixel');
  const x = crispX(123.456, crispWidth(1, 1.25), 1.25);
  near((x * 1.25) % 1, 0.5, 1e-9, 'DPR 1.25 center of a device pixel');
});

test('subStride thins dense subdivision lines instead of dropping them (review: 1/384 drew nothing)', () => {
  // Wide enough: every line.
  assert.equal(subStride(4, 238.6), 1);
  assert.equal(subStride(256, 3.73), 1);
  assert.equal(subStride(256, MIN_SUB_PX), 1, 'exactly 3 px apart still draws all');
  // The review's beat zoom at 1920 px (one beat ≈ 955 px): 1/384 and 1/768
  // used to draw no line at all; now a coarser lattice of real fractions.
  assert.equal(subStride(384, 2.49), 2, '1/384 shows the 1/192 lattice');
  assert.equal(subStride(768, 1.24), 3, '1/768 shows the 1/256 lattice');
  assert.equal(subStride(3072, 0.31), 12, '1/3072 shows the 1/256 lattice');
  // Every rung of the wheel ladder (2, 3, 4, 6, 8, 12, … with no upper limit)
  // keeps a regular lattice: the stride divides n and clears 3 px.
  for (const n of [2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 1536, 3072, 6144]) {
    for (const beatPx of [9, 40, 120, 400, 955, 1880]) {
      const step = beatPx / n;
      const k = subStride(n, step);
      if (k === 0) { assert.ok(step * (n / 2) < MIN_SUB_PX * 2.0001 || n < 8, `n ${n} at ${beatPx} px: none drawn only when even halves barely fit`); continue; }
      assert.ok(k * step >= MIN_SUB_PX - 1e-9, `n ${n} at ${beatPx} px: lines ≥ 3 px apart (k ${k})`);
      assert.equal(n % k, 0, `n ${n} at ${beatPx} px: k ${k} divides n`);
      assert.ok(k === 1 || (k - 1) * step < MIN_SUB_PX || n % (k - 1) !== 0, `n ${n}: k ${k} is the smallest divisor that clears 3 px`);
    }
  }
  // Nothing fits inside the beat: none (the beat lines carry it).
  assert.equal(subStride(4, 1.2), 0, 'quarters on a 4.8 px beat: no line, not a lone 3/4 line');
  assert.equal(subStride(5, 2.4), 0, 'fifths with no divisor and few lines: none');
  assert.equal(subStride(4, 1.6), 2, 'quarters on a 6.4 px beat: the half beat');
  // No close divisor but many lines per beat: every kmin-th line.
  assert.equal(subStride(97, 2), 2);
  assert.equal(subStride(194, 1.1), 3);
  // Degenerate input.
  assert.equal(subStride(1, 10), 0);
  assert.equal(subStride(NaN, 10), 0);
  assert.equal(subStride(8, 0), 0);
  assert.equal(subStride(8, Infinity), 1);
});

test('majorGap and isMajorSub: the half beat and the thirds', () => {
  assert.equal(majorGap(2), 1);
  assert.equal(majorGap(3), 1);
  assert.equal(majorGap(4), 2);
  assert.equal(majorGap(6), 1);
  assert.equal(majorGap(12), 2);
  assert.equal(majorGap(384), 64);
  assert.equal(majorGap(5), Infinity);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].filter((i) => isMajorSub(i, 8)), [4]);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].filter((i) => isMajorSub(i, 12)), [4, 6, 8]);
  assert.deepEqual([1, 2].filter((i) => isMajorSub(i, 3)), [1, 2]);
  assert.deepEqual([1, 2, 3, 4].filter((i) => isMajorSub(i, 5)), []);
});

test('layoutRows keeps requested lane heights while they fit, and never lays a lane below the canvas', () => {
  const opts = { header: 22, waveHeight: null, minWave: 48 };
  // Normal height: the wave takes the rest, lanes keep their heights and tile the bottom.
  let r = layoutRows(946, opts, [34, 34]);
  assert.deepEqual(r.header, { y: 0, h: 22 });
  assert.deepEqual(r.wave, { y: 22, h: 856 });
  assert.deepEqual(r.lanes, [{ y: 878, h: 34 }, { y: 912, h: 34 }]);
  assert.equal(r.laneBudget, 876);
  assert.equal(r.overflow, 0);
  // Exactly at the budget: no shrink.
  r = layoutRows(22 + 48 + 68, opts, [34, 34]);
  assert.deepEqual(r.lanes, [{ y: 70, h: 34 }, { y: 104, h: 34 }]);
  assert.equal(r.overflow, 0);
  // The review's 1366×260 case (view 110 px): lanes used to end at 138.
  r = layoutRows(110, opts, [34, 34]);
  assert.equal(r.wave.h, 48);
  assert.equal(r.laneBudget, 40);
  assert.equal(r.overflow, 28);
  assert.deepEqual(r.lanes, [{ y: 70, h: 20 }, { y: 90, h: 20 }]);
  // The 1366×200 case (view 50 px): no room at all, the lanes collapse at the bottom edge.
  r = layoutRows(50, opts, [34, 34]);
  assert.equal(r.wave.h, 28);
  assert.equal(r.laneBudget, 0);
  for (const l of r.lanes) { assert.equal(l.h, 0); assert.ok(l.y <= 50); }
  // Many voices, mixed heights: proportional, whole px, tiling exactly to the bottom.
  const hs = [54, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6];
  r = layoutRows(300, { header: 22, waveHeight: null, minWave: 64 }, hs);
  assert.equal(r.laneBudget, 214);
  assert.equal(r.overflow, 0, '144 px of lanes fit in 214');
  r = layoutRows(200, { header: 22, waveHeight: null, minWave: 64 }, hs);
  assert.equal(r.overflow, 144 - 114);
  let y = r.wave.y + r.wave.h;
  for (const l of r.lanes) { assert.equal(l.y, y, 'lanes tile'); assert.ok(Number.isInteger(l.h) && l.h >= 0); y += l.h; }
  assert.equal(y, 200, 'the last lane ends at the canvas bottom');
  assert.ok(r.lanes[0].h > r.lanes[1].h * 5, 'the active (tall) lane stays the tallest');
  // A fixed waveHeight: lanes below it, shrunk only past the canvas.
  r = layoutRows(300, { header: 22, waveHeight: 100, minWave: 48 }, [34, 34]);
  assert.deepEqual(r.wave, { y: 22, h: 100 });
  assert.deepEqual(r.lanes, [{ y: 122, h: 34 }, { y: 156, h: 34 }]);
  r = layoutRows(150, { header: 22, waveHeight: 100, minWave: 48 }, [34, 34]);
  assert.equal(r.laneBudget, 28);
  assert.equal(r.lanes[1].y + r.lanes[1].h, 150);
  // No lanes, tiny or zero heights.
  r = layoutRows(400, opts, []);
  assert.deepEqual(r.wave, { y: 22, h: 378 });
  r = layoutRows(10, opts, [34]);
  assert.deepEqual(r.header, { y: 0, h: 10 });
  assert.equal(r.wave.h, 0);
  assert.deepEqual(r.lanes, [{ y: 10, h: 0 }]);
});

test('nearestSubdivision with a stride snaps a whole-pixel click to the drawn line', () => {
  // The review's case: 1/3072 over two beats at 1920 px is 0.3 px per lattice
  // step, drawn every 12th. A mouse reports whole pixels, so the full lattice
  // put 178 of 255 clicks on an undrawn neighbour.
  const g = new BeatGrid(uniform(200, 0.7, 0.2));
  const m = mapping(g, g.timeAt(99), g.timeAt(101), 1920);
  const n = 3072, beatPx = m.posToX(100) - m.posToX(99);
  const stride = subStride(n, beatPx / n);
  assert.equal(stride, 12);
  const majors = majorGap(n) * (beatPx / n) >= MIN_SUB_PX;
  let full = 0, drawn = 0, total = 0;
  for (let i = stride; i < n; i += stride) {
    const pos = canonicalPos(99 + i / n);
    const x = Math.round(m.posToX(99 + i / n));
    total++;
    if (nearestSubdivision(g, x, n, m, 6)?.pos === pos) full++;
    const h = nearestSubdivision(g, x, n, m, 6, stride, majors);
    if (h?.pos === pos) drawn++;
    assert.equal(h.n, n, 'reported in 1/n units');
    assert.equal(h.index % stride === 0 || isMajorSub(h.index, n), true);
  }
  assert.equal(total, 255);
  assert.ok(full < total * 0.5, `full lattice misses most whole-pixel clicks (${full}/${total})`);
  assert.equal(drawn, total, 'stride lattice picks every drawn line');
  // Next to a beat line, the beat wins (it is drawn); results never pass the grid.
  assert.equal(nearestSubdivision(g, Math.round(m.posToX(100)), n, m, 6, stride, majors).onBeat, true);
  assert.equal(nearestSubdivision(g, m.posToX(-3), 4, mapping(g, -5, 5, 1000), 1e9, 2).pos, 0);
  // A stride that does not divide n (n / kmin fallback) and the majors: with
  // n = 7·12 = 84 and stride 5, the half beat (42) is still a candidate.
  const h42 = nearestSubdivision(g, m.posToX(99 + 42 / 84), 84, m, 6, 5, true);
  assert.equal(h42.index, 42);
  const h40 = nearestSubdivision(g, m.posToX(99 + 41 / 84) - 0.1, 84, m, 30, 5, false);
  assert.equal(h40.index, 40, 'without majors only multiples of the stride');
  // Stride 1 is the plain lattice.
  assert.deepEqual(nearestSubdivision(g, m.posToX(99.75) + 1, 4, m, 6, 1), nearestSubdivision(g, m.posToX(99.75) + 1, 4, m, 6));
});
