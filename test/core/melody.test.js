import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectedMelody, noteAt, notesInRange, MelodyIndex, resolveMelodyNotes, noteConfidence } from '../../src/core/melody.js';
import { createProject } from '../../src/core/project.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('detectedMelody: song.json melody validated, sorted, confidence defaulted to 1', () => {
  const song = {
    melody: [
      { start_beat: 4, end_beat: 5, midi: 62, confidence: 0.4 },
      { start_beat: 0, end_beat: 1.5, midi: 62 }, // spec's song.json has no confidence field
      { start_beat: 2, end_beat: 2, midi: 60 }, // empty: dropped
      { start_beat: 3, end_beat: 4, midi: null }, // no pitch: dropped
      { start_beat: 1.5, end_beat: 2, midi: 64, confidence: null },
    ],
  };
  const notes = detectedMelody(song);
  assert.deepEqual(notes.map((n) => n.start_beat), [0, 1.5, 4]);
  assert.deepEqual(notes.map((n) => n.confidence), [1, 1, 0.4]);
  assert.deepEqual(detectedMelody({}), []);
  assert.deepEqual(detectedMelody(null), []);
  assert.equal(noteConfidence({ confidence: 0 }), 0);
  assert.equal(noteConfidence({}), 1);
});

test('noteAt: [start_beat, end_beat), highest wins, confidence filter', () => {
  const notes = [
    { start_beat: 0, end_beat: 2, midi: 60, confidence: 1 },
    { start_beat: 1, end_beat: 3, midi: 67, confidence: 0.2 },
    { start_beat: 2, end_beat: 4, midi: 64, confidence: 0.9 },
  ];
  assert.equal(noteAt(notes, 0).midi, 60);
  assert.equal(noteAt(notes, 1.5).midi, 67, 'highest of the two sounding');
  assert.equal(noteAt(notes, 1.5, { minConfidence: 0.35 }).midi, 60, 'a low-confidence note does not mask a confident one');
  assert.equal(noteAt(notes, 2).midi, 67, 'the 0-2 note has ended at 2');
  assert.equal(noteAt(notes, 3).midi, 64);
  assert.equal(noteAt(notes, 4), null, 'end is exclusive');
  assert.equal(noteAt(notes, -0.5), null);
  assert.equal(noteAt([], 1), null);
});

test('MelodyIndex matches noteAt on dense overlapping notes', () => {
  // Deterministic pseudo-random notes with overlaps and a few long holds.
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const notes = [];
  for (let i = 0; i < 1500; i++) {
    const s = rnd() * 400;
    const len = rnd() < 0.02 ? 10 + rnd() * 30 : 0.1 + rnd() * 1.5;
    notes.push({ start_beat: Math.round(s * 16) / 16, end_beat: Math.round((s + len) * 16) / 16 + 0.0625, midi: 48 + Math.floor(rnd() * 36), confidence: rnd() });
  }
  const idx = new MelodyIndex(notes);
  assert.equal(idx.length, notes.length);
  for (let q = 0; q < 4000; q++) {
    const pos = q % 3 === 0 ? Math.round(rnd() * 400 * 16) / 16 : rnd() * 410 - 5; // grid-exact and arbitrary
    for (const minConfidence of [-Infinity, 0.35]) {
      const a = noteAt(notes, pos, { minConfidence });
      const b = idx.at(pos, minConfidence);
      assert.equal(b?.midi ?? null, a?.midi ?? null, `pos ${pos} min ${minConfidence}`);
      if (a) assert.ok(b.start_beat <= pos + 1e-6 && b.end_beat > pos);
    }
  }
});

test('notesInRange: notes overlapping a span, for the overlay', () => {
  const notes = [
    { start_beat: 0, end_beat: 1, midi: 60 },
    { start_beat: 1, end_beat: 2, midi: 62 },
    { start_beat: 5, end_beat: 9, midi: 64 },
  ];
  assert.deepEqual(notesInRange(notes, 1, 6).map((n) => n.midi), [62, 64]);
  assert.deepEqual(notesInRange(notes, 9, 10), []);
});

test('resolveMelodyNotes: MIDI notes win; source None (null) or an unloaded MIDI gives none; "detected" gives detected', () => {
  const song = { melody: [{ start_beat: 0, end_beat: 1, midi: 62, confidence: 0.8 }] };
  const p = createProject({ clipIds: ['c1'] });
  const midi = [{ start_beat: 0, end_beat: 4, midi: 65, confidence: 1 }];
  assert.equal(resolveMelodyNotes({ project: p, song, midiNotes: midi }), midi);
  // Acceptance M6: the Mix screen's None promises the Chord target.
  assert.deepEqual(resolveMelodyNotes({ project: p, song }), [], 'source null (None) → no notes');
  assert.equal(resolveMelodyNotes({ song }).length, 1, 'no project (standalone pitchTarget) → detected');
  p.melody.source = 'midi';
  assert.deepEqual(resolveMelodyNotes({ project: p, song }), []);
  p.melody.source = 'detected';
  assert.equal(resolveMelodyNotes({ project: p, song })[0].midi, 62);
});

test('real MIDI fixture: aligned notes index and look up quickly (skips without fixtures)', async (t) => {
  const file = path.join(ROOT, 'fixtures', 'hyrule_basicpitch.mid');
  if (!fs.existsSync(file)) { t.skip('fixtures/ missing (npm run fixtures)'); return; }
  let midiMod;
  try {
    midiMod = await import('../../src/analysis/midi.js');
  } catch (err) {
    // Only a missing module is a skip; a broken one must fail loudly.
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && /analysis[\\/]midi\.js/.test(String(err.message))) { t.skip('src/analysis/midi.js not available yet'); return; }
    throw err;
  }
  if (typeof midiMod.parseMidi !== 'function' || typeof midiMod.midiMelody !== 'function') { t.skip('midi.js has no parseMidi/midiMelody yet'); return; }
  const parsed = midiMod.parseMidi(new Uint8Array(fs.readFileSync(file)));
  const track = parsed.tracks.reduce((best, tr) => (tr.notes.length > (best?.notes.length ?? -1) ? tr : best), null);
  const notes = midiMod.midiMelody(parsed, { track: track.index, offsetBeats: 0, beatScale: 1, chordPick: 'highest' });
  assert.ok(notes.length > 50, `${notes.length} notes`);
  const idx = new MelodyIndex(notes);
  const end = notes[notes.length - 1].end_beat;
  let hits = 0;
  const t0 = performance.now();
  for (let i = 0; i < 20000; i++) {
    const pos = (i / 20000) * end;
    const a = idx.at(pos);
    if (a) hits++;
    if (i % 97 === 0) assert.equal(a?.midi ?? null, noteAt(notes, pos)?.midi ?? null);
  }
  t.diagnostic(`${notes.length} MIDI notes, 20000 lookups in ${(performance.now() - t0).toFixed(1)} ms, ${hits} hits`);
  assert.ok(hits > 0);
});
