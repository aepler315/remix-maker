// Pitch-class, scale and chord helpers shared by analysis export, pitch
// targeting, MIDI import and the UI. MIDI numbers are floats where a pitch
// can be off the equal-tempered grid (a measured syllable, a tuned target).

export const PC_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const PC_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

const LETTER = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

export function mod12(n) { return ((Math.round(n) % 12) + 12) % 12; }

/** Pitch class (0-11) of a note name such as "D", "F#", "Bb", "Cb", "E#". */
export function nameToPc(name) {
  const m = /^\s*([A-Ga-g])([#b♯♭]*)\s*$/.exec(String(name));
  if (!m) throw new Error(`Not a note name: ${name}`);
  let pc = LETTER[m[1].toUpperCase()];
  for (const ch of m[2]) pc += ch === '#' || ch === '♯' ? 1 : -1;
  return mod12(pc);
}

/** Keys that are conventionally spelled with flats (major tonics; minor via relative major). */
const FLAT_MAJOR = new Set([5, 10, 3, 8, 1, 6]); // F Bb Eb Ab Db Gb

/** Whether a key spells with flats. */
export function keyPrefersFlats(tonicPc, scale = 'major') {
  const relMajor = scale === 'minor' ? mod12(tonicPc + 3) : mod12(tonicPc);
  return FLAT_MAJOR.has(relMajor);
}

export function pcName(pc, { flats = false } = {}) {
  return (flats ? PC_FLAT : PC_SHARP)[mod12(pc)];
}

export function hzToMidi(hz) { return 69 + 12 * Math.log2(hz / 440); }
export function midiToHz(midi) { return 440 * 2 ** ((midi - 69) / 12); }

/** "D4" style name of a (rounded) MIDI number. */
export function midiName(midi, { flats = false } = {}) {
  const r = Math.round(midi);
  return `${pcName(r, { flats })}${Math.floor(r / 12) - 1}`;
}

export const SCALES = Object.freeze({
  major: Object.freeze([0, 2, 4, 5, 7, 9, 11]),
  minor: Object.freeze([0, 2, 3, 5, 7, 8, 10]),
});

/** Pitch classes of a key's scale. Unknown scale names fall back to major. */
export function scalePcs(tonicPc, scale = 'major') {
  const steps = SCALES[scale] || SCALES.major;
  return steps.map((s) => mod12(tonicPc + s));
}

/** song.json chord qualities: the analysis names only major and minor triads,
 *  but MIDI or hand edits may add these. */
export const CHORD_INTERVALS = Object.freeze({
  maj: [0, 4, 7], min: [0, 3, 7], dim: [0, 3, 6], aug: [0, 4, 8],
  sus2: [0, 2, 7], sus4: [0, 5, 7], '7': [0, 4, 7, 10], maj7: [0, 4, 7, 11], min7: [0, 3, 7, 10],
});

/** Pitch classes of a chord. `quality` accepts song.json's "maj"/"min" and
 *  the analysis's "major"/"minor". */
export function chordPcs(rootPc, quality = 'maj') {
  const q = quality === 'major' ? 'maj' : quality === 'minor' ? 'min' : quality;
  return (CHORD_INTERVALS[q] || CHORD_INTERVALS.maj).map((i) => mod12(rootPc + i));
}

/**
 * The integer MIDI note nearest `sourceMidi` whose pitch class is in `pcs`.
 * Ties (a source exactly between two candidates) go to the smaller shift
 * downward, so a voice is never pushed up when down is just as close.
 */
export function nearestMidiWithPc(sourceMidi, pcs) {
  if (!pcs?.length) return Math.round(sourceMidi);
  const set = new Set(pcs.map(mod12));
  const base = Math.floor(sourceMidi);
  let best = null, bestD = Infinity;
  for (let d = -12; d <= 13; d++) {
    const m = base + d;
    if (!set.has(mod12(m))) continue;
    const dist = Math.abs(m - sourceMidi);
    if (dist < bestD - 1e-9 || (Math.abs(dist - bestD) <= 1e-9 && m < best)) { best = m; bestD = dist; }
  }
  return best;
}

/** The MIDI note with pitch class `pc` in the octave nearest `sourceMidi`. */
export function nearestOctaveOf(pc, sourceMidi) {
  return nearestMidiWithPc(sourceMidi, [pc]);
}
