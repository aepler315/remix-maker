// Pure helpers of the slice editor (src/ui/screens/clips.js): placement
// remapping and its exact undo, and tap-to-split with a late (human) tapper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { remapIds, placementMoves, applyMoves, tapsToCuts, estimateTapLag, snapToEnvelope, FIRST_TAP_S } from '../../src/ui/screens/clips.js';
import { putEvent } from '../../src/core/project.js';
import { activityEnvelope } from '../../src/speech/cuts.js';
import { fixture, skipUnless, readWavMono } from '../speech/helpers.js';

const syl = (id, start, end, kind = 'word') => ({ id, start, end, kind });
const project = (ids) => {
  const p = { events: [] };
  ids.forEach((id, i) => putEvent(p, { type: 'place', voice: 1, pos: i, syllable: id }));
  return p;
};
const ids = (p) => p.events.map((e) => `${e.pos}:${e.syllable}`).join(' ');

test('merge then undo restores every placement exactly', () => {
  const before = { syllables: [syl('c1s1', 0.3, 0.785), syl('c1s2', 0.785, 1.17), syl('c1s3', 1.17, 1.49), syl('c1s4', 1.49, 1.69)] };
  const after = { syllables: [syl('c1s1', 0.3, 1.17), syl('c1s2', 1.17, 1.49), syl('c1s3', 1.49, 1.69)] };
  const p = project(['c1s1', 'c1s2', 'c1s3', 'c1s4']);
  const moves = placementMoves(p.events, remapIds(before, after));
  applyMoves(p, moves, 1);
  assert.equal(ids(p), '0:c1s1 1:c1s1 2:c1s2 3:c1s3');
  applyMoves(p, moves, -1);
  assert.equal(ids(p), '0:c1s1 1:c1s2 2:c1s3 3:c1s4', "the 'er' placement is back on er, not moth");
  applyMoves(p, moves, 1);
  assert.equal(ids(p), '0:c1s1 1:c1s1 2:c1s2 3:c1s3', 'redo');
});

test('a deleted region with no overlap: its placements are removed, never renamed onto a word', () => {
  const before = { syllables: [syl('c1s1', 0.03, 0.25, 'region'), syl('c1s2', 0.3, 0.785), syl('c1s3', 0.785, 1.17)] };
  const after = { syllables: [syl('c1s1', 0.3, 0.785), syl('c1s2', 0.785, 1.17)] };
  const map = remapIds(before, after);
  assert.equal(map.get('c1s1'), null);
  assert.equal(map.get('c1s2'), 'c1s1');
  const p = project(['c1s2', 'c1s3']);
  putEvent(p, { type: 'place', voice: 1, pos: 20, syllable: 'c1s1' });
  const moves = placementMoves(p.events, map);
  applyMoves(p, moves, 1);
  assert.equal(ids(p), '0:c1s1 1:c1s2', 'the breath placement is gone, moth and er follow');
  applyMoves(p, moves, -1);
  assert.equal(ids(p), '0:c1s2 1:c1s3 20:c1s1', 'undo puts the region placement back');
});

test('a region over a word never takes the word placements (kinds must match)', () => {
  const before = { syllables: [syl('c1s1', 0.3, 0.785), syl('c1s2', 0.5, 0.6, 'region')] };
  const after = { syllables: [syl('c1s1', 0.3, 0.785)] };
  const map = remapIds(before, after);
  assert.equal(map.get('c1s2'), null);
  assert.equal(map.has('c1s1'), false);
});

test('applyMoves leaves alone a placement the user changed since', () => {
  const p = project(['c1s2']);
  const moves = [{ voice: 1, pos: 0, from: 'c1s1', to: 'c1s2', event: null }];
  p.events[0].syllable = 'c1s5';
  applyMoves(p, moves, -1);
  assert.equal(ids(p), '0:c1s5');
});

test('tapsToCuts: one tap per syllable drops the first tap whatever its time', () => {
  const late = tapsToCuts([0.3 + FIRST_TAP_S + 0.05, 0.8, 1.2], 0.3, 1.6, { expect: 3 });
  assert.deepEqual(late.cuts, [0.8, 1.2]);
  const noExpect = tapsToCuts([0.3 + FIRST_TAP_S + 0.05, 0.8, 1.2], 0.3, 1.6);
  assert.equal(noExpect.cuts.length, 3, 'without a count the late first tap is a cut');
});

const SKIP = skipUnless('clip1.wav', 'clip_c1.json');
test('tap pass with a late, jittery tapper lands within 30 ms of the hand cuts (clip1)', { skip: SKIP }, () => {
  const { mono, sampleRate } = readWavMono(fixture('clip1.wav'));
  const hand = JSON.parse(fs.readFileSync(fixture('clip_c1.json'), 'utf8'));
  const cuts = hand.syllables.slice(1).map((s) => s.start);
  const from = hand.syllables[0].start, to = hand.syllables[hand.syllables.length - 1].end;
  const { fine } = activityEnvelope(mono, sampleRate);
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
  for (const lagMs of [0, 40, 80, 120, 160, 200]) {
    for (let run = 0; run < 5; run++) {
      const jit = () => (run ? rnd() * 0.03 : 0); // ±15 ms
      const taps = [from + 0.1 + lagMs / 1000 + jit(), ...cuts.map((x) => x + lagMs / 1000 + jit())];
      const lag = estimateTapLag(taps.slice(1), fine.db, fine.hop); // as the screen does: not the first tap
      const placed = taps.map((x) => snapToEnvelope(x - lag, fine.db, fine.hop, 0.04, 0.04));
      const got = tapsToCuts(placed, from, to, { expect: 8 }).cuts;
      assert.equal(got.length, 7, `lag ${lagMs} ms run ${run}: 7 cuts`);
      const err = got.map((x, i) => Math.abs(x - cuts[i]) * 1000);
      assert.ok(Math.max(...err) <= 30, `lag ${lagMs} ms run ${run}: errors ${err.map(Math.round).join(', ')} ms (lag est. ${Math.round(lag * 1000)} ms)`);
    }
  }
});

test('estimateTapLag needs a few taps', () => {
  assert.equal(estimateTapLag([1, 2, 3], new Float32Array(4000).fill(-20), 0.001), 0);
});
