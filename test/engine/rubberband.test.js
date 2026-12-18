// Unit tests for src/engine/rubberband.js (synthetic signals; no fixtures needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  loadRubberBand, renderFit, shapeClip, fitJobKey, hashSamples, roundSemitones, rationalApprox, pitchScaleFor,
  resolveEngineConfig, engineOptions, ENGINE_PRESETS, PITCH_MAX_TERM, PROCESS_BLOCK, MAX_SEGMENT_RATIO,
  MAX_ENGINE_SECONDS, ENGINE_FLOOR_SECONDS, MAX_TAIL_OVERHEAD, TAIL_EXTEND, TAIL_GUARD, MIN_ENGINE_BODY, fitSegmentOf,
} from '../../src/engine/rubberband.js';
import { anchorProbe, probeAnchorErrMs, probeShiftErrCents, cents, f0Track, median } from '../../tools/engine-trial.mjs';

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
        // The body really fills the output: at 60-85% of the body the vowel still sounds at no
        // less than half the level of the body's first half. (Review finding: the old absolute
        // floor, RMS > 0.01, passed a body fading out over its second half: with the zero tail
        // guard 8 of these 18 renders read below 0.5, the 1,024-sample body at 8x -7 st 0.22,
        // and all 18 passed the floor.) The 256-sample body is mostly the
        // probe's own 5 ms end ramp, so it keeps an audibility floor only.
        const lead = n - bodyIn;
        const late = rmsOf(y, lead + Math.round(0.6 * bodyOut), lead + Math.round(0.85 * bodyOut));
        if (bodyIn >= 1024) {
          const early = rmsOf(y, lead, lead + Math.round(0.5 * bodyOut));
          assert.ok(late >= 0.5 * early, `60-85% of the body at ${(late / early).toFixed(2)} of its first half (n ${n} bodyIn ${bodyIn} x${r} st ${st})`);
        } else {
          assert.ok(late > 0.01, 'audible to the end');
        }
      }
    }
  }
});

/** RMS of y over [a, b). */
function rmsOf(y, a, b) {
  let s = 0;
  for (let i = a; i < b; i++) s += y[i] * y[i];
  return Math.sqrt(s / Math.max(1, b - a));
}

/** Level of 70-95% of the output body relative to its first half: ~0.87 for a faithful stretch of anchorProbe. */
function tailLevel(y, leadIn, bodyOut) {
  return rmsOf(y, leadIn + Math.round(0.7 * bodyOut), leadIn + Math.round(0.95 * bodyOut)) / rmsOf(y, leadIn, leadIn + Math.round(0.5 * bodyOut));
}

test('a stretched body keeps sounding to the end of its slot (padded and unpadded bodies, 3x to 19x)', async () => {
  // Review finding: with a zero tail guard the engine faded short bodies out
  // over the second half of their stretched length (30 ms at 8x: level 0.05);
  // unpadded 100 ms bodies ended at 80-85% (0.47). anchorProbe's own 5 ms end
  // ramp puts a faithful stretch at ~0.87 on the 30 ms body, ~0.95 on longer ones.
  const rb = await rbPromise;
  const lead = ms(30);
  const worst = { level: Infinity };
  for (const bodyMs of [30, 45, 60, 100, 128]) {
    const bodyIn = ms(bodyMs);
    const x = anchorProbe(lead + bodyIn, lead, SR);
    for (const r of [3, 8, 19]) {
      for (const st of [-7, 7]) {
        const bodyOut = Math.round(bodyIn * r);
        const y = renderFit(rb, job(x, lead, bodyOut, st));
        assert.equal(y.length, lead + bodyOut);
        const level = tailLevel(y, lead, bodyOut);
        if (level < worst.level) Object.assign(worst, { level, bodyMs, r, st });
        assert.ok(level >= 0.5, `body ${bodyMs} ms x${r} st ${st}: 70-95% of the body at ${level.toFixed(2)} of its first half`);
      }
    }
  }
  assert.ok(worst.level >= 0.5);
});

/** A steady 10-harmonic 200 Hz vowel after `leadMs` of quiet noise, with no end ramp. */
function steadyVowel(leadMs, bodyMs, f0 = 200) {
  const lead = ms(leadMs), n = lead + ms(bodyMs);
  const x = new Float32Array(n);
  let seed = 99;
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    if (i < lead) { x[i] = ((seed / 4294967296) - 0.5) * 0.035; continue; }
    const t = (i - lead) / SR;
    let v = 0;
    for (let h = 1; h <= 10; h++) v += Math.sin(2 * Math.PI * f0 * h * t + 0.3 * h) / h;
    x[i] = 0.12 * v * Math.min(1, (i - lead) / 44);
  }
  return x;
}

/** Median f0 error (cents) of 15 ms frames centred in [a, b) of y, against `target` Hz. */
function f0ErrCents(y, a, b, target) {
  const frames = f0Track(y.subarray(a, Math.min(y.length, b + 900)), SR, { fmin: 0.7 * target, fmax: 1.4 * target, frameMs: 15, hopMs: 5, threshold: 0.8 })
    .filter((f) => f.t * SR <= b - a);
  return frames.length ? median(frames.map((f) => cents(f.f0 / target))) : NaN;
}

