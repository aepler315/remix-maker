import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposeCuts, splitPhrases, activityEnvelope } from '../../src/speech/cuts.js';
import { addVowel, addNoise } from './helpers.js';

const SR = 44100;

/** Syllable train: 150 ms vowels every 220 ms; a 400 ms pause after the fifth. */
const ONSETS = [0.2, 0.42, 0.64, 0.86, 1.08, 1.63, 1.85, 2.07];
function train() {
  const x = new Float32Array(Math.round(2.4 * SR));
  addNoise(x, SR, { amp: 0.002 });
  ONSETS.forEach((t, i) => addVowel(x, SR, { t0: t, t1: t + 0.15, f0: 150 + 10 * i, amp: 0.3 }));
  return x;
}

function assertTiles(r, dur) {
  assert.equal(r.slices.length, r.cuts.length + 1);
  assert.equal(r.slices[0].start, r.speech.start);
  assert.equal(r.slices.at(-1).end, r.speech.end);
  for (let i = 0; i < r.slices.length; i++) {
    assert.ok(r.slices[i].end > r.slices[i].start, `slice ${i} empty`);
    if (i) assert.equal(r.slices[i].start, r.slices[i - 1].end);
  }
  assert.ok(r.speech.start >= 0 && r.speech.end <= dur);
}

test('proposeCuts: one slice per syllable, a cut in every gap, speech bounds at the sound', () => {
  const x = train();
  const r = proposeCuts(x, SR);
  assertTiles(r, 2.4);
  assert.equal(r.slices.length, 8);
  assert.equal(r.mismatch, 0); // no expected count: mismatch against itself
  ONSETS.slice(1).forEach((t, i) => {
    // Each cut lies between the previous vowel's end and this onset.
    assert.ok(r.cuts[i] > ONSETS[i] + 0.14 && r.cuts[i] <= t, `cut ${i} at ${r.cuts[i]}`);
  });
  assert.ok(Math.abs(r.speech.start - 0.2) < 0.03, `speech start ${r.speech.start}`);
  assert.ok(Math.abs(r.speech.end - 2.22) < 0.05, `speech end ${r.speech.end}`);
});

test('proposeCuts: expected count merges or adds slices and reports the mismatch', () => {
  const x = train();
  for (const expected of [8, 5, 10, 3]) {
    const r = proposeCuts(x, SR, { expected });
    assertTiles(r, 2.4);
    assert.equal(r.slices.length - expected, r.mismatch);
    if (expected <= 8) assert.equal(r.slices.length, expected, `expected ${expected}`);
  }
  // Asking for more syllables than the audio has nuclei: extra cuts are only
  // made where a real (>= 1 dB) local peak exists, so the result may fall short.
  const r = proposeCuts(x, SR, { expected: 20 });
  assert.ok(r.slices.length <= 20 && r.mismatch === r.slices.length - 20);
});

test('proposeCuts: the long pause is never merged before a short gap', () => {
  const r = proposeCuts(train(), SR, { expected: 2 });
  assert.equal(r.slices.length, 2);
  // The pause runs 1.23-1.63; the cut sits inside it (hugging the next onset).
  assert.ok(r.cuts[0] > 1.23 && r.cuts[0] <= 1.63, `cut ${r.cuts[0]}`);
});

test('proposeCuts: silence returns one slice and a negative mismatch', () => {
  const r = proposeCuts(new Float32Array(SR), SR, { expected: 3 });
  assert.equal(r.slices.length, 1);
  assert.equal(r.mismatch, -2);
  assert.deepEqual(r.cuts, []);
});

