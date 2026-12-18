import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMidi, midiMelody, midiFitReport } from '../../src/analysis/midi.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures');

// ---- hand-built Standard MIDI Files ----
const vlq = (n) => { const out = [n & 0x7f]; n >>>= 7; while (n) { out.unshift((n & 0x7f) | 0x80); n >>>= 7; } return out; };
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n) => [(n >>> 8) & 255, n & 255];
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
/** events: [delta, ...bytes] */
const track = (events, { eot = true } = {}) => {
  const body = events.flatMap(([d, ...b]) => [...vlq(d), ...b]);
  if (eot) body.push(0, 0xff, 0x2f, 0);
  return [...ascii('MTrk'), ...u32(body.length), ...body];
};
const smf = (format, division, tracks) => Uint8Array.from([...ascii('MThd'), ...u32(6), ...u16(format), ...u16(tracks.length), ...u16(division), ...tracks.flat()]);
const meta = (type, bytes) => [0xff, type, ...vlq(bytes.length), ...bytes];

test('vlq helper sanity', () => {
  assert.deepEqual(vlq(0), [0]);
  assert.deepEqual(vlq(200), [0x81, 0x48]);
  assert.deepEqual(vlq(0x0fffffff), [0xff, 0xff, 0xff, 0x7f]);
});

test('format 0: running status, note-on velocity 0, tempo, time signature, sysex and meta skipping', () => {
  const bytes = smf(0, 480, [track([
    [0, ...meta(0x03, ascii('Lead'))],
    [0, ...meta(0x51, [0x07, 0xa1, 0x20])], // 500000 us per quarter
    [0, ...meta(0x58, [3, 2, 24, 8])], // 3/4
    [0, 0xf0, 5, 0x7e, 0x7f, 0x09, 0x01, 0xf7], // GM reset sysex
    [0, 0xc0, 40], // program change
    [0, 0x90, 60, 100], // C4 on
    [0, 64, 90], // running status: E4 on
    [480, 60, 0], // running status, velocity 0: C4 off
    [0, 64, 0],
    [0, ...meta(0x01, ascii('a text event'))],
    [200, 67, 70], // running status survives the meta event: G4 on, after a two-byte delta
    [240, 0x80, 67, 0], // explicit note-off
    [0, 0x91, 72, 50], // a note on channel 1 never released
    [480, 0xff, 0x7f, 2, 1, 2], // sequencer-specific meta
  ])]);
  const p = parseMidi(bytes);
  assert.equal(p.format, 0);
  assert.equal(p.ppq, 480);
  assert.equal(p.smpte, null);
  assert.deepEqual(p.tempos, [{ tick: 0, usPerQuarter: 500000 }]);
  assert.deepEqual(p.timeSigs, [{ tick: 0, numerator: 3, denominator: 4 }]);
  assert.equal(p.tracks.length, 1);
  const t = p.tracks[0];
  assert.equal(t.name, 'Lead');
  assert.equal(t.program, 40);
  assert.deepEqual(t.channels, [0, 1]);
  assert.deepEqual(t.notes.map((n) => [n.tick, n.durTicks, n.midi, n.velocity, n.channel]), [
    [0, 480, 60, 100, 0],
    [0, 480, 64, 90, 0],
    [680, 240, 67, 70, 0],
    [920, 480, 72, 50, 1], // closed at the end of its track
  ]);
  assert.deepEqual(p.warnings, []);
});

test('format 1: several tracks; overlapping notes of one key close first in, first out', () => {
  const bytes = smf(1, 96, [
    track([[0, ...meta(0x51, [0x09, 0x27, 0xc0])]]), // 600000 us: conductor track
    track([[0, ...meta(0x03, ascii('Melody'))], [0, 0x90, 72, 80], [24, 0x90, 72, 60], [24, 0x80, 72, 0], [48, 0x80, 72, 0]]),
    track([[0, 0x91, 40, 100], [96, 0x81, 40, 0]]),
  ]);
  const p = parseMidi(bytes);
  assert.equal(p.format, 1);
  assert.equal(p.tracks.length, 3);
  assert.deepEqual(p.tempos, [{ tick: 0, usPerQuarter: 600000 }]);
  assert.equal(p.tracks[0].notes.length, 0);
  assert.deepEqual(p.tracks[1].notes.map((n) => [n.tick, n.durTicks, n.velocity]), [[0, 48, 80], [24, 72, 60]]);
  assert.equal(p.tracks[2].notes[0].channel, 1);
});

