import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUBDIVISIONS, MINUS, nextSubdivision, isLadderSubdivision, parseOffset, toFraction, addBeats,
  formatPosition, formatReadout, stepOptions, stepLabel,
} from '../../src/core/positions.js';
import { canonicalPos } from '../../src/core/grid.js';

test('SUBDIVISIONS is the spec ladder', () => {
  assert.deepEqual([...SUBDIVISIONS], [2, 3, 4, 6, 8, 12, 16, 24, 32]);
  assert.ok(Object.isFrozen(SUBDIVISIONS));
});

test('nextSubdivision walks the ladder up past 32 with no upper limit', () => {
  const seen = [];
  let n = 2;
  for (let i = 0; i < 14; i++) { seen.push(n); n = nextSubdivision(n, +1); }
  assert.deepEqual(seen, [2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192]);
  // Past 32 the ratios alternate ×1.5 and ×4/3.
  for (let i = 8; i < seen.length - 1; i++) {
    assert.equal(seen[i + 1] / seen[i], i % 2 === 0 ? 1.5 : 4 / 3);
  }
  // Keeps going: 200 more steps are all larger and still on the ladder.
  let m = 192;
  for (let i = 0; i < 200; i++) {
    const next = nextSubdivision(m, +1);
    assert.ok(next > m);
    m = next;
  }
  assert.ok(Number.isFinite(m) && m > 1e30);
});

test('nextSubdivision walks down and stops at 2', () => {
  const seen = [];
  let n = 192;
  for (let i = 0; i < 14; i++) { seen.push(n); n = nextSubdivision(n, -1); }
  assert.deepEqual(seen, [192, 128, 96, 64, 48, 32, 24, 16, 12, 8, 6, 4, 3, 2]);
  assert.equal(nextSubdivision(2, -1), 2);
  assert.equal(nextSubdivision(1, -1), 2);
  assert.equal(nextSubdivision(1, +1), 2);
  assert.equal(nextSubdivision(0, +1), 2);
  assert.equal(nextSubdivision(NaN, +1), 2);
});

test('nextSubdivision steps off-ladder values to the adjacent rung', () => {
  assert.equal(nextSubdivision(5, +1), 6);
  assert.equal(nextSubdivision(5, -1), 4);
  assert.equal(nextSubdivision(10, +1), 12);
  assert.equal(nextSubdivision(10, -1), 8);
  assert.equal(nextSubdivision(33, -1), 32);
  assert.equal(nextSubdivision(33, +1), 48);
  assert.equal(nextSubdivision(2 ** 40, +1), 3 * 2 ** 39);
});

test('isLadderSubdivision', () => {
  for (const n of [2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 3 * 2 ** 20, 2 ** 40]) assert.ok(isLadderSubdivision(n), String(n));
  for (const n of [0, 1, 5, 7, 9, 10, 18, 36, 2.5, -4]) assert.ok(!isLadderSubdivision(n), String(n));
});

test('parseOffset accepts the spec forms', () => {
  const near = (r, v) => { assert.ok(!r.error, r.error); assert.ok(Math.abs(r.beats - v) < 1e-12, `${r.beats} vs ${v}`); };
  near(parseOffset('+1/3'), 1 / 3);
  near(parseOffset('-3/16'), -3 / 16);
  near(parseOffset('1/4'), 1 / 4);
  near(parseOffset('0.25'), 0.25);
  near(parseOffset('-.5'), -0.5);
  near(parseOffset('120ms', { periodMs: 500 }), 0.24);
  near(parseOffset('-35 ms', { periodMs: 500 }), -0.07);
  near(parseOffset('12.5ms', { periodMs: 500 }), 0.025);
  near(parseOffset('12.5 MS', { periodMs: 250 }), 0.05);
  assert.equal(parseOffset('+1/3').kind, 'fraction');
  assert.equal(parseOffset('0.25').kind, 'decimal');
  assert.equal(parseOffset('120ms', { periodMs: 500 }).kind, 'ms');
  assert.deepEqual(parseOffset('-3/16'), { beats: -3 / 16, kind: 'fraction', num: -3, den: 16 });
});

