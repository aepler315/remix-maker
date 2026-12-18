// Owner's decision 2026-12-18 "Beat drag and nudge warp, keeping detail",
// and whole-beat spans after a re-indexing grid edit (defects M1/M4, grid).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  dragBeat, nudgeBeat, snapSpans, taperWeight, halveTempo, replaceRegion, MIN_BEAT_GAP_S,
} from '../../src/core/gridEdit.js';

function driftGrid(n) {
  const out = [];
  let t = 0.31;
  for (let i = 0; i < n; i++) {
    out.push({ t, downbeat: i % 4 === 0 });
    t += 0.62 - 0.0009 * i + 0.004 * Math.sin(i * 1.7);
  }
  return out;
}

function assertValidGrid(b) {
  for (let i = 1; i < b.length; i++) assert.ok(b[i].t - b[i - 1].t >= MIN_BEAT_GAP_S - 1e-12, `beat ${i} keeps its gap`);
}

const FX_PATH = new URL('../../fixtures/hyrule_castle.song.json', import.meta.url);
// fixtures/ is not published (copyrighted audio); skip what needs it.
const FX_SKIP = !fs.existsSync(FX_PATH) && 'fixtures/ missing (npm run fixtures)';
const song = FX_SKIP ? null : JSON.parse(fs.readFileSync(FX_PATH, 'utf8'));

test('dragBeat default is a smooth taper that keeps every neighbour offset', () => {
  const b = driftGrid(30);
  const d = 0.04;
  const r = dragBeat(b, 10, b[10].t + d, new Set([4, 20]));
  assert.deepEqual(r.warnings, []);
  for (let j = 0; j <= 4; j++) assert.equal(r.beats[j].t, b[j].t, `pin side ${j} untouched`);
  for (let j = 20; j < 30; j++) assert.equal(r.beats[j].t, b[j].t, `beat ${j} past the pin untouched`);
  assert.ok(Math.abs(r.beats[10].t - (b[10].t + d)) < 1e-12);
  for (let j = 5; j < 10; j++) {
    const want = b[j].t + d * taperWeight((j - 4) / 6);
    assert.ok(Math.abs(r.beats[j].t - want) < 1e-12, `beat ${j} keeps its offset`);
  }
  for (let j = 11; j < 20; j++) {
    const want = b[j].t + d * taperWeight((20 - j) / 10);
    assert.ok(Math.abs(r.beats[j].t - want) < 1e-12, `beat ${j} keeps its offset`);
  }
  // Largest at the dragged beat, shrinking monotonically towards each pin.
  const move = r.beats.map((x, j) => x.t - b[j].t);
  for (let j = 5; j < 10; j++) assert.ok(move[j] <= move[j + 1] + 1e-15);
  for (let j = 11; j < 20; j++) assert.ok(move[j] <= move[j - 1] + 1e-15);
  assert.deepEqual([...r.pinned].sort((x, y) => x - y), [4, 10, 20]);
  assertValidGrid(r.beats);
});

test('taperWeight is 0 at the pin, 1 at the dragged beat, smooth between', () => {
  assert.equal(taperWeight(0), 0);
  assert.equal(taperWeight(1), 1);
  assert.ok(Math.abs(taperWeight(0.5) - 0.5) < 1e-12);
  assert.ok(taperWeight(0.01) < 0.001 && taperWeight(0.99) > 0.999, 'flat at both ends');
});

test('dragBeat taper keeps the fixture grid refinement (the end-drag case)', { skip: FX_SKIP }, () => {
  // M4 p2-fix step D: pins up to 308, drag beat 322 +15 ms. Linear moved
  // beat 313 by -42 ms; the taper moves no beat by more than the drag, and in
  // the same direction.
  const B = song.beats;
  const pins = new Set(Array.from({ length: 309 }, (_, i) => i));
  const r = dragBeat(B, 322, B[322].t + 0.015, pins);
  for (let j = 309; j < 322; j++) {
    const dv = r.beats[j].t - B[j].t;
    assert.ok(dv >= -1e-12 && dv <= 0.015 + 1e-12, `beat ${j} moved ${dv * 1000} ms`);
  }
  const lin = dragBeat(B, 322, B[322].t + 0.015, pins, { mode: 'linear' });
  assert.ok(Math.abs(lin.beats[313].t - B[313].t) > 0.03, 'Alt (linear) is still the old straight re-spacing');
});

test('dragBeat taper with no pins: the grid ends stay, nothing moves more than the drag', { skip: FX_SKIP }, () => {
  const B = song.beats;
  const d = -0.0387;
  const r = dragBeat(B, 171, B[171].t + d, new Set());
  assert.equal(r.beats[0].t, B[0].t);
  assert.equal(r.beats[B.length - 1].t, B[B.length - 1].t);
  for (let j = 0; j < B.length; j++) {
    const dv = r.beats[j].t - B[j].t;
    assert.ok(dv <= 1e-12 && dv >= d - 1e-12, `beat ${j} moved ${dv * 1000} ms`);
  }
  assertValidGrid(r.beats);
});

test('dragBeat taper falls back to linear (with a warning) when it would reorder beats', () => {
  const b = [0, 0.5, 0.52, 1.0, 1.5, 2.0].map((t, i) => ({ t, downbeat: i === 0 }));
  const r = dragBeat(b, 1, 0.9, new Set([0, 3]));
  assert.equal(r.warnings.length, 1);
  assertValidGrid(r.beats);
});

