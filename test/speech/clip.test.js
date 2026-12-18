import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildClip, validateClip, CLIP_VERSION } from '../../src/speech/clip.js';
import { proposeCuts } from '../../src/speech/cuts.js';
import { addVowel, addNoise } from './helpers.js';

const SR = 44100;

// Four syllables "hel lo wor ld"-like: 200 Hz, then one at 400 Hz (an octave
// up: the guard must fold it), then a 350 ms pause, then a 210 Hz syllable.
function fourSyllables() {
  const x = new Float32Array(Math.round(2 * SR));
  addNoise(x, SR, { amp: 0.002 });
  addVowel(x, SR, { t0: 0.1, t1: 0.3, f0: 200 });
  addVowel(x, SR, { t0: 0.35, t1: 0.55, f0: 200 });
  addVowel(x, SR, { t0: 0.6, t1: 0.8, f0: 400 });
  addVowel(x, SR, { t0: 1.15, t1: 1.4, f0: 210 });
  return x;
}

test('buildClip: measures, guards, trims, fades, phrases and ids', () => {
  const mono = fourSyllables();
  const slices = [{ start: 0.08, end: 0.33 }, { start: 0.33, end: 0.58 }, { start: 0.58, end: 0.9 }, { start: 1.1, end: 1.5 }];
  const clip = buildClip({ id: 'c1', audio: 'clip1.wav', sampleRate: SR, transcript: 'hel.lo world here', slices, mono });
  assert.equal(clip.version, CLIP_VERSION);
  assert.equal(clip.id, 'c1');
  assert.equal(clip.sample_rate, SR);
  assert.equal(clip.duration_s, 2);
  assert.deepEqual(clip.words, ['hello', 'world', 'here']);
  assert.deepEqual(clip.syllables.map((s) => s.id), ['c1s1', 'c1s2', 'c1s3', 'c1s4']);
  assert.deepEqual(clip.syllables.map((s) => s.label), ['hel', 'lo', 'world', 'here']);
  assert.deepEqual(clip.syllables.map((s) => s.word), [0, 0, 1, 2]);
  assert.deepEqual(clip.syllables.map((s) => s.phrase), [0, 0, 0, 1]);
  assert.equal(clip.phrases.length, 2);
  // Median over all voiced frames: ~40 at 200 Hz, ~25 at 210 Hz, ~20 at 400 Hz.
  assert.ok(clip.f0_median_hz >= 199 && clip.f0_median_hz <= 211, `median ${clip.f0_median_hz}`);
  const [a, b, c, d] = clip.syllables;
  assert.ok(Math.abs(a.f0_hz - 200) < 2 && a.f0_confident);
  assert.ok(Math.abs(c.f0_hz - 200) < 2, `folded ${c.f0_hz}`); // 400 Hz folded an octave down
  assert.equal(c.f0_confident, false);
  assert.equal(c.f0_manual, false);
  assert.ok(Math.abs(d.f0_hz - 210) < 2 && d.f0_confident);
  for (const s of clip.syllables) {
    assert.equal(s.kind, 'word');
    assert.ok(s.anchor >= s.start && s.anchor < s.end);
    // Trimmed to a zero crossing within 5 ms of the requested cut.
    const i = Math.round(s.start * SR);
    assert.ok(Math.abs(mono[i]) <= Math.max(Math.abs(mono[i - 1] ?? 0), Math.abs(mono[i + 1] ?? 0)) + 1e-9);
    for (const f of [s.fade_in_ms, s.fade_out_ms]) assert.ok(f >= 3 && f <= 5);
    assert.ok(s.voiced > 0.5 && s.loudness_db < 0);
  }
  // A shared cut stays shared after trimming.
  assert.equal(a.end, b.start);
  assert.ok(Math.abs(b.anchor - 0.35) < 0.01 && Math.abs(c.anchor - 0.6) < 0.01, `${b.anchor} ${c.anchor}`);
  assert.deepEqual(validateClip(clip), { ok: true, errors: [], warnings: [] });
  // JSON round trip keeps it valid (no Infinity/NaN).
  assert.deepEqual(validateClip(JSON.parse(JSON.stringify(clip))).ok, true);
});

test('buildClip: manual pitch and anchor survive; regions get no word and no transcript label', () => {
  const mono = fourSyllables();
  const slices = [
    { start: 0.58, end: 0.9, f0_hz: 400, f0_manual: true },
    { start: 0.08, end: 0.33, anchor: 0.2, anchor_manual: true },
    { start: 1.1, end: 1.5, kind: 'region', label: 'laugh' },
    { start: 0.33, end: 0.58 },
  ];
  const clip = buildClip({ id: 'x', audio: 'x.wav', sampleRate: SR, transcript: 'one two three', slices, mono });
  const [s1, s2, s3, s4] = clip.syllables;
  assert.deepEqual(clip.syllables.map((s) => s.label), ['one', 'two', 'three', 'laugh']);
  assert.equal(s1.anchor, 0.2);
  assert.equal(s1.anchor_manual, true);
  assert.equal(s3.f0_hz, 400);
  assert.equal(s3.f0_manual, true);
  assert.equal(s3.f0_confident, true);
  assert.equal(s4.kind, 'region');
  assert.equal(s4.word, null);
  assert.ok(s2.start < s3.start && s3.start < s4.start);
  assert.deepEqual(validateClip(clip).errors, []);
});

