// AppState fixes from the core-state integrator pass: applyGridEdit keeps
// holds in beat units, recomputes the tempo curve and snaps spans for every
// caller; the loop cursor stays inside the song; setMix replaces the mix.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppState } from '../../src/ui/state.js';
import { createProject } from '../../src/core/project.js';
import { doubleTempo, halveTempo } from '../../src/core/gridEdit.js';
import { tempoCurve } from '../../src/analysis/songJson.js';

function open() {
  const beats = Array.from({ length: 65 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 }));
  const song = {
    title: 'Mini', audio: 'mini.wav', sample_rate: 44100, duration_s: 32.25, bpm: 120, beats,
    sections: [{ label: 'A', start_beat: 0, end_beat: 32, repeat_of: null }, { label: 'B', start_beat: 32, end_beat: 64, repeat_of: null }],
    chords: [{ start_beat: 0, end_beat: 4, root: 'C', quality: 'maj' }, { start_beat: 4, end_beat: 9, root: 'G', quality: 'maj' }],
    melody: [], key: { tonic: 'C', scale: 'major', confidence: 0.8 },
    key_regions: [{ start_beat: 0, end_beat: 33, tonic: 'C', scale: 'major' }, { start_beat: 33, end_beat: 64, tonic: 'G', scale: 'major' }],
    grid_verified: false,
  };
  const clip = {
    id: 'c1', audio: 'c1.wav', sample_rate: 44100, duration_s: 1, transcript: 'one two',
    syllables: [0, 1].map((i) => ({ id: `c1s${i + 1}`, label: `s${i + 1}`, kind: 'word', start: i * 0.5, end: (i + 1) * 0.5, anchor: i * 0.5 + 0.05 })),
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

test('applyGridEdit: a double tempo scales a hold with its position (beat units)', () => {
  const state = open();
  state.act('setCursor', 8);
  state.act('placeNext');
  state.act('hold');
  assert.equal(state.project.events[0].hold, 2);
  const r = doubleTempo(state.song.beats);
  state.applyGridEdit({ beats: r.beats, mapPos: r.mapPos });
  const e = state.project.events[0];
  assert.equal(e.pos, 16);
  assert.equal(e.hold, 4, 'the hold still ends on the same musical moment');
  done(state);
});

test('applyGridEdit: song.tempo_curve follows the new beats, map or not', () => {
  const state = open();
  const r = doubleTempo(state.song.beats);
  state.applyGridEdit({ beats: r.beats, mapPos: r.mapPos });
  assert.deepEqual(state.song.tempo_curve, tempoCurve(r.beats));
  assert.equal(state.song.tempo_curve[0].bpm, 240);
  // An index-preserving edit (no map): the last beat moves later.
  const slower = state.song.beats.map((b, i) => (i === state.song.beats.length - 1 ? { ...b, t: b.t + 0.25 } : b));
  state.applyGridEdit({ beats: slower, mapPos: null });
  assert.deepEqual(state.song.tempo_curve, tempoCurve(slower));
  done(state);
});

test('applyGridEdit: sections, chords and key regions land back on whole beats (sections tile the grid)', () => {
  const state = open();
  const r = halveTempo(state.song.beats, { phase: 1 });
  state.applyGridEdit({ beats: r.beats, mapPos: r.mapPos });
  const whole = (list) => list.every((o) => Number.isInteger(o.start_beat) && Number.isInteger(o.end_beat) && o.start_beat >= 0);
  assert.ok(whole(state.song.sections), JSON.stringify(state.song.sections));
  assert.ok(whole(state.song.chords), JSON.stringify(state.song.chords));
  assert.ok(whole(state.song.key_regions), JSON.stringify(state.song.key_regions));
  assert.equal(state.song.sections[0].start_beat, 0);
  assert.equal(state.song.sections.at(-1).end_beat, state.song.beats.length - 1);
  for (let i = 1; i < state.song.sections.length; i++) assert.equal(state.song.sections[i].start_beat, state.song.sections[i - 1].end_beat);
  done(state);
});

test('the loop cursor stays inside the song: setCursor and held Space stop at its end', () => {
  const state = open();
  const end = state.grid.posAt(state.song.duration_s);
  assert.equal(end, 64.5);
  state.act('setCursor', 100);
  assert.equal(state.loop.cursor, end);
  state.act('setCursor', 63);
  for (let k = 0; k < 6; k++) state.act('placeNext');
  assert.equal(state.loop.cursor, end);
  assert.ok(state.project.events.every((e) => e.pos <= end));
  state.act('setCursor', -4);
  assert.equal(state.loop.cursor, 0);
  done(state);
});

test('setMix replaces project.mix, so an old reference keeps its values', () => {
  const state = open();
  const old = state.project.mix;
  const seen = [];
  state.subscribe('mix', (m) => seen.push(m));
  state.setMix({ song_gain_db: -6 });
  assert.notEqual(state.project.mix, old);
  assert.equal(old.song_gain_db, 0, 'the old object is untouched');
  assert.equal(state.project.mix.song_gain_db, -6);
  assert.equal(state.project.mix.duck_db, 3, 'other fields carried over');
  assert.equal(seen[0], state.project.mix);
  done(state);
});

test('setSongField: new beats recompute the tempo curve; a new duration moves the loop end', () => {
  const state = open();
  const faster = state.song.beats.map((b) => ({ ...b, t: b.t * 0.5 }));
  state.setSongField('beats', faster);
  assert.deepEqual(state.song.tempo_curve, tempoCurve(faster));
  assert.equal(state.song.tempo_curve[0].bpm, 240);
  state.setSongField('duration_s', 10);
  state.act('setCursor', 100);
  assert.equal(state.loop.cursor, state.grid.posAt(10));
  done(state);
});
