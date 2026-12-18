import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PC_SHARP, PC_FLAT, SCALES, CHORD_INTERVALS, mod12, nameToPc, keyPrefersFlats, pcName, hzToMidi, midiToHz, midiName,
  scalePcs, chordPcs, nearestMidiWithPc, nearestOctaveOf,
} from '../../src/core/music.js';

test('mod12 wraps negatives and rounds', () => {
  assert.equal(mod12(14), 2);
  assert.equal(mod12(-1), 11);
  assert.equal(mod12(-13), 11);
  assert.equal(mod12(11.6), 0);
  assert.equal(mod12(0), 0);
});

test('nameToPc reads sharps, flats, unicode accidentals and lower case', () => {
  const cases = {
    C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, Fb: 4, 'E#': 5, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8,
    A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11, 'B#': 0, 'C♯': 1, 'B♭': 10, bb: 10, 'f#': 6, ' D ': 2, Bbb: 9, 'C##': 2,
  };
  for (const [name, pc] of Object.entries(cases)) assert.equal(nameToPc(name), pc, name);
  for (const bad of ['H', '', 'C#x', 'Do', null, '1']) assert.throws(() => nameToPc(bad), /Not a note name/, String(bad));
});

test('pcName spells with sharps or flats', () => {
  assert.equal(pcName(1), 'C#');
  assert.equal(pcName(1, { flats: true }), 'Db');
  assert.equal(pcName(-2, { flats: true }), 'Bb');
  assert.equal(pcName(26), 'D');
  for (let pc = 0; pc < 12; pc++) {
    assert.equal(nameToPc(pcName(pc)), pc);
    assert.equal(nameToPc(pcName(pc, { flats: true })), pc);
  }
  assert.equal(PC_SHARP.length, 12);
  assert.equal(PC_FLAT.length, 12);
});

test('keyPrefersFlats matches conventional key signatures', () => {
  const flatMajors = ['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb'];
  const flatMinors = ['D', 'G', 'C', 'F', 'Bb', 'Eb'];
  for (let pc = 0; pc < 12; pc++) {
    assert.equal(keyPrefersFlats(pc, 'major'), flatMajors.map(nameToPc).includes(pc), `major ${pc}`);
    assert.equal(keyPrefersFlats(pc, 'minor'), flatMinors.map(nameToPc).includes(pc), `minor ${pc}`);
  }
  assert.equal(keyPrefersFlats(nameToPc('D'), 'minor'), true, 'Hyrule Castle-style D minor spells Bb');
  assert.equal(keyPrefersFlats(nameToPc('A')), false, 'scale defaults to major');
});

test('hzToMidi and midiToHz invert each other', () => {
  assert.equal(hzToMidi(440), 69);
  assert.equal(midiToHz(69), 440);
  assert.ok(Math.abs(hzToMidi(261.6255653) - 60) < 1e-6);
  assert.ok(Math.abs(midiToHz(81) - 880) < 1e-9);
  for (const m of [21, 45.3, 60, 61.97, 108]) assert.ok(Math.abs(hzToMidi(midiToHz(m)) - m) < 1e-9);
  // A tuning offset in cents moves the target frequency (ARCHITECTURE: midiToHz(target + cents/100)).
  assert.ok(Math.abs(midiToHz(69 - 0.12) - 440 * 2 ** (-12 / 1200)) < 1e-9);
});

test('midiName names the rounded note with octave', () => {
  assert.equal(midiName(60), 'C4');
  assert.equal(midiName(69), 'A4');
  assert.equal(midiName(61), 'C#4');
  assert.equal(midiName(61, { flats: true }), 'Db4');
  assert.equal(midiName(59.6), 'C4');
  assert.equal(midiName(47.4), 'B2');
  assert.equal(midiName(0), 'C-1');
  assert.equal(midiName(127), 'G9');
});

test('scalePcs gives the major and natural minor scales', () => {
  assert.deepEqual(scalePcs(0, 'major'), [0, 2, 4, 5, 7, 9, 11]);
  assert.deepEqual(scalePcs(2, 'minor'), [2, 4, 5, 7, 9, 10, 0]);
  assert.deepEqual(scalePcs(7), [7, 9, 11, 0, 2, 4, 6]);
  assert.deepEqual(scalePcs(9, 'dorian'), scalePcs(9, 'major'), 'unknown scales fall back to major');
  assert.ok(Object.isFrozen(SCALES.major));
});

test('chordPcs accepts song.json and analysis quality names', () => {
  assert.deepEqual(chordPcs(2, 'min'), [2, 5, 9]);
  assert.deepEqual(chordPcs(2, 'minor'), [2, 5, 9]);
  assert.deepEqual(chordPcs(7, 'maj'), [7, 11, 2]);
  assert.deepEqual(chordPcs(7, 'major'), [7, 11, 2]);
  assert.deepEqual(chordPcs(7), [7, 11, 2]);
  assert.deepEqual(chordPcs(11, 'dim'), [11, 2, 5]);
  assert.deepEqual(chordPcs(0, '7'), [0, 4, 7, 10]);
  assert.deepEqual(chordPcs(9, 'min7'), [9, 0, 4, 7]);
  assert.deepEqual(chordPcs(5, 'weird'), [5, 9, 0], 'unknown qualities fall back to major');
  assert.ok(Object.keys(CHORD_INTERVALS).includes('sus4'));
});

test('nearestMidiWithPc picks the closest chord tone', () => {
  const dMinor = chordPcs(2, 'min'); // D F A
  assert.equal(nearestMidiWithPc(62, dMinor), 62);
  assert.equal(nearestMidiWithPc(63.4, dMinor), 62);
  assert.equal(nearestMidiWithPc(63.6, dMinor), 65);
  assert.equal(nearestMidiWithPc(64.5, [0]), 60);
  assert.equal(nearestMidiWithPc(57.2, [14]), 62, 'pitch classes are taken mod 12');
  assert.equal(nearestMidiWithPc(61.4, []), 61, 'no candidates: the rounded source');
  assert.equal(nearestMidiWithPc(61.4, null), 61);
});

test('nearestMidiWithPc breaks an exact tie downward', () => {
  assert.equal(nearestMidiWithPc(61, [0, 2]), 60);
  assert.equal(nearestMidiWithPc(47.5, chordPcs(2, 'min')), 45);
  assert.equal(nearestMidiWithPc(66, [0]), 60);
});

test('nearestMidiWithPc is never more than a tritone away and always in the set', () => {
  let seed = 9;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 2000; i++) {
    const src = 30 + rnd() * 60;
    const pcs = [...new Set(Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => Math.floor(rnd() * 12)))];
    const m = nearestMidiWithPc(src, pcs);
    assert.ok(Number.isInteger(m));
    assert.ok(pcs.includes(mod12(m)));
    assert.ok(Math.abs(m - src) <= 6 + 1e-9);
    // No integer with a pitch class in the set is strictly closer.
    for (let c = Math.floor(src) - 7; c <= Math.ceil(src) + 7; c++) {
      if (pcs.includes(mod12(c))) assert.ok(Math.abs(c - src) >= Math.abs(m - src) - 1e-9);
    }
  }
});

test('nearestOctaveOf puts a pitch class in the nearest octave', () => {
  assert.equal(nearestOctaveOf(9, 50), 45);
  assert.equal(nearestOctaveOf(9, 52), 57);
  assert.equal(nearestOctaveOf(2, 62.2), 62);
  assert.equal(nearestOctaveOf(2, 68), 62, 'tritone tie goes down');
});
