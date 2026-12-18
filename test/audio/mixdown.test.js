import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { dbToGain, limitInPlace, mixdown, resampleLinear } from '../../src/audio/mixdown.js';
import { decodeWav, encodeWav } from '../../src/audio/wav.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures');
const HAVE_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const SR = 44100;
const CEIL = 10 ** (-1 / 20); // −1 dBFS = 0.8912509…
const SAFE = 10 ** (-0.1 / 20); // −0.1 dBFS, the default master safety ceiling

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}
function peak(x) {
  let p = 0;
  for (const v of x) p = Math.max(p, Math.abs(v));
  return p;
}
function constBed(n, v = 1, sampleRate = SR) {
  return { channels: [new Float32Array(n).fill(v), new Float32Array(n).fill(v)], sampleRate };
}
function tone(n, f, amp, sampleRate = SR, phase = 0) {
  return Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / sampleRate + phase));
}

// --- placement, padding, offset ----------------------------------------------

test('a lone entry below the ceiling passes bit-exact, centred in L and R', () => {
  const s = tone(5000, 300, 0.5);
  const r = mixdown({ entries: [{ startSec: 0.25, samples: s }], sampleRate: SR });
  const at = Math.round(0.25 * SR);
  assert.equal(r.offsetSec, 0);
  assert.equal(r.sampleRate, SR);
  assert.equal(r.channels[0].length, at + s.length);
  assert.deepEqual(r.channels[0].subarray(at), s);
  assert.deepEqual(r.channels[1], r.channels[0]);
  assert.equal(peak(r.channels[0].subarray(0, at)), 0);
  assert.equal(r.limiter.minGain, 1);
});

test('negative start pads with whole samples and reports offsetSec; song time t lands at round(t·sr) + pad', () => {
  const bed = { channels: [Float32Array.from({ length: SR }, (_, i) => (i + 1) / SR)], sampleRate: SR }; // mono ramp
  const lead = new Float32Array(1000).fill(0.25);
  const later = new Float32Array(10).fill(0.125);
  const r = mixdown({ bed, entries: [{ startSec: -0.0123, samples: lead }, { startSec: 0.5, samples: later }], sampleRate: SR });
  const pad = Math.ceil(0.0123 * SR); // 543
  assert.equal(pad, 543);
  assert.equal(r.offsetSec, pad / SR);
  assert.equal(r.channels[0].length, pad + SR);
  const [L, R] = r.channels;
  // Bed sample 0 sits at index pad, untouched by vocals there? No: the lead spans it, so check before and after.
  assert.equal(L[0], 0, 'output starts with silence before the earliest entry');
  const leadIdx = Math.round(-0.0123 * SR) + pad; // 1
  assert.equal(leadIdx, 1);
  assert.equal(L[leadIdx], 0.25);
  assert.equal(L[pad + 1500], bed.channels[0][1500], 'bed is shifted by exactly pad samples');
  const laterIdx = Math.round(0.5 * SR) + pad;
  assert.equal(L[laterIdx], Math.fround(bed.channels[0][laterIdx - pad] + 0.125));
  assert.equal(L[laterIdx - 1], bed.channels[0][laterIdx - pad - 1]);
  assert.deepEqual(L, R, 'mono bed and centred vocals give L == R');
});

test('negative start of an exact sample count adds no extra sample', () => {
  const r = mixdown({ entries: [{ startSec: -100 / SR, samples: Float32Array.of(0.5) }], sampleRate: SR, bed: constBed(10, 0) });
  assert.equal(r.offsetSec, 100 / SR);
  assert.equal(r.channels[0][0], 0.5);
  assert.equal(r.channels[0].length, 110);
});

test('output runs to the later of bed end and last entry end', () => {
  const bed = constBed(1000, 0.1);
  let r = mixdown({ bed, entries: [{ startSec: 0, samples: new Float32Array(10) }] });
  assert.equal(r.channels[0].length, 1000);
  r = mixdown({ bed, entries: [{ startSec: 990 / SR, samples: new Float32Array(50).fill(0.5) }], sampleRate: SR });
  assert.equal(r.channels[0].length, 1040);
  assert.equal(r.channels[0][1039], 0.5);
  assert.equal(r.channels[0][999], Math.fround(0.1 + 0.5));
});

test('empty input gives an empty mix; invalid entries are ignored', () => {
  const r = mixdown({ entries: [{ startSec: NaN, samples: new Float32Array(10) }, { startSec: 0, samples: new Float32Array(0) }, null] });
  assert.equal(r.channels.length, 2);
  assert.equal(r.channels[0].length, 0);
  assert.equal(r.offsetSec, 0);
});

// --- gains ---------------------------------------------------------------------

test('song and vocal gains are applied in dB; entry gain is linear', () => {
  const bed = { channels: [new Float32Array(100).fill(0.5), new Float32Array(100).fill(-0.5)], sampleRate: SR };
  const r = mixdown({ bed, entries: [{ startSec: 50 / SR, samples: new Float32Array(10).fill(0.2), gain: 0.5 }],
    sampleRate: SR, songGainDb: -6, vocalGainDb: 6, limiter: false });
  const sg = dbToGain(-6);
  const vg = dbToGain(6);
  assert.ok(Math.abs(r.channels[0][0] - 0.5 * sg) < 1e-7);
  assert.ok(Math.abs(r.channels[1][0] + 0.5 * sg) < 1e-7);
  assert.ok(Math.abs(r.channels[0][55] - (0.5 * sg + 0.2 * 0.5 * vg)) < 1e-6);
  assert.ok(Math.abs(r.channels[1][55] - (-0.5 * sg + 0.2 * 0.5 * vg)) < 1e-6);
  assert.equal(dbToGain(-Infinity), 0);
});

