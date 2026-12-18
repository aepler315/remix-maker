import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  measureSlice, findAnchor, octaveGuard, trimToZeroCrossings, fadeMs, sliceFades,
  clipMedianHz, median, filtfilt, gaussianSmooth, voicedFrames, F0_MIN_HZ, F0_MAX_HZ,
} from '../../src/speech/measure.js';
import { addVowel, addNoise } from './helpers.js';

const SR = 44100;

function vowelClip(f0, { t0 = 0.2, t1 = 0.8, len = 1, amp = 0.3, attackMs = 15 } = {}) {
  const x = new Float32Array(Math.round(len * SR));
  addVowel(x, SR, { t0, t1, f0, amp, attackMs });
  addNoise(x, SR, { amp: 0.001 });
  return x;
}

test('measureSlice: pitch of a harmonic vowel across the speaking range is within 1%', () => {
  for (const f0 of [80, 120, 220, 330, 430, 480]) {
    const m = measureSlice(vowelClip(f0), SR, { start: 0.1, end: 0.9 });
    assert.ok(m.f0_hz != null, `${f0} Hz: no pitch`);
    assert.ok(Math.abs(m.f0_hz / f0 - 1) < 0.01, `${f0} Hz measured ${m.f0_hz}`);
    assert.equal(m.f0_confident, true);
    // 0.6 s of tone in a 0.8 s slice; frames overlapping the ramps may fail.
    assert.ok(m.voiced > 0.65 && m.voiced <= 0.8, `${f0} Hz voiced ${m.voiced}`);
  }
});

test('measureSlice: pitch outside the tracker range is not reported as in-range nonsense', () => {
  assert.ok(F0_MIN_HZ === 65 && F0_MAX_HZ === 500);
  const m = measureSlice(vowelClip(55), SR, { start: 0.1, end: 0.9 });
  // 55 Hz is below the floor: either unvoiced or an octave up (110 Hz), never another interval.
  if (m.f0_hz != null) assert.ok(Math.abs(12 * Math.log2(m.f0_hz / 110)) < 0.5, `55 Hz measured ${m.f0_hz}`);
});

test('measureSlice: noise and silence are unvoiced', () => {
  const noise = addNoise(new Float32Array(SR), SR, { amp: 0.2 });
  const n = measureSlice(noise, SR, { start: 0.1, end: 0.9 });
  assert.equal(n.f0_hz, null);
  assert.ok(n.voiced < 0.2, `noise voiced ${n.voiced}`);
  const s = measureSlice(new Float32Array(SR), SR, { start: 0.1, end: 0.9 });
  assert.equal(s.f0_hz, null);
  assert.equal(s.voiced, 0);
  assert.equal(s.f0_confident, false);
  assert.equal(s.anchor, 0.1);
  assert.throws(() => measureSlice(noise, SR, { start: 0.5, end: 0.5 }), RangeError);
});

test('findAnchor: lands on the vowel attack, not the slice start, and stays inside the slice', () => {
  for (const [t0, att] of [[0.2, 15], [0.35, 5], [0.5, 30]]) {
    const x = vowelClip(200, { t0, t1: t0 + 0.3, attackMs: att });
    const a = findAnchor(x, SR, t0 - 0.1, t0 + 0.4);
    // Steepest dB rise of a raised-cosine attack sits at its very start;
    // measured -4.0 / -1.5 / +0.8 ms for 5 / 15 / 30 ms attacks.
    assert.ok(a >= t0 - 0.006 && a <= t0 + 0.006, `onset ${t0} attack ${att} ms: anchor ${a}`);
  }
  const x = vowelClip(200);
  const a = findAnchor(x, SR, 0.25, 0.3); // inside the steady vowel
  assert.ok(a >= 0.25 && a < 0.3);
  // Never past the first 60% of the slice, even by rounding.
  for (let i = 0; i < 400; i++) {
    const s = 0.1 + 0.0017 * i, e = s + 0.005 + 0.0011 * i;
    const t = findAnchor(x, SR, s, e);
    assert.ok(t >= s && t <= s + 0.6 * (e - s), `[${s}, ${e}]: anchor ${t}`);
  }
});

