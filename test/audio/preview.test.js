import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PassClock, windowStarts, scheduleSpan, beatRange, lowerBound, maxLeadIn, DuckPlanner, LOOKAHEAD_S, SCHEDULE_INTERVAL_MS } from '../../src/audio/preview.js';
import { mixdown, dbToGain } from '../../src/audio/mixdown.js';

const item = (key, start, dur, anchor = start) => ({ key, start, end: start + dur, anchor, buffer: {}, duckStart: start, duckEnd: start + dur });

/** Runs the scheduler's window walk the way the 25 ms timer does: [frontier, now + lookahead) per tick. */
function simulate(clock, items, untilCtx, pre = 0) {
  const seen = new Map();
  const starts = [];
  let frontier = clock.t0;
  for (let now = clock.t0 - 0.06; now < untilCtx; now += SCHEDULE_INTERVAL_MS / 1000) {
    const horizon = now + LOOKAHEAD_S;
    if (horizon <= frontier) continue;
    for (const s of scheduleSpan(clock, items, frontier, horizon, pre)) {
      const id = `${s.pass.index}|${s.item.key}`;
      if (seen.has(id)) continue; // the engine skips ids already scheduled
      seen.set(id, s);
      starts.push({ id, when: clock.ctxAt(s.pass, s.songStart), ...s });
    }
    frontier = horizon;
  }
  return starts;
}

test('PassClock: song ↔ context time without a loop', () => {
  const c = new PassClock({ t0: 10, from: 2, to: 5 });
  assert.equal(c.songAt(10), 2);
  assert.equal(c.songAt(11.5), 3.5);
  assert.equal(c.ctxAt(c.pass(0), 4), 12);
  assert.equal(c.endCtx, 13);
  assert.equal(c.passIndexAt(100), 0);
  const w = c.windows(12.9, 13.2);
  assert.equal(w.length, 1);
  assert.ok(Math.abs(w[0].songB - 5) < 1e-12, 'no window past the end');
});

test('PassClock: loop passes, wrap-around and pre-roll windows', () => {
  const c = new PassClock({ t0: 0, from: 0.8, loop: [1, 3] });
  assert.equal(c.from, 0.8, 'pass 0 may pre-roll before the loop start');
  assert.equal(c.endCtx, Infinity);
  const p1 = c.pass(1);
  assert.equal(p1.ctxStart, 2.2);
  assert.equal(c.pass(2).ctxStart, 4.2);
  assert.ok(Math.abs(c.songAt(2.7) - 1.5) < 1e-12);
  assert.ok(Math.abs(c.songAt(4.25) - 1.05) < 1e-12);
  // A window across the wrap touches both passes.
  const w = c.windows(2.1, 2.3);
  assert.deepEqual(w.map((x) => x.pass.index), [0, 1]);
  assert.ok(Math.abs(w[0].songA - 2.9) < 1e-12 && Math.abs(w[0].songB - 3) < 1e-12);
  assert.ok(Math.abs(w[1].songA - 1) < 1e-12 && w[1].atPassStart);
  // With a pre-roll, pass 1 is reached early, below its song start.
  const wp = c.windows(2.0, 2.1, 0.15);
  assert.deepEqual(wp.map((x) => x.pass.index), [0, 1]);
  assert.ok(wp[1].songA < 1 && !wp[1].atPassStart);
  assert.equal(new PassClock({ t0: 0, from: 3.5, loop: [1, 3] }).from, 1, 'a start past the loop end restarts the loop');
});

