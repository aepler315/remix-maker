// Unit tests for src/engine/rubberband.js (synthetic signals; no fixtures needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  loadRubberBand, renderFit, shapeClip, fitJobKey, hashSamples, roundSemitones, rationalApprox, pitchScaleFor,
  resolveEngineConfig, engineOptions, ENGINE_PRESETS, PITCH_MAX_TERM, PROCESS_BLOCK, MAX_SEGMENT_RATIO,
} from '../../src/engine/rubberband.js';
import { anchorProbe, probeAnchorErrMs, probeShiftErrCents, cents } from '../../tools/engine-trial.mjs';

const WASM = fileURLToPath(new URL('../../vendor/rubberband-wasm/rubberband.wasm', import.meta.url));
const SR = 44100;
const ms = (x) => Math.round((x * SR) / 1000);

// Count engine log lines (the wasm prints warnings through console.log).
const engineLines = [];
const realLog = console.log;
console.log = (...a) => {
  const s = a.map(String).join(' ');
  if (s.startsWith('RubberBand')) engineLines.push(s);
  else realLog(...a);
};

const rbPromise = loadRubberBand(fs.readFileSync(WASM));

/** A syllable stand-in: `leadMs` of quiet noise, then a 200 Hz harmonic vowel to `totalMs`. */
function syllable(leadMs, totalMs, f0 = 200) {
  return anchorProbe(ms(totalMs), ms(leadMs), SR, f0);
}

function job(samples, leadIn, bodyOut, semitones = 0, extra = {}) {
  return { samples, sampleRate: SR, leadIn, bodyOut, semitones, formantPreserve: true, quality: 'export', ...extra };
}

test('loadRubberBand accepts a Uint8Array, an ArrayBuffer and a compiled Module, and rejects anything else', async () => {
  const bytes = fs.readFileSync(WASM);
  const u8 = new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const fromU8 = await loadRubberBand(u8);
  const fromAb = await loadRubberBand(u8.buffer);
  const mod = await WebAssembly.compile(u8);
  const fromMod = await loadRubberBand(mod);
  for (const rb of [fromU8, fromAb, fromMod]) {
    assert.ok(rb.api && rb.module instanceof WebAssembly.Module);
    assert.ok(rb.timings.instantiateMs >= 0);
    const y = renderFit(rb, job(syllable(30, 150), ms(30), ms(240), 3));
    assert.equal(y.length, ms(30) + ms(240));
  }
  assert.equal(fromMod.timings.compileMs, 0);
  await assert.rejects(() => loadRubberBand('rubberband.wasm'), TypeError);
  await assert.rejects(() => loadRubberBand(null), TypeError);
  for (const rb of [fromU8, fromAb, fromMod]) rb.dispose();
});

test('output length is exactly leadIn + bodyOut for many combinations, with no engine shortfall', async () => {
  const rb = await rbPromise;
  const x = syllable(40, 200); // 8820 samples
  const n = x.length;
  const leadIns = [0, 1, 37, ms(40), n - 1, n];
  const bodyOuts = [0, 1, 2, 3, 4, 5, 97, 1023, 1024, 1025, ms(10), ms(160), ms(500), ms(2000)];
  const shifts = [0, 7, -12.5];
  let checked = 0;
  for (const leadIn of leadIns) {
    for (const bodyOut of bodyOuts) {
      const st = shifts[checked % shifts.length];
      const y = renderFit(rb, job(x, leadIn, bodyOut, st));
      assert.equal(y.length, leadIn + bodyOut, `leadIn ${leadIn} bodyOut ${bodyOut} st ${st}`);
      if (rb.lastRender) assert.equal(rb.lastRender.produced, rb.lastRender.expected, `engine shortfall at leadIn ${leadIn} bodyOut ${bodyOut} st ${st}`);
      assert.ok(y.every(Number.isFinite));
      checked++;
    }
  }
  // Fractional lengths round to whole samples; a lead-in past the end clamps to the clip.
  assert.equal(renderFit(rb, job(x, 100.4, 1000.6, 2)).length, 100 + 1001);
  assert.equal(renderFit(rb, job(x, n + 500, 300, 2)).length, n + 300);
  assert.equal(renderFit(rb, job(x, -20, 300, 2)).length, 300);
  assert.equal(renderFit(rb, job(new Float32Array(0), 0, 500, 2)).length, 500);
  assert.equal(checked, leadIns.length * bodyOuts.length);
});