test('a stretched voiced body keeps its pitch to the end (the tail extension continues the phase)', async () => {
  // A back-and-forth mirror as the tail extension kept the level but reversed
  // the phase advance, and R3 detuned the last 40 % of the body by 13-30
  // cents at +7 st (100 ms at 8x: 17). The loop continues the phase: the end
  // stays as close as the start.
  const rb = await rbPromise;
  const lead = ms(40);
  for (const bodyMs of [60, 100, 200]) {
    const x = steadyVowel(40, bodyMs);
    const bodyIn = x.length - lead;
    for (const r of [3, 8]) {
      for (const st of [-7, 7]) {
        const bodyOut = Math.round(bodyIn * r);
        const y = renderFit(rb, job(x, lead, bodyOut, st, { quality: 'preview' }));
        assert.equal(rb.lastRender.tail, 'loop');
        const target = 200 * 2 ** (st / 12);
        const end = f0ErrCents(y, lead + Math.round(0.6 * bodyOut), lead + bodyOut, target);
        assert.ok(Math.abs(end) <= 6, `body ${bodyMs} ms x${r} st ${st}: last 40 % at ${end.toFixed(1)} cents`);
        assert.ok(tailLevel(y, lead, bodyOut) >= 0.8, `body ${bodyMs} ms x${r} st ${st}: level ${tailLevel(y, lead, bodyOut).toFixed(2)}`);
      }
    }
  }
});

test('a held short body fills its slot past the old 64x cap (37 ms body at 81x and 128x, no engine warnings); R3 limit at +24 st', async () => {
  // Review finding: "of" (37 ms body) held for a bar is 81x; the old 64x cap
  // filled the last 23% of the slot with silence.
  const rb = await rbPromise;
  const lead = ms(53), bodyIn = 1632;
  const x = anchorProbe(lead + bodyIn, lead, SR);
  const before = engineLines.length;
  for (const [r, st] of [[81.2, 2.467], [128, -7]]) {
    const bodyOut = Math.round(bodyIn * r);
    const y = renderFit(rb, job(x, lead, bodyOut, st));
    assert.equal(y.length, lead + bodyOut);
    assert.equal(rb.lastRender.capped, false, `x${r} is not capped`);
    assert.equal(rb.lastRender.produced, rb.lastRender.expected, `no shortfall at x${r}`);
    const level = tailLevel(y, lead, bodyOut);
    assert.ok(level >= 0.5, `x${r}: 70-95% of the body at ${level.toFixed(2)} of its first half`);
    assert.ok(rmsOf(y, lead + bodyOut - ms(20), lead + bodyOut) > 0.01, `x${r}: still sounding in the last 20 ms`);
  }
  // Past R3's effective limit (time ratio x pitch scale 512) the render stops
  // at MAX_SEGMENT_RATIO / scale instead of logging "results may be suspect".
  const bodyOut = bodyIn * 200;
  const y = renderFit(rb, job(x, lead, bodyOut, 24));
  assert.equal(y.length, lead + bodyOut);
  assert.equal(rb.lastRender.capped, true);
  assert.equal(rb.lastRender.segOut, Math.floor((bodyIn * MAX_SEGMENT_RATIO) / 4));
  assert.equal(rb.lastRender.produced, rb.lastRender.expected);
  assert.deepEqual(engineLines.slice(before), [], 'no RubberBand log lines');
});