test('windowStarts: in-window starts, a tail joining with an offset, pickups', () => {
  const items = [item('tail', 0.5, 1.0), item('pick', 0.9, 0.4, 1.05), item('a', 1.2, 0.2), item('b', 1.6, 0.2)].sort((x, y) => x.start - y.start);
  // Pass start at 1.0, window [1.0, 1.5), no pre-roll: the pickup joins with an offset too.
  const noPre = windowStarts(items, 1.0, 1.5, 1.0, true, 0);
  assert.deepEqual(noPre.map((s) => [s.item.key, +s.songStart.toFixed(3), +s.offset.toFixed(3)]), [['tail', 1, 0.5], ['pick', 1, 0.1], ['a', 1.2, 0]]);
  // With a pre-roll the pickup starts whole, in the pre-roll window, and is not a tail.
  const pre = windowStarts(items, 0.8, 1.0, 1.0, false, 0.3);
  assert.deepEqual(pre.map((s) => [s.item.key, s.offset]), [['pick', 0]]);
  const at = windowStarts(items, 1.0, 1.5, 1.0, true, 0.3);
  assert.deepEqual(at.map((s) => s.item.key), ['tail', 'a']);
  // A cut (hard rest) before the pass start means no tail.
  const cut = [{ ...item('tail', 0.5, 1.0), stopAt: 0.95 }];
  assert.equal(windowStarts(cut, 1.0, 1.5, 1.0, true, 0).length, 0);
  assert.equal(lowerBound(items, 1.2), 2);
  assert.ok(Math.abs(maxLeadIn(items) - 0.151) < 1e-12, 'longest lead-in + 1 ms');
  assert.equal(maxLeadIn([item('flat', 1, 1)]), 0);
});

test('scheduler walk: every item exactly once per loop pass, at its own time, pickups whole', () => {
  const a = 2, b = 4;
  const items = [item('pick', 1.9, 0.3, 2.0), item('x', 2.5, 0.2), item('y', 3.0, 0.3), item('late', 3.9, 0.4), item('out', 4.5, 0.2)];
  const pre = maxLeadIn(items);
  const clock = new PassClock({ t0: 100, from: 1.9, loop: [a, b] });
  const starts = simulate(clock, items, 100 + 2.1 + 2 * 2 + 0.5, pre);
  for (let p = 0; p <= 2; p++) {
    for (const key of ['pick', 'x', 'y', 'late']) {
      const s = starts.filter((r) => r.pass.index === p && r.item.key === key);
      assert.equal(s.length, 1, `${key} once on pass ${p}`);
      const pass = clock.pass(p);
      const it = items.find((i) => i.key === key);
      assert.ok(Math.abs(s[0].when - (pass.ctxStart + (it.start - pass.songStart))) < 1e-9, `${key} pass ${p} time`);
      assert.equal(s[0].offset, 0, `${key} pass ${p} starts whole`);
    }
  }
  assert.ok(!starts.some((r) => r.item.key === 'out'), 'nothing outside the loop');
  // A pickup of pass 1 starts during pass 0 (before the wrap).
  const pk = starts.find((r) => r.pass.index === 1 && r.item.key === 'pick');
  assert.ok(pk.when < clock.pass(1).ctxStart);
});

test('scheduler walk: a straight play from mid-song joins a ringing syllable once, with an offset', () => {
  const items = [item('ring', 0.5, 2.0), item('n1', 1.5, 0.2), item('n2', 2.5, 0.2)];
  const clock = new PassClock({ t0: 0, from: 1.0, to: 3 });
  const starts = simulate(clock, items, 3);
  assert.deepEqual(starts.map((s) => s.item.key), ['ring', 'n1', 'n2']);
  assert.equal(starts[0].offset, 0.5);
  assert.equal(starts[0].when, 0);
});

test('beatRange', () => {
  const t = Float64Array.from([0, 0.5, 1, 1.5, 2]);
  assert.deepEqual(beatRange(t, 0.5, 1.5), [1, 3]);
  assert.deepEqual(beatRange(t, 2.1, 3), [5, 5]);
});