test('a body that ends within ~4096 samples of the clip end still stretches to full length (tail guard)', async () => {
  const rb = await rbPromise;
  // Without the guard, R3 stops near n + 3,600 samples here (a 46 ms body at 3x: 12,390 of 12,916).
  for (const [n, bodyIn] of [[8820, 2048], [8820, 1024], [3000, 2048], [17640, 256]]) {
    const x = anchorProbe(n, n - bodyIn, SR);
    for (const r of [3, 8, 16]) {
      for (const st of [-7, 7]) {
        const bodyOut = Math.round(bodyIn * r);
        const y = renderFit(rb, job(x, n - bodyIn, bodyOut, st));
        assert.equal(y.length, n - bodyIn + bodyOut);
        assert.equal(rb.lastRender.produced, rb.lastRender.expected, `n ${n} bodyIn ${bodyIn} x${r} st ${st}`);
        assert.ok(rb.lastRender.pad > 0);
        if (bodyIn >= 1024) {
          const err = probeAnchorErrMs(x, y, SR, n - bodyIn, bodyIn, bodyOut);
          assert.ok(Math.abs(err) <= 8, `anchor ${err} ms (n ${n} bodyIn ${bodyIn} x${r} st ${st})`);
        }
        // The body really fills the output: the vowel is still sounding at 60-85% of the body
        // (the probe itself fades out over its last 5 ms).
        const tail = y.subarray(n - bodyIn + Math.round(0.6 * bodyOut), n - bodyIn + Math.round(0.85 * bodyOut));
        assert.ok(Math.sqrt(tail.reduce((a, v) => a + v * v, 0) / tail.length) > 0.01, 'audible to the end');
      }
    }
  }
});

test('stretches beyond MAX_SEGMENT_RATIO render 64x and fill the rest with silence after a fade', async () => {
  const rb = await rbPromise;
  const n = 4410, bodyIn = 100;
  const x = anchorProbe(n, n - bodyIn, SR);
  const y = renderFit(rb, job(x, n - bodyIn, 20000, 3));
  assert.equal(y.length, n - bodyIn + 20000);
  assert.equal(rb.lastRender.capped, true);
  const end = n - bodyIn + bodyIn * MAX_SEGMENT_RATIO;
  assert.ok(y.subarray(end).every((v) => v === 0), 'silence after the capped stretch');
  assert.ok(Math.abs(y[end - 1]) < 0.01, 'faded into the silence');
});

test('extreme stretches (0.05x to 64x) keep the exact length and print no engine warnings', async () => {
  const rb = await rbPromise;
  const x = syllable(30, 180);
  const leadIn = ms(30);
  const bodyIn = x.length - leadIn;
  const before = engineLines.length;
  for (const r of [0.05, 0.1, 0.25, 8, 16, 64]) {
    for (const st of [-7, 7]) {
      const bodyOut = Math.round(bodyIn * r);
      const y = renderFit(rb, job(x, leadIn, bodyOut, st));
      assert.equal(y.length, leadIn + bodyOut, `x${r} st ${st}`);
      assert.equal(rb.lastRender.produced, rb.lastRender.expected);
      assert.ok(rb.lastRender.maxProcess >= PROCESS_BLOCK * Math.max(1, r) - 1, 'max process size covers the block at this ratio');
    }
  }
  assert.deepEqual(engineLines.slice(before), [], 'no RubberBand log lines');
});

test('the anchor is pinned: the vowel onset lands at output sample leadIn (synthetic syllables)', async () => {
  const rb = await rbPromise;
  const worst = { err: 0 };
  for (const leadMs of [25, 60, 110]) {
    const x = syllable(leadMs, leadMs + 180);
    const leadIn = ms(leadMs);
    const bodyIn = x.length - leadIn;
    for (const st of [-7, 0, 7]) {
      for (const r of [0.5, 1, 2, 4, 8]) {
        const bodyOut = Math.round(bodyIn * r);
        const y = renderFit(rb, job(x, leadIn, bodyOut, st));
        const err = probeAnchorErrMs(x, y, SR, leadIn, bodyIn, bodyOut);
        assert.ok(Number.isFinite(err), `onset found (lead ${leadMs} ms, st ${st}, x${r})`);
        if (Math.abs(err) > Math.abs(worst.err)) Object.assign(worst, { err, leadMs, st, r });
        assert.ok(Math.abs(err) <= 6, `anchor error ${err.toFixed(2)} ms (lead ${leadMs} ms, st ${st}, x${r})`);
      }
    }
  }
  assert.ok(Math.abs(worst.err) <= 6);
});