test('splitPhrases: pauses over 250 ms start a phrase, shorter ones do not', () => {
  const x = train();
  const r = proposeCuts(x, SR);
  assert.deepEqual(splitPhrases(r.slices, x, SR), [0, 0, 0, 0, 0, 1, 1, 1]);
  // The 400 ms pause is under a 450 ms threshold.
  assert.deepEqual(splitPhrases(r.slices, x, SR, { pauseMs: 450 }), [0, 0, 0, 0, 0, 0, 0, 0]);
  // 70 ms gaps between syllables count once the threshold drops below them.
  assert.deepEqual(splitPhrases(r.slices, x, SR, { pauseMs: 40 }), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('splitPhrases: a 160 ms gap stays in the phrase; result follows input order', () => {
  const x = new Float32Array(Math.round(1.6 * SR));
  addNoise(x, SR, { amp: 0.002 });
  addVowel(x, SR, { t0: 0.1, t1: 0.4, f0: 200 });
  addVowel(x, SR, { t0: 0.56, t1: 0.8, f0: 200 }); // 160 ms gap
  addVowel(x, SR, { t0: 1.1, t1: 1.4, f0: 200 }); // 300 ms gap
  const slices = [{ start: 0.08, end: 0.5 }, { start: 0.5, end: 0.95 }, { start: 0.95, end: 1.5 }];
  assert.deepEqual(splitPhrases(slices, x, SR), [0, 0, 1]);
  assert.deepEqual(splitPhrases([slices[2], slices[0], slices[1]], x, SR), [1, 0, 0]);
  assert.deepEqual(splitPhrases([], x, SR), []);
});

test('activityEnvelope: threshold sits between the noise floor and the voice', () => {
  const x = train();
  const a = activityEnvelope(x, SR);
  assert.ok(a.db.length > 0 && a.hop > 0);
  const at = (t) => a.db[Math.round(t / a.hop)];
  assert.ok(at(0.27) > a.threshold, 'vowel above threshold');
  assert.ok(at(1.4) < a.threshold, 'pause below threshold');
});

// ------------------------------------------------- regressions (review round 1)

/** Two hard-edged vowels (1 ms ramps) separated by an exact gap. */
function pair(gapS, phaseS, sr = SR) {
  const x = new Float32Array(Math.round(1.6 * sr));
  addNoise(x, sr, { amp: 0.002 });
  const t0 = 0.2 + phaseS, e0 = t0 + 0.3;
  addVowel(x, sr, { t0, t1: e0, f0: 200, attackMs: 1, releaseMs: 1 });
  addVowel(x, sr, { t0: e0 + gapS, t1: e0 + gapS + 0.3, f0: 200, attackMs: 1, releaseMs: 1 });
  return { x, t0, e0 };
}

test('splitPhrases: the 250 ms rule holds to the millisecond at any phase and sample rate', () => {
  // The old 20 ms frame count needed 13 whole quiet frames, so 251-269 ms
  // pauses never split and 270-280 ms ones split only at some phases.
  for (const sr of [44100, 16000, 48000]) {
    for (const phaseMs of [0, 3.3, 7.7, 12.5, 17.9]) {
      for (const [gapMs, want] of [[240, 0], [260, 1], [280, 1]]) {
        const { x, t0, e0 } = pair(gapMs / 1000, phaseMs / 1000, sr);
        const cut = e0 + gapMs / 2000;
        const got = splitPhrases([{ start: t0 - 0.05, end: cut }, { start: cut, end: e0 + gapMs / 1000 + 0.35 }], x, sr)[1];
        assert.equal(got, want, `${sr} Hz, gap ${gapMs} ms, phase ${phaseMs} ms`);
      }
    }
  }
});

test('activityEnvelope: a silent gap measures its true length (within 2 ms)', () => {
  for (const gapMs of [100, 250, 400]) {
    for (const phaseMs of [0, 0.5, 9.3]) {
      const { x, e0 } = pair(gapMs / 1000, phaseMs / 1000);
      const mid = e0 + gapMs / 2000;
      const run = activityEnvelope(x, SR).quiet.find((q) => q.start < mid && q.end > mid);
      assert.ok(run, `gap ${gapMs} ms: no quiet run`);
      assert.ok(Math.abs(run.start - e0) <= 0.002 && Math.abs(run.end - (e0 + gapMs / 1000)) <= 0.002,
        `gap ${gapMs} ms phase ${phaseMs}: run ${run.start.toFixed(4)}-${run.end.toFixed(4)} vs ${e0.toFixed(4)}-${(e0 + gapMs / 1000).toFixed(4)}`);
    }
  }
});

test('splitPhrases: the cut can sit anywhere between the two words', () => {
  // 700 ms pause from 0.5 to 1.2 s. Cuts just after the first word (its tail
  // still in the cut's 20 ms frame) or just into the second word used to
  // miss the pause.
  const { x, t0, e0 } = pair(0.7, 0);
  for (const cut of [e0 + 0.001, e0 + 0.005, e0 + 0.01, e0 + 0.015, e0 + 0.35, e0 + 0.69, e0 + 0.701, e0 + 0.705, e0 + 0.71]) {
    const ph = splitPhrases([{ start: t0 - 0.05, end: cut }, { start: cut, end: e0 + 1.05 }], x, SR);
    assert.deepEqual(ph, [0, 1], `cut at ${cut.toFixed(3)}`);
  }
});

/** The syllable train shifted later by shiftS, at any sample rate. */
function shiftedTrain(shiftS, sr = SR) {
  const x = new Float32Array(Math.round(2.5 * sr));
  addNoise(x, sr, { amp: 0.002 });
  ONSETS.forEach((t, i) => addVowel(x, sr, { t0: t + shiftS, t1: t + shiftS + 0.15, f0: 150 + 10 * i, amp: 0.3 }));
  return x;
}

test('proposeCuts + splitPhrases: the 400 ms pause splits at every shift and sample rate', () => {
  // Shifts of 17-19 ms at 44.1 kHz and the unshifted train at 16 kHz used to
  // give one phrase: the cut landed in a frame still loud from the word before.
  const cases = [];
  for (let ms = 0; ms < 20; ms++) cases.push([ms / 1000, SR]);
  for (const sr of [16000, 22050, 48000]) for (const ms of [0, 7, 18]) cases.push([ms / 1000, sr]);
  for (const [shift, sr] of cases) {
    const x = shiftedTrain(shift, sr);
    const r = proposeCuts(x, sr, { expected: 8 });
    assert.equal(r.slices.length, 8, `shift ${shift * 1000} ms @${sr}`);
    assert.deepEqual(splitPhrases(r.slices, x, sr), [0, 0, 0, 0, 0, 1, 1, 1], `shift ${shift * 1000} ms @${sr}`);
  }
});

test('proposeCuts: the cut after a pause hugs the next onset at every shift', () => {
  // Lead-in = slice start to vowel onset. Silence belongs to the slice before;
  // a 17 ms shift used to leave the whole 400 ms pause as lead-in (304 ms).
  for (let ms = 0; ms < 20; ms++) {
    const shift = ms / 1000;
    const r = proposeCuts(shiftedTrain(shift), SR, { expected: 8 });
    const onset = ONSETS[5] + shift;
    const leadIn = onset - r.slices[5].start;
    assert.ok(leadIn > 0 && leadIn <= 0.04, `shift ${ms} ms: slice 6 starts ${(leadIn * 1000).toFixed(0)} ms before its vowel`);
  }
});

test('proposeCuts: mismatch is slices - expected for any expected >= 0', () => {
  const x = train();
  assert.equal(proposeCuts(x, SR, { expected: 0 }).mismatch, 8); // empty transcript
  assert.equal(proposeCuts(x, SR, { expected: 0 }).slices.length, 8);
  assert.equal(proposeCuts(x, SR, { expected: null }).mismatch, 0);
  assert.equal(proposeCuts(x, SR).mismatch, 0);
  assert.equal(proposeCuts(x, SR, { expected: -1 }).mismatch, 0); // not a count
});

test('activityEnvelope: a clip trimmed tight to its speech keeps the threshold out of the speech', () => {
  // Three loud vowels joined by long soft voiced stretches 20 dB down (a
  // decaying vowel running into a weak consonant, as in the example's
  // "mother | fucker"). With silence around them the 10th-percentile noise
  // floor is the room; cropped to the speech it is the soft stretch itself,
  // and the old threshold (floor + 6 dB, -14 dB here) read both stretches as
  // pauses over 250 ms.
  const x = new Float32Array(Math.round(2 * SR));
  addNoise(x, SR, { amp: 0.0005 });
  for (const [t0, t1, amp] of [[0.3, 0.52, 0.3], [0.5, 0.87, 0.03], [0.85, 1.07, 0.3], [1.05, 1.32, 0.03], [1.3, 1.5, 0.3]]) {
    addVowel(x, SR, { t0, t1, f0: 180, amp, attackMs: 20, releaseMs: 20 });
  }
  const slices = [{ start: 0.3, end: 0.85 }, { start: 0.85, end: 1.3 }, { start: 1.3, end: 1.5 }];
  assert.deepEqual(splitPhrases(slices, x, SR), [0, 0, 0]);
  const crop = x.slice(Math.round(0.3 * SR), Math.round(1.5 * SR));
  const a = activityEnvelope(crop, SR);
  const s = Float32Array.from(a.db).sort();
  assert.ok(a.threshold <= s[Math.floor(0.99 * s.length)] - 23 + 1e-6, `threshold ${a.threshold}`);
  assert.deepEqual(splitPhrases(slices.map((q) => ({ start: q.start - 0.3, end: q.end - 0.3 })), crop, SR), [0, 0, 0]);
});

test('splitPhrases and the pause hug still work with a noise floor 26 dB under the voice', () => {
  // The silence threshold is capped 23 dB under the loudest frames (for
  // clips trimmed tight to their words), so a steady noise floor within about
  // 22 dB of the voice reads as sound: a known limit. 26 dB must still work.
  const x = new Float32Array(Math.round(2.5 * SR));
  addNoise(x, SR, { amp: 0.015 });
  ONSETS.forEach((t, i) => addVowel(x, SR, { t0: t, t1: t + 0.15, f0: 150 + 10 * i, amp: 0.3 }));
  const a = activityEnvelope(x, SR);
  const s = Float32Array.from(a.db).sort();
  const snr = s[Math.floor(0.99 * s.length)] - s[Math.floor(0.1 * s.length)];
  assert.ok(snr > 25 && snr < 27, `setup: noise ${snr.toFixed(1)} dB under the voice`);
  const r = proposeCuts(x, SR, { expected: 8 });
  assert.deepEqual(splitPhrases(r.slices, x, SR), [0, 0, 0, 0, 0, 1, 1, 1]);
  assert.ok(ONSETS[5] - r.slices[5].start <= 0.04, `slice 6 lead-in ${((ONSETS[5] - r.slices[5].start) * 1000).toFixed(0)} ms`);
});

// ------------------------------------------------- regressions (review round 2)

test('splitPhrases: a slice wholly inside a pause does not count the pause twice', () => {
  // Vowels 0.2-0.5 and 1.2-1.5 s: one 700 ms pause. A silent region slice
  // (or a breath under the silence threshold) inside it used to be its own
  // phrase, because the quiet run was measured from both of its boundaries.
  const x = new Float32Array(Math.round(2 * SR));
  addVowel(x, SR, { t0: 0.2, t1: 0.5, f0: 220 });
  addVowel(x, SR, { t0: 1.2, t1: 1.5, f0: 220 });
  const A = { start: 0.15, end: 0.55 }, B = { start: 1.15, end: 1.55 };
  assert.deepEqual(splitPhrases([A, { start: 0.55, end: 1.55 }], x, SR), [0, 1]);
  for (const S of [{ start: 0.55, end: 1.15 }, { start: 0.7, end: 0.9 }, { start: 0.6, end: 1.2 }]) {
    assert.deepEqual(splitPhrases([A, S, B], x, SR), [0, 1, 1], `region ${S.start}-${S.end}`);
    assert.deepEqual(splitPhrases([B, S, A], x, SR), [1, 1, 0], 'input order');
  }
  // Two regions in the same pause: still one split.
  assert.deepEqual(splitPhrases([A, { start: 0.55, end: 0.8 }, { start: 0.8, end: 1.15 }, B], x, SR), [0, 1, 1, 1]);
  // A breath 35 dB under the vowels sits below the threshold: same pause.
  const y = x.slice();
  addNoise(y, SR, { t0: 0.75, t1: 0.95, amp: 0.19 * 10 ** (-40 / 20) * Math.sqrt(3), seed: 3 });
  assert.deepEqual(splitPhrases([{ start: 0.15, end: 0.7 }, { start: 0.7, end: 1.0 }, { start: 1.0, end: 1.55 }], y, SR), [0, 1, 1]);
  // Silent regions before the first word or after the last join the phrase
  // next to them instead of making a phrase of silence.
  assert.deepEqual(splitPhrases([{ start: 0, end: 0.15 }, A], x, SR), [0, 0]);
  assert.deepEqual(splitPhrases([{ start: 0.55, end: 1.15 }, B], x, SR), [0, 0]);
  assert.deepEqual(splitPhrases([A, { start: 0.55, end: 1.15 }], x, SR), [0, 0]);
  assert.deepEqual(splitPhrases([B, { start: 1.55, end: 2 }], x, SR), [0, 0]);
  assert.deepEqual(splitPhrases([A, { start: 0.55, end: 1.15 }, B, { start: 1.55, end: 2 }], x, SR), [0, 1, 1, 1]);
  // Two separate pauses over 250 ms around an audible breath are two splits.
  const z = x.slice();
  addNoise(z, SR, { t0: 0.8, t1: 0.9, amp: 0.1, seed: 3 });
  assert.deepEqual(splitPhrases([{ start: 0.15, end: 0.8 }, { start: 0.8, end: 0.9 }, { start: 0.9, end: 1.55 }], z, SR), [0, 1, 2]);
});

test('proposeCuts: a leading /s/ before a stop closure stays in the speech (review round 2)', () => {
  // Room tone, then 120 ms of hiss, a closure of room tone, then a vowel: the
  // closure is the lead-in's quietest point, but the hiss before it is speech.
  // Room tone within 30 dB of the vowel lets the walk reach the hiss; the
  // start must stay at or before it. Before the fix it landed in the closure.
  for (const [floorDb, gap] of [[-40, 0.06], [-35, 0.04], [-38, 0.05]]) {
    const n = Math.round(1.6 * SR), x = new Float32Array(n);
    const r = (() => { let s = 1; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff * 2 - 1; }; })();
    const fl = 10 ** (floorDb / 20), sa = 10 ** (-22 / 20);
    for (let i = 0; i < n; i++) x[i] = fl * r();
    let prev = 0;
    for (let i = Math.round(0.3 * SR); i < Math.round(0.42 * SR); i++) { const v = r(); x[i] += 0.7 * sa * (v - prev); prev = v; }
    addVowel(x, SR, { t0: 0.42 + gap, t1: 0.77 + gap, f0: 180, amp: 0.3, attackMs: 10 });
    const p = proposeCuts(x, SR, { expected: 1 });
    assert.ok(p.speech.start <= 0.31, `floor ${floorDb} gap ${gap}: speech starts at ${p.speech.start}`);
  }
});
