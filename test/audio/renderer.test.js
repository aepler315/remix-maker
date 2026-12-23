import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AppState } from '../../src/ui/state.js';
import { createProject } from '../../src/core/project.js';
import { buildRenderPlan, renderLengths } from '../../src/core/renderPlan.js';
import { BeatGrid } from '../../src/core/grid.js';
import fs from 'node:fs';
import { fitJobKey, loadRubberBand, renderFit } from '../../src/engine/rubberband.js';
import {
  Renderer, fitCapOf, fitJobFor, shapeFor, shapeEntry, expectedLength, predictNext, sourceKeyOf, truncateSampleOf, rawSliceOf, RawCache,
} from '../../src/audio/renderer.js';

const SR = 44100;
const tick = () => new Promise((r) => setImmediate(r));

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

function makeClip() {
  const n = Math.round(1.4 * SR);
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) mono[i] = 0.3 * Math.sin((2 * Math.PI * 200 * i) / SR) * (0.6 + 0.4 * Math.sin(i / 900));
  const syl = (k, start, anchor, end, f0, voiced) => ({ id: `c1s${k}`, label: `s${k}`, word: k - 1, phrase: 0, kind: 'word', start, anchor, end, f0_hz: f0, f0_confident: true, f0_manual: false, voiced, loudness_db: -12, fade_in_ms: 4, fade_out_ms: 5 });
  const json = {
    version: 1, id: 'c1', audio: 'c1.wav', sample_rate: SR, duration_s: 1.4, transcript: 'a b c d', words: ['a', 'b', 'c', 'd'], f0_median_hz: 210,
    phrases: [{ index: 0, start: 0.1, end: 1.3 }],
    syllables: [syl(1, 0.1, 0.16, 0.4, 220, 0.9), syl(2, 0.4, 0.45, 0.7, 233, 0.9), syl(3, 0.7, 0.72, 0.95, null, 0.1), syl(4, 0.95, 1.1, 1.3, 196, 0.8)],
  };
  const buffer = { sampleRate: SR, length: n, numberOfChannels: 1, duration: n / SR, getChannelData: () => mono };
  return { json, buffer, mono };
}

/** AudioBuffer stand-in for Node. */
const fakeBuffer = (samples, sampleRate) => ({ samples, sampleRate, length: Math.max(1, samples.length), duration: samples.length / sampleRate, getChannelData: () => samples });

/** FitClient stand-in: renders complete only when flush() is called. */
class FakeFit {
  constructor() {
    this.cache = new Map();
    this.pending = new Map();
    this.calls = [];
    this.prefetches = [];
    this.poolSize = 3;
  }

  render(job, { priority = 'now' } = {}) {
    const key = fitJobKey(job);
    this.calls.push({ key, priority });
    if (this.cache.has(key)) return Promise.resolve(this.cache.get(key));
    let p = this.pending.get(key);
    if (!p) {
      p = { job, key };
      p.promise = new Promise((res, rej) => { p.resolve = res; p.reject = rej; });
      this.pending.set(key, p);
    }
    return p.promise;
  }

  prefetch(job) {
    this.prefetches.push(fitJobKey(job));
    const pr = this.render(job, { priority: 'ahead' });
    pr.catch(() => {});
    return pr;
  }

  has(job) { return this.cache.has(fitJobKey(job)); }
  clear() { this.cache.clear(); }

  async flush(fail = null) {
    for (const [k, p] of [...this.pending]) {
      this.pending.delete(k);
      if (fail?.(p)) { p.reject(new Error('engine exploded')); continue; }
      const out = new Float32Array(p.job.leadIn + p.job.bodyOut).fill(0.25);
      this.cache.set(k, out);
      p.resolve(out);
    }
    await tick();
  }
}

function openState(events = []) {
  const state = new AppState();
  const clip = makeClip();
  const project = createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  project.defaults.length_mode = 'stretch'; // these tests are about filled slots
  project.events = events;
  state.load({ folder: { id: 't', name: 'T' }, song: makeSong(), clips: [clip], project, songBuffer: null });
  return state;
}

function planOf(events) {
  const project = createProject({ clipIds: ['c1'], clipFiles: ['clip_c1.json'] });
  project.defaults.length_mode = 'stretch'; // these tests are about filled slots
  project.events = events;
  const song = makeSong();
  return { plan: buildRenderPlan({ project, song, clips: [makeClip().json], grid: new BeatGrid(song.beats) }), project, song };
}

// ---- pure helpers -----------------------------------------------------------------

