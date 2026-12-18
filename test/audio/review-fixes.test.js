// Regressions for the second adversarial review of the audio track:
// ducking switched off mid-play, the silent vocal export warning, and
// renders still in flight across a project load.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AppState } from '../../src/ui/state.js';
import { createProject } from '../../src/core/project.js';
import { fitJobKey } from '../../src/engine/rubberband.js';
import { DuckPlanner, DUCK_RELEASE_S } from '../../src/audio/preview.js';
import { Renderer } from '../../src/audio/renderer.js';
import { renderMix } from '../../src/audio/exporter.js';

const SR = 44100;
const tick = () => new Promise((r) => setImmediate(r));
const finiteOps = (ops) => ops.every((o) => Number.isFinite(o.t) && Number.isFinite(o.v));

// ---- DuckPlanner ---------------------------------------------------------------

test('DuckPlanner: turning ducking off while a span is open still releases, in finite time', () => {
  const floor = 10 ** (-9 / 20);
  const d = new DuckPlanner({ floor, t: 0 });
  d.addSpan(1, 2);
  assert.ok(d.open);
  d.floor = 1; // setGains({ duckDb: 0 }) mid-span
  const ops = d.commit(3);
  assert.equal(ops.length, 2, 'the open span is released after ducking is turned off');
  assert.ok(finiteOps(ops), JSON.stringify(ops));
  assert.equal(ops[1].v, 1);
  // Same slope as a release at the original depth.
  assert.ok(Math.abs(ops[1].t - (2 + DUCK_RELEASE_S)) < 1e-9, `release ends at ${ops[1].t}`);
  assert.deepEqual(d.addSpan(4, 5), [], 'no new ducking at floor 1');
  assert.equal(d.valueAt(10), 1);
});

test('DuckPlanner.cancel: releases from now, drops a queued attack, then is a no-op', () => {
  const floor = 10 ** (-9 / 20);
  const d = new DuckPlanner({ floor, t: 0 });
  d.addSpan(1, 2);
  // Ducking turned off at 1.5 s while the bed sits at the floor.
  const ops = d.cancel(1.5, floor);
  assert.ok(finiteOps(ops));
  assert.deepEqual(ops[0], { type: 'hold', t: 1.5, v: floor });
  assert.equal(ops[1].v, 1);
  assert.ok(Math.abs(ops[1].t - (1.5 + DUCK_RELEASE_S)) < 1e-9);
  assert.equal(d.open, false);
  d.floor = 1;
  assert.deepEqual(d.commit(5), [], 'nothing left to commit');
  assert.deepEqual(d.cancel(3), [], 'already back at unity');
  assert.equal(d.valueAt(3), 1);

  // An attack queued in the future (span not yet sounding) is cancelled too.
  const e = new DuckPlanner({ floor, t: 0 });
  e.addSpan(2, 3);
  const ops2 = e.cancel(1.9);
  assert.ok(finiteOps(ops2));
  assert.equal(ops2[ops2.length - 1].v, 1);
  assert.ok(e.valueAt(2.5) === 1, 'the queued attack no longer applies');
});

test('DuckPlanner: a shallower depth set mid-play never ramps backwards in time', () => {
  const d = new DuckPlanner({ floor: 10 ** (-12 / 20), t: 0 });
  d.addSpan(1, 1.05);
  d.commit(1.06); // release starts at 1.05 from the deep floor
  d.floor = 10 ** (-3 / 20);
  const ops = d.addSpan(1.06, 2); // the gain is still below the new floor here
  assert.ok(finiteOps(ops));
  const hold = ops.find((o) => o.type === 'hold' && o.t === 1.06);
  const ramp = ops[ops.length - 1];
  assert.ok(hold && ramp.t >= hold.t, `ramp at ${ramp.t} after hold at ${hold?.t}`);
});

// ---- export warning ------------------------------------------------------------

test('renderMix: an export with no placements warns that the vocal line is silent', async () => {
  const sr = 8000;
  const bed = { channels: [new Float32Array(sr).fill(0.1)], sampleRate: sr };
  const r = await renderMix({ plan: [], clipOf: () => null, bed, render: async () => new Float32Array(0), vocalOnly: true });
  assert.ok(r.warnings.some((w) => /silent/.test(w)), r.warnings.join('; '));
  assert.equal(r.peak, 0);
  const missing = await renderMix({ plan: [{ key: '1@0', missing: true, syllableId: 'x9', audioStart: 0 }], clipOf: () => null, bed, render: async () => new Float32Array(0), vocalOnly: true });
  assert.ok(missing.warnings.some((w) => /silent/.test(w)), missing.warnings.join('; '));
});

test('renderMix: placements that all render silent warn too; a normal export does not', async () => {
  const sr = 8000;
  const entry = { key: '1@0', clipId: 'c', syllableId: 's1', sliceStart: 0, sliceEnd: 0.1, leadIn: 0.01, bodyOut: 0.1, renderBody: 0.1, audioStart: 0, audioEnd: 0.11, soundEnd: 0.11, truncateAt: null, fadeInMs: 0, fadeOutMs: 0, pitch: { shift: 0, skipped: false }, formantPreserve: true, anchorTime: 0.01 };
  const mono = new Float32Array(sr).fill(0.1);
  const base = { plan: [entry], clipOf: () => ({ mono, buffer: { sampleRate: sr } }), bed: { channels: [new Float32Array(sr)], sampleRate: sr }, vocalOnly: true };
  const silent = await renderMix({ ...base, render: async (job) => new Float32Array(job.leadIn + job.bodyOut) });
  assert.ok(silent.warnings.some((w) => /silent/.test(w)), silent.warnings.join('; '));
  const loud = await renderMix({ ...base, render: async (job) => new Float32Array(job.leadIn + job.bodyOut).fill(0.5) });
  assert.ok(!loud.warnings.some((w) => /silent/.test(w)), loud.warnings.join('; '));
});

