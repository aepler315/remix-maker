import { test } from 'node:test';
import { MAX_SEGMENT_RATIO, MAX_ENGINE_SECONDS } from '../../src/engine/rubberband.js';
import assert from 'node:assert/strict';
import { fitCapOf } from '../../src/audio/renderer.js';

import {
  shiftWarning, stretchWarning, stackWarning, stackCounts, planWarnings, capWarning, stretchCap,
  SHIFT_WARN_SEMITONES, STRETCH_MIN, STRETCH_MAX, STACK_WARN_VOICES,
} from '../../src/core/warnings.js';

test('thresholds are the spec\'s: ±12 st, 0.25×–4×, 16 voices', () => {
  assert.equal(SHIFT_WARN_SEMITONES, 12);
  assert.equal(STRETCH_MIN, 0.25);
  assert.equal(STRETCH_MAX, 4);
  assert.equal(STACK_WARN_VOICES, 16);
});

test('shiftWarning: only beyond ±12 semitones', () => {
  assert.equal(shiftWarning(0), null);
  assert.equal(shiftWarning(12), null);
  assert.equal(shiftWarning(-12), null);
  assert.equal(shiftWarning(12 + 1e-12), null, 'float noise at the limit is not a warning');
  assert.equal(shiftWarning(14), 'shift +14 st');
  assert.equal(shiftWarning(-14), 'shift -14 st');
  assert.equal(shiftWarning(36), 'shift +36 st', 'a 3-octave shift goes through with a badge');
  assert.equal(shiftWarning(13.88), 'shift +13.9 st');
  assert.equal(shiftWarning(12.04), 'shift +12.04 st', 'never displayed as a bare 12');
  assert.equal(shiftWarning(NaN), null);
  assert.equal(shiftWarning(null), null);
});

test('stretchWarning: outside 0.25×–4×', () => {
  assert.equal(stretchWarning(1), null);
  assert.equal(stretchWarning(0.25), null);
  assert.equal(stretchWarning(4), null);
  assert.equal(stretchWarning(8), 'stretch 8×', 'an 8x stretch goes through with a badge');
  assert.equal(stretchWarning(4.5), 'stretch 4.5×');
  assert.equal(stretchWarning(16.28), 'stretch 16×');
  assert.equal(stretchWarning(0.2), 'stretch 0.2×');
  assert.equal(stretchWarning(0.125), 'stretch 0.13×');
  assert.equal(stretchWarning(Infinity), null);
});

test('stackWarning: from 16 simultaneously sounding voices', () => {
  assert.equal(stackWarning(15), null);
  assert.equal(stackWarning(16), '16 voices stacked');
  assert.equal(stackWarning(40), '40 voices stacked', '40 stacked voices go through with a badge');
  assert.equal(stackWarning(0), null);
});

const entry = (voice, anchorTime, audioStart, audioEnd, extra = {}) => ({
  voice, anchorTime, audioStart, audioEnd, truncateAt: null, missing: false, stretch: 1,
  pitch: { shift: 0, skipped: false }, syllableId: `c1s${voice}`, ...extra,
});

test('stackCounts: distinct voices sounding at each anchor, [start, end)', () => {
  const plan = [
    entry(1, 1.0, 0.9, 2.0),
    entry(1, 1.5, 1.4, 3.0), // same voice overlapping itself: still one voice
    entry(2, 1.5, 1.45, 1.6),
    entry(3, 2.0, 1.95, 2.5), // voice 1's first entry ended exactly at 2.0
    entry(4, 2.6, 2.5, 2.7, { truncateAt: 2.55 }), // cut by a hard rest before its anchor time
    entry(5, 0.5, 0.4, 9, { missing: true }), // a missing syllable sounds nothing
    entry(6, 3.0, 2.99, 3.5),
  ];
  // Voice 4 was cut before its own anchor; voice 1 stops exactly at 3.0, so voice 6 is alone there.
  assert.deepEqual([...stackCounts(plan)], [1, 2, 2, 2, 1, 0, 1]);
});

test('stackCounts: 40 voices on one beat, and a long staggered build-up', () => {
  const plan = [];
  for (let v = 1; v <= 40; v++) plan.push(entry(v, 10, 9.95, 10.6));
  assert.ok([...stackCounts(plan)].every((n) => n === 40));
  const stagger = [];
  for (let v = 1; v <= 20; v++) stagger.push(entry(v, v * 0.1, v * 0.1 - 0.02, 100));
  assert.deepEqual([...stackCounts(stagger)], Array.from({ length: 20 }, (_, i) => i + 1));
});

test('planWarnings: per entry, aligned with the plan', () => {
  const plan = [
    entry(1, 0, 0, 1, { pitch: { shift: 14.2, skipped: false }, stretch: 5 }),
    entry(2, 0, 0, 1, { pitch: { shift: 20, skipped: true } }), // skipped: never shifted, no badge
    entry(3, 0, 0, 1, { missing: true, syllableId: 'c9s1' }),
  ];
  for (let v = 10; v < 24; v++) plan.push(entry(v, 0.5, 0.2, 1));
  const w = planWarnings(plan);
  assert.equal(w.length, plan.length);
  // At t = 0 only voices 1 and 2 sound; by 0.5 the 14 others have joined them.
  assert.deepEqual(w[0], ['shift +14.2 st', 'stretch 5×']);
  assert.deepEqual(w[1], []);
  assert.deepEqual(w[2], ['missing syllable c9s1']);
  assert.deepEqual(w[3], ['16 voices stacked']);
});