test('stereo bed keeps its channels; mono bed is duplicated; extra channels are ignored', () => {
  const l = tone(500, 100, 0.3);
  const rr = tone(500, 200, 0.3);
  let r = mixdown({ bed: { channels: [l, rr, new Float32Array(500).fill(9)], sampleRate: SR } });
  assert.deepEqual(r.channels[0], l);
  assert.deepEqual(r.channels[1], rr);
  r = mixdown({ bed: { channels: [l], sampleRate: SR } });
  assert.deepEqual(r.channels[0], l);
  assert.deepEqual(r.channels[1], l);
  assert.notEqual(r.channels[0], r.channels[1], 'separate arrays');
});

test('vocalOnly outputs the limited vocal bus on the full mix timeline', () => {
  const bed = constBed(SR, 0.7);
  const s = tone(2000, 440, 0.5);
  const entries = [{ startSec: -0.01, samples: s }];
  const full = mixdown({ bed, entries, sampleRate: SR, duckDb: 6 });
  const vox = mixdown({ bed, entries, sampleRate: SR, duckDb: 6, vocalOnly: true });
  assert.equal(vox.channels[0].length, full.channels[0].length);
  assert.equal(vox.offsetSec, full.offsetSec);
  const pad = Math.round(full.offsetSec * SR);
  assert.deepEqual(vox.channels[0].subarray(pad - Math.round(0.01 * SR), pad - Math.round(0.01 * SR) + s.length), s);
  assert.equal(peak(vox.channels[0].subarray(5000)), 0, 'no bed in the vocal-only mix');
  assert.deepEqual(vox.channels[0], vox.channels[1]);
});

// --- limiter -------------------------------------------------------------------

test('limiter: 60 overlapping full-scale in-phase entries at +12 dB never exceed −1 dBFS', () => {
  const period = SR / 441; // 100 samples, so integer-period offsets keep every entry in phase
  const entries = [];
  const rand = rng(42);
  for (let k = 0; k < 60; k++) {
    const kind = k % 3;
    const n = 4000 + Math.floor(rand() * 20000);
    const s = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      if (kind === 0) s[i] = Math.sin((2 * Math.PI * i) / period) >= 0 ? 1 : -1; // square
      else if (kind === 1) s[i] = Math.sin((2 * Math.PI * i) / period); // sine
      else s[i] = rand() * 2 - 1 >= 0 ? 1 : -1; // full-scale noise
    }
    entries.push({ startSec: (Math.floor(rand() * 50) * period) / SR, samples: s });
  }
  const r = mixdown({ entries, sampleRate: SR, vocalGainDb: 12, vocalOnly: true });
  assert.ok(r.vocalPeak > 60, `bus should be heavily over: ${r.vocalPeak}`);
  assert.ok(r.peak <= CEIL, `peak ${r.peak} > ceiling ${CEIL}`);
  assert.ok(r.limiter.prePeak <= CEIL * (1 + 1e-9), `limiter itself overshot: ${r.limiter.prePeak}`);
  assert.equal(r.limiter.clamped, 0);
  assert.ok(r.peak > 0.88, 'limited, not muted');
  // And with the bed: the vocal contribution alone (bed of zeros) is still capped.
  const withBed = mixdown({ bed: constBed(10, 0), entries, sampleRate: SR, vocalGainDb: 12, duckDb: 12 });
  assert.ok(withBed.peak <= CEIL);
});

test('limiter: impulses at the first and last sample are caught (primed lookahead)', () => {
  // Far enough apart (> 10 release time constants) that each peak lands on the ceiling.
  const n = 3 * SR;
  const x = new Float32Array(n);
  x[0] = 5;
  x[Math.floor(n / 2)] = 100;
  x[n - 1] = -7;
  const st = limitInPlace(x, SR);
  for (const i of [0, Math.floor(n / 2), n - 1]) {
    assert.ok(Math.abs(x[i]) <= CEIL, `sample ${i}: ${x[i]}`);
    assert.ok(Math.abs(x[i]) > CEIL * 0.999999, `sample ${i} should sit on the ceiling: ${x[i]}`);
  }
  assert.equal(st.clamped, 0);
  assert.ok(Math.abs(st.minGain - CEIL / 100) < 1e-9);
  // Close together, the second peak is caught by the still-releasing gain: lower, never over.
  const y = new Float32Array(1000);
  y[0] = 5;
  y[999] = -7;
  limitInPlace(y, SR);
  assert.ok(Math.abs(y[0]) <= CEIL && Math.abs(y[999]) <= CEIL && Math.abs(y[999]) > 0.1);
});

test('limiter: attack starts a lookahead before the peak, release is smooth and slow', () => {
  const n = 3 * SR;
  const x = new Float32Array(n).fill(0.5);
  const p = 20000;
  x[p] = 4; // needs ≈ −13 dB at p
  limitInPlace(x, SR, { ceilingDb: -1, lookaheadMs: 5, releaseMs: 100 });
  const L = Math.round(0.005 * SR);
  const g0 = CEIL / 4;
  assert.equal(x[p - L], 0.5, 'untouched before the lookahead window');
  // Linear attack across the window: gain at p − L + m is 1 − m/L·(1 − g0).
  for (const m of [1, Math.floor(L / 2), L - 1]) {
    const expect = 0.5 * (1 - (m / L) * (1 - g0));
    assert.ok(Math.abs(x[p - L + m] - expect) < 1e-6, `attack at −${L - m}: ${x[p - L + m]} vs ${expect}`);
  }
  assert.ok(Math.abs(x[p] - CEIL) < 1e-6);
  // Release: monotonic recovery, about 63% of the way back one time constant after the hold.
  let prev = x[p + 1];
  for (let i = p + 2; i < n; i++) {
    assert.ok(x[i] >= prev - 1e-7, `gain must not dip during release at ${i}`);
    prev = x[i];
  }
  const tau = Math.round(0.1 * SR);
  const gTau = x[p + Math.round(L / 2) + tau] / 0.5;
  assert.ok(Math.abs((gTau - g0) / (1 - g0) - (1 - Math.exp(-1))) < 0.02, `release shape ${gTau}`);
  assert.ok(Math.abs(x[n - 1] - 0.5) < 1e-7, `fully recovered long after: ${x[n - 1]}`);
});

