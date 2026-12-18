import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNpy, eventF, compareBeats, renderAudition } from '../../tools/analyze.mjs';

/** A v1 .npy of little-endian float64. */
function npy(values, { descr = '<f8' } = {}) {
  let header = `{'descr': '${descr}', 'fortran_order': False, 'shape': (${values.length},), }`;
  const pad = 64 - ((10 + header.length + 1) % 64);
  header += ' '.repeat(pad % 64) + '\n';
  const b = Buffer.alloc(10 + header.length + 8 * values.length);
  b.writeUInt32BE(0x934e554d, 0);
  b.write('PY', 4, 'latin1');
  b[6] = 1; b[7] = 0;
  b.writeUInt16LE(header.length, 8);
  b.write(header, 10, 'latin1');
  values.forEach((v, i) => b.writeDoubleLE(v, 10 + header.length + 8 * i));
  return b;
}

test('parseNpy reads float64 vectors and refuses other dtypes', () => {
  assert.deepEqual(Array.from(parseNpy(npy([0.5, 1.25, 3]))), [0.5, 1.25, 3]);
  assert.throws(() => parseNpy(npy([1], { descr: '<f4' })), /dtype/);
  assert.throws(() => parseNpy(Buffer.from('not numpy at all')), /npy/);
});

test('eventF: greedy one-to-one matching within the tolerance', () => {
  assert.equal(eventF([1, 2, 3], [1, 2, 3], 0.07), 1);
  assert.equal(eventF([1, 2, 3], [1.05, 2.1, 3], 0.07), 2 / 3);
  // Two estimates near one reference count once.
  assert.equal(eventF([1], [0.99, 1.01], 0.07), 2 / 3);
  assert.equal(eventF([], [1], 0.07), 0);
  // Order of the estimate list does not matter.
  assert.equal(eventF([1, 2, 3, 4], [4, 2, 3, 1.2], 0.07), eventF([1, 2, 3, 4], [1.2, 2, 3, 4], 0.07));
});

test('compareBeats: offset, plateau-centred best offset, span restriction', () => {
  const ref = Array.from({ length: 100 }, (_, i) => 1 + i * 0.5);
  const est = [0.1, 0.5, ...ref.map((t) => t - 0.04)]; // 40 ms early, plus two intro beats before the reference
  const c = compareBeats(est, ref);
  assert.equal(c.refBeats, 100);
  assert.equal(c.estBeats, 100);
  assert.equal(c.f70, 1);
  assert.equal(c.medianOffsetMs, -40);
  assert.equal(c.madOffsetMs, 0);
  assert.ok(Math.abs(c.bestOffsetMs + 40) <= 1, `best offset ${c.bestOffsetMs}`);
  assert.equal(c.f30AtBestOffset, 1);
  assert.ok(Math.abs(c.tempoRatio - 1) < 1e-9);
  const half = compareBeats(ref.filter((_, i) => i % 2 === 0), ref);
  assert.ok(Math.abs(half.tempoRatio - 0.5) < 1e-9);
});

test('renderAudition: song at -6 dB, clicks on beats, pad on chords', () => {
  const sr = 8000, n = sr * 4;
  const dec = { sampleRate: sr, channels: [new Float32Array(n).fill(0.2), new Float32Array(n).fill(-0.2)] };
  const song = {
    beats: [0.5, 1, 1.5, 2, 2.5, 3].map((t, i) => ({ t, downbeat: i % 4 === 0 })),
    chords: [{ start_beat: 0, end_beat: 4, root: 'A', quality: 'min' }],
    tuning_cents: 0,
  };
  const { channels, gain, peak } = renderAudition(dec, song);
  assert.equal(channels.length, 2);
  assert.equal(channels[0].length, n);
  assert.equal(gain, 1);
  assert.ok(peak <= 0.98);
  // Before the first beat only the song plays, at half amplitude.
  assert.ok(Math.abs(channels[0][100] - 0.2 * 10 ** (-6 / 20)) < 1e-6);
  // A click starts on each beat; the downbeat click is the louder one.
  const energy = (t) => { let s = 0; const a = Math.round(t * sr); for (let i = a; i < a + 200; i++) s += (channels[0][i] - channels[0][a - 1]) ** 2; return s; };
  assert.ok(energy(0.5) > energy(1) * 1.5);
  // The pad sounds under the chord (beat 0..4 = 0.5..2.5 s) and not after it.
  const level = (a, b) => { let s = 0; const base = 0.2 * 10 ** (-6 / 20); for (let i = Math.round(a * sr); i < Math.round(b * sr); i++) s += (channels[0][i] - base) ** 2; return s; };
  assert.ok(level(1.8, 1.95) > 1e-3);
  assert.ok(level(3.6, 3.95) < 1e-9);
});