/** Minimal AudioParam automation model (setValueAtTime, linearRampToValueAtTime, cancelAndHoldAtTime). */
class ParamSim {
  constructor(v = 1) { this.events = [{ type: 'set', t: -Infinity, v }]; }
  valueAt(t) {
    let prev = this.events[0];
    for (let i = 1; i < this.events.length; i++) {
      const e = this.events[i];
      if (e.t > t) {
        if (e.type === 'ramp') return prev.v + ((e.v - prev.v) * (t - prev.t)) / (e.t - prev.t);
        return prev.v;
      }
      prev = e;
    }
    return prev.v;
  }
  apply(op) {
    if (op.type === 'hold') {
      // cancelAndHoldAtTime: a ramp in progress is cut short at t (it still
      // ramps up to t), then setValueAtTime(v, t) pins the value there.
      const v = this.valueAt(op.t);
      const next = this.events.find((e) => e.t > op.t);
      this.events = this.events.filter((e) => e.t <= op.t);
      if (next?.type === 'ramp') this.events.push({ type: 'ramp', t: op.t, v });
      this.events.push({ type: 'set', t: op.t, v });
      assert.ok(Math.abs(v - op.v) < 1e-9, `planner value ${op.v} matches automation ${v} at ${op.t}`);
    } else {
      this.events.push({ type: 'ramp', t: op.t, v: op.v });
    }
  }
}

test('DuckPlanner automation follows mixdown\'s duck envelope', () => {
  const sr = 8000;
  const floor = dbToGain(-9);
  // Overlapping spans, a gap inside the release (re-duck mid-climb), a span shorter than the attack, a long gap.
  const spans = [[0.1, 0.3], [0.25, 0.5], [0.55, 0.7], [0.9, 0.904], [1.3, 1.6]];
  const planner = new DuckPlanner({ floor, attack: 0.01, release: 0.12, t: 0 });
  const param = new ParamSim(1);
  // Hold times only move forward; a hold may land inside the previous ramp
  // (a re-duck cutting a release short), which cancelAndHold handles.
  let lastHold = -Infinity;
  for (const [a, b] of spans) {
    for (const op of planner.addSpan(a, b)) {
      if (op.type === 'hold') { assert.ok(op.t >= lastHold, 'holds in time order'); lastHold = op.t; }
      param.apply(op);
    }
  }
  for (const op of planner.commit(10)) param.apply(op);
  const n = Math.round(2 * sr);
  const bed = { channels: [new Float32Array(n).fill(1)], sampleRate: sr };
  // Zero samples: they duck the bed but add nothing, so L is the duck gain.
  const entries = spans.map(([a, b]) => ({ startSec: a, samples: new Float32Array(Math.round((b - a) * sr)) }));
  const L = mixdown({ bed, entries, sampleRate: sr, duckDb: 9, masterLimiter: false }).channels[0];
  let worst = 0;
  for (let i = 0; i < n; i++) {
    // mixdown applies sample i's step before writing it: continuous time (i + 1) / sr.
    const d = Math.abs(L[i] - param.valueAt((i + 1) / sr));
    if (d > worst) worst = d;
  }
  assert.ok(worst < 2e-3, `max envelope difference ${worst}`);
  assert.ok(Math.abs(param.valueAt(0.2) - floor) < 1e-9, 'full depth inside a span');
  assert.equal(param.valueAt(1.95), 1, 'back to unity');
});

test('DuckPlanner: merged spans commit one release, only after the horizon passes them', () => {
  const p = new DuckPlanner({ floor: 0.5, attack: 0.01, release: 0.1, t: 0 });
  assert.equal(p.addSpan(1, 2).length, 2);
  assert.deepEqual(p.addSpan(1.5, 2.5), [], 'overlap extends the open span');
  assert.deepEqual(p.commit(2.4), [], 'a later span could still join');
  const rel = p.commit(2.6);
  assert.deepEqual(rel.map((o) => [o.type, o.t, o.v]), [['hold', 2.5, 0.5], ['ramp', 2.6, 1]]);
  assert.deepEqual(new DuckPlanner({ floor: 1 }).addSpan(0, 1), [], 'no ducking at 0 dB');
});
