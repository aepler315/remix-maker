// clip json word_segments (audio-first Clips flow, owner decision 2026-12-18):
// stored only when given, normalized, validated; the transcript derives from
// the typed boxes; files without the field load and re-serialize unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { buildClip, validateClip, normalizeWordSegments } from '../../src/speech/clip.js';
import { syllablesFromSegments } from '../../src/speech/words.js';
import { addVowel, addNoise } from './helpers.js';

const SR = 16000;

function voice() {
  const x = new Float32Array(2 * SR);
  addNoise(x, SR, { amp: 0.001 });
  addVowel(x, SR, { t0: 0.2, t1: 0.7, f0: 200 });
  addVowel(x, SR, { t0: 1.0, t1: 1.5, f0: 210 });
  return x;
}

const SEGS = [
  { start: 1.0, end: 1.55, text: '  son  ', guess: 'so', confidence: 0.81234, end_manual: true },
  { start: 0.18, end: 0.72, text: 'mother', start_manual: true, extra: 'dropped' },
  { start: 0.8, end: 0.95, text: 'uh', skip: true },
];

test('buildClip: word_segments stored normalized and in time order; the transcript derives from them', () => {
  const mono = voice();
  const r = syllablesFromSegments(mono, SR, SEGS);
  const clip = buildClip({ id: 'w', audio: 'w.wav', sampleRate: SR, slices: r.slices, mono, wordSegments: SEGS, wordSource: 'aligner' });
  assert.equal(clip.transcript, 'mother son');
  assert.deepEqual(clip.words, ['mother', 'son']);
  assert.deepEqual(clip.syllables.map((s) => s.label), ['moth', 'er', 'son']);
  assert.deepEqual(clip.word_segments, [
    { start: 0.18, end: 0.72, text: 'mother', start_manual: true },
    { start: 0.8, end: 0.95, text: 'uh', skip: true },
    { start: 1, end: 1.55, text: 'son', end_manual: true, guess: 'so', confidence: 0.812 },
  ]);
  assert.equal(clip.word_source, 'aligner');
  assert.deepEqual(validateClip(clip), { ok: true, errors: [], warnings: [] });
  const back = JSON.parse(JSON.stringify(clip));
  assert.deepEqual(back, clip);
  assert.deepEqual(validateClip(back).ok, true);
  // An explicit transcript wins (and validateClip says it differs from the boxes).
  const own = buildClip({ id: 'w', audio: 'w.wav', sampleRate: SR, slices: r.slices, mono, wordSegments: SEGS, transcript: 'moth.er son' });
  assert.equal(own.transcript, 'moth.er son');
  assert.deepEqual(validateClip(own).warnings, []); // same words, a manual split only
  const other = buildClip({ id: 'w', audio: 'w.wav', sampleRate: SR, slices: r.slices, mono, wordSegments: SEGS, transcript: 'brother son' });
  assert.ok(validateClip(other).warnings.some((w) => /not the typed words/.test(w)), JSON.stringify(validateClip(other)));
});

test('buildClip: without wordSegments the json has no word fields (older files keep their exact shape)', () => {
  const mono = voice();
  const slices = [{ start: 0.18, end: 0.72 }, { start: 1, end: 1.55 }];
  const clip = buildClip({ id: 'o', audio: 'o.wav', sampleRate: SR, transcript: 'a b', slices, mono });
  assert.equal('word_segments' in clip, false);
  assert.equal('word_source' in clip, false);
  // An empty list is still stored: the user cleared the boxes.
  const empty = buildClip({ id: 'o', audio: 'o.wav', sampleRate: SR, transcript: 'a b', slices, mono, wordSegments: [] });
  assert.deepEqual(empty.word_segments, []);
  assert.equal('word_source' in empty, false);
  // No transcript and no segments: an empty transcript, as before.
  assert.equal(buildClip({ id: 'o', audio: 'o.wav', sampleRate: SR, slices: [], mono }).transcript, '');
  // A bad word_source is not stored.
  assert.equal('word_source' in buildClip({ id: 'o', audio: 'o.wav', sampleRate: SR, slices, mono, wordSegments: [], wordSource: 'magic' }), false);
});

test('normalizeWordSegments: invalid entries dropped with a warning, edges clamped into the clip', () => {
  const warn = [];
  const out = normalizeWordSegments([
    { start: -0.1, end: 0.3, text: 'a' },
    { start: 0.5, end: 0.4, text: 'backwards' },
    { start: 'x', end: 1 },
    null,
    { start: 1.9, end: 2.5, text: 'b' },
    { start: 2.2, end: 2.4, text: 'outside' },
  ], 2, (m) => warn.push(m));
  assert.deepEqual(out, [{ start: 0, end: 0.3, text: 'a' }, { start: 1.9, end: 2, text: 'b' }]);
  assert.equal(warn.length, 4);
  assert.deepEqual(normalizeWordSegments('nope'), []);
  const warnings = [];
  buildClip({ id: 'o', audio: 'o.wav', sampleRate: SR, slices: [], mono: voice(), wordSegments: [{ start: 3, end: 4, text: 'x' }], warnings });
  assert.equal(warnings.length, 1);
});

