// TimelineView: the one canvas timeline the grid screen, the slice editor and
// the placement editor share, so all three look and behave the same.
//
//   import { TimelineView } from '../canvas/timeline.js';
//   const view = new TimelineView(hostDiv, { lanes: [{ id: 1, height: 34, label: '1' }] });
//   view.setAudio(peaks, song.duration_s);     // Peaks from canvas/peaks.js
//   view.setGrid(state.grid);                  // BeatGrid or null (slice editor: time ruler)
//   view.setSections(state.sections);
//   view.setBeatRange(sec.start_beat, nextSec.end_beat);
//   view.onPointerDown = (p) => { if (p.beat) { zoomTo(p.beat.index); return true; } };
//   view.onDrawStatic = (ctx, v) => drawBlocks(ctx, v);   // CSS px, DPR pre-applied
//   ...
//   view.dispose();
//
// LAYERS. Two stacked DPR-correct canvases (dom.js autoCanvas) fill the host
// element, which must have a size (the view never styles the host):
//   static  - backgrounds, section shading, waveform (Peaks.draw, down to the
//             sample line), melody notes, subdivision/beat/downbeat lines, bar
//             numbers, section boundaries and chips, lanes, onDrawStatic.
//             Redrawn only when the range, the size or data changes.
//   dynamic - selection band, hover line, cursor, playhead, onDrawDynamic.
//             Redrawn per frame when any of those change; costs a few lines.
// All drawing goes through one requestAnimationFrame scheduler. Setters never
// draw synchronously (call drawNow() to force it), so any number of changes in
// one task cost one frame.
//
// LAYOUT (CSS px, top to bottom): header strip (section chips, or a time
// ruler when there is no grid) · wave area (waveform, notes, bar numbers) ·
// lanes (each { id, height, label?, active? }, drawn as bands; the screen
// draws their contents in onDrawStatic). Beat lines run through wave and
// lanes. `view.layout` = { width, height, header: {y,h}, wave: {y,h},
// lanes: [{ id, y, h, lane }], laneBudget, overflow }. Lanes keep their
// requested heights while they fit with the wave at minWave; past that they
// are scaled down together so none lies below the canvas (layout.lanes[i].h
// is then smaller than lane.height). laneBudget is the px the lanes may use
// with the wave at its minimum (size lanes to it, e.g. shrink inactive lanes
// to strips); overflow is the requested px beyond it (> 0: lanes were
// shrunk). Lane labels are drawn over the screen's static overlay in a chip
// at the left edge, view.laneLabelInset px wide.
//
// DATA
//   setAudio(peaks|null, durationSec?)  duration defaults to peaks.length / sampleRate
//   setGrid(BeatGrid|null)              beats, downbeats, bar numbers from grid.bars()
//   setSections([{label, start_beat, end_beat}])
//   setNotes([{start_beat, end_beat, midi, confidence?}] | null)  read-only melody overlay
//   setSubdivision(n|null)              lines at k + i/n inside every beat. Lines
//                                       closer than 3 px thin out (every k-th line,
//                                       k a divisor of n where possible: 1/384 shows
//                                       the 1/192 lattice) instead of vanishing;
//                                       stats.subStride says which (1 all, k every
//                                       k-th, 0 none). hitSubdivision snaps to
//                                       the lines drawn (reported in 1/n units),
//                                       so a whole-pixel click on a drawn line
//                                       picks that line; finer precision is the
//                                       screen's (Alt+drag, numeric field).
//   setLanes([{ id, height, label?, active? }])
//
// VIEW
//   setTimeRange(t0, t1, { animate?: ms }) · setBeatRange(p0, p1, opts)
//   getTimeRange() → {t0, t1} · getBeatRange() → {p0, p1} · t0, t1, span
//   showAll(opts) (whole song) · showSections(i, count = 2, opts)
//   zoomAt(x, factor, { smooth }) · panBy(dxPx)
//   xToTime(x) · timeToX(t) · xToPos(x) · posToX(pos)   (x: CSS px from the canvas left)
//   setTimeRange never clamps to the song (a beat zoom on beat 0 shows beat -1);
//   only the minimum span (sample level) is enforced. User wheel/drag gestures
//   clamp to the song plus one beat each side.
//
// DYNAMIC
//   setPlayhead(sec|null) · setPlayheadSource(fn|null): fn() → sec, polled every
//   frame while set (smooth 60 fps playhead straight from the audio clock) ·
//   setFollow(null | 'page' | 'center') · setCursor(pos|null) in beats ·
//   (a pan, drag or wheel zoom by the user holds the follow, so playback does
//   not snap the view back: 'page' resumes when the playhead is inside the
//   view again, both resume on setFollow or setPlayheadSource; followHeld) ·
//   (with 'center' and the playhead on screen, a wheel zoom keeps the playhead
//   at the center instead of the point under the mouse) ·
//   setCursorTime(sec|null) · setSelection(null | {t0,t1} | {p0,p1}) ·
//   setCursorStyle(css)
//
// HIT TESTS
//   hitBeat(x, tol?) → { index, pos, x, dx } | null           nearest real beat line
//   hitSubdivision(x, n = subdivision, tol?) → { pos, beat, index, n, x, dx, onBeat } | null
//   hitChip(x, y) → { index, section, x, y, w, h } | null      section chip under the mouse
//   chips → [{ index, label, x, y, w, h }] as laid out for the current range
//   laneAt(y) → layout lane | null · areaAt(y) → 'header' | 'wave' | 'lane' | null
//
// POINTER DELEGATION. Pointer events on the view are offered to the screen
// first; the screen decides what a gesture means:
//   onPointerDown(p)  return true to CLAIM the gesture: the view sends the
//                     moves (p.dragging, also outside the canvas) and the up
//                     to the screen, and never pans. Falsy: a middle-button
//                     drag (or a primary drag with { dragPan: 'primary' })
//                     pans the view. Every press is pointer-captured, so its
//                     up always arrives, even when released off the canvas.
//                     A press stops a wheel zoom in flight. A programmatic
//                     animation (setTimeRange/setBeatRange { animate }) keeps
//                     running: the press maps onto the range on screen, and
//                     p.animating / p.animTarget ({t0, t1}) say one was in
//                     flight, so a screen can ignore a press (a second click
//                     of a double-click on a beat line) or start its own
//                     animation, which replaces it. A pan that engages
//                     cancels it.
//   onPointerMove(p)  hover moves, and moves of a claimed drag.
//   onPointerUp(p)    exactly once for every press that began on the view.
//                     p.claimed, p.panned, p.moved (largest distance from the
//                     press, px, any direction), p.movedX / p.movedY (largest
//                     horizontal / vertical distance), p.click (moved < 4 px
//                     and not panned), p.cancelled (pointercancel, or the
//                     capture was lost without an up).
//   onPointerLeave()
//   onWheel(p, e)     return true to consume the wheel (e.g. the editor's beat
//                     zoom changes the subdivision); otherwise vertical wheel
//                     zooms smoothly about the mouse and horizontal or
//                     Shift+wheel pans, when enabled.
//   onRangeChange(view)   once per frame after the range changed, and after a
//                         resize to a new width (the px mapping changed; a range
//                         below the sample-level minimum for the new width is
//                         widened about its center first)
//   onDrawStatic(ctx, view) / onDrawDynamic(ctx, view)   overlay hooks, CSS px
// p is a TimelinePointer: { x, y, time, pos, area, lane, button, buttons,
// shiftKey, altKey, ctrlKey, metaKey, event, beat, sub, chip } where beat,
// sub and chip are lazy hit tests at the default tolerance. x is the event's
// offsetX: fractional for pointer events, whole pixels for wheel events (Chrome).
//
// OPTIONS (constructor, all optional): lanes, header (22), waveHeight (null =
// fill), minWave (48), wheelZoom (true), pan (true), dragPan ('middle' |
// 'primary' | false), smoothZoom (true), hoverLine (true), hitTolerance (6),
// waveColor, waveGain ('auto' | number), noteColor.
//
// REDRAW: invalidate() / invalidateStatic() / invalidateDynamic() after the
// screen's overlay data changes; drawNow({ force }) draws synchronously;
// refreshTheme() re-reads the CSS tokens; dispose() removes everything and
// is final: later setters, setPlayheadSource and drawNow do nothing (a late
// transport tick after unmount cannot restart the frame loop). view.disposed.
// Getters: width, height, dpr, span, samplesPerPixel, animating, layout.
//
// STATS. view.stats = { staticMs, dynamicMs, staticDraws, dynamicDraws, spp,
// beatLines, downbeatLines, subLines, subStride, notesDrawn, waveMode };
// drainTimings() returns and clears the per-draw millisecond logs (for
// frame-time checks). staticMs is the JS that records the draw; Chrome
// rasterises it later, off this clock.
// Pure geometry (mapping, zoom, decimation, hit tests) is in timelineMath.js.