test('limiter: stereo-linked mode applies one gain to both channels', () => {
  const l = new Float32Array(SR).fill(0.5);
  const r = new Float32Array(SR).fill(0.25);
  l[10000] = 3;
  const lIn = l.slice();
  const rIn = r.slice();
  limitInPlace([l, r], SR);
  let reduced = 0;
  for (let i = 0; i < SR; i++) {
    const gl = l[i] / lIn[i];
    const gr = r[i] / rIn[i];
    assert.ok(Math.abs(gl - gr) < 1e-6, `gain differs at ${i}: L ${gl}, R ${gr}`);
    if (gl < 1) reduced++;
  }
  assert.ok(reduced > 2 * Math.round(0.005 * SR), 'R was reduced around the L peak, not only at it');
  assert.ok(Math.abs(l[10000] - CEIL) < 1e-6);
  assert.ok(Math.abs(r[10000] - 0.25 * (CEIL / 3)) < 1e-6, 'R ducked by the same gain as L');
  assert.throws(() => limitInPlace([l, r, r], SR), /one or two/);
  assert.throws(() => limitInPlace([l, r.subarray(1)], SR), /length/);
});

test('limiter: transparent below the ceiling, and fully recovered after a peak', () => {
  const x = tone(SR, 1000, 0.85);
  const ref = x.slice();
  const st = limitInPlace(x, SR);
  assert.deepEqual(x, ref, 'bit-exact when nothing is over');
  assert.equal(st.minGain, 1);
  const y = tone(3 * SR, 1000, 0.5);
  y[1000] = 3;
  const yref = y.slice();
  limitInPlace(y, SR);
  let err = 0;
  for (let i = 2 * SR; i < 3 * SR; i++) err = Math.max(err, Math.abs(y[i] - yref[i]));
  assert.ok(err < 1e-7, `residual gain long after the peak: ${err}`);
});

test('limiter: adversarial random signals never exceed the ceiling', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const rand = rng(seed);
    const n = 20000 + Math.floor(rand() * 20000);
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const r = rand();
      x[i] = r < 0.01 ? (rand() - 0.5) * 2000 : r < 0.3 ? (rand() - 0.5) * 8 : (rand() - 0.5) * 1.6;
    }
    const st = limitInPlace(x, [8000, 22050, 44100, 96000][seed % 4], { lookaheadMs: 1 + (seed % 7), releaseMs: 10 + seed * 10 });
    assert.ok(peak(x) <= CEIL, `seed ${seed}: ${peak(x)}`);
    assert.equal(st.clamped, 0, `seed ${seed} needed the safety clamp`);
    assert.ok(st.prePeak <= CEIL * (1 + 1e-9));
  }
});

/**
 * The limiter written the obvious way: a direct O(L) window minimum per step,
 * no blocks, no idle skip. limitInPlace must match it, so an over-limiting bug
 * in the blocked/skip machinery (which "≤ ceiling" tests cannot see) shows up.
 */
function referenceLimit(chans, sampleRate, { ceilingDb = -1, lookaheadMs = 5, releaseMs = 100 } = {}) {
  const ceil = 10 ** (ceilingDb / 20);
  const N = chans[0].length;
  const L = Math.max(1, Math.round((lookaheadMs * sampleRate) / 1000));
  const kRel = 1 - Math.exp(-1 / Math.max(1, (releaseMs * sampleRate) / 1000));
  const req = new Float64Array(N + L);
  for (let j = 0; j < N + L; j++) {
    let a = 0;
    if (j < N) for (const ch of chans) a = Math.max(a, Math.abs(ch[j]));
    req[j] = a > ceil ? ceil / a : 1;
  }
  const out = chans.map((c) => Float64Array.from(c));
  const envs = [];
  let env = 1;
  for (let j = 0; j < N + L - 1; j++) {
    let hold = 1;
    for (let i = Math.max(0, j - L + 1); i <= j; i++) hold = Math.min(hold, req[i]);
    env = Math.min(hold, env + (hold - env) * kRel);
    if (env > 0.9999999 && hold === 1) env = 1;
    envs.push(env);
    const k = j - L + 1;
    if (k >= 0) {
      let g = 0;
      for (let i = j - L + 1; i <= j; i++) g += envs[i];
      g /= L;
      for (const o of out) o[k] *= g;
    }
  }
  return out;
}