test('validateClip: word_segments errors and warnings', () => {
  const mono = voice();
  const base = buildClip({ id: 'v', audio: 'v.wav', sampleRate: SR, slices: [{ start: 0.18, end: 0.72 }], mono, wordSegments: [{ start: 0.18, end: 0.72, text: 'son' }] });
  const check = (segs, extra = {}) => validateClip({ ...base, word_segments: segs, ...extra });
  assert.deepEqual(check('x').errors, ['word_segments must be an array']);
  assert.match(check([{ start: 0.5, end: 0.5, text: 'son' }]).errors.join(), /not after start/);
  assert.match(check([{ start: 0.5, end: 9, text: 'son' }]).errors.join(), /outside the clip/);
  assert.match(check([{ start: 0.1, text: 'son' }]).errors.join(), /must be numbers/);
  assert.match(check([{ start: 0.1, end: 0.5, text: 4 }]).errors.join(), /text must be a string/);
  assert.match(check([{ start: 0.1, end: 0.5, text: 'son', skip: 'yes' }]).errors.join(), /skip must be boolean/);
  assert.match(check([{ start: 0.6, end: 0.9, text: 'son' }, { start: 0.1, end: 0.5, text: '' }]).warnings.join(), /time order/);
  assert.match(check([{ start: 0.1, end: 0.6, text: 'son' }, { start: 0.5, end: 0.9, text: '' }]).warnings.join(), /overlaps/);
  assert.match(check([{ start: 0.1, end: 0.6, text: 'son', confidence: 3 }]).warnings.join(), /confidence/);
  assert.match(check([{ start: 0.1, end: 0.6, text: 'son' }], { word_source: 'magic' }).warnings.join(), /word_source/);
  assert.deepEqual(check([{ start: 0.1, end: 0.6, text: 'son' }]), { ok: true, errors: [], warnings: [] });
});

test('validateClip: an existing clip file without word fields loads as before and re-serializes byte for byte', (t) => {
  const path = new URL('../../fixtures/clip_c1.json', import.meta.url);
  if (!existsSync(path)) { t.skip('fixtures/ not present (public repo)'); return; }
  const text = readFileSync(path, 'utf8');
  const json = JSON.parse(text);
  assert.equal('word_segments' in json, false);
  const v = validateClip(json);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.equal(v.warnings.some((w) => /word/.test(w) && /segment|typed/.test(w)), false);
  const indent = /\n( +)"/.exec(text)?.[1]?.length ?? 0;
  assert.equal(JSON.stringify(json, null, indent) + (text.endsWith('\n') ? '\n' : ''), text.replace(/\r\n/g, '\n'));
});

test('validateClip: a box with a number, no letters or too many syllables is a warning on reopen; "!!!" stays out of the transcript', () => {
  // Review 2026-12-18: these were saved as if valid ("2" label, 20 ms slices, "!!!" in the transcript) and validated clean.
  const mono = voice();
  const segs = [
    { start: 0.18, end: 0.72, text: 'mother' },
    { start: 0.8, end: 0.95, text: '2' },
    { start: 0.96, end: 0.99, text: '!!!' },
    { start: 1.0, end: 1.55, text: Array(13).fill('son of a').join(' ') }, // 39 syllables in 550 ms
  ];
  const r = syllablesFromSegments(mono, SR, segs);
  assert.deepEqual(r.segments.map((s) => s.status), ['ok', 'error', 'error', 'error']);
  // The 39 syllables make no slices (were 14 ms equal parts) and stay out of the transcript, as on the Clips screen.
  assert.deepEqual(r.segments.map((s) => s.count), [2, 1, 0, 0]);
  const clip = buildClip({ id: 'b', audio: 'b.wav', sampleRate: SR, slices: r.slices, mono, wordSegments: segs });
  assert.equal(clip.transcript.includes('!!!'), false, clip.transcript);
  assert.equal(clip.transcript, 'mother 2');
  assert.deepEqual(clip.syllables.map((s) => s.label), ['moth', 'er', '2']);
  assert.equal(clip.syllables.length, r.slices.length);
  const v = validateClip(JSON.parse(JSON.stringify(clip)));
  assert.equal(v.ok, true); // warn, never block
  assert.ok(v.warnings.some((w) => /word segment 2 "2": "2": type numbers as words \(for example "two"\)/.test(w)), JSON.stringify(v.warnings));
  assert.ok(v.warnings.some((w) => /word segment 3 "!!!": .*no letters/.test(w)), JSON.stringify(v.warnings));
  assert.ok(v.warnings.some((w) => /word segment 4 .*39 syllables do not fit in 550 ms/.test(w)), JSON.stringify(v.warnings));
  assert.equal(v.warnings.length, 3, JSON.stringify(v.warnings));
});
