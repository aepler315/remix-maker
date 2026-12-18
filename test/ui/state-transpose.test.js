// AppState.setSyllableTranspose: the per-syllable default semitone tick
// (clip json syllables[i].transpose_st), undoable in the editor history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppState } from '../../src/ui/state.js';
import { createProject } from '../../src/core/project.js';

function open() {
  const beats = Array.from({ length: 33 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 }));
  const song = {
    title: 'Mini', audio: 'mini.wav', sample_rate: 44100, duration_s: 16.25, bpm: 120, beats,
    sections: [{ label: 'A', start_beat: 0, end_beat: 32, repeat_of: null }],
    chords: [{ start_beat: 0, end_beat: 32, root: 'C', quality: 'maj' }],
    melody: [], key: { tonic: 'C', scale: 'major', confidence: 0.8 }, key_regions: [], grid_verified: false,
  };
  const clip = {
    id: 'c1', audio: 'c1.wav', sample_rate: 44100, duration_s: 1, transcript: 'one two',
    syllables: [0, 1].map((i) => ({ id: `c1s${i + 1}`, label: `s${i + 1}`, kind: 'word', start: i * 0.5, end: (i + 1) * 0.5, anchor: i * 0.5 + 0.05, f0_hz: 220, voiced: 0.8 })),
  };
  const buf = { numberOfChannels: 1, length: 16, sampleRate: 44100, duration: 16 / 44100, getChannelData: () => new Float32Array(16) };
  const state = new AppState();
  state.journalStorage = null;
  state.load({
    folder: { id: 'p', name: 'P' }, files: {}, song, clips: [{ json: clip, buffer: buf }],
    project: createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] }), songBuffer: buf,
  });
  return state;
}
const done = (state) => clearTimeout(state._saveTimer);

test('setSyllableTranspose: sets the clip field in place, re-plans every placement of the syllable, emits clips', () => {
  const state = open();
  state.act('placeNext'); // c1s1 @ 0
  state.act('placeNext'); // c1s2 @ 1
  state.act('pick', 'c1s1'); // c1s1 @ 2
  const json = state.clipById('c1').json;
  const before = state.plan.map((e) => e.pitch.shift);
  const seen = [];
  state.subscribe('clips', (d) => seen.push(d));
  const r = state.setSyllableTranspose('c1', 'c1s1', 2);
  assert.deepEqual(r, { clipId: 'c1', syllableId: 'c1s1', from: 0, to: 2, placements: 2 });
  assert.equal(state.clipById('c1').json, json, 'the clip json keeps its identity');
  assert.equal(json.syllables[0].transpose_st, 2);
  assert.deepEqual(seen, [{ clipId: 'c1', syllableId: 'c1s1', reason: 'transpose', transpose_st: 2 }]);
  const after = state.plan.map((e) => e.pitch.shift);
  const sids = state.plan.map((e) => e.syllableId);
  sids.forEach((s, i) => assert.ok(Math.abs(after[i] - before[i] - (s === 'c1s1' ? 2 : 0)) < 1e-9, `${s}`));
  assert.equal(state.dirty, true);
  assert.ok(state.textFiles()['clip_c1.json'].includes('"transpose_st": 2'), 'saved with the clip');
  done(state);
});

test('setSyllableTranspose: one undo step (Ctrl+Z restores the old value and re-plans); redo re-applies', () => {
  const state = open();
  state.act('placeNext');
  const base = state.plan[0].pitch.shift;
  state.setSyllableTranspose('c1', 'c1s1', -1);
  assert.ok(Math.abs(state.plan[0].pitch.shift - (base - 1)) < 1e-9);
  state.act('undo');
  assert.equal('transpose_st' in state.clipById('c1').json.syllables[0], false, '0 removes the field');
  assert.ok(Math.abs(state.plan[0].pitch.shift - base) < 1e-9, 'the plan was dropped on undo');
  state.act('redo');
  assert.equal(state.clipById('c1').json.syllables[0].transpose_st, -1);
  assert.ok(Math.abs(state.plan[0].pitch.shift - (base - 1)) < 1e-9);
  // Undo the tick, then the placement: the history is intact.
  state.act('undo');
  state.act('undo');
  assert.equal(state.project.events.length, 0);
  done(state);
});

test('setSyllableTranspose: clamps to ±24, ignores a no-op, throws on an unknown clip or syllable', () => {
  const state = open();
  assert.equal(state.setSyllableTranspose('c1', 'c1s2', 99).to, 24);
  assert.equal(state.setSyllableTranspose('c1', 'c1s2', 24), null);
  assert.throws(() => state.setSyllableTranspose('c9', 'c9s1', 1), /No clip/);
  assert.throws(() => state.setSyllableTranspose('c1', 'c1s9', 1), /No syllable/);
  done(state);
});
