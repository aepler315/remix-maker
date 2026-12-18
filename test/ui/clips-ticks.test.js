// Semitone ticks on the Clips screen (owner decision 2026-12-18): the slice
// editor rebuilds the clip json on every cut edit, so the per-syllable
// default ticks (syllables[i].transpose_st) must ride through those rebuilds
// and through its undo snapshots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sliceInput, carryManual, carryTicks, historyInvalidated, tickText } from '../../src/ui/screens/clips.js';
import { buildClip } from '../../src/speech/clip.js';

const syl = (id, start, end, extra = {}) => ({ id, start, end, kind: 'word', ...extra });

test('sliceInput keeps a syllable\'s ticks (a cut edit used to reset them)', () => {
  assert.equal(sliceInput(syl('c1s1', 0.3, 0.7, { transpose_st: 2 })).transpose_st, 2);
  assert.equal(sliceInput(syl('c1s1', 0.3, 0.7, { transpose_st: -3 })).transpose_st, -3);
  assert.equal('transpose_st' in sliceInput(syl('c1s1', 0.3, 0.7)), false, 'no field for 0');
  assert.equal('transpose_st' in sliceInput(syl('c1s1', 0.3, 0.7, { transpose_st: 0 })), false);
  assert.equal(sliceInput(syl('c1s1', 0.3, 0.7, { transpose_st: 99 })).transpose_st, 24, 'clamped');
});

test('a rebuild through sliceInput + buildClip keeps the ticks on their syllables', () => {
  const sr = 16000;
  const mono = new Float32Array(sr); // 1 s of silence is enough for the rebuild
  const before = buildClip({ id: 'c1', audio: 'a.wav', sampleRate: sr, transcript: 'moth.er fuck', slices: [
    { start: 0.1, end: 0.4, kind: 'word' }, { start: 0.4, end: 0.6, kind: 'word', transpose_st: 1 }, { start: 0.6, end: 0.9, kind: 'word' },
  ], mono });
  assert.equal(before.syllables[1].transpose_st, 1);
  // What commit() does for "move a cut": slice inputs, an edit, a rebuild.
  const items = before.syllables.map(sliceInput);
  items[0].end = 0.35; items[1].start = 0.35;
  const after = buildClip({ id: 'c1', audio: 'a.wav', sampleRate: sr, transcript: before.transcript, slices: items, mono });
  assert.deepEqual(after.syllables.map((s) => s.transpose_st ?? 0), [0, 1, 0]);
});

test('carryManual moves ticks to the new slice holding the old middle', () => {
  const old = [syl('a', 0, 0.4, { transpose_st: -2 }), syl('b', 0.4, 0.8)];
  const fresh = [{ start: 0, end: 0.25, kind: 'word' }, { start: 0.25, end: 0.6, kind: 'word' }, { start: 0.6, end: 0.8, kind: 'word' }];
  carryManual(old, fresh);
  assert.deepEqual(fresh.map((s) => s.transpose_st ?? 0), [-2, 0, 0], "a's middle (0.2 s) lies in the first new slice");
});

test('carryTicks: a cut-move undo keeps a tick set after the move', () => {
  const snapshot = { id: 'c1', syllables: [syl('c1s1', 0, 0.4), syl('c1s2', 0.4, 0.8)] };
  const current = { id: 'c1', syllables: [syl('c1s1', 0, 0.45), syl('c1s2', 0.45, 0.8, { transpose_st: 3 })] };
  const restored = carryTicks(current, snapshot);
  assert.notEqual(restored, snapshot, 'a copy, the history snapshot is not mutated');
  assert.equal(snapshot.syllables[1].transpose_st, undefined);
  assert.deepEqual(restored.syllables.map((s) => s.transpose_st ?? 0), [0, 3]);
});

test('carryTicks: a merge undo gives each half its own tick back', () => {
  const snapshot = { syllables: [syl('c1s1', 0, 0.4, { transpose_st: 2 }), syl('c1s2', 0.4, 0.8, { transpose_st: -1 })] };
  const merged = { syllables: [syl('c1s1', 0, 0.8, { transpose_st: 2 })] };
  const restored = carryTicks(merged, snapshot);
  assert.deepEqual(restored.syllables.map((s) => s.transpose_st ?? 0), [2, -1]);
});