test('limiter matches a direct reference implementation (blocks, idle jumps, stereo link)', () => {
  const sr = 8000; // L = 40 at 5 ms, so the O(N·L) reference stays cheap
  const opts = { ceilingDb: -1, lookaheadMs: 5, releaseMs: 20 };
  const cases = [];
  // Sparse peaks far apart (the envelope snaps back to unity between them, forcing idle jumps),
  // plus clusters closer than L and peaks at the very start and end.
  for (let seed = 1; seed <= 8; seed++) {
    const rand = rng(seed * 7919);
    const n = 20000 + Math.floor(rand() * 4000);
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = (rand() - 0.5) * 1.2 * (rand() < 0.5 ? 0.3 : 1);
    let p = Math.floor(rand() * 50);
    while (p < n) {
      const burst = 1 + Math.floor(rand() * 4);
      for (let b = 0; b < burst && p < n; b++, p += 1 + Math.floor(rand() * 45)) x[p] = (rand() < 0.5 ? -1 : 1) * (1 + rand() * 40);
      p += rand() < 0.5 ? 3000 + Math.floor(rand() * 4000) : 50 + Math.floor(rand() * 200);
    }
    if (seed % 2) { x[0] = 9; x[n - 1] = -9; }
    cases.push(seed % 3 === 0 ? [x, Float32Array.from(x, (v, i) => (i % 97 === 0 ? v * 1.7 : v * 0.4))] : [x]);
  }
  for (const [ci, chans] of cases.entries()) {
    const ref = referenceLimit(chans, sr, opts);
    const got = chans.map((c) => c.slice());
    limitInPlace(got.length === 1 ? got[0] : got, sr, opts);
    for (let c = 0; c < got.length; c++) {
      let worst = 0;
      let at = -1;
      for (let i = 0; i < got[c].length; i++) {
        const d = Math.abs(got[c][i] - Math.max(-CEIL, Math.min(CEIL, ref[c][i])));
        if (d > worst) { worst = d; at = i; }
      }
      assert.ok(worst < 1e-6, `case ${ci} ch ${c}: differs by ${worst} at ${at}`);
    }
  }
});

test('limiter can be configured or switched off', () => {
  const s = new Float32Array(1000).fill(0.9);
  const off = mixdown({ entries: [{ startSec: 0, samples: s }], sampleRate: SR, vocalGainDb: 6, limiter: false, masterLimiter: false });
  assert.ok(Math.abs(off.peak - 0.9 * dbToGain(6)) < 1e-6);
  assert.equal(off.limiter, null);
  assert.equal(off.master, null);
  // With the vocal limiter off the default safety stage still keeps the file from clipping.
  const guarded = mixdown({ entries: [{ startSec: 0, samples: s }], sampleRate: SR, vocalGainDb: 6, limiter: false });
  assert.equal(guarded.limiter, null);
  assert.ok(guarded.master && guarded.peak <= SAFE, `peak ${guarded.peak}`);
  const custom = mixdown({ entries: [{ startSec: 0, samples: s }], sampleRate: SR, limiter: { ceilingDb: -6 } });
  assert.ok(custom.peak <= dbToGain(-6));
});

test('non-finite samples (NaN, ±Inf) in an entry never reach the output, loud or quiet, limiter on or off', () => {
  const cases = [Float32Array.of(2, NaN, 2, 0.1), Float32Array.of(0.1, NaN, 0.1), Float32Array.of(0.1, Infinity, -Infinity, 0.1)];
  for (const s of cases) {
    for (const limiter of [true, false]) {
      const r = mixdown({ entries: [{ startSec: 0, samples: s }], sampleRate: SR, bed: constBed(4, 0.1), limiter, masterLimiter: false });
      for (const ch of r.channels) for (const v of ch) assert.ok(Number.isFinite(v), `limiter ${limiter}: ${Array.from(ch)}`);
      assert.ok(Number.isFinite(r.peak) && Number.isFinite(r.vocalPeak));
      assert.ok(r.warnings.some((w) => /non-finite audio sample/.test(w)), r.warnings.join('; '));
    }
  }
  // A dropped ±Inf is silence, so the finite neighbours pass unlimited and bit-exact.
  const inf = mixdown({ entries: [{ startSec: 0, samples: Float32Array.of(0.1, Infinity, -Infinity, 0.1) }], sampleRate: SR, vocalOnly: true });
  assert.deepEqual(Array.from(inf.channels[0]), [Math.fround(0.1), 0, 0, Math.fround(0.1)]);
  assert.equal(inf.limiter.minGain, 1);
  const x = Float32Array.of(5, NaN, 0.1);
  limitInPlace(x, SR);
  assert.equal(x[1], 0);
});

test('a non-finite entry gain (NaN, non-numeric string, Infinity) mutes that entry and nothing else', () => {
  const bed = constBed(SR / 2, 0.5);
  const s = new Float32Array(SR / 10).fill(0.2);
  const good = { startSec: 0.3, samples: s };
  for (const gain of [NaN, 'x', Infinity, -Infinity, {}]) {
    const bad = { startSec: 0.05, samples: s, gain };
    const r = mixdown({ bed, entries: [bad, good], sampleRate: SR, duckDb: 6 });
    const ref = mixdown({ bed, entries: [good], sampleRate: SR, duckDb: 6 });
    for (const ch of r.channels) for (const v of ch) assert.ok(Number.isFinite(v), `gain ${String(gain)}`);
    // Same output as without the bad entry: it neither sounds nor ducks the bed.
    assert.deepEqual(r.channels[0], ref.channels[0], `gain ${String(gain)}`);
    assert.deepEqual(r.channels[1], ref.channels[1]);
    assert.equal(r.peak, ref.peak);
    assert.equal(r.channels[0][Math.round(0.1 * SR)], 0.5, 'no duck under the muted entry');
    assert.deepEqual(r.warnings, ['1 vocal entry has a non-finite gain; muted']);
    assert.deepEqual(ref.warnings, []);
  }
  // vocalOnly: the muted entry leaves digital silence and an honest zero peak.
  const vox = mixdown({ entries: [{ startSec: 0, samples: s, gain: NaN }], sampleRate: SR, vocalOnly: true });
  assert.equal(vox.peak, 0);
  assert.equal(peak(vox.channels[0]), 0);
  assert.equal(vox.channels[0].length, s.length, 'the muted entry keeps its place on the timeline');
  // A numeric string is a number; null and undefined mean the default of 1.
  const str = mixdown({ entries: [{ startSec: 0, samples: s, gain: '0.5' }], sampleRate: SR, vocalOnly: true });
  assert.equal(str.channels[0][0], Math.fround(Math.fround(0.2) * 0.5));
  for (const gain of [null, undefined]) {
    const d = mixdown({ entries: [{ startSec: 0, samples: s, gain }], sampleRate: SR, vocalOnly: true });
    assert.equal(d.channels[0][0], Math.fround(0.2));
    assert.deepEqual(d.warnings, []);
  }
});

