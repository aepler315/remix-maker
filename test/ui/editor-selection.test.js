import test from 'node:test';
import assert from 'node:assert/strict';
import { snapTo, snapUnitFor, followSelection, melodySource } from '../../src/ui/screens/editor/selection.js';

const P = (voice, pos, syllable) => ({ type: 'place', voice, pos, syllable });
const R = (voice, pos, hard = false) => ({ type: 'rest', voice, pos, hard });
const sel = (e) => ({ type: e.type, voice: e.voice, pos: e.pos });

test('snapUnitFor: triplets keep every beat reachable', () => {
  assert.equal(snapUnitFor(1, false), 1);
  assert.equal(snapUnitFor(2, false), 1);
  assert.equal(snapUnitFor(0.25, false), 0.25);
  assert.ok(Math.abs(snapUnitFor(1, true) - 1 / 3) < 1e-12);
  assert.ok(Math.abs(snapUnitFor(0.5, true) - 1 / 6) < 1e-12);
  assert.ok(Math.abs(snapUnitFor(2, true) - 1 / 3) < 1e-12);
  // Every integer beat and every triplet step from beat 0 lands on itself.
  for (const [step, trip] of [[1, true], [0.5, true], [2, true], [0.25, true], [1, false]]) {
    const u = snapUnitFor(step, trip);
    const eff = step * (trip ? 2 / 3 : 1);
    for (let b = 0; b <= 16; b++) assert.ok(Math.abs(snapTo(b, u) - b) < 1e-9, `beat ${b} step ${step} t ${trip}`);
    for (let k = 0; k <= 12; k++) assert.ok(Math.abs(snapTo(k * eff, u) - k * eff) < 1e-9, `${k}×${eff}`);
  }
  // The review's probe: beats 5, 7, 9 under a 1-beat triplet used to snap to 4.667, 7.333, 9.333.
  for (const b of [5, 7, 9, 13]) assert.equal(snapTo(b + 0.05, snapUnitFor(1, true)), b);
});

test('followSelection: undoing a move onto an occupied spot follows the moved placement', () => {
  const moved = P(1, 2, 'c1s3'), neighbour = P(1, 3, 'c1s4'), landed = P(1, 3, 'c1s3');
  // Forward (nudge right): removed the original and the neighbour, added the moved one.
  const fwd = { removed: [moved, neighbour], added: [landed] };
  assert.deepEqual(followSelection(sel(moved), fwd), sel(landed));
  // Undo: the moved one goes back to 2 and the neighbour is restored at 3.
  const undo = { removed: [landed], added: [moved, neighbour] };
  assert.deepEqual(followSelection(sel(landed), undo), sel(moved));
  // Redo follows it forward again.
  assert.deepEqual(followSelection(sel(moved), fwd), sel(landed));
});

test('followSelection: undoing a move onto an empty spot keeps the selection', () => {
  const a = P(1, 2, 'c1s3'), b = P(1, 3, 'c1s3');
  assert.deepEqual(followSelection(sel(b), { removed: [b], added: [a] }), sel(a));
});

test('followSelection: same syllable twice, the moved copy is followed', () => {
  const from = P(1, 0, 'c1s1'), other = P(1, 4, 'c1s1'), to = P(1, 4, 'c1s1');
  const undo = { removed: [to], added: [from, other] };
  assert.deepEqual(followSelection(sel(to), undo), sel(from));
});

test('followSelection: in-place edits keep the selection; replaced or deleted drop it', () => {
  const before = P(2, 5, 'c1s1'), after = P(2, 5, 'c1s2');
  assert.equal(followSelection(sel(before), { removed: [before], added: [after] }).pos, 5); // swap
  const soft = R(1, 4), hard = R(1, 4, true);
  assert.deepEqual(followSelection(sel(soft), { removed: [soft], added: [hard] }), sel(hard));
  // A rest written over the selected placement.
  assert.equal(followSelection(sel(before), { removed: [before], added: [R(2, 5)] }), null);
  // Deleted.
  assert.equal(followSelection(sel(before), { removed: [before], added: [] }), null);
  // The selected neighbour deleted by a redo of a move onto it.
  const n = P(1, 3, 'c1s4');
  assert.equal(followSelection(sel(n), { removed: [P(1, 2, 'c1s3'), n], added: [P(1, 3, 'c1s3')] }), null);
});

test('followSelection: untouched selections are returned as is', () => {
  const s = sel(P(1, 7, 'c1s1'));
  assert.equal(followSelection(s, { removed: [P(1, 2, 'x')], added: [P(1, 3, 'x')] }), s);
  assert.equal(followSelection(s, null), s);
  assert.equal(followSelection(null, { removed: [], added: [] }), null);
});

test('melodySource: MIDI only when set and giving notes, else the rough detected notes', () => {
  assert.equal(melodySource({ project: { melody: { source: 'midi' } }, melodyNotes: [{ pos: 0 }] }), 'midi');
  assert.equal(melodySource({ project: { melody: { source: 'midi' } }, melodyNotes: [] }), 'detected');
  assert.equal(melodySource({ project: { melody: { source: 'detected' } }, melodyNotes: [{ pos: 0 }] }), 'detected');
  assert.equal(melodySource({ project: {}, melodyNotes: null }), 'detected');
});