test('without the key-frame map the anchor drifts (what the map prevents)', async () => {
  const rb = await rbPromise;
  const x = syllable(100, 280);
  const leadIn = ms(100);
  const bodyIn = x.length - leadIn;
  const bodyOut = bodyIn * 4;
  const pinned = probeAnchorErrMs(x, renderFit(rb, job(x, leadIn, bodyOut, 0)), SR, leadIn, bodyIn, bodyOut);
  const free = probeAnchorErrMs(x, renderFit(rb, job(x, leadIn, bodyOut, 0, { engineConfig: { pin: false } })), SR, leadIn, bodyIn, bodyOut);
  assert.ok(Math.abs(pinned) <= 6, `pinned ${pinned}`);
  // An even 3.1x stretch puts the 100 ms onset near 310 ms, far outside the
  // probe's +-40 ms search, or at least far from 100 ms.
  assert.ok(!Number.isFinite(free) || Math.abs(free) > 20, `unpinned error ${free}`);
});

test('the pitch shift lands (f0 out / f0 in = 2^(st/12) within 3 cents)', async () => {
  const rb = await rbPromise;
  const x = syllable(40, 260);
  const leadIn = ms(40);
  const bodyIn = x.length - leadIn;
  for (const st of [-12, -7, -3.5, -1, 1, 3.5, 7, 12]) {
    for (const r of [1, 2]) {
      const y = renderFit(rb, job(x, leadIn, Math.round(bodyIn * r), st));
      const err = probeShiftErrCents(y, SR, leadIn, st);
      assert.ok(Math.abs(err) <= 3, `st ${st} x${r}: ${err} cents`);
    }
  }
  // Formant preservation off also shifts correctly.
  const y = renderFit(rb, job(x, leadIn, bodyIn, 5, { formantPreserve: false }));
  assert.ok(Math.abs(probeShiftErrCents(y, SR, leadIn, 5)) <= 3);
});

test('identity fast path: natural length and no shift returns an equal copy without the engine', async () => {
  const rb = await rbPromise;
  const x = syllable(30, 120);
  const before = { ...rb.counters };
  for (const st of [0, -0, 0.0004]) {
    const y = renderFit(rb, job(x, ms(30), x.length - ms(30), st));
    assert.notEqual(y, x);
    assert.notEqual(y.buffer, x.buffer);
    assert.deepEqual(y, x);
  }
  assert.equal(rb.counters.identity - before.identity, 3);
  assert.equal(rb.counters.created - before.created, 0);
  assert.equal(rb.counters.reused - before.reused, 0);
  assert.equal(rb.lastRender, null);
  // Any shift or stretch goes through the engine.
  renderFit(rb, job(x, ms(30), x.length - ms(30), 0.001));
  assert.ok(rb.lastRender);
});

test('reset + reuse (R3) is bit-identical to a fresh instance and re-sets the key-frame map', async () => {
  const rb = await rbPromise;
  const x = syllable(50, 230);
  const leadIn = ms(50);
  const bodyIn = x.length - leadIn;
  const jobs = [];
  for (const st of [7, -7, 2.25]) for (const r of [3, 0.5, 1.4, 6]) jobs.push(job(x, leadIn, Math.round(bodyIn * r), st));
  const fresh = jobs.map((j) => hashSamples(renderFit(rb, { ...j, engineConfig: { reuse: false } })));
  // Render twice through the reused stretcher; the second pass runs entirely on reset instances.
  for (let pass = 0; pass < 2; pass++) {
    const before = rb.counters.reused;
    jobs.forEach((j, i) => {
      const y = renderFit(rb, j);
      assert.equal(hashSamples(y), fresh[i], `pass ${pass} job ${i}`);
      assert.ok(Math.abs(probeAnchorErrMs(x, y, SR, leadIn, bodyIn, j.bodyOut)) <= 6);
    });
    if (pass === 1) assert.equal(rb.counters.reused - before, jobs.length);
  }
});