// ---- renders in flight across a load ---------------------------------------------

function makeSong() {
  const beats = Array.from({ length: 64 }, (_, i) => ({ t: 0.25 + 0.5 * i, downbeat: i % 4 === 0 }));
  return {
    version: 1, audio: 'song.wav', sample_rate: SR, duration_s: 33, bpm: 120, beats,
    sections: [{ label: 'A', start_beat: 0, end_beat: 32, repeat_of: null }, { label: 'B', start_beat: 32, end_beat: 63, repeat_of: null }],
    key: { tonic: 'C', scale: 'major' }, key_regions: [],
    chords: [{ start_beat: 0, end_beat: 63, root: 'C', quality: 'maj' }],
    melody: [], tuning_cents: 0,
  };
}

function makeClip(amp) {
  const n = Math.round(1.4 * SR);
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) mono[i] = amp * Math.sin((2 * Math.PI * 200 * i) / SR);
  const syl = (k, start, anchor, end, f0) => ({ id: `c1s${k}`, label: `s${k}`, word: k - 1, phrase: 0, kind: 'word', start, anchor, end, f0_hz: f0, f0_confident: true, f0_manual: false, voiced: 0.9, loudness_db: -12, fade_in_ms: 4, fade_out_ms: 5 });
  const json = {
    version: 1, id: 'c1', audio: 'c1.wav', sample_rate: SR, duration_s: 1.4, transcript: 'a b', words: ['a', 'b'], f0_median_hz: 210,
    phrases: [{ index: 0, start: 0.1, end: 1.3 }],
    syllables: [syl(1, 0.1, 0.16, 0.4, 220), syl(2, 0.4, 0.45, 0.7, 233)],
  };
  const buffer = { sampleRate: SR, length: n, numberOfChannels: 1, duration: n / SR, getChannelData: () => mono };
  return { json, buffer, mono };
}

/** FitClient stand-in: shares a pending task by key and caches on completion, like the real one. */
class FakeFit {
  constructor() { this.cache = new Map(); this.pending = new Map(); this.calls = 0; }
  render(job) {
    const key = fitJobKey(job);
    if (this.cache.has(key)) return Promise.resolve(this.cache.get(key));
    let p = this.pending.get(key);
    if (!p) {
      this.calls++;
      p = { job, key };
      p.promise = new Promise((res) => { p.resolve = res; });
      this.pending.set(key, p);
    }
    return p.promise;
  }
  prefetch(job) { const p = this.render(job); p.catch(() => {}); return p; }
  has(job) { return this.cache.has(fitJobKey(job)); }
  clear() { this.cache.clear(); }
  async flush() {
    for (const [k, p] of [...this.pending]) {
      this.pending.delete(k);
      // The "render" is the source's peak, so tests can tell the projects apart.
      let peak = 0;
      for (const v of p.job.samples) peak = Math.max(peak, Math.abs(v));
      const out = new Float32Array(p.job.leadIn + p.job.bodyOut).fill(peak);
      this.cache.set(k, out);
      p.resolve(out);
    }
    for (let i = 0; i < 5; i++) await tick();
  }
}

const fakeBuffer = (samples, sampleRate) => ({ samples, sampleRate, length: Math.max(1, samples.length), duration: samples.length / sampleRate, getChannelData: () => samples });
const events = [{ type: 'place', voice: 1, pos: 0, syllable: 'c1s1' }, { type: 'place', voice: 1, pos: 1, syllable: 'c1s2' }];

function load(state, amp, id) {
  const project = createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  project.events = events.map((e) => ({ ...e }));
  state.load({ folder: { id, name: id }, song: makeSong(), clips: [makeClip(amp)], project, songBuffer: null });
}

test('Renderer: renders in flight at a project load are never installed, kept, or shared with the new project', async () => {
  const state = new AppState();
  load(state, 0.3, 'old');
  const fit = new FakeFit();
  const r = new Renderer(state, fit, { createBuffer: fakeBuffer });
  await tick();
  assert.equal(r.plan.length, 2);
  assert.ok(fit.pending.size >= 2, 'old renders in flight');
  const oldKeys = [...fit.pending.keys()];

  // Same clip id, same slice times, different audio: identical job keys.
  load(state, 0.7, 'new');
  await tick();
  assert.equal(r.plan.length, 2);
  for (const e of r.plan) assert.ok(oldKeys.includes(r.infoFor(e).jobKey), 'the new project shares the old keys');

  await fit.flush(); // the old tasks finish after the load-time clear
  for (const k of oldKeys) assert.ok(!fit.cache.has(k) || fit.cache.get(k)[0] > 0.5, `old render for ${k} evicted`);
  assert.ok(r.stats.stale >= 2, `stale ${r.stats.stale}`);
  await fit.flush(); // the new project's own renders
  await r.whenIdle();
  for (const e of r.plan) {
    const b = r.bufferFor(e);
    assert.ok(b, `${e.key} rendered for the new project`);
    const mid = b.getChannelData(0)[Math.floor(b.length / 2)];
    assert.ok(mid > 0.5, `${e.key} carries the new audio (${mid})`);
  }
  for (const k of oldKeys) assert.ok(fit.cache.get(k)?.[0] > 0.5, 'the cache now holds the new audio');
  r.dispose();
});