test('non-finite samples in the bed are silenced on the same-rate and the resampled path', () => {
  for (const bedRate of [SR, 48000]) {
    const n = 4800;
    const l = new Float32Array(n).fill(0.5);
    const rr = new Float32Array(n).fill(-0.5);
    l[100] = NaN;
    rr[200] = Infinity;
    l[n - 1] = -Infinity; // the resampler's past-the-end branch
    const r = mixdown({ bed: { channels: [l, rr], sampleRate: bedRate }, entries: [{ startSec: 0.01, samples: new Float32Array(50).fill(0.1) }], sampleRate: SR });
    for (const ch of r.channels) for (const v of ch) assert.ok(Number.isFinite(v), `bed at ${bedRate}`);
    assert.ok(Math.abs(r.peak - 0.6) < 1e-6, `honest peak ${r.peak} at ${bedRate}`);
    assert.ok(r.warnings.some((w) => /non-finite audio samples replaced with silence/.test(w)), r.warnings.join('; '));
    if (bedRate === SR) {
      assert.equal(r.channels[0][100], 0);
      assert.equal(r.channels[1][200], 0);
      assert.equal(r.channels[0][101], 0.5, 'neighbours untouched at the same rate');
    }
  }
  // NaN smeared by interpolation is caught too, in the exported resampler.
  const up = resampleLinear(Float32Array.of(0, NaN, 1), 22050, 44100);
  assert.ok(up.every(Number.isFinite));
});

test('song and vocal gains: NaN dB counts as 0 dB, +Infinity dB mutes with a warning', () => {
  const bed = constBed(1000, 0.25);
  const entries = [{ startSec: 0, samples: new Float32Array(100).fill(0.25) }];
  const nan = mixdown({ bed, entries, sampleRate: SR, songGainDb: NaN, vocalGainDb: NaN });
  assert.equal(nan.channels[0][0], 0.5);
  assert.deepEqual(nan.warnings, []);
  const vInf = mixdown({ bed, entries, sampleRate: SR, vocalGainDb: Infinity, duckDb: 6 });
  assert.equal(vInf.channels[0][0], 0.25, 'vocal muted, bed not ducked');
  assert.deepEqual(vInf.warnings, ['vocal gain Infinity dB is not finite; vocal muted']);
  const sInf = mixdown({ bed, entries, sampleRate: SR, songGainDb: Infinity });
  assert.equal(sInf.channels[0][0], 0.25, 'song muted, vocal kept');
  assert.equal(sInf.channels[0][500], 0);
  assert.deepEqual(sInf.warnings, ['song gain Infinity dB is not finite; song muted']);
});

test('master safety (default): a sum that stays within full scale is bit-exact and unreported', () => {
  // A bed at 0.6 plus a vocal held by the bus limiter at 0.891 would clip, so keep the
  // sum just inside: bed 0.1, vocal limited to −1 dBFS, peak ≈ 0.99.
  const bed = { channels: [tone(SR, 100, 0.1), tone(SR, 150, 0.1)], sampleRate: SR };
  const entries = [{ startSec: 0.2, samples: tone(SR / 2, 220, 1.5) }];
  const auto = mixdown({ bed, entries, sampleRate: SR });
  const off = mixdown({ bed, entries, sampleRate: SR, masterLimiter: false });
  assert.ok(auto.peak > SAFE && auto.peak <= 1, `the case must sit between the safety ceiling and full scale: ${auto.peak}`);
  assert.equal(auto.master, null);
  assert.deepEqual(auto.channels[0], off.channels[0]);
  assert.deepEqual(auto.channels[1], off.channels[1]);
  assert.deepEqual(auto.warnings, []);
  assert.deepEqual(off.warnings, []);
});

test('master safety (default) holds a hot bed + vocal sum below full scale; false opts out with a warning; true/options run the master limiter', () => {
  const bed = { channels: [tone(SR, 100, 0.95), tone(SR, 100, 0.95, SR, 1)], sampleRate: SR };
  const entries = [{ startSec: 0.2, samples: tone(SR / 2, 100, 0.85) }];
  const plain = mixdown({ bed, entries, sampleRate: SR, masterLimiter: false });
  assert.ok(plain.peak > 1.5, `with the master stage off the sum is returned as is: ${plain.peak}`);
  assert.equal(plain.master, null);
  assert.equal(plain.warnings.length, 1);
  assert.match(plain.warnings[0], /^mix peaks at \+\d+\.\d dBFS and will clip$/);
  const auto = mixdown({ bed, entries, sampleRate: SR });
  const explicitAuto = mixdown({ bed, entries, sampleRate: SR, masterLimiter: 'auto' });
  assert.deepEqual(explicitAuto.channels[0], auto.channels[0]);
  assert.ok(auto.peak <= SAFE && auto.peak > CEIL, `safety ceiling −0.1 dBFS: ${auto.peak}`);
  assert.equal(auto.master.clamped, 0);
  assert.ok(auto.master.inputPeak > 1.5);
  assert.deepEqual(auto.warnings, [`mix peaked at +${(20 * Math.log10(plain.peak)).toFixed(1)} dBFS; safety limiter held it to -0.1 dBFS`]);
  // Outside the vocal (0.2–0.7 s, plus lookahead and release) the bed is untouched.
  assert.deepEqual(auto.channels[0].subarray(0, Math.round(0.19 * SR)), plain.channels[0].subarray(0, Math.round(0.19 * SR)));
  const safe = mixdown({ bed, entries, sampleRate: SR, masterLimiter: true });
  assert.ok(safe.peak <= CEIL);
  assert.equal(safe.master.clamped, 0);
  // An always-on master stage is reported once it takes 1 dB or more (M7: it used to be silent).
  assert.ok(safe.master.gainReductionDb < -4, `${safe.master.gainReductionDb}`);
  assert.equal(safe.warnings.length, 1);
  assert.match(safe.warnings[0], /^master limiter reduced the mix by up to \d+\.\d dB \(more than 1 dB for [\d.]+ s of [\d.]+ s\); lower the song or vocal level to avoid it$/);
  const custom = mixdown({ bed, entries, sampleRate: SR, masterLimiter: { ceilingDb: -0.3 } });
  assert.ok(custom.peak <= dbToGain(-0.3) && custom.peak > CEIL);
  // A 24-bit file of the default mix has no sample at a full-scale code.
  const enc = encodeWav(auto.channels, SR, { bitDepth: 24 });
  for (const ch of decodeWav(enc).channels) assert.ok(peak(ch) < 8388607 / 8388608);
});

