import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRatio, fmtRatio, chordMatchBySection, sectionVerdicts, midiTracks, bestTrack, trackLabel, midiBpm } from '../../src/ui/screens/mix.js';
import { parseMidi } from '../../src/analysis/midi.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('parseRatio accepts decimals, fractions, colons and x/× marks', () => {
  assert.equal(parseRatio('0.649'), 0.649);
  assert.equal(parseRatio('.5'), 0.5);
  assert.equal(parseRatio('2/3'), 2 / 3);
  assert.equal(parseRatio('1:2'), 0.5);
  assert.equal(parseRatio(' 77.9 / 120 '), 77.9 / 120);
  assert.equal(parseRatio('x2'), 2);
  assert.equal(parseRatio('×0.5'), 0.5);
  assert.equal(parseRatio('2×'), 2);
  assert.equal(parseRatio('0.5x'), 0.5);
});

test('parseRatio rejects zero, negative, divide-by-zero and junk', () => {
  for (const bad of ['0', '0/5', '1/0', '-1', '-0.5', '', '   ', 'abc', '1/2/3', '2x2', null, undefined]) {
    assert.equal(parseRatio(bad), null, String(bad));
  }
});

test('fmtRatio rounds to 4 places and round-trips through parseRatio', () => {
  assert.equal(fmtRatio(0.6490833), '0.6491');
  assert.equal(fmtRatio(2), '2');
  assert.equal(fmtRatio(NaN), '');
  assert.equal(parseRatio(fmtRatio(1 / 3)), 0.3333);
});

const song = {
  sections: [
    { label: 'A', start_beat: 0, end_beat: 8 },
    { label: 'B', start_beat: 8, end_beat: 16 },
    { label: 'C', start_beat: 16, end_beat: 24 },
  ],
  // C major throughout.
  chords: [{ root: 'C', quality: 'maj', start_beat: 0, end_beat: 24 }],
};

test('chordMatchBySection: share of note time on chord tones, per section', () => {
  const notes = [
    { start_beat: 0, end_beat: 4, midi: 60 }, // C: on
    { start_beat: 4, end_beat: 8, midi: 61 }, // C#: off
    { start_beat: 8, end_beat: 16, midi: 64 }, // E: on
    { start_beat: 14, end_beat: 18, midi: 62 }, // D across B/C: off, split by section
  ];
  const m = chordMatchBySection(notes, song);
  assert.ok(m instanceof Float64Array);
  assert.equal(m.length, 3);
  assert.equal(m[0], 0.5);
  // B: 8 beats of E on + 2 beats of D off.
  assert.equal(m[1], 8 / 10);
  // C: only the 2 beats of D, off.
  assert.equal(m[2], 0);
});

test('chordMatchBySection: NaN where no note sounds, empty inputs give all NaN', () => {
  const m = chordMatchBySection([{ start_beat: 0, end_beat: 2, midi: 67 }], song);
  assert.equal(m[0], 1);
  assert.ok(Number.isNaN(m[1]) && Number.isNaN(m[2]));
  assert.ok([...chordMatchBySection([], song)].every(Number.isNaN));
  assert.ok([...chordMatchBySection(null, { sections: song.sections })].every(Number.isNaN));
  assert.equal(chordMatchBySection([], {}).length, 0);
});

test('sectionVerdicts: empty, few notes and off-chord sections warn; the rest stay ok', () => {
  const report = {
    midiStartBeat: 8, midiEndBeat: 16,
    sections: [
      { label: 'A', notes: 0, coverage: 0 }, // before the MIDI starts
      { label: 'B', notes: 20, coverage: 0.9 },
      { label: 'C', notes: 20, coverage: 0.9 },
      { label: 'D', notes: 2, coverage: 0.1 },
    ],
  };
  const songD = { sections: [...song.sections, { label: 'D', start_beat: 24, end_beat: 32 }] };
  const v = sectionVerdicts(report, Float64Array.from([NaN, 0.8, 0.3, NaN]), songD);
  assert.deepEqual(v.map((x) => x.status), ['empty', 'ok', 'warn', 'warn']);
  assert.equal(v[0].why, 'before the MIDI starts');
  assert.match(v[2].why, /miss the chords/);
  assert.equal(v[3].why, 'few MIDI notes');
  // Every verdict keeps its index and label: sections stay usable one by one.
  assert.deepEqual(v.map((x) => x.index), [0, 1, 2, 3]);
});

