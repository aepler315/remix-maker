// e2e for the audio services (renderer, preview, transport, exporter) in real
// Chrome on port 8146. Run: node tools/e2e/audio.mjs
//
// What it checks (docs/UI.md "Services" and "Export"):
// - the services are wired (app.js turns an import failure into a warning, so
//   a broken module would otherwise pass silently);
// - after a batch of placements the renderer fits every entry, and each
//   bufferFor length equals renderLengths (or the hard-rest cut);
// - render-ahead: a Place keypress finds its own and its predecessor's fitted
//   buffers already rendered;
// - audition starts at the next render quantum, with the fitted buffer when
//   ready and the raw detuned slice when not;
// - the transport clock advances at real-time rate and stops; every scheduled
//   source starts at the plan's audioStart (the scheduler is traced); a raw
//   preview swapped for its fitted render never plays twice; loop passes;
// - vocal-only and mix WAV exports: length, lead-in padding, sound at every
//   audioStart, peak <= -1 dBFS, and the vocal-only file against a Node render
//   of the same plan (renderFit + shapeClip + mixdown);
// - turning ducking off mid-play releases the bed (it used to stay ducked);
// - the preview master is limited like the export (a loud bed plus a +6 dB
//   vocal used to clip the preview while the export stayed at -1 dBFS);
// - the project zip holds every folder file;
// - no console errors.
import fs from 'node:fs';
import path from 'node:path';
import { openFixtureProject, checker, OUT, ROOT } from './lib.mjs';
import { decodeWav, encodeWav } from '../../src/audio/wav.js';
import { mixdown } from '../../src/audio/mixdown.js';
import { loadRubberBand, renderFit } from '../../src/engine/rubberband.js';
import { buildRenderPlan, renderLengths } from '../../src/core/renderPlan.js';
import { BeatGrid } from '../../src/core/grid.js';
import { parseProject } from '../../src/core/project.js';
import { fitJobFor, shapeEntry } from '../../src/audio/renderer.js';

// E2E_PORT lets a fixer run this beside the main track run without a port clash.
const PORT = +process.env.E2E_PORT || 8146;
const CEIL = 10 ** (-1 / 20);
const LSB24 = 2 ** -23;
const c = checker('audio e2e');
const fx = (f) => path.join(ROOT, 'fixtures', f);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = {};

