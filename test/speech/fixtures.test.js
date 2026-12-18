// Real-audio checks on the example clip (skipped when fixtures/ is missing;
// `npm run fixtures` builds them).
//
// Reference for clip1 anchors: the hand-placed vowel onsets of the prior
// hyrule-nail-remixes script (CLIP1_ORACLE), not Whisper. Whisper's word
// starts for this clip (MOTHER 0.02, FUCKIN 0.46, SON 1.19, OF 1.59, A 1.97,
// BITCH 2.54) are shifted one word early. Evidence: the 250-3500 Hz band stays
// 20 dB under the clip's peak until 0.44 s (noise, then a weak voiced /m/
// murmur at 0.30-0.44 s); the first vowel rises at 0.46-0.49 s, so 0.46 is
// "mo", not "fuck". A 4-10 kHz burst at 1.14-1.22 s is the /f/ of "fuck",
// where Whisper puts SON. After 0.45 s there are 8 vowel nuclei for the 8
// syllables. Whisper and the oracle agree only at "bitch" (2.54 / 2.55).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readWavMono, fixture, skipUnless, CLIP1_ORACLE } from './helpers.js';
import { syllabify } from '../../src/speech/syllabify.js';
import { proposeCuts, splitPhrases } from '../../src/speech/cuts.js';
import { measureSlice, clipContext } from '../../src/speech/measure.js';
import { buildClip, validateClip } from '../../src/speech/clip.js';

const TRANSCRIPT = 'moth.er fuck.er son of a bitch';
// Hand-fixed cuts for clip1 (seconds), set from the band envelope and the
// 4-10 kHz fricative band, so anchor tests are not masked by cut errors.
const HAND_CUTS = [0.30, 0.785, 1.17, 1.49, 1.69, 2.07, 2.16, 2.49, 3.28];
// Praat (to_pitch_ac, floor 65 Hz, ceiling 600 Hz) median per hand slice; "a" is unvoiced there.
const PRAAT_HZ = [438.8, 309.8, 432.8, 417.3, 427.2, 400.1, null, 406.9];

let clip1;
const loadClip1 = () => (clip1 ??= readWavMono(fixture('clip1.wav')));
const handSlices = () => HAND_CUTS.slice(0, -1).map((s, i) => ({ start: s, end: HAND_CUTS[i + 1] }));

test('clip1: nothing louder than the noise floor before 0.44 s (why Whisper MOTHER 0.02 is wrong)', { skip: skipUnless('clip1.wav') }, () => {
  const { sampleRate, mono } = loadClip1();
  const E = clipContext(mono, sampleRate).env;
  let pre = -Infinity, all = -Infinity;
  for (let k = 0; k < E.frames; k++) {
    if (k < 440) pre = Math.max(pre, E.db[k]);
    all = Math.max(all, E.db[k]);
  }
  assert.ok(pre - all < -18, `band level before 0.44 s is ${(pre - all).toFixed(1)} dB re peak`);
  // The first vowel ("mo") is voiced right after 0.46 s.
  const m = measureSlice(mono, sampleRate, { start: 0.46, end: 0.6 });
  assert.ok(m.voiced > 0.8 && m.f0_hz > 380, `0.46-0.60: voiced ${m.voiced}, f0 ${m.f0_hz}`);
});

test('clip1: anchors on hand-fixed slices vs the oracle', { skip: skipUnless('clip1.wav') }, () => {
  const { sampleRate, mono } = loadClip1();
  const sl = handSlices();
  const labels = syllabify(TRANSCRIPT).syllables.map((s) => s.label);
  const anchors = sl.map((s) => measureSlice(mono, sampleRate, s).anchor);
  const err = (i, t) => Math.abs(anchors[i] - t) * 1000;
  // moth / er / fuck / er: measured -4, +1, +18, -26 ms.
  for (const [i, t] of [[0, CLIP1_ORACLE.moth], [1, CLIP1_ORACLE.er1], [2, CLIP1_ORACLE.fuck], [3, CLIP1_ORACLE.er2]]) {
    assert.ok(err(i, t) <= 30, `${labels[i]}: anchor ${anchors[i].toFixed(3)} vs ${t} (${err(i, t).toFixed(0)} ms)`);
  }
  // Known misses, kept visible rather than widened away: "son" anchors on a
  // rise at 1.78 s (Demucs residue of a hammer hit, 1.795 s in the raw mix)
  // 56 ms before the vowel; "bitch" anchors on its /b/ burst at 2.506 s, 44 ms
  // before the vowel. Both stay under 60 ms.
  assert.ok(err(4, CLIP1_ORACLE.son) <= 60, `son ${anchors[4]}`);
  assert.ok(err(7, CLIP1_ORACLE.bitch) <= 60, `bitch ${anchors[7]}`);
  for (let i = 0; i < sl.length; i++) assert.ok(anchors[i] >= sl[i].start && anchors[i] < sl[i].end);
});