test('unknown chunks are skipped; a truncated track ends quietly', () => {
  const junk = [...ascii('XFIH'), ...u32(3), 1, 2, 3];
  const t = track([[0, 0x90, 60, 100], [96, 0x80, 60, 0]]);
  const p = parseMidi(smf(1, 96, [junk, t]));
  assert.equal(p.tracks.length, 1);
  assert.equal(p.tracks[0].notes.length, 1);
  const cut = smf(0, 96, [track([[0, 0x90, 60, 100], [96, 0x80, 60, 0]], { eot: false })]);
  const p2 = parseMidi(cut.slice(0, cut.length - 2));
  assert.equal(p2.tracks[0].notes.length, 1);
  assert.equal(p2.tracks[0].notes[0].durTicks, 96);
});

test('SMPTE division is flagged and still gives a ppq', () => {
  const p = parseMidi(smf(0, (0x100 - 25) << 8 | 40, [track([[0, 0x90, 60, 100], [100, 0x80, 60, 0]])]));
  assert.deepEqual(p.smpte, { fps: 25, ticksPerFrame: 40 });
  assert.equal(p.ppq, 500);
});

test('not a MIDI file throws', () => {
  assert.throws(() => parseMidi(Uint8Array.from(ascii('RIFF....WAVEfmt '))), /MThd/);
  assert.throws(() => parseMidi(new Uint8Array(4)), /MThd/);
});

/** A parsed file built directly: notes [tick, dur, midi, vel, channel]. */
const parsed = (notes, ppq = 480) => ({ ppq, tracks: [{ index: 0, name: null, notes: notes.map(([tick, durTicks, midi, velocity = 100, channel = 0]) => ({ tick, durTicks, midi, velocity, channel })) }] });

test('melody alignment: songBeat = offset + (tick / ppq) x beatScale', () => {
  const p = parsed([[0, 480, 60], [480, 240, 62], [960, 960, 64]]);
  assert.deepEqual(midiMelody(p, { track: 0 }).map((n) => [n.start_beat, n.end_beat, n.midi, n.confidence]), [[0, 1, 60, 1], [1, 1.5, 62, 1], [2, 4, 64, 1]]);
  const m = midiMelody(p, { track: 0, offsetBeats: -2, beatScale: 0.5 });
  assert.deepEqual(m.map((n) => [n.start_beat, n.end_beat]), [[-2, -1.5], [-1.5, -1.25], [-1, 0]]);
  assert.deepEqual(midiMelody(p, { track: 0, beatScale: 2 }).map((n) => n.start_beat), [0, 2, 4]);
  assert.deepEqual(midiMelody(p, { track: 5 }), []);
});

test('chords in the track: highest by default, lowest and loudest on request', () => {
  // A triad at beat 0 (one note 10 ticks late, inside 1/32 beat = 15 ticks).
  const p = parsed([[0, 480, 60, 50], [10, 480, 64, 120], [0, 480, 67, 80]]);
  assert.equal(midiMelody(p).length, 1);
  assert.equal(midiMelody(p)[0].midi, 67);
  assert.equal(midiMelody(p, { chordPick: 'lowest' })[0].midi, 60);
  const loud = midiMelody(p, { chordPick: 'loudest' });
  // The cluster is one onset: the late note is snapped to its start, so no
  // 10-tick sliver of another chord tone comes first.
  assert.deepEqual(loud.map((n) => [n.start_beat, n.midi]), [[0, 64]]);
});

