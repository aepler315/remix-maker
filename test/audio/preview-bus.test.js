// PreviewEngine's one-shot sounds (scheduleClicks, auditionChord, audition's
// stop handle) and their routing, on a minimal fake AudioContext. Also checks
// that the grid screen plays its count-in and chords through them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { PreviewEngine, START_DELAY_S } from '../../src/audio/preview.js';

class FakeParam {
  constructor(v = 1) { this.value = v; this.events = []; }
  setValueAtTime(v, t) { this.events.push(['set', v, t]); }
  linearRampToValueAtTime(v, t) { this.events.push(['lin', v, t]); }
  exponentialRampToValueAtTime(v, t) {
    // As in Web Audio: an exponential ramp to a non-positive value throws.
    if (!(v > 0)) throw new RangeError(`exponentialRampToValueAtTime(${v})`);
    this.events.push(['exp', v, t]);
  }
  cancelScheduledValues(t) { this.events.push(['cancel', t]); }
}
class FakeNode {
  constructor(ctx, kind) { this.ctx = ctx; this.kind = kind; this.outs = new Set(); ctx.nodes.push(this); }
  connect(n) { this.outs.add(n); return n; }
  disconnect() { this.outs.clear(); }
}
class FakeSource extends FakeNode {
  constructor(ctx, kind) { super(ctx, kind); this.startAt = null; this.stopAt = null; this.detune = new FakeParam(0); this.frequency = new FakeParam(440); this.onended = null; }
  start(t = 0) { this.startAt = t; }
  stop(t = this.ctx.currentTime) { if (this.startAt == null) throw new Error('not started'); this.stopAt = t; }
}
class FakeCtx {
  constructor() { this.nodes = []; this.currentTime = 10; this.state = 'running'; this.sampleRate = 48000; this.destination = { kind: 'destination', outs: new Set() }; }
  createGain() { const g = new FakeNode(this, 'gain'); g.gain = new FakeParam(1); return g; }
  createDynamicsCompressor() { const c = new FakeNode(this, 'comp'); for (const k of ['threshold', 'knee', 'ratio', 'attack', 'release']) c[k] = new FakeParam(0); return c; }
  createBufferSource() { return new FakeSource(this, 'buffer'); }
  createOscillator() { return new FakeSource(this, 'osc'); }
  createBuffer(ch, n, sr) { const d = new Float32Array(n); return { length: n, sampleRate: sr, duration: n / sr, getChannelData: () => d, copyToChannel: (x) => d.set(x) }; }
  resume() { return Promise.resolve(); }
  close() { return Promise.resolve(); }
}

/** Every node `from` reaches by its connections. */
function reach(from) {
  const seen = new Set();
  const todo = [from];
  while (todo.length) {
    const n = todo.pop();
    for (const o of n.outs || []) if (!seen.has(o)) { seen.add(o); todo.push(o); }
  }
  return seen;
}

async function withEngine(fn) {
  const saved = { AudioContext: globalThis.AudioContext, warn: console.warn };
  globalThis.AudioContext = FakeCtx;
  console.warn = () => {}; // the limiter measurement needs an OfflineAudioContext; it fails quietly here
  const pe = new PreviewEngine();
  try {
    const ctx = pe.ctx;
    await fn(pe, ctx);
  } finally {
    pe.dispose();
    globalThis.AudioContext = saved.AudioContext;
    console.warn = saved.warn;
  }
}

/** Only the master trim may feed the destination: everything else passes the master limiter. */
function onlyMasterFeedsDestination(pe, ctx) {
  const direct = ctx.nodes.filter((n) => n.outs.has(ctx.destination));
  assert.deepEqual(direct, [pe._masterTrim], 'only the master trim connects to the destination');
}