test('sectionVerdicts: a section after the MIDI ends says so', () => {
  const report = { midiStartBeat: 0, midiEndBeat: 8, sections: [{ label: 'A', notes: 10, coverage: 1 }, { label: 'B', notes: 0, coverage: 0 }] };
  const v = sectionVerdicts(report, Float64Array.from([0.7, NaN]), song);
  assert.equal(v[1].status, 'empty');
  assert.equal(v[1].why, 'after the MIDI ends');
});

test('midiTracks / bestTrack: drums and zero-length notes are not melody', () => {
  const parsed = {
    tracks: [
      { index: 0, name: 'Conductor', notes: [], channels: [] },
      { index: 1, name: 'Lead', program: 80, channels: [0], notes: [
        { midi: 72, durTicks: 10, channel: 0 }, { midi: 60, durTicks: 10, channel: 0 }, { midi: 65, durTicks: 0, channel: 0 }] },
      { index: 2, name: 'Kit', channels: [9], notes: Array.from({ length: 50 }, () => ({ midi: 36, durTicks: 5, channel: 9 })) },
    ],
    tempos: [{ tick: 0, usPerQuarter: 500000 }],
  };
  const t = midiTracks(parsed);
  assert.equal(t[1].notes, 2);
  assert.equal(t[1].lo, 60);
  assert.equal(t[1].hi, 72);
  assert.equal(t[1].family, 'Synth lead');
  assert.equal(t[2].notes, 0);
  assert.equal(t[2].drums, 50);
  assert.equal(t[2].family, 'Drums');
  assert.equal(bestTrack(parsed), 1);
  assert.strictEqual(midiTracks(parsed), t, 'cached per parsed object');
  assert.match(trackLabel(t[1]), /^Track 2 · Lead · 2 notes · /);
  assert.match(trackLabel(t[2]), /no notes \(50 drum notes\)/);
  assert.equal(midiBpm(parsed), 120);
  assert.equal(bestTrack({ tracks: [] }), 0);
  assert.deepEqual(midiTracks(null), []);
});

test('midiTracks on the Hyrule Castle transcription', { skip: !fs.existsSync(path.join(ROOT, 'fixtures/hyrule_basicpitch.mid')) && 'fixture missing' }, () => {
  const parsed = parseMidi(new Uint8Array(fs.readFileSync(path.join(ROOT, 'fixtures/hyrule_basicpitch.mid'))));
  const t = midiTracks(parsed);
  const best = bestTrack(parsed);
  assert.ok(t.find((x) => x.index === best).notes > 0);
  for (const x of t) if (x.notes) assert.ok(x.lo <= x.hi);
});

test('barNudgeBeats: a bar is the full bar the offset moves through, never a pickup (M6)', async () => {
  const { BeatGrid } = await import('../../src/core/grid.js');
  const { barNudgeBeats } = await import('../../src/ui/screens/mix.js');
  // A 3-beat pickup, then 4/4 (Hyrule's shape), then one 2/4 bar, then 4/4 again.
  const down = new Set([3, 7, 11, 15, 17, 21, 25]);
  const beats = Array.from({ length: 30 }, (_, i) => ({ t: 0.5 * i, downbeat: down.has(i) }));
  const g = new BeatGrid(beats);
  assert.equal(g.barAt(2.25).meter, 3, 'the fixture has a 3-beat pickup');
  assert.equal(barNudgeBeats(g, 2.25, 1), 4, '+bar at 2.25 (in the pickup) moves a 4/4 bar');
  assert.equal(barNudgeBeats(g, 2.25, -1), 4);
  assert.equal(barNudgeBeats(g, 0, 1), 4, 'offset 0 sits in the pickup');
  assert.equal(barNudgeBeats(g, -5, -1), 4, 'before the song');
  assert.equal(barNudgeBeats(g, 5.25, 1), 4);
  assert.equal(barNudgeBeats(g, 15, 1), 2, 'the 2/4 bar under the offset');
  assert.equal(barNudgeBeats(g, 17, -1), 2, '−bar from the downbeat after the 2/4 bar moves back through it');
  assert.equal(barNudgeBeats(g, 17, 1), 4);
  assert.equal(barNudgeBeats(null, 3, 1), 4);
  // +bar then −bar returns to the start, keeping bar phase.
  const off = 2.25;
  const up = off + barNudgeBeats(g, off, 1);
  assert.equal(up, 6.25);
  assert.equal(up - barNudgeBeats(g, up, -1), off);
});