test('masterLimiter true: a positive song gain that the limiter squashes is reported with its gain reduction (M7 n3)', () => {
  const n = SR * 3;
  const bed = { channels: [tone(n, 220, 0.79)], sampleRate: SR };
  const entries = [{ startSec: 1, samples: new Float32Array(SR / 2).fill(0.05) }];
  const at = (songGainDb) => mixdown({ bed, entries, sampleRate: SR, songGainDb, duckDb: 3, masterLimiter: true });
  const zero = at(0);
  assert.deepEqual(zero.warnings, [], 'song 0 dB: the bed peaks under the ceiling, nothing to report');
  assert.equal(zero.master.gainReductionDb, 0);
  assert.equal(zero.master.reduced, 0);
  for (const [g, lo, hi] of [[6, -5.5, -4.5], [12, -11.5, -10.5]]) {
    const r = at(g);
    assert.ok(r.master.gainReductionDb > lo && r.master.gainReductionDb < hi, `song +${g}: ${r.master.gainReductionDb}`);
    // Limited by more than 1 dB nearly throughout (the bed is a steady tone).
    assert.ok(r.master.reducedSec > 2.5 && r.master.reducedSec <= 3, `song +${g}: ${r.master.reducedSec}`);
    assert.equal(r.warnings.length, 1, `song +${g}: ${r.warnings}`);
    assert.match(r.warnings[0], new RegExp(`^master limiter reduced the mix by up to ${(-r.master.gainReductionDb).toFixed(1)} dB`));
  }
  // A touch under 1 dB is the stage doing its normal job: no warning, but the figure is there.
  const light = mixdown({ bed: { channels: [tone(n, 220, 0.95)], sampleRate: SR }, sampleRate: SR, masterLimiter: true });
  assert.ok(light.master.gainReductionDb < 0 && light.master.gainReductionDb > -1, `${light.master.gainReductionDb}`);
  assert.deepEqual(light.warnings, []);
});

// --- ducking -------------------------------------------------------------------

test('duck envelope: linear attack to full depth in attackMs, release in releaseMs', () => {
  const n = 2 * SR;
  const startIdx = Math.round(0.5 * SR);
  const len = Math.round(0.5 * SR);
  const r = mixdown({ bed: constBed(n, 1), entries: [{ startSec: 0.5, samples: new Float32Array(len) }],
    sampleRate: SR, duckDb: 6, duckAttackMs: 10, duckReleaseMs: 120 });
  const g = r.channels[0];
  const floor = dbToGain(-6);
  const aN = Math.round(0.010 * SR); // 441
  const rN = Math.round(0.120 * SR); // 5292
  const endIdx = startIdx + len;
  assert.equal(g[startIdx - 1], 1, 'no pre-duck');
  // Sample startIdx + m − 1 has taken m attack steps; endIdx + m − 1 has taken m release steps.
  for (const m of [1, 100, 220, 440]) {
    assert.ok(Math.abs(g[startIdx + m - 1] - (1 - (m / aN) * (1 - floor))) < 1e-6, `attack step ${m}`);
  }
  assert.ok(Math.abs(g[startIdx + aN - 1] - floor) < 1e-6, 'full depth after exactly attackMs');
  assert.ok(Math.abs(g[endIdx - 1] - floor) < 1e-6, 'held while the entry sounds');
  for (const m of [1, 1000, 2646, 5291]) {
    assert.ok(Math.abs(g[endIdx + m - 1] - (floor + (m / rN) * (1 - floor))) < 1e-6, `release step ${m}`);
  }
  assert.ok(g[endIdx + rN - 2] < 1, 'still releasing just before releaseMs');
  assert.ok(Math.abs(g[endIdx + rN - 1] - 1) < 1e-6, 'back to unity after releaseMs');
  assert.equal(g[endIdx + rN + 10], 1);
  assert.deepEqual(r.channels[0], r.channels[1]);
});