test('carryTicks: same edges carry exactly, a cleared tick is cleared, no change returns the same object', () => {
  const snapshot = { syllables: [syl('c1s1', 0, 0.4, { transpose_st: 2 }), syl('c1s2', 0.4, 0.8)] };
  const cur = { syllables: [syl('c1s1', 0, 0.4), syl('c1s2', 0.4, 0.8)] };
  assert.deepEqual(carryTicks(cur, snapshot).syllables.map((s) => s.transpose_st ?? 0), [0, 0]);
  const same = { syllables: [syl('c1s1', 0, 0.4, { transpose_st: 2 }), syl('c1s2', 0.4, 0.8)] };
  assert.equal(carryTicks(same, snapshot), snapshot);
});

test('a tick event does not drop the screen\'s undo history; a replaced json does', () => {
  const json = { id: 'c1' }, own = { id: 'c1' };
  assert.equal(historyInvalidated({ clipId: 'c1', syllableId: 'c1s1', reason: 'transpose', transpose_st: 1 }, json, own), false);
  assert.equal(historyInvalidated({ clipId: 'c1' }, json, own), true);
  assert.equal(historyInvalidated({ clipId: 'c1' }, own, own), false);
});

test('tickText', () => {
  assert.equal(tickText(2), '+2');
  assert.equal(tickText(-1), '−1');
  assert.equal(tickText(0), '0');
  assert.equal(tickText(undefined), '0');
});

// Review finding (major): Ctrl+Z on a tick in Clips called
// setSyllableTranspose(from) again, which pushed an inverse Editor entry, so
// the Editor's next undo put the tick back. It now pops the Editor's own entry.
test('tickStepAction: the Editor entry on top is popped there; one already undone is passed over', async () => {
  const { tickStepAction } = await import('../../src/ui/screens/clips.js');
  const ed = { label: 'syllable fuck +1 st' };
  const e = { from: 0, to: 1, edEntry: ed };
  assert.equal(tickStepAction(e, -1, { valueNow: 1, loopTop: ed }), 'shared', 'undo pops the Editor entry');
  assert.equal(tickStepAction(e, 1, { valueNow: 0, loopTop: ed }), 'shared', 'redo pops it from the Editor redo stack');
  assert.equal(tickStepAction(e, -1, { valueNow: 0, loopTop: { label: 'other' } }), 'skip', 'already undone in the Editor');
  assert.equal(tickStepAction(e, 1, { valueNow: 1, loopTop: null }), 'skip', 'already redone in the Editor');
  assert.equal(tickStepAction(e, -1, { valueNow: 1, loopTop: null }), 'set', 'Editor history rebuilt: set it directly');
  assert.equal(tickStepAction(e, -1, { valueNow: null, loopTop: null }), 'skip', 'the syllable is gone');
});

test('tickStepAction against a real PlacementLoop: Clips undo then Editor undo does not bring the tick back', async () => {
  const { tickStepAction } = await import('../../src/ui/screens/clips.js');
  const { PlacementLoop } = await import('../../src/core/loop.js');
  const loop = new PlacementLoop({ project: { events: [] } });
  let v = 0;
  const set = (to) => { const from = v; loop.applyEdit('tick', () => {}, { undo: () => { v = from; }, redo: () => { v = to; } }); v = to; };
  set(1);
  const e = { from: 0, to: 1, edEntry: loop._undo[loop._undo.length - 1] };
  // Clips Ctrl+Z
  const a = tickStepAction(e, -1, { valueNow: v, loopTop: loop._undo[loop._undo.length - 1] });
  assert.equal(a, 'shared');
  loop.undo();
  assert.equal(v, 0);
  // Editor undo: nothing left, the tick stays undone.
  loop.undo();
  assert.equal(v, 0);
  assert.equal(loop._redo.length, 1, 'the Editor redo stack holds the tick');
  // Clips Ctrl+Y redoes it through the Editor.
  assert.equal(tickStepAction(e, 1, { valueNow: v, loopTop: loop._redo[loop._redo.length - 1] }), 'shared');
  loop.redo();
  assert.equal(v, 1);
});