test('buildClip: label/slice count mismatch builds anyway and validateClip warns', () => {
  const mono = fourSyllables();
  const r = proposeCuts(mono, SR, { expected: 4 });
  const clip = buildClip({ id: 'c2', audio: 'c2.wav', sampleRate: SR, transcript: 'a b c d e f', slices: r.slices, mono });
  assert.equal(clip.syllables.length, 4);
  const v = validateClip(clip);
  assert.equal(v.ok, true);
  assert.match(v.warnings.join('\n'), /4 word slices for 6 transcript syllables/);
});

test('buildClip without samples carries measurements over (label-only rebuild)', () => {
  const slices = [
    { start: 0.1, end: 0.3, anchor: 0.12, f0_hz: 220, f0_confident: true, voiced: 0.9, loudness_db: -20, phrase: 0 },
    { start: 0.3, end: 0.6, anchor: 0.31, f0_hz: 230, f0_confident: true, voiced: 0.8, loudness_db: -22, phrase: 0 },
  ];
  const clip = buildClip({ id: 'c3', audio: 'c3.wav', sampleRate: SR, duration: 1, transcript: 'moth.er', slices });
  assert.deepEqual(clip.syllables.map((s) => [s.label, s.anchor, s.f0_hz]), [['moth', 0.12, 220], ['er', 0.31, 230]]);
  assert.equal(clip.f0_median_hz, 225);
  assert.deepEqual(validateClip(clip).errors, []);
});

test('validateClip: rejects what other modules cannot use, warns on the rest', () => {
  assert.equal(validateClip(null).ok, false);
  assert.equal(validateClip({ id: 'a', syllables: 'no' }).ok, false);
  const good = {
    version: 1, id: 'c1', audio: 'c1.wav', sample_rate: 44100, duration_s: 2, transcript: 'moth.er',
    words: ['mother'], f0_median_hz: 200, phrases: [{ index: 0, start: 0.1, end: 0.6 }],
    syllables: [
      { id: 'c1s1', label: 'moth', word: 0, phrase: 0, kind: 'word', start: 0.1, end: 0.3, anchor: 0.12, f0_hz: 200, f0_confident: true, f0_manual: false, voiced: 0.9, loudness_db: -20, fade_in_ms: 3, fade_out_ms: 5 },
      { id: 'c1s2', label: 'er', word: 0, phrase: 0, kind: 'word', start: 0.3, end: 0.6, anchor: 0.32, f0_hz: null, f0_confident: false, f0_manual: false, voiced: 0.1, loudness_db: -30, fade_in_ms: 5, fade_out_ms: 3 },
    ],
  };
  assert.deepEqual(validateClip(good), { ok: true, errors: [], warnings: [] });
  const bad = (mut) => { const c = structuredClone(good); mut(c); return validateClip(c); };
  assert.match(bad((c) => { c.syllables[0].anchor = 0.3; }).errors.join(), /anchor/);
  assert.match(bad((c) => { c.syllables[1].end = 0.2; }).errors.join(), /not after start/);
  assert.match(bad((c) => { c.syllables[1].end = 3; }).errors.join(), /outside the clip/);
  assert.match(bad((c) => { c.syllables[1].id = 'c1s1'; }).errors.join(), /duplicate id/);
  assert.match(bad((c) => { c.syllables[0].f0_hz = -5; }).errors.join(), /f0_hz/);
  assert.match(bad((c) => { c.syllables[0].kind = 'blob'; }).errors.join(), /kind/);
  assert.match(bad((c) => { c.syllables[0].word = 4; }).errors.join(), /word index/);
  assert.match(bad((c) => { c.version = 9; }).errors.join(), /version/);
  assert.match(bad((c) => { c.syllables[0].fade_in_ms = 8; }).warnings.join(), /outside 3-5 ms/);
  assert.match(bad((c) => { c.syllables.reverse(); }).warnings.join(), /clip order/);
  assert.match(bad((c) => { c.syllables[1].start = 0.25; }).warnings.join(), /overlaps/);
  assert.equal(bad((c) => { c.syllables[1].start = 0.25; }).ok, true);
});

test('buildClip: slices wholly outside the clip are dropped with a warning, not thrown', () => {
  const mono = fourSyllables(); // 2 s
  const warnings = [];
  const clip = buildClip({
    id: 'c1', audio: 'a.wav', sampleRate: SR, transcript: 'a b c d', mono, warnings,
    slices: [
      { start: -0.5, end: -0.1 }, // before 0
      { start: 0.08, end: 0.33 },
      { start: 0.33, end: 0.58 },
      { start: 2.5, end: 2.6 }, // past the end
      { start: 1.9, end: 2.4 }, // straddles the end: clamped, kept
    ],
  });
  assert.deepEqual(clip.syllables.map((s) => s.label), ['b', 'c', 'd']);
  // Clip order is -0.5, 0.08, 0.33, 1.9, 2.5. The dropped first slice uses
  // up "a", so "b" and "c" stay on the slices they were paired with; the
  // straddling slice is clamped to the clip's end and keeps "d".
  assert.equal(clip.syllables[2].end, 2);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /slice 1 .*dropped/);
  assert.match(warnings[1], /slice 4 .*dropped/);
  const v = validateClip(clip);
  assert.equal(v.ok, true, v.errors.join('; '));
  assert.deepEqual(v.warnings, ['3 word slices for 4 transcript syllables']);
  // Without a collector it still builds.
  assert.equal(buildClip({ id: 'c1', audio: 'a.wav', sampleRate: SR, transcript: 'a', mono, slices: [{ start: 3, end: 4 }] }).syllables.length, 0);
});