test('duck: a gap shorter than the release keeps the bed down; overlapping entries merge', () => {
  const n = SR;
  const a = { startSec: 0.1, samples: new Float32Array(Math.round(0.1 * SR)) }; // ends at 0.2
  const b = { startSec: 0.25, samples: new Float32Array(Math.round(0.1 * SR)) }; // 50 ms gap
  const c = { startSec: 0.3, samples: new Float32Array(Math.round(0.1 * SR)) }; // overlaps b
  const r = mixdown({ bed: constBed(n, 1), entries: [c, a, b], sampleRate: SR, duckDb: 12 });
  const g = r.channels[0];
  const floor = dbToGain(-12);
  let gapMax = 0;
  for (let i = Math.round(0.2 * SR); i < Math.round(0.25 * SR); i++) gapMax = Math.max(gapMax, g[i]);
  assert.ok(gapMax < 1 && gapMax > floor, `gap max ${gapMax}`);
  assert.ok(Math.abs(gapMax - (floor + (1 - floor) * (0.05 / 0.12))) < 1e-3, 'gap recovers along the release ramp');
  for (let i = Math.round(0.26 * SR); i < Math.round(0.4 * SR); i++) assert.ok(Math.abs(g[i] - floor) < 1e-6, `held at ${i}`);
});

test('duck depth is clamped to 0–12 dB and skipped when 0, muted or vocalOnly', () => {
  const entries = [{ startSec: 0.1, samples: new Float32Array(SR / 10) }];
  const deep = mixdown({ bed: constBed(SR, 1), entries, sampleRate: SR, duckDb: 40 });
  assert.ok(Math.abs(deep.channels[0][Math.round(0.15 * SR)] - dbToGain(-12)) < 1e-6);
  const none = mixdown({ bed: constBed(SR, 1), entries, sampleRate: SR, duckDb: 0 });
  assert.equal(peak(none.channels[0].map((v) => 1 - v)), 0);
  const neg = mixdown({ bed: constBed(SR, 1), entries, sampleRate: SR, duckDb: -6 });
  assert.equal(neg.channels[0][Math.round(0.15 * SR)], 1);
  const muted = mixdown({ bed: constBed(SR, 1), entries, sampleRate: SR, duckDb: 6, vocalGainDb: -Infinity });
  assert.equal(muted.channels[0][Math.round(0.15 * SR)], 1, 'a muted vocal does not duck the bed');
});

// --- resampling ----------------------------------------------------------------

test('a 48 kHz bed is resampled to 44.1 kHz: length and frequency preserved', () => {
  const src = tone(48000, 1000, 0.5, 48000);
  const r = mixdown({ bed: { channels: [src, src], sampleRate: 48000 }, sampleRate: SR });
  const out = r.channels[0];
  assert.equal(out.length, SR);
  const expect = tone(SR, 1000, 0.5, SR);
  let errSq = 0;
  let refSq = 0;
  for (let i = 0; i < SR - 2; i++) {
    errSq += (out[i] - expect[i]) ** 2;
    refSq += expect[i] ** 2;
  }
  assert.ok(Math.sqrt(errSq / refSq) < 3e-3, `relative RMS error ${Math.sqrt(errSq / refSq)}`);
});

test('linear resampling: 22.05 → 44.1 kHz interpolates midpoints; entry sampleRate is honoured', () => {
  const x = Float32Array.of(0, 1, 0, -1);
  const up = resampleLinear(x, 22050, 44100);
  assert.deepEqual(Array.from(up), [0, 0.5, 1, 0.5, 0, -0.5, -1, -1]);
  const r = mixdown({ entries: [{ startSec: 0, samples: x, sampleRate: 22050 }], sampleRate: SR, vocalOnly: true, limiter: false });
  assert.deepEqual(Array.from(r.channels[0]), Array.from(up));
  assert.notEqual(resampleLinear(x, 100, 100), x);
});

// --- performance ----------------------------------------------------------------

test('performance: 250 s stereo song with 600 syllable entries mixes well under 2 s', (t) => {
  const n = 250 * SR;
  const rand = rng(99);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = (rand() - 0.5) * 1.8; R[i] = (rand() - 0.5) * 1.8; }
  const entries = [];
  for (let k = 0; k < 600; k++) {
    const len = Math.floor((0.2 + rand() * 0.8) * SR);
    const s = new Float32Array(len);
    for (let i = 0; i < len; i++) s[i] = Math.sin(i * 0.05) * 0.8;
    entries.push({ startSec: -0.05 + k * 0.4, samples: s, gain: 1 });
  }
  const opts = { bed: { channels: [L, R], sampleRate: SR }, entries, sampleRate: SR, duckDb: 3, vocalGainDb: 3 };
  mixdown(opts); // warm-up
  const times = [];
  let r;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    r = mixdown(opts);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const resampled = performance.now();
  mixdown({ ...opts, bed: { channels: [L, R], sampleRate: 48000 } });
  const resampleMs = performance.now() - resampled;
  t.diagnostic(`mixdown 250 s stereo + 600 entries: median ${times[2].toFixed(1)} ms (min ${times[0].toFixed(1)}, max ${times[4].toFixed(1)}); with bed resampling ${resampleMs.toFixed(1)} ms; limiter min gain ${r.limiter.minGain.toFixed(3)}; master safety ${r.master ? `ran, min gain ${r.master.minGain.toFixed(3)}` : 'not needed'}`);
  assert.ok(r.peak <= SAFE);
  assert.ok(r.limiter.minGain < 1, 'the test load must actually exercise the limiter');
  assert.ok(times[2] < 2000, `median ${times[2]} ms`);
});

// --- real data ------------------------------------------------------------------

