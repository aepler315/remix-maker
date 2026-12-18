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
import path from 'node:path';
import { readWavMono, fixture, skipUnless, CLIP1_ORACLE, ROOT, rng } from './helpers.js';
import { syllabify } from '../../src/speech/syllabify.js';
import { proposeCuts, splitPhrases } from '../../src/speech/cuts.js';
import { measureSlice, clipContext, voicedFrames, findAnchor } from '../../src/speech/measure.js';
import { buildClip, validateClip } from '../../src/speech/clip.js';

const TRANSCRIPT = 'moth.er fuck.er son of a bitch';
// Hand-fixed cuts for clip1 (seconds): the syllable boundaries of the
// acoustic reference (.smoke/accept/m2-truth/truth.json), start of "moth" to
// end of "bitch", so anchor tests are not masked by cut errors. The same cuts
// build fixtures/clip_c1.json (tools/build-e2e-fixtures.mjs).
const HAND_CUTS = [0.445, 0.803, 1.158, 1.49, 1.685, 2.085, 2.17, 2.495, 3.3];
// The reference's vowel onsets, one per hand slice.
const TRUTH_VOWELS = [0.467, 0.808, 1.237, 1.505, 1.846, 2.09, 2.175, 2.548];
// Before the truth cuts: the first hand cuts, set from the band envelope and
// the 4-10 kHz fricative band. Kept for the drag tests (more slices, other
// edges).
const OLD_HAND_CUTS = [0.30, 0.785, 1.17, 1.49, 1.69, 2.07, 2.16, 2.49, 3.28];
// Praat (to_pitch_ac, floor 65 Hz, ceiling 1000 Hz) median per hand slice.
// "er" of "mother" is a 640 Hz yelp: with the old 600 Hz ceiling Praat read
// it an octave down (309.8 Hz), as did this tracker. "a" is unvoiced at 600 Hz
// and has 6 scattered frames at 1 kHz: no reference.
const PRAAT_HZ = [452.5, 643.8, 432.5, 417.3, 426.7, 400.1, null, 406.9];

let clip1;
const loadClip1 = () => (clip1 ??= readWavMono(fixture('clip1.wav')));
const slicesOf = (cuts) => cuts.slice(0, -1).map((s, i) => ({ start: s, end: cuts[i + 1] }));
const handSlices = () => slicesOf(HAND_CUTS);
const dragSlices = () => [...slicesOf(HAND_CUTS), ...slicesOf(OLD_HAND_CUTS)];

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

test('clip1: every anchor on the hand slices within 15 ms of the vowel onset (acceptance M2)', { skip: skipUnless('clip1.wav') }, () => {
  // The anchor is the vowel onset (owner's decision 2026-12-18). Measured
  // against the reference: +4 +3 +11 -1 +3 -5 +8 0 ms. The plain steepest
  // rise was +4 +3 +11 -1 -62 +33 +43 -42 ("son" on a hammer-hit residue,
  // "of" and "a" late in connected speech, "bitch" on its /b/ burst).
  const { sampleRate, mono } = loadClip1();
  const sl = handSlices();
  const labels = syllabify(TRANSCRIPT).syllables.map((s) => s.label);
  const errs = sl.map((s, i) => (measureSlice(mono, sampleRate, s).anchor - TRUTH_VOWELS[i]) * 1000);
  const list = errs.map((e) => e.toFixed(0)).join(' ');
  errs.forEach((e, i) => assert.ok(Math.abs(e) <= 15, `${labels[i]}: ${e.toFixed(0)} ms (${list})`));
  // The first hand cuts sit up to 145 ms off the truth cuts; the anchors
  // still land on the vowels (only "of", whose old start cut is 20 ms before
  // its vowel, inside "son", reads -20 ms).
  slicesOf(OLD_HAND_CUTS).forEach((s, i) => {
    const e = (measureSlice(mono, sampleRate, s).anchor - TRUTH_VOWELS[i]) * 1000;
    assert.ok(Math.abs(e) <= (i === 5 ? 25 : 15), `old hand ${labels[i]}: ${e.toFixed(0)} ms`);
  });
  for (let i = 0; i < sl.length; i++) {
    const a = measureSlice(mono, sampleRate, sl[i]).anchor;
    assert.ok(a >= sl[i].start && a < sl[i].end);
  }
});

