// Aligner wiring of the Clips screen (owner decision 2026-12-18): hand cuts
// kept through a re-align, the cut-source chip, the confidence flag and the
// progress line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeKeptCuts, cutSourceState, isLowConf, LOW_CONF, alignProgressText, NOT_ALIGNED, handEntryKinds, handlesOf, fallbackShort, savedCutsUnknown, CHIP_TOKEN_MAX } from '../../src/ui/screens/clips.js';

test('mergeKeptCuts: each hand cut replaces the nearest proposed edge, the count holds', () => {
  const r = mergeKeptCuts([0.4, 0.8, 1.16, 1.49, 1.7], [0.83, 1.5]);
  assert.deepEqual(r.bounds, [0.4, 0.83, 1.16, 1.5, 1.7]);
  assert.equal(r.kept, 2);
});

test('mergeKeptCuts: a hand speech-start edge replaces the proposed start', () => {
  const r = mergeKeptCuts([0.45, 0.8, 1.2], [{ t: 0.3, edge: 'start' }]);
  assert.deepEqual(r.bounds, [0.3, 0.8, 1.2]);
  const e = mergeKeptCuts([0.45, 0.8, 1.2], [{ t: 1.4, edge: 'end' }]);
  assert.deepEqual(e.bounds, [0.45, 0.8, 1.4]);
  assert.equal(e.kept, 1);
});

// Review finding (major): a hand cut inside the last slice replaced the
// proposed speech end, cutting 297 ms of "bitch" off; extra hand cuts were
// dropped and the span shrank, while the chip said they were kept.
test('mergeKeptCuts: a hand cut never moves the speech start or end', () => {
  const b = [0.46, 0.8, 1.2, 1.6, 2.0, 2.5, 3.28];
  const end = mergeKeptCuts(b, [2.983]);
  assert.equal(end.bounds[0], 0.46);
  assert.equal(end.bounds[end.bounds.length - 1], 3.28, 'speech end stays');
  assert.ok(end.bounds.includes(2.983) && end.kept === 1 && end.dropped === 0);
  assert.equal(end.bounds.length, b.length, 'the count holds: 2.983 took the proposed 2.5');
  const start = mergeKeptCuts(b, [0.6]);
  assert.equal(start.bounds[0], 0.46, 'speech start stays');
  assert.ok(start.bounds.includes(0.6));
});

test('mergeKeptCuts: more hand cuts than proposed cuts are all kept, the span holds', () => {
  const r = mergeKeptCuts([0.46, 1.2, 2.0, 3.28], [0.8, 1.1, 1.5, 1.7, 2.1, 2.5]);
  assert.deepEqual(r.bounds, [0.46, 0.8, 1.1, 1.5, 1.7, 2.1, 2.5, 3.28]);
  assert.equal(r.kept, 6);
  assert.equal(r.dropped, 0);
});

test('mergeKeptCuts: a hand cut outside the proposed speech is dropped and counted', () => {
  const r = mergeKeptCuts([0.5, 1.0, 1.5], [0.3, 1.49, 1.6]);
  assert.deepEqual(r.bounds, [0.5, 1.0, 1.5], '1.49 is within minGap of the end');
  assert.equal(r.kept, 0);
  assert.equal(r.dropped, 3);
  const chip = cutSourceState({ source: 'aligner', transcript: 'a b', kept: 0, dropped: 3 }, 'a b');
  assert.match(chip.text, /3 hand dropped/);
  assert.equal(chip.cls, 'warn');
  assert.match(chip.title, /3 hand cuts outside the proposed speech dropped/);
});

test('handEntryKinds: only the first and last handle are outer edges', () => {
  const hs = handlesOf([{ start: 0.4, end: 0.8 }, { start: 0.8, end: 1.2 }]);
  assert.deepEqual(handEntryKinds([0.4, 0.8, 1.2], hs), [{ t: 0.4, edge: 'start' }, { t: 0.8, edge: null }, { t: 1.2, edge: 'end' }]);
});

test('mergeKeptCuts: two hand cuts near one proposed edge both stay; a proposed edge too close to a hand one goes', () => {
  const r = mergeKeptCuts([0.4, 0.8, 1.2, 1.6], [0.79, 0.81]);
  assert.equal(r.kept, 2);
  assert.ok(r.bounds.includes(0.79) && r.bounds.includes(0.81));
  assert.deepEqual(r.bounds, [0.4, 0.79, 0.81, 1.6], 'both hand cuts kept; 1.2 went to the second hand cut');
  const close = mergeKeptCuts([0.4, 0.8, 0.81, 1.2], [0.805]);
  assert.ok(close.bounds.includes(0.805) && close.bounds.every((b, i) => !i || b - close.bounds[i - 1] >= 0.02 || b === 0.805 || close.bounds[i - 1] === 0.805));
});

test('mergeKeptCuts with no hand cuts is the proposal', () => {
  assert.deepEqual(mergeKeptCuts([0.1, 0.5, 0.9], []).bounds, [0.1, 0.5, 0.9]);
});

