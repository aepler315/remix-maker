#!/usr/bin/env node
// e2e for the shared TimelineView (src/ui/canvas/timeline.js) through
// trial/timeline.html on the fixture song (Hyrule Castle, 248.8 s):
//   - DPR-correct canvases at 1920×1080, 1366×768 and deviceScaleFactor 2;
//   - zoom levels from the whole song down to a single beat at sample level,
//     with x ↔ time ↔ beat round trips at each, before beat 0 and past the end;
//   - real wheel input: smooth zoom about the mouse from the whole song to the
//     sample line and back, horizontal-wheel and drag panning (primary, middle);
//   - hit tests (beat line, subdivision line, section chip) through the API and
//     through real clicks (beat zoom, subdivision select, the wheel walking the
//     subdivision ladder via onWheel, Esc, chip click, Alt-drag free placement);
//   - a sample-line pixel probe, real playback with the playhead on the audio clock;
//   - the slice editor's no-grid mode (clip audio, time ruler, selection, cursor);
//   - frame timing: rAF interval and per-draw cost p50/p95 for panning and the
//     playhead at every zoom level, and static redraw cost at full width: the
//     JS that records the draw, and (last at each size, since pixel readbacks
//     can move the canvas off the GPU) the cost with Chrome's deferred raster
//     forced by a 1 px readback;
//   - review regressions: dispose is final; the view's DEFAULT pointer config
//     (dragPan 'middle'): an unclaimed press released off the canvas still
//     gets its onPointerUp and clears the hover, a vertical claimed drag is
//     not a click; a double-click (or two quick clicks) on a beat line lands
//     the beat zoom; a pan during an animation takes over; follow 'center'
//     keeps the playhead centered through a wheel zoom; 1/384…1/3072 in a beat
//     zoom thin out instead of vanishing; short viewports shrink the lanes
//     instead of laying them below the canvas.
// Screenshots: out/e2e/timeline-*.png; numbers: out/e2e/timeline-report.json.
//   node tools/e2e/timeline.mjs [--headed] [--port=8147]
// Live devicePixelRatio changes (moving the window to another screen) are not
// covered: CDP's Emulation.setDeviceMetricsOverride changes devicePixelRatio
// but fires neither the matchMedia change event the view listens to nor a
// device-pixel-content-box ResizeObserver, so the harness cannot trigger it.
import fs from 'node:fs';
import path from 'node:path';
import { openApp } from '../lib/browser.mjs';
import { checker, OUT } from './lib.mjs';

const PORT = Number(process.argv.find((a) => a.startsWith('--port='))?.slice(7)) || Number(process.env.TIMELINE_E2E_PORT) || Number(process.env.E2E_PORT) || 8147;
const URL_PATH = '/trial/timeline.html';
const HEADED = process.argv.includes('--headed');
const FRAMES = 180;

const c = checker('timeline');
const report = { headless: !HEADED, port: PORT, frames: FRAMES, at1920: {}, at1366: {}, dpr2: {}, checks: {} };
fs.mkdirSync(OUT, { recursive: true });

const near = (a, b, tol) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
const frames2 = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
async function settle(page) {
  await page.waitForFunction(() => !window.__tl.view.animating, null, { timeout: 5000 });
  await frames2(page);
}
async function waitReady(page) {
  await page.waitForFunction(() => window.__tl?.ready || window.__tl?.error, null, { timeout: 90000 });
  return page.evaluate(() => window.__tl.error);
}
const box = (page) => page.evaluate(() => {
  const r = window.__tl.view.dynamicCanvas.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
});
/** Static draws since load: the first includes one-time font, measureText and JIT costs. */
const coldDraws = (page) => page.evaluate(() => window.__tl.view.drainTimings().static.map((x) => Math.round(x * 10) / 10));

/**
 * The shell re-appends a screen's element on every tab switch: detach the
 * host (ResizeObserver fits the canvases to 1×1) and re-attach it, then hide
 * it with display:none and show it again. The view must come back at full
 * size with the same range.
 */
async function reattach(page, label) {
  const r = await page.evaluate(async () => {
    const v = window.__tl.view;
    const host = document.getElementById('host');
    const raf2 = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    const snap = () => ({ t0: v.t0, t1: v.t1, sw: v.staticCanvas.width, sh: v.staticCanvas.height, dw: v.dynamicCanvas.width, vw: v.width, draws: v.stats.staticDraws });
    const want = () => {
      const b = v.staticCanvas.getBoundingClientRect();
      return { sw: Math.round(Math.round(b.width) * devicePixelRatio), sh: Math.round(Math.round(b.height) * devicePixelRatio) };
    };
    const before = snap();
    const parent = host.parentNode, next = host.nextSibling;
    host.remove();
    await raf2();
    const detached = snap();
    parent.insertBefore(host, next);
    await raf2();
    const back = { ...snap(), want: want() };
    host.style.display = 'none';
    await raf2();
    const hidden = snap();
    host.style.display = '';
    await raf2();
    const shown = { ...snap(), want: want() };
    return { before, detached, back, hidden, shown };
  });
  for (const k of ['back', 'shown']) {
    const s = r[k];
    c.ok(s.sw === s.want.sw && s.sh === s.want.sh && s.dw === s.sw, `${label} ${k === 'back' ? 're-attached' : 'shown again'}: canvases refit to ${s.sw}×${s.sh} device px`);
    c.ok(s.t0 === r.before.t0 && s.t1 === r.before.t1, `${label} ${k}: range unchanged`);
  }
  c.ok(r.back.draws > r.detached.draws && r.shown.draws > r.hidden.draws, `${label}: static layer redrawn after each return (${r.before.draws} → ${r.shown.draws})`);
  return { detachedSize: [r.detached.sw, r.detached.sh], back: [r.back.sw, r.back.sh] };
}

const errorsOf = (logs) => logs.filter((l) => l.startsWith('[error]') || l.startsWith('[pageerror]'));
const shotOf = (page) => async (name) => {
  const f = path.join(OUT, `timeline-${name}.png`);
  await page.screenshot({ path: f });
  return f;
};

/** Ranges for the zoom ladder, computed in the page from the grid and width. */
const ladder = (page) => page.evaluate(() => {
  const { grid: g, view: v, buffer } = window.__tl;
  const sr = buffer.sampleRate, W = v.staticCanvas.width; // device px
  const c = g.timeAt(100.5);
  const at = (spp) => [c - (spp * W) / sr / 2, c + (spp * W) / sr / 2];
  return {
    whole: [0, buffer.duration],
    sections: [g.timeAt(47), g.timeAt(115)],
    bars8: [g.timeAt(100), g.timeAt(132)],
    raw60: at(60),
    beat: [g.timeAt(100), g.timeAt(101)],
    sample: at(0.5),
  };
});

async function geometry(page, label) {
  const g = await page.evaluate(() => {
    const v = window.__tl.view;
    const r = v.staticCanvas.getBoundingClientRect();
    return {
      cssW: r.width, cssH: r.height, dpr: devicePixelRatio,
      sw: v.staticCanvas.width, sh: v.staticCanvas.height, dw: v.dynamicCanvas.width, dh: v.dynamicCanvas.height,
      vw: v.width, vh: v.height, layout: JSON.parse(JSON.stringify(v.layout)),
      edge: v.xToTime(v.width) - v.t1, origin: v.xToTime(0) - v.t0,
    };
  });
  const W = Math.round(g.cssW), H = Math.round(g.cssH);
  c.eq([g.sw, g.sh], [Math.round(W * g.dpr), Math.round(H * g.dpr)], `${label}: static canvas is DPR-correct`);
  c.eq([g.dw, g.dh], [g.sw, g.sh], `${label}: dynamic canvas matches static`);
  c.eq([g.vw, g.vh], [W, H], `${label}: view size in CSS px`);
  c.ok(near(g.edge, 0, 1e-9) && near(g.origin, 0, 1e-12), `${label}: xToTime spans CSS px 0..width (edge ${g.edge})`);
  const L = g.layout;
  c.ok(L.header.h === 22 && L.wave.y === 22 && L.lanes.length === 2 && L.lanes[1].y + L.lanes[1].h === H, `${label}: layout header/wave/lanes tiles the height`);
  return g;
}

