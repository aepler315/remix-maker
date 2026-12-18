import test from 'node:test';
import assert from 'node:assert/strict';
import { measureTuningCents, measureTuningCentsAsync, prepareSignalSteps, estimateTuningSteps, wrapCents } from '../../src/analysis/tuning.js';
import { prepare, estimateTuning, WINDOW } from '../../vendor/songprint-fable/src/analyze.js';
import { createFft, hann } from '../../vendor/songprint-fable/src/dsp.js';

const SR = 44100;

/** A few harmonic notes (six partials each) detuned by `cents`. */
function tones(cents, { seconds = 6, notes = [57, 60, 64, 67], stereo = false } = {}) {
  const n = Math.round(seconds * SR);
  const x = new Float32Array(n);
  for (const m of notes) {
    const f0 = 440 * 2 ** ((m + cents / 100 - 69) / 12);
    for (let h = 1; h <= 6; h++) {
      const w = (2 * Math.PI * f0 * h) / SR, a = 0.15 / h;
      for (let i = 0; i < n; i++) x[i] += a * Math.sin(w * i + h);
    }
  }
  return stereo ? [x, Float32Array.from(x, (v) => 0.5 * v)] : [x];
}

test('sign: a recording 20 cents sharp measures about +20', () => {
  const c = measureTuningCents(tones(20), SR);
  assert.ok(Math.abs(c - 20) < 1.5, `got ${c}`);
});

test('flat recordings measure negative', () => {
  const c = measureTuningCents(tones(-30), SR);
  assert.ok(Math.abs(c + 30) < 1.5, `got ${c}`);
});

test('concert pitch measures about 0, stereo input too', () => {
  const c = measureTuningCents(tones(0, { stereo: true }), SR);
  assert.ok(Math.abs(c) < 1.5, `got ${c}`);
});

test('48 kHz input is resampled before measuring', () => {
  const n = 48000 * 5, x = new Float32Array(n);
  const f0 = 440 * 2 ** (12 / 1200);
  for (let h = 1; h <= 5; h++) for (let i = 0; i < n; i++) x[i] += (0.2 / h) * Math.sin((2 * Math.PI * f0 * h * i) / 48000);
  const c = measureTuningCents([x], 48000);
  assert.ok(Math.abs(c - 12) < 1.5, `got ${c}`);
});

test('the result stays inside [-50, 50)', () => {
  for (const cents of [49, -49.5, 45]) {
    const c = measureTuningCents(tones(cents, { seconds: 4 }), SR);
    assert.ok(c >= -50 && c < 50, `${cents} -> ${c}`);
  }
  assert.equal(wrapCents(50), -50);
  assert.equal(wrapCents(-50), -50);
  assert.equal(wrapCents(12.34), 12.34);
  assert.equal(wrapCents(130), 30);
  assert.equal(wrapCents(NaN), 0);
});

test('silence and too-short audio give 0', () => {
  assert.equal(measureTuningCents([new Float32Array(SR * 2)], SR), 0);
  assert.equal(measureTuningCents([new Float32Array(100)], SR), 0);
  assert.equal(measureTuningCents([], SR), 0);
});

test('the cooperative preparation is bit-identical to songprint-fable prepare()', () => {
  // Small pieces, odd lengths and every resampling ratio a decoder hands us:
  // the cache and the CLI must see the same tuning as the browser.
  let seed = 5;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  for (const sr of [44100, 48000, 32000, 96000, 22050, 11025]) {
    for (const nch of [1, 2]) {
      const ch = Array.from({ length: nch }, () => Float32Array.from({ length: sr * 2 + 37 }, rnd));
      const it = prepareSignalSteps(ch, sr, { outChunk: 9000 });
      let step = it.next(), pieces = 0;
      while (!step.done) { pieces++; step = it.next(); }
      const want = prepare(ch, sr).signal;
      assert.equal(step.value.length, want.length, `${sr} Hz x${nch}`);
      assert.ok(step.value.every((v, i) => v === want[i]), `${sr} Hz x${nch}: samples differ`);
      if (sr !== 22050) assert.ok(pieces >= 4, `${sr} Hz: ${pieces} pieces`);
    }
  }
});

test('the stepped tuning estimate is bit-identical to the vendored one', () => {
  // A copy of the vendored loop with yields in it (tuning.js): it must keep
  // the vendored sums exactly, or the cooperative cents would drift from the
  // synchronous ones.
  for (const cents of [-31, 0, 12.5, 44]) {
    const sig = prepare(tones(cents, { seconds: 12, stereo: true }), SR).signal;
    const want = estimateTuning(sig, createFft(WINDOW), hann(WINDOW));
    const it = estimateTuningSteps(sig, createFft(WINDOW), hann(WINDOW), { framesPerStep: 3 });
    let step = it.next(), steps = 0;
    while (!step.done) { steps++; step = it.next(); }
    assert.equal(step.value, want, `${cents} cents`);
    assert.ok(steps >= 5, `${steps} steps`);
  }
});

test('measureTuningCentsAsync gives the same cents, yielding between pieces', async () => {
  const ch = tones(-17, { seconds: 30, stereo: true });
  let yields = 0;
  const c = await measureTuningCentsAsync(ch, SR, { maybeYield: async () => { yields++; } });
  assert.equal(c, measureTuningCents(ch, SR));
  assert.ok(yields >= 3, `${yields} yields`);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(measureTuningCentsAsync(ch, SR, { signal: ac.signal }));
});