test('scheduleClicks: null when stopped; song times map through the play session onto the click bus', async () => {
  await withEngine(async (pe, ctx) => {
    assert.equal(pe.scheduleClicks([-1, -0.5]), null, 'nothing is playing');
    const { t0, from } = pe.playFrom(-2, { to: 4 });
    assert.equal(t0, ctx.currentTime + START_DELAY_S);
    const s = pe._session;
    const h = pe.scheduleClicks([{ t: -2, downbeat: true }, -1.5, -1, -0.5, 'x', -3]);
    assert.deepEqual(h.times, [-2, -1.5, -1, -0.5], 'non-numbers dropped; a time before the context clock (-3) skipped');
    assert.deepEqual(h.when, h.times.map((t) => t0 + (t - from)));
    const srcs = ctx.nodes.filter((n) => n.kind === 'buffer' && n.startAt != null && h.when.includes(n.startAt));
    assert.equal(srcs.length, 4);
    for (const n of srcs) {
      assert.ok(n.outs.has(s.clickOut), 'each click feeds the session click gain');
      assert.ok(s.clicks.has(n), 'stopping playback stops it too');
      const r = reach(n);
      assert.ok(r.has(pe._clickGain) && r.has(pe._master) && r.has(pe._masterLimiter), 'through the click gain and the master limiter');
      assert.ok(!r.has(pe._vocalGain), 'not on the vocal bus');
    }
    assert.equal(srcs[0].buffer, pe._clicks.down, 'downbeat click');
    assert.equal(srcs[1].buffer, pe._clicks.beat);
    onlyMasterFeedsDestination(pe, ctx);
    h.stop();
    assert.ok(srcs.every((n) => n.stopAt != null && !s.clicks.has(n)), 'stop() stops every click');
    // Times map through the start play really used (here a later one).
    pe.playFrom(1, { to: 4 });
    const h2 = pe.scheduleClicks([1.25]);
    assert.deepEqual(h2.when, [pe._session.clock.t0 + 0.25]);
    pe.stop({ quiet: true });
  });
});

test('auditionChord: oscillators on the master bus (not the vocal bus), tuned, with a stop handle', async () => {
  await withEngine(async (pe, ctx) => {
    assert.equal(pe.auditionChord([]), null);
    const before = ctx.nodes.length;
    const h = pe.auditionChord([57, 61, 64, 69], { cents: 100 });
    const oscs = ctx.nodes.slice(before).filter((n) => n.kind === 'osc');
    assert.equal(oscs.length, 4);
    assert.ok(Math.abs(oscs[0].frequency.value - 220 * 2 ** (1 / 12)) < 1e-9, 'cents applied (A3 + 100 cents)');
    assert.ok(Math.abs(oscs[3].frequency.value - 440 * 2 ** (1 / 12)) < 1e-9);
    for (const o of oscs) {
      assert.equal(o.type, 'triangle');
      const r = reach(o);
      assert.ok(r.has(pe._master) && r.has(pe._masterLimiter), 'through the master limiter');
      assert.ok(!r.has(pe._vocalGain) && !r.has(pe._songGain), 'neither ducks nor is ducked');
    }
    onlyMasterFeedsDestination(pe, ctx);
    assert.deepEqual(pe.lastChordAudition.midi, [57, 61, 64, 69]);
    assert.ok(h.when > h.calledAt && h.duration > 0);
    ctx.currentTime += 0.1;
    h.stop();
    assert.ok(oscs.every((o) => o.stopAt <= ctx.currentTime + 0.01), 'stop() ends the chord within a short fade');
  });
});

test('auditionChord: a level of 0, a negative or a non-number level never throws', async () => {
  await withEngine(async (pe, ctx) => {
    for (const level of [0, -1, NaN, 'x']) {
      const before = ctx.nodes.length;
      const h = pe.auditionChord([60], { level });
      assert.ok(h, `level ${String(level)} plays (silent or at the default)`);
      const g = ctx.nodes.slice(before).find((n) => n.kind === 'gain');
      assert.ok(g.gain.events.filter((e) => e[0] === 'exp').every((e) => e[1] > 0), 'ramps only to positive values');
      h.stop();
    }
    onlyMasterFeedsDestination(pe, ctx);
  });
});

test('audition returns a stop handle that fades the clip out', async () => {
  await withEngine(async (pe, ctx) => {
    const info = pe.audition({ samples: new Float32Array(4800), sampleRate: 48000 });
    assert.equal(typeof info.stop, 'function');
    const src = ctx.nodes.find((n) => n.kind === 'buffer' && n.startAt === 0);
    assert.ok(reach(src).has(pe._vocalGain), 'auditions stay on the vocal bus');
    info.stop();
    assert.ok(src.stopAt != null && src.stopAt < ctx.currentTime + 0.02);
    assert.equal(pe._auditions.length, 0);
    onlyMasterFeedsDestination(pe, ctx);
  });
});

test('the grid screen plays its count-in and chords through the preview, not its own nodes', () => {
  const src = fs.readFileSync(new URL('../../src/ui/screens/grid.js', import.meta.url), 'utf8');
  assert.ok(!/\.destination\b/.test(src), 'no node connects straight to the context destination');
  assert.ok(!/\._opts\b/.test(src), 'no reads of the transport\'s private options');
  assert.ok(!/create(Oscillator|BufferSource|Gain)\(/.test(src), 'no audio nodes of its own');
  assert.ok(/\.scheduleClicks\(/.test(src) && /\.auditionChord\(/.test(src), 'uses scheduleClicks and auditionChord');
});