let t;
try {
  t = await openFixtureProject({ screen: null, port: PORT, viewport: { width: 1366, height: 768 } });
  const { page } = t;

  // ---- services --------------------------------------------------------------
  const svc = await t.app(({ state }) => {
    const s = state.services;
    return { fit: !!s.fit, preview: !!s.preview, renderer: !!s.renderer, transport: !!s.transport, pool: s.fit?.poolSize, ready: !!s.fit };
  });
  c.ok(svc.fit && svc.preview && svc.renderer && svc.transport, `services wired: ${JSON.stringify(svc)}`);
  await t.app(async ({ state }) => { await state.services.fit.ready; state.services.preview.tracing = true; });

  // ---- a batch of placements, then wait for the renderer ----------------------
  const batch = await t.app(async ({ state }) => {
    state.setMix({ duck_db: 6 });
    const t0 = performance.now();
    state.act('setCursor', -0.25); // c1s1's 0.17 s lead-in starts before the song: export pads
    for (let i = 0; i < 4; i++) state.act('placeNext'); // c1s1..c1s4 at -0.25, 0.75, 1.75, 2.75
    state.act('rest'); // soft rest at 3.75 ends c1s4's stretch
    for (let i = 0; i < 3; i++) state.act('placeNext'); // c1s5..c1s7 at 4.75, 5.75, 6.75
    state.act('placeNext', { opposite: true }); // c1s8 overlap at 7.75
    state.act('setCursor', 8.25);
    state.act('rest', { hard: true }); // hard rest inside c1s8: truncateAt
    state.act('setCursor', 9);
    state.act('placeNext'); // wraps to c1s1
    state.act('repeat');
    state.act('placeNext');
    state.act('setVoice', 2);
    state.act('setCursor', 1.5);
    state.act('placeNext'); // a second voice layered over voice 1
    state.act('placeNext');
    // A longer run in later sections, for throughput.
    state.act('setVoice', 1);
    state.act('setCursor', 20);
    for (let i = 0; i < 16; i++) state.act('placeNext');
    const plan = state.plan;
    const r = state.services.renderer;
    await r.whenIdle();
    const ms = performance.now() - t0;
    return { entries: plan.length, ms, stats: { ...r.stats } };
  });
  report.initialRender = { entries: batch.entries, ms: +batch.ms.toFixed(1), entriesPerSec: +(batch.entries / (batch.ms / 1000)).toFixed(1), stats: batch.stats };
  c.ok(batch.entries >= 25, `placed ${batch.entries} entries`);
  c.eq(batch.stats.failed, 0, 'no failed renders');

  // ---- buffer lengths ----------------------------------------------------------
  const lens = await t.app(async ({ state }) => {
    const { renderLengths } = await import('/src/core/renderPlan.js');
    const { expectedLength } = await import('/src/audio/renderer.js');
    const r = state.services.renderer;
    return state.plan.map((e) => {
      const b = r.bufferFor(e);
      const sr = state.clipById(e.clipId).buffer.sampleRate;
      let peak = 0;
      if (b) { const d = b.getChannelData(0); for (let i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i])); }
      return { key: e.key, has: !!b, len: b?.length ?? null, sr: b?.sampleRate ?? null, clipSr: sr, total: renderLengths(e, sr).total, expected: expectedLength(e, sr), truncateAt: e.truncateAt, endReason: e.endReason, lengthMode: e.lengthMode, peak, audioStart: e.audioStart };
    });
  });
  for (const l of lens) {
    c.ok(l.has, `${l.key}: fitted buffer ready`);
    if (!l.has) continue;
    c.eq(l.len, l.expected, `${l.key}: buffer length (renderLengths total ${l.total}${l.truncateAt != null ? ', cut by hard rest' : ''})`);
    c.eq(l.sr, l.clipSr, `${l.key}: buffer rate`);
    c.ok(l.peak > 1e-3, `${l.key}: buffer has sound (peak ${l.peak.toFixed(4)})`);
    if (l.truncateAt == null) c.eq(l.len, l.total, `${l.key}: equals renderLengths total`);
  }
  const truncated = lens.filter((l) => l.truncateAt != null);
  c.ok(truncated.length >= 1 && truncated.every((l) => l.len < l.total), `hard rest truncates (${truncated.map((l) => `${l.key} ${l.len}/${l.total}`).join(', ')})`);
  c.ok(lens.some((l) => l.audioStart < 0), 'a lead-in starts before the song');

  // ---- render ahead: does a keypress find its fitted buffers? -------------------
  const ahead = await t.app(async ({ state }) => {
    const fit = state.services.fit;
    const r = state.services.renderer;
    const drain = async () => { for (let i = 0; i < 400 && (fit._tasks.size || r._inflight.size); i++) await new Promise((res) => setTimeout(res, 10)); };
    const out = [];
    state.act('setCursor', 40);
    for (let k = 0; k < 6; k++) {
      await r.whenIdle();
      await drain();
      const before = r.stats.requested;
      const change = state.act('placeNext');
      const ev = change.added[0];
      await Promise.resolve(); // let the renderer's microtask sync run
      await Promise.resolve();
      const plan = state.plan;
      const entry = plan.find((e) => e.key === `${ev.voice}@${ev.pos}`);
      const prev = plan.filter((e) => e.voice === ev.voice && e.pos < ev.pos).pop();
      out.push({ key: entry.key, self: !!r.bufferFor(entry), prev: prev ? !!r.bufferFor(prev) : null, newRequests: r.stats.requested - before });
    }
    await r.whenIdle();
    await drain();
    return { out, prefetched: r.stats.prefetched };
  });
  const hits = ahead.out.filter((o) => o.self && o.prev !== false).length;
  report.renderAhead = { presses: ahead.out.length, bothReady: hits, detail: ahead.out, prefetched: ahead.prefetched };
  c.ok(hits >= ahead.out.length - 1, `render-ahead: ${hits}/${ahead.out.length} keypresses found both fitted buffers ready`);

  // ---- audition ------------------------------------------------------------------
  const aud = await t.app(async ({ state }) => {
    const tr = state.services.transport;
    const pv = state.services.preview;
    const ctx = pv.ctx;
    await ctx.resume();
    const tap = pv.tap();
    const buf = new Float32Array(tap.fftSize);
    const quietUntil = async () => { for (let i = 0; i < 200; i++) { tap.getFloatTimeDomainData(buf); if (buf.every((v) => Math.abs(v) < 1e-6)) return true; await new Promise((r) => setTimeout(r, 10)); } return false; };
    const listen = async (calledAt) => {
      const p0 = performance.now();
      while (performance.now() - p0 < 500) {
        tap.getFloatTimeDomainData(buf);
        let i = 0;
        while (i < buf.length && Math.abs(buf[i]) < 1e-4) i++;
        if (i < buf.length) {
          // The analyser holds the last fftSize frames up to its own current time.
          const frameT = ctx.currentTime - (buf.length - i) / ctx.sampleRate;
          return { ctxDelay: frameT - calledAt, wallMs: performance.now() - p0 };
        }
        await new Promise((r) => setTimeout(r, 0));
      }
      return null;
    };
    const res = {};
    const entry = state.plan.find((e) => e.key === '1@0.75');
    await quietUntil();
    const a = tr.audition(entry);
    res.fit = { kind: a?.kind, calledAt: a?.calledAt, when: a?.when, heard: await listen(a.calledAt) };
    // A brand new placement auditioned in the same task: no render can exist yet.
    await new Promise((r) => setTimeout(r, 900));
    await quietUntil();
    const change = state.edit('e2e raw', (p) => {
      p.events.push({ type: 'place', voice: 4, pos: 60, syllable: 'c1s5', override: { pitch_mode: 'manual', semitones: 3.37 } });
      p.events.sort((x, y) => x.pos - y.pos || x.voice - y.voice);
    });
    const ev = state.project.events.find((e) => e.voice === 4 && e.pos === 60);
    const b = tr.audition(ev);
    res.raw = { kind: b?.kind, calledAt: b?.calledAt, when: b?.when, heard: await listen(b.calledAt), detune: b?.detuneCents };
    res.quantum = 128 / ctx.sampleRate;
    res.baseLatency = ctx.baseLatency;
    res.sampleRate = ctx.sampleRate;
    res.limiter = await pv.measured;
    // Level: a quiet sine through the vocal bus must reach the master at the
    // vocal gain alone (limiter make-up trimmed out), as in the export.
    await new Promise((r) => setTimeout(r, 400));
    await quietUntil();
    const sr = ctx.sampleRate;
    const sine = new Float32Array(Math.round(0.6 * sr));
    for (let i = 0; i < sine.length; i++) sine[i] = 0.1 * Math.sin((2 * Math.PI * 441 * i) / sr);
    tr.preview.audition({ samples: sine, sampleRate: sr });
    await new Promise((r) => setTimeout(r, 300));
    tap.getFloatTimeDomainData(buf);
    let sq = 0;
    for (const v of buf) sq += v * v;
    res.level = { rms: Math.sqrt(sq / buf.length), expected: (0.1 / Math.SQRT2) * 10 ** ((state.project.mix?.vocal_gain_db || 0) / 20), vocalGainDb: state.project.mix?.vocal_gain_db || 0 };
    await state.services.renderer.whenIdle();
    return res;
  });
  report.audition = aud;
  c.eq(aud.fit.kind, 'fit', 'audition of a rendered entry plays the fitted buffer');
  c.eq(aud.raw.kind, 'raw', 'audition before any render plays the raw slice');
  c.ok(Math.abs(aud.raw.detune - 337) < 1e-6, `raw audition detuned by the target shift (${aud.raw.detune} cents)`);
  {
    const { rms, expected } = aud.level;
    const db = 20 * Math.log10(rms / expected);
    aud.level.errorDb = db;
    c.ok(Math.abs(db) < 0.05, `preview vocal level = vocal gain (${db.toFixed(3)} dB off; limiter make-up measured ${aud.limiter.makeup.toFixed(4)})`);
  }
  for (const k of ['fit', 'raw']) {
    const a = aud[k];
    c.ok(a.when <= a.calledAt + aud.quantum, `${k} audition starts at the next render quantum (when − called = ${((a.when - a.calledAt) * 1000).toFixed(2)} ms)`);
    // Two limiter delays: the vocal bus and the master (the tap sits after both).
    c.ok(a.heard && a.heard.ctxDelay <= aud.baseLatency + 2 * aud.limiter.latency + aud.quantum + 0.003,
      `${k} audition heard ${a.heard ? (a.heard.ctxDelay * 1000).toFixed(2) : '–'} ms after the call (one callback ${(aud.baseLatency * 1000).toFixed(1)} ms + 2 limiters ${(2 * aud.limiter.latency * 1000).toFixed(2)} ms)`);
  }

  // ---- transport: real-time clock, scheduled starts, stop -------------------------
  const play1 = await t.app(async ({ state }) => {
    const tr = state.services.transport;
    const pv = state.services.preview;
    pv.trace.length = 0;
    const ticks = [];
    const onTick = (e) => ticks.push(e.detail.pos);
    tr.addEventListener('tick', onTick);
    const info = tr.play({ from: 0 });
    const samples = [];
    const p0 = performance.now();
    while (performance.now() - p0 < 9300) {
      await new Promise((r) => setTimeout(r, 100));
      samples.push([performance.now(), tr.position()]);
    }
    tr.stop();
    tr.removeEventListener('tick', onTick);
    const stoppedAt = tr.position();
    await new Promise((r) => setTimeout(r, 300));
    const plan = state.plan.map((e) => ({ key: e.key, audioStart: e.audioStart, soundEnd: e.soundEnd }));
    return { info, samples, stopped: { playing: tr.playing, pos: stoppedAt, later: tr.position() }, trace: pv.trace.slice(), plan, ticks: ticks.length, latency: pv.vocalLatency };
  });
  const s0 = play1.samples[2];
  const s1 = play1.samples[play1.samples.length - 1];
  const rate = (s1[1] - s0[1]) / ((s1[0] - s0[0]) / 1000);
  report.transport = { from: play1.info.from, t0: play1.info.t0, rate: +rate.toFixed(4), ticks: play1.ticks, scheduled: play1.trace.length };
  c.ok(Math.abs(rate - 1) < 0.02, `position advances at real-time rate (${rate.toFixed(4)})`);
  c.ok(play1.info.from < 0 && Math.abs(play1.info.from - Math.min(...play1.plan.map((p) => p.audioStart))) < 1e-9, `play from 0 starts at the earliest lead-in (${play1.info.from.toFixed(4)} s)`);
  c.ok(!play1.stopped.playing && play1.stopped.pos === play1.stopped.later, 'transport stops and holds its position');
  c.ok(play1.ticks > 100, `tick events while playing (${play1.ticks})`);
  {
    const played = play1.plan.filter((p) => p.audioStart < s1[1] - 0.2 && p.audioStart >= play1.info.from);
    let worst = 0;
    let n = 0;
    for (const p of played) {
      const recs = play1.trace.filter((r) => r.key === p.key && r.pass === 0);
      c.eq(recs.length, 1, `${p.key}: scheduled once`);
      const r = recs[0];
      if (!r) continue;
      c.eq(r.kind, 'fit', `${p.key}: scheduled the fitted buffer`);
      c.eq(r.songStart, p.audioStart, `${p.key}: scheduled at the plan's audioStart`);
      const expectWhen = play1.info.t0 + (p.audioStart - play1.info.from) - r.latency;
      worst = Math.max(worst, Math.abs(r.when - expectWhen));
      c.ok(r.late === 0 && r.offset === 0, `${p.key}: started on time with no offset`);
      n++;
    }
    report.transport.checkedStarts = n;
    report.transport.worstStartErrorSec = worst;
    c.ok(n >= 12 && worst < 1e-9, `${n} sources start at t0 + (audioStart − from) − limiter delay (worst error ${worst.toExponential(2)} s)`);
  }

  // ---- ducking turned off mid-play releases the bed ------------------------------
  const duckOff = await t.app(async ({ state }) => {
    const tr = state.services.transport;
    const pv = state.services.preview;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    state.setMix({ duck_db: 9 });
    const plan = state.plan.filter((e) => !e.missing && e.audioStart >= 0);
    const e0 = plan[0];
    const gain = () => pv._session?.duckGain.gain.value;
    tr.play({ from: e0.audioStart - 0.3 });
    for (let i = 0; i < 300 && tr.position() < e0.anchorTime + 0.05; i++) await sleep(10);
    const inside = gain();
    state.setMix({ duck_db: 0 });
    // Still inside the sung stretch: the release (≤ 120 ms) must not wait for the span's end.
    await sleep(250);
    const after = gain();
    const posAfter = tr.position();
    await sleep(600);
    const later = gain();
    tr.stop();
    state.setMix({ duck_db: 6 });
    return { inside, after, later, posAfter, first: e0.key, lastEnd: Math.max(...plan.map((e) => e.soundEnd)) };
  });
  report.duckOff = duckOff;
  c.ok(duckOff.inside < 0.5, `bed ducked inside the first syllable at 9 dB (gain ${duckOff.inside?.toFixed(4)})`);
  c.ok(duckOff.after > 0.999 && duckOff.later > 0.999 && duckOff.posAfter < duckOff.lastEnd,
    `duck set to 0 mid-play releases the bed within 250 ms (gain ${duckOff.after?.toFixed(4)} at ${duckOff.posAfter?.toFixed(3)} s, ${duckOff.later?.toFixed(4)} later)`);

  // ---- loop, metronome, and a raw → fitted swap while playing ---------------------
  const play2 = await t.app(async ({ state }) => {
    const tr = state.services.transport;
    const pv = state.services.preview;
    const g = state.grid;
    pv.trace.length = 0;
    const a = g.timeAt(1.75), b = g.timeAt(3.75);
    const info = tr.play({ from: a, to: b, loop: true, metronome: true });
    // One full pass, then the whole of pass 1 scheduled (it runs 150 ms ahead).
    await new Promise((r) => setTimeout(r, (b - a) * 2000 + 200));
    tr.stop();
    const loopTrace = pv.trace.slice();
    const plan = state.plan.filter((e) => e.anchorTime >= a && e.anchorTime < b).map((e) => ({ key: e.key, audioStart: e.audioStart, anchorTime: e.anchorTime }));

    // Swap: a fresh placement (no render yet) played right away.
    pv.trace.length = 0;
    state.edit('e2e swap', (p) => {
      p.events.push({ type: 'place', voice: 5, pos: 70, syllable: 'c1s3', override: { pitch_mode: 'manual', semitones: -2.41 } });
      p.events.sort((x, y) => x.pos - y.pos || x.voice - y.voice);
    });
    const entry = state.plan.find((e) => e.key === '5@70');
    const fittedAtPlay = !!state.services.renderer.bufferFor(entry);
    // 50 ms ahead: the raw item falls in the very first scheduling window.
    const info2 = tr.play({ from: entry.audioStart - 0.05 });
    await new Promise((r) => setTimeout(r, 900));
    tr.stop();
    const swapTrace = pv.trace.filter((r) => r.key === '5@70');

    // Swap while sounding: hold this placement's render back until its raw
    // source has started, then let it land. The raw must play on alone.
    pv.trace.length = 0;
    const fit = state.services.fit;
    const render = fit.render;
    let release;
    const gate = new Promise((r) => { release = r; });
    fit.render = (job, o) => gate.then(() => render.call(fit, job, o));
    let sounding = null;
    try {
      state.edit('e2e swap sounding', (p) => {
        p.events.push({ type: 'place', voice: 5, pos: 74, syllable: 'c1s4', override: { pitch_mode: 'manual', semitones: 1.7 } });
        p.events.sort((x, y) => x.pos - y.pos || x.voice - y.voice);
      });
      const e2 = state.plan.find((e) => e.key === '5@74');
      const ctx = pv.ctx;
      let landedAt = null;
      const onRendered = (ev) => { if (ev.detail === '5@74' && landedAt == null) landedAt = ctx.currentTime; };
      state.services.renderer.addEventListener('rendered', onRendered);
      tr.play({ from: e2.audioStart - 0.05 });
      let rec = null;
      for (let i = 0; i < 100 && !(rec && ctx.currentTime > rec.when + 0.02); i++) {
        rec = pv.trace.find((r) => r.key === '5@74');
        await new Promise((r) => setTimeout(r, 10));
      }
      release();
      for (let i = 0; i < 100 && landedAt == null; i++) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 300));
      tr.stop();
      state.services.renderer.removeEventListener('rendered', onRendered);
      const dur = rec ? rec.length / rec.sampleRate / rec.rate : 0;
      sounding = { rawWhen: rec?.when, rawEnd: rec ? rec.when + dur : null, landedAt, stillSounding: rec != null && landedAt != null && landedAt > rec.when && landedAt < rec.when + dur, fitted: !!state.services.renderer.bufferFor(e2), trace: pv.trace.filter((r) => r.key === '5@74').map((r) => ({ kind: r.kind, pass: r.pass, cancelled: !!r.cancelled })) };
    } finally {
      fit.render = render;
      release();
    }
    return { info, loopTrace, plan, a, b, fittedAtPlay, swapTrace, sounding, info2, latency: pv.vocalLatency };
  });
  {
    const { t0, from } = play2.info;
    const pass1 = t0 + (play2.b - from);
    report.loop = { a: play2.a, b: play2.b, from, preRoll: play2.a - from, entries: play2.plan.length, scheduled: play2.loopTrace.length };
    c.ok(play2.plan.length >= 3, `loop region holds ${play2.plan.length} entries`);
    c.ok(from <= play2.a && from === Math.min(play2.a, ...play2.plan.map((p) => p.audioStart)), `loop pass 0 pre-rolls to the first lead-in (${(play2.a - from).toFixed(4)} s)`);
    for (const p of play2.plan) {
      for (const [pass, base] of [[0, t0 + (p.audioStart - from)], [1, pass1 + (p.audioStart - play2.a)]]) {
        const recs = play2.loopTrace.filter((x) => x.key === p.key && x.pass === pass);
        c.eq(recs.length, 1, `${p.key}: scheduled once on loop pass ${pass}`);
        const r = recs[0];
        if (!r) continue;
        const err = r.when - (base - r.latency);
        c.ok(Math.abs(err) < 1e-9 && r.offset === 0, `${p.key}: pass ${pass} starts whole at its audioStart (err ${err.toExponential(2)}, offset ${r.offset})`);
      }
    }
    const live = play2.swapTrace.filter((r) => !r.cancelled);
    report.swap = { fittedAtPlay: play2.fittedAtPlay, records: play2.swapTrace.map((r) => ({ kind: r.kind, cancelled: !!r.cancelled, songStart: r.songStart })), sounding: play2.sounding };
    c.ok(!play2.fittedAtPlay, 'swap test starts with no fitted render');
    c.ok(play2.swapTrace[0]?.kind === 'raw', 'raw preview was scheduled first');
    c.ok(live.length === 1 && live[0].kind === 'fit' && play2.swapTrace.every((r) => r.pass === 0),
      `swap before the raw starts: one live source, the fitted one (live ${JSON.stringify(live.map((r) => r.kind))})`);
    const sd = play2.sounding;
    const sLive = sd.trace.filter((r) => !r.cancelled);
    c.ok(sd.stillSounding, `render landed while the raw source was sounding (raw ${sd.rawWhen?.toFixed(3)}–${sd.rawEnd?.toFixed(3)}, landed ${sd.landedAt?.toFixed(3)})`);
    c.ok(sd.fitted, 'the held-back render did land');
    c.ok(sLive.length === 1 && sLive[0].kind === 'raw' && sd.trace.length === 1,
      `swap while sounding: the raw plays on alone, nothing doubled (${JSON.stringify(sd.trace)})`);
  }

  // ---- export: vocal-only and mix --------------------------------------------------
  const ex = await t.app(async ({ state }) => {
    const { exportMix } = await import('/src/audio/exporter.js');
    const progress = [];
    const t0 = performance.now();
    const vocal = await exportMix(state, { vocalOnly: true, onProgress: (p) => progress.push(p.phase) });
    const vocalMs = performance.now() - t0;
    const t1 = performance.now();
    const mix = await exportMix(state);
    const mixMs = performance.now() - t1;
    window.__e2eBlobs = { vocal, mix };
    const pick = (b) => ({ size: b.size, peak: b.peak, peakDb: b.peakDb, offsetSec: b.offsetSec, sampleRate: b.sampleRate, frames: b.frames, warnings: b.warnings, stats: b.stats });
    return {
      vocal: pick(vocal), mix: pick(mix), vocalMs, mixMs, phases: [...new Set(progress)],
      songLength: state.songBuffer.length, songRate: state.songBuffer.sampleRate,
      project: JSON.parse(JSON.stringify(state.project)),
      plan: state.plan.map((e) => ({ key: e.key, audioStart: e.audioStart, soundEnd: e.soundEnd, missing: e.missing })),
      mixSettings: { ...state.project.mix },
    };
  });
  report.export = {
    vocal: { ms: +ex.vocalMs.toFixed(0), peakDb: +ex.vocal.peakDb.toFixed(3), offsetSec: ex.vocal.offsetSec, frames: ex.vocal.frames, stats: ex.vocal.stats, warnings: ex.vocal.warnings },
    mix: { ms: +ex.mixMs.toFixed(0), peakDb: +ex.mix.peakDb.toFixed(3), offsetSec: ex.mix.offsetSec, frames: ex.mix.frames, stats: ex.mix.stats, warnings: ex.mix.warnings },
  };
  c.eq(ex.phases, ['render', 'mix', 'encode', 'done'], 'export progress phases');

  const save = async (which) => {
    const file = path.join(OUT, `audio-${which}.wav`);
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      page.evaluate((w) => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(window.__e2eBlobs[w]);
        a.download = `${w}.wav`;
        document.body.append(a);
        a.click();
        a.remove();
      }, which),
    ]);
    await dl.saveAs(file);
    return file;
  };
  const vocalFile = await save('vocal');
  const mixFile = await save('mix');
  await page.evaluate(() => { delete window.__e2eBlobs; });

  const sr = ex.songRate;
  const earliest = Math.min(0, ...ex.plan.filter((p) => !p.missing).map((p) => p.audioStart));
  const pad = earliest < 0 ? Math.ceil(-earliest * sr - 1e-6) : 0;
  const vocalBytes = fs.readFileSync(vocalFile);
  const vocalWav = decodeWav(vocalBytes);
  const mixWav = decodeWav(fs.readFileSync(mixFile));
  for (const [name, w, meta] of [['vocal', vocalWav, ex.vocal], ['mix', mixWav, ex.mix]]) {
    c.eq(w.sampleRate, sr, `${name}: sample rate`);
    c.eq(w.bitDepth, 24, `${name}: 24-bit`);
    c.eq(w.channels.length, 2, `${name}: stereo`);
    c.eq(w.frames, ex.songLength + pad, `${name}: length = song + lead-in padding`);
    c.ok(pad > 0 && Math.abs(meta.offsetSec - pad / sr) < 1e-12, `${name}: offsetSec ${meta.offsetSec} = ${pad} samples of padding`);
    let peak = 0;
    for (const ch of w.channels) for (let i = 0; i < ch.length; i++) { const a = Math.abs(ch[i]); if (a > peak) peak = a; }
    c.ok(peak <= CEIL + LSB24, `${name}: decoded peak ${(20 * Math.log10(peak)).toFixed(3)} dBFS <= -1 dBFS`);
    c.ok(meta.peak <= CEIL + 1e-6, `${name}: reported peak ${meta.peakDb.toFixed(3)} dBFS`);
  }
  // Sound at every entry's audioStart in the vocal line.
  {
    const L = vocalWav.channels[0];
    let quiet = 0;
    for (const p of ex.plan) {
      if (p.missing) continue;
      const i0 = Math.round(p.audioStart * sr) + pad;
      const i1 = Math.min(L.length, i0 + Math.round(Math.min(0.06, p.soundEnd - p.audioStart) * sr));
      let pk = 0;
      for (let i = i0; i < i1; i++) pk = Math.max(pk, Math.abs(L[i]));
      if (pk < 1e-3) { quiet++; console.log(`  quiet at ${p.key} audioStart ${p.audioStart}: ${pk}`); }
    }
    c.eq(quiet, 0, 'vocal-only export has sound at every audioStart');
    // The padded region of the mix holds only the lead-in (the bed starts at `pad`).
    const mixL = mixWav.channels[0];
    let diff = 0;
    for (let i = 0; i < pad; i++) diff = Math.max(diff, Math.abs(mixL[i] - L[i]));
    c.ok(diff <= 2 * LSB24, `mix padding holds only the vocal lead-in (max diff ${diff.toExponential(2)})`);
  }

  // ---- Node reference render of the same plan ---------------------------------------
  {
    const song = JSON.parse(fs.readFileSync(fx('hyrule_castle.song.json'), 'utf8'));
    const clipJson = JSON.parse(fs.readFileSync(fx('clip_c1.json'), 'utf8'));
    const clipWav = decodeWav(fs.readFileSync(fx('clip1.wav')));
    // The reference renders the samples the browser decoded. Chrome scales
    // 16-bit PCM by 1/32767 above zero and 1/32768 below, so its clip differs
    // from decodeWav's by up to ~0.6 LSB, and R3 turns a difference that small
    // into audibly different renders. Same input, then compare the engines.
    const b64 = await t.app(({ state }) => {
      const m = state.clips[0].mono;
      const u8 = new Uint8Array(m.buffer, m.byteOffset, m.byteLength);
      let s = '';
      for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      return btoa(s);
    });
    const buf = Buffer.from(b64, 'base64');
    const mono = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    {
      const w = clipWav.channels[0];
      let d = 0;
      for (let i = 0; i < w.length; i++) d = Math.max(d, Math.abs(w[i] - mono[i]));
      report.clipDecode = { browserVsDecodeWavMaxDiff: d, in16bitLsb: d * 32768, lengths: [mono.length, w.length] };
    }
    const project = parseProject(JSON.stringify(ex.project));
    const grid = new BeatGrid(song.beats);
    const plan = buildRenderPlan({ project, song, clips: [clipJson], grid });
    c.eq(plan.map((e) => [e.key, e.audioStart]), ex.plan.map((e) => [e.key, e.audioStart]), 'Node plan equals the browser plan');
    const rb = await loadRubberBand(new Uint8Array(fs.readFileSync(path.join(ROOT, 'vendor/rubberband-wasm/rubberband.wasm'))));
    const t0 = performance.now();
    const entries = [];
    for (const e of plan) {
      const job = fitJobFor(e, mono, clipWav.sampleRate, 'export');
      if (!job) continue;
      const raw = renderFit(rb, job);
      if (raw.length !== renderLengths(e, clipWav.sampleRate).total) c.ok(false, `${e.key}: Node render length`);
      entries.push({ startSec: e.audioStart, samples: shapeEntry(e, raw, clipWav.sampleRate), sampleRate: clipWav.sampleRate });
    }
    const nodeRenderMs = performance.now() - t0;
    const m = ex.mixSettings;
    const r = mixdown({ bed: { channels: [new Float32Array(ex.songLength)], sampleRate: sr }, entries, sampleRate: sr, songGainDb: m.song_gain_db, vocalGainDb: m.vocal_gain_db, duckDb: m.duck_db, vocalOnly: true, masterLimiter: true });
    const ref = encodeWav(r.channels, sr, { bitDepth: 24 });
    const identical = Buffer.compare(Buffer.from(ref), vocalBytes) === 0;
    const refWav = decodeWav(ref);
    let maxDiff = 0;
    for (let ch = 0; ch < 2; ch++) {
      const a = refWav.channels[ch], b = vocalWav.channels[ch];
      for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (d > maxDiff) maxDiff = d; }
    }
    if (!identical) {
      // Locate the difference per entry, to tell a render mismatch from a mix one.
      const R0 = refWav.channels[0], B0 = vocalWav.channels[0];
      const bad = [];
      for (const [k, e] of plan.entries()) {
        const i0 = Math.round(e.audioStart * sr) + pad;
        const n = entries[k]?.samples.length ?? 0;
        let d = 0;
        for (let i = Math.max(0, i0); i < Math.min(R0.length, i0 + n); i++) d = Math.max(d, Math.abs(R0[i] - B0[i]));
        if (d > LSB24) bad.push(`${e.key} ${e.syllableId} st${e.pitch.shift.toFixed(3)} diff ${(d / LSB24).toFixed(0)} LSB`);
      }
      console.log('  per-entry differences:', bad.length ? bad.join('; ') : 'none inside entries');
      fs.writeFileSync(path.join(OUT, 'audio-project.json'), JSON.stringify(ex.project, null, 1));
    }
    report.nodeReference = { identical, maxDiffLsb: maxDiff / LSB24, nodeRenderMs: +nodeRenderMs.toFixed(0), entries: entries.length, nodeEntriesPerSec: +(entries.length / (nodeRenderMs / 1000)).toFixed(1) };
    c.ok(identical || maxDiff <= LSB24, `vocal-only export matches the Node render (byte-identical: ${identical}, max diff ${(maxDiff / LSB24).toFixed(2)} LSB)`);
  }

  // ---- preview master limiter: a loud bed plus a +6 dB vocal -------------------------
  const loud = await t.app(async ({ state }) => {
    const song = state.songBuffer;
    const L = song.getChannelData(0), R = song.numberOfChannels > 1 ? song.getChannelData(1) : L;
    const sr = song.sampleRate, win = 4 * sr;
    let bestI = 0, bestP = 0;
    for (let i = 0; i + win < L.length; i += sr) {
      let p = 0;
      for (let j = i; j < i + win; j += 4) { const a = Math.max(Math.abs(L[j]), Math.abs(R[j])); if (a > p) p = a; }
      if (p > bestP) { bestP = p; bestI = i; }
    }
    const pos0 = Math.ceil(state.grid.posAt(bestI / sr));
    const mix0 = { ...state.project.mix };
    state.setMix({ vocal_gain_db: 6, duck_db: 0, song_gain_db: 0 });
    state.act('setCursor', pos0);
    for (let i = 0; i < 6; i++) state.act('placeNext', { opposite: true });
    state.act('setVoice', 2);
    state.act('setCursor', pos0 + 0.5);
    for (let i = 0; i < 5; i++) state.act('placeNext', { opposite: true });
    await state.services.renderer.whenIdle();
    const pv = state.services.preview;
    const tap = pv.tap();
    const buf = new Float32Array(tap.fftSize);
    const tr = state.services.transport;
    const from = state.grid.timeAt(pos0) - 0.3;
    tr.play({ from, to: from + 4.5 });
    let peak = 0, over = 0, polls = 0;
    const tEnd = performance.now() + 4600;
    while (performance.now() < tEnd) {
      tap.getFloatTimeDomainData(buf);
      polls++;
      for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); if (a > peak) peak = a; if (a > 1) over++; }
      await new Promise((r) => setTimeout(r, 15));
    }
    tr.stop();
    let songPeak = 0;
    for (let j = Math.max(0, Math.round(from * sr)); j < Math.round((from + 4.5) * sr); j++) songPeak = Math.max(songPeak, Math.abs(L[j]), Math.abs(R[j]));
    state.setMix(mix0);
    return { pos0, peak, peakDb: 20 * Math.log10(peak), over, polls, songPeakDb: 20 * Math.log10(songPeak) };
  });
  report.previewLimiter = loud;
  c.ok(loud.polls > 100 && loud.over === 0 && loud.peak <= 1,
    `preview master limited: peak ${loud.peakDb.toFixed(2)} dBFS, ${loud.over} samples over full scale in ${loud.polls} polls (song alone ${loud.songPeakDb.toFixed(2)} dBFS, vocal +6 dB)`);

  // ---- project zip -------------------------------------------------------------------
  const zip = await t.app(async ({ state }) => {
    const { exportProjectZip } = await import('/src/audio/exporter.js');
    const { readZip } = await import('/src/store/zip.js');
    const blob = await exportProjectZip(state);
    const files = await readZip(new Uint8Array(await blob.arrayBuffer()));
    const project = JSON.parse(new TextDecoder().decode(files.find((f) => f.name === 'project.json').data));
    return { type: blob.type, files: files.map((f) => [f.name, f.data.length]), events: project.events.length, stateEvents: state.project.events.length };
  });
  report.zip = zip.files;
  const names = zip.files.map((f) => f[0]);
  for (const n of ['project.json', 'song.json', 'clip_c1.json', 'hyrule_castle.flac', 'clip1.wav']) c.ok(names.includes(n), `zip holds ${n}`);
  c.eq(zip.files.find((f) => f[0] === 'hyrule_castle.flac')?.[1], fs.statSync(fx('hyrule_castle.flac')).size, 'zip flac size');
  c.eq(zip.events, zip.stateEvents, 'zip project.json has every event');

  // No UI of its own; the shell at both sizes, for the record.
  await t.shot('audio-shell-1366');
  await t.page.setViewportSize({ width: 1920, height: 1080 });
  await t.shot('audio-shell-1920');
  c.eq(t.errors(), [], 'no console errors');
  console.log(JSON.stringify(report, null, 1));
} catch (e) {
  console.error(e);
  c.ok(false, `threw: ${e.message}`);
} finally {
  if (t) await t.close();
  c.done();
}