/** Round trips and drawing state at each zoom level; screenshots at the given width tag. */
async function zoomLadder(page, shot, tag, { shots = true } = {}) {
  const R = await ladder(page);
  const out = {};
  const want = { whole: 'peaks', sections: 'peaks', bars8: 'peaks', raw60: 'raw', beat: 'raw', sample: 'samples' };
  for (const [name, [t0, t1]] of Object.entries(R)) {
    const res = await page.evaluate(([a, b]) => {
      const { view: v, grid: g } = window.__tl;
      v.setTimeRange(a, b);
      v.drawNow({ force: true });
      let ex = 0, ep = 0, epos = 0;
      for (let k = 0; k <= 400; k++) {
        const x = (k / 400) * v.width;
        ex = Math.max(ex, Math.abs(v.timeToX(v.xToTime(x)) - x));
        ep = Math.max(ep, Math.abs(v.posToX(v.xToPos(x)) - x));
      }
      const { p0, p1 } = v.getBeatRange();
      for (let k = 0; k <= 400; k++) {
        const p = p0 + ((p1 - p0) * k) / 400;
        epos = Math.max(epos, Math.abs(v.xToPos(v.posToX(p)) - p));
      }
      const st = v.stats;
      return {
        t0: v.t0, t1: v.t1, p0, p1, spp: v.samplesPerPixel, waveMode: st.waveMode, beatLines: st.beatLines, downbeatLines: st.downbeatLines,
        notes: st.notesDrawn, chips: v.chips.map((c) => c.label), ex, ep, epos, lastPos: g.lastPos,
      };
    }, [t0, t1]);
    out[name] = res;
    c.eq(res.waveMode, want[name], `${tag} ${name}: waveform mode`);
    c.ok(res.ex < 1e-6 && res.ep < 1e-6, `${tag} ${name}: x→time→x and x→pos→x round trip (${res.ex.toExponential(1)}, ${res.ep.toExponential(1)} px)`);
    c.ok(res.epos < 1e-9, `${tag} ${name}: pos→x→pos round trip (${res.epos.toExponential(1)} beats)`);
    if (shots && ['whole', 'sections', 'beat', 'sample'].includes(name)) await shot(`${tag}-${name}`);
  }
  c.ok(out.whole.beatLines + out.whole.downbeatLines >= 300, `${tag}: whole song draws the beat grid (${out.whole.beatLines}+${out.whole.downbeatLines} lines)`);
  c.eq(out.whole.chips.length, 11, `${tag}: all 11 section chips at whole-song zoom`);
  const dpr = await page.evaluate(() => devicePixelRatio);
  c.ok(out.sample.spp / dpr < 2, `${tag}: sample level is below Peaks' sample-line threshold (${(out.sample.spp / dpr).toFixed(2)} samples per device px)`);
  // Extrapolated regions: before beat 0 and past the last beat.
  const ext = await page.evaluate(() => {
    const { view: v, grid: g, buffer } = window.__tl;
    const res = {};
    for (const [k, [a, b]] of Object.entries({ before: [g.timeAt(-1.5), g.timeAt(1)], after: [buffer.duration - 4, buffer.duration + 2] })) {
      v.setTimeRange(a, b);
      v.drawNow({ force: true });
      let e = 0;
      for (let i = 0; i <= 200; i++) { const x = (i / 200) * v.width; e = Math.max(e, Math.abs(v.posToX(v.xToPos(x)) - x)); }
      const { p0, p1 } = v.getBeatRange();
      res[k] = { e, p0, p1, beatLines: v.stats.beatLines + v.stats.downbeatLines };
    }
    return res;
  });
  c.ok(ext.before.p0 < 0 && ext.before.e < 1e-6, `${tag}: mapping before beat 0 (p0 ${ext.before.p0.toFixed(2)}, err ${ext.before.e.toExponential(1)})`);
  c.ok(ext.after.p1 > out.whole.lastPos && ext.after.e < 1e-6, `${tag}: mapping past the last beat (p1 ${ext.after.p1.toFixed(2)})`);
  return { ...out, extrapolated: ext };
}

async function timings(page, levels, kinds) {
  const out = {};
  for (const [name, [t0, t1]] of Object.entries(levels)) {
    for (const k of kinds) {
      const opts = { t0, t1, frames: FRAMES, ...k.opts };
      const r = await page.evaluate((o) => window.__tl.measure(o), opts);
      out[`${k.name}:${name}`] = r;
      console.log(`  ${k.name.padEnd(14)} ${name.padEnd(9)} spp ${String(r.spp).padStart(8)}  rAF p50 ${r.raf.p50} p95 ${r.raf.p95} max ${r.raf.max} ms  long ${r.longFrames}  static p95 ${r.static.p95} max ${r.static.max} (${r.staticDraws} draws)  dynamic p95 ${r.dynamic.p95} ms`);
    }
  }
  return out;
}

async function benchStatic(page, levels, n = 60) {
  const out = {};
  for (const [name, [t0, t1]] of Object.entries(levels)) {
    out[name] = await page.evaluate((o) => window.__tl.benchStatic(o), { t0, t1, n });
    const r = out[name];
    console.log(`  static redraw ${name.padEnd(9)} ${r.width} css px × dpr ${r.dpr}  ${r.waveMode.padEnd(7)} mean ${r.mean} ms  p50 ${r.p50}  p95 ${r.p95}  max ${r.max}`);
  }
  return out;
}