test('findAnchor: a quiet click before the vowel does not steal the anchor', () => {
  const x = vowelClip(220, { t0: 0.3, t1: 0.7 });
  for (let i = 0; i < 40; i++) x[Math.round(0.15 * SR) + i] += 0.02 * Math.sin(i); // ~-40 dB tick
  const a = findAnchor(x, SR, 0.1, 0.7);
  assert.ok(Math.abs(a - 0.3) < 0.006, `anchor ${a}`);
});

test('findAnchor: the plain steepest gated rise, even when a burst out-rises the vowel', () => {
  // Spec step 4: "the steepest rise in the envelope". A loud burst 40 ms
  // before a slow vowel attack is that rise; the slice editor's draggable
  // anchor, not a heuristic here, moves it to the vowel (see findAnchor).
  for (const sr of [44100, 16000, 48000]) {
    const x = new Float32Array(sr);
    addNoise(x, sr, { amp: 0.001 });
    addNoise(x, sr, { t0: 0.26, t1: 0.268, amp: 0.3, seed: 3 });
    addVowel(x, sr, { t0: 0.3, t1: 0.6, f0: 200, amp: 0.3, attackMs: 30 });
    const a = findAnchor(x, sr, 0.2, 0.7);
    assert.ok(Math.abs(a - 0.26) < 0.01, `${sr} Hz: anchor ${a}`);
    assert.equal(measureSlice(x, sr, { start: 0.2, end: 0.7 }).anchor, a);
  }
});

test('findAnchor: dragging a cut 100 ms or more from the anchor leaves it put', () => {
  // The slice editor re-measures a slice on every drag of either of its
  // cuts; the anchor must not depend on anything but the audio near its rise
  // (a voicing check keyed to the slice's median pitch made it jump by up to
  // 117 ms on clip1_raw, see fixtures.test.js).
  const x = vowelClip(200, { t0: 0.3, t1: 0.6 });
  addVowel(x, SR, { t0: 0.9, t1: 1.2, f0: 300, amp: 0.3 });
  const a0 = findAnchor(x, SR, 0.2, 0.7);
  assert.ok(Math.abs(a0 - 0.3) < 0.006, `anchor ${a0}`);
  for (let e = 0.4; e <= 0.86; e += 0.001) assert.equal(findAnchor(x, SR, 0.2, e), a0, `end ${e}`);
  for (let s = 0.1; s <= 0.2; s += 0.001) assert.equal(findAnchor(x, SR, s, 0.7), a0, `start ${s}`);
});

test('octaveGuard: folds by octaves toward the median, marks low confidence, skips manual and null', () => {
  const syl = [
    { f0_hz: 220, f0_confident: true },
    { f0_hz: 440, f0_confident: true }, // +12 st -> 220
    { f0_hz: 105, f0_confident: true }, // -12.8 st -> 210
    { f0_hz: 300, f0_confident: true }, // +5.4 st: inside the guard
    { f0_hz: 880, f0_confident: true, f0_manual: true },
    { f0_hz: null, f0_confident: false },
    { f0_hz: 340, f0_confident: true }, // +7.5 st -> folds to 170 (-4.5 st)
  ];
  const out = octaveGuard(syl, 220);
  assert.equal(out, syl);
  assert.deepEqual(syl.map((s) => s.f0_hz), [220, 220, 210, 300, 880, null, 170]);
  assert.deepEqual(syl.map((s) => s.f0_confident), [true, false, false, true, true, false, false]);
  assert.equal(octaveGuard(syl, null), syl);
});

