import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BeatGrid } from '../../src/core/grid.js';
import { hzToMidi, midiToHz, chordPcs, scalePcs, nameToPc, nearestMidiWithPc } from '../../src/core/music.js';
import { pitchTarget, pitchTargetIn, PitchContext, VOICED_MIN, DEFAULT_CONFIDENCE_THRESHOLD } from '../../src/core/pitchTarget.js';

const close = (a, b, eps = 1e-9, msg) => assert.ok(Math.abs(a - b) <= eps, msg ?? `${a} ≉ ${b}`);

function makeBeats(count = 64) {
  const beats = [];
  let t = 0.512;
  for (let i = 0; i < count; i++) { beats.push({ t, downbeat: i % 4 === 0 }); t += 0.7557 * (1 + 0.02 * Math.sin(i / 7)); }
  return beats;
}
const beats = makeBeats();
const grid = new BeatGrid(beats);

// D minor; bar chords Dm | Bb | (no chord) | A ; a key region in F major over bars 8-11.
function makeSong(extra = {}) {
  return {
    version: 1, beats,
    sections: [{ label: 'A', start_beat: 0, end_beat: 63, repeat_of: null }],
    key: { tonic: 'D', scale: 'minor', confidence: 0.8 },
    key_regions: [
      { start_beat: 0, end_beat: 32, tonic: 'D', scale: 'minor' },
      { start_beat: 32, end_beat: 48, tonic: 'F', scale: 'major' },
    ],
    chords: [
      { start_beat: 0, end_beat: 4, root: 'D', quality: 'min', confidence: 0.9 },
      { start_beat: 4, end_beat: 8, root: 'Bb', quality: 'maj', confidence: 0.9 },
      { start_beat: 12, end_beat: 16, root: 'A', quality: 'maj', confidence: 0.9 },
    ],
    melody: [
      { start_beat: 0, end_beat: 1.5, midi: 74, confidence: 0.9 },
      { start_beat: 2, end_beat: 3, midi: 69, confidence: 0.2 },
    ],
    tuning_cents: 0,
    ...extra,
  };
}
// "moth": 118.2 Hz ≈ MIDI 46.24 (Bb2 + 24 cents)
const MOTH = { id: 'c1s1', label: 'moth', start: 0.041, end: 0.233, anchor: 0.078, f0_hz: 118.2, f0_confident: true, f0_manual: false, voiced: 0.71 };
const SRC = hzToMidi(118.2);
const withF0 = (midi, voiced = 0.8) => ({ ...MOTH, f0_hz: midiToHz(midi), voiced });
const pt = (mode, pos, song = makeSong(), extra = {}) => pitchTarget({ mode, syllable: MOTH, pos, song, grid, ...extra });

test('source pitch is the syllable f0 as a float MIDI note', () => {
  const r = pt('natural', 0);
  close(r.sourceMidi, 69 + 12 * Math.log2(118.2 / 440));
  close(r.sourceMidi, 46.2447, 1e-4);
});

test('Chord: the tone of the current chord nearest the source', () => {
  const r = pt('chord', 0); // Dm: A2 (45) is nearest 46.24
  assert.equal(r.usedMode, 'chord');
  assert.equal(r.targetMidi, 45);
  close(r.shift, 45 - SRC);
  assert.equal(r.skipped, false);
  const b = pt('chord', 5.5); // Bb: Bb2 (46)
  assert.equal(b.targetMidi, 46);
  const a = pt('chord', 15.999); // A major: A2 (45) vs C#3 (49)
  assert.equal(a.targetMidi, 45);
  // Chord boundaries are [start, end): beat 4 is already Bb.
  assert.equal(pt('chord', 4).targetMidi, 46);
  assert.equal(pt('chord', 4 - 1e-9).targetMidi, 46, 'float noise at a boundary snaps (POS_EPSILON)');
  assert.equal(pt('chord', 3.99).targetMidi, 45);
});

test('Chord: a bar with no chord falls back to the key tonic (key region, then global key)', () => {
  const r = pt('chord', 9); // no chord in bar 3; key region D minor → D
  assert.equal(r.usedMode, 'key-tonic');
  assert.equal(r.reason, 'no chord');
  assert.equal(r.targetMidi, nearestMidiWithPc(SRC, [nameToPc('D')]));
  const f = pt('chord', 40); // no chord; F major region
  assert.equal(f.targetMidi, 41, 'F2 is the F nearest 46.24');
  const g = pt('chord', 50); // past every region: global key D minor
  assert.equal(g.targetMidi, 50);
  const none = pt('chord', 50, makeSong({ key: null, key_regions: [] }));
  assert.equal(none.usedMode, 'natural');
  assert.equal(none.shift, 0);
  assert.equal(none.reason, 'no chord or key');
});