test('fitJobFor: slice copy, renderLengths, shift, formants and the settled sourceKey', () => {
  const { plan } = planOf([
    { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' },
    { type: 'place', voice: 1, pos: 2, syllable: 'c1s2', override: { formant_preserve: false } },
    { type: 'place', voice: 1, pos: 4, syllable: 'c1s3' },
  ]);
  const { mono } = makeClip();
  const slices = new Map();
  const [a, b, unvoiced] = plan;
  const job = fitJobFor(a, mono, SR, 'export', slices);
  const s0 = Math.round(0.1 * SR), s1 = Math.round(0.4 * SR);
  assert.equal(job.samples.length, s1 - s0);
  assert.notEqual(job.samples.buffer, mono.buffer, 'a copy, not a view of the clip');
  assert.deepEqual(job.samples, mono.slice(s0, s1));
  const L = renderLengths(a, SR);
  assert.equal(job.leadIn, L.leadIn);
  assert.equal(job.bodyOut, L.bodyOut);
  assert.equal(L.bodyOut, Math.max(1, Math.round(a.renderBody * SR)), 'body includes the crossfade tail');
  assert.ok(a.renderBody > a.bodyOut, 'the stretched body meets the next syllable with a tail');
  assert.equal(job.semitones, a.pitch.shift);
  assert.equal(job.quality, 'export');
  assert.equal(job.formantPreserve, true);
  assert.equal(job.sourceKey, 'c1s1@0.1-0.4');
  assert.equal(sourceKeyOf(a), job.sourceKey);
  assert.equal(fitJobFor(a, mono, SR, 'preview', slices).samples, job.samples, 'one slice copy per syllable');
  assert.equal(fitJobFor(b, mono, SR).formantPreserve, false);
  assert.equal(fitJobFor(unvoiced, mono, SR).semitones, 0, 'a skipped target shifts by 0');
  assert.equal(fitJobFor({ ...a, missing: true }, mono, SR), null);
  assert.equal(fitJobFor(a, null, SR), null);
});

test('shapeFor / expectedLength: hard-rest cut measured from audioStart', () => {
  const { plan } = planOf([
    { type: 'place', voice: 1, pos: 0, syllable: 'c1s4', override: { length_mode: 'overlap' } },
    { type: 'rest', voice: 1, pos: 0.25, hard: true },
  ]);
  const [e] = plan;
  assert.notEqual(e.truncateAt, null);
  const cut = truncateSampleOf(e, SR);
  assert.equal(cut, Math.round((e.truncateAt - e.audioStart) * SR));
  const { total } = renderLengths(e, SR);
  assert.ok(cut < total);
  assert.equal(expectedLength(e, SR), cut);
  const opts = shapeFor(e, SR);
  assert.equal(opts.truncateAtSample, cut);
  assert.equal(opts.fadeOutMs, 10);
  const shaped = shapeEntry(e, new Float32Array(total).fill(1), SR);
  assert.equal(shaped.length, cut);
  assert.ok(shaped[shaped.length - 1] < 0.2, 'fade-out ends the cut clip');
  assert.ok(shaped[0] < 0.2, 'fade-in starts it');
});

test('predictNext: the next keypress re-stretches the previous syllable as well as adding one', () => {
  const events = [{ type: 'place', voice: 1, pos: 0, syllable: 'c1s1' }, { type: 'place', voice: 2, pos: 0.5, syllable: 'c1s2' }];
  const { plan, project, song } = planOf(events);
  const now = plan.find((e) => e.key === '1@0');
  assert.equal(now.endReason, 'natural');
  const guess = predictNext({ project, song, clips: [makeClip().json], grid: new BeatGrid(song.beats), voice: 1, pos: 1, syllableId: 'c1s2' });
  assert.deepEqual(guess.map((e) => e.key), ['1@0', '1@1'], 'only the active voice is planned');
  const prev = guess[0];
  assert.equal(prev.endReason, 'next');
  assert.notEqual(prev.renderBody, now.renderBody);
  const { mono } = makeClip();
  assert.notEqual(fitJobKey(fitJobFor(prev, mono, SR)), fitJobKey(fitJobFor(now, mono, SR)));
  assert.equal(project.events.length, 2, 'the real project is untouched');
});

test('rawSliceOf / RawCache: natural slice with its own fades, detuned by the shift', () => {
  const { plan } = planOf([{ type: 'place', voice: 1, pos: 0, syllable: 'c1s2' }]);
  const clip = makeClip();
  const raw = rawSliceOf(plan[0], clip);
  assert.equal(raw.samples.length, Math.round(0.7 * SR) - Math.round(0.4 * SR));
  assert.equal(raw.detuneCents, plan[0].pitch.shift * 100);
  assert.ok(Math.abs(raw.samples[0]) < 0.01, 'fade-in from (near) zero');
  const cache = new RawCache(fakeBuffer);
  const a = cache.get(plan[0], clip);
  assert.equal(cache.get(plan[0], clip).buffer, a.buffer, 'cached per slice');
  assert.equal(a.leadIn, plan[0].leadIn);
});

// ---- Renderer -------------------------------------------------------------------------

test('Renderer renders every entry once, installs shaped buffers and emits rendered', async () => {
  const state = openState();
  const fit = new FakeFit();
  const r = new Renderer(state, fit, { createBuffer: fakeBuffer });
  const keys = [];
  r.addEventListener('rendered', (e) => keys.push(e.detail));
  state.act('placeNext');
  state.act('placeNext');
  state.act('rest');
  state.act('placeNext');
  await tick();
  const plan = state.plan;
  assert.equal(plan.length, 3);
  for (const e of plan) assert.equal(r.bufferFor(e), null, 'nothing before the engine answers');
  await fit.flush();
  for (const e of plan) {
    const b = r.bufferFor(e);
    assert.ok(b, e.key);
    assert.equal(b.length, expectedLength(e, SR), `${e.key} length`);
    assert.equal(b.sampleRate, SR);
  }
  assert.deepEqual(keys.sort(), plan.map((e) => e.key).sort());
  assert.ok(r.idle);
  const nowCalls = fit.calls.filter((c) => c.priority === 'now');
  assert.equal(new Set(nowCalls.map((c) => c.key)).size, nowCalls.length, 'no job requested twice at now');
  r.dispose();
});

test('Renderer re-renders only changed entries, renders the next keypress ahead, and undo needs no render', async () => {
  const state = openState();
  const fit = new FakeFit();
  const r = new Renderer(state, fit, { createBuffer: fakeBuffer });
  state.act('placeNext');
  await tick();
  await fit.flush();
  // The guess for the next Space: pointer syllable at the cursor + the previous body re-stretched.
  await fit.flush();
  assert.ok(fit.prefetches.length >= 2, `render-ahead prefetched ${fit.prefetches.length}`);
  const requested = r.stats.requested;
  const before = fit.calls.length;
  state.act('placeNext');
  await tick();
  const plan = state.plan;
  for (const e of plan) assert.ok(r.bufferFor(e), `${e.key} ready straight after the keypress`);
  assert.equal(r.stats.requested, requested, 'the keypress needed no new render');
  assert.ok(fit.calls.slice(before).every((c) => c.priority === 'ahead'), 'only new render-ahead work was queued');
  await fit.flush();
  const req = r.stats.requested;
  state.act('undo');
  await tick();
  assert.equal(state.plan.length, 1);
  for (const e of state.plan) assert.ok(r.bufferFor(e), `${e.key} back after undo`);
  assert.equal(r.stats.requested, req, 'undo needed no render');
  r.dispose();
});

test('Renderer drops a render that arrives for an entry that has since changed', async () => {
  const state = openState();
  const fit = new FakeFit();
  const r = new Renderer(state, fit, { createBuffer: fakeBuffer });
  state.act('placeNext');
  await tick();
  const oldKey = r.infoFor(state.plan[0]).jobKey;
  // The entry changes (Manual +3 st) before its render comes back.
  state.edit('pitch', (p) => { p.events[0].override = { pitch_mode: 'manual', semitones: 3 }; });
  await tick();
  const entry = state.plan[0];
  assert.notEqual(r.infoFor(entry).jobKey, oldKey);
  await fit.flush();
  const b = r.bufferFor(entry);
  assert.ok(b, 'its own render installs');
  assert.ok(r.stats.stale >= 1, 'the old one was stale');
  assert.equal(r.infoFor(entry).job.semitones, 3);
  r.dispose();
});

test('Renderer: a failed render warns and leaves the entry on the raw preview', async () => {
  const state = openState();
  const fit = new FakeFit();
  const r = new Renderer(state, fit, { createBuffer: fakeBuffer });
  const warn = console.warn;
  const warnings = [];
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    state.act('placeNext');
    await tick();
    await fit.flush(() => true);
    await tick();
  } finally {
    console.warn = warn;
  }
  const e = state.plan[0];
  assert.equal(r.bufferFor(e), null);
  assert.equal(r.stats.failed, 1);
  assert.ok(warnings.some((w) => w.includes('engine exploded')));
  assert.ok(r.rawFor(e).buffer.length > 0, 'raw preview still available');
  await r.whenIdle();
  r.dispose();
});

