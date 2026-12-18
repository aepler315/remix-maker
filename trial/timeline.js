// Timeline trial page: TimelineView (src/ui/canvas/timeline.js) on the
// fixture song, with the interactions the three screens will build on top of
// it (beat zoom with subdivisions, chips, free placement, follow playback)
// and in-page measurement hooks for tools/e2e/timeline.mjs:
//   window.__tl = { ready, error, view, grid, song, peaks, buffer, loadMs,
//                   measure(opts), benchStatic(opts), probeColumn(x), log }

import { TimelineView } from '../src/ui/canvas/timeline.js';
import { Peaks } from '../src/ui/canvas/peaks.js';
import { BeatGrid } from '../src/core/grid.js';
import { detectedMelody } from '../src/core/melody.js';
import { formatPosition, nextSubdivision } from '../src/core/positions.js';
import { fmtTime } from '../src/ui/dom.js';

const $ = (id) => document.getElementById(id);
const T = { ready: false, error: null, log: [] };
window.__tl = T;

const LANES = [
  { id: 1, height: 34, label: '1', active: true },
  { id: 2, height: 34, label: '2' },
];

// Demo placements so the overlay hooks have something to draw: the eight
// syllables of the running example, one per beat from section C, plus a
// second voice at fractional positions.
const LABELS = ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch'];
const BLOCKS = [];
for (let k = 0; k < 32; k++) BLOCKS.push({ voice: 1, pos: 47 + k, len: 0.9, label: LABELS[k % 8], clip: 1 });
for (let k = 0; k < 12; k++) BLOCKS.push({ voice: 2, pos: 49.75 + k * 2.5, len: 0.4, label: LABELS[(k * 3) % 8], clip: 2 });

function quantile(a, q) {
  if (!a.length) return NaN;
  const s = Float64Array.from(a).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
}
const r2 = (v) => Math.round(v * 100) / 100;
function summary(a) {
  return { n: a.length, p50: r2(quantile(a, 0.5)), p95: r2(quantile(a, 0.95)), max: r2(a.length ? Math.max(...a) : NaN) };
}
const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