test('Tuning: chord/keysnap/melody targets are offset by the song tuning; positive = sharp = higher', () => {
  for (const cents of [-12, 0, 30, 49]) {
    const song = makeSong({ tuning_cents: cents });
    for (const mode of ['chord', 'keysnap', 'melody']) {
      const r = pt(mode, 0, song);
      const frac = r.targetMidi - Math.round(r.targetMidi);
      close(frac, cents / 100, 1e-9, `${mode} @ ${cents}c: ${r.targetMidi}`);
      assert.equal(r.tuningCents, cents);
    }
  }
  const flat = pt('chord', 0, makeSong({ tuning_cents: -12 }));
  const sharp = pt('chord', 0, makeSong({ tuning_cents: 30 }));
  close(flat.targetMidi, 44.88);
  close(sharp.targetMidi, 45.30);
  assert.ok(sharp.targetMidi > flat.targetMidi);
  // Manual and Natural ignore tuning.
  const m = pitchTarget({ mode: 'manual', syllable: MOTH, pos: 0, song: makeSong({ tuning_cents: 30 }), grid, manual: { semitones: 2, cents: 0 } });
  close(m.shift, 2);
  assert.equal(m.tuningCents, 0);
  assert.equal(pt('natural', 0, makeSong({ tuning_cents: 30 })).shift, 0);
});

test('Tuning: the nearest tone is chosen in the song\'s tuned frame', () => {
  // Dm tones around 47.6 are A2 = 45 and D3 = 50 (midpoint 47.5). In a song
  // 40 cents sharp they sound at 45.4 and 50.4, so A2 is the nearer one
  // (-2.2 st) even though D3 is nearer on the A440 grid (it would be +2.8).
  const song = makeSong({ tuning_cents: 40 });
  const r = pitchTarget({ mode: 'chord', syllable: withF0(47.6), pos: 0, song, grid });
  close(r.targetMidi, 45.4);
  close(r.shift, -2.2, 1e-9);
  const naive = nearestMidiWithPc(47.6, chordPcs(nameToPc('D'), 'min')) + 0.4;
  assert.equal(naive, 50.4, 'the untuned search would have gone up');
  assert.ok(Math.abs(r.shift) < Math.abs(naive - 47.6));
});

test('Ties go down (a voice is never pushed up when down is as close)', () => {
  const r = pitchTarget({ mode: 'chord', syllable: withF0(47.5), pos: 0, song: makeSong(), grid });
  assert.equal(r.targetMidi, 45);
});

test('Key-snap: the scale tone of the key at the position nearest the source', () => {
  const r = pt('keysnap', 0); // D minor contains Bb
  assert.equal(r.usedMode, 'keysnap');
  assert.equal(r.targetMidi, 46);
  const inF = pitchTarget({ mode: 'keysnap', syllable: withF0(46.6), pos: 40, song: makeSong(), grid }); // F major region: Bb2 (46) beats C3 (48)
  assert.equal(inF.targetMidi, 46);
  const pcs = scalePcs(nameToPc('F'), 'major');
  assert.ok(pcs.includes(((inF.targetMidi % 12) + 12) % 12));
  const noKey = pt('keysnap', 0, makeSong({ key: null, key_regions: [] }));
  assert.equal(noKey.usedMode, 'natural');
  assert.equal(noKey.reason, 'no key');
});

test('Melody: the note at the position, in the octave nearest the source', () => {
  const r = pt('melody', 0.5); // D5 sounding → D3 (50) is the D nearest 46.24
  assert.equal(r.usedMode, 'melody');
  assert.equal(r.targetMidi, 50);
  // Low-confidence note counts as no note → Chord target.
  const low = pt('melody', 2.5);
  assert.equal(low.usedMode, 'chord-fallback');
  assert.equal(low.reason, 'melody note below confidence');
  assert.equal(low.targetMidi, 45);
  // No note at all → Chord.
  const none = pt('melody', 1.75);
  assert.equal(none.usedMode, 'chord-fallback');
  assert.equal(none.reason, 'no melody note');
  // No note and no chord → key tonic.
  const deep = pt('melody', 9);
  assert.equal(deep.usedMode, 'key-tonic');
  assert.match(deep.reason, /no melody note/);
  // Threshold is adjustable; MIDI notes passed in are used instead of the detected ones.
  assert.equal(pt('melody', 2.5, makeSong(), { confidenceThreshold: 0.1 }).usedMode, 'melody');
  const midi = pt('melody', 1.75, makeSong(), { melodyNotes: [{ start_beat: 1, end_beat: 2, midi: 65, confidence: 1 }] });
  assert.equal(midi.usedMode, 'melody');
  assert.equal(midi.targetMidi, 41);
  assert.equal(DEFAULT_CONFIDENCE_THRESHOLD, 0.35);
});

test('Manual: source + semitones + cents, no tuning', () => {
  const r = pitchTarget({ mode: 'manual', syllable: MOTH, pos: 0, song: makeSong({ tuning_cents: -12 }), grid, manual: { semitones: -7, cents: 25 } });
  assert.equal(r.usedMode, 'manual');
  close(r.targetMidi, SRC - 6.75);
  close(r.shift, -6.75);
  const zero = pitchTarget({ mode: 'manual', syllable: MOTH, pos: 0, song: makeSong(), grid });
  assert.equal(zero.shift, 0);
});