test('overlaps: the winner among sounding notes plays; a held note resumes after an interruption', () => {
  const p = parsed([[0, 960, 60], [480, 480, 64]]); // legato overlap
  assert.deepEqual(midiMelody(p).map((n) => [n.start_beat, n.end_beat, n.midi]), [[0, 1, 60], [1, 2, 64]]);
  // A held high note: with 'highest' the lower note under it is dropped.
  const held = parsed([[0, 1920, 72], [480, 240, 60], [1920, 480, 74]]);
  assert.deepEqual(midiMelody(held).map((n) => [n.start_beat, n.end_beat, n.midi]), [[0, 4, 72], [4, 5, 74]]);
  // With 'lowest' the lower note interrupts it, and the held note, still
  // sounding, comes back when it ends.
  assert.deepEqual(midiMelody(held, { chordPick: 'lowest' }).map((n) => [n.start_beat, n.end_beat, n.midi]), [[0, 1, 72], [1, 1.5, 60], [1.5, 4, 72], [4, 5, 74]]);
  // A re-struck pitch replaces itself.
  const again = parsed([[0, 960, 60], [480, 960, 60]]);
  assert.deepEqual(midiMelody(again).map((n) => [n.start_beat, n.end_beat]), [[0, 1], [1, 3]]);
  // The line never holds two notes at once.
  const busy = parsed(Array.from({ length: 40 }, (_, i) => [i * 100, 300 + (i % 3) * 200, 50 + ((i * 7) % 30), 40 + i]));
  for (const pick of ['highest', 'lowest', 'loudest']) {
    const m = midiMelody(busy, { chordPick: pick });
    for (let i = 1; i < m.length; i++) assert.ok(m[i].start_beat >= m[i - 1].end_beat - 1e-12, `${pick} overlap at ${i}`);
  }
});

test('regression: a held lower note takes over when the higher note above it ends', () => {
  // C5 over beats 0-1, E4 held over beats 0.5-4: the line is C5 then E4, not
  // C5 then silence.
  const p = parsed([[0, 480, 76], [240, 1680, 64]]);
  assert.deepEqual(midiMelody(p).map((n) => [n.start_beat, n.end_beat, n.midi]), [[0, 1, 76], [1, 4, 64]]);
  assert.deepEqual(midiMelody(p, { chordPick: 'lowest' }).map((n) => [n.start_beat, n.end_beat, n.midi]), [[0, 0.5, 76], [0.5, 4, 64]]);
  // A held note resuming for less than 1/32 beat between two others is
  // dropped rather than emitted as a sliver.
  const legato = parsed([[0, 1920, 60], [0, 480, 72], [484, 476, 74]]);
  assert.deepEqual(midiMelody(legato).map((n) => [n.start_beat, n.end_beat, n.midi]), [[0, 1, 72], [484 / 480, 2, 74], [2, 4, 60]]);
});

test('regression: a zero-length note neither sounds nor cuts the note under it', () => {
  const p = parsed([[0, 1920, 60], [480, 0, 72]]);
  assert.deepEqual(midiMelody(p).map((n) => [n.start_beat, n.end_beat, n.midi]), [[0, 4, 60]]);
  for (const pick of ['lowest', 'loudest']) assert.deepEqual(midiMelody(p, { chordPick: pick }).map((n) => [n.start_beat, n.end_beat]), [[0, 4]]);
});

test('regression: a rolled chord is one onset (each note within 1/32 beat of the previous)', () => {
  // 0, 10, 20 ticks at 480 ppq: the top note is 20 ticks (> 15) after the
  // first but 10 after the second. It used to start a new cluster and leave
  // a 1/24-beat sliver of 64 on the chord's beat.
  const p = parsed([[0, 480, 60], [10, 470, 64], [20, 460, 67]]);
  assert.deepEqual(midiMelody(p).map((n) => [n.start_beat, n.end_beat, n.midi]), [[0, 1, 67]]);
  assert.deepEqual(midiMelody(p, { chordPick: 'lowest' }).map((n) => [n.start_beat, n.midi]), [[0, 60]]);
  // A fast run (16ths: 120 ticks apart) stays separate notes.
  const run = parsed([[0, 120, 60], [120, 120, 62], [240, 120, 64], [360, 120, 65]]);
  assert.deepEqual(midiMelody(run).map((n) => [n.start_beat, n.midi]), [[0, 60], [0.25, 62], [0.5, 64], [0.75, 65]]);
  // A glissando 15 ticks a note is not folded into its first tick: clusters
  // span 1/8 beat (60 ticks) at most.
  const gliss = parsed(Array.from({ length: 12 }, (_, i) => [i * 15, 15, 60 + i]));
  assert.ok(midiMelody(gliss).length >= 3, JSON.stringify(midiMelody(gliss)));
});