let app = null;
let ctx2 = null;
try {
  app = await openApp({ urlPath: URL_PATH, port: PORT, headless: !HEADED });
  const { page, logs, browser } = app;
  const shot = shotOf(page);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const err = await waitReady(page);
  c.ok(!err, `trial page loaded (${err || 'ok'})`);
  if (err) throw new Error(err);
  report.load = await page.evaluate(() => window.__tl.loadMs);
  report.at1920.coldStatic = await coldDraws(page);
  console.log(`loaded: ${JSON.stringify(report.load)}; static draws at load (ms, first is cold): ${report.at1920.coldStatic.join(', ')}`);

  // ---- 1920×1080 ----------------------------------------------------------
  console.log('1920×1080: geometry, zoom ladder, round trips');
  report.at1920.geometry = await geometry(page, '1920');
  report.at1920.reattach = await reattach(page, '1920');
  report.at1920.ladder = await zoomLadder(page, shot, '1920');

  // ---- Wheel zoom about the mouse: whole song → sample line → whole song --
  console.log('wheel zoom about the mouse');
  {
    await page.evaluate(() => { window.__tl.leaveBeatZoom(); window.__tl.view.showAll(); });
    await settle(page);
    const b = await box(page);
    const L = report.at1920.geometry.layout;
    const x100 = await page.evaluate(() => window.__tl.view.posToX(100));
    // Chrome reports WheelEvent.offsetX in whole pixels (PointerEvent's is
    // fractional), so the anchor is read from the wheel events themselves.
    await page.evaluate(() => {
      const v = window.__tl.view;
      window.__wheels = [];
      v.root.addEventListener('wheel', (e) => window.__wheels.push({ x: e.offsetX, t: v.xToTime(e.offsetX) }), { capture: true });
    });
    await page.mouse.move(b.left + x100, b.top + L.wave.y + 200);
    await frames2(page);
    const start = await page.evaluate(() => ({ span: window.__tl.view.span }));
    let worst = 0;
    const steps = [];
    for (let i = 0; i < 11; i++) {
      await page.mouse.wheel(0, -480);
      await settle(page);
      const s = await page.evaluate(() => {
        const v = window.__tl.view, w0 = window.__wheels[0];
        return { x: w0.x, t0: w0.t, xs: window.__wheels.map((w) => w.x), t: v.xToTime(w0.x), span: v.span, spp: v.samplesPerPixel, mode: v.stats.waveMode, w: v.width };
      });
      c.ok(s.xs.every((x) => x === s.x), 'the mouse stays put during the wheel run');
      const pxErr = Math.abs(s.t - s.t0) / (s.span / s.w);
      worst = Math.max(worst, pxErr);
      steps.push({ span: s.span, spp: s.spp, mode: s.mode, pxErr });
    }
    const end = steps[steps.length - 1];
    c.ok(worst < 0.5, `wheel zoom keeps the time under the mouse fixed (worst ${worst.toFixed(3)} px over ${steps.length} steps)`);
    const r1 = steps[0].span / start.span;
    c.ok(near(r1, Math.exp(-480 * 0.0025), 0.01), `one wheel step scales the span by exp(-1.2) (got ${r1.toFixed(4)})`);
    c.eq(end.mode, 'samples', 'wheel zoom reaches the sample line');
    c.ok(near(end.spp, 0.1, 0.01), `deepest zoom clamps at spp 0.1 (got ${end.spp.toFixed(3)})`);
    await shot('1920-wheel-deepest');
    const zin = steps.findIndex((s) => s.mode === 'samples');
    for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, 480); await settle(page); }
    const out = await page.evaluate(() => { const v = window.__tl.view; return { t0: v.t0, t1: v.t1, span: v.span, dur: window.__tl.buffer.duration }; });
    c.ok(out.t0 <= 0 && out.t1 >= out.dur && out.span < out.dur * 1.1, `wheel zoom-out stops at the whole song plus a beat each side (${out.t0.toFixed(2)}..${out.t1.toFixed(2)})`);
    report.checks.wheel = { worstPxErr: worst, stepsToSampleLine: zin + 1, steps, final: out };
  }

  // ---- Panning: horizontal wheel, primary drag, middle drag ---------------
  console.log('panning');
  {
    await page.evaluate(() => window.__tl.view.showSections(3, 2));
    await settle(page);
    const b = await box(page);
    const y = b.top + 22 + 300;
    const get = () => page.evaluate(() => { const v = window.__tl.view; return { t0: v.t0, t1: v.t1, span: v.span, w: v.width, cursor: v.cursorPos }; });
    let a = await get();
    await page.mouse.move(b.left + 400, y);
    await page.mouse.wheel(240, 0);
    await settle(page);
    let z = await get();
    c.ok(near(z.t0 - a.t0, (240 * a.span) / a.w, 1e-9) && near(z.span, a.span, 1e-9), `horizontal wheel pans by 240 px (${((z.t0 - a.t0) / (a.span / a.w)).toFixed(3)} px)`);
    // Primary drag on an empty spot (not within 6 px of a beat line): the trial leaves it unclaimed.
    a = await get();
    const x0 = await page.evaluate(() => window.__tl.view.posToX(Math.floor(window.__tl.view.xToPos(600)) + 0.45));
    await page.mouse.move(b.left + x0, y);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(b.left + x0 - 30 * i, y);
    await page.mouse.up();
    await frames2(page);
    z = await get();
    c.ok(near(z.t0 - a.t0, (300 * a.span) / a.w, a.span / a.w / 2), `primary drag pans 300 px (${((z.t0 - a.t0) / (a.span / a.w)).toFixed(2)} px)`);
    c.eq(z.cursor, a.cursor, 'a drag pan is not a click (cursor unchanged)');
    a = z;
    await page.mouse.move(b.left + 500, y);
    await page.mouse.down({ button: 'middle' });
    for (let i = 1; i <= 8; i++) await page.mouse.move(b.left + 500 + 25 * i, y);
    await page.mouse.up({ button: 'middle' });
    await frames2(page);
    z = await get();
    c.ok(near(a.t0 - z.t0, (200 * a.span) / a.w, a.span / a.w / 2), `middle drag pans 200 px back (${((a.t0 - z.t0) / (a.span / a.w)).toFixed(2)} px)`);
    report.checks.pan = { span: a.span };
  }

  // ---- Hit tests through the API -----------------------------------------
  console.log('hit tests');
  {
    const h = await page.evaluate(() => {
      const { view: v, grid: g } = window.__tl;
      const r = {};
      v.setBeatRange(47, 115);
      v.drawNow({ force: true });
      const x60 = v.posToX(60), pxBeat = v.posToX(61) - x60;
      r.pxBeat = pxBeat;
      r.beat = v.hitBeat(x60 + 3);
      r.beatLeft = v.hitBeat(x60 - 5.5);
      r.beatMiss = v.hitBeat(x60 + pxBeat / 2);
      r.beatTol = v.hitBeat(x60 + 9, 10);
      v.setBeatRange(99, 101);
      v.setSubdivision(4);
      v.drawNow({ force: true });
      r.sub4 = v.hitSubdivision(v.posToX(99.75) + 2);
      r.sub4on = v.hitSubdivision(v.posToX(100) - 1);
      r.sub3 = v.hitSubdivision(v.posToX(100 + 1 / 3) - 2, 3);
      r.sub96 = v.hitSubdivision(v.posToX(100 + 37 / 96) + 1, 96);
      r.subMiss = v.hitSubdivision(v.posToX(100.125));
      r.subLines4 = v.stats.subLines;
      // Past ~1/256 the lines are closer than 3 px: they thin to a coarser
      // lattice (the review found 1/384 drew nothing at all).
      r.dense = {};
      const beatPx = v.posToX(101) - v.posToX(100);
      for (const n of [256, 384, 768, 3072]) {
        v.setSubdivision(n);
        v.drawNow({ force: true });
        const k = v.stats.subStride;
        // Review: a mouse reports whole pixels, and a click on a drawn line
        // must select that line, not an undrawn neighbour of the 1/n lattice.
        // Every drawn line of beat 100 is clicked at its rounded x.
        let picked = 0, total = 0, badUnits = 0;
        for (let i = k; i < n; i += k) {
          const want = Math.round((100 + i / n) * 1e9) / 1e9;
          const hit = v.hitSubdivision(Math.round(v.posToX(100 + i / n)));
          total++;
          if (hit?.pos === want) picked++;
          if (hit && hit.n !== n) badUnits++;
        }
        const i37 = 37 * k;
        const x = v.posToX(100 + i37 / n) + 0.25 * (beatPx / n) * k;
        r.dense[n] = { lines: v.stats.subLines, stride: k, gapPx: (beatPx / n) * k, picked, total, badUnits, hit: v.hitSubdivision(x)?.pos ?? null, want: Math.round((100 + i37 / n) * 1e9) / 1e9 };
      }
      r.width = v.width;
      v.setSubdivision(null);
      v.showAll();
      v.drawNow({ force: true });
      r.chips = v.chips.map((c) => ({ ...c, hit: v.hitChip(c.x + c.w / 2, c.y + c.h / 2)?.index ?? null }));
      r.chipMiss = v.hitChip(r.chips[0].x + r.chips[0].w / 2, 200);
      r.lastPos = g.lastPos;
      r.endBeat = v.hitBeat(v.width - 1, 20);
      return r;
    });
    c.ok(h.beat?.index === 60 && near(h.beat.dx, 3, 1e-6), `hitBeat +3 px → beat 60 (${JSON.stringify(h.beat)})`);
    c.ok(h.beatLeft?.index === 60, 'hitBeat −5.5 px → beat 60');
    c.eq(h.beatMiss, null, `hitBeat half a beat (${(h.pxBeat / 2).toFixed(1)} px) away → null`);
    c.ok(h.beatTol?.index === 60, 'hitBeat honours a custom tolerance');
    c.ok(h.sub4?.pos === 99.75 && h.sub4.index === 3 && h.sub4.beat === 99 && !h.sub4.onBeat, `hitSubdivision 1/4 → 99.75 (${JSON.stringify(h.sub4)})`);
    c.ok(h.sub4on?.pos === 100 && h.sub4on.onBeat, 'hitSubdivision on the beat itself');
    c.eq(h.sub3?.pos, 100.333333333, 'hitSubdivision 1/3 → canonical 100.333333333');
    c.eq(h.sub96?.pos, Math.round((100 + 37 / 96) * 1e9) / 1e9, 'hitSubdivision 1/96 (past the first ladder rungs)');
    c.eq(h.subMiss, null, 'hitSubdivision between lines → null');
    c.ok(h.subLines4 === 6, `beat zoom with 1/4 draws 6 subdivision lines over two beats (got ${h.subLines4})`);
    for (const [n, d] of Object.entries(h.dense)) {
      c.ok(d.lines > 0 && d.lines <= h.width / 3 + 4 && d.gapPx >= 3 - 1e-9 && d.stride >= 1 && n % d.stride === 0,
        `beat zoom 1/${n}: lines thin to every ${d.stride} (1/${n / d.stride} lattice, ${d.gapPx.toFixed(2)} px apart), ${d.lines} lines, bounded by pixels`);
      c.ok(d.picked === d.total && d.badUnits === 0, `beat zoom 1/${n}: a whole-pixel click on each drawn line selects that line (${d.picked}/${d.total}), in 1/${n} units`);
      c.eq(d.hit, d.want, `beat zoom 1/${n}: a quarter gap off drawn line ${37 * d.stride}/${n} still selects it`);
    }
    c.eq([h.dense[256].stride, h.dense[384].stride, h.dense[768].stride, h.dense[3072].stride], [1, 2, 3, 12], 'thinning strides at 1920 (1/384 shows 1/192, 1/768 shows 1/256)');
    c.ok(h.chips.length === 11 && h.chips.every((x) => x.hit === x.index), `hitChip finds every chip by its center (${h.chips.map((x) => x.label).join(' ')})`);
    c.eq(h.chipMiss, null, 'hitChip below the header → null');
    c.ok(h.endBeat == null || h.endBeat.index <= h.lastPos, 'hitBeat never returns an extrapolated beat');
    report.checks.hits = { pxBeat: h.pxBeat, chips: h.chips.map((x) => x.label), dense: h.dense };
  }

  // ---- Real pointer interactions (the trial's screen-like handlers) -------
  console.log('pointer delegation');
  {
    await page.evaluate(() => { const T = window.__tl; T.leaveBeatZoom(); T.view.setSubdivision(null); T.view.showAll(); T.view.setCursor(null); });
    await settle(page);
    const b = await box(page);
    const yWave = b.top + 22 + 260;
    const X = (pos) => page.evaluate((p) => window.__tl.view.posToX(p), pos);
    const st = () => page.evaluate(() => { const v = window.__tl.view; const r = v.getBeatRange(); return { ...r, t0: v.t0, t1: v.t1, span: v.span, sub: v.subdivision, cursor: v.cursorPos, w: v.width }; });

    await page.mouse.click(b.left + (await X(100)), yWave);
    await settle(page);
    let s = await st();
    c.ok(near(s.p0, 99, 1e-6) && near(s.p1, 101, 1e-6) && s.sub === 4 && s.cursor === 100, `click on beat line 100 at whole-song zoom → beat zoom 99..101, 1/4, cursor 100 (${s.p0.toFixed(4)}..${s.p1.toFixed(4)}, sub ${s.sub}, cursor ${s.cursor})`);
    await shot('1920-beatzoom');

    await page.mouse.click(b.left + (await X(100.25)) + 2, yWave);
    await frames2(page);
    s = await st();
    c.eq(s.cursor, 100.25, 'click near subdivision line 1/4 selects 100.25');

    const before = s;
    for (const dy of [-100, -100, -100]) { await page.mouse.wheel(0, dy); await frames2(page); }
    s = await st();
    c.ok(s.sub === 12 && s.t0 === before.t0 && s.t1 === before.t1, `onWheel consumes the wheel in beat zoom: 4 → 6 → 8 → 12, range unchanged (sub ${s.sub})`);
    await page.mouse.wheel(0, 100);
    await frames2(page);
    c.eq((await st()).sub, 8, 'wheel down walks the ladder back (12 → 8)');
    await page.mouse.click(b.left + (await X(100 + 3 / 8)) - 1, yWave);
    await frames2(page);
    c.eq((await st()).cursor, 100.375, 'click selects the 3/8 line');
    await shot('1920-beatzoom-sub8');
    // 1/384 is past the 3 px limit at this zoom: the 1/192 lattice shows, and
    // the trial's readout says so.
    const d384 = await page.evaluate(() => { const T = window.__tl; T.view.setSubdivision(384); T.updateReadout(); return { stride: T.view.stats.subStride, lines: T.view.stats.subLines, readout: document.getElementById('readout').textContent }; });
    await shot('1920-beatzoom-sub384');
    c.ok(d384.stride === 2 && d384.lines > 300 && d384.readout.includes('1/192'), `beat zoom 1/384 draws the 1/192 lattice (${d384.lines} lines) and the readout says so`);
    await page.evaluate(() => { const T = window.__tl; T.view.setSubdivision(8); T.updateReadout(); });
    await frames2(page);

    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -200);
    await page.keyboard.up('Control');
    await settle(page);
    s = await st();
    c.ok(s.span < before.span * 0.7 && s.sub === 8, `Ctrl+wheel is not consumed: the view zooms (span ${before.span.toFixed(3)} → ${s.span.toFixed(3)})`);

    await page.keyboard.press('Escape');
    await settle(page);
    s = await st();
    c.ok(near(s.t0, 0, 1e-9) && s.sub === null, `Esc leaves beat zoom back to the whole song (t0 ${s.t0}, sub ${s.sub})`);

    const chip = await page.evaluate(() => window.__tl.view.chips.find((x) => x.label === 'D'));
    await page.mouse.click(b.left + chip.x + chip.w / 2, b.top + chip.y + chip.h / 2);
    await settle(page);
    s = await st();
    c.ok(near(s.p0, 83, 1e-6) && near(s.p1, 163, 1e-6), `click on chip D shows sections D and C′ (${s.p0.toFixed(3)}..${s.p1.toFixed(3)})`);
    await shot('1920-sections-DC');

    await page.mouse.click(b.left + (await X(100.3)), yWave);
    await frames2(page);
    c.eq((await st()).cursor, 100, 'a click off any line (unclaimed, not a drag) reaches onPointerUp with p.click');

    const xa = await X(101.3);
    await page.keyboard.down('Alt');
    await page.mouse.move(b.left + xa, yWave);
    await page.mouse.down();
    for (let i = 1; i <= 6; i++) await page.mouse.move(b.left + xa + 6.2 * i, yWave);
    await page.mouse.up();
    await page.keyboard.up('Alt');
    await frames2(page);
    const fr = await page.evaluate(() => { const v = window.__tl.view; return { cursor: v.cursorPos, hoverPos: v.xToPos(v.hoverX), t0: v.t0 }; });
    c.ok(near(fr.cursor, fr.hoverPos, 1e-9) && Math.abs(fr.cursor * 64 - Math.round(fr.cursor * 64)) > 1e-6, `Alt+drag places freely, off the lattice (cursor ${fr.cursor.toFixed(6)})`);
    c.ok(near(fr.t0, s.t0, 1e-12), 'a claimed drag never pans');
    report.checks.pointer = { altCursor: fr.cursor };
  }

  // ---- Real playback: the playhead polls the audio clock ------------------
  console.log('playback');
  {
    await page.evaluate(() => { const { view: v } = window.__tl; v.setBeatRange(47, 115); v.setCursor(47); v.setFollow('page'); });
    await settle(page);
    const a = await page.evaluate(() => ({ d: window.__tl.view.stats.dynamicDraws, t: window.__tl.grid.timeAt(47) }));
    await page.evaluate(() => window.__tl.play());
    await page.waitForTimeout(900);
    const z = await page.evaluate(() => ({ ph: window.__tl.view.playhead, d: window.__tl.view.stats.dynamicDraws }));
    await shot('1920-playing');
    await page.evaluate(() => window.__tl.stop());
    c.ok(z.ph > a.t + 0.4 && z.ph < a.t + 1.5, `playhead follows the audio clock (${(z.ph - a.t).toFixed(3)} s after 0.9 s)`);
    c.ok(z.d - a.d > 30, `dynamic layer redraws per frame while playing (${z.d - a.d} draws)`);
    report.checks.playback = { advanced: z.ph - a.t, draws: z.d - a.d };
  }

  // ---- Presses during a programmatic range animation ----------------------
  // Review: a press froze the animation half way, so a double-click on a beat
  // line (or two quick clicks) left the view stranded outside the beat zoom.
  console.log('presses during a range animation');
  {
    const reset = async () => {
      await page.evaluate(() => { const T = window.__tl; T.leaveBeatZoom(); T.view.setSubdivision(null); T.view.showAll(); T.view.setCursor(null); });
      await settle(page);
    };
    const st = () => page.evaluate(() => { const v = window.__tl.view; return { ...v.getBeatRange(), t0: v.t0, t1: v.t1, span: v.span, sub: v.subdivision, cursor: v.cursorPos, animating: v.animating }; });
    await reset();
    const b = await box(page);
    const yWave = b.top + 22 + 260;
    const x100 = await page.evaluate(() => window.__tl.view.posToX(100));
    await page.evaluate(() => {
      const v = window.__tl.view;
      window.__downs = [];
      window.__origDownA = v.onPointerDown;
      v.onPointerDown = (p) => { window.__downs.push({ animating: p.animating, viewAnimating: v.animating, target: p.animTarget }); return window.__origDownA(p); };
    });
    await page.mouse.dblclick(b.left + x100, yWave);
    await settle(page);
    let s = await st();
    const downs = await page.evaluate(() => window.__downs.slice());
    const want = await page.evaluate(() => ({ t0: window.__tl.grid.timeAt(99), t1: window.__tl.grid.timeAt(101) }));
    c.ok(near(s.p0, 99, 1e-6) && near(s.p1, 101, 1e-6) && s.sub === 4 && near(s.cursor, 100, 1e-9), `double-click on beat line 100 lands the beat zoom 99..101, 1/4, cursor 100 (${s.p0.toFixed(4)}..${s.p1.toFixed(4)}, sub ${s.sub}, cursor ${s.cursor})`);
    c.ok(downs.length === 2 && !downs[0].animating && downs[1].animating && downs[1].viewAnimating && near(downs[1].target?.t0, want.t0, 1e-9) && near(downs[1].target?.t1, want.t1, 1e-9),
      `the second press sees p.animating, view.animating and p.animTarget = the beat zoom (${JSON.stringify(downs.map((d) => d.animating))})`);
    await shot('1920-dblclick-beat');
    await reset();
    await page.mouse.click(b.left + x100, yWave);
    await page.waitForTimeout(100);
    await page.mouse.click(b.left + x100, yWave);
    await settle(page);
    s = await st();
    c.ok(near(s.p0, 99, 1e-6) && near(s.p1, 101, 1e-6) && s.sub === 4, `two clicks 100 ms apart (inside the 220 ms animation) land the beat zoom 99..101 (${s.p0.toFixed(4)}..${s.p1.toFixed(4)})`);
    await page.evaluate(() => { window.__tl.view.onPointerDown = window.__origDownA; });

    // A pan that engages during an animation takes over from what is on screen.
    await reset();
    await page.evaluate(() => {
      const v = window.__tl.view;
      window.__panT = [];
      window.__panRec = (e) => window.__panT.push(v.xToTime(e.offsetX));
      v.root.addEventListener('pointermove', window.__panRec);
      v.setBeatRange(47, 115, { animate: 600 });
    });
    await page.waitForTimeout(80);
    await page.mouse.move(b.left + 900, yWave);
    const mid = await st();
    await page.mouse.down({ button: 'middle' });
    for (let i = 1; i <= 10; i++) await page.mouse.move(b.left + 900 + 20 * i, yWave);
    await page.mouse.up({ button: 'middle' });
    await frames2(page);
    await page.waitForTimeout(650);
    s = await st();
    const pan = await page.evaluate(() => { window.__tl.view.root.removeEventListener('pointermove', window.__panRec); return window.__panT.slice(); });
    const after = pan.slice(-10);
    const drift = Math.max(...after) - Math.min(...after);
    const tgtSpan = want && (await page.evaluate(() => window.__tl.grid.timeAt(115) - window.__tl.grid.timeAt(47)));
    c.ok(mid.animating && !s.animating && Math.abs(s.span - tgtSpan) > tgtSpan * 0.05 && drift <= (s.span / 1894) * 0.01,
      `a middle-drag pan during the animation cancels it and keeps the time under the pointer fixed (span ${s.span.toFixed(2)} s vs target ${tgtSpan.toFixed(2)} s, drift ${drift.toExponential(1)} s)`);
    report.checks.animation = { downs, panDrift: drift, panSpan: s.span };
  }

  // ---- Follow 'center' through a wheel zoom -------------------------------
  // Review: the zoom anchored on the mouse pushed the playhead off screen and
  // the follow snapped it back ~1600 px in one frame when the zoom settled.
  console.log("follow 'center' through a wheel zoom");
  {
    await page.evaluate(() => { const T = window.__tl; T.leaveBeatZoom(); T.view.setSubdivision(null); });
    const b = await box(page);
    await page.evaluate(() => {
      const { view: v, grid: g } = window.__tl;
      v.setBeatRange(47, 79);
      v.setFollow('center');
      const a = g.timeAt(60), start = performance.now();
      v.setPlayheadSource(() => a + (performance.now() - start) / 1000);
      window.__rec = [];
      window.__recOn = true;
      const rec = () => { window.__rec.push({ t0: v.t0, t1: v.t1, ph: v.playhead, zoom: v._zoom.active }); if (window.__recOn) requestAnimationFrame(rec); };
      requestAnimationFrame(rec);
    });
    await page.waitForTimeout(300);
    await page.mouse.move(b.left + 300, b.top + 300);
    await page.mouse.wheel(0, -480);
    await page.waitForTimeout(900);
    const rec = await page.evaluate(() => { window.__recOn = false; const v = window.__tl.view; v.setPlayheadSource(null); v.setPlayhead(null); v.setFollow('page'); return window.__rec; });
    const fr = rec.filter((r) => r.ph != null).map((r) => (r.ph - r.t0) / (r.t1 - r.t0));
    let jump = 0, off = 0;
    for (let i = 1; i < fr.length; i++) jump = Math.max(jump, Math.abs(fr[i] - fr[i - 1]));
    for (const f of fr) off = Math.max(off, Math.abs(f - 0.5));
    const zoomFrames = rec.filter((r) => r.zoom).length;
    const ratio = (rec[rec.length - 1].t1 - rec[rec.length - 1].t0) / (rec[0].t1 - rec[0].t0);
    c.ok(zoomFrames > 5 && ratio < 0.4 && jump < 0.02 && off < 0.05, `follow 'center': a wheel zoom (span ×${ratio.toFixed(3)} over ${zoomFrames} frames) keeps the playhead centered (largest jump ${(jump * b.width).toFixed(1)} px, off center ≤ ${(off * b.width).toFixed(1)} px)`);
    report.checks.followCenterZoom = { frames: rec.length, zoomFrames, ratio, maxJumpPx: jump * b.width, maxOffCenterPx: off * b.width };
  }

  // ---- Follow 'page' holds while the user looks elsewhere -----------------
  // Review: panning or zooming the playhead off screen during playback was
  // undone on the next frame (the page flip fired whenever t < t0).
  console.log("follow 'page' holds after a user pan");
  {
    const f = await page.evaluate(async () => {
      const { view: v, grid: g } = window.__tl;
      const nf = () => new Promise((r) => requestAnimationFrame(r));
      v.setBeatRange(60, 84);
      v.drawNow({ force: true });
      const a = v.t0 + v.span * 0.25, start = performance.now();
      let speed = 1;
      v.setPlayheadSource(() => a + ((performance.now() - start) / 1000) * speed);
      v.setFollow('page');
      await nf(); await nf();
      const r = { before: [v.t0, v.t1] };
      // Look ahead: 1.2 pages later. The playhead is now left of the view.
      v.panBy(v.width * 1.2);
      const ahead = [v.t0, v.t1];
      for (let i = 0; i < 10; i++) await nf();
      r.ahead = ahead;
      r.afterAhead = [v.t0, v.t1];
      r.heldAhead = v.followHeld;
      // Look behind with a drag-like wheel pan: still held.
      v.panBy(-v.width * 2.5);
      const behind = [v.t0, v.t1];
      for (let i = 0; i < 10; i++) await nf();
      r.behind = behind;
      r.afterBehind = [v.t0, v.t1];
      // Let the playhead catch up with a page the user chose: once it is inside,
      // the follow resumes and flips at the right edge again.
      speed = 0; // freeze (at a) to read the resume deterministically
      await nf();
      v.setTimeRange(a - v.span * 0.5, a + v.span * 0.5);
      for (let i = 0; i < 3; i++) await nf();
      r.resumedInside = !v.followHeld;
      // A new play run (setPlayheadSource) clears a hold too.
      v.panBy(v.width * 3);
      r.heldAgain = v.followHeld;
      v.setPlayheadSource(() => v.playhead ?? a);
      r.clearedByRun = !v.followHeld;
      // Without a hold, a playhead off screen still pages back (loop wrap).
      const t0 = v.t0;
      for (let i = 0; i < 3; i++) await nf();
      r.wrapFlip = v.t0 !== t0 && v.playhead >= v.t0 && v.playhead <= v.t1;
      v.setPlayheadSource(null);
      v.setPlayhead(null);
      return r;
    });
    const same = (x, y) => Math.abs(x[0] - y[0]) < 1e-9 && Math.abs(x[1] - y[1]) < 1e-9;
    c.ok(same(f.ahead, f.afterAhead) && f.heldAhead, `follow 'page': a pan 1.2 pages ahead stays put for 10 frames while playing (${f.ahead.map((x) => x.toFixed(2)).join('–')} → ${f.afterAhead.map((x) => x.toFixed(2)).join('–')} s)`);
    c.ok(same(f.behind, f.afterBehind), 'follow \'page\': a pan behind the playhead stays put too');
    c.ok(f.resumedInside, "follow 'page' resumes once the playhead is inside the user's page");
    c.ok(f.heldAgain && f.clearedByRun, 'a new play run (setPlayheadSource) clears the hold');
    c.ok(f.wrapFlip, 'without a hold, a playhead off screen still pages back into view (loop wrap)');
    report.checks.followHold = f;
  }

  // ---- Resize: min span re-applied, onRangeChange fires --------------------
  console.log('resize: min span and onRangeChange');
  {
    const r = await page.evaluate(async () => {
      const { TimelineView } = await import('/src/ui/canvas/timeline.js');
      const { peaks, grid } = window.__tl;
      const nf = () => new Promise((res) => requestAnimationFrame(res));
      const host = document.createElement('div');
      Object.assign(host.style, { position: 'fixed', left: '0', top: '0', width: '1200px', height: '200px', display: 'none', zIndex: 60 });
      document.body.append(host);
      let calls = 0;
      const v = new TimelineView(host, { onRangeChange: () => { calls++; } });
      try {
        v.setAudio(peaks);
        v.setGrid(grid);
        v.setBeatRange(100, 100.0001);
        await nf(); await nf();
        const hidden = { width: v.width, spp: v.samplesPerPixel };
        calls = 0;
        host.style.display = 'block';
        await nf(); await nf(); await nf();
        const shown = { width: v.width, spp: v.samplesPerPixel, calls };
        // Same range, wider host: the mapping changes, onRangeChange fires.
        v.setTimeRange(36, 89);
        await nf(); await nf();
        calls = 0;
        const span = v.span;
        host.style.width = '800px';
        await nf(); await nf(); await nf();
        const narrowed = { width: v.width, calls, spanSame: Math.abs(v.span - span) < 1e-9 };
        // Deepest zoom at 800 px, then widen: re-clamped to 0.1 spp.
        v.setTimeRange(100, 100);
        await nf();
        const deep = v.samplesPerPixel;
        host.style.width = '1400px';
        await nf(); await nf(); await nf();
        return { hidden, shown, narrowed, deep, widened: v.samplesPerPixel, w: v.width };
      } finally {
        v.dispose();
        host.remove();
      }
    });
    c.ok(r.hidden.width === 1 && r.shown.width === 1200 && r.shown.spp >= 0.1 - 1e-9 && r.shown.calls >= 1, `a range set in a hidden host is re-clamped when shown (spp ${r.shown.spp.toFixed(4)}, floor 0.1; onRangeChange ×${r.shown.calls})`);
    c.ok(r.narrowed.width === 800 && r.narrowed.calls >= 1 && r.narrowed.spanSame, `a resize to a new width fires onRangeChange (×${r.narrowed.calls}) and keeps a normal range`);
    c.ok(near(r.deep, 0.1, 1e-6) && r.widened >= 0.1 - 1e-9 && r.w === 1400, `deepest zoom stays at the 0.1 spp floor after widening (${r.deep.toFixed(4)} → ${r.widened.toFixed(4)})`);
    report.checks.resize = r;
  }

  // ---- The view's DEFAULT configuration (a second view, no options) --------
  // The trial runs dragPan 'primary'; screens mostly keep the default 'middle'.
  console.log('default pointer config (second view, no options), dispose');
  {
    await page.evaluate(async () => {
      const { TimelineView } = await import('/src/ui/canvas/timeline.js');
      const { peaks, grid, song } = window.__tl;
      const host = document.createElement('div');
      host.id = 'host2';
      Object.assign(host.style, { position: 'fixed', left: '20px', top: '140px', width: '900px', height: '300px', zIndex: 50, background: '#000' });
      document.body.append(host);
      const v = new TimelineView(host);
      v.setAudio(peaks);
      v.setGrid(grid);
      v.setSections(song.sections);
      v.setBeatRange(47, 115);
      const log = (window.__v2log = { ups: [], leaves: 0, moves: 0 });
      v.onPointerUp = (p) => log.ups.push({ x: p.x, y: p.y, click: p.click, claimed: p.claimed, panned: p.panned, cancelled: p.cancelled, moved: p.moved, movedX: p.movedX, movedY: p.movedY, area: p.area });
      v.onPointerLeave = () => log.leaves++;
      v.onPointerMove = () => log.moves++;
      window.__v2 = v;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const v2 = () => page.evaluate(() => { const v = window.__v2; return { t0: v.t0, t1: v.t1, drag: v._drag, hoverX: v.hoverX, log: JSON.parse(JSON.stringify(window.__v2log)), dpan: v.opts.dragPan }; });
    const hb = await page.evaluate(() => { const r = window.__v2.dynamicCanvas.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; });
    let a = await v2();
    c.eq(a.dpan, 'middle', 'second view uses the default dragPan');
    // Unclaimed primary press, dragged off the canvas (down, across the page) and released there.
    await page.mouse.move(hb.left + 400, hb.top + 150);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(hb.left + 400 - 20 * i, hb.top + 150 + 40 * i);
    const offHover = (await v2()).hoverX;
    await page.mouse.up();
    await frames2(page);
    let z = await v2();
    c.ok(z.log.ups.length === 1 && !z.log.ups[0].claimed && !z.log.ups[0].click && !z.log.ups[0].cancelled && z.log.ups[0].area === null,
      `default config: an unclaimed primary press released off the canvas still gets exactly one onPointerUp (${JSON.stringify(z.log.ups)})`);
    c.ok(z.drag === null && z.hoverX === null && offHover === null && z.log.leaves >= 1, `…and leaves no drag state or hover line behind (drag ${JSON.stringify(z.drag)}, hover ${z.hoverX}, leaves ${z.log.leaves})`);
    c.ok(z.t0 === a.t0 && z.t1 === a.t1, 'default config: a primary drag does not pan');
    await page.mouse.move(hb.left + 500, hb.top + 100);
    await frames2(page);
    const inside = (await v2()).hoverX;
    await page.mouse.move(hb.left + 500, hb.top + hb.height + 60);
    await frames2(page);
    z = await v2();
    c.ok(inside === 500 && z.hoverX === null, `the hover follows the pointer back in and clears on leave (${inside} → ${z.hoverX})`);
    await page.screenshot({ path: path.join(OUT, 'timeline-default-view-after-release.png') });
    // A plain click.
    await page.mouse.click(hb.left + 300, hb.top + 120);
    await frames2(page);
    z = await v2();
    const clickUp = z.log.ups[z.log.ups.length - 1];
    c.ok(z.log.ups.length === 2 && clickUp.click && clickUp.moved === 0, `a click gets one onPointerUp with p.click (${JSON.stringify(clickUp)})`);
    // A claimed drag straight down (a block dragged to another lane): not a click.
    await page.evaluate(() => { window.__v2.onPointerDown = () => true; });
    await page.mouse.move(hb.left + 300, hb.top + 100);
    await page.mouse.down();
    for (let i = 1; i <= 6; i++) await page.mouse.move(hb.left + 300, hb.top + 100 + 5 * i);
    await page.mouse.up();
    await frames2(page);
    z = await v2();
    const vUp = z.log.ups[z.log.ups.length - 1];
    c.ok(vUp.claimed && !vUp.click && vUp.moved === 30 && vUp.movedX === 0 && vUp.movedY === 30, `a claimed vertical drag of 30 px is not a click (moved ${vUp.moved}, movedX ${vUp.movedX}, movedY ${vUp.movedY}, click ${vUp.click})`);
    c.ok(z.t0 === a.t0 && z.t1 === a.t1, 'a claimed drag never pans');
    // Middle drag pans by default; a vertical wobble before it does not.
    await page.evaluate(() => { window.__v2.onPointerDown = null; });
    a = await v2();
    await page.mouse.move(hb.left + 600, hb.top + 150);
    await page.mouse.down({ button: 'middle' });
    for (let i = 1; i <= 8; i++) await page.mouse.move(hb.left + 600 - 25 * i, hb.top + 150 + (i % 2) * 2);
    await page.mouse.up({ button: 'middle' });
    await frames2(page);
    z = await v2();
    const panPx = ((z.t0 - a.t0) / (a.t1 - a.t0)) * hb.width;
    const pUp = z.log.ups[z.log.ups.length - 1];
    c.ok(near(panPx, 200, 0.5) && pUp.panned && !pUp.click, `default config: a middle drag pans 200 px (${panPx.toFixed(2)} px) and reports p.panned`);
    // dispose() is final: a late invalidate, playhead source or drawNow does nothing.
    const d = await page.evaluate(async () => {
      const v = window.__v2;
      v.dispose();
      const s0 = v.stats.staticDraws, d0 = v.stats.dynamicDraws;
      v.invalidate();
      v.setPlayheadSource(() => performance.now() / 1000);
      v.setTimeRange(10, 20);
      v.setPlayhead(15);
      v.drawNow({ force: true });
      let threw = null;
      try { v.chips; v.hitChip(10, 10); v.hitBeat(100); v.dispose(); } catch (e) { threw = String(e); }
      await new Promise((r) => setTimeout(r, 300));
      const out = { staticDraws: v.stats.staticDraws - s0, dynamicDraws: v.stats.dynamicDraws - d0, raf: v._raf, inDom: !!document.querySelector('#host2 .timeline'), threw, disposed: v.disposed };
      document.getElementById('host2').remove();
      return out;
    });
    c.ok(d.staticDraws === 0 && d.dynamicDraws === 0 && d.raf === 0 && !d.inDom && d.threw === null && d.disposed, `dispose is final: no frame loop or draws after a late setPlayheadSource/invalidate (${JSON.stringify(d)})`);
    report.checks.defaults = { panPx, vertical: vUp, dispose: d };
  }

  // ---- Short viewports: lanes shrink instead of leaving the canvas ---------
  console.log('short viewports (live resize)');
  {
    const out = [];
    for (const [w, hgt] of [[1366, 260], [1366, 200], [1920, 1080]]) {
      await page.setViewportSize({ width: w, height: hgt });
      await frames2(page);
      await frames2(page);
      const r = await page.evaluate(() => {
        const v = window.__tl.view, L = v.layout;
        const last = L.lanes[L.lanes.length - 1];
        return { vh: v.height, vw: v.width, sh: v.staticCanvas.height, waveH: L.wave.h, lanes: L.lanes.map((l) => [l.y, l.h]), bottom: last.y + last.h, overflow: L.overflow, budget: L.laneBudget, laneAtBottom: v.laneAt(v.height - 1)?.id ?? null };
      });
      out.push({ w, hgt, ...r });
      if (hgt === 260) await shot('short-260');
      c.ok(r.bottom <= r.vh && r.lanes.every(([y, hh]) => y + hh <= r.vh), `${w}×${hgt}: no lane below the canvas (view ${r.vh} px, lanes end at ${r.bottom}, overflow ${r.overflow}, budget ${r.budget})`);
    }
    c.ok(out[0].overflow > 0 && out[0].lanes.every(([, hh]) => hh >= 10) && out[0].laneAtBottom === 2, `1366×260: both lanes still visible and hit-testable, shrunk (${JSON.stringify(out[0].lanes)})`);
    c.ok(out[2].overflow === 0 && out[2].lanes.every(([, hh]) => hh === 34), '1920×1080: lanes at their requested 34 px');
    report.checks.shortViewports = out;
  }

  // ---- Frame timing at 1920 ----------------------------------------------
  console.log(`frame timing at 1920×1080 (${HEADED ? 'headed' : 'headless'} Chrome, ${FRAMES} frames per run)`);
  {
    const R = await ladder(page);
    report.at1920.static = await benchStatic(page, R);
    report.at1920.frames = await timings(page, R, [{ name: 'pan', opts: { kind: 'pan' } }, { name: 'playhead:page', opts: { kind: 'playhead', follow: 'page' } }]);
    Object.assign(report.at1920.frames, await timings(page, { sections: R.sections, raw60: R.raw60 }, [{ name: 'playhead:center', opts: { kind: 'playhead', follow: 'center' } }]));
    // Dense subdivisions at sample level stay bounded by pixels.
    report.at1920.subStatic = await page.evaluate(async (r) => {
      const v = window.__tl.view;
      v.setSubdivision(3072);
      const res = await window.__tl.benchStatic({ t0: r[0], t1: r[1], n: 60 });
      res.subLines = v.stats.subLines;
      v.setSubdivision(null);
      return res;
    }, R.beat);
    for (const [k, r] of Object.entries(report.at1920.static)) c.ok(r.p95 < 4, `static redraw ${k} at full width p95 ${r.p95} ms < 4 ms`);
    for (const [k, r] of Object.entries(report.at1920.frames)) {
      c.ok(r.raf.p95 < 20, `${k}: rAF interval p95 ${r.raf.p95} ms (60 fps)`);
      if (r.static.n) c.ok(r.static.p95 < 4, `${k}: static draw p95 ${r.static.p95} ms`);
      c.ok(!(r.dynamic.p95 > 1), `${k}: dynamic draw p95 ${r.dynamic.p95} ms`);
    }
    c.ok(report.at1920.subStatic.p95 < 4, `1/3072 subdivision at one-beat zoom: static p95 ${report.at1920.subStatic.p95} ms (${report.at1920.subStatic.subLines} lines)`);
  }

  // ---- Sample-line probe (reads pixels, so after the timing runs) ---------
  console.log('sample-line probe');
  {
    const R = await ladder(page);
    const p = await page.evaluate((r) => {
      const { view: v } = window.__tl;
      v.setNotes(null);
      v.setTimeRange(r[0], r[1]);
      v.drawNow({ force: true });
      const out = [];
      for (const f of [0.1, 0.23, 0.37, 0.5, 0.61, 0.74, 0.88]) out.push(window.__tl.probeColumn(Math.round(v.width * f) + 0.25));
      return out;
    }, R.sample);
    const misses = p.filter((q) => !q.rows.some((y) => Math.abs(y - q.expectY) <= 2.5));
    c.ok(misses.length === 0, `sample line passes through every probed sample (${p.length - misses.length}/${p.length}; ${p.map((q) => `${q.value.toFixed(3)}@${Math.round(q.expectY)}`).join(' ')})`);
    // Deepest zoom (spp 0.1): Peaks.draw holds the nearest sample, 10 px a step.
    const deep = await page.evaluate(() => {
      const { view: v } = window.__tl;
      const c0 = window.__tl.grid.timeAt(100.5);
      v.setTimeRange(c0, c0); // collapses to the minimum span
      v.drawNow({ force: true });
      const out = [];
      for (const f of [0.15, 0.4, 0.65, 0.9]) out.push(window.__tl.probeColumn(Math.round(v.width * f) + 0.25));
      return { spp: v.samplesPerPixel, probes: out };
    });
    const dm = deep.probes.filter((q) => !q.rows.some((y) => Math.abs(y - q.expectY) <= 2.5));
    c.ok(near(deep.spp, 0.1, 1e-6) && dm.length === 0, `deepest zoom (spp ${deep.spp.toFixed(3)}) draws every probed sample (${deep.probes.length - dm.length}/${deep.probes.length})`);
    report.checks.sampleProbe = p.map((q) => ({ sample: q.sample, value: q.value, expectY: q.expectY, nearest: Math.min(...q.rows.map((y) => Math.abs(y - q.expectY))) }));
  }

  // ---- No grid: the slice editor's clip view --------------------------------
  console.log('clip mode (no grid)');
  {
    const d = await page.evaluate(() => window.__tl.clipMode());
    await frames2(page);
    const r = await page.evaluate(() => {
      const v = window.__tl.view;
      return {
        t0: v.t0, t1: v.t1, pos: v.xToPos(100), posX: v.posToX(1), beat: v.hitBeat(100), sub: v.hitSubdivision(100, 4), chips: v.chips.length,
        lines: v.stats.beatLines + v.stats.downbeatLines + v.stats.subLines, mode: v.stats.waveMode, lanes: v.layout.lanes.length,
        waveH: v.layout.wave.h, h: v.height, sel: v.selection, cursorX: v.timeToX(1.784), round: Math.abs(v.timeToX(v.xToTime(333.3)) - 333.3),
      };
    });
    c.ok(r.t0 === 0 && near(r.t1, d.duration, 1e-9), `clip mode shows the whole clip (${r.t1.toFixed(3)} s)`);
    c.ok(Number.isNaN(r.pos) && Number.isNaN(r.posX) && r.beat === null && r.sub === null && r.chips === 0, 'no grid: beat mapping is NaN and beat/subdivision/chip hits are null');
    c.ok(r.lines === 0 && r.mode === 'peaks' && r.lanes === 0 && r.waveH === r.h - 22, 'no grid: ruler instead of beat lines, wave fills the height without lanes');
    c.ok(r.round < 1e-9, 'clip mode time mapping round-trips');
    await page.mouse.move(0, 0);
    await shot('1920-clip');
  }

  // ---- 1366×768 ------------------------------------------------------------
  console.log('1366×768');
  {
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.reload();
    c.ok(!(await waitReady(page)), 'reloaded at 1366×768');
    report.at1366.coldStatic = await coldDraws(page);
    report.at1366.geometry = await geometry(page, '1366');
    report.at1366.ladder = await zoomLadder(page, shot, '1366');
    await page.evaluate(() => window.__tl.beatZoom(100));
    await settle(page);
    await page.evaluate(() => window.__tl.view.setCursor(100.75));
    await frames2(page);
    await shot('1366-beatzoom');
    const R = await ladder(page);
    report.at1366.static = await benchStatic(page, { whole: R.whole, raw60: R.raw60, sample: R.sample });
    report.at1366.frames = await timings(page, { sections: R.sections, raw60: R.raw60 }, [{ name: 'pan', opts: { kind: 'pan' } }]);
    for (const [k, r] of Object.entries(report.at1366.frames)) c.ok(r.raf.p95 < 20 && r.static.p95 < 4, `1366 ${k}: rAF p95 ${r.raf.p95} ms, static p95 ${r.static.p95} ms`);
  }

  // ---- deviceScaleFactor 2 ---------------------------------------------------
  console.log('deviceScaleFactor 2');
  {
    ctx2 = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: 1366, height: 768 } });
    const p2 = await ctx2.newPage();
    const logs2 = [];
    p2.on('console', (m) => logs2.push(`[${m.type()}] ${m.text()}`));
    p2.on('pageerror', (e) => logs2.push(`[pageerror] ${e.message}`));
    await p2.goto(`http://127.0.0.1:${PORT}${URL_PATH}`);
    c.ok(!(await waitReady(p2)), 'loaded at DPR 2');
    report.dpr2.coldStatic = await coldDraws(p2);
    report.dpr2.geometry = await geometry(p2, 'dpr2');
    report.dpr2.reattach = await reattach(p2, 'dpr2');
    c.eq(report.dpr2.geometry.dpr, 2, 'devicePixelRatio is 2');
    report.dpr2.ladder = await zoomLadder(p2, shotOf(p2), 'dpr2', { shots: false });
    // A real click still lands on the right beat: pointer math is in CSS px.
    await p2.evaluate(() => { window.__tl.view.showSections(2, 2); });
    await settle(p2);
    const b = await box(p2);
    const x = await p2.evaluate(() => window.__tl.view.posToX(60));
    await p2.mouse.click(b.left + x, b.top + 22 + 200);
    await settle(p2);
    const s = await p2.evaluate(() => ({ ...window.__tl.view.getBeatRange(), cursor: window.__tl.view.cursorPos }));
    c.ok(near(s.p0, 59, 1e-6) && s.cursor === 60, `DPR 2: click on beat line 60 → beat zoom 59..61 (${s.p0.toFixed(4)})`);
    await shotOf(p2)('dpr2-beatzoom');
    await p2.evaluate(() => { window.__tl.leaveBeatZoom(); window.__tl.view.showAll(); });
    await settle(p2);
    await shotOf(p2)('dpr2-whole');
    const R = await ladder(p2);
    report.dpr2.static = await benchStatic(p2, { whole: R.whole, raw60: R.raw60, beat: R.beat, sample: R.sample });
    report.dpr2.frames = await timings(p2, { raw60: R.raw60, whole: R.whole }, [{ name: 'pan', opts: { kind: 'pan' } }]);
    for (const [k, r] of Object.entries(report.dpr2.static)) c.ok(r.p95 < 4, `DPR 2 static redraw ${k} (${r.width}×2 device px) p95 ${r.p95} ms`);
    for (const [k, r] of Object.entries(report.dpr2.frames)) c.ok(r.raf.p95 < 20, `DPR 2 ${k}: rAF p95 ${r.raf.p95} ms`);
    const e2 = errorsOf(logs2);
    c.eq(e2, [], 'no console errors at DPR 2');
    await ctx2.close();
    ctx2 = null;
  }

  const errs = errorsOf(logs);
  c.eq(errs, [], 'no console or page errors');
} catch (e) {
  c.ok(false, `e2e threw: ${e?.stack || e}`);
} finally {
  if (ctx2) await ctx2.close().catch(() => {});
  if (app) await app.close().catch(() => {});
  fs.writeFileSync(path.join(OUT, 'timeline-report.json'), `${JSON.stringify(report, null, 1)}\n`);
}
const res = c.done();
if (res.fails.length) process.exitCode = 1;