import { autoCanvas, h } from '../dom.js';
import {
  timeToX, xToTime, minSpanFor, zoomAbout, clampToBounds, viewBounds, wholeRange,
  visibleBeats, labelStride, nearestBeat, nearestSubdivision, layoutChips,
  niceTimeStep, formatTick, approach, wheelPixels, wheelZoomFactor, easeOut, lerpRange,
  crispX, crispWidth, lowerBound, subStride, majorGap, isMajorSub, layoutRows, MIN_BEAT_PX, MIN_SUB_PX,
} from './timelineMath.js';

const DEFAULTS = {
  lanes: [],
  header: 22,
  waveHeight: null,
  minWave: 48,
  wheelZoom: true,
  pan: true,
  dragPan: 'middle',
  smoothZoom: true,
  hoverLine: true,
  hitTolerance: 6,
  waveColor: '#6f84b4',
  waveGain: 'auto',
  noteColor: null,
};

// Token fallbacks (styles.css values) for when the view is built detached.
const FALLBACK = {
  bg: '#0f1116', panel: '#171a21', panel2: '#1d212a', line: '#262b36', line2: '#323848',
  text: '#e6e9ef', muted: '#8a93a6', faint: '#5b6377', accent: '#5aa9ff', warn: '#ffb347',
  beat: 'rgba(255, 255, 255, 0.10)', downbeat: 'rgba(255, 255, 255, 0.32)',
  section: 'rgba(90, 169, 255, 0.55)', cursor: '#ffe066', clip3: '#6ad8a8',
  font: 'system-ui, sans-serif', mono: 'ui-monospace, Consolas, monospace',
};
const TOKEN = {
  bg: '--bg', panel: '--panel', panel2: '--panel-2', line: '--line', line2: '--line-2', text: '--text',
  muted: '--muted', faint: '--faint', accent: '--accent', warn: '--warn', beat: '--beat', downbeat: '--downbeat',
  section: '--section', cursor: '--cursor', clip3: '--clip-3', font: '--font', mono: '--mono',
};

const TIMING_LOG = 2048;
const SMOOTH_TAU_MS = 55;

/**
 * Time range [t0, t1] of `count` sections from index i. When the last of them
 * is the song's last section, t1 reaches the song's end (`duration`) when that
 * is later than the last beat line, and any `include` time past t1 is
 * brought in; either extension adds a small margin (`tail` of the span, at
 * least 0.25 s) so what sits at the very end is not drawn on the edge.
 * @param {Array<{ start_beat: number, end_beat: number }>} sections
 * @param {{ timeAt: (pos: number) => number }} grid
 * @param {number} i @param {number} [count]
 * @param {{ duration?: number, include?: number, tail?: number }} [o]
 * @returns {{ t0: number, t1: number }|null}
 */
export function sectionsTimeRange(sections, grid, i, count = 2, { duration = 0, include = null, tail = 0.015 } = {}) {
  const s = sections || [];
  if (!s.length || !grid) return null;
  const a = Math.max(0, Math.min(s.length - 1, i));
  const b = Math.min(s.length - 1, a + Math.max(1, count) - 1);
  const t0 = grid.timeAt(s[a].start_beat);
  let t1 = grid.timeAt(s[b].end_beat);
  const base = t1;
  if (b === s.length - 1 && Number.isFinite(duration) && duration > t1) t1 = duration;
  if (Number.isFinite(include) && include > t1) t1 = include;
  if (t1 > base) t1 += Math.max(0.25, (t1 - t0) * tail);
  return { t0, t1 };
}

/** One pointer event in timeline terms; beat/sub/chip are computed on first read. */
export class TimelinePointer {
  constructor(view, e) {
    this.view = view;
    this.event = e;
    this.x = e.offsetX;
    this.y = e.offsetY;
    this.time = view.xToTime(this.x);
    this.pos = view.xToPos(this.x);
    this.area = view.areaAt(this.y);
    const lane = this.area === 'lane' ? view.laneAt(this.y) : null;
    this.lane = lane ? lane.id : null;
    this.button = e.button;
    this.buttons = e.buttons;
    this.shiftKey = e.shiftKey; this.altKey = e.altKey; this.ctrlKey = e.ctrlKey; this.metaKey = e.metaKey;
    this.dragging = false;
    this.claimed = false; this.panned = false; this.moved = 0; this.movedX = 0; this.movedY = 0; this.click = false;
    this.cancelled = false;
    this.animating = false; this.animTarget = null;
  }
  get beat() { return this._beat === undefined ? (this._beat = this.view.hitBeat(this.x)) : this._beat; }
  get sub() { return this._sub === undefined ? (this._sub = this.view.hitSubdivision(this.x)) : this._sub; }
  get chip() { return this._chip === undefined ? (this._chip = this.view.hitChip(this.x, this.y)) : this._chip; }
}