test('clip1: pitch per hand slice within 50 cents of Praat', { skip: skipUnless('clip1.wav') }, () => {
  const { sampleRate, mono } = loadClip1();
  handSlices().forEach((s, i) => {
    if (PRAAT_HZ[i] == null) return;
    const m = measureSlice(mono, sampleRate, s);
    const cents = 1200 * Math.log2(m.f0_hz / PRAAT_HZ[i]);
    assert.ok(Math.abs(cents) <= 50, `slice ${i}: ${m.f0_hz} Hz vs Praat ${PRAAT_HZ[i]} (${cents.toFixed(0)} c)`);
  });
});

test('clip1: proposeCuts with and without the expected count; one phrase', { skip: skipUnless('clip1.wav') }, () => {
  const { sampleRate, mono } = loadClip1();
  const n = syllabify(TRANSCRIPT).syllables.length;
  assert.equal(n, 8);
  const free = proposeCuts(mono, sampleRate);
  // Measured: 7 slices, one short of 8 (fuck|er and of|a uncut, an extra cut inside "bitch").
  assert.equal(free.slices.length, 7);
  assert.equal(free.mismatch, 0); // no count given
  const r = proposeCuts(mono, sampleRate, { expected: n });
  assert.equal(r.slices.length, n);
  assert.equal(r.mismatch, 0);
  // Speech starts after Whisper's 0.02 and before the first vowel (0.46).
  assert.ok(r.speech.start > 0.2 && r.speech.start < 0.47, `speech start ${r.speech.start}`);
  assert.ok(r.speech.end > 2.9 && r.speech.end <= mono.length / sampleRate);
  // The first and last syllables' vowels fall in the first and last-but-one
  // slices; the known errors are extra cuts inside "mo" (0.556) and inside
  // "bitch" (2.718), with the fuck|er and of|a cuts missing.
  assert.ok(r.slices[0].start < CLIP1_ORACLE.moth && r.slices[0].end > CLIP1_ORACLE.moth);
  assert.deepEqual(splitPhrases(r.slices, mono, sampleRate), new Array(8).fill(0));
  // The auto "moth" slice (0.300-0.556) holds more /m/ murmur frames
  // (132-306 Hz) than vowel frames; Praat gives 428.9 Hz over that span. Its
  // pitch used to read 300.7 Hz.
  const moth = measureSlice(mono, sampleRate, r.slices[0]);
  assert.ok(Math.abs(12 * Math.log2(moth.f0_hz / 428.9)) <= 1, `auto moth f0 ${moth.f0_hz}`);
  assert.equal(moth.f0_confident, true);
});

test('clip1: "a" (Praat: unvoiced) is not reported as a confident pitch', { skip: skipUnless('clip1.wav') }, () => {
  const { sampleRate, mono } = loadClip1();
  const m = measureSlice(mono, sampleRate, handSlices()[6]);
  assert.ok(m.f0_hz == null || m.f0_confident === false, `"a": ${m.f0_hz} Hz, confident ${m.f0_confident}`);
});

test('clip1 cropped tight to its speech keeps one phrase', { skip: skipUnless('clip1.wav') }, () => {
  // Users often trim a clip to its words. The silence threshold used to come
  // from the clip's own quietest 10% of frames, which in a tight crop is
  // speech: on 0.46-3.15 s it rose to -17.6 dB and split "moth.er | fuck.er"
  // at a 280 ms stretch Praat calls voiced.
  const { sampleRate, mono } = loadClip1();
  const full = splitPhrases(handSlices(), mono, sampleRate);
  for (const [a, b] of [[0.46, 3.15], [0.47, 2.95], [0.44, 3.3]]) {
    const crop = mono.slice(Math.round(a * sampleRate), Math.round(b * sampleRate));
    const sl = handSlices()
      .map((s) => ({ start: Math.max(0, s.start - a), end: Math.min(b - a, s.end - a) }))
      .filter((s) => s.end > s.start);
    assert.deepEqual(splitPhrases(sl, crop, sampleRate), full.slice(0, sl.length), `hand slices, crop ${a}-${b}`);
    const r = proposeCuts(crop, sampleRate, { expected: 8 });
    assert.deepEqual(splitPhrases(r.slices, crop, sampleRate), new Array(r.slices.length).fill(0), `proposed cuts, crop ${a}-${b}`);
    const clip = buildClip({ id: 'c1', audio: 'crop.wav', sampleRate, transcript: TRANSCRIPT, slices: sl, mono: crop });
    assert.equal(clip.phrases.length, 1, `buildClip, crop ${a}-${b}`);
  }
});