test('R2 (EngineFaster) stretchers are never reused, because R2 reset is broken', async () => {
  const rb = await rbPromise;
  const x = syllable(30, 200);
  const before = { ...rb.counters };
  for (let k = 0; k < 4; k++) {
    const y = renderFit(rb, job(x, ms(30), ms(300) + k, 3, { engineConfig: { engine: 'faster' } }));
    assert.equal(y.length, ms(30) + ms(300) + k);
    assert.equal(rb.lastRender.fresh, true);
  }
  assert.equal(rb.counters.created - before.created, 4);
  assert.equal(rb.counters.reused - before.reused, 0);
});

test('presets: both qualities use R3 with a snapped pitch scale; options are offline and formant-aware', () => {
  for (const q of ['preview', 'export']) {
    const cfg = resolveEngineConfig({ quality: q });
    assert.equal(cfg.engine, 'finer');
    assert.equal(cfg.pitchSnap, PITCH_MAX_TERM);
  }
  assert.equal(resolveEngineConfig({}), ENGINE_PRESETS.preview);
  assert.equal(resolveEngineConfig({ quality: 'export', engineConfig: { window: 'short' } }).window, 'short');
  const withF = engineOptions(ENGINE_PRESETS.export, true);
  const without = engineOptions(ENGINE_PRESETS.export, false);
  assert.notEqual(withF, without);
  assert.equal(withF & 1, 0, 'offline (RealTime bit clear)');
});

test('rationalApprox snaps every shift in +-36 st (1e-3 steps) to within 0.21 cents with terms <= 4096', () => {
  let worst = 0;
  for (let k = -36000; k <= 36000; k++) {
    const st = k / 1000;
    const exact = 2 ** (st / 12);
    const [p, q] = rationalApprox(exact);
    assert.ok(p >= 1 && q >= 1 && p <= PITCH_MAX_TERM && q <= PITCH_MAX_TERM, `terms ${p}/${q} at ${st}`);
    worst = Math.max(worst, Math.abs(cents((p / q) / exact)));
  }
  assert.ok(worst <= 0.21, `worst ${worst} cents`);
  assert.deepEqual(rationalApprox(1.5), [3, 2]);
  assert.deepEqual(rationalApprox(2), [2, 1]);
  assert.equal(pitchScaleFor(0), 1);
  assert.equal(pitchScaleFor(7, 0), 2 ** (7 / 12));
  assert.throws(() => rationalApprox(0), RangeError);
  assert.throws(() => rationalApprox(NaN), RangeError);
});

test('wasm memory stays flat over 240 renders after warm-up', async () => {
  const rb = await rbPromise;
  const x = syllable(40, 300);
  const leadIn = ms(40);
  const bodyIn = x.length - leadIn;
  const run = () => {
    for (const st of [-7, 0, 7, 3.3]) for (const r of [0.5, 1.3, 3]) for (const fp of [true, false]) renderFit(rb, job(x, leadIn, Math.round(bodyIn * r), st, { formantPreserve: fp }));
  };
  run();
  const base = rb.memoryBytes;
  for (let k = 0; k < 10; k++) run(); // 240 renders
  assert.equal(rb.memoryBytes, base);
});

test('renderFit validates the job', async () => {
  const rb = await rbPromise;
  assert.throws(() => renderFit(rb, null), TypeError);
  assert.throws(() => renderFit(rb, { samples: [0, 0], sampleRate: SR, leadIn: 0, bodyOut: 2 }), TypeError);
  assert.throws(() => renderFit(rb, { samples: new Float32Array(4), sampleRate: 0, leadIn: 0, bodyOut: 2 }), TypeError);
  assert.throws(() => renderFit(rb, { samples: new Float32Array(4), sampleRate: SR, leadIn: 'x', bodyOut: 2 }), TypeError);
  assert.deepEqual(renderFit(rb, job(new Float32Array(10), 0, 0)), new Float32Array(0));
});