test('trimToZeroCrossings: both edges land on a sign change within the search radius', () => {
  const x = new Float32Array(SR);
  for (let i = 0; i < x.length; i++) x[i] = Math.sin(2 * Math.PI * 137 * i / SR + 0.3);
  const r = trimToZeroCrossings(x, SR, 0.2013, 0.6047);
  for (const t of [r.start, r.end]) {
    const i = Math.round(t * SR);
    assert.ok(Math.abs(x[i]) < 2 * Math.PI * 137 / SR, `|x| ${x[i]} at ${t}`);
  }
  assert.ok(Math.abs(r.start - 0.2013) <= 0.005 && Math.abs(r.end - 0.6047) <= 0.005);
  // A shared cut moves the same way for both neighbours.
  assert.equal(trimToZeroCrossings(x, SR, 0.1, 0.3).end, trimToZeroCrossings(x, SR, 0.3, 0.5).start);
  // No crossing in reach (DC): the bounds stay put.
  const dc = new Float32Array(SR).fill(0.5);
  assert.deepEqual(trimToZeroCrossings(dc, SR, 0.2, 0.4), { start: 0.2, end: 0.4 });
});

test('fadeMs and sliceFades stay within 3-5 ms', () => {
  assert.equal(fadeMs({ start: 0, end: 0.05 }), 3);
  assert.equal(fadeMs({ start: 0, end: 0.1 }), 4);
  assert.equal(fadeMs({ start: 0, end: 0.4 }), 5);
  const x = vowelClip(200, { t0: 0.3, t1: 0.6 });
  // Starts in silence, ends inside the vowel.
  assert.deepEqual(sliceFades(x, SR, { start: 0.2, end: 0.5 }), { fade_in_ms: 3, fade_out_ms: 5 });
  for (const sl of [{ start: 0.31, end: 0.33 }, { start: 0, end: 1 }, { start: 0.4, end: 0.401 }]) {
    const f = sliceFades(x, SR, sl);
    for (const v of [f.fade_in_ms, f.fade_out_ms]) assert.ok(v >= 3 && v <= 5);
  }
});