test('clip1_raw (the same take before separation): anchors on the hand slices', { skip: skipUnless('clip1_raw.wav') }, () => {
  // The raw take carries the game music and the hammer hits, which mask the
  // voicing of "fuck", "son" and "bitch" (the music is louder than their
  // vowels' first periods), and the rise rule decides there. Measured against
  // the reference vowels: +11 +3 -74 (the /f/) -1 +26 -5 +8 -40 (the /b/) ms.
  const { sampleRate, mono } = readWavMono(fixture('clip1_raw.wav'));
  const anchors = handSlices().map((s) => measureSlice(mono, sampleRate, s).anchor);
  const tol = [15, 10, 80, 10, 30, 10, 15, 45];
  anchors.forEach((a, i) => {
    const e = (a - TRUTH_VOWELS[i]) * 1000;
    assert.ok(Math.abs(e) <= tol[i], `slice ${i}: anchor ${a.toFixed(3)} (${e.toFixed(0)} ms)`);
  });
});

test('clip1 and clip1_raw: dragging a cut 100 ms or more from the anchor leaves it put', { skip: skipUnless('clip1.wav', 'clip1_raw.wav') }, () => {
  // Every hand slice, the end cut dragged +-50 ms and the start cut +-30 ms in
  // 1 ms steps, keeping the dragged cut at least 100 ms from the anchor.
  // Further drags pull a neighbouring syllable's rise into the search window
  // (er's end at +53 ms reaches the rise into "son"), which is the
  // contract's 60% window at work, not instability.
  for (const name of ['clip1.wav', 'clip1_raw.wav']) {
    const { sampleRate, mono } = readWavMono(fixture(name));
    for (const s of dragSlices()) {
      const a0 = measureSlice(mono, sampleRate, s).anchor;
      for (let d = -50; d <= 50; d++) {
        const end = s.end + d / 1000, start = s.start + (d * 0.6) / 1000;
        if (end >= a0 + 0.1) assert.equal(measureSlice(mono, sampleRate, { start: s.start, end }).anchor, a0, `${name} [${s.start}, ${end}]`);
        if (start <= a0 - 0.1) assert.equal(measureSlice(mono, sampleRate, { start, end: s.end }).anchor, a0, `${name} [${start}, ${s.end}]`);
      }
    }
  }
});

test('clip1 and clip1_raw: a cut drag moves the anchor only by bringing a rise into the window', { skip: skipUnless('clip1.wav', 'clip1_raw.wav') }, () => {
  // Review round 3: drags past the +-50 ms above can move an anchor far.
  // er2 [1.49, e] anchors at 1.504 for e <= 1.74 and at 1.646 for e >= 1.75:
  // the 60% window then reaches a dip-and-rise at the er/son join, which
  // out-rises er's own onset. Start drags of -120 ms move "er2", "of" and "a"
  // 95-128 ms onto the previous syllable's rise. Every such move is the
  // contract's window taking in (or losing) a rise, never the anchor drifting
  // inside an unchanged window; warning on a large move while a cut is dragged
  // belongs to the slice editor. Drags of +-120 ms, both cuts, 1 ms steps.
  for (const name of ['clip1.wav', 'clip1_raw.wav']) {
    const { sampleRate, mono } = readWavMono(fixture(name));
    for (const s of dragSlices()) {
      const a0 = findAnchor(mono, sampleRate, s.start, s.end), w0 = s.start + 0.6 * (s.end - s.start);
      for (let d = -120; d <= 120; d++) {
        for (const t of [{ start: s.start, end: s.end + d / 1000 }, { start: s.start + d / 1000, end: s.end }]) {
          if (t.start > a0 || t.end - t.start < 0.03) continue;
          const a = findAnchor(mono, sampleRate, t.start, t.end);
          if (a === a0) continue;
          const w = t.start + 0.6 * (t.end - t.start);
          assert.ok(a > w0 || a < s.start || a0 > w, `${name} [${t.start.toFixed(3)}, ${t.end.toFixed(3)}]: ${a0.toFixed(4)} -> ${a.toFixed(4)}`);
        }
      }
    }
    const er2 = (e) => findAnchor(mono, sampleRate, 1.49, e);
    assert.ok(Math.abs(er2(1.74) - 1.504) < 0.002 && Math.abs(er2(1.75) - 1.645) < 0.003, `${name} er2: ${er2(1.74)} / ${er2(1.75)}`);
  }
});