test('Renderer.ensure resolves with buffers; loading another project clears the caches', async () => {
  const state = openState([{ type: 'place', voice: 1, pos: 0, syllable: 'c1s1' }, { type: 'place', voice: 1, pos: 1, syllable: 'c1s2' }]);
  const fit = new FakeFit();
  const r = new Renderer(state, fit, { createBuffer: fakeBuffer });
  await tick();
  const p = r.ensure(state.plan, 'now');
  await fit.flush();
  const bufs = await p;
  assert.equal(bufs.length, 2);
  assert.ok(bufs.every(Boolean));
  assert.ok(fit.cache.size > 0);
  state.load({ folder: { id: 'u', name: 'U' }, song: makeSong(), clips: [makeClip()], project: createProject({ clipIds: ['c1'], clipFiles: ['clip_c1.json'] }), songBuffer: null });
  assert.equal(fit.cache.size, 0, 'same ids and slice times may be different audio in another project');
  await tick();
  assert.equal(r.plan.length, 0);
  r.dispose();
});

const WASM = new URL('../../vendor/rubberband-wasm/rubberband.wasm', import.meta.url);

test('fitCapOf predicts renderFit lastRender.capped (ratio cap, pitch-scaled cap, identity, ordinary stretch)', { skip: !fs.existsSync(WASM) && 'wasm missing' }, async () => {
  const rb = await loadRubberBand(new Uint8Array(fs.readFileSync(WASM)));
  const src = Float32Array.from({ length: 2400 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 180 * i) / SR));
  const job = (n, leadIn, bodyOut, semitones = 0) => ({ samples: src.slice(0, n), sampleRate: SR, leadIn, bodyOut, semitones, formantPreserve: true, quality: 'preview', sourceKey: `t${n}` });
  const cases = [
    ['identity', job(2000, 0, 2000), false],
    ['3x stretch', job(2000, 300, 1700 * 3), false],
    ['600x a 200-sample body', job(300, 100, 200 * 600), true],
    ['400x at +12 st (limit 250x)', job(250, 100, 150 * 400, 12), true],
    ['40x at +12 st', job(250, 100, 150 * 40, 12), false],
    ['200x at +12 st: past the output budget (the tail extension counts)', job(250, 100, 150 * 200, 12), true],
    ['shift only', job(1500, 200, 1300, -5), false],
  ];
  for (const [label, j, want] of cases) {
    const pred = fitCapOf(j);
    const out = renderFit(rb, j);
    assert.equal(out.length, j.leadIn + j.bodyOut, label);
    const actual = rb.lastRender ? rb.lastRender.capped : false;
    assert.equal(pred.capped, actual, `${label}: predicted ${pred.capped}, engine ${actual}`);
    assert.equal(pred.capped, want, label);
    if (rb.lastRender) assert.equal(pred.segOut, rb.lastRender.segOut, `${label}: segOut`);
    if (pred.capped) {
      // Past the audible part the render is silence.
      let tail = 0;
      for (let i = pred.audibleSamples; i < out.length; i++) tail = Math.max(tail, Math.abs(out[i]));
      assert.equal(tail, 0, `${label}: silent after ${pred.audibleSamples}`);
    }
  }
  assert.equal(fitCapOf(null), null);
});