test('stackCounts scales: 2,000 entries in a few ms', (t) => {
  const plan = [];
  for (let i = 0; i < 2000; i++) {
    const v = 1 + (i % 40);
    const a = (i * 0.37) % 200;
    plan.push(entry(v, a, a - 0.1, a + 0.2 + (i % 7) * 0.3));
  }
  const t0 = performance.now();
  const counts = stackCounts(plan);
  const ms = performance.now() - t0;
  t.diagnostic(`stackCounts 2000 entries: ${ms.toFixed(2)} ms`);
  // Brute-force check on a sample.
  for (let i = 0; i < 2000; i += 37) {
    const tq = plan[i].anchorTime;
    const voices = new Set();
    for (const e of plan) if (e.audioStart <= tq && tq < e.audioEnd) voices.add(e.voice);
    assert.equal(counts[i], voices.size, `entry ${i}`);
  }
  assert.ok(ms < 20);
});

// ---- engine stretch cap (rubberband MAX_SEGMENT_RATIO / MAX_ENGINE_SECONDS) ----

test('capWarning: a stretch past MAX_SEGMENT_RATIO / max(1, 2^(shift/12)) is flagged with where it goes silent', () => {
  assert.equal(MAX_SEGMENT_RATIO, 500);
  // 40 ms body asked to fill 30 s: 750x, over 500x.
  assert.equal(capWarning({ naturalBody: 0.04, renderBody: 30, leadIn: 0.05 }), 'capped at 500×, silent after 20.1 s');
  // +12 st halves the cap: 250x.
  assert.equal(capWarning({ naturalBody: 0.04, renderBody: 15, leadIn: 0, shift: 12 }), 'capped at 250×, silent after 10 s');
  assert.equal(capWarning({ naturalBody: 0.04, renderBody: 15, leadIn: 0, shift: -12 }), null, 'a downward shift does not lower the cap');
  assert.equal(capWarning({ naturalBody: 0.04, renderBody: 19.9 }), null, 'under the cap');
  assert.equal(capWarning({ naturalBody: 0, renderBody: 5 }), null, 'an empty body');
  assert.equal(stretchCap({ naturalBody: 0.04, renderBody: 30, leadIn: 0.05 }).audibleSec.toFixed(2), '20.05');
});

test('capWarning: a request past MAX_ENGINE_SECONDS is flagged even under the ratio cap', () => {
  assert.equal(MAX_ENGINE_SECONDS, 60);
  // The 60 s budget is shared with the tail extension, as in the engine.
  assert.equal(capWarning({ naturalBody: 0.5, renderBody: 90, leadIn: 0.1 }), 'capped at 115×, silent after 57.4 s');
  assert.equal(capWarning({ naturalBody: 0.5, renderBody: 50 }), null);
});

test('planWarnings adds the cap badge next to the stretch badge', () => {
  const base = { voice: 1, anchorTime: 0, audioStart: 0, audioEnd: 31, naturalBody: 0.04, leadIn: 0.05, bodyOut: 30, renderBody: 30, stretch: 750, pitch: { shift: 0 } };
  const [w] = planWarnings([base]);
  assert.deepEqual(w, ['stretch 750×', 'capped at 500×, silent after 20.1 s']);
  const [skipped] = planWarnings([{ ...base, pitch: { shift: 24, skipped: true } }]);
  assert.ok(skipped.includes('capped at 500×, silent after 20.1 s'), 'a skipped shift does not count');
  const [shifted] = planWarnings([{ ...base, pitch: { shift: 12 } }]);
  assert.ok(shifted.includes('capped at 250×, silent after 10.1 s'));
});

test('stretchCap matches the renderer\'s fitCapOf (the engine\'s own arithmetic)', () => {
  const sr = 44100;
  for (const [body, want, shift, lead] of [[0.037, 18, 0, 0.05], [0.037, 20, 0, 0.05], [0.037, 20, 12, 0.05], [0.5, 90, 0, 0.1], [0.2, 70, 0, 0.05], [0.01, 4, 0, 0.02], [0.08, 60, 7, 0.05]]) {
    const leadIn = Math.round(lead * sr);
    const f = fitCapOf({ samples: new Float32Array(leadIn + Math.round(body * sr)), sampleRate: sr, leadIn, bodyOut: Math.round(want * sr), semitones: shift, quality: 'preview' });
    const c = stretchCap({ naturalBody: body, renderBody: want, leadIn: lead, shift, sampleRate: sr });
    assert.equal(c.capped, f.capped, `${body}/${want}/${shift}`);
    assert.ok(Math.abs(c.audibleSec - f.audibleSamples / sr) < 1e-9, `${body}/${want}/${shift}: ${c.audibleSec} vs ${f.audibleSamples / sr}`);
  }
});

test('planWarnings counts the cap in the entry\'s own sample rate', () => {
  // 0.2 s body asked to fill 54 s: capped by the 60 s budget at 44.1 kHz, not at 48 kHz.
  const base = { voice: 1, anchorTime: 0, audioStart: 0, audioEnd: 54, naturalBody: 0.2, leadIn: 0, bodyOut: 54, renderBody: 54, stretch: 270, pitch: { shift: 0 } };
  const capped = (w) => w.some((x) => x.startsWith('capped at'));
  assert.ok(capped(planWarnings([{ ...base, sampleRate: 44100 }])[0]), '44.1 kHz is capped');
  assert.ok(capped(planWarnings([base])[0]), 'no rate: 44.1 kHz');
  assert.ok(!capped(planWarnings([{ ...base, sampleRate: 48000 }])[0]), '48 kHz is not');
  assert.equal(stretchCap({ naturalBody: 0.2, renderBody: 54, sampleRate: 48000 }).capped, false);
});