test('clipMedianHz pools frames across spans; median helper', () => {
  const x = new Float32Array(2 * SR);
  addVowel(x, SR, { t0: 0.1, t1: 0.5, f0: 200 });
  addVowel(x, SR, { t0: 0.7, t1: 1.6, f0: 300 });
  const m = clipMedianHz(x, SR, [{ start: 0, end: 0.6 }, { start: 0.6, end: 1.8 }]);
  assert.ok(Math.abs(m - 300) < 3, `median ${m}`); // more 300 Hz frames than 200 Hz frames
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test('filtfilt and gaussianSmooth keep length and do not shift a symmetric pulse', () => {
  const x = new Float32Array(1001);
  x[500] = 1;
  const g = gaussianSmooth(x, 10);
  assert.equal(g.length, x.length);
  let k = 0;
  for (let i = 0; i < g.length; i++) if (g[i] > g[k]) k = i;
  assert.equal(k, 500);
  // One low-pass biquad section (b0..a2) run forward and back: zero phase.
  const w = Math.tan(Math.PI * 0.05), q = Math.SQRT1_2, n = 1 / (1 + w / q + w * w);
  const sec = { b0: w * w * n, b1: 2 * w * w * n, b2: w * w * n, a1: 2 * (w * w - 1) * n, a2: (1 - w / q + w * w) * n };
  const y = filtfilt(x, [sec], 100);
  assert.equal(y.length, x.length);
  k = 0;
  for (let i = 0; i < y.length; i++) if (y[i] > y[k]) k = i;
  assert.equal(k, 500);
});

test('measureSlice: a long quiet murmur before the vowel does not set the pitch', () => {
  // An /m/-like onset 20 dB under its vowel and an octave below it, with
  // more voiced frames than the vowel itself. The example's auto-cut "moth"
  // (/m/ 132-306 Hz, vowel 428 Hz) used to read 301 Hz, 6 semitones flat.
  const x = new Float32Array(SR);
  addNoise(x, SR, { amp: 0.0005 });
  addVowel(x, SR, { t0: 0.2, t1: 0.45, f0: 205, amp: 0.03, attackMs: 20, releaseMs: 5 });
  addVowel(x, SR, { t0: 0.44, t1: 0.58, f0: 420, amp: 0.3, attackMs: 10, releaseMs: 20 });
  const sl = { start: 0.15, end: 0.62 };
  const v = voicedFrames(x, SR, sl.start, sl.end);
  const nearMurmur = v.voicedHz.filter((hz) => Math.abs(12 * Math.log2(hz / 205)) < 1).length;
  const nearVowel = v.voicedHz.filter((hz) => Math.abs(12 * Math.log2(hz / 420)) < 1).length;
  assert.ok(nearMurmur > nearVowel, `setup: ${nearMurmur} murmur frames vs ${nearVowel} vowel frames`);
  const m = measureSlice(x, SR, sl);
  assert.ok(Math.abs(12 * Math.log2(m.f0_hz / 420)) < 0.5, `f0 ${m.f0_hz}`);
  assert.equal(m.f0_confident, true);
  assert.ok(m.voiced > 0.7, `voiced ${m.voiced}`); // the murmur still counts as voiced
  // The clip median comes from the same frames.
  assert.ok(Math.abs(12 * Math.log2(clipMedianHz(x, SR, [sl]) / 420)) < 0.5);
});

test('measureSlice: frames that disagree by fifths and octaves are not confident', () => {
  // Periodic enough to count as voiced, but no two neighbours agree: the
  // example's "a" (Praat: unvoiced) reads 156-409 Hz frame to frame.
  const x = new Float32Array(SR);
  addNoise(x, SR, { amp: 0.0005 });
  [300, 160, 220, 310, 150, 240, 300, 170].forEach((f0, i) => {
    addVowel(x, SR, { t0: 0.2 + 0.05 * i, t1: 0.25 + 0.05 * i, f0, amp: 0.3, attackMs: 3, releaseMs: 3 });
  });
  const m = measureSlice(x, SR, { start: 0.2, end: 0.6 });
  assert.ok(m.voiced >= 0.2, `voiced ${m.voiced}`);
  assert.equal(m.f0_confident, false, `f0 ${m.f0_hz}, voiced ${m.voiced}`);
  // A steady vowel at the same level is confident.
  assert.equal(measureSlice(vowelClip(220), SR, { start: 0.2, end: 0.6 }).f0_confident, true);
});

test('measureSlice: low-frequency bleed under a fricative is not voicing', () => {
  // A 117 Hz hum (three harmonics, all under 400 Hz) runs under a vowel and
  // then under a noise fricative. The pitch signal (50-1000 Hz) is periodic
  // all through, so the fricative used to read 100% voiced at 117 Hz (the
  // example's /ch/: 25%, over the spec's 20% line). Its voice band is noise.
  for (const [hum, fric] of [[0.01, 0.03], [0.02, 0.05], [0.05, 0.1]]) {
    const x = new Float32Array(SR);
    addNoise(x, SR, { amp: 0.001 });
    for (let i = 0; i < SR; i++) {
      const t = i / SR;
      x[i] += hum * (Math.sin(2 * Math.PI * 117 * t) + 0.5 * Math.sin(2 * Math.PI * 234 * t) + 0.3 * Math.sin(2 * Math.PI * 351 * t));
    }
    addVowel(x, SR, { t0: 0.1, t1: 0.45, f0: 220, amp: 0.3 });
    addNoise(x, SR, { t0: 0.5, t1: 0.8, amp: fric, seed: 5 });
    const pitchOnly = voicedFrames(x, SR, 0.5, 0.8);
    assert.ok(pitchOnly.voicedHz.length / pitchOnly.total > 0.9, `setup: hum ${hum} not periodic in the pitch signal`);
    const f = measureSlice(x, SR, { start: 0.5, end: 0.8 });
    assert.ok(f.voiced < 0.2, `hum ${hum} under fricative ${fric}: voiced ${f.voiced}`);
    if (f.voiced === 0) assert.ok(f.f0_hz === null && f.f0_confident === false, `hum ${hum}: f0 ${f.f0_hz}`);
    const v = measureSlice(x, SR, { start: 0.15, end: 0.4 });
    assert.ok(v.voiced > 0.9 && Math.abs(v.f0_hz / 220 - 1) < 0.01, `vowel over hum ${hum}: voiced ${v.voiced}, f0 ${v.f0_hz}`);
  }
});