async function main() {
  const t0 = performance.now();
  const [song, bytes] = await Promise.all([
    fetch('/fixtures/hyrule_castle.song.json').then((r) => { if (!r.ok) throw new Error(`song.json ${r.status}`); return r.json(); }),
    fetch('/fixtures/hyrule_castle.flac').then((r) => { if (!r.ok) throw new Error(`flac ${r.status}`); return r.arrayBuffer(); }),
  ]);
  const tFetch = performance.now();
  const buffer = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(bytes);
  const tDecode = performance.now();
  const chans = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) chans.push(buffer.getChannelData(c));
  const peaks = new Peaks(chans, buffer.sampleRate);
  const tPeaks = performance.now();
  const grid = new BeatGrid(song.beats);

  const colors = getComputedStyle(document.documentElement);
  const clipColor = (n) => colors.getPropertyValue(`--clip-${n}`).trim() || '#5aa9ff';

  let preZoom = null;          // range before a beat zoom (Esc restores it)
  let sectionPair = 0;
  let free = false;            // Alt-drag in progress

  const view = new TimelineView($('host'), {
    lanes: LANES,
    dragPan: 'primary',
    onPointerDown(p) {
      if (p.button !== 0) return false;
      // A press while a zoom animation runs (the second click of a double-click
      // on a beat line, a quick second click) is swallowed: the animation was
      // started by the first click and lands where it was going.
      if (p.animating) return true;
      if (p.chip) { sectionPair = p.chip.index; view.showSections(p.chip.index, 2, { animate: 220 }); return true; }
      if (p.altKey && Number.isFinite(p.pos)) { free = true; view.setCursor(p.pos); return true; }
      if (view.subdivision) {
        const s = p.sub;
        if (s) { view.setCursor(s.pos); return true; }
        return false;
      }
      const b = p.beat;
      if (b && p.area !== 'header') { beatZoom(b.index); return true; }
      return false;
    },
    onPointerMove(p) {
      if (p.dragging && free && Number.isFinite(p.pos)) view.setCursor(p.pos);
    },
    onPointerUp(p) {
      free = false;
      if (p.click && !p.claimed && Number.isFinite(p.pos) && p.area !== 'header') {
        const n = view.subdivision || 1;
        view.setCursor(Math.round(p.pos * n) / n);
      }
      updateReadout();
    },
    onWheel(p, e) {
      // The editor's beat zoom: the wheel walks the subdivision ladder.
      if (!view.subdivision || e.ctrlKey) return false;
      const dir = e.deltaY < 0 ? +1 : -1;
      view.setSubdivision(nextSubdivision(view.subdivision, dir));
      updateReadout();
      return true;
    },
    onRangeChange: () => updateReadout(),
    onDrawStatic: drawBlocks,
    onDrawDynamic: drawHover,
  });
  view.setAudio(peaks, buffer.duration);
  view.setGrid(grid);
  view.setSections(song.sections);
  view.setNotes(detectedMelody(song));
  view.setFollow('page');
  view.showAll();

  function beatZoom(k) {
    if (!preZoom) preZoom = view.getTimeRange();
    view.setBeatRange(k - 1, k + 1, { animate: 220 });
    view.setSubdivision(view.subdivision || 4);
    view.setCursor(k);
  }
  function leaveBeatZoom() {
    if (preZoom) view.setTimeRange(preZoom.t0, preZoom.t1, { animate: 220 });
    preZoom = null;
    view.setSubdivision(null);
  }

  function drawBlocks(ctx, v) {
    const L = v.layout;
    ctx.font = `600 11px ${v.colors.font}`;
    ctx.textBaseline = 'middle';
    for (const b of BLOCKS) {
      const lane = L.lanes.find((l) => l.id === b.voice);
      if (!lane || lane.h < 6) continue;
      const x0 = v.posToX(b.pos), x1 = v.posToX(b.pos + b.len);
      if (x1 < 0 || x0 > L.width) continue;
      ctx.fillStyle = clipColor(b.clip);
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      ctx.roundRect(x0, lane.y + 4, Math.max(2, x1 - x0), lane.h - 8, 4);
      ctx.fill();
      ctx.globalAlpha = 1;
      if (x1 - x0 > 26) {
        ctx.fillStyle = '#0f1116';
        ctx.fillText(b.label, Math.max(x0, v.laneLabelInset) + 5, lane.y + lane.h / 2);
      }
    }
  }

  function drawHover(ctx, v) {
    if (v.hoverX == null || !Number.isFinite(v.xToPos(v.hoverX))) return;
    const x = v.hoverX;
    const text = `${formatPosition(v.xToPos(x))} · ${fmtTime(v.xToTime(x))}`;
    ctx.font = `11px ${v.colors.mono}`;
    const w = ctx.measureText(text).width + 10;
    const y = v.layout.wave.y + v.layout.wave.h - 22;
    const bx = Math.min(v.width - w - 2, x + 8);
    ctx.fillStyle = 'rgba(15, 17, 22, 0.85)';
    ctx.fillRect(bx, y, w, 18);
    ctx.fillStyle = v.colors.text;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + 5, y + 9);
  }

  // ---- Toolbar ----
  const sections = song.sections;
  $('all').onclick = () => { preZoom = null; view.setSubdivision(null); view.showAll({ animate: 250 }); };
  $('prev').onclick = () => { sectionPair = Math.max(0, sectionPair - 2); view.showSections(sectionPair, 2, { animate: 250 }); };
  $('next').onclick = () => { sectionPair = Math.min(sections.length - 1, sectionPair + 2); view.showSections(sectionPair, 2, { animate: 250 }); };
  $('beat').onclick = () => beatZoom(Math.round(view.cursorPos ?? (view.getBeatRange().p0 + view.getBeatRange().p1) / 2));
  $('sample').onclick = () => {
    const c = grid.timeAt(Math.round(view.cursorPos ?? 100));
    const span = (view.width * 0.5) / buffer.sampleRate;
    view.setTimeRange(c - span / 2, c + span / 2, { animate: 250 });
  };
  $('subLess').onclick = () => { view.setSubdivision(view.subdivision ? (view.subdivision <= 2 ? null : nextSubdivision(view.subdivision, -1)) : null); updateReadout(); };
  $('subMore').onclick = () => { view.setSubdivision(view.subdivision ? nextSubdivision(view.subdivision, +1) : 2); updateReadout(); };
  $('notes').onclick = (e) => { const on = e.currentTarget.classList.toggle('active'); view.setNotes(on ? detectedMelody(song) : null); };
  $('lanes').onclick = (e) => { const on = e.currentTarget.classList.toggle('active'); view.setLanes(on ? LANES : []); };
  $('follow').onchange = (e) => view.setFollow(e.target.value || null);

  // ---- Playback (Web Audio; the playhead polls the audio clock) ----
  let ac = null, src = null;
  function stop() {
    if (src) { try { src.stop(); } catch { /* already stopped */ } src = null; }
    view.setPlayheadSource(null);
    $('play').textContent = 'Play';
  }
  function play() {
    ac = ac || new AudioContext();
    stop();
    const from = Math.max(0, view.cursorPos != null ? grid.timeAt(view.cursorPos) : view.t0);
    src = ac.createBufferSource();
    src.buffer = buffer;
    src.connect(ac.destination);
    const at = ac.currentTime + 0.03;
    src.start(at, from);
    src.onended = () => { if (src) stop(); };
    view.setPlayheadSource(() => from + Math.max(0, ac.currentTime - at));
    $('play').textContent = 'Stop';
  }
  $('play').onclick = () => (src ? stop() : play());
  T.play = play;
  T.stop = stop;

  document.addEventListener('keydown', (e) => {
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    if (e.key === 'Escape') leaveBeatZoom();
    else if (e.key === 'z' || e.key === 'Z') $('all').click();
    else if (e.key === 'PageDown') $('next').click();
    else if (e.key === 'PageUp') $('prev').click();
    else if (e.key === ' ') $('play').click();
    else return;
    e.preventDefault();
  });

  // What the screen tells the user when the lattice is too dense to draw whole.
  function subNote(n, k) {
    if (k === 1) return '';
    if (k === 0) return ' (lines too dense to show, zoom in)';
    return n % k === 0 ? ` (lines shown: 1/${n / k})` : ` (every ${k} lines shown)`;
  }

  function updateReadout() {
    // The line counts come from the draw: draw any pending change first.
    view.drawNow();
    const st = view.stats;
    const { p0, p1 } = view.getBeatRange();
    $('readout').replaceChildren(...[
      ['range', `${fmtTime(view.t0)} – ${fmtTime(view.t1)} (${view.span < 1 ? `${(view.span * 1000).toFixed(1)} ms` : `${view.span.toFixed(2)} s`})`],
      ['beats', `${p0.toFixed(2)} – ${p1.toFixed(2)}`],
      ['spp', st.spp < 10 ? st.spp.toFixed(2) : Math.round(st.spp)],
      ['wave', st.waveMode],
      ['sub', view.subdivision ? `1/${view.subdivision}${subNote(view.subdivision, st.subStride)}` : '–'],
      ['cursor', view.cursorPos != null ? formatPosition(view.cursorPos) : '–'],
      ['static', `${st.staticMs.toFixed(2)} ms`],
      ['lines', `${st.beatLines}+${st.downbeatLines}+${st.subLines}`],
    ].map(([k, v]) => {
      const s = document.createElement('span');
      s.append(`${k} `);
      const b = document.createElement('b');
      b.textContent = String(v);
      s.append(b);
      return s;
    }));
  }

  // ---- Measurement hooks (tools/e2e/timeline.mjs) ----

  /**
   * Frame timing for one scenario over `frames` animation frames:
   *   kind 'pan'      the range swings sinusoidally by ±amp of its span (a
   *                   static redraw every frame, as in a drag pan);
   *   kind 'playhead' a playhead at `speed`× real time from the range start,
   *                   with view.setFollow(follow) (dynamic only, plus page flips).
   * Returns rAF interval and per-draw costs (static, dynamic) as p50/p95/max.
   */
  T.measure = async ({ kind = 'pan', t0: a, t1: b, frames = 240, amp = 0.2, follow = 'page', speed = 1 }) => {
    stop();
    view.setFollow(follow);
    view.setTimeRange(a, b);
    view.drawNow({ force: true });
    await nextFrame(); await nextFrame();
    view.drainTimings();
    const span = b - a;
    const intervals = [];
    const staticBefore = view.stats.staticDraws;
    let start = 0, last = 0;
    if (kind === 'playhead') {
      view.setPlayheadSource(() => a + ((performance.now() - start) / 1000) * speed);
    }
    await new Promise((resolve) => {
      let i = 0;
      const tick = (now) => {
        if (!start) start = now;
        if (last) intervals.push(now - last);
        last = now;
        if (kind === 'pan') {
          const off = amp * span * Math.sin((2 * Math.PI * i) / 120);
          view.setTimeRange(a + off, b + off);
        }
        if (++i <= frames) requestAnimationFrame(tick); else resolve();
      };
      requestAnimationFrame(tick);
    });
    view.setPlayheadSource(null);
    view.setPlayhead(null);
    await nextFrame();
    const tm = view.drainTimings();
    return {
      kind, span, frames, spp: r2(view.samplesPerPixel), width: view.width, dpr: view.dpr,
      raf: summary(intervals), longFrames: intervals.filter((x) => x > 25).length,
      static: summary(tm.static), dynamic: summary(tm.dynamic), staticDraws: view.stats.staticDraws - staticBefore,
    };
  };

  /** n synchronous static redraws of one range (JS cost; raster is deferred). */
  T.benchStatic = async ({ t0: a, t1: b, n = 60 }) => {
    view.setTimeRange(a, b);
    view.drawNow({ force: true });
    await nextFrame();
    view.drainTimings();
    // performance.now() is coarsened to 0.1 ms, so the mean comes from one
    // timer around the whole loop.
    const t = performance.now();
    for (let i = 0; i < n; i++) { view.invalidateStatic(); view.drawNow(); }
    const mean = (performance.now() - t) / n;
    await nextFrame();
    const tm = view.drainTimings();
    return { span: b - a, spp: r2(view.samplesPerPixel), width: view.width, dpr: view.dpr, waveMode: view.stats.waveMode, mean: Math.round(mean * 1000) / 1000, ...summary(tm.static) };
  };

  /**
   * n static redraws of one range, each followed by a 1 px getImageData so
   * Chrome rasterises the recorded commands before the clock stops: `js` is
   * the recording alone, `flushed` recording + raster + the readback (the
   * readback by itself is `readback`). An upper bound: repeated readbacks can
   * move the canvas off the GPU, so run it after every other timing at a size.
   */
  T.benchFlushed = async ({ t0: a, t1: b, n = 30 }) => {
    const ctx = view.staticCanvas.getContext('2d');
    view.setTimeRange(a, b);
    view.drawNow({ force: true });
    ctx.getImageData(0, 0, 1, 1);
    const js = [], flushed = [], readback = [];
    for (let i = 0; i < n; i++) {
      const r0 = performance.now();
      ctx.getImageData(0, 0, 1, 1);
      readback.push(performance.now() - r0);
      const t1 = performance.now();
      view.invalidateStatic();
      view.drawNow();
      const t2 = performance.now();
      ctx.getImageData(0, 0, 1, 1);
      flushed.push(performance.now() - t1);
      js.push(t2 - t1);
      await nextFrame();
    }
    view.drainTimings();
    return { span: b - a, width: view.width, dpr: view.dpr, waveMode: view.stats.waveMode, js: summary(js), flushed: summary(flushed), readback: summary(readback) };
  };

  /**
   * One column of the static canvas (device px) as waveform-colored row
   * extents, plus the sample value Peaks.draw used there, for a one-off
   * correctness probe at sample-level zoom. Reads pixels back, so call it
   * after any timing run.
   */
  T.probeColumn = (cssX) => {
    const c = view.staticCanvas;
    const dpr = view.dpr;
    const px = Math.round(cssX * dpr);
    const ctx = c.getContext('2d');
    const col = ctx.getImageData(px, 0, 1, c.height).data;
    const rows = [];
    for (let y = 0; y < c.height; y++) {
      const r = col[y * 4], g = col[y * 4 + 1], bl = col[y * 4 + 2];
      // Waveform color #6f84b4: blue-dominant and brighter than the background.
      if (bl > 90 && bl > r + 30 && g > 60) rows.push(y);
    }
    const sr = buffer.sampleRate;
    const s0 = view.t0 * sr, spp = (view.span * sr) / c.width;
    const i = Math.round(s0 + px * spp);
    const L = view.layout;
    const y0 = Math.round((L.wave.y + 2) * dpr), hh = Math.round((L.wave.h - 4) * dpr);
    const v = peaks.sampleAt(i);
    const gain = view._waveGain;
    const expectY = y0 + hh / 2 - Math.max(-1, Math.min(1, v * gain)) * (hh / 2);
    return { px, sample: i, value: v, expectY, rows, waveTop: y0, waveH: hh };
  };

  /** The slice editor's mode: a speech clip with no grid (time ruler), a cut
   *  selection and a cursor in seconds. */
  T.clipMode = async () => {
    const bytes = await (await fetch('/fixtures/clip1.wav')).arrayBuffer();
    const clip = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(bytes);
    const cp = new Peaks([clip.getChannelData(0)], clip.sampleRate);
    stop();
    view.setGrid(null);
    view.setSections([]);
    view.setNotes(null);
    view.setLanes([]);
    view.setSubdivision(null);
    view.setAudio(cp, clip.duration);
    view.showAll();
    view.setSelection({ t0: 1.69, t1: 2.085 });
    view.setCursorTime(1.784);
    view.drawNow({ force: true });
    return { duration: clip.duration };
  };

  Object.assign(T, {
    view, grid, song, peaks, buffer, beatZoom, leaveBeatZoom, updateReadout,
    loadMs: { fetch: Math.round(tFetch - t0), decode: Math.round(tDecode - tFetch), peaks: Math.round(tPeaks - tDecode) },
  });
  view.drawNow({ force: true });
  updateReadout();
  $('status').textContent = `ready · decode ${T.loadMs.decode} ms · peaks ${T.loadMs.peaks} ms`;
  T.ready = true;
}

main().catch((e) => {
  T.error = String(e?.stack || e);
  console.error(e);
  $('status').textContent = `failed: ${e.message}`;
  $('status').classList.add('err');
});