test('clip1: buildClip on hand slices gives a valid clip near the Praat median', { skip: skipUnless('clip1.wav') }, () => {
  const { sampleRate, mono } = loadClip1();
  const clip = buildClip({ id: 'c1', audio: 'clip1.wav', sampleRate, transcript: TRANSCRIPT, slices: handSlices(), mono });
  assert.deepEqual(validateClip(clip), { ok: true, errors: [], warnings: [] });
  assert.ok(clip.f0_median_hz > 395 && clip.f0_median_hz < 440, `median ${clip.f0_median_hz}`);
  assert.deepEqual(clip.syllables.map((s) => s.label), ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch']);
  assert.equal(clip.phrases.length, 1);
});

// Hand-tuned vowel onsets in vox_full seconds, from the prior
// hyrule-nail-remixes vox.py (vox_full is the same recording as its
// vox_vocals: correlation 1.0 at lag 0). SPLIT: the first vowel after a pause
// over 250 ms. JOINED: a word Whisper starts a phrase on, or that follows a
// near-miss pause, but with no pause over 250 ms before it.
const VOX_SPLIT = { GET: 6.16, WHY: 8.80, YOURE1: 12.23, YOURE2: 13.61, GO2: 16.385, SON: 19.97, BITCH: 20.92, FUCK: 22.765 };
const VOX_JOINED = { FUCK1: 1.86, MO: 3.075, GO1: 14.92, YOU: 18.64, STU: 19.075 };

test('vox_full: phrases split exactly at the pauses over 250 ms', { skip: skipUnless('vox_full.wav', 'vox_align_whisper.json') }, () => {
  const { sampleRate, mono } = readWavMono(fixture('vox_full.wav'));
  const t0 = performance.now();
  const r = proposeCuts(mono, sampleRate);
  const ph = splitPhrases(r.slices, mono, sampleRate);
  const ms = performance.now() - t0;
  const starts = [];
  r.slices.forEach((s, i) => { if (i === 0 || ph[i] !== ph[i - 1]) starts.push(s.start); });
  const list = starts.map((t) => t.toFixed(2)).join(' ');
  // First phrase: GOD at 0.48.
  assert.ok(starts[0] <= 0.48 && starts[0] >= 0.33, `first phrase at ${starts[0]}`);
  // Measured silences before each split (1 ms resolution): GET 378, WHY 261,
  // YOURE 393, YOURE 304, GO 309, SON 292, BITCH 262, FUCK 269 ms. Each phrase
  // starts 0-120 ms before its vowel (lead-in), and there are no others.
  const later = starts.slice(1);
  for (const [w, t] of Object.entries(VOX_SPLIT)) {
    const hits = later.filter((s) => t - s >= 0 && t - s <= 0.12);
    assert.equal(hits.length, 1, `${w} (${t}): phrase starts ${list}`);
  }
  assert.equal(later.length, Object.keys(VOX_SPLIT).length, `phrase starts ${list}`);
  // Near misses that must not split: GO 14.92 follows a 195 ms silence and
  // STU 19.075 a 242 ms one. Whisper starts phrases at FUCK 1.80 and
  // YOU 18.60 with no pause at all (its 1.80 and 2.62 phrases overlap the
  // previous one).
  for (const [w, t] of Object.entries(VOX_JOINED)) {
    assert.ok(!starts.some((s) => s > t - 0.3 && s <= t + 0.05), `${w} (${t}) starts a phrase: ${list}`);
  }
  // Whisper's phrases that do follow a pause over 250 ms each have a phrase
  // start within 150 ms (Whisper's word starts run early, often by more).
  const W = JSON.parse(fs.readFileSync(fixture('vox_align_whisper.json'), 'utf8'));
  for (const i of [0, 3, 4, 5, 6, 8, 10]) {
    const w = W[i].w[0].s;
    const d = Math.min(...starts.map((s) => Math.abs(s - w)));
    assert.ok(d <= 0.15, `whisper phrase ${i} at ${w}: nearest phrase start ${(d * 1000).toFixed(0)} ms away`);
  }
  assert.ok(ms < 1000, `proposeCuts + splitPhrases took ${ms.toFixed(0)} ms`);
});