test('clip1: a shortened "son" keeps its anchor at its vowel, not the burst before it (review round 2)', { skip: skipUnless('clip1.wav') }, () => {
  // Dragging the end of [1.685, 2.085] in to 1.949 puts the vowel onset
  // (1.849) 6 ms past the 60% window. The anchor used to jump back 65 ms to
  // the drum-bleed burst at 1.784; now it stays at the window's end, next to
  // the vowel, and follows the window while the vowel is the slice's loudest
  // sound.
  const { sampleRate, mono } = loadClip1();
  for (let end = 1.949; end >= 1.92; end -= 0.001) {
    const a = findAnchor(mono, sampleRate, 1.685, end), w = 1.685 + 0.6 * (end - 1.685);
    assert.ok(Math.abs(a - w) < 0.0005 && a > 1.82, `end ${end.toFixed(3)}: anchor ${a}`);
  }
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
  // Speech starts at the voice: "moth" begins at 0.445 s in the reference.
  // The extent walk used to stop on the ~250 Hz bleed before it and take the
  // whole 200 ms lead-in cap (0.300 s).
  assert.ok(Math.abs(r.speech.start - 0.445) <= 0.015, `speech start ${r.speech.start}`);
  assert.ok(Math.abs(free.speech.start - 0.445) <= 0.015, `free speech start ${free.speech.start}`);
  assert.ok(r.speech.end > 2.9 && r.speech.end <= mono.length / sampleRate);
  // The first and last syllables' vowels fall in the first and last-but-one
  // slices; the known errors are extra cuts inside "mo" (0.556) and inside
  // "bitch" (2.718), with the fuck|er and of|a cuts missing.
  assert.ok(r.slices[0].start < CLIP1_ORACLE.moth && r.slices[0].end > CLIP1_ORACLE.moth);
  assert.deepEqual(splitPhrases(r.slices, mono, sampleRate), new Array(8).fill(0));
  // The auto "moth" slice (0.456-0.556) is the vowel; Praat gives 428.9 Hz
  // over the old 0.300-0.556 slice, whose /m/ murmur frames (132-306 Hz) once
  // pulled its pitch to 300.7 Hz.
  const moth = measureSlice(mono, sampleRate, r.slices[0]);
  assert.ok(Math.abs(12 * Math.log2(moth.f0_hz / 428.9)) <= 1, `auto moth f0 ${moth.f0_hz}`);
  assert.equal(moth.f0_confident, true);
});