test('Renderer.cappedFor / cappedEntries: ordinary entries are not capped; a slot past the engine cap is', async () => {
  const state = openState();
  const fit = new FakeFit();
  const r = new Renderer(state, fit, { createBuffer: fakeBuffer });
  state.act('placeNext');
  state.act('placeNext');
  await tick();
  const plan = state.plan;
  for (const e of plan) {
    const c = r.cappedFor(e);
    assert.ok(c && c.capped === false, `${e.key}: ${JSON.stringify(c)}`);
    assert.ok(Math.abs(c.audibleSec - c.wantSec) < 1e-9);
  }
  assert.deepEqual(r.cappedEntries(), []);
  // The same syllable held for a minute: past MAX_ENGINE_SECONDS of output.
  const long = { ...plan[0], renderBody: 70, bodyOut: 70 };
  const c = r.cappedFor(long);
  assert.equal(c.capped, true);
  assert.ok(c.audibleSec < c.wantSec && c.audibleSec > 0, JSON.stringify(c));
  assert.equal(r.cappedFor({ ...plan[0], missing: true, sliceStart: null }), null);
  r.dispose();
});

test('fitCapOf uses the engine\'s own segment arithmetic (no mirrored engine constants in renderer.js)', () => {
  const src = fs.readFileSync(new URL('../../src/audio/renderer.js', import.meta.url), 'utf8');
  assert.ok(!/const\s+(TAIL_GUARD|MIN_ENGINE_BODY)\b/.test(src), 'no private copies of TAIL_GUARD / MIN_ENGINE_BODY');
  assert.ok(/import\s*\{[^}]*\bfitSegmentOf\b[^}]*\}\s*from\s*'\.\.\/engine\/rubberband\.js'/.test(src), 'imports fitSegmentOf');
});
