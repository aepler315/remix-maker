// New project is audio first (owner decision 2026-12-18, "Words first": "Make
// it just detect words, and have an interface for the user to quickly type the
// word, click to next, type the word, click to next"). The form asks for no
// transcript, and Create adds every clip with no slices and no words yet, so
// the Clips screen finds its words and opens the labeler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newClipJson, formProblems, CLIPS_NOTE } from '../../src/ui/screens/newProject.js';
import { buildClip } from '../../src/speech/clip.js';
import { AppState, folderTextFiles } from '../../src/ui/state.js';
import { createProject } from '../../src/core/project.js';
import { fixture, skipUnless, readWavMono } from '../speech/helpers.js';

/** 1.5 s of "speech": three 0.3 s tone bursts with silence between. */
function bursts(sr = 16000) {
  const mono = new Float32Array(Math.round(1.5 * sr));
  for (const t0 of [0.1, 0.55, 1.0]) {
    for (let i = Math.round(t0 * sr); i < Math.round((t0 + 0.3) * sr); i++) mono[i] = 0.4 * Math.sin((2 * Math.PI * 180 * i) / sr);
  }
  return { mono, sr };
}

// What the Clips screen reads as "no words yet" (clips.js: hasWordSlices, segsOf).
const hasWordSlices = (json) => (json?.syllables || []).some((s) => (s.kind ?? 'word') === 'word');
const hasWordSegments = (json) => Array.isArray(json?.word_segments);

test('a new project clip has no slices, no labels, no transcript and no word_segments', async () => {
  const { mono, sr } = bursts();
  const json = await newClipJson({ id: 'c1', audio: 'take.wav', sampleRate: sr, mono });
  assert.deepEqual(json.syllables, [], 'no slices: the old create proposed envelope cuts here');
  assert.equal(json.transcript, '', 'no transcript');
  assert.deepEqual(json.words, [], 'no words');
  assert.equal(json.word_segments, undefined, 'no word segments: Clips detects them');
  assert.equal(json.word_source, undefined);
  assert.equal(json.id, 'c1');
  assert.equal(json.audio, 'take.wav');
  assert.equal(json.sample_rate, sr);
  assert.equal(json.duration_s, 1.5, 'duration from the audio');
  assert.equal(hasWordSlices(json), false, 'Clips sees no word slices (no "Label this clip word by word?" question)');
  assert.equal(hasWordSegments(json), false, 'Clips sees no words yet');
});

test('the new project clip is the json Add clip on the Clips screen builds', async () => {
  const { mono, sr } = bursts();
  const ours = await newClipJson({ id: 'c2', audio: 'b.wav', sampleRate: sr, mono });
  // clips.js addClipNow: buildClip({ id, audio, sampleRate, transcript: '', slices: [], mono })
  const theirs = buildClip({ id: 'c2', audio: 'b.wav', sampleRate: sr, transcript: '', slices: [], mono });
  assert.deepEqual(ours, theirs);
});

test('clip1: no slices even for real speech (fixture)', { skip: skipUnless('clip1.wav') }, async () => {
  const { sampleRate, mono } = readWavMono(fixture('clip1.wav'));
  const json = await newClipJson({ id: 'c1', audio: 'clip1.wav', sampleRate, mono });
  assert.equal(json.syllables.length, 0);
  assert.equal(json.transcript, '');
  assert.ok(Math.abs(json.duration_s - mono.length / sampleRate) < 1e-6);
});

test('a clip with audio and nothing typed is not a problem: no "has no transcript" note', () => {
  const file = { name: 'clip1.wav' };
  const r = formProblems({ song: { error: null }, clips: [{ file, error: null }], stems: [] });
  assert.deepEqual(r, { blockers: [], warns: [] });
  assert.ok(!r.warns.some((w) => /transcript/i.test(w)));
});

test('form problems: the song blocks, undecodable files and no clip are notes', () => {
  assert.deepEqual(formProblems({ song: null, clips: [{ file: null }] }).blockers, ['Pick the song']);
  assert.deepEqual(formProblems({ song: { error: 'bad' }, clips: [] }).blockers, ['The song cannot be decoded']);
  assert.deepEqual(formProblems({ song: {}, clips: [{ file: null, error: null }] }).warns, ['no speech clip yet']);
  const r = formProblems({
    song: {},
    clips: [{ file: { name: 'a.wav' }, error: 'nope' }, { file: { name: 'b.wav' }, error: null }],
    stems: [{ file: { name: 'bed.flac' }, error: 'nope' }],
  });
  assert.deepEqual(r.blockers, []);
  assert.deepEqual(r.warns, ['a.wav cannot be decoded and will be left out', 'bed.flac cannot be decoded and will be left out']);
});

test('the clips panel says the words are typed in the Map voice tab after they are found', () => {
  assert.match(CLIPS_NOTE, /Map voice tab/);
  assert.match(CLIPS_NOTE, /finds the words/);
  assert.doesNotMatch(CLIPS_NOTE, /transcript|What is said|moth\.er/i, 'no transcript is asked for');
});

test('a project with a clip that has no syllables yet opens, saves and places nothing without throwing', async () => {
  const { mono, sr } = bursts();
  const json = await newClipJson({ id: 'c1', audio: 'take.wav', sampleRate: sr, mono });
  const beats = Array.from({ length: 41 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 }));
  const song = {
    title: 'Mini', audio: 'mini.wav', sample_rate: 44100, duration_s: 20.5, bpm: 120, beats,
    sections: [{ label: 'A', start_beat: 0, end_beat: 40 }], chords: [], melody: [],
    key: { tonic: 'C', scale: 'major', confidence: 0.8 }, grid_verified: false,
  };
  const buf = { numberOfChannels: 1, length: mono.length, sampleRate: sr, duration: mono.length / sr, getChannelData: () => mono };
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  const state = new AppState();
  state.load({ folder: { id: 'p', name: 'P' }, files: {}, song, clips: [{ json, buffer: buf }], project, songBuffer: buf });
  // The folder text round-trips (what the store keeps and the next open parses).
  const files = folderTextFiles({ song, project: state.project, clips: state.clips });
  assert.deepEqual(JSON.parse(files['clip_c1.json']), json);
  // The editor's keys on an unlabelled clip: a message, no event, no throw.
  const placed = state.act('placeNext');
  assert.equal(state.project.events.length, 0);
  assert.ok(placed?.message, `placeNext says why nothing was placed (${placed?.message})`);
  assert.equal(state.plan.length, 0, 'nothing to render');
});
