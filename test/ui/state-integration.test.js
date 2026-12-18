// AppState fixes made at integration: a replaced MIDI leaves the folder,
// applyGridEdit's identity test covers every position it could move, and
// setViewSection emits 'view'.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppState } from '../../src/ui/state.js';
import { createProject } from '../../src/core/project.js';

function open() {
  const beats = Array.from({ length: 401 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 }));
  const song = {
    title: 'Mini', audio: 'mini.wav', sample_rate: 44100, duration_s: 200.5, bpm: 120, beats,
    sections: [{ label: 'A', start_beat: 0, end_beat: 200 }, { label: 'B', start_beat: 200, end_beat: 400 }],
    chords: [], melody: [], key: { tonic: 'C', scale: 'major', confidence: 0.8 }, grid_verified: false,
  };
  const clip = {
    id: 'c1', audio: 'c1.wav', sample_rate: 44100, duration_s: 1, transcript: 'one two',
    syllables: [0, 1].map((i) => ({ id: `c1s${i + 1}`, label: `s${i + 1}`, kind: 'word', start: i * 0.5, end: (i + 1) * 0.5, anchor: i * 0.5 + 0.05 })),
  };
  const buf = { numberOfChannels: 1, length: 16, sampleRate: 44100, duration: 16 / 44100, getChannelData: () => new Float32Array(16) };
  const state = new AppState();
  state.load({
    folder: { id: 'p', name: 'P' }, files: {}, song, clips: [{ json: clip, buffer: buf }],
    project: createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] }), songBuffer: buf,
  });
  return state;
}

test('replacing the MIDI drops the old file from the project folder', () => {
  const state = open();
  state.setMidi({ name: 'a.mid', file: new Uint8Array([1]) });
  assert.ok(state.files['a.mid']);
  state.setMidi({ name: 'b.mid', file: new Uint8Array([2]) });
  assert.equal(state.files['a.mid'], undefined);
  assert.ok(state.files['b.mid']);
  state.setMidi({ name: 'b.mid', file: new Uint8Array([3]) });
  assert.ok(state.files['b.mid'], 'reloading the same name keeps it');
});

test('a grid map that moves only positions past beat 100 is applied', () => {
  const state = open();
  state.act('setCursor', 150);
  state.act('placeNext');
  const before = state.project.events.map((e) => e.pos);
  assert.deepEqual(before, [150]);
  // Leaves 0, 1.5, 7.25 and 100 alone (the old four-point probe) but moves 150.
  const map = (p) => (p > 120 ? p + 3 : p);
  state.applyGridEdit({ beats: state.song.beats, mapPos: map });
  assert.deepEqual(state.project.events.map((e) => e.pos), [153]);
});

test('a map that moves nothing is treated as the identity', () => {
  const state = open();
  state.act('setCursor', 10);
  state.act('placeNext');
  let events = 0;
  state.addEventListener('events', () => events++);
  state.applyGridEdit({ beats: state.song.beats, mapPos: (p) => (p > 1000 ? p + 1 : p) });
  assert.equal(events, 0);
});

test('a map that moves only a hold end is applied and rescales the hold', () => {
  const state = open();
  state.act('setCursor', 10);
  state.act('placeNext');
  state.project.events[0].hold = 4; // sounds from beat 10 to beat 14
  // A monotonic bump inside (12, 20): every other probed point (0, the event
  // at 10, the cursor, the section bounds) stays put, so only the hold end
  // (14 -> 15.5) shows that the map is not the identity.
  const bump = (p) => (p <= 12 || p >= 20 ? p : p + ((p - 12) * (20 - p)) / 8);
  state.applyGridEdit({ beats: state.song.beats, mapPos: bump });
  const e = state.project.events[0];
  assert.equal(e.pos, 10);
  assert.equal(e.hold, 5.5);
});

test('setViewSection emits view only on a change', () => {
  const state = open();
  const seen = [];
  state.addEventListener('view', (e) => seen.push(e.detail.section));
  state.setViewSection(1);
  state.setViewSection(1);
  state.setViewSection(0);
  assert.deepEqual(seen, [1, 0]);
});