export class TimelineView {
  /**
   * @param {HTMLElement} container host element with a CSS size
   * @param {object} [opts] see OPTIONS in the header
   */
  constructor(container, opts = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.container = container;

    this.onPointerDown = opts.onPointerDown || null;
    this.onPointerMove = opts.onPointerMove || null;
    this.onPointerUp = opts.onPointerUp || null;
    this.onPointerLeave = opts.onPointerLeave || null;
    this.onWheel = opts.onWheel || null;
    this.onDrawStatic = opts.onDrawStatic || null;
    this.onDrawDynamic = opts.onDrawDynamic || null;
    this.onRangeChange = opts.onRangeChange || null;

    this.peaks = null;
    this.duration = 0;
    this.grid = null;
    this.sections = [];
    this.subdivision = null;
    this.lanes = [];
    this._notes = null;
    this._waveGain = 1;

    this.t0 = 0;
    this.t1 = 1;
    // Until a screen picks a range, new audio or a new grid shows the whole song.
    this._userRange = false;

    this.playhead = null;
    this._playheadSource = null;
    this.follow = null;
    // Set when the user moves the range by hand (pan, drag, wheel), so the
    // follow does not snap the view back while they look elsewhere.
    this._followHeld = false;
    this.cursorPos = null;
    this.cursorTime = null;
    this.selection = null;
    this.hoverX = null;

    this.layout = { width: 1, height: 1, header: { y: 0, h: 0 }, wave: { y: 0, h: 1 }, lanes: [], laneBudget: 0, overflow: 0 };
    this.colors = { ...FALLBACK };
    this._themeRead = false;
    this._chips = [];
    this._chipCount = 0;
    this._chipW = new Map();
    this._secX0 = new Float64Array(0);
    this._secX1 = new Float64Array(0);
    this._secW = new Float64Array(0);

    this._staticDirty = true;
    this._dynDirty = true;
    this._rangeDirty = false;
    this._raf = 0;
    this._zoom = { active: false, logSpan: 0, target: 0, anchorT: 0, frac: 0, last: 0, centered: false };
    this._anim = null;
    this._drag = null;
    this.disposed = false;

    this.stats = {
      staticMs: 0, dynamicMs: 0, staticDraws: 0, dynamicDraws: 0, spp: 0,
      beatLines: 0, downbeatLines: 0, subLines: 0, subStride: 0, notesDrawn: 0, waveMode: 'none',
    };
    this._tStatic = new Float32Array(TIMING_LOG);
    this._tDyn = new Float32Array(TIMING_LOG);
    this._nStatic = 0;
    this._nDyn = 0;

    this._frame = this._frame.bind(this);

    const fill = { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', display: 'block' };
    this.staticCanvas = h('canvas.timeline-static', { style: fill });
    this.dynamicCanvas = h('canvas.timeline-dynamic', { style: { ...fill, touchAction: 'none', cursor: 'default' } });
    // The root fills the host's content box, so the host needs no positioning
    // of its own, only a size.
    this.root = h('div.timeline', { style: { position: 'relative', width: '100%', height: '100%', overflow: 'hidden' } }, this.staticCanvas, this.dynamicCanvas);
    container.append(this.root);

    this.setLanes(this.opts.lanes || []);

    // autoCanvas redraws synchronously on resize: setting canvas.width clears
    // the bitmap, and waiting for the next frame would flash a blank one.
    this._s = autoCanvas(this.staticCanvas, () => { this._resized(); this._drawStatic(); });
    this._d = autoCanvas(this.dynamicCanvas, () => { this._resized(); this._drawDynamic(); });
    this._layout();
    this._lastW = this.layout.width;

    this._listen();
    this._watchDpr();
  }

  // ---- Geometry ----------------------------------------------------------

  get width() { return this.layout.width; }
  get height() { return this.layout.height; }
  get span() { return this.t1 - this.t0; }
  get dpr() { return window.devicePixelRatio || 1; }
  get sampleRate() { return this.peaks?.sampleRate || 44100; }
  /** Samples per CSS pixel at the current zoom. */
  get samplesPerPixel() { return (this.span * this.sampleRate) / this.width; }
  /** True while a smooth zoom or range animation is in flight. */
  get animating() { return this._zoom.active || !!this._anim; }
  /** The range on screen, or the one an animation is heading for. */
  get targetRange() { return this._anim ? this._anim.to : { t0: this.t0, t1: this.t1 }; }

  xToTime(x) { return xToTime(x, this.t0, this.t1, this.width); }
  timeToX(t) { return timeToX(t, this.t0, this.t1, this.width); }
  xToPos(x) { return this.grid ? this.grid.posAt(this.xToTime(x)) : NaN; }
  posToX(pos) { return this.grid ? this.timeToX(this.grid.timeAt(pos)) : NaN; }

  getTimeRange() { return { t0: this.t0, t1: this.t1 }; }
  getBeatRange() {
    return this.grid ? { p0: this.grid.posAt(this.t0), p1: this.grid.posAt(this.t1) } : { p0: NaN, p1: NaN };
  }

  /** Pixel x for a line of `lineWidth` CSS px that lands on whole device pixels. */
  crisp(x, lineWidth = 1) { return crispX(x, lineWidth, this.dpr); }

  areaAt(y) {
    const L = this.layout;
    if (y < 0 || y >= L.height) return null;
    if (y < L.header.y + L.header.h) return 'header';
    if (y < L.wave.y + L.wave.h) return 'wave';
    return this.laneAt(y) ? 'lane' : null;
  }

  laneAt(y) {
    for (const l of this.layout.lanes) if (y >= l.y && y < l.y + l.h) return l;
    return null;
  }

  // ---- Data --------------------------------------------------------------

  /** @param {import('./peaks.js').Peaks|null} peaks @param {number} [duration] seconds */
  setAudio(peaks, duration) {
    this.peaks = peaks || null;
    this.duration = Number.isFinite(duration) ? duration : peaks ? peaks.length / peaks.sampleRate : 0;
    this._waveGain = 1;
    if (peaks && this.opts.waveGain === 'auto') {
      // Quiet recordings are scaled up (never more than 4×) so the envelope
      // reads; loud masters stay at 1.
      const top = peaks.levels[peaks.levels.length - 1];
      let m = 0;
      for (let i = 0; i < top.min.length; i++) m = Math.max(m, -top.min[i], top.max[i]);
      this._waveGain = m > 0 ? Math.min(4, Math.max(1, 0.9 / m)) : 1;
    } else if (typeof this.opts.waveGain === 'number') this._waveGain = this.opts.waveGain;
    if (!this._userRange) this._showAllNow();
    this.invalidate();
  }

  setGrid(grid) {
    this.grid = grid || null;
    this._setSectionXs();
    if (!this._userRange) this._showAllNow();
    this.invalidate();
  }

  setSections(sections) {
    this.sections = Array.isArray(sections) ? sections : [];
    this._setSectionXs();
    this.invalidate();
  }

  /** Melody notes in beats, drawn read-only over the waveform. null hides them. */
  setNotes(notes) {
    if (!notes?.length) { this._notes = null; this.invalidateStatic(); return; }
    const list = notes.filter((n) => Number.isFinite(n.start_beat) && Number.isFinite(n.end_beat) && Number.isFinite(n.midi))
      .sort((a, b) => a.start_beat - b.start_beat);
    const n = list.length;
    const N = { count: n, start: new Float64Array(n), end: new Float64Array(n), midi: new Float32Array(n), conf: new Float32Array(n), lo: Infinity, hi: -Infinity, maxLen: 0 };
    for (let i = 0; i < n; i++) {
      const o = list[i];
      N.start[i] = o.start_beat; N.end[i] = o.end_beat; N.midi[i] = o.midi;
      N.conf[i] = Number.isFinite(o.confidence) ? o.confidence : 1;
      N.lo = Math.min(N.lo, o.midi); N.hi = Math.max(N.hi, o.midi);
      N.maxLen = Math.max(N.maxLen, o.end_beat - o.start_beat);
    }
    N.lo -= 2; N.hi += 2;
    this._notes = n ? N : null;
    this.invalidateStatic();
  }

  setSubdivision(n) {
    const v = Number.isFinite(n) && n >= 2 ? Math.floor(n) : null;
    if (v === this.subdivision) return;
    this.subdivision = v;
    this.invalidateStatic();
  }

  setLanes(lanes) {
    this.lanes = Array.isArray(lanes) ? lanes.map((l) => ({ ...l })) : [];
    if (this._s) this._layout();
    this.invalidate();
  }

  // ---- View range --------------------------------------------------------

  /**
   * Show [t0, t1) seconds. Not clamped to the song; the span is at least the
   * sample-level minimum. { animate: ms } eases there in (center, log span).
   */
  setTimeRange(t0, t1, { animate = 0 } = {}) {
    if (!Number.isFinite(t0) || !Number.isFinite(t1)) return;
    if (t1 < t0) [t0, t1] = [t1, t0];
    const min = minSpanFor(this.width, this.sampleRate);
    if (t1 - t0 < min) { const c = (t0 + t1) / 2; t0 = c - min / 2; t1 = c + min / 2; }
    this._zoom.active = false;
    this._userRange = true;
    if (animate > 0) {
      this._anim = { from: { t0: this.t0, t1: this.t1 }, to: { t0, t1 }, start: performance.now(), dur: animate };
      this._schedule();
      return;
    }
    this._anim = null;
    this._setRange(t0, t1);
  }

  setBeatRange(p0, p1, opts) {
    if (!this.grid) return;
    this.setTimeRange(this.grid.timeAt(p0), this.grid.timeAt(p1), opts);
  }

  /** Whole-song zoom. */
  showAll(opts) {
    const r = wholeRange(this.duration, this.grid);
    this.setTimeRange(r.t0, r.t1, opts);
  }

  /**
   * `count` sections starting at index i (the editor's two-section view).
   * A range that ends with the last section runs on to the end of the song
   * (its audio outlasts the last beat line), and `opts.include` (seconds), a
   * time past that end such as a cursor beyond the song, widens it further.
   * See sectionsTimeRange.
   */
  showSections(i, count = 2, opts = {}) {
    const r = sectionsTimeRange(this.sections, this.grid, i, count, { duration: this.duration, include: opts?.include });
    if (r) this.setTimeRange(r.t0, r.t1, opts);
  }

  /** Zoom by `factor` (< 1 zooms in) keeping the time under x fixed. */
  zoomAt(x, factor, { smooth = this.opts.smoothZoom } = {}) {
    if (!(factor > 0)) return;
    const min = minSpanFor(this.width, this.sampleRate);
    const b = this._bounds();
    const max = Math.min(b.hi - b.lo, this.opts.maxSpan || Infinity);
    this._anim = null;
    this._userRange = true;
    const z = this._zoom;
    // Follow 'center' with the playhead on screen: the zoom keeps the playhead
    // centered (every frame, while it moves). Anchoring on the mouse would push
    // it off screen, and the follow would snap it back in one frame when the
    // zoom settles.
    const ph = this.playhead;
    const centered = this.follow === 'center' && ph != null && ph >= this.t0 && ph <= this.t1;
    if (!centered) this._followHeld = true;
    if (!smooth) {
      z.active = false;
      const r = zoomAbout(this.t0, this.t1, factor, centered ? ph : this.xToTime(x), min, Math.max(max, this.span));
      if (centered) { const s = r.t1 - r.t0; this._setRange(ph - s / 2, ph + s / 2); } else this._setClamped(r.t0, r.t1);
      return;
    }
    if (!z.active) {
      z.logSpan = Math.log(this.span);
      z.target = z.logSpan;
      z.last = performance.now();
    }
    z.centered = centered;
    // The anchor is taken from what is on screen now, so the point under the
    // mouse stays put even when wheel events arrive mid-animation.
    z.anchorT = this.xToTime(x);
    z.frac = x / this.width;
    z.target = Math.min(Math.log(Math.max(max, this.span)), Math.max(Math.log(min), z.target + Math.log(factor)));
    z.active = true;
    this._schedule();
  }

  /** Pan by dx CSS px (positive moves later in time), clamped to the song. */
  panBy(dx) {
    if (!dx) return;
    this._zoom.active = false;
    this._anim = null;
    this._userRange = true;
    this._followHeld = true;
    const dt = (dx * this.span) / this.width;
    this._setClamped(this.t0 + dt, this.t1 + dt);
  }

  // ---- Dynamic layer -----------------------------------------------------

  setPlayhead(t) {
    const v = Number.isFinite(t) ? t : null;
    if (v === this.playhead) return;
    this.playhead = v;
    this._followPlayhead();
    this.invalidateDynamic();
  }

  /** fn() → seconds or null, polled every animation frame while set. */
  setPlayheadSource(fn) {
    if (this.disposed) return;
    this._playheadSource = typeof fn === 'function' ? fn : null;
    // A new play run follows again, whatever the user did during the last one.
    this._followHeld = false;
    // A playhead crawling over a whole song says nothing: come in close to it.
    const s = this.opts.playSpan;
    if (this._playheadSource && s && this.span > s * 1.5) {
      const t = this._playheadSource() ?? 0;
      this.setTimeRange(t - s * 0.05, t + s * 0.95);
    }
    if (this._playheadSource) this._schedule();
  }

  /** null: never scroll · 'page': flip a page when the playhead leaves the view · 'center': keep it centered. */
  setFollow(mode) {
    this.follow = mode === 'page' || mode === 'center' ? mode : null;
    this._followHeld = false;
  }

  /** True while the follow is held because the user moved the range by hand
   *  during playback (see setFollow); setFollow or setPlayheadSource resumes. */
  get followHeld() { return this._followHeld; }

  /** Cursor at a beat position (follows grid edits). */
  setCursor(pos) {
    this.cursorPos = Number.isFinite(pos) ? pos : null;
    this.cursorTime = null;
    this.invalidateDynamic();
  }

  /** Cursor at a time in seconds (no grid, e.g. the slice editor). */
  setCursorTime(t) {
    this.cursorTime = Number.isFinite(t) ? t : null;
    this.cursorPos = null;
    this.invalidateDynamic();
  }

  /** null, { t0, t1 } in seconds, or { p0, p1 } in beats. */
  setSelection(sel) {
    this.selection = sel && ((Number.isFinite(sel.t0) && Number.isFinite(sel.t1)) || (Number.isFinite(sel.p0) && Number.isFinite(sel.p1))) ? { ...sel } : null;
    this.invalidateDynamic();
  }

  setCursorStyle(css) { this.dynamicCanvas.style.cursor = css || 'default'; }

  // ---- Hit tests ---------------------------------------------------------

  hitBeat(x, tol = this.opts.hitTolerance) { return nearestBeat(this.grid, x, this, tol); }

  hitSubdivision(x, n = this.subdivision, tol = this.opts.hitTolerance) {
    if (!n || !this.grid) return null;
    // Snap to the lines on screen: once thinned, the full lattice is finer
    // than a whole-pixel mouse, and a click on a drawn line would land on an
    // undrawn neighbour. Stride 0 (nothing drawn) leaves the beats and majors.
    const { first, last } = visibleBeats(this.grid.times, this.t0, this.t1);
    const k = this._subThinning(n, first, last);
    return nearestSubdivision(this.grid, x, n, this, tol, k > 0 ? k : n, this._subMajors);
  }

  /** Section chips as laid out for the current range: [{ index, label, x, y, w, h }]. */
  get chips() {
    if (this._staticDirty) this._layoutChipsNow();
    const hd = this.layout.header;
    const out = [];
    for (let k = 0; k < this._chipCount; k++) {
      const c = this._chips[k];
      out.push({ index: c.i, label: String(this.sections[c.i]?.label ?? ''), x: c.x, y: hd.y + 3, w: c.w, h: hd.h - 6 });
    }
    return out;
  }

  hitChip(x, y) {
    const hd = this.layout.header;
    if (y < hd.y || y >= hd.y + hd.h) return null;
    if (this._staticDirty) this._layoutChipsNow();
    for (let k = 0; k < this._chipCount; k++) {
      const c = this._chips[k];
      if (x >= c.x && x < c.x + c.w) return { index: c.i, section: this.sections[c.i], x: c.x, y: hd.y + 3, w: c.w, h: hd.h - 6 };
    }
    return null;
  }

  // ---- Redraw control ----------------------------------------------------

  invalidate() { this._staticDirty = true; this._dynDirty = true; this._schedule(); }
  invalidateStatic() { this._staticDirty = true; this._schedule(); }
  invalidateDynamic() { this._dynDirty = true; this._schedule(); }

  /** Draw any dirty layer now instead of on the next frame. */
  drawNow({ force = false } = {}) {
    if (this.disposed) return;
    if (force || this._staticDirty) this._drawStatic();
    if (force || this._dynDirty) this._drawDynamic();
  }

  /** Per-draw milliseconds since the last call: { static: number[], dynamic: number[] }. */
  drainTimings() {
    const out = {
      static: Array.from(this._tStatic.subarray(0, Math.min(this._nStatic, TIMING_LOG))),
      dynamic: Array.from(this._tDyn.subarray(0, Math.min(this._nDyn, TIMING_LOG))),
    };
    this._nStatic = 0;
    this._nDyn = 0;
    return out;
  }

  /** Re-read the CSS tokens (after a theme change). */
  refreshTheme() { this._themeRead = false; this._readTheme(); this.invalidate(); }

  dispose() {
    if (this.disposed) return;
    // Final: _schedule and the draw paths check the flag, so a late
    // invalidate or playhead source from a screen that was just unmounted
    // cannot restart the frame loop on canvases nobody sees. _s/_d stay, so
    // getters (chips, hitChip, layout) still answer instead of throwing.
    this.disposed = true;
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._playheadSource = null;
    this._anim = null;
    this._zoom.active = false;
    this._drag = null;
    for (const off of this._offs || []) off();
    this._offs = [];
    this._s?.dispose();
    this._d?.dispose();
    this.root.remove();
  }

  // ---- Internals: range --------------------------------------------------

  _bounds() { return viewBounds(this.duration, this.grid); }

  _showAllNow() {
    const r = wholeRange(this.duration, this.grid);
    this._setRange(r.t0, r.t1);
  }

  _setClamped(t0, t1) {
    const b = this._bounds();
    // A range already outside the song (a beat zoom at beat -1) widens the
    // bounds instead of jumping when the user starts to pan.
    const r = clampToBounds(t0, t1, Math.min(b.lo, this.t0), Math.max(b.hi, this.t1));
    this._setRange(r.t0, r.t1);
  }

  _setRange(t0, t1) {
    if (t0 === this.t0 && t1 === this.t1) return;
    this.t0 = t0;
    this.t1 = t1;
    this._rangeDirty = true;
    this._staticDirty = true;
    this._dynDirty = true;
    this._schedule();
  }

  _followPlayhead() {
    const t = this.playhead;
    if (t == null || !this.follow || this._drag?.panned || this._zoom.active || this._anim) return;
    const span = this.span;
    if (this._followHeld) {
      // 'page' picks up again once the playhead is back in the page the user
      // chose (they panned ahead and it caught up), and flips from there.
      // 'center' would yank the view, so it waits for setFollow / a new run.
      if (this.follow === 'page' && t >= this.t0 && t <= this.t1 - span * 0.02) this._followHeld = false;
      return;
    }
    if (this.follow === 'center') {
      const t0 = t - span / 2;
      if (Math.abs(t0 - this.t0) > span / this.width / 4) this._setRange(t0, t0 + span);
    } else if (t > this.t1 - span * 0.02 || t < this.t0) {
      const t0 = t - span * 0.05;
      this._setRange(t0, t0 + span);
    }
  }

  _setSectionXs() {
    const n = this.sections.length;
    if (this._secX0.length !== n) {
      this._secX0 = new Float64Array(n);
      this._secX1 = new Float64Array(n);
      this._secW = new Float64Array(n);
    }
  }

  // ---- Internals: scheduling ---------------------------------------------

  _schedule() {
    if (!this._raf && !this.disposed) this._raf = requestAnimationFrame(this._frame);
  }

  _frame() {
    this._raf = 0;
    if (this.disposed) return;
    let again = false;

    // The playhead first, so a follow-'center' zoom below centers on this
    // frame's playhead, not the last one.
    if (this._playheadSource) {
      let t = null;
      try { t = this._playheadSource(); } catch (e) { console.error(e); }
      const v = Number.isFinite(t) ? t : null;
      if (v !== this.playhead) { this.playhead = v; this._dynDirty = true; }
      again = true;
    }

    const z = this._zoom;
    if (z.active) {
      const t = performance.now();
      z.logSpan = approach(z.logSpan, z.target, t - z.last, SMOOTH_TAU_MS);
      z.last = t;
      if (Math.abs(z.logSpan - z.target) < 1e-3) { z.logSpan = z.target; z.active = false; }
      const span = Math.exp(z.logSpan);
      const ph = this.playhead;
      if (z.centered && ph != null && this.follow === 'center') this._setRange(ph - span / 2, ph + span / 2);
      else { const t0 = z.anchorT - z.frac * span; this._setClamped(t0, t0 + span); }
      again = again || z.active;
    } else if (this._anim) {
      const a = this._anim;
      const u = Math.min(1, (performance.now() - a.start) / a.dur);
      const r = u >= 1 ? a.to : lerpRange(a.from, a.to, easeOut(u));
      if (u >= 1) this._anim = null;
      this._setRange(r.t0, r.t1);
      again = again || !!this._anim;
    }

    if (this._playheadSource) this._followPlayhead();

    if (this._staticDirty) this._drawStatic();
    if (this._dynDirty) this._drawDynamic();
    if (this._rangeDirty) {
      this._rangeDirty = false;
      try { this.onRangeChange?.(this); } catch (e) { console.error(e); }
    }
    if (again || this._staticDirty || this._dynDirty) this._schedule();
  }

  // ---- Internals: layout and theme ---------------------------------------

  /**
   * Both canvases call this from their resize callbacks. A new width changes
   * the px-to-time mapping, so the sample-level minimum span is re-applied
   * (a range set while the host was hidden, width 1, would otherwise show
   * hundreds of px per sample) and onRangeChange fires for screens that keep
   * readouts or DOM overlays in step with the mapping.
   */
  _resized() {
    this._layout();
    if (!this._s || this.disposed) return;
    const w = this.layout.width;
    if (w === this._lastW) return;
    const first = this._lastW === undefined;
    this._lastW = w;
    if (first) return; // the constructor's own fit, not a resize
    const min = minSpanFor(w, this.sampleRate);
    const z = this._zoom;
    if (z.active) z.target = Math.max(z.target, Math.log(min));
    if (this.span < min * (1 - 1e-9)) {
      const c = (this.t0 + this.t1) / 2;
      this.t0 = c - min / 2;
      this.t1 = c + min / 2;
      this._staticDirty = true;
      this._dynDirty = true;
    }
    this._rangeDirty = true;
    this._schedule();
  }

  _layout() {
    if (!this._s) return;
    this._readTheme();
    const W = this._s.width, H = this._s.height;
    const L = this.layout;
    L.width = W;
    L.height = H;
    const rows = layoutRows(H, this.opts, this.lanes.map((l) => l.height));
    L.header.y = rows.header.y;
    L.header.h = rows.header.h;
    L.wave.y = rows.wave.y;
    L.wave.h = rows.wave.h;
    L.laneBudget = rows.laneBudget;
    L.overflow = rows.overflow;
    L.lanes.length = 0;
    for (let i = 0; i < this.lanes.length; i++) L.lanes.push({ id: this.lanes[i].id, y: rows.lanes[i].y, h: rows.lanes[i].h, lane: this.lanes[i] });
  }

  _readTheme() {
    if (this._themeRead || !this.container.isConnected) return;
    const cs = getComputedStyle(this.container);
    for (const [k, v] of Object.entries(TOKEN)) {
      const val = cs.getPropertyValue(v).trim();
      if (val) this.colors[k] = val;
    }
    this._themeRead = true;
    this._chipW.clear();
  }

  _watchDpr() {
    // autoCanvas only refits on element resize; moving the window to a
    // screen with another devicePixelRatio needs its own refit.
    let mq = null;
    const arm = () => {
      mq?.removeEventListener('change', onChange);
      mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      mq.addEventListener('change', onChange);
    };
    const onChange = () => { this._s.refit(); this._d.refit(); arm(); };
    arm();
    this._offs.push(() => mq?.removeEventListener('change', onChange));
  }

  // ---- Internals: input --------------------------------------------------

  _listen() {
    const c = this.dynamicCanvas;
    const offs = (this._offs = []);
    const add = (type, fn, o) => { c.addEventListener(type, fn, o); offs.push(() => c.removeEventListener(type, fn, o)); };
    add('pointerdown', (e) => this._onDown(e));
    add('pointermove', (e) => this._onMove(e));
    add('pointerup', (e) => this._onUp(e, false));
    add('pointercancel', (e) => this._onUp(e, true));
    // Capture can end without an up (the canvas left the DOM mid-drag, or the
    // capture failed to take): the screen still gets its one onPointerUp.
    add('lostpointercapture', (e) => this._onUp(e, true));
    add('pointerleave', (e) => {
      const d = this._drag;
      if (d) {
        // A captured press keeps its hover until the up; an uncaptured one
        // (setPointerCapture threw) would never see its up, so it ends here.
        if (d.id !== e.pointerId || this.dynamicCanvas.hasPointerCapture(d.id)) return;
        this._onUp(e, true);
      }
      this._leave();
    });
    add('wheel', (e) => this._onWheelEvent(e), { passive: false });
    // A middle press would start Chrome's autoscroll; the view pans instead.
    add('mousedown', (e) => { if (e.button === 1 && this.opts.pan && this.opts.dragPan) e.preventDefault(); });
  }

  _onDown(e) {
    // A press that missed its up (should not happen while captured, but a
    // mouse has one pointer id, so a new press means the old one is over) is
    // closed first. No capture release here: its lostpointercapture would
    // arrive after the new capture and cancel the new press.
    if (this._drag) { const old = this._drag; this._drag = null; this._sendUp(e, true, old); }
    this._left = false;
    // A wheel zoom in flight stops, so the pointer maps onto what is on
    // screen. A programmatic animation keeps running: freezing it would strand
    // a screen that animates to a target (a double-click on a beat line would
    // leave the view half way into the beat zoom). The handler sees it in
    // p.animating and may replace it with an animation of its own.
    this._zoom.active = false;
    const p = new TimelinePointer(this, e);
    if (this._anim) { p.animating = true; p.animTarget = { ...this._anim.to }; }
    let claimed = false;
    try { claimed = !!this.onPointerDown?.(p); } catch (err) { console.error(err); }
    const dp = this.opts.pan && this.opts.dragPan;
    const pan = !claimed && !!dp && (e.button === 1 || (e.button === 0 && dp === 'primary'));
    this._drag = { id: e.pointerId, claimed, pan, startX: p.x, startY: p.y, startT0: this.t0, startT1: this.t1, moved: 0, movedX: 0, movedY: 0, panned: false, captured: false };
    // Every press is captured, claimed or not, so its up reaches the view (and
    // onPointerUp) even when the pointer is released off the canvas.
    try { this.dynamicCanvas.setPointerCapture(e.pointerId); this._drag.captured = true; } catch { /* pointer already gone */ }
  }

  _onMove(e) {
    const d = this._drag;
    const p = new TimelinePointer(this, e);
    const mine = d && d.id === e.pointerId;
    // An unclaimed, non-pan press dragged off the canvas is not hovering it:
    // the hover clears as on a leave, and comes back when the pointer does.
    const off = mine && !d.claimed && !d.pan && (p.x < 0 || p.y < 0 || p.x >= this.width || p.y >= this.height);
    if (off) this._leave();
    else {
      this._left = false;
      if (this.hoverX !== p.x) { this.hoverX = p.x; this.invalidateDynamic(); }
    }
    if (mine) {
      const dx = Math.abs(p.x - d.startX), dy = Math.abs(p.y - d.startY);
      d.movedX = Math.max(d.movedX, dx);
      d.movedY = Math.max(d.movedY, dy);
      d.moved = Math.max(d.moved, Math.hypot(dx, dy));
      if (d.pan) {
        // Only horizontal travel pans; a vertical wobble is not a pan.
        if (!d.panned && d.movedX >= 3) {
          d.panned = true;
          this._followHeld = true;
          if (this._anim || this.t0 !== d.startT0 || this.t1 !== d.startT1) {
            // The range moved under the press (an animation was running):
            // the pan takes over from what is on screen now.
            this._anim = null;
            d.startT0 = this.t0; d.startT1 = this.t1; d.startX = p.x;
          }
        }
        if (d.panned) {
          const dt = ((d.startX - p.x) * (d.startT1 - d.startT0)) / this.width;
          this._setClamped(d.startT0 + dt, d.startT1 + dt);
        }
        return;
      }
      if (d.claimed) {
        p.dragging = true;
        p.claimed = true;
        p.moved = d.moved; p.movedX = d.movedX; p.movedY = d.movedY;
        try { this.onPointerMove?.(p); } catch (err) { console.error(err); }
        return;
      }
      if (off) return;
    }
    try { this.onPointerMove?.(p); } catch (err) { console.error(err); }
  }

  /** Ends the event's press (if it is the current one) and sends its one onPointerUp. */
  _onUp(e, cancelled) {
    const d = this._drag;
    if (!d || d.id !== e.pointerId) return;
    this._drag = null;
    if (d.captured && e.type !== 'lostpointercapture') {
      try { this.dynamicCanvas.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    }
    this._sendUp(e, cancelled, d);
  }

  _sendUp(e, cancelled, d) {
    const p = new TimelinePointer(this, e);
    p.claimed = d.claimed;
    p.panned = d.panned;
    p.moved = d.moved; p.movedX = d.movedX; p.movedY = d.movedY;
    p.click = !cancelled && !d.panned && d.moved < 4;
    p.cancelled = cancelled;
    try { this.onPointerUp?.(p); } catch (err) { console.error(err); }
    // Released off the canvas: the hover line and readout must not stay
    // behind (Chrome's own leave after the release is not relied on).
    if (p.x < 0 || p.y < 0 || p.x >= this.width || p.y >= this.height) this._leave();
  }

  _leave() {
    const had = this.hoverX != null;
    this.hoverX = null;
    if (had) this.invalidateDynamic();
    if (!this._left) {
      this._left = true;
      try { this.onPointerLeave?.(); } catch (err) { console.error(err); }
    }
  }

  _onWheelEvent(e) {
    const p = new TimelinePointer(this, e);
    let consumed = false;
    try { consumed = !!this.onWheel?.(p, e); } catch (err) { console.error(err); }
    if (consumed) { e.preventDefault(); return; }
    const dx = wheelPixels(e.deltaX, e.deltaMode, this.width);
    const dy = wheelPixels(e.deltaY, e.deltaMode, this.height);
    const horizontal = e.shiftKey || Math.abs(dx) > Math.abs(dy);
    if (horizontal) {
      if (!this.opts.pan) return;
      e.preventDefault();
      // Shift+wheel arrives as deltaY on some setups and deltaX on others.
      this.panBy(dx || dy);
      return;
    }
    if (!this.opts.wheelZoom || !dy) return;
    e.preventDefault();
    this.zoomAt(p.x, wheelZoomFactor(dy));
  }

  // ---- Internals: static layer -------------------------------------------

  _layoutChipsNow() {
    const s = this.sections;
    const n = s.length;
    if (!n || !this.grid) { this._chipCount = 0; return; }
    if (this._secX0.length !== n) this._setSectionXs();
    const ctx = this._s.ctx;
    ctx.font = this._chipFont();
    for (let i = 0; i < n; i++) {
      this._secX0[i] = this.posToX(s[i].start_beat);
      this._secX1[i] = this.posToX(s[i].end_beat);
      const label = String(s[i].label ?? '');
      let w = this._chipW.get(label);
      if (w === undefined) { w = Math.ceil(ctx.measureText(label).width) + 14; this._chipW.set(label, w); }
      this._secW[i] = w;
    }
    this._chipCount = layoutChips(this._secX0, this._secX1, this._secW, this.width, this._chips);
  }

  _chipFont() { return `600 11px ${this.colors.font}`; }

  _drawStatic() {
    if (!this._s || this.disposed) return;
    const t = performance.now();
    this._staticDirty = false;
    const ctx = this._s.ctx;
    const dpr = this.dpr;
    const L = this.layout;
    const W = L.width, H = L.height;
    const C = this.colors;
    const st = this.stats;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    // Backgrounds: header strip, wave area, lanes.
    ctx.fillStyle = C.panel;
    ctx.fillRect(0, L.header.y, W, L.header.h);
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, L.wave.y, W, H - L.wave.y);

    const grid = this.grid;
    const secs = this.sections;
    if (grid && secs.length) {
      // Alternate sections get a faint wash so boundaries read at any zoom.
      ctx.fillStyle = 'rgba(255, 255, 255, 0.022)';
      for (let i = 1; i < secs.length; i += 2) {
        const a = this.posToX(secs[i].start_beat), b = this.posToX(secs[i].end_beat);
        if (b < 0 || a > W) continue;
        ctx.fillRect(Math.max(0, a), L.wave.y, Math.min(W, b) - Math.max(0, a), H - L.wave.y);
      }
    }

    for (const ln of L.lanes) {
      ctx.fillStyle = ln.lane.active ? 'rgba(90, 169, 255, 0.07)' : 'rgba(255, 255, 255, 0.015)';
      ctx.fillRect(0, ln.y, W, ln.h);
    }

    // Waveform in device pixels: one column per device pixel is the most the
    // screen can show, and at DPR > 1 the envelope stays sharp.
    st.spp = this.samplesPerPixel;
    if (this.peaks && L.wave.h > 2) {
      const cw = this.staticCanvas.width;
      const y0 = Math.round((L.wave.y + 2) * dpr), hh = Math.round((L.wave.h - 4) * dpr);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.peaks.draw(ctx, { x: 0, y: y0, w: cw, h: hh, t0: this.t0, t1: this.t1, color: this.opts.waveColor, gain: this._waveGain });
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const sppDev = (this.span * this.sampleRate) / cw;
      st.waveMode = sppDev < 2 ? 'samples' : sppDev < 64 ? 'raw' : 'peaks';
    } else st.waveMode = 'none';

    this._drawNotes(ctx);
    if (grid) this._drawGrid(ctx); else this._drawRuler(ctx);

    // Header bottom rule and lane separators sit above the lines.
    ctx.fillStyle = C.line;
    ctx.fillRect(0, L.header.y + L.header.h - crispWidth(1, dpr), W, crispWidth(1, dpr));
    for (const ln of L.lanes) {
      ctx.fillRect(0, ln.y, W, crispWidth(1, dpr));
      if (ln.lane.active) { ctx.fillStyle = C.accent; ctx.fillRect(0, ln.y, 3, ln.h); ctx.fillStyle = C.line; }
    }

    if (this.onDrawStatic) {
      ctx.save();
      try { this.onDrawStatic(ctx, this); } catch (e) { console.error(e); }
      ctx.restore();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    // Lane labels last: screen blocks must not hide which voice a lane is.
    this._drawLaneLabels(ctx);

    const ms = performance.now() - t;
    st.staticMs = ms;
    st.staticDraws++;
    this._tStatic[this._nStatic++ % TIMING_LOG] = ms;
  }

  _drawNotes(ctx) {
    const N = this._notes;
    const st = this.stats;
    st.notesDrawn = 0;
    if (!N || !this.grid) return;
    const L = this.layout;
    const { p0, p1 } = this.getBeatRange();
    const range = N.hi - N.lo;
    const top = L.wave.y + 4, hh = L.wave.h - 8;
    if (hh < 8) return;
    const nh = Math.max(2, Math.min(5, hh / range));
    // Notes are sorted by start; one can reach back at most maxLen beats.
    let i = lowerBound(N.start, p0 - N.maxLen);
    ctx.fillStyle = this.opts.noteColor || this.colors.clip3;
    let alpha = -1;
    for (; i < N.count; i++) {
      const s = N.start[i];
      if (s > p1) break;
      const e = N.end[i];
      if (e < p0) continue;
      const a = Math.round((0.2 + 0.5 * Math.min(1, Math.max(0, N.conf[i]))) * 10) / 10;
      if (a !== alpha) { ctx.globalAlpha = a; alpha = a; }
      const x0 = this.posToX(s), x1 = this.posToX(e);
      const y = top + ((N.hi - N.midi[i]) / range) * hh - nh / 2;
      ctx.fillRect(x0, y, Math.max(1, x1 - x0 - 1), nh);
      st.notesDrawn++;
    }
    ctx.globalAlpha = 1;
  }

  /**
   * How the 1/n lattice thins in the current range, exactly as _drawGrid
   * draws it: returns the stride (1 every line, k every k-th, 0 none) and
   * sets this._subMajors (half beat and thirds drawn on their own). One
   * stride for the whole view, from its narrowest on-screen beat.
   */
  _subThinning(n, first, last) {
    const grid = this.grid;
    this._subMajors = false;
    if (!grid || !(n >= 1) || grid.lastPos < 1) return 0;
    const times = grid.times, W = this.width;
    const k0 = Math.max(0, first - 1), k1 = Math.min(grid.lastPos - 1, Math.max(first, last));
    let minStep = Infinity;
    for (let k = k0; k <= k1; k++) {
      const xa = this.timeToX(times[k]), xb = this.timeToX(times[k + 1]);
      if (xb < 0 || xa > W) continue;
      minStep = Math.min(minStep, (xb - xa) / n);
    }
    if (minStep === Infinity) return 0;
    this._subMajors = majorGap(n) * minStep >= MIN_SUB_PX;
    return subStride(n, minStep);
  }

  _drawGrid(ctx) {
    const grid = this.grid;
    const L = this.layout;
    const C = this.colors;
    const W = L.width, H = L.height;
    const dpr = this.dpr;
    const st = this.stats;
    const times = grid.times;
    const yTop = L.wave.y;
    const { first, last } = visibleBeats(times, this.t0, this.t1);
    // Average beat width on screen; inside one beat, the width of that beat.
    const pxPerBeat = last > first
      ? (this.timeToX(times[last]) - this.timeToX(times[first])) / (last - first)
      : (this.width / Math.max(1e-9, this.span)) * grid.periodAt(grid.posAt((this.t0 + this.t1) / 2));

    // Subdivisions: only on-screen lines, never closer than 3 px. Too dense to
    // draw every line, every `stride`-th one is drawn (one stride for the whole
    // view, from its narrowest beat, so tempo drift cannot make neighbouring
    // beats thin differently); the work stays bounded by pixels, never by n.
    st.subLines = 0;
    st.subStride = 0;
    const n = this.subdivision;
    if (n && grid.lastPos >= 1) {
      const lw = crispWidth(1, dpr);
      const k0 = Math.max(0, first - 1), k1 = Math.min(grid.lastPos - 1, Math.max(first, last));
      const stride = this._subThinning(n, first, last);
      // Two tiers so 3/8 reads against 1/2: the half beat and the thirds are
      // stronger than the rest, drawn whenever they clear 3 px themselves.
      const majors = this._subMajors;
      st.subStride = stride;
      for (let tier = 0; tier < 2; tier++) {
        if (tier === 0 ? !stride : !majors) continue;
        ctx.beginPath();
        for (let k = k0; k <= k1; k++) {
          const xa = this.timeToX(times[k]), xb = this.timeToX(times[k + 1]);
          if (xb < 0 || xa > W) continue;
          // subLineRange() inlined: no object per beat interval per frame.
          const step = (xb - xa) / n;
          const lo = Math.max(1, Math.ceil((0 - xa) / step)), i1 = Math.min(n - 1, Math.floor((W - xa) / step));
          if (tier === 0) {
            for (let i = Math.ceil(lo / stride) * stride; i <= i1; i += stride) {
              if (majors && isMajorSub(i, n)) continue;
              const x = crispX(xa + i * step, lw, dpr);
              ctx.moveTo(x, yTop);
              ctx.lineTo(x, H);
              st.subLines++;
            }
          } else {
            // At most three: n/3, n/2, 2n/3.
            for (let m = 1; m < 6; m++) {
              if ((m * n) % 6 !== 0) continue;
              const i = (m * n) / 6;
              if (i < lo || i > i1 || !isMajorSub(i, n)) continue;
              const x = crispX(xa + i * step, lw, dpr);
              ctx.moveTo(x, yTop);
              ctx.lineTo(x, H);
              st.subLines++;
            }
          }
        }
        ctx.lineWidth = lw;
        ctx.strokeStyle = tier ? 'rgba(90, 169, 255, 0.34)' : 'rgba(90, 169, 255, 0.18)';
        ctx.stroke();
      }
    }

    // Plain beat lines, thinned when closer than MIN_BEAT_PX.
    st.beatLines = 0;
    st.downbeatLines = 0;
    const beats = grid.beats;
    {
      const lw = crispWidth(1, dpr);
      ctx.beginPath();
      let lastX = -Infinity;
      for (let i = first; i <= last; i++) {
        if (beats[i].downbeat) continue;
        const x = this.timeToX(times[i]);
        if (x - lastX < MIN_BEAT_PX) continue;
        lastX = x;
        const cx = crispX(x, lw, dpr);
        ctx.moveTo(cx, yTop);
        ctx.lineTo(cx, H);
        st.beatLines++;
      }
      ctx.lineWidth = lw;
      // With subdivision lines on screen the beats must stand out from them;
      // otherwise dense beats fade so the whole song reads as bars, not a comb.
      ctx.strokeStyle = st.subLines ? 'rgba(255, 255, 255, 0.30)' : C.beat;
      ctx.globalAlpha = st.subLines ? 1 : Math.min(1, Math.max(0.35, (pxPerBeat - 3) / 12));
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Downbeats: heavier, with bar numbers thinned to a power-of-two stride.
    const bars = grid.bars();
    let b0 = 0;
    {
      let lo = 0, hi = bars.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (times[Math.min(grid.lastPos, bars[m].startPos)] < this.t0) lo = m + 1; else hi = m; }
      b0 = lo;
    }
    let b1 = b0;
    while (b1 < bars.length && times[Math.min(grid.lastPos, bars[b1].startPos)] <= this.t1) b1++;
    const meter = bars[Math.max(0, Math.min(bars.length - 1, b0))]?.meter || 4;
    const lw2 = crispWidth(pxPerBeat * meter < 40 ? 1 : 1.5, dpr);
    ctx.beginPath();
    let lastX = -Infinity;
    for (let b = b0; b < b1; b++) {
      const bar = bars[b];
      if (bar.pickup || !beats[bar.startPos]?.downbeat) continue;
      const x = this.timeToX(times[bar.startPos]);
      if (x - lastX < MIN_BEAT_PX) continue;
      lastX = x;
      const cx = crispX(x, lw2, dpr);
      ctx.moveTo(cx, yTop);
      ctx.lineTo(cx, H);
      st.downbeatLines++;
    }
    ctx.lineWidth = lw2;
    ctx.strokeStyle = C.downbeat;
    ctx.stroke();

    // Bar numbers: a power-of-two stride over bar numbers keeps them regular
    // (1, 5, 9 …) instead of whatever greedy packing would leave.
    ctx.font = `10px ${C.mono}`;
    ctx.textBaseline = 'top';
    const stride = labelStride(pxPerBeat * meter, 34);
    ctx.fillStyle = C.muted;
    let labelRight = -Infinity;
    let firstLabelX = Infinity;
    for (let b = b0; b < b1; b++) {
      const bar = bars[b];
      if (bar.pickup || (bar.number - 1) % stride !== 0) continue;
      const x = this.timeToX(times[bar.startPos]) + 3;
      if (x < labelRight + 4) continue;
      const text = String(bar.number);
      ctx.fillText(text, x, yTop + 3);
      labelRight = x + text.length * 6.2;
      if (firstLabelX === Infinity) firstLabelX = x;
    }
    // Beat-in-bar numbers ("12.3") once beats are wide enough to carry them.
    const beatLabels = pxPerBeat >= 44;
    let firstBeatLabelX = Infinity;
    if (beatLabels && first <= last) {
      ctx.fillStyle = C.faint;
      for (let i = first; i <= last; i++) {
        if (beats[i].downbeat) continue;
        const bar = grid.barAt(i);
        if (bar.pickup) continue;
        const x = this.timeToX(times[i]) + 3;
        ctx.fillText(`${bar.number}.${i - bar.startPos + 1}`, x, yTop + 3);
        if (firstBeatLabelX === Infinity) firstBeatLabelX = x;
      }
    }
    // Zoomed in past the last line: name the bar (and beat) at the left edge
    // so a beat zoom always says where it is.
    const leftPos = Math.floor(grid.posAt(this.t0));
    if (leftPos >= 0 && leftPos <= grid.lastPos && Math.min(firstLabelX, firstBeatLabelX) > 48) {
      const bar = grid.barAt(leftPos);
      if (!bar.pickup) {
        ctx.fillStyle = C.faint;
        ctx.fillText(beatLabels ? `${bar.number}.${leftPos - bar.startPos + 1}` : String(bar.number), 3, yTop + 3);
      }
    }

    // Section boundaries and their chips.
    const secs = this.sections;
    if (secs.length) {
      const lw = crispWidth(1, dpr);
      ctx.beginPath();
      for (let i = 0; i < secs.length; i++) {
        const x = this.posToX(secs[i].start_beat);
        if (x < -1 || x > W + 1) continue;
        const cx = crispX(x, lw, dpr);
        ctx.moveTo(cx, L.header.y);
        ctx.lineTo(cx, H);
      }
      ctx.lineWidth = lw;
      ctx.strokeStyle = C.section;
      ctx.stroke();
      this._layoutChipsNow();
      this._drawChips(ctx);
    } else this._chipCount = 0;
  }

  _drawChips(ctx) {
    const L = this.layout;
    const C = this.colors;
    const hd = L.header;
    const ch = Math.max(10, hd.h - 6), cy = hd.y + (hd.h - ch) / 2;
    ctx.font = this._chipFont();
    ctx.textBaseline = 'middle';
    for (let k = 0; k < this._chipCount; k++) {
      const c = this._chips[k];
      ctx.fillStyle = 'rgba(90, 169, 255, 0.20)';
      ctx.beginPath();
      ctx.roundRect(c.x, cy, c.w, ch, ch / 2);
      ctx.fill();
      ctx.fillStyle = C.text;
      ctx.fillText(String(this.sections[c.i].label ?? ''), c.x + 7, cy + ch / 2 + 0.5);
    }
  }

  _drawRuler(ctx) {
    // No grid (slice editor): a seconds ruler in the header and faint ticks.
    this._chipCount = 0;
    this.stats.beatLines = this.stats.downbeatLines = this.stats.subLines = this.stats.subStride = 0;
    const L = this.layout;
    const C = this.colors;
    const W = L.width, H = L.height;
    const step = niceTimeStep(this.span, W, 80);
    const dpr = this.dpr;
    const lw = crispWidth(1, dpr);
    const k0 = Math.ceil(this.t0 / step), k1 = Math.floor(this.t1 / step);
    ctx.beginPath();
    for (let k = k0; k <= k1; k++) {
      const x = crispX(this.timeToX(k * step), lw, dpr);
      ctx.moveTo(x, L.header.y + L.header.h - 6);
      ctx.lineTo(x, H);
    }
    ctx.lineWidth = lw;
    ctx.strokeStyle = C.beat;
    ctx.stroke();
    ctx.font = `10px ${C.mono}`;
    ctx.textBaseline = 'top';
    ctx.fillStyle = C.muted;
    for (let k = k0; k <= k1; k++) ctx.fillText(formatTick(k * step, step), this.timeToX(k * step) + 3, L.header.y + 4);
  }

  /** CSS px the lane label chips cover at the left edge (screens can indent block text past it). */
  get laneLabelInset() { return 30; }

  _drawLaneLabels(ctx) {
    const L = this.layout;
    const C = this.colors;
    ctx.font = `600 11px ${C.font}`;
    ctx.textBaseline = 'middle';
    for (const ln of L.lanes) {
      const label = ln.lane.label;
      if (label == null || label === '' || ln.h < 10) continue;
      const text = String(label);
      const w = ctx.measureText(text).width + 10;
      ctx.fillStyle = 'rgba(15, 17, 22, 0.8)';
      ctx.fillRect(4, ln.y + 2, w, Math.min(18, ln.h - 4));
      ctx.fillStyle = ln.lane.active ? C.accent : C.muted;
      ctx.fillText(text, 9, ln.y + 2 + Math.min(18, ln.h - 4) / 2);
    }
  }

  // ---- Internals: dynamic layer ------------------------------------------

  _drawDynamic() {
    if (!this._d || this.disposed) return;
    const t = performance.now();
    this._dynDirty = false;
    const ctx = this._d.ctx;
    const dpr = this.dpr;
    const L = this.layout;
    const W = L.width, H = L.height;
    const C = this.colors;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const sel = this.selection;
    if (sel) {
      const a = sel.t0 != null ? this.timeToX(sel.t0) : this.posToX(sel.p0);
      const b = sel.t1 != null ? this.timeToX(sel.t1) : this.posToX(sel.p1);
      const x0 = Math.max(-2, Math.min(a, b)), x1 = Math.min(W + 2, Math.max(a, b));
      if (x1 > x0) {
        ctx.fillStyle = 'rgba(90, 169, 255, 0.16)';
        ctx.fillRect(x0, L.wave.y, x1 - x0, H - L.wave.y);
        ctx.fillStyle = C.accent;
        const lw = crispWidth(1, dpr);
        ctx.fillRect(this.crisp(x0, 1) - lw / 2, L.wave.y, lw, H - L.wave.y);
        ctx.fillRect(this.crisp(x1, 1) - lw / 2, L.wave.y, lw, H - L.wave.y);
      }
    }

    if (this.opts.hoverLine && this.hoverX != null && !this._drag?.panned) {
      const lw = crispWidth(1, dpr);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
      ctx.fillRect(this.crisp(this.hoverX, 1) - lw / 2, L.wave.y, lw, H - L.wave.y);
    }

    const cursorT = this.cursorTime != null ? this.cursorTime : this.cursorPos != null && this.grid ? this.grid.timeAt(this.cursorPos) : null;
    if (cursorT != null) {
      const x = this.timeToX(cursorT);
      if (x >= -8 && x <= W + 8) {
        const lw = crispWidth(2, dpr);
        ctx.fillStyle = C.cursor;
        ctx.fillRect(this.crisp(x, 2) - lw / 2, L.wave.y, lw, H - L.wave.y);
        const y = L.header.y + L.header.h;
        ctx.beginPath();
        ctx.moveTo(x - 6, y - 7); ctx.lineTo(x + 6, y - 7); ctx.lineTo(x, y); ctx.closePath();
        ctx.fill();
      }
    }

    if (this.playhead != null) {
      const x = this.timeToX(this.playhead);
      if (x >= -4 && x <= W + 4) {
        const lw = crispWidth(1.5, dpr);
        ctx.fillStyle = C.text;
        ctx.fillRect(this.crisp(x, 1.5) - lw / 2, L.header.y, lw, H - L.header.y);
      }
    }

    if (this.onDrawDynamic) {
      ctx.save();
      try { this.onDrawDynamic(ctx, this); } catch (e) { console.error(e); }
      ctx.restore();
    }

    const ms = performance.now() - t;
    this.stats.dynamicMs = ms;
    this.stats.dynamicDraws++;
    this._tDyn[this._nDyn++ % TIMING_LOG] = ms;
  }
}