test('shapeClip: equal-power fades, truncation, proportional shrink, input untouched', () => {
  const sr = 1000;
  const ones = new Float32Array(200).fill(1);
  const y = shapeClip(ones, { fadeInMs: 20, fadeOutMs: 20, sampleRate: sr });
  assert.equal(y.length, 200);
  assert.ok(ones.every((v) => v === 1), 'input not modified');
  // Equal power: fade-in gain^2 + fade-out gain^2 = 1 at matching positions.
  for (let i = 0; i < 20; i++) assert.ok(Math.abs(y[i] ** 2 + y[180 + i] ** 2 - 1) < 1e-6, `power at ${i}`);
  assert.ok(y[0] > 0 && y[0] < 0.05 && y[19] > 0.99);
  assert.ok(y[199] > 0 && y[199] < 0.05 && y[180] > 0.99);
  for (let i = 20; i < 180; i++) assert.equal(y[i], 1);
  for (let i = 1; i < 20; i++) assert.ok(y[i] > y[i - 1] && y[199 - i] > y[199 - i + 1]);

  // Truncation: the fade-out ends at the new end.
  const t = shapeClip(ones, { fadeOutMs: 10, truncateAtSample: 120.4, sampleRate: sr });
  assert.equal(t.length, 120);
  assert.equal(t[109], 1);
  assert.ok(t[119] < 0.1 && t[110] > 0.99);
  assert.equal(shapeClip(ones, { truncateAtSample: 5000, sampleRate: sr }).length, 200);
  assert.equal(shapeClip(ones, { truncateAtSample: -3, sampleRate: sr }).length, 0);
  assert.equal(shapeClip(ones, { truncateAtSample: null, sampleRate: sr }).length, 200);

  // Fades longer than the clip shrink in proportion and never overlap.
  const s = shapeClip(new Float32Array(30).fill(1), { fadeInMs: 40, fadeOutMs: 20, sampleRate: sr });
  assert.ok(s[19] > 0.99 && s[20] > 0.99 && s[29] < 0.2, 'fade-in 20 samples, fade-out 10');
  // No fades: a plain copy.
  const c = shapeClip(ones, { sampleRate: sr });
  assert.notEqual(c, ones);
  assert.deepEqual(c, ones);
  assert.throws(() => shapeClip(ones, {}), TypeError);
});

test('fitJobKey is stable, content-addressed and rounds like renderFit', () => {
  const a = syllable(30, 100);
  const b = a.slice();
  const base = job(a, 1323, 4410, 7);
  const key = fitJobKey(base);
  assert.equal(fitJobKey({ ...base }), key);
  assert.equal(fitJobKey({ ...base, samples: b }), key, 'same content, different array');
  assert.equal(fitJobKey({ ...base, semitones: 7.0004 }), key, 'semitones rounded to 1e-3');
  assert.notEqual(fitJobKey({ ...base, semitones: 7.0006 }), key);
  assert.equal(fitJobKey({ ...base, leadIn: 1323.2, bodyOut: 4409.6 }), key, 'lengths rounded to whole samples');
  assert.equal(fitJobKey({ ...base, semitones: -0 }), fitJobKey({ ...base, semitones: 0 }));
  assert.equal(roundSemitones(-0.0004), 0);
  assert.ok(Object.is(roundSemitones(-0.0004), 0));
  const c = a.slice();
  c[500] += 1e-6;
  const differs = [
    { samples: c }, { leadIn: 1324 }, { bodyOut: 4411 }, { semitones: 7.001 }, { formantPreserve: false },
    { quality: 'preview' }, { sampleRate: 48000 }, { engineConfig: { window: 'short' } }, { samples: a.subarray(0, 4000) },
  ];
  const keys = new Set([key]);
  for (const d of differs) keys.add(fitJobKey({ ...base, ...d }));
  assert.equal(keys.size, differs.length + 1, 'every field changes the key');
  assert.equal(fitJobKey({ ...base, engineConfig: { a: 1, b: 2 } }), fitJobKey({ ...base, engineConfig: { b: 2, a: 1 } }), 'engineConfig order');
  assert.equal(fitJobKey({ ...base, sourceKey: 'syl-3' }), fitJobKey({ ...base, samples: c, sourceKey: 'syl-3' }), 'sourceKey replaces the content hash');
  assert.equal(fitJobKey({ ...base, quality: undefined }), fitJobKey({ ...base, quality: 'preview' }), 'preview is the default quality');
  assert.match(hashSamples(a), /^[0-9a-f]{16}$/);
});

test.after(async () => {
  console.log = realLog;
  (await rbPromise).dispose();
});