test('drums are left out by default; a channel narrows a format 0 track', () => {
  const p = parsed([[0, 480, 36, 100, 9], [0, 480, 60, 100, 0], [480, 480, 48, 100, 1]]);
  assert.deepEqual(midiMelody(p).map((n) => n.midi), [60, 48]);
  assert.deepEqual(midiMelody(p, { excludeDrums: false }).map((n) => n.midi), [60, 48]);
  assert.deepEqual(midiMelody(p, { excludeDrums: false, chordPick: 'lowest' }).map((n) => n.midi), [36, 48]);
  assert.deepEqual(midiMelody(p, { channel: 1 }).map((n) => n.midi), [48]);
});

const SONG = {
  beats: Array.from({ length: 129 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 })),
  sections: [{ label: 'A', start_beat: 0, end_beat: 32 }, { label: 'B', start_beat: 32, end_beat: 64 },
    { label: 'A′', start_beat: 64, end_beat: 96 }, { label: 'B′', start_beat: 96, end_beat: 128 }],
};

test('fit report: lengths within a section pass; per-section coverage', () => {
  const notes = Array.from({ length: 60 }, (_, i) => ({ start_beat: i * 2, end_beat: i * 2 + 1 }));
  const r = midiFitReport(notes, SONG);
  assert.deepEqual(r.flags, []);
  assert.equal(r.sectionBeats, 32);
  assert.equal(r.songEndBeat, 128);
  assert.equal(r.lengthRatio, +(119 / 128).toFixed(3));
  assert.deepEqual(r.sections.map((s) => s.coverage), [0.5, 0.5, 0.5, 0.375]);
  assert.deepEqual(r.sections.map((s) => s.notes), [16, 16, 16, 12]);
});

test('fit report: flags a MIDI ending more than a section early or late, or starting before the song', () => {
  const early = midiFitReport([{ start_beat: 0, end_beat: 90 }], SONG);
  assert.deepEqual(early.flags, ['ends-early']);
  assert.match(early.messages[0], /38\.0 beats before/);
  assert.deepEqual(midiFitReport([{ start_beat: -4, end_beat: 170 }], SONG).flags, ['ends-late', 'starts-before-song']);
  assert.deepEqual(midiFitReport([{ start_beat: 0, end_beat: 100 }], SONG).flags, []);
  assert.deepEqual(midiFitReport([], SONG).flags, ['no-notes']);
});

test('fixture: the basic-pitch transcription of Hyrule Castle parses and aligns', { skip: !fs.existsSync(path.join(FIXTURES, 'hyrule_basicpitch.mid')) && 'fixtures/ missing (npm run fixtures)' }, () => {
  const p = parseMidi(fs.readFileSync(path.join(FIXTURES, 'hyrule_basicpitch.mid')));
  assert.ok(p.ppq > 0);
  const total = p.tracks.reduce((s, t) => s + t.notes.length, 0);
  assert.ok(total > 100, `${total} notes`);
  const melodic = p.tracks.find((t) => t.notes.length > 0);
  const line = midiMelody(p, { track: melodic.index });
  assert.ok(line.length > 50);
  for (let i = 1; i < line.length; i++) assert.ok(line[i].start_beat >= line[i - 1].end_beat - 1e-9);
  // The line sounds wherever the track does (it was 13% silent when a cluster
  // that lost to a held note was dropped outright).
  const spans = melodic.notes.filter((n) => n.durTicks > 0).map((n) => [n.tick / p.ppq, (n.tick + n.durTicks) / p.ppq]).sort((a, b) => a[0] - b[0]);
  let sounding = 0, reach = -Infinity;
  for (const [a, b] of spans) { const lo = Math.max(a, reach); if (b > lo) { sounding += b - lo; reach = b; } }
  for (const pick of ['highest', 'lowest', 'loudest']) {
    const covered = midiMelody(p, { track: melodic.index, chordPick: pick }).reduce((s, n) => s + n.end_beat - n.start_beat, 0);
    assert.ok(covered / sounding > 0.99, `${pick}: line covers ${(100 * covered / sounding).toFixed(1)}% of the sounding time`);
  }
  const report = midiFitReport(line, SONG);
  assert.ok(Array.isArray(report.flags));
});