test('parseOffset accepts the display minus, spaces, mixed numbers and a beat suffix', () => {
  assert.equal(parseOffset(`${MINUS}1/4`).beats, -0.25);
  assert.equal(parseOffset('– 1/4').beats, -0.25);
  assert.equal(parseOffset('  + 1 / 3  ').beats, 1 / 3);
  assert.equal(parseOffset('1 1/2').beats, 1.5);
  assert.equal(parseOffset('-1 1/2').beats, -1.5);
  assert.equal(parseOffset('0.5 beats').beats, 0.5);
  assert.equal(parseOffset('2b').beats, 2);
  assert.equal(parseOffset('5/4').beats, 1.25);
  assert.equal(parseOffset('0').beats, 0);
  assert.ok(!Object.is(parseOffset('-0').beats, -0));
});

test('parseOffset returns errors instead of throwing', () => {
  for (const bad of ['', '   ', 'abc', '1/0', '1/2/3', '--1', '1/', '/3', '+', '1.2.3', null, undefined]) {
    const r = parseOffset(bad, { periodMs: 500 });
    assert.ok(r.error, `expected an error for ${JSON.stringify(bad)}`);
    assert.equal(r.beats, undefined);
  }
  assert.ok(parseOffset('120ms').error, 'ms without a beat length');
  assert.ok(parseOffset('120ms', { periodMs: 0 }).error);
});

test('toFraction recognises stored fractions and is the best approximation', () => {
  assert.deepEqual(toFraction(1 / 3), { num: 1, den: 3, exact: true });
  assert.deepEqual(toFraction(canonicalPos(1 / 3)), { num: 1, den: 3, exact: true });
  assert.deepEqual(toFraction(canonicalPos(2 / 3)), { num: 2, den: 3, exact: true });
  assert.deepEqual(toFraction(1.75), { num: 7, den: 4, exact: true });
  assert.deepEqual(toFraction(-3 / 16), { num: -3, den: 16, exact: true });
  assert.deepEqual(toFraction(0), { num: 0, den: 1, exact: true });
  assert.deepEqual(toFraction(7), { num: 7, den: 1, exact: true });
  assert.deepEqual(toFraction(0.1), { num: 1, den: 10, exact: true });
  const pi = toFraction(Math.PI);
  assert.equal(pi.exact, false);
  assert.ok(pi.den <= 64);
  assert.deepEqual(toFraction(1 / 96, 64).exact, false);
  assert.deepEqual(toFraction(1 / 96, 96), { num: 1, den: 96, exact: true });
  assert.equal(toFraction(NaN).exact, false);

  // Against brute force: no fraction with den <= maxDen is closer.
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 400; i++) {
    const x = (rnd() - 0.5) * 20;
    const maxDen = 1 + Math.floor(rnd() * 100);
    const f = toFraction(x, maxDen);
    assert.ok(f.den >= 1 && f.den <= maxDen);
    const err = Math.abs(f.num / f.den - x);
    for (let d = 1; d <= maxDen; d++) {
      const best = Math.abs(Math.round(x * d) / d - x);
      assert.ok(err <= best + 1e-12, `x=${x} maxDen=${maxDen}: ${f.num}/${f.den} worse than ${Math.round(x * d)}/${d}`);
    }
  }
});

test('addBeats steps along a lattice without drift', () => {
  let c = 0;
  for (let i = 0; i < 3960; i++) c = addBeats(c, 1 / 12);
  assert.equal(c, 330);
  c = 0;
  for (let i = 0; i < 990; i++) c = addBeats(c, 2 / 3);
  assert.equal(c, 660);
  c = 1.75;
  for (let i = 0; i < 300; i++) c = addBeats(c, 2 / 3);
  assert.equal(c, 201.75);
  // A naive canonical sum does drift: this is what addBeats prevents.
  let naive = 0;
  for (let i = 0; i < 3960; i++) naive = canonicalPos(naive + 1 / 12);
  assert.notEqual(naive, 330);
  // Off-lattice (Alt-drag) positions are a plain sum.
  assert.equal(addBeats(1.234567891, 1), 2.234567891);
  assert.equal(addBeats(5, -0.25), 4.75);
});

