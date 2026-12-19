// Speech-model wiring of the Clips screen (owner decisions 2026-12-18): the
// word-source chip, the confidence flag and the progress line. The words-first
// flow ("Make it just detect words, and have an interface for the user to
// quickly type the word, click to next") replaced the transcript-first
// Propose / Re-align chip, hand-cut merging and transcript suggestion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as clips from '../../src/ui/screens/clips.js';

const { isLowConf, LOW_CONF, alignProgressText, wordSourceState, MODEL_LOADING, MODEL_RUNNING, MODEL_OFFERED, MODEL_KEPT } = clips;

test('isLowConf flags only known low values', () => {
  assert.equal(isLowConf(LOW_CONF / 2), true);
  assert.equal(isLowConf(LOW_CONF), false);
  assert.equal(isLowConf(0.5), false);
  assert.equal(isLowConf(null), false);
  assert.equal(isLowConf(undefined), false);
});

test('alignProgressText: size, cache and phases (the worker\'s done/total shape)', () => {
  assert.match(alignProgressText({ phase: 'download', loaded: 120e6, total: 241498349 }), /120.0 MB \/ 241.5 MB/);
  assert.match(alignProgressText({ phase: 'download', cached: true, total: 241498349 }), /from cache/);
  assert.match(alignProgressText({ phase: 'compile' }), /Preparing/);
  assert.match(alignProgressText({ phase: 'detect', done: 0, total: 1 }), /^Finding words…$/);
  assert.match(alignProgressText({ phase: 'detect', done: 1, total: 3 }), /Finding words… 1\/3/);
  assert.match(alignProgressText({ phase: 'align', done: 1, total: 2 }), /1\/2/);
  assert.match(alignProgressText({ phase: 'start' }, 241498349), /241.5 MB the first time/);
});

test('wordSourceState names the detector and why it fell back', () => {
  const m = wordSourceState({ source: 'aligner', model: 'hubert-large-q4', backend: 'webgpu' });
  assert.equal(m.text, 'Words: model');
  assert.equal(m.cls, '');
  assert.match(m.title, /HuBERT large.*webgpu/);
  assert.equal(wordSourceState({ source: 'aligner', low: 2 }).text, 'Words: model · 2 uncertain');
  // While the model downloads the envelope's words are not a failure.
  const loading = wordSourceState({ source: 'envelope', fallbackReason: MODEL_LOADING, loading: true });
  assert.equal(loading.text, 'Words: envelope (model loading…)');
  assert.equal(loading.cls, '');
  assert.match(loading.title, /replace these when they are ready/);
  assert.equal(wordSourceState({ source: 'envelope', fallbackReason: MODEL_RUNNING, loading: true }).text, 'Words: envelope (model working…)');
  const failed = wordSourceState({ source: 'envelope', fallbackReason: 'the speech model is unavailable: WebAssembly is off' });
  assert.equal(failed.text, 'Words: envelope (model unavailable)');
  assert.equal(failed.cls, 'warn');
  assert.match(failed.title, /WebAssembly is off/);
  assert.equal(wordSourceState({ source: 'envelope', fallbackReason: 'the model download was cancelled' }).text, 'Words: envelope (model cancelled)');
  assert.equal(wordSourceState({ source: 'envelope', fallbackReason: 'the model heard no words in this clip' }).text, 'Words: envelope (model heard no words)');
  assert.equal(wordSourceState({ source: 'envelope', fallbackReason: 'the speech model did not answer in 30 s' }).text, 'Words: envelope (model timed out)');
  assert.match(wordSourceState({ source: 'envelope', envelopeSplits: 1 }).title, /1 word of several syllables split by the envelope/);
  assert.equal(wordSourceState(null), null);
  assert.equal(wordSourceState({}), null);
});

// Regression (review finding 7): once the model's words were offered, and
// after Keep mine, the chip read amber "model unavailable" next to the bar
// saying the model had found the words.
test('wordSourceState: the model\'s words offered, then kept over, are neither loading nor a failure', () => {
  const offered = wordSourceState({ source: 'envelope', fallbackReason: MODEL_OFFERED, loading: false });
  assert.equal(offered.text, 'Words: envelope (model words offered)');
  assert.equal(offered.cls, '');
  assert.match(offered.title, /Use them \(Alt\+U\) or Keep mine \(Alt\+K\)/);
  assert.doesNotMatch(offered.title, /unavailable|loading/);
  const kept = wordSourceState({ source: 'envelope', fallbackReason: MODEL_KEPT, loading: false });
  assert.equal(kept.text, 'Words: envelope (kept over the model)');
  assert.equal(kept.cls, '');
  assert.doesNotMatch(kept.title, /unavailable|loading/);
});

test('the transcript-first exports are gone (no Propose / Re-align UI left behind)', () => {
  for (const name of ['mergeKeptCuts', 'cutSourceState', 'handEntryKinds', 'fallbackShort', 'savedCutsUnknown', 'NOT_ALIGNED', 'CHIP_TOKEN_MAX', 'HAND_EPS_S']) {
    assert.equal(clips[name], undefined, name);
  }
});