test('Natural: no shift', () => {
  const r = pt('natural', 0);
  assert.equal(r.shift, 0);
  assert.equal(r.targetMidi, r.sourceMidi);
  assert.equal(r.usedMode, 'natural');
  assert.equal(r.skipped, false);
});

test('Voiced under 20% or no f0: skipped with shift 0 in every mode', () => {
  for (const mode of ['chord', 'keysnap', 'melody', 'manual', 'natural']) {
    const quiet = pitchTarget({ mode, syllable: { ...MOTH, voiced: 0.19 }, pos: 0, song: makeSong(), grid, manual: { semitones: 5 } });
    assert.equal(quiet.skipped, true, mode);
    assert.equal(quiet.shift, 0);
    assert.equal(quiet.reason, 'voiced<20%');
    const unv = pitchTarget({ mode, syllable: { ...MOTH, f0_hz: null, voiced: 0.05 }, pos: 0, song: makeSong(), grid });
    assert.equal(unv.skipped, true);
    assert.equal(unv.reason, 'unvoiced');
    assert.equal(unv.sourceMidi, null);
    assert.equal(unv.shift, 0);
  }
  const edge = pitchTarget({ mode: 'chord', syllable: { ...MOTH, voiced: VOICED_MIN }, pos: 0, song: makeSong(), grid });
  assert.equal(edge.skipped, false, 'exactly 20% still shifts');
});

test('Chord data in other shapes: numeric roots and analysis quality names', () => {
  const song = makeSong({ chords: [{ start_beat: 0, end_beat: 4, root: 2, quality: 'minor' }, { start_beat: 4, end_beat: 8, root: 'A#', quality: 'major' }] });
  assert.equal(pt('chord', 0, song).targetMidi, 45);
  assert.equal(pt('chord', 4, song).targetMidi, 46);
  const bad = makeSong({ chords: [{ start_beat: 0, end_beat: 4, root: 'H', quality: 'maj' }] });
  assert.equal(pt('chord', 0, bad).usedMode, 'key-tonic', 'an unreadable chord is skipped, not thrown');
});

test('PitchContext gives the same answers as single calls (render-plan fast path)', () => {
  const song = makeSong({ tuning_cents: -12, melody: Array.from({ length: 120 }, (_, i) => ({ start_beat: i * 0.5, end_beat: i * 0.5 + 0.7, midi: 55 + (i * 5) % 17, confidence: (i % 10) / 10 })) });
  const ctx = new PitchContext({ song, confidenceThreshold: 0.35 });
  for (let i = 0; i < 400; i++) {
    const pos = (i * 0.137) % 60;
    const mode = ['chord', 'keysnap', 'melody', 'manual', 'natural'][i % 5];
    const syllable = withF0(40 + (i % 20) * 0.77);
    const manual = { semitones: (i % 7) - 3, cents: (i % 5) * 10 };
    const a = pitchTargetIn(ctx, { mode, syllable, pos, manual });
    const b = pitchTarget({ mode, syllable, pos, song, grid, manual });
    assert.deepEqual(a, b, `${mode} @ ${pos}`);
  }
});

test('Melody source None: pitchTarget with the project matches the plan (chord-fallback), review finding', () => {
  const song = makeSong();
  // Beat 0.5 has a confident detected note (D5): with no project it is used.
  assert.equal(pt('melody', 0.5).usedMode, 'melody');
  // The inspector passes state.melodyNotes, null for source None. With the
  // project, null follows melody.source as buildRenderPlan does.
  const none = pt('melody', 0.5, song, { melodyNotes: null, project: { melody: { source: null } } });
  assert.equal(none.usedMode, 'chord-fallback');
  assert.equal(none.reason, 'no melody note');
  assert.equal(none.targetMidi, pt('chord', 0.5, song).targetMidi, 'the Chord target');
  // MIDI chosen but not loaded: also no notes.
  assert.equal(pt('melody', 0.5, song, { project: { melody: { source: 'midi' } } }).usedMode, 'chord-fallback');
  // Detected: the detected melody, as before.
  assert.equal(pt('melody', 0.5, song, { project: { melody: { source: 'detected' } } }).usedMode, 'melody');
  // Notes passed in always win.
  const notes = [{ start_beat: 0, end_beat: 1, midi: 65, confidence: 1 }];
  assert.equal(pt('melody', 0.5, song, { melodyNotes: notes, project: { melody: { source: null } } }).usedMode, 'melody');
  // The same through PitchContext.
  const ctx = new PitchContext({ song, project: { melody: { source: null } } });
  assert.equal(pitchTargetIn(ctx, { mode: 'melody', syllable: MOTH, pos: 0.5 }).usedMode, 'chord-fallback');
});