test('formatPosition follows the spec example: 1.75 reads "beat 2 − 1/4"', () => {
  assert.equal(formatPosition(1.75), `beat 2 ${MINUS} 1/4`);
  assert.equal(MINUS, '−');
  assert.equal(formatPosition(1.5), `beat 2 ${MINUS} 1/2`); // ties go to the later beat
  assert.equal(formatPosition(2.5), `beat 3 ${MINUS} 1/2`);
  assert.equal(formatPosition(3), 'beat 3');
  assert.equal(formatPosition(2 + 1 / 3), 'beat 2 + 1/3');
  assert.equal(formatPosition(canonicalPos(2 + 2 / 3)), `beat 3 ${MINUS} 1/3`);
  assert.equal(formatPosition(0), 'beat 0');
  assert.equal(formatPosition(-0.25), `beat 0 ${MINUS} 1/4`);
  assert.equal(formatPosition(-1), `beat ${MINUS}1`);
  assert.equal(formatPosition(4 + 3 / 16), 'beat 4 + 3/16');
});

test('formatPosition with oneBased numbers position 0 as beat 1', () => {
  assert.equal(formatPosition(0, { oneBased: true }), 'beat 1');
  assert.equal(formatPosition(1.75, { oneBased: true }), `beat 3 ${MINUS} 1/4`);
  assert.equal(formatPosition(1.5, { oneBased: true }), `beat 3 ${MINUS} 1/2`);
});

test('formatPosition: deep ladder fractions and free positions', () => {
  assert.equal(formatPosition(1 / 96), 'beat 0 + 1/96');
  assert.equal(formatPosition(3 + 1 / 128), 'beat 3 + 1/128');
  assert.equal(formatPosition(3 - 5 / 384), `beat 3 ${MINUS} 5/384`);
  assert.equal(formatPosition(5.0123456), 'beat 5 + 0.01235');
  assert.equal(formatPosition(2.4999), 'beat 2 + 0.4999');
  assert.equal(formatPosition(1.00001), 'beat 1 + 0.00001');
  assert.equal(formatPosition(NaN), 'beat ?');
});

test('formatReadout gives fraction, beats and ms', () => {
  assert.deepEqual(formatReadout(1 / 3, 529.2), { fraction: '+1/3', beats: '+0.333', ms: '+176.4 ms' });
  assert.deepEqual(formatReadout(-3 / 16, 500), { fraction: `${MINUS}3/16`, beats: `${MINUS}0.188`, ms: `${MINUS}93.8 ms` });
  assert.deepEqual(formatReadout(0, 500), { fraction: '0', beats: '0.000', ms: '0.0 ms' });
  assert.deepEqual(formatReadout(1, 500), { fraction: '+1', beats: '+1.000', ms: '+500.0 ms' });
  assert.deepEqual(formatReadout(1.25, 500), { fraction: '+1 1/4', beats: '+1.250', ms: '+625.0 ms' });
  const free = formatReadout(0.1234567, 500);
  assert.equal(free.fraction, '≈+1/8');
  assert.equal(free.beats, '+0.123');
  assert.equal(free.ms, '+61.7 ms');
  assert.equal(formatReadout(0.25).ms, '');
});

test('readout fractions parse back to the same offset', () => {
  for (const x of [1 / 3, -3 / 16, 1 / 4, -1 / 2, 5 / 12, 1 / 96, -7 / 64]) {
    const r = parseOffset(formatReadout(x, 500).fraction);
    assert.ok(Math.abs(r.beats - x) < 1e-12, `${x}`);
  }
});

test('stepOptions and stepLabel', () => {
  assert.deepEqual(stepOptions.map((o) => o.beats), [4, 2, 1, 0.5, 0.25, 0.125, 0.0625, 0.03125]);
  assert.deepEqual(stepOptions.map((o) => o.label),
    ['4 beats', '2 beats', '1 beat', '1/2 beat', '1/4 beat', '1/8 beat', '1/16 beat', '1/32 beat']);
  assert.ok(stepOptions.some((o) => o.beats === 1), 'the default step is selectable');
  assert.equal(stepLabel(1, true), '1 beat triplet');
  assert.equal(stepLabel(1 / 6), '1/6 beat');
});