test('clip1 and clip1_raw: voiced fraction of the fricatives and of "bitch" against Praat', { skip: skipUnless('clip1.wav', 'clip1_raw.wav') }, () => {
  // Praat (to_pitch_ac, 65-600 Hz) per span, stem / raw: /ch/ of "bitch"
  // 2.96-3.20 s 0 / 0; /s/ of "son" 1.70-1.80 s 0.70 / 0.70; hand "bitch"
  // 0.34 / 0.23. The stem's /ch/ used to read 25% voiced at 117 Hz (music
  // left over from the separation), over the 20% under which pitch shifting
  // is skipped; now 0. "bitch" itself must stay over 20%.
  const stem = loadClip1(), raw = readWavMono(fixture('clip1_raw.wav'));
  for (const [name, { sampleRate, mono }] of [['clip1', stem], ['clip1_raw', raw]]) {
    const m = (start, end) => measureSlice(mono, sampleRate, { start, end });
    assert.ok(m(2.96, 3.2).voiced < 0.2, `${name} /ch/: voiced ${m(2.96, 3.2).voiced}`);
    assert.equal(m(2.96, 3.2).f0_hz, null, `${name} /ch/: no pitch`);
    assert.ok(m(3.04, 3.2).voiced < 0.2, `${name} /ch/ (tight): voiced ${m(3.04, 3.2).voiced}`);
    assert.ok(m(1.7, 1.8).voiced >= 0.6, `${name} /s/: voiced ${m(1.7, 1.8).voiced}`);
    const bitch = m(2.49, 3.28).voiced;
    assert.ok(bitch >= 0.22 && bitch <= 0.45, `${name} bitch: voiced ${bitch}`);
  }
  const ch = voicedFrames(stem.mono, stem.sampleRate, 2.96, 3.2);
  assert.ok(ch.voicedHz.length / ch.total >= 0.2, 'setup: the stem\'s /ch/ is periodic in the pitch signal');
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

test('clip1 and clip1_raw: the 640 Hz "er" of mother survives the octave guard (acceptance M2)', { skip: skipUnless('clip1.wav', 'clip1_raw.wav') }, () => {
  // Praat (1 kHz ceiling): 643.8 Hz, about 7 semitones over the clip's
  // ~420 Hz median. The guard used to fold it to ~320 Hz on the raw take
  // (median 414 Hz, +7.6 st); its slice's clear octave-up reading exempts it.
  // A user-moved anchor is kept as it is.
  for (const name of ['clip1.wav', 'clip1_raw.wav']) {
    const { sampleRate, mono } = readWavMono(fixture(name));
    const slices = handSlices();
    slices[4] = { ...slices[4], anchor: 1.78421, anchor_manual: true };
    const clip = buildClip({ id: 'c1', audio: name, sampleRate, transcript: TRANSCRIPT, slices, mono });
    const er = clip.syllables[1];
    assert.ok(Math.abs(1200 * Math.log2(er.f0_hz / 643.8)) <= 50, `${name} er: ${er.f0_hz} Hz`);
    assert.equal(er.f0_confident, true, `${name} er confident`);
    assert.equal(clip.syllables[4].anchor, 1.78421, `${name} manual anchor`);
    assert.equal(clip.syllables[4].anchor_manual, true);
    assert.ok(!('octave_up' in er), 'octave_up is not serialized');
  }
});

// Hand-tuned vowel onsets in vox_full seconds, from the prior
// hyrule-nail-remixes vox.py. That script worked on vox_vocals, the separated
// stem of this recording; vox_full is the raw source, time-aligned with it
// (same length, lag 0) but not the same signal: correlation 0.80, RMS 0.099
// against the stem's 0.077, with the game and hammer noise the separation
// removed. The onset times hold for both. SPLIT: the first vowel after a pause
// over 250 ms. JOINED: a word Whisper starts a phrase on, or that follows a
// near-miss pause, but with no pause over 250 ms before it.
const VOX_SPLIT = { GET: 6.16, WHY: 8.80, YOURE1: 12.23, YOURE2: 13.61, GO2: 16.385, SON: 19.97, BITCH: 20.92, FUCK: 22.765 };
const VOX_JOINED = { FUCK1: 1.86, MO: 3.075, GO1: 14.92, YOU: 18.64, STU: 19.075 };

/** Phrase starts (slice starts where the phrase index changes) of proposeCuts + splitPhrases on a whole take. */
function voxPhraseStarts(file) {
  const { sampleRate, mono } = readWavMono(file);
  const t0 = performance.now();
  const r = proposeCuts(mono, sampleRate);
  const ph = splitPhrases(r.slices, mono, sampleRate);
  const ms = performance.now() - t0;
  const starts = [];
  r.slices.forEach((s, i) => { if (i === 0 || ph[i] !== ph[i - 1]) starts.push(s.start); });
  return { starts, ms, list: starts.map((t) => t.toFixed(2)).join(' ') };
}
const hitsOf = (starts, t) => starts.filter((s) => t - s >= 0 && t - s <= 0.12);

test('vox_full: phrases split exactly at the pauses over 250 ms', { skip: skipUnless('vox_full.wav', 'vox_align_whisper.json') }, () => {
  const { starts, ms, list } = voxPhraseStarts(fixture('vox_full.wav'));
  // First phrase: GOD at 0.48.
  assert.ok(starts[0] <= 0.48 && starts[0] >= 0.33, `first phrase at ${starts[0]}`);
  // Measured silences before each split (1 ms resolution): GET 374, WHY 257,
  // YOURE 389, YOURE 300, GO 305, SON 288, BITCH 258, FUCK 265 ms. Each phrase
  // starts 0-120 ms before its vowel (lead-in), and there are no others.
  const later = starts.slice(1);
  for (const [w, t] of Object.entries(VOX_SPLIT)) assert.equal(hitsOf(later, t).length, 1, `${w} (${t}): phrase starts ${list}`);
  assert.equal(later.length, Object.keys(VOX_SPLIT).length, `phrase starts ${list}`);
  // Near misses that must not split: GO 14.92 follows a 191 ms silence and
  // STU 19.075 a 238 ms one. Whisper starts phrases at FUCK 1.80 and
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

// The separated stem of the same take (the input the example clip was cut
// from): fixtures/vox_vocals.wav once the fixture builder makes it, else the
// speech track's local copy.
const STEM = fixture('vox_vocals.wav')
  ?? [path.join(ROOT, '.smoke/speech/vox_vocals_mono.wav')].find((p) => fs.existsSync(p)) ?? null;

test('vox stem: the same phrase breaks as the raw source', { skip: STEM ? false : 'fixture missing: vox_vocals.wav' }, () => {
  // The silence threshold used to follow the noise floor, which separation
  // lowers by 7 dB: the stem's pauses read 80-150 ms shorter than the raw
  // source's and 5 of the 8 breaks were lost (YOU'RE A NAIL ... SON OF A
  // BITCH became one phrase). Known miss, kept visible: the pause before WHY
  // (257 ms in the raw source) measures 229 ms here.
  const { starts, list } = voxPhraseStarts(STEM);
  assert.ok(starts[0] <= 0.48 && starts[0] >= 0.33, `first phrase at ${starts[0]}`);
  const later = starts.slice(1);
  for (const [w, t] of Object.entries(VOX_SPLIT)) {
    if (w !== 'WHY') assert.equal(hitsOf(later, t).length, 1, `${w} (${t}): phrase starts ${list}`);
  }
  for (const [w, t] of Object.entries(VOX_JOINED)) {
    assert.ok(!starts.some((s) => s > t - 0.3 && s <= t + 0.05), `${w} (${t}) starts a phrase: ${list}`);
  }
  // Nothing else inside the speech. After the last word (FUCK, 22.77-23.3 s)
  // the stem holds only separation residue of the hammer hits, and a residue
  // hit after a long silence (26.33 s) is a phrase of its own.
  const other = later.filter((s) => !Object.values(VOX_SPLIT).some((t) => t - s >= 0 && t - s <= 0.12));
  assert.ok(other.every((s) => s > 23.3), `phrase starts ${list}`);
});

test('vox_full with white noise 30-40 dB down: the clean phrase splits, no more', { skip: skipUnless('vox_full.wav') }, () => {
  // Review round 3: the noise-floor term (q10 + 6 dB) rose with added noise,
  // so word tails counted as silence and pauses read 50-115 ms long. At 40 dB
  // the 238 ms near miss before STU split; at 35 dB the 191 ms one before GO
  // as well. Noise level is re the take's loudest 20 ms frame.
  const { sampleRate, mono } = readWavMono(fixture('vox_full.wav'));
  const w = Math.round(0.02 * sampleRate);
  let pk = 0;
  for (let i = 0; i + w < mono.length; i += w) {
    let e = 0;
    for (let j = i; j < i + w; j++) e += mono[j] * mono[j];
    if (e / w > pk) pk = e / w;
  }
  for (const below of [40, 35, 30]) {
    const x = Float32Array.from(mono), r = rng(7);
    const amp = Math.sqrt(3 * pk) * 10 ** (-below / 20);
    for (let i = 0; i < x.length; i++) x[i] += amp * (2 * r() - 1);
    const sl = proposeCuts(x, sampleRate).slices, ph = splitPhrases(sl, x, sampleRate);
    const later = [];
    sl.forEach((q, i) => { if (i && ph[i] !== ph[i - 1]) later.push(q.start); });
    const list = `-${below} dB: ${later.map((t) => t.toFixed(2)).join(' ')}`;
    for (const [wd, t] of Object.entries(VOX_SPLIT)) assert.equal(hitsOf(later, t).length, 1, `${wd} (${t}) ${list}`);
    assert.equal(later.length, Object.keys(VOX_SPLIT).length, list);
  }
});


// Dev-set vowel onsets (vox seconds, same in the raw source and the stem) per
// phrase [start, end, [[syllable, onset]]], from the prior vox.py; null where
// it never placed one.
const VOX_ONSETS = [
  [0.38, 1.80, [['GOD', 0.48], ['DAMN', 1.03], ['IT', 1.42]]],
  [1.80, 2.68, [['FUCK', 1.86]]],
  [2.60, 6.00, [['MO', 3.075], ['THER', 3.41], ['FUCK', 3.83], ['ER', 4.13], ['SON', 4.44], ['OF', null], ['A', null], ['BITCH', 5.15]]],
  [6.08, 8.64, [['GET', 6.16], ['IN', 6.62], ['THE', 6.92], ['FUCK', 7.21], ['ING', 7.48], ['HOLE', 7.87]]],
  [8.70, 11.86, [['WHY', 8.80], ['WONT', 9.12], ['THE', 9.38], ['NAIL', 9.53], ['GO', 9.93], ['THROUGH', 10.34], ['THE', 10.60], ['FUCK', 10.725], ['ING', 11.0], ['FLOOR', 11.24]]],
  [12.07, 13.42, [['YOURE', 12.23], ['A', 12.48], ['NAIL', 12.58]]],
  [13.46, 14.74, [['YOURE', 13.61], ['A', 13.87], ['NAIL', 14.01]]],
  [14.82, 16.25, [['GO', 14.92], ['IN', 15.12], ['THE', 15.33], ['HOLE', 15.53]]],
  [16.32, 18.58, [['GO', 16.385], ['IN', 16.64], ['THE', 16.93], ['FUCK', 17.39], ['ING', 17.70], ['HOLE', 18.09]]],
  [18.56, 21.62, [['YOU', 18.64], ['STU', 19.075], ['PID', 19.54], ['SON', 19.97], ['OF', 20.25], ['A', 20.52], ['BITCH', 20.92]]],
  [22.69, 23.72, [['FUCK', 22.765]]],
];

/** Anchor errors (s) against the dev-set onsets on two slice constructions:
 *  `dip`, cuts at the band envelope's minimum between neighbouring onsets
 *  (syllables next to an unplaced one skipped), and `auto`, the proposeCuts
 *  slice (per phrase, expected count) that holds each onset. */
function devSetAnchorErrors(file) {
  const { sampleRate: sr, mono } = readWavMono(file);
  const E = clipContext(mono, sr).env;
  const dipCut = (t0, t1) => {
    let best = Math.round((t0 + 0.05) / E.hop);
    for (let k = best; k <= Math.round((t1 - 0.02) / E.hop); k++) if (E.db[k] < E.db[best]) best = k;
    return best * E.hop;
  };
  const dip = [], auto = [];
  for (const [a, b, syl] of VOX_ONSETS) {
    syl.forEach(([, t], i) => {
      if (t == null || syl[i - 1]?.[1] === null || syl[i + 1]?.[1] === null) return;
      const pr = syl[i - 1]?.[1], nx = syl[i + 1]?.[1];
      const start = pr != null ? dipCut(pr, t) : Math.max(a, t - 0.15);
      const end = nx != null ? dipCut(t, nx) : Math.min(b, t + 0.35);
      dip.push(measureSlice(mono, sr, { start, end }).anchor - t);
    });
    const crop = mono.slice(Math.round(a * sr), Math.round(b * sr));
    const r = proposeCuts(crop, sr, { expected: syl.length });
    for (const [, t] of syl) {
      const s = t == null ? null : r.slices.find((q) => t - a >= q.start && t - a < q.end);
      if (s) auto.push(measureSlice(crop, sr, s).anchor - (t - a));
    }
  }
  const summary = (e) => {
    const x = e.map((v) => Math.abs(v) * 1000).sort((p, q) => p - q);
    return { n: x.length, medianMs: x[x.length >> 1], within50: x.filter((v) => v <= 50).length };
  };
  return { dip: summary(dip), auto: summary(auto) };
}

test('dev set: anchors on dip-cut and proposed slices, raw source and stem', { skip: skipUnless('vox_full.wav') }, () => {
  // Pinned at the vowel-onset rule's measured values (acceptance M2). The
  // plain steepest-rise rule measured, as [n, median ms, within 50 ms]: raw
  // dip [48, 30.4, 33], raw auto [50, 30.7, 33], stem dip [48, 26.8, 35],
  // stem auto [50, 27.3, 35]. The vowel onset is better within 50 ms on the
  // dip slices (38 and 37), worse by 2 on the auto slices and worse in the
  // median: it moves 19-20 of the 48 anchors, about as many closer to these
  // onsets as further (the nasal before "nail" counts as its vowel, the /w/ of
  // "why" does not). These onsets come from the prior vox.py and are coarse:
  // on the example clip they sit up to 25 ms from the acoustic reference,
  // where the vowel onset is within 11 ms on all eight syllables.
  const cases = [['vox_full', fixture('vox_full.wav'), { dip: [48, 30.4, 38], auto: [50, 40.9, 31] }]];
  if (STEM) cases.push(['stem', STEM, { dip: [48, 30.4, 37], auto: [50, 33.1, 33] }]);
  for (const [name, file, want] of cases) {
    const got = devSetAnchorErrors(file);
    for (const k of ['dip', 'auto']) {
      const [n, med, w50] = want[k], g = got[k];
      const msg = `${name} ${k}: n ${g.n}, median ${g.medianMs.toFixed(1)} ms, ${g.within50} within 50 ms`;
      assert.equal(g.n, n, msg);
      assert.ok(g.medianMs <= med + 0.5, msg);
      assert.ok(g.within50 >= w50, msg);
    }
  }
});

test('fixtures/clip_c1.json: the reference cuts and the true pitch of "er" (regenerated by tools/build-e2e-fixtures.mjs)', { skip: skipUnless('clip_c1.json') }, () => {
  const c1 = JSON.parse(fs.readFileSync(fixture('clip_c1.json'), 'utf8'));
  const cuts = [...c1.syllables.map((s) => s.start), c1.syllables.at(-1).end];
  cuts.forEach((t, i) => assert.ok(Math.abs(t - HAND_CUTS[i]) <= 0.002, `cut ${i}: ${t} vs ${HAND_CUTS[i]}`));
  const er = c1.syllables[1];
  assert.ok(Math.abs(1200 * Math.log2(er.f0_hz / 643.8)) <= 50 && er.f0_confident === true, `er: ${er.f0_hz} Hz`);
  c1.syllables.forEach((s, i) => assert.ok(Math.abs(s.anchor - TRUTH_VOWELS[i]) <= 0.015, `${s.label}: anchor ${s.anchor}`));
  const auto = JSON.parse(fs.readFileSync(fixture('clip_c1_auto.json'), 'utf8'));
  assert.ok(Math.abs(auto.syllables[0].start - 0.445) <= 0.015, `auto start ${auto.syllables[0].start}`);
});