const HYRULE = join(FIXTURES, 'hyrule_castle.flac');
const CLIP = join(FIXTURES, 'clip1.wav');
test('fixture: clip1 slices over Hyrule Castle (real-data timing and post-sum peak)', {
  skip: (!(existsSync(HYRULE) && existsSync(CLIP)) && 'fixtures/ missing (npm run fixtures)') || (!HAVE_FFMPEG && 'ffmpeg not on PATH'),
}, (t) => {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', HYRULE, '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', '2', '-'], { maxBuffer: 1 << 28 });
  const inter = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
  const frames = inter.length / 2;
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  for (let i = 0; i < frames; i++) { L[i] = inter[2 * i]; R[i] = inter[2 * i + 1]; }
  const clip = decodeWav(readFileSync(CLIP)).channels[0];
  // Eight even cuts stand in for the syllables; 600 placements every ~0.4 s.
  const cuts = Array.from({ length: 8 }, (_, k) => clip.subarray(Math.floor((k * clip.length) / 8), Math.floor(((k + 1) * clip.length) / 8)));
  const entries = Array.from({ length: 600 }, (_, k) => ({ startSec: -0.03 + k * 0.414, samples: cuts[k % 8] }));
  const opts = { bed: { channels: [L, R], sampleRate: SR }, entries, sampleRate: SR, duckDb: 3, vocalGainDb: 6 };
  mixdown(opts);
  const t0 = performance.now();
  const r = mixdown(opts);
  const ms = performance.now() - t0;
  const t1 = performance.now();
  const m = mixdown({ ...opts, masterLimiter: true });
  const msMaster = performance.now() - t1;
  const bedPeak = Math.max(peak(L), peak(R));
  const db = (v) => (20 * Math.log10(v)).toFixed(2);
  t.diagnostic(`hyrule ${(frames / SR).toFixed(2)} s + 600 clip1 slices: ${ms.toFixed(1)} ms (${msMaster.toFixed(1)} ms with masterLimiter); bed peak ${bedPeak.toFixed(4)} (${db(bedPeak)} dBFS), vocal bus peak ${r.vocalPeak.toFixed(4)} → limited ${r.limiter.prePeak.toFixed(4)}, mix peak ${r.peak.toFixed(4)} (${db(r.peak)} dBFS) → with masterLimiter ${m.peak.toFixed(4)} (min gain ${db(m.master.minGain)} dB)`);
  assert.ok(Math.abs(frames / SR - 248.8) < 0.1);
  assert.equal(r.channels[0].length, frames + Math.round(r.offsetSec * SR));
  assert.ok(r.limiter.prePeak <= CEIL * (1 + 1e-9));
  assert.ok(r.peak <= SAFE, `default export stays below full scale: ${r.peak}`);
  assert.ok(r.master !== null && r.master.inputPeak > 1, 'the +6 dB vocal sum goes over, so the safety stage ran');
  assert.equal(r.warnings.length, 1);
  assert.ok(m.peak <= CEIL);
  assert.ok(ms < 2000);

  // The in-range settings that used to clip a 24-bit export (one slice per 0.7557 s beat
  // from 8 s): ducking off, three stacked voices, a +6 dB vocal. The project defaults
  // (one voice, duck 3) stay under full scale and must come out bit-exact.
  const beat = 0.7557;
  const voices = (v) => Array.from({ length: 300 * v }, (_, i) => ({ startSec: 8 + (i % 300) * beat, samples: cuts[(i % 300 + Math.floor(i / 300)) % 8] }));
  const bed = { channels: [L, R], sampleRate: SR };
  const rows = [];
  for (const [label, o] of [
    ['defaults', { entries: voices(1), duckDb: 3 }],
    ['duck 0', { entries: voices(1), duckDb: 0 }],
    ['3 voices', { entries: voices(3), duckDb: 3 }],
    ['vocal +6', { entries: voices(1), duckDb: 3, vocalGainDb: 6 }],
  ]) {
    const off = mixdown({ bed, sampleRate: SR, ...o, masterLimiter: false });
    const def = mixdown({ bed, sampleRate: SR, ...o });
    let full = 0;
    for (const ch of decodeWav(encodeWav(def.channels, SR, { bitDepth: 24 })).channels) {
      for (let i = 0; i < ch.length; i++) if (ch[i] >= 8388607 / 8388608 || ch[i] <= -1) full++;
    }
    assert.equal(full, 0, `${label}: 24-bit samples at a full-scale code`);
    if (off.peak <= 1) {
      assert.equal(def.master, null, `${label}: untouched when it would not clip`);
      assert.deepEqual(def.channels[0], off.channels[0]);
    } else {
      assert.ok(def.peak <= SAFE && def.master.clamped === 0, `${label}: ${def.peak}`);
    }
    rows.push(`${label} ${db(off.peak)} → ${db(def.peak)} dBFS`);
  }
  t.diagnostic(`peak without → with the default safety stage: ${rows.join('; ')}`);
});

test('masterLimiter true: a brief transient just over 1 dB is not a warning; sustained or deep reduction is', () => {
  const n = SR * 4;
  const bed = new Float32Array(n);
  for (let i = 0; i < n; i++) bed[i] = 0.5 * Math.sin((2 * Math.PI * 110 * i) / SR);
  const click = (amp, len) => { const b = bed.slice(); for (let i = SR; i < SR + len; i++) b[i] = amp * Math.sign(b[i] || 1); return { channels: [b], sampleRate: SR }; };
  const brief = mixdown({ bed: click(1.03, 300), sampleRate: SR, masterLimiter: true });
  assert.ok(brief.master.gainReductionDb < -1 && brief.master.gainReductionDb > -3, `${brief.master.gainReductionDb}`);
  assert.ok(brief.master.reducedSec < 0.5);
  assert.deepEqual(brief.warnings, [], 'a 7 ms transient 1.3 dB over is the limiter doing its job');
  const deep = mixdown({ bed: click(4, 300), sampleRate: SR, masterLimiter: true });
  assert.ok(deep.master.gainReductionDb < -3);
  assert.equal(deep.warnings.length, 1);
  assert.match(deep.warnings[0], /^master limiter reduced the mix by up to \d+\.\d dB \(more than 1 dB for 0\.\d\d s of 4\.0 s\)/);
});
