import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProject } from '../../src/core/project.js';
import { pitchTarget } from '../../src/core/pitchTarget.js';
import {
  snapTo, snapUnitFor, followSelection, melodySource, MELODY_LABEL, MELODY_TITLE, MELODY_BUTTON, previewTargetArgs, offsetPlaceholders,
} from '../../src/ui/screens/editor/selection.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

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

test('melodySource: MIDI only when set and giving notes, detected only when chosen, else none (Chord target)', () => {
  assert.equal(melodySource({ project: { melody: { source: 'midi' } }, melodyNotes: [{ pos: 0 }] }), 'midi');
  // Core gives MIDI with no notes loaded, and source None, no notes: chord-fallback.
  assert.equal(melodySource({ project: { melody: { source: 'midi' } }, melodyNotes: [] }), 'none');
  assert.equal(melodySource({ project: { melody: { source: 'midi' } }, melodyNotes: null }), 'none');
  assert.equal(melodySource({ project: { melody: { source: 'detected' } }, melodyNotes: [{ pos: 0 }] }), 'detected');
  assert.equal(melodySource({ project: { melody: { source: null } }, melodyNotes: null }), 'none');
  assert.equal(melodySource({ project: {}, melodyNotes: null }), 'none');
  for (const k of ['midi', 'detected', 'none']) {
    assert.ok(MELODY_LABEL[k] && MELODY_TITLE[k] && MELODY_BUTTON[k], k);
  }
  assert.match(MELODY_LABEL.none, /Chord/);
  assert.match(MELODY_TITLE.none, /Chord target/);
  assert.match(MELODY_BUTTON.detected, /rough/);
});

test('previewTargetArgs: the next-up preview passes the project, so source None reads the Chord target (M6)', (t) => {
  if (!fs.existsSync(path.join(ROOT, 'fixtures/clip_c1.json')) || !fs.existsSync(path.join(ROOT, 'fixtures/hyrule_castle.song.json'))) {
    t.skip('fixtures/ missing (npm run fixtures)');
    return;
  }
  const song =JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/hyrule_castle.song.json'), 'utf8'));
  const clip = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/clip_c1.json'), 'utf8'));
  const syl = clip.syllables.find((s) => Number.isFinite(s.f0_hz) && s.f0_confident !== false);
  const project = createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  assert.equal(project.melody.source, null);
  const state = { song, project, melodyNotes: null };
  const args = previewTargetArgs(state, { mode: 'melody', syllable: syl, pos: 40, manual: null });
  assert.equal(args.project, project);
  const none = new Set();
  for (let pos = 0; pos < 300; pos += 1) none.add(pitchTarget(previewTargetArgs(state, { mode: 'melody', syllable: syl, pos, manual: null })).usedMode);
  assert.ok(!none.has('melody'), `None: no melody notes anywhere, so Melody uses the Chord target (${[...none]})`);
  assert.ok(none.has('chord-fallback'));
  // With the detected melody chosen, the same preview reads the detected notes when one sounds there.
  const detected = { ...project, melody: { ...project.melody, source: 'detected' } };
  const modes = new Set();
  for (let pos = 0; pos < 300; pos += 1) modes.add(pitchTarget(previewTargetArgs({ song, project: detected, melodyNotes: null }, { mode: 'melody', syllable: syl, pos, manual: null })).usedMode);
  assert.ok(modes.has('melody'), `detected source finds melody notes somewhere (${[...modes]})`);
});

test('offsetPlaceholders: st and ¢ show the project default offset, else 0', () => {
  assert.deepEqual(offsetPlaceholders({ defaults: { semitones: -3, cents: 25 } }), { semis: '-3', cents: '25' });
  assert.deepEqual(offsetPlaceholders({ defaults: {} }), { semis: '0', cents: '0' });
  assert.deepEqual(offsetPlaceholders(null), { semis: '0', cents: '0' });
});