test('a near-empty body stops at the engine budget and fills the rest with silence after a fade', async () => {
  const rb = await rbPromise;
  const n = 4410, bodyIn = 100;
  const x = anchorProbe(n, n - bodyIn, SR);
  const bodyOut = 20000;
  const y = renderFit(rb, job(x, n - bodyIn, bodyOut, 3));
  assert.equal(y.length, n - bodyIn + bodyOut);
  const lr = rb.lastRender;
  assert.equal(lr.capped, true);
  assert.equal(lr.produced, lr.expected);
  // The budget: MAX_TAIL_OVERHEAD x the requested output, at least the floor, at most the ceiling.
  const budget = Math.min(MAX_ENGINE_SECONDS * SR, Math.max(ENGINE_FLOOR_SECONDS * SR, MAX_TAIL_OVERHEAD * bodyOut));
  assert.ok(lr.expected - (n - bodyIn) <= budget + 1, `engine output ${lr.expected} within budget ${budget}`);
  const end = n - bodyIn + lr.segOut;
  assert.ok(lr.segOut > bodyIn * 32 && lr.segOut < bodyOut, `rendered body ${lr.segOut}`);
  assert.ok(y.subarray(end).every((v) => v === 0), 'silence after the capped stretch');
  assert.ok(Math.abs(y[end - 1]) < 0.01, 'faded into the silence');
  // Ordinary bodies never reach the cap: overhead is under MAX_TAIL_OVERHEAD from ~1,024 samples up.
  assert.ok(4096 / 1024 <= MAX_TAIL_OVERHEAD && TAIL_EXTEND <= 4096 && MAX_SEGMENT_RATIO >= 256);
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

test('a reused stretcher after a capped render never passes R3\'s ratio limit, in either order (no inhop warning, output unchanged)', async () => {
  // Integrator fix: rubberband_reset() keeps the old ratio and scale. Setting
  // the time ratio first paired ~352x with the old +12 st scale 2 (~704x);
  // setting the scale first would pair a capped 0 st ~500x with scale 2.
  const rb = await rbPromise;
  const lead = ms(53), bodyIn = 1632;
  const x = anchorProbe(lead + bodyIn, lead, SR);
  const up = job(x, lead, bodyIn * 400, 12);   // capped at 250x, scale 2
  const flat = job(x, lead, bodyIn * 600, 0);  // capped at 500x, scale 1
  const fresh = [up, flat].map((j) => hashSamples(renderFit(rb, { ...j, engineConfig: { reuse: false } })));
  // Every ratio x scale the stretcher holds, call by call, on reused stretchers.
  const api = rb.api;
  const cur = new Map();
  let worst = 0;
  const wrap = (name, field) => {
    const real = api[name];
    api[name] = (st, v) => {
      const c = cur.get(st) || { ratio: 1, scale: 1 };
      c[field] = v;
      cur.set(st, c);
      worst = Math.max(worst, c.ratio * c.scale);
      return real.call(api, st, v);
    };
    return () => { api[name] = real; };
  };
  const undo = [wrap('rubberband_set_time_ratio', 'ratio'), wrap('rubberband_set_pitch_scale', 'scale')];
  const before = engineLines.length;
  try {
    for (const seq of [[up, flat], [flat, up], [up, flat]]) {
      for (const j of seq) {
        const y = renderFit(rb, j);
        assert.equal(rb.lastRender.capped, true);
        assert.equal(hashSamples(y), fresh[j === up ? 0 : 1], 'a reused render is bit-identical to a fresh one');
      }
    }
  } finally { for (const u of undo) u(); }
  assert.ok(rb.counters.reused > 0);
  assert.ok(worst <= 512, `ratio x scale peaked at ${worst.toFixed(1)}`);
  assert.deepEqual(engineLines.slice(before), [], 'no RubberBand log lines');
});

test('fitSegmentOf is renderFit\'s own arithmetic (capped, segOut, keep) and exports the guards', async () => {
  const rb = await rbPromise;
  assert.equal(TAIL_GUARD, 4096);
  assert.equal(MIN_ENGINE_BODY, 4);
  const x = syllable(50, 230);
  const leadIn = ms(50), bodyIn = x.length - leadIn;
  const short = anchorProbe(ms(53) + 1632, ms(53), SR);
  const cases = [
    job(x, leadIn, bodyIn, 0),                        // identity
    job(x, leadIn, bodyIn, -5),                       // shift only
    job(x, leadIn, bodyIn * 3, 2.5),                  // ordinary stretch
    job(x, 0, x.length * 2, 7),                       // unpinned
    job(short, ms(53), 1632 * 400, 12),               // ratio cap, pitch-scaled
    job(short, ms(53), 1632 * 600, 0),                // ratio cap
    job(anchorProbe(4410, 4310, SR), 4310, 20000, 3), // output budget
    job(x, leadIn, 1, 0),                             // under MIN_ENGINE_BODY
    { ...job(x, leadIn, bodyIn * 2, 0), engineConfig: { tail: 'zero' } },
    { ...job(x, leadIn, bodyIn * 2, 0), sampleRate: 96000 },
  ];
  for (const [i, j] of cases.entries()) {
    const seg = fitSegmentOf(j);
    const y = renderFit(rb, j);
    assert.equal(seg.outLen, y.length, `case ${i}: outLen`);
    const lr = rb.lastRender;
    assert.equal(seg.engine, !!lr, `case ${i}: engine path`);
    if (!lr) { assert.equal(seg.capped, false); continue; }
    assert.equal(seg.capped, lr.capped, `case ${i}: capped`);
    assert.equal(seg.segOut, lr.segOut, `case ${i}: segOut`);
    assert.equal(seg.engineLen, lr.expected, `case ${i}: engine length`);
    assert.equal(seg.ext, lr.pad, `case ${i}: tail extension`);
    assert.equal(seg.maxProcess, lr.maxProcess, `case ${i}: max process`);
    assert.equal(seg.segStart, lr.pinned ? j.leadIn : 0, `case ${i}: segStart`);
    if (seg.capped) assert.ok(y.subarray(seg.keep).every((v) => v === 0), `case ${i}: silent after keep`);
  }
  assert.equal(fitSegmentOf(null), null);
  assert.equal(fitSegmentOf({ samples: new Float32Array(4), sampleRate: 0 }), null);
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