test('nudgeBeat moves only the selected beat (M1: a 1 ms nudge re-timed the song)', { skip: FX_SKIP }, () => {
  const B = song.beats;
  for (const [i, ms] of [[100, 1], [100, -1], [5, 1], [300, 10], [0, -10], [322, 10]]) {
    const r = nudgeBeat(B, i, ms / 1000, new Set());
    assert.deepEqual(r.warnings, []);
    for (let k = 0; k < B.length; k++) {
      if (k === i) assert.ok(Math.abs(r.beats[k].t - (B[k].t + ms / 1000)) < 1e-12);
      else assert.equal(r.beats[k].t, B[k].t, `beat ${k} untouched by a nudge of ${i}`);
    }
    assert.ok(r.pinned.has(i), 'a nudged beat is pinned, like a dragged one');
    assert.equal(r.mapPos(7.25), 7.25);
  }
});

test('nudgeBeat clamps at its neighbours and rejects bad input', () => {
  const b = [0, 0.5, 1, 1.5].map((t) => ({ t, downbeat: false }));
  const r = nudgeBeat(b, 1, 0.6);
  assert.ok(Math.abs(r.beats[1].t - (1 - MIN_BEAT_GAP_S)) < 1e-12);
  assert.equal(r.warnings.length, 1);
  assertValidGrid(r.beats);
  assert.equal(nudgeBeat(b, 9, 0.001).warnings.length, 1);
  assert.equal(nudgeBeat(b, 1, NaN).warnings.length, 1);
});

test('snapSpans puts a re-indexed tap region on whole beats (sections tile)', { skip: FX_SKIP }, () => {
  // M4 p3-tap step d: tap beats 228-252 12% fast; sections became
  // [227, 245.0256] and [245.0256, 278].
  const B = song.beats;
  const t0 = B[228].t - 0.01, t1 = B[252].t + 0.01;
  const per = (B[252].t - B[228].t) / 24 / 1.12;
  const taps = Array.from({ length: 30 }, (_, k) => B[228].t + k * per).filter((t) => t <= t1);
  const r = replaceRegion(B, t0, t1, taps);
  assert.equal(r.mode, 'reindex');
  const mapped = song.sections.map((s) => ({ ...s, start_beat: r.mapPos(s.start_beat), end_beat: r.mapPos(s.end_beat) }));
  assert.ok(mapped.some((s) => !Number.isInteger(s.start_beat)), 'the raw map leaves a fractional boundary');
  const last = r.beats.length - 1;
  const snapped = snapSpans(mapped, { tile: true, start: 0, end: last });
  assert.equal(snapped.length, song.sections.length);
  assert.equal(snapped[0].start_beat, 0);
  assert.equal(snapped[snapped.length - 1].end_beat, last);
  for (let i = 0; i < snapped.length; i++) {
    assert.ok(Number.isInteger(snapped[i].start_beat) && Number.isInteger(snapped[i].end_beat));
    if (i) assert.equal(snapped[i].start_beat, snapped[i - 1].end_beat);
    assert.ok(Math.abs(snapped[i].start_beat - mapped[i].start_beat) <= 0.5 + 1e-9);
    assert.equal(snapped[i].label, song.sections[i].label);
    assert.equal(snapped[i].repeat_of, song.sections[i].repeat_of);
  }
  const chords = snapSpans(song.chords.map((s) => ({ ...s, start_beat: r.mapPos(s.start_beat), end_beat: r.mapPos(s.end_beat) })));
  for (const c of chords) assert.ok(Number.isInteger(c.start_beat) && Number.isInteger(c.end_beat) && c.end_beat > c.start_beat);
});

test('snapSpans after a phase-1 halve: sections tile from beat 0 again', { skip: FX_SKIP }, () => {
  const B = song.beats.map((b, i) => ({ t: b.t, downbeat: i % 4 === 1 })); // first downbeat on beat 1
  const h = halveTempo(B);
  assert.equal(h.phase, 1);
  const mapped = song.sections.map((s) => ({ ...s, start_beat: h.mapPos(s.start_beat), end_beat: h.mapPos(s.end_beat) }));
  assert.equal(mapped[0].start_beat, -0.5);
  const snapped = snapSpans(mapped, { tile: true, start: 0, end: h.beats.length - 1 });
  assert.ok(Object.is(snapped[0].start_beat, 0), 'starts at +0');
  for (let i = 1; i < snapped.length; i++) assert.equal(snapped[i].start_beat, snapped[i - 1].end_beat);
  const chords = snapSpans(song.chords.map((s) => ({ ...s, start_beat: h.mapPos(s.start_beat), end_beat: h.mapPos(s.end_beat) })));
  assert.ok(chords.every((c) => c.start_beat >= 0 && Number.isInteger(c.start_beat)));
});

test('snapSpans drops a span that rounding collapses and re-points repeat_of', () => {
  const s = [
    { label: 'A', start_beat: 0, end_beat: 4.2, repeat_of: null },
    { label: 'B', start_beat: 4.2, end_beat: 4.4, repeat_of: null },
    { label: 'C', start_beat: 4.4, end_beat: 8, repeat_of: null },
    { label: 'B′', start_beat: 8, end_beat: 12, repeat_of: 1 },
  ];
  const out = snapSpans(s, { tile: true, start: 0, end: 12 });
  assert.deepEqual(out.map((o) => [o.label, o.start_beat, o.end_beat, o.repeat_of]), [
    ['A', 0, 4, null], ['C', 4, 8, null], ['B′', 8, 12, null],
  ]);
  assert.equal(s[1].start_beat, 4.2, 'input untouched');
});