test('cutSourceState names the method and why it fell back', () => {
  assert.equal(cutSourceState(null), null);
  const al = cutSourceState({ source: 'aligner', model: 'hubert-large-q4', backend: 'wasm', transcript: 'moth.er', low: 2, kept: 1 }, 'moth.er');
  assert.match(al.text, /^Cuts: aligner · 2 low$/);
  assert.equal(al.cls, '');
  assert.match(al.title, /HuBERT/);
  assert.match(al.title, /1 cut you placed or moved by hand kept/);
  const stale = cutSourceState({ source: 'aligner', transcript: 'moth.er' }, 'mother');
  assert.ok(stale.stale && stale.cls === 'warn' && /transcript changed/.test(stale.text) && /Re-align/.test(stale.title));
  const tok = cutSourceState({ source: 'envelope', fallbackReason: 'cannot spell "2"', token: '2', transcript: 'a 2' }, 'a 2');
  assert.match(tok.text, /envelope \(cannot spell "2"\)/);
  assert.equal(tok.cls, 'warn');
  assert.match(tok.title, /numbers as words/);
  assert.match(cutSourceState({ source: 'envelope', fallbackReason: 'aligner unavailable: 404' }, '').text, /aligner unavailable/);
  assert.match(cutSourceState({ source: 'envelope', fallbackReason: 'no transcript' }, '').text, /no transcript/);
  assert.match(cutSourceState({ source: 'envelope', fallbackReason: 'aligner did not answer within 30 s; it will reload on the next call' }, '').text, /timed out/);
});

test('isLowConf flags only known low values', () => {
  assert.equal(isLowConf(LOW_CONF / 2), true);
  assert.equal(isLowConf(LOW_CONF), false);
  assert.equal(isLowConf(0.5), false);
  assert.equal(isLowConf(null), false);
  assert.equal(isLowConf(undefined), false);
});

test('alignProgressText: size, cache and phases', () => {
  assert.match(alignProgressText({ phase: 'download', loaded: 120e6, total: 241498349 }), /120.0 MB \/ 241.5 MB/);
  assert.match(alignProgressText({ phase: 'download', cached: true, total: 241498349 }), /from cache/);
  assert.match(alignProgressText({ phase: 'compile' }), /Preparing/);
  assert.match(alignProgressText({ phase: 'align', chunk: 1, chunks: 2 }), /1\/2/);
  assert.match(alignProgressText({ phase: 'start' }, 241498349), /241.5 MB the first time/);
});

test('cutSourceState while a new clip waits for the aligner: never "unavailable"', () => {
  const info = { source: 'envelope', fallbackReason: NOT_ALIGNED, transcript: 'a b' };
  assert.equal(cutSourceState({ ...info, aligning: true }, 'a b').text, 'Cuts: envelope (aligning…)');
  const idle = cutSourceState(info, 'a b');
  assert.equal(idle.text, 'Cuts: envelope (not aligned yet)');
  assert.match(idle.title, /Re-align/);
});

// Review findings (minor): a transcript too long for the clip said "aligner
// unavailable"; a long unspellable word hid the rest of the chip.
test('fallbackShort names the real cause', () => {
  assert.equal(fallbackShort('169 frames cannot hold 347 tokens'), 'transcript too long');
  assert.equal(fallbackShort('the clip (900 ms) is too short for 400 letters'), 'transcript too long');
  assert.equal(fallbackShort('the clip is too short to align (20 ms)'), 'clip too short to align');
  assert.equal(fallbackShort('The transcript has no words to align'), 'no transcript');
  assert.equal(fallbackShort('aligner unavailable: 404'), 'aligner unavailable');
  assert.match(cutSourceState({ source: 'envelope', fallbackReason: '169 frames cannot hold 347 tokens', transcript: 'x' }, 'x').text, /transcript too long/);
  const long = 'supercalifragilisticexpialidocious2000';
  const t = cutSourceState({ source: 'envelope', fallbackReason: 'x', token: long, transcript: 'a' }, 'b').text;
  assert.ok(t.includes(`"${long.slice(0, CHIP_TOKEN_MAX - 1)}…"`) && t.endsWith('· transcript changed'), t);
  assert.equal(fallbackShort('x', '2'), 'cannot spell "2"');
});

// Review finding (minor): hand cuts are not in the clip json, so after a
// reload Propose replaced them unasked. Saved cuts of unknown origin ask first.
test('savedCutsUnknown: cuts no proposal of this session made', () => {
  const json = { syllables: [{ start: 0, end: 1 }, { start: 1, end: 2, kind: 'word' }, { start: 2, end: 3, kind: 'region' }] };
  assert.equal(savedCutsUnknown(json, false), true);
  assert.equal(savedCutsUnknown(json, true), false, 'proposed in this session: hand cuts are tracked');
  assert.equal(savedCutsUnknown({ syllables: [{ start: 0, end: 1 }] }, false), false, 'one slice has no cuts');
  assert.equal(savedCutsUnknown(null, false), false);
});

// The reviewer's repro was a cut clicked INTO "bitch" (an extra slice): it
// must not take the proposed a|bitch cut either.
test('mergeKeptCuts: an added hand cut is an extra slice, it replaces no proposed cut', () => {
  const b = [0.46, 0.8, 1.2, 1.6, 2.0, 2.499, 3.28];
  const r = mergeKeptCuts(b, [{ t: 2.983, edge: null, added: true }]);
  assert.deepEqual(r.bounds, [0.46, 0.8, 1.2, 1.6, 2.0, 2.499, 2.983, 3.28]);
  assert.equal(r.kept, 1);
  const moved = mergeKeptCuts(b, [{ t: 2.53, edge: null, added: false }]);
  assert.deepEqual(moved.bounds, [0.46, 0.8, 1.2, 1.6, 2.0, 2.53, 3.28], 'a moved cut corrects the nearest proposed one');
});
