// Grid verification (spec "Grid verification"; milestone 4: "any beat can be
// fixed by hand or by tapping, and placements follow").
//
// The screen auditions the grid (the song with a click on every beat, looped
// over a selection, the playhead followed) and offers every correction in
// core/gridEdit.js: shift, halve or double the tempo, set the downbeat, drag
// one beat between pinned beats, and tap along to a region. Each correction
// goes through AppState.applyGridEdit with its mapPos, so placements,
// sections, chords and melody keep their musical moment. An edit that keeps
// beat indices (shift, drag, downbeat, a tap fix that keeps the count) leaves
// every position alone and moves its time; a tempo change or a re-indexed tap
// region moves positions and keeps their times.
//
// Undo is this screen's own stack, because AppState.applyGridEdit rebuilds
// the PlacementLoop (and with it the loop's history) on every grid edit. An
// entry holds the beats before and after (exact snapshots) and the forward
// map; undo re-applies the old beats with the inverse map, which is exact for
// every position the edit moved (a lookup of the values it produced) and a
// monotonic inversion for anything placed since. So a grid undo after placing
// in the editor keeps those placements on their musical moment.
//
// Pinned beats are stored in song.json as `grid_pins` (beat indices; an
// addition to the documented shape) so they survive a reload.
import { h, fill, Disposer, toast, loadCss, fmtTime, rafThrottle } from '../dom.js';
import { TimelineView } from '../canvas/timeline.js';
import { peaksOf } from '../canvas/peaks.js';
import { BeatGrid, canonicalPos } from '../../core/grid.js';
import { clipIdOf } from '../../core/project.js';
import {
  shiftGrid, halveTempo, doubleTempo, setDownbeat, dragBeat, nudgeBeat as nudgeOne, replaceRegion, inferMeter, snapSpans,
  LONG_PAUSE_BEATS,
} from '../../core/gridEdit.js';
import { START_DELAY_S } from '../../audio/preview.js';

loadCss(new URL('./grid.css', import.meta.url));

const MINUS = '−';
/** Repeated nudges of one kind inside this window merge into one undo step. */
const COALESCE_MS = 1500;
/** A beat interval this far off its local median is marked for a listen. */
const IRREGULAR = 0.12;
/** After an edit during playback, restart once the edits pause this long (the click grid is captured at play). */
const REPLAY_DELAY_MS = 140;
/** Smallest region a drag selects (s); shorter drags count as clicks. */
const MIN_REGION_S = 0.05;

const peaksCache = new WeakMap();
function peaksFor(buffer) {
  if (!buffer) return null;
  let p = peaksCache.get(buffer);
  if (!p) { p = peaksOf(buffer); peaksCache.set(buffer, p); }
  return p;
}

const pct = (x) => `${Math.round(x * 100)}%`;
const signed = (v, digits = 0) => `${v > 0 ? '+' : v < 0 ? MINUS : '±'}${Math.abs(v).toFixed(digits)}`;
const fmtMs = (ms, digits = 0) => `${signed(Math.round(ms * 10 ** digits) / 10 ** digits, digits)} ms`;

/** Median beat interval in seconds. */
export function medianPeriod(beats) {
  const n = beats.length - 1;
  if (n < 1) return NaN;
  const iv = new Float64Array(n);
  for (let i = 0; i < n; i++) iv[i] = beats[i + 1].t - beats[i].t;
  iv.sort();
  return n & 1 ? iv[n >> 1] : (iv[n / 2 - 1] + iv[n / 2]) / 2;
}

/**
 * Places worth a listen, found in the grid itself (song.json carries no
 * per-beat confidence): beat intervals more than 12% off the median of the
 * nine around them, and bars whose length is not the song's meter (the last
 * bar, which the recording may cut short, is skipped). Adjacent interval
 * spots merge, so one misplaced beat reads as one spot.
 * @returns {Array<{ kind: 'interval'|'bar', from: number, to: number, note: string }>}
 */
export function checkSpots(grid, meter) {
  const T = grid.times, n = T.length;
  const out = [];
  const w = new Float64Array(9);
  for (let i = 0; i + 1 < n; i++) {
    let k = 0;
    const a = Math.max(0, i - 4), b = Math.min(n - 2, i + 4);
    for (let j = a; j <= b; j++) w[k++] = T[j + 1] - T[j];
    const win = w.subarray(0, k).sort();
    const med = win[k >> 1];
    const r = (T[i + 1] - T[i]) / med;
    if (!(Math.abs(r - 1) > IRREGULAR)) continue;
    const last = out[out.length - 1];
    if (last && last.kind === 'interval' && last.to === i) { last.to = i + 1; continue; }
    out.push({ kind: 'interval', from: i, to: i + 1, note: `beat interval ${r > 1 ? 'long' : 'short'} by ${pct(Math.abs(r - 1))}` });
  }
  const bars = grid.bars();
  for (let k = 0; k < bars.length - 1; k++) {
    const bar = bars[k];
    if (!bar.pickup && bar.meter !== meter) out.push({ kind: 'bar', from: bar.startPos, to: bar.endPos, note: `bar ${bar.number} has ${bar.meter} beats` });
  }
  return out.sort((x, y) => x.from - y.from);
}

/** The identity test AppState.applyGridEdit applies (four sample positions). */
function probeIdentity(map) {
  return [0, 1.5, 7.25, 100].every((p) => Math.abs(map(p) - p) < 1e-9);
}

/** q such that f(q) = target, for an increasing f defined on all reals. */
function invertMonotonic(f, target) {
  let lo = target - 1, hi = target + 1, step = 2;
  for (let k = 0; k < 64 && f(lo) > target; k++) { lo -= step; step *= 2; }
  step = 2;
  for (let k = 0; k < 64 && f(hi) < target; k++) { hi += step; step *= 2; }
  for (let k = 0; k < 90 && hi - lo > 1e-12; k++) {
    const m = (lo + hi) / 2;
    if (f(m) < target) lo = m; else hi = m;
  }
  return (lo + hi) / 2;
}

function sameBeats(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i].t !== b[i].t || !!a[i].downbeat !== !!b[i].downbeat) return false;
  return true;
}

function samePins(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Pins (beat indices) carried through a position map: a pin whose beat maps
 *  onto a whole beat follows it; one that lands between beats was dropped. */
function mapPins(pins, map, drop = null) {
  const out = [];
  for (const i of pins) {
    if (drop && i >= drop[0] && i <= drop[1]) continue;
    const p = map ? map(i) : i;
    const r = Math.round(p);
    if (Math.abs(p - r) < 1e-6 && r >= 0) out.push(r);
  }
  return [...new Set(out)].sort((x, y) => x - y);
}

export default function create(state, app) {
  const life = new Disposer();
  let live = null; // listeners while mounted

  // ---- screen state -------------------------------------------------------------
  let song = null;            // the song object the screen is set up for
  let pins = [];              // sorted beat indices
  let selBeat = -1;
  let region = null;          // { t0, t1 } seconds (tap-along and loop)
  let playFrom = null;        // beats; set by a click on the waveform
  let secIdx = 0;
  let wholeSong = false;
  let undoStack = [];
  let redoStack = [];
  let applying = false;
  let drag = null;
  let spots = [];
  let meter = 4;
  let meterTouched = false;
  let playOpts = null;
  let replayTimer = 0;
  let colors = null;
  const tap = { running: false, times: [], region: null, result: null, used: [] };

  const transport = () => state.services.transport || null;

  // ---- DOM ------------------------------------------------------------------------
  const titleEl = h('div.grid-song.muted.small');
  const factsEl = h('div.grid-facts');
  const confEl = h('div.grid-conf.small');
  const verifyBox = h('input', { type: 'checkbox', onchange: (e) => { setVerified(e.target.checked); e.target.blur(); } });
  const verifyEl = h('label.verify-toggle', { title: 'Mark the grid as auditioned and correct (song.json grid_verified)' }, verifyBox, h('span', null, 'Grid verified'));

  const playBtn = h('button.btn.primary.play-btn', { onclick: () => togglePlay(), title: 'Play the song with a click on every beat (Space or Enter)' }, '▶ Play with click');
  const clickBox = h('input', { type: 'checkbox', checked: true, onchange: (e) => { e.target.blur(); replayAfterEdit(true); } });
  const loopBox = h('input', { type: 'checkbox', onchange: (e) => { e.target.blur(); if (transport()?.playing && !tap.running) startPlay(); } });
  const followBox = h('input', { type: 'checkbox', checked: true, onchange: (e) => { e.target.blur(); view.setFollow(e.target.checked && transport()?.playing ? 'page' : null); } });
  const readoutEl = h('span.grid-readout.num.small');
  const undoBtn = h('button.btn.small.undo-btn', { onclick: () => undo() }, '↶ Undo');
  const redoBtn = h('button.btn.small.redo-btn', { onclick: () => redo() }, '↷ Redo');
  const wholeBtn = h('button.btn.small.whole-btn', { onclick: () => toggleWhole(), title: 'Whole song (Z)' }, 'Whole song');

  // Shift
  const msInput = h('input.ms-input.num', { type: 'text', value: '-10', spellcheck: false, inputMode: 'decimal', title: 'Milliseconds: negative moves the grid earlier. Enter applies.' });
  // Enter applies and hands the keys back to the grid (Ctrl+Z, Space, arrows),
  // as every other control here does after use.
  msInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); shiftByField(); msInput.blur(); } });
  const nudge = (ms, label, key) => h('button.btn.small.nudge', { onclick: () => shiftBy(ms), title: `${ms < 0 ? 'Earlier' : 'Later'} by ${Math.abs(ms)} ms (${key})`, dataset: { ms: String(ms) } }, label);

  // Tempo
  const tempoNote = h('div.small.muted.tempo-note.num');

  // Beat
  const beatInfo = h('div.beat-info.small.num');
  const meterInput = h('input.meter-input.num', { type: 'number', min: 1, max: 32, step: 1, value: 4, title: 'Beats per bar from the chosen downbeat' });
  meterInput.addEventListener('change', () => { meterTouched = true; meterInput.blur(); });
  const scopeSel = h('select.scope-select', {
    title: 'Which bars to re-flag. "Up to odd bars": the run of regular bars around the beat, stopping at a bar of another length (on a song with no odd bar that is the whole song). "Whole song": every bar.',
    onchange: (e) => e.target.blur(),
  }, h('option', { value: 'local' }, 'up to odd bars'), h('option', { value: 'all' }, 'whole song'));
  const downBtn = h('button.btn.small.downbeat-btn', { onclick: () => makeDownbeat(), title: 'Make the selected beat a downbeat (D)' }, 'Make downbeat');
  const pinBtn = h('button.btn.small.pin-btn', { onclick: () => togglePin(selBeat), title: 'Pin or unpin the selected beat (P, or Ctrl+click a line)' }, 'Pin');
  const pinAroundBtn = h('button.btn.small.pin-around-btn', { onclick: () => pinNeighbours(), title: 'Pin the beats on either side, so a drag moves this beat alone (N)' }, 'Pin neighbours');
  const clearPinsBtn = h('button.btn.small.ghost.clear-pins-btn', { onclick: () => setPinsUndoable([], 'clear pins') }, 'Clear pins');
  const beatNudgeL = h('button.btn.small.beat-nudge', { onclick: (e) => { nudgeBeat(-1); e.currentTarget.blur(); }, title: 'Selected beat 1 ms earlier; no other beat moves (, ; Shift: 10 ms)' }, `${MINUS}1 ms`);
  const beatNudgeR = h('button.btn.small.beat-nudge', { onclick: (e) => { nudgeBeat(+1); e.currentTarget.blur(); }, title: 'Selected beat 1 ms later; no other beat moves (. ; Shift: 10 ms)' }, '+1 ms');

  // Tap
  const regionInfo = h('div.region-info.small.num');
  const tapBtn = h('button.btn.small.tap-btn', { onclick: () => (tap.running ? stopPlay() : startTapPass()), title: 'Play the selected region with a one-bar count-in; tap T on every beat' }, '● Tap along (T)');
  const tapPad = h('button.btn.small.tap-pad', { title: 'Tap here on every beat (or press T)', onpointerdown: (e) => { e.preventDefault(); recordTap(e); } }, 'Tap');
  const applyTapBtn = h('button.btn.small.primary.apply-tap-btn', { onclick: () => applyTaps(), title: 'Replace the region with the fitted beats (A)' }, 'Apply');
  const discardTapBtn = h('button.btn.small.ghost.discard-tap-btn', { onclick: () => discardTaps() }, 'Discard');
  const tapInfo = h('div.tap-info.small.num');
  const tapWarn = h('div.tap-warn.small');

  // The next step of the journey (UI.md tabs: Song · Clips · Setup · Editor).
  const nextBtn = h('button.btn.primary.next-btn', { onclick: () => app.show('clips'), title: 'Check the slices of each clip next (the Clips tab)' }, 'Next: Clips →');

  const host = h('div.grid-view');
  const el = h('section.screen.grid-screen', null,
    h('header.grid-head', null,
      h('div.grid-title', null, h('h1', null, 'Song grid'), titleEl),
      factsEl,
      confEl,
      h('span.spacer'),
      verifyEl,
      nextBtn),
    h('div.grid-bar', null,
      playBtn,
      h('label.check', { title: 'Click on every beat (C)' }, clickBox, 'Click'),
      h('label.check', { title: 'Loop the selection, or the visible range without one (L)' }, loopBox, 'Loop'),
      h('label.check', { title: 'Keep the playhead in view' }, followBox, 'Follow'),
      readoutEl,
      h('span.spacer'),
      h('button.btn.small', { onclick: () => stepSection(-1), title: 'Previous section (PageUp)' }, '◀'),
      h('button.btn.small', { onclick: () => stepSection(+1), title: 'Next section (PageDown)' }, '▶'),
      wholeBtn,
      h('span.bar-sep'),
      undoBtn, redoBtn),
    host,
    h('div.grid-tools', null,
      h('section.grid-tool.tool-shift', null,
        h('h3', null, 'Shift the grid'),
        h('div.row.wrap', null,
          nudge(-10, `${MINUS}10`, 'Shift+←'), nudge(-1, `${MINUS}1`, '←'),
          msInput, h('span.muted.small', null, 'ms'),
          h('button.btn.small.shift-btn', { onclick: () => shiftByField() }, 'Shift'),
          nudge(1, '+1', '→'), nudge(10, '+10', 'Shift+→')),
        h('div.small.muted', null, 'Every beat moves; placements keep their beats. ← → 1 ms, Shift 10 ms.')),
      h('section.grid-tool.tool-tempo', null,
        h('h3', null, 'Tempo'),
        h('div.row.wrap', null,
          h('button.btn.small.halve-btn', { onclick: () => halve(), title: 'Keep every other beat ([)' }, '½ Halve'),
          h('button.btn.small.double-btn', { onclick: () => double(), title: 'Insert a beat between every two (])' }, '×2 Double')),
        tempoNote),
      h('section.grid-tool.tool-beat', null,
        h('h3', null, 'Beat'),
        beatInfo,
        h('div.row.wrap', null, downBtn, meterInput, h('span.muted.small', null, 'per bar,'), scopeSel),
        h('div.row.wrap', null, pinBtn, pinAroundBtn, clearPinsBtn, beatNudgeL, beatNudgeR),
        h('div.small.muted.beat-help', null, 'Drag a beat line to move it: the beats up to the nearest pins (or the song ends) follow on a smooth taper and keep their own timing. Alt+drag re-spaces them in a straight line. Nudge moves one beat only.')),
      h('section.grid-tool.tool-tap', null,
        h('h3', null, 'Tap along'),
        regionInfo,
        h('div.row.wrap', null, tapBtn, tapPad, applyTapBtn, discardTapBtn),
        tapInfo,
        tapWarn)),
    h('div.grid-help.small.muted', null,
      'Space play/stop · L loop · click a beat to select it (D downbeat, P pin, N pin neighbours, , . nudge) · drag empty space to select a region · T tap along, A apply · [ ] halve/double · Ctrl+Z / Ctrl+Y undo/redo · Z whole song · PgUp/PgDn sections · wheel zooms, middle-drag pans · click a chord to hear it'),
  );

  const view = new TimelineView(host, { lanes: [{ id: 'chords', height: 20, label: 'Chords' }, { id: 'vox', height: 30, label: 'Vox' }], dragPan: 'middle' });
  view.onPointerDown = onDown;
  view.onPointerMove = onMove;
  view.onPointerUp = onUp;
  view.onPointerLeave = () => { if (!transport()?.playing) readoutEl.textContent = ''; };
  view.onDrawStatic = drawStatic;
  view.onDrawDynamic = drawDynamic;
  life.add(() => view.dispose());

  const renderUi = rafThrottle(() => renderPanels());

  // ---- song setup and refresh --------------------------------------------------------

  function setupForSong() {
    song = state.song;
    undoStack = [];
    redoStack = [];
    selBeat = -1;
    region = null;
    playFrom = null;
    secIdx = 0;
    wholeSong = false;
    meterTouched = false;
    resetTaps();
    pins = readPins();
    view.setSelection(null);
    view.setCursor(null);
    view.setAudio(peaksFor(state.songBuffer), song.duration_s);
    syncGrid();
    view.showSections(0, 2);
  }

  function readPins() {
    const n = state.grid?.count ?? 0;
    const raw = Array.isArray(state.song?.grid_pins) ? state.song.grid_pins : [];
    return [...new Set(raw.filter((i) => Number.isInteger(i) && i >= 0 && i < n))].sort((a, b) => a - b);
  }

  /** The view and the derived facts after any song change. */
  function syncGrid() {
    const g = state.grid;
    view.setGrid(g);
    view.setSections(state.sections);
    meter = inferMeter(state.song.beats);
    if (!meterTouched) meterInput.value = String(meter);
    spots = checkSpots(g, meter);
    pins = readPins();
    if (selBeat > g.lastPos) selBeat = -1;
    if (tap.region && !tap.running) refit();
    view.invalidate();
    renderUi();
  }

  function readColors() {
    const cs = getComputedStyle(el);
    const v = (n, f) => cs.getPropertyValue(n).trim() || f;
    colors = {
      accent: v('--accent', '#5aa9ff'), warn: v('--warn', '#ffb347'), good: v('--good', '#5ad19a'), cursor: v('--cursor', '#ffe066'),
      text: v('--text', '#e6e9ef'), muted: v('--muted', '#8a93a6'), panel: v('--panel-2', '#1d212a'), mono: v('--mono', 'monospace'), font: v('--font', 'sans-serif'),
      clips: Array.from({ length: 8 }, (_, i) => v(`--clip-${i + 1}`, '#5aa9ff')),
    };
  }

  // ---- applying edits ------------------------------------------------------------------

  /**
   * Install new beats with a position map through AppState.applyGridEdit.
   * The map is canonicalised (applyGridEdit stores what it returns). When
   * applyGridEdit's four-point identity probe would take a real map for the
   * identity (a re-indexed tap region past beat 100 maps 0, 1.5, 7.25 and 100
   * onto themselves), the positions are moved here instead: events and the
   * cursor through state.edit first (the loop rebuild that follows drops that
   * undo step, so the editor never undoes half a grid edit), then the beats,
   * then the song's spans.
   */
  function remapWith(beats, rawMap, reason) {
    const map = rawMap ? (p) => canonicalPos(rawMap(p)) : null;
    if (map && !probeIdentity(map)) { state.applyGridEdit({ beats, mapPos: map }, reason); return; }
    const s = state.song;
    const moves = map && (
      state.project.events.some((e) => Math.abs(map(e.pos) - e.pos) > 1e-9)
      || [s.sections, s.chords, s.melody || [], s.key_regions || []].some((list) => list.some((o) => Math.abs(map(o.start_beat) - o.start_beat) > 1e-9 || Math.abs(map(o.end_beat) - o.end_beat) > 1e-9))
      || Math.abs(map(state.project.session?.cursor ?? 0) - (state.project.session?.cursor ?? 0)) > 1e-9);
    if (!moves) { state.applyGridEdit({ beats, mapPos: null }, reason); return; }
    const span = (o) => ({ ...o, start_beat: map(o.start_beat), end_beat: map(o.end_beat) });
    const sections = s.sections.map(span), chords = s.chords.map(span), melody = (s.melody || []).map(span);
    const keyRegions = s.key_regions ? s.key_regions.map(span) : null;
    state.edit('grid remap', (project, loop) => {
      project.events = project.events.map((e) => ({ ...e, pos: map(e.pos) }));
      loop.cursor = map(loop.cursor);
    });
    state.applyGridEdit({ beats, mapPos: null }, reason);
    state.setSongField('sections', sections);
    state.setSongField('chords', chords);
    state.setSongField('melody', melody);
    if (keyRegions) state.setSongField('key_regions', keyRegions);
  }

  /** Inverse of a forward map: exact for every value the forward map produced from the project as it is now. */
  function inverseOf(rawMap, linear) {
    if (linear) return (p) => (p - linear.b) / linear.a;
    const map = (p) => canonicalPos(rawMap(p));
    const back = new Map();
    const note = (p) => { if (Number.isFinite(p)) back.set(map(p), p); };
    const s = state.song;
    for (const list of [s.sections, s.chords, s.melody || [], s.key_regions || []]) for (const o of list) { note(o.start_beat); note(o.end_beat); }
    for (const e of state.project.events) note(e.pos);
    note(state.project.session?.cursor ?? 0);
    return (q) => (back.has(q) ? back.get(q) : invertMonotonic(rawMap, q));
  }

  // MIDI alignment is song beats = offset + MIDI beat × scale; a linear grid
  // map (a·p + b) keeps the notes on their moments when applied to both terms.
  // AppState.applyGridEdit does not move it, so the screen does, unless the
  // state already did.
  function followMidi(linear, before) {
    const m = state.project.melody;
    if (!linear || !m || !(m.source === 'midi' || m.file)) return;
    if (!Number.isFinite(m.offset_beats) || !Number.isFinite(m.beat_scale)) return;
    if (m.offset_beats !== before.offset_beats || m.beat_scale !== before.beat_scale) return;
    state.setMelody({ offset_beats: canonicalPos(linear.a * m.offset_beats + linear.b), beat_scale: m.beat_scale * linear.a });
  }

  /** The song's whole-beat spans (sections, chords, key regions), as stored. */
  function readSpans() {
    const s = state.song;
    return { sections: s.sections, chords: s.chords, key_regions: s.key_regions ?? null };
  }

  /**
   * Spans after a re-indexing map, back on whole beats (ARCHITECTURE:
   * sections sit on whole beats and tile from beat 0 to the last beat), so
   * the editor's PageDown and Space land on a beat. Placements and melody
   * notes keep their exact moments.
   */
  function snappedSpans() {
    const s = state.song;
    const last = s.beats.length - 1;
    return {
      sections: snapSpans(s.sections, { tile: true, start: 0, end: last }),
      chords: snapSpans(s.chords),
      key_regions: s.key_regions ? snapSpans(s.key_regions) : null,
    };
  }

  function setSpans(sp) {
    const s = state.song;
    const differs = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
    if (differs(s.sections, sp.sections)) state.setSongField('sections', sp.sections);
    if (differs(s.chords, sp.chords)) state.setSongField('chords', sp.chords);
    if (sp.key_regions && differs(s.key_regions, sp.key_regions)) state.setSongField('key_regions', sp.key_regions);
  }

  /**
   * spans: exact spans to install after the remap (undo and redo), or
   * 'snap' to round the remapped ones onto whole beats (a new edit).
   */
  function applyState({ beats, map = null, linear = null, pins: nextPins, bpm, verified = null, reason, spans = null }) {
    const melodyBefore = { ...(state.project.melody || {}) };
    applying = true;
    try {
      if (beats !== state.song.beats) remapWith(beats, map, reason);
      if (spans === 'snap') setSpans(snappedSpans());
      else if (spans) setSpans(spans);
      const curPins = Array.isArray(state.song.grid_pins) ? state.song.grid_pins : [];
      if (!samePins(curPins, nextPins)) state.setSongField('grid_pins', nextPins);
      if (bpm != null && bpm !== state.song.bpm) state.setSongField('bpm', bpm);
      if (verified != null && !!verified !== !!state.song.grid_verified) state.setSongField('grid_verified', !!verified);
      followMidi(linear, melodyBefore);
    } finally {
      applying = false;
    }
    if (map) followView(map);
    syncGrid();
    replayAfterEdit();
  }

  function followView(rawMap) {
    if (selBeat >= 0) {
      const p = rawMap(selBeat), r = Math.round(p);
      selBeat = Math.abs(p - r) < 1e-6 && r >= 0 ? r : -1;
    }
    if (playFrom != null) { playFrom = canonicalPos(rawMap(playFrom)); view.setCursor(playFrom); }
  }

  /**
   * Apply one correction and record it. result: a gridEdit return value.
   * map: its mapPos when it moves positions (null for index-preserving edits).
   * linear: { a, b } when map is a·p + b. coalesce: a key that lets repeated
   * nudges merge into the step on top of the stack.
   */
  function commit({ label, result, map = null, linear = null, nextPins = null, coalesce = null, ms = 0 }) {
    for (const w of result.warnings || []) toast(w, 'warn', 4000);
    const beforeBeats = state.song.beats;
    const afterBeats = result.beats;
    const pinsBefore = pins.slice();
    const pinsAfter = nextPins ?? mapPins(pins, map);
    const beatsChanged = !sameBeats(beforeBeats, afterBeats);
    if (!beatsChanged && samePins(pinsBefore, pinsAfter)) return false;
    const finalBeats = beatsChanged ? afterBeats : beforeBeats;
    const bpmBefore = state.song.bpm ?? null;
    let bpmAfter = bpmBefore;
    if (beatsChanged && bpmBefore > 0) {
      const r = medianPeriod(beforeBeats) / medianPeriod(afterBeats);
      if (Math.abs(r - 1) > 1e-3) bpmAfter = Math.round(bpmBefore * r * 100) / 100;
    }
    const top = undoStack[undoStack.length - 1];
    // Only a run of the same nudge merges: anything else that changed since
    // the top step (the verified tick, the pins) seals it, so one Ctrl+Z
    // never undoes more than the user did in that run.
    const merge = coalesce && top && top.coalesce === coalesce && !top.sealed && !top.map && !map && !redoStack.length
      && performance.now() - top.at < COALESCE_MS && state.song.beats === top.afterBeats
      && !!state.song.grid_verified === !!top.verifiedAfter && samePins(pinsBefore, top.pinsAfter);
    const inverse = map ? inverseOf(map, linear) : null;
    // A grid changed since it was auditioned is no longer verified (spec: it
    // counts as aligned once the user has heard it).
    const verifiedBefore = !!state.song.grid_verified;
    const unverify = beatsChanged && verifiedBefore;
    const spansBefore = map ? readSpans() : null;
    const earlyBefore = map ? state.project.events.filter((e) => e.pos < 0).length : 0;
    applyState({ beats: finalBeats, map, linear, pins: pinsAfter, bpm: bpmAfter, verified: unverify ? false : null, reason: `grid:${label}`, spans: map ? 'snap' : null });
    const spansAfter = map ? readSpans() : null;
    if (unverify) toast('The grid changed, so it is no longer marked verified: listen again and re-check it', 'info', 3500);
    // Sections now start on beat 0, so a placement the map put before it
    // (a phase-1 halve maps beat 0 to −0.5) keeps its moment but sits ahead
    // of the first section.
    const early = map ? state.project.events.filter((e) => e.pos < 0).length - earlyBefore : 0;
    if (early > 0) toast(`${early} placement${early === 1 ? ' now sits' : 's now sit'} before beat 0, ahead of the first section: ${early === 1 ? 'it keeps its' : 'they keep their'} moment; move ${early === 1 ? 'it' : 'them'} in the Editor if needed`, 'warn', 5000);
    if (map && !nextPins && pinsAfter.length < pinsBefore.length) {
      const k = pinsBefore.length - pinsAfter.length;
      toast(`${k} pin${k === 1 ? '' : 's'} sat on beats this edit removed, so ${k === 1 ? 'it was' : 'they were'} dropped: re-pin before dragging`, 'warn', 5000);
    }
    if (merge) {
      top.afterBeats = finalBeats;
      top.pinsAfter = pinsAfter;
      top.bpmAfter = bpmAfter;
      if (unverify) top.verifiedAfter = false;
      top.at = performance.now();
      top.ms += ms;
      if (coalesce === 'shift') top.label = `shift ${fmtMs(top.ms)}`;
    } else {
      undoStack.push({
        label, coalesce, ms, at: performance.now(), map, linear, inverse,
        beforeBeats, afterBeats: finalBeats, pinsBefore, pinsAfter, bpmBefore, bpmAfter, spansBefore, spansAfter,
        verifiedBefore, verifiedAfter: unverify ? false : verifiedBefore,
      });
    }
    redoStack = [];
    renderUi();
    return true;
  }

  function undo() {
    const e = undoStack[undoStack.length - 1];
    if (!e) { flash('Nothing to undo on the grid'); return; }
    if (state.song.beats !== e.afterBeats) { staleHistory(); return; }
    undoStack.pop();
    applyState({ beats: e.beforeBeats, map: e.inverse, linear: e.linear && { a: 1 / e.linear.a, b: -e.linear.b / e.linear.a }, pins: e.pinsBefore, bpm: e.bpmBefore, verified: e.verifiedBefore, reason: 'grid:undo', spans: e.spansBefore });
    redoStack.push(e);
    flash(`Undid ${e.label}`);
    renderUi();
  }

  function redo() {
    const e = redoStack[redoStack.length - 1];
    if (!e) { flash('Nothing to redo on the grid'); return; }
    if (state.song.beats !== e.beforeBeats) { staleHistory(); return; }
    redoStack.pop();
    // The forward map again: the inverse put every position back exactly, so
    // this lands on the same values the edit produced the first time.
    applyState({ beats: e.afterBeats, map: e.map, linear: e.linear, pins: e.pinsAfter, bpm: e.bpmAfter, verified: e.verifiedAfter, reason: 'grid:redo', spans: e.spansAfter });
    undoStack.push(e);
    flash(`Redid ${e.label}`);
    renderUi();
  }

  // Undo feedback goes in the bar's readout, not a toast: a run of Ctrl+Z
  // would stack a toast per step over the tools.
  let flashTimer = 0;
  function flash(text) {
    readoutEl.textContent = text;
    readoutEl.classList.add('flash');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      readoutEl.classList.remove('flash');
      if (readoutEl.textContent === text) readoutEl.textContent = '';
    }, 1800);
  }

  function staleHistory() {
    undoStack = [];
    redoStack = [];
    toast('The grid was changed elsewhere, so its undo history was cleared', 'warn', 4000);
    renderUi();
  }

  // ---- corrections ----------------------------------------------------------------------

  function shiftBy(ms) {
    if (!ms || !Number.isFinite(ms)) return;
    commit({ label: `shift ${fmtMs(ms)}`, result: shiftGrid(state.song.beats, ms / 1000), coalesce: 'shift', ms });
  }

  function shiftByField() {
    const v = parseFloat(String(msInput.value).replace(MINUS, '-').replace(/ms$/i, ''));
    if (!Number.isFinite(v) || !v) { toast('Type a number of milliseconds (negative is earlier)', 'warn'); return; }
    shiftBy(v);
  }

  function halve() {
    const r = halveTempo(state.song.beats);
    commit({ label: 'halve tempo', result: r, map: r.mapPos, linear: r.rephasedAt.length ? null : { a: 0.5, b: -r.phase / 2 } });
    midiNote(r.rephasedAt.length > 0);
  }

  function double() {
    const r = doubleTempo(state.song.beats);
    commit({ label: 'double tempo', result: r, map: r.mapPos, linear: { a: 2, b: 0 } });
  }

  function midiNote(nonLinear) {
    const m = state.project.melody;
    if (nonLinear && m && (m.source === 'midi' || m.file)) toast('Check the MIDI offset in Mix: this edit re-indexed only part of the grid', 'warn', 5000);
  }

  function makeDownbeat() {
    if (selBeat < 0) { toast('Click a beat line first, then make it the downbeat', 'warn'); return; }
    const m = Math.round(+meterInput.value);
    const r = setDownbeat(state.song.beats, selBeat, m >= 1 ? m : meter, { scope: scopeSel.value === 'all' ? 'all' : 'local' });
    if (!commit({ label: `downbeat at beat ${selBeat}`, result: r })) toast(`Beat ${selBeat} is already a downbeat every ${r.meter} beats`);
  }

  function togglePin(index) {
    if (!(index >= 0)) { toast('Click a beat line first, then pin it', 'warn'); return; }
    const next = pins.includes(index) ? pins.filter((i) => i !== index) : [...pins, index].sort((a, b) => a - b);
    setPinsUndoable(next, pins.includes(index) ? `unpin beat ${index}` : `pin beat ${index}`);
  }

  function pinNeighbours() {
    if (selBeat < 0) { toast('Click a beat line first', 'warn'); return; }
    const add = [selBeat - 1, selBeat + 1].filter((i) => i >= 0 && i <= state.grid.lastPos);
    setPinsUndoable([...new Set([...pins, ...add])].sort((a, b) => a - b), `pin around beat ${selBeat}`);
  }

  function setPinsUndoable(next, label) {
    if (samePins(next, pins)) return;
    commit({ label, result: { beats: state.song.beats, warnings: [] }, nextPins: next });
  }

  // Owner's decision 2026-12-18: a nudge moves the selected beat only.
  function nudgeBeat(ms) {
    if (selBeat < 0) { toast('Click a beat line first', 'warn'); return; }
    const r = nudgeOne(state.song.beats, selBeat, ms / 1000, new Set(pins));
    commit({ label: `nudge beat ${selBeat}`, result: r, nextPins: [...r.pinned].sort((a, b) => a - b), coalesce: `nudge:${selBeat}` });
  }

  function setVerified(on) {
    if (!!state.song.grid_verified === !!on) return;
    // A later nudge must not merge into the step before the tick.
    const top = undoStack[undoStack.length - 1];
    if (top) top.sealed = true;
    applying = true;
    try { state.setSongField('grid_verified', !!on); } finally { applying = false; }
    renderUi();
  }

  // ---- tap along ---------------------------------------------------------------------------

  function resetTaps() {
    tap.running = false;
    tap.times = [];
    tap.used = [];
    tap.region = null;
    tap.result = null;
  }

  function startTapPass() {
    const tr = transport();
    if (!tr) { toast('Audio playback is not available, so there is nothing to tap along to', 'warn'); return; }
    if (!region) { toast('Select a region first: drag across the waveform', 'warn'); return; }
    const g = state.grid;
    const p0 = g.posAt(region.t0);
    const bar = g.barAt(Math.max(0, p0));
    // A one-bar count-in, so the first beat of the region is tapped in time.
    // Near the song start the count-in reaches before 0 s, where the preview
    // plays silence; the beats there get their own count-in clicks (the
    // pass has no metronome, so the old grid's click cannot pull the taps).
    const from = Math.min(g.timeAt(p0 - (bar?.meter || meter)), region.t0);
    const to = region.t1 + 0.5 * g.periodAt(g.posAt(region.t1));
    tap.times = [];
    tap.used = [];
    tap.result = null;
    tap.region = { ...region };
    tap.running = true;
    // One pass, no click: a second pass would interleave with the first, and
    // the old grid's click would pull the taps toward it.
    playOpts = { from, to, loop: false, solo: 'song', metronome: false };
    stopCountIn();
    try { tr.play(playOpts); } catch (e) { tap.running = false; toast(`Playback failed: ${e.message}`, 'error'); }
    if (tap.running) scheduleCountIn(tr, from, p0);
    attachPlayhead();
    view.invalidateStatic();
    renderUi();
  }

  // ---- count-in clicks and chord audition (own nodes on the preview's context) ----

  let countIn = { nodes: [], times: [] };
  function audioCtx(tr) {
    try { return tr?.preview?.ctx || null; } catch { return null; }
  }

  /** Clicks on the count-in beats that fall before the song starts (song time < 0). */
  function scheduleCountIn(tr, from, p0) {
    const ctx = audioCtx(tr);
    const g = state.grid;
    const times = [];
    for (let k = Math.ceil(g.posAt(from) - 1e-6); k < p0 - 1e-6; k++) {
      const t = g.timeAt(k);
      if (t >= from - 1e-6 && t < 0) times.push(t);
    }
    countIn = { nodes: [], times };
    if (!ctx || !times.length) return;
    // The preview's pass starts START_DELAY_S after play() at the start the
    // transport really used (it may pad earlier for a lead-in); the music
    // also runs through the master limiter's delay, which these clicks skip.
    const start = Number.isFinite(tr._opts?.from) ? tr._opts.from : from;
    const lat = Number.isFinite(tr.preview?.vocalLatency) ? tr.preview.vocalLatency : 0;
    const c0 = ctx.currentTime + START_DELAY_S + lat;
    for (const t of times) {
      const at = c0 + (t - start);
      if (at < ctx.currentTime) continue;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 1500;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.35, at + 0.002);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.05);
      osc.connect(gain).connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.06);
      osc.onended = () => { osc.disconnect(); gain.disconnect(); };
      countIn.nodes.push(osc);
    }
  }

  function stopCountIn() {
    for (const n of countIn.nodes) { try { n.stop(); } catch { /* already stopped */ } }
    countIn.nodes = [];
  }

  const PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  /** Pitch class of a chord root name ('Bb', 'F#'), or NaN. */
  function rootPc(name) {
    const m = /^([A-G])([#b♯♭]*)/.exec(String(name || ''));
    if (!m) return NaN;
    let pc = PC[m[1]];
    for (const ch of m[2]) pc += ch === '#' || ch === '♯' ? 1 : -1;
    return ((pc % 12) + 12) % 12;
  }

  function chordName(c) {
    return `${c.root ?? '?'}${c.quality === 'min' ? 'm' : ''}`;
  }

  let lastChordAudition = null;
  /** A short triad for one chord (root in octave 3, the song's tuning applied). */
  function auditionChord(c) {
    const ctx = audioCtx(transport());
    const pc = rootPc(c.root);
    lastChordAudition = { name: chordName(c), start_beat: c.start_beat, midi: [] };
    flash(`${chordName(c)} · beats ${c.start_beat}–${c.end_beat}`);
    if (!Number.isFinite(pc)) return;
    const root = 48 + pc;
    const notes = [root, root + (c.quality === 'min' ? 3 : 4), root + 7, root + 12];
    lastChordAudition.midi = notes;
    if (!ctx) return;
    try { if (ctx.state !== 'running') ctx.resume().catch(() => {}); } catch { /* ignore */ }
    const cents = Number.isFinite(state.song?.tuning_cents) ? state.song.tuning_cents : 0;
    const at = ctx.currentTime + 0.02;
    const out = ctx.createGain();
    out.gain.setValueAtTime(0.0001, at);
    out.gain.exponentialRampToValueAtTime(0.22, at + 0.02);
    out.gain.setValueAtTime(0.22, at + 0.6);
    out.gain.exponentialRampToValueAtTime(0.0001, at + 1.1);
    out.connect(ctx.destination);
    for (const m of notes) {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = 440 * 2 ** ((m + cents / 100 - 69) / 12);
      osc.connect(out);
      osc.start(at);
      osc.stop(at + 1.15);
      osc.onended = () => osc.disconnect();
    }
    setTimeout(() => out.disconnect(), 1400);
  }

  function chordAt(pos) {
    return (state.song?.chords || []).find((c) => pos >= c.start_beat && pos < c.end_beat) || null;
  }

  function recordTap(e) {
    const tr = transport();
    if (!tap.running || !tr?.playing) {
      // A tap that lands after the pass stopped (it ends half a beat past
      // the region) must not wipe the fitted result shown for review: with a
      // fit or taps pending, only the Tap along button starts a new pass.
      if (tap.running) return;
      if (tap.result || tap.times.length) { flash('Apply (A) or discard the taps, or press Tap along to start again'); return; }
      startTapPass();
      return;
    }
    // The handler runs a little after the key went down; take that back off
    // the heard position.
    const lag = e && Number.isFinite(e.timeStamp) ? Math.min(0.1, Math.max(0, (performance.now() - e.timeStamp) / 1000)) : 0;
    tap.times.push(tr.position() - lag);
    refit();
  }

  /** Taps (song seconds) to fit for a region; the e2e drives this directly. */
  function setTaps(times, forRegion = region) {
    if (!forRegion) return null;
    tap.region = { t0: Math.min(forRegion.t0, forRegion.t1), t1: Math.max(forRegion.t0, forRegion.t1) };
    tap.times = Array.from(times, Number);
    refit();
    return tap.result;
  }

  function refit() {
    const r = tap.region;
    if (!r) return;
    const g = state.grid;
    const half = 0.5 * g.periodAt(g.posAt((r.t0 + r.t1) / 2));
    tap.used = tap.times.filter((t) => t >= r.t0 - half && t <= r.t1 + half);
    tap.result = tap.used.length >= 2 ? replaceRegion(state.song.beats, r.t0, r.t1, tap.used) : null;
    view.invalidateStatic();
    renderUi();
  }

  function applyTaps() {
    if (tap.running) stopPlay();
    if (!tap.region) { toast('Tap along to a region first', 'warn'); return; }
    refit(); // against the grid as it is now
    const r = tap.result;
    if (!r || r.mode === 'none') { toast(r?.warnings?.[0] || 'Need at least two taps on the beat', 'warn'); return; }
    // The beats the taps replace lose their pins.
    const B = state.song.beats;
    let i0 = 0;
    while (i0 < B.length && B[i0].t < tap.region.t0) i0++;
    let i1 = i0 - 1;
    while (i1 + 1 < B.length && B[i1 + 1].t <= tap.region.t1) i1++;
    const map = r.mode === 'reindex' ? r.mapPos : null;
    const nextPins = mapPins(pins, map, [i0, i1]);
    const delta = r.beats.length - B.length;
    if (commit({ label: `tap region${delta ? ` (${delta > 0 ? '+' : MINUS}${Math.abs(delta)} beats)` : ''}`, result: r, map, nextPins })) {
      midiNote(!!map);
      tap.times = [];
      tap.used = [];
      tap.result = null;
      tap.region = null;
      view.invalidateStatic();
      renderUi();
    }
  }

  function discardTaps() {
    if (tap.running) stopPlay();
    resetTaps();
    view.invalidateStatic();
    renderUi();
  }

  // ---- playback ----------------------------------------------------------------------------

  function visibleRange() {
    return { t0: Math.max(0, view.t0), t1: Math.min(state.song.duration_s, view.t1) };
  }

  function startPlay() {
    const tr = transport();
    if (!tr) { toast('Audio playback is not available', 'warn'); return; }
    if (tap.running) tap.running = false;
    let from, to = null, loop = false;
    if (loopBox.checked) {
      const r = region || visibleRange();
      from = r.t0; to = r.t1; loop = true;
    } else {
      from = playFrom != null ? state.grid.timeAt(playFrom) : Math.max(0, view.t0);
    }
    // The song alone: placed vocals (and the duck under them) would sound
    // over the grid being checked.
    playOpts = { from, to, loop, solo: 'song', metronome: clickBox.checked };
    try { tr.play(playOpts); } catch (e) { toast(`Playback failed: ${e.message}`, 'error'); return; }
    attachPlayhead();
    renderUi();
  }

  function stopPlay() {
    clearTimeout(replayTimer);
    stopCountIn();
    const tr = transport();
    if (tr?.playing) tr.stop();
    tap.running = false;
    renderUi();
  }

  function togglePlay() {
    if (transport()?.playing) stopPlay(); else startPlay();
  }

  function attachPlayhead() {
    const tr = transport();
    if (!tr) return;
    view.setPlayheadSource(() => (tr.playing ? tr.position() : null));
    view.setFollow(followBox.checked ? 'page' : null);
  }

  // The preview engine captures the click grid when playback starts, so a
  // correction made while playing is heard only after a restart.
  function replayAfterEdit(now = false) {
    const tr = transport();
    if (!tr?.playing || !playOpts || tap.running) return;
    clearTimeout(replayTimer);
    replayTimer = setTimeout(() => {
      if (!tr.playing || tap.running) return;
      const o = { ...playOpts, metronome: clickBox.checked };
      if (!o.loop) o.from = tr.position();
      playOpts = o;
      tr.play(o);
    }, now ? 0 : REPLAY_DELAY_MS);
  }

  function onTransportState(e) {
    if (!e.detail?.playing) {
      clearTimeout(replayTimer);
      tap.running = false;
      view.setPlayheadSource(null);
      view.setPlayhead(null);
      view.setFollow(null);
    }
    renderUi();
  }

  // ---- navigation -------------------------------------------------------------------------

  function stepSection(dir) {
    const n = state.sections.length;
    if (!n) return;
    secIdx = Math.max(0, Math.min(n - 1, secIdx + dir));
    wholeSong = false;
    view.showSections(secIdx, 2, { animate: 220 });
  }

  function toggleWhole() {
    wholeSong = !wholeSong;
    if (wholeSong) view.showAll({ animate: 220 }); else view.showSections(secIdx, 2, { animate: 220 });
  }

  function jumpToSpot() {
    if (!spots.length) return;
    const g = state.grid;
    const mid = g.posAt((view.t0 + view.t1) / 2);
    const s = spots.find((x) => x.from > mid + 1) || spots[0];
    const span = Math.max(8, s.to - s.from + 4), c = (s.from + s.to) / 2;
    wholeSong = false;
    view.setBeatRange(c - span / 2, c + span / 2, { animate: 220 });
    selectBeat(s.from);
  }

  function selectBeat(i) {
    selBeat = i;
    view.invalidateDynamic();
    renderUi();
  }

  function setRegion(a, b) {
    if (a == null) { region = null; view.setSelection(null); renderUi(); return; }
    region = { t0: Math.min(a, b), t1: Math.max(a, b) };
    view.setSelection(region);
    if (tap.region && !tap.running) { tap.times = []; tap.used = []; tap.result = null; tap.region = null; view.invalidateStatic(); }
    renderUi();
  }

  // ---- pointer ----------------------------------------------------------------------------

  // Which beats a drag of `index` re-interpolates: from the nearest pin (or
  // grid end) on each side.
  function dragSpan(index, pinList) {
    let L = 0, R = state.grid.lastPos;
    for (const p of pinList) {
      if (p < index && p > L) L = p;
      if (p > index && p < R) R = p;
    }
    return [L, R];
  }

  function onDown(p) {
    if (p.button !== 0) return false;
    if (p.area === 'header') {
      const c = p.chip;
      if (c) { secIdx = c.index; wholeSong = false; view.showSections(c.index, 1, { animate: 220 }); return true; }
      return false;
    }
    if (p.area !== 'wave' && p.area !== 'lane') return false;
    if (p.area === 'lane' && p.lane === 'chords') {
      const c = chordAt(p.pos);
      if (c) { auditionChord(c); return true; }
      return false;
    }
    const b = p.beat;
    if (b) {
      if (p.ctrlKey || p.metaKey) { selectBeat(b.index); togglePin(b.index); return true; }
      selectBeat(b.index);
      drag = { kind: 'beat', index: b.index, x0: p.x, grabT: p.time, t0: state.grid.times[b.index], beats: state.song.beats, mode: p.altKey ? 'linear' : 'taper', preview: null, span: dragSpan(b.index, pins) };
      return true;
    }
    drag = { kind: 'region', t0: p.time, x0: p.x };
    return true;
  }

  function onMove(p) {
    const d = drag;
    if (d?.kind === 'beat' && p.dragging) {
      if (!d.preview && Math.abs(p.x - d.x0) < 3) return;
      const newT = d.t0 + (p.time - d.grabT);
      d.preview = dragBeat(d.beats, d.index, newT, new Set(pins), { mode: d.mode });
      d.newT = d.preview.beats[d.index].t;
      // A local preview only: the state changes once, on release.
      view.setGrid(new BeatGrid(d.preview.beats));
      view.invalidateDynamic();
      readoutEl.textContent = `beat ${d.index}: ${fmtMs((d.newT - d.t0) * 1000, 1)}`;
      return;
    }
    if (d?.kind === 'region' && p.dragging) {
      if (Math.abs(p.x - d.x0) < 3) return;
      region = { t0: Math.min(d.t0, p.time), t1: Math.max(d.t0, p.time) };
      view.setSelection(region);
      readoutEl.textContent = regionText(region);
      return;
    }
    if (!d) {
      view.setCursorStyle(p.beat && (p.area === 'wave' || p.area === 'lane') ? 'ew-resize' : p.area === 'header' && p.chip ? 'pointer' : 'crosshair');
      if (!transport()?.playing && state.grid && !readoutEl.classList.contains('flash')) readoutEl.textContent = `${posText(p.pos)} · ${fmtTime(p.time)}`;
    }
  }

  function cancelBeatDrag() {
    drag = null;
    view.setGrid(state.grid);
    view.invalidateDynamic();
    readoutEl.textContent = '';
  }

  function onUp(p) {
    const d = drag;
    drag = null;
    if (!d) return;
    if (d.kind === 'beat') {
      // The grid changed under the drag (elsewhere): its preview is stale.
      if (!d.preview || p.cancelled || state.song.beats !== d.beats) {
        if (d.preview) view.setGrid(state.grid);
        view.invalidateDynamic();
        return;
      }
      if (!commit({ label: `move beat ${d.index}`, result: d.preview, nextPins: [...d.preview.pinned].sort((a, b) => a - b) })) view.setGrid(state.grid);
      return;
    }
    if (d.kind === 'region') {
      if (p.click || Math.abs(p.time - d.t0) < MIN_REGION_S) {
        // A click on empty waveform: play from here, and no region.
        setRegion(null);
        playFrom = canonicalPos(p.pos);
        view.setCursor(playFrom);
        selectBeat(-1);
        return;
      }
      setRegion(d.t0, p.time);
    }
  }

  // ---- drawing ----------------------------------------------------------------------------

  function drawStatic(ctx, v) {
    if (!colors) readColors();
    const g = v.grid;
    if (!g) return;
    const L = v.layout, W = L.width;
    // Spots to check: an amber bar along the bottom of the wave area.
    if (spots.length) {
      ctx.fillStyle = colors.warn;
      ctx.globalAlpha = 0.8;
      const y = L.wave.y + L.wave.h - 4;
      for (const s of spots) {
        const a = v.posToX(s.from), b = v.posToX(s.to);
        if (b < 0 || a > W) continue;
        ctx.fillRect(a, y, Math.max(3, b - a), 3);
      }
      ctx.globalAlpha = 1;
    }
    // Pins: a diamond on the line (the dragged beat's pin shows while dragging).
    const pinList = drag?.preview ? drag.preview.pinned : pins;
    ctx.fillStyle = colors.accent;
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = 1;
    for (const i of pinList) {
      if (i > g.lastPos) continue;
      const x = v.timeToX(g.times[i]);
      if (x < -8 || x > W + 8) continue;
      const y = L.wave.y + 8;
      ctx.beginPath();
      ctx.moveTo(x, y - 5); ctx.lineTo(x + 5, y); ctx.lineTo(x, y + 5); ctx.lineTo(x - 5, y); ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 0.45;
      ctx.fillRect(Math.round(x) - 0.5, y + 5, 1, L.height - y - 5);
      ctx.globalAlpha = 1;
    }
    drawChords(ctx, v);
    drawVox(ctx, v);
    drawTaps(ctx, v);
  }

  // Chord names in their own lane, one box per chord window. Labels that
  // would overlap the one before are left out (the box still shows).
  let chordLabels = [];
  function drawChords(ctx, v) {
    chordLabels = [];
    const lane = v.layout.lanes.find((l) => l.id === 'chords');
    const chords = state.song?.chords;
    if (!lane || !chords?.length || lane.h < 8) return;
    const { p0, p1 } = v.getBeatRange();
    const y = lane.y + 2, hh = lane.h - 4;
    ctx.font = `600 11px ${colors.font}`;
    ctx.textBaseline = 'middle';
    let labelRight = Math.max(view.laneLabelInset ?? 0, 62);
    for (const c of chords) {
      if (c.end_beat < p0 || c.start_beat > p1) continue;
      const xa = v.posToX(c.start_beat), xb = v.posToX(c.end_beat);
      ctx.fillStyle = c.quality === 'min' ? 'rgba(160, 130, 255, 0.16)' : 'rgba(90, 169, 255, 0.16)';
      ctx.fillRect(xa + 1, y, Math.max(1, xb - xa - 2), hh);
      const name = chordName(c);
      const tx = Math.max(xa + 4, labelRight + 4);
      const w = ctx.measureText(name).width;
      if (tx + w > xb - 2 && xb - xa > 0) continue;
      ctx.fillStyle = colors.text;
      ctx.globalAlpha = Number.isFinite(c.confidence) && c.confidence < 0.5 ? 0.6 : 1;
      ctx.fillText(name, tx, y + hh / 2);
      ctx.globalAlpha = 1;
      chordLabels.push({ name, start_beat: c.start_beat, end_beat: c.end_beat, x: tx });
      labelRight = tx + w;
    }
  }

  function drawVox(ctx, v) {
    const lane = v.layout.lanes.find((l) => l.id === 'vox');
    const events = state.project?.events;
    if (!lane || !events?.length) return;
    const { p0, p1 } = v.getBeatRange();
    let lo = 0, hi = events.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (events[m].pos < p0 - 1) lo = m + 1; else hi = m; }
    const clipColor = new Map(state.clips.map((c, i) => [c.json.id, colors.clips[i % 8]]));
    const y = lane.y + 4, hh = lane.h - 8;
    ctx.font = `600 11px ${colors.font}`;
    ctx.textBaseline = 'middle';
    // Text starts past the lane's own label chip (the timeline reports 30 px;
    // the "Vox" chip measures about 40); a mark under it keeps its tick only.
    let labelRight = Math.max(view.laneLabelInset ?? 0, 42);
    for (let k = lo; k < events.length; k++) {
      const e = events[k];
      if (e.pos > p1 + 1) break;
      const x = v.posToX(e.pos);
      if (e.type === 'rest') {
        ctx.fillStyle = colors.muted;
        ctx.fillRect(x - 1, y + hh / 2 - 1, 7, 2);
        continue;
      }
      const sid = e.syllable;
      const color = clipColor.get(clipIdOf(sid)) || colors.accent;
      ctx.fillStyle = color;
      ctx.fillRect(Math.round(x) - 1, y, 3, hh);
      if (x + 4 > labelRight + 3) {
        const label = state.syllableById(sid)?.label ?? sid;
        ctx.fillStyle = colors.text;
        ctx.fillText(label, x + 4, y + hh / 2);
        labelRight = x + 4 + ctx.measureText(label).width;
      }
    }
  }

  function drawTaps(ctx, v) {
    if (!tap.region) return;
    const L = v.layout, W = L.width;
    const r = tap.result;
    if (r && r.mode !== 'none') {
      // Fitted beats inside the region: dashed, so they read against the old lines.
      ctx.strokeStyle = colors.good;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      for (const b of r.beats) {
        if (b.t < tap.region.t0 - 0.02 || b.t > tap.region.t1 + 0.02) continue;
        const x = v.timeToX(b.t);
        if (x < -2 || x > W + 2) continue;
        ctx.moveTo(x, L.wave.y + 14);
        ctx.lineTo(x, L.height);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // Taps: short ticks along the top of the wave area; unused ones dimmed.
    const used = new Set(tap.used);
    for (const t of tap.times) {
      const x = v.timeToX(t);
      if (x < -2 || x > W + 2) continue;
      ctx.fillStyle = colors.cursor;
      ctx.globalAlpha = used.has(t) ? 1 : 0.35;
      ctx.fillRect(x - 1, L.wave.y + 1, 2, 12);
    }
    ctx.globalAlpha = 1;
  }

  function drawDynamic(ctx, v) {
    if (!colors) readColors();
    const g = v.grid;
    if (!g) return;
    const L = v.layout;
    if (drag?.kind === 'beat' && drag.preview) {
      const [a, b] = drag.span;
      const xa = v.timeToX(g.times[a]), xb = v.timeToX(g.times[b]);
      ctx.fillStyle = 'rgba(90, 169, 255, 0.07)';
      ctx.fillRect(xa, L.wave.y, xb - xa, L.height - L.wave.y);
    }
    if (selBeat >= 0 && selBeat <= g.lastPos) {
      const x = v.timeToX(g.times[selBeat]);
      if (x > -20 && x < L.width + 20) {
        ctx.fillStyle = colors.accent;
        ctx.fillRect(Math.round(x) - 1, L.wave.y, 2, L.height - L.wave.y);
        const delta = drag?.kind === 'beat' && drag.preview && drag.index === selBeat ? ` ${fmtMs((drag.newT - drag.t0) * 1000, 1)}` : '';
        const text = `${beatName(g, selBeat)}${delta}`;
        ctx.font = `600 11px ${colors.font}`;
        const w = ctx.measureText(text).width + 10;
        const lx = Math.min(L.width - w - 2, Math.max(2, x + 4));
        ctx.fillStyle = colors.panel;
        ctx.fillRect(lx, L.wave.y + 16, w, 17);
        ctx.fillStyle = colors.accent;
        ctx.textBaseline = 'middle';
        ctx.fillText(text, lx + 5, L.wave.y + 25);
      }
    }
  }

  // ---- text --------------------------------------------------------------------------------

  function beatName(g, i) {
    const bar = g.barAt(i);
    return bar.pickup ? `beat ${i} (pickup)` : `beat ${i} · bar ${bar.number}.${i - bar.startPos + 1}`;
  }

  function posText(pos) {
    const g = state.grid;
    if (!Number.isFinite(pos)) return '';
    const i = Math.floor(pos);
    if (i < 0 || i > g.lastPos) return `beat ${pos.toFixed(2)}`;
    const bar = g.barAt(i);
    return `beat ${pos.toFixed(2)}${bar.pickup ? '' : ` · bar ${bar.number}.${i - bar.startPos + 1}`}`;
  }

  function regionText(r) {
    const g = state.grid;
    const a = g.posAt(r.t0), b = g.posAt(r.t1);
    const first = Math.max(0, Math.ceil(a - 1e-9)), last = Math.min(g.lastPos, Math.floor(b + 1e-9));
    const n = Math.max(0, last - first + 1);
    return `beats ${first}–${last} (${n} beat${n === 1 ? '' : 's'}, ${(r.t1 - r.t0).toFixed(2)} s)`;
  }

  function fact(k, v, cls, title = null) {
    return h(`div.kv.fact-${cls}`, { title }, h('div.k', null, k), h('div.v', null, v));
  }

  function renderPanels() {
    const s = state.song;
    const g = state.grid;
    if (!s || !g) return;
    const per = medianPeriod(s.beats);
    const bpm = 60 / per;
    const bars = g.bars().filter((b) => !b.pickup).length;
    titleEl.textContent = [s.title, s.audio].filter(Boolean).join(' · ');
    fill(factsEl,
      fact('BPM', Number.isFinite(bpm) ? bpm.toFixed(2) : '–', 'bpm', `Median beat interval ${(per * 1000).toFixed(1)} ms${s.bpm ? `; song.json bpm ${s.bpm}` : ''}`),
      fact('Meter', `${meter}/4`, 'meter', 'Most common bar length'),
      fact('Beats', String(g.count), 'beats'),
      fact('Bars', String(bars), 'bars'),
      fact('Pins', String(pins.length), 'pins', pins.length ? `Pinned beats: ${pins.join(', ')}` : 'No pinned beats'));

    const a = s.analysis || {};
    const gf = a.grid_fit || null;
    const chip = (label, x) => (Number.isFinite(x) ? h(`span.chip${x < 0.5 ? '.warn' : ''}`, { title: `Analysis confidence${x < 0.5 ? ': listen closely here' : ''}` }, `${label} ${pct(x)}`) : null);
    const refine = s.beats_refined
      ? (gf ? `${gf.refined_beats} of ${g.count} beats moved to an onset (median ${gf.refine_median_abs_ms} ms)${gf.relocked ? ` · re-locked, max ${gf.relock_max_offset_beats} beat` : ''}` : 'beats refined to their onsets')
      : 'beats not refined';
    fill(confEl,
      h('div.conf-line', null, h('span.muted', null, 'Refinement: '), h('span.refine-text', null, refine)),
      h('div.conf-line.row.wrap', null,
        h('span.muted', null, 'Confidence:'),
        chip('tempo', a.tempo_confidence), chip('beat phase', a.phase_confidence), chip('downbeats', a.downbeat_confidence), chip('meter', a.meter_confidence),
        a.free_time ? h('span.chip.bad', { title: 'The analysis found no steady beat; this is a fallback grid' }, 'free time') : null,
        spots.length
          ? h('button.chip.warn.spots-btn', { onclick: () => jumpToSpot(), title: `${spots.map((x) => x.note).slice(0, 8).join('\n')}\n(click: next one)` }, `${spots.length} spot${spots.length === 1 ? '' : 's'} to check ▸`)
          : h('span.chip.good.spots-none', { title: 'No beat interval more than 12% off its neighbours and no bar off the meter. song.json has no per-beat confidence.' }, 'grid regular')));
    verifyBox.checked = !!s.grid_verified;
    verifyEl.classList.toggle('on', !!s.grid_verified);

    const tr = transport();
    const playing = !!tr?.playing;
    playBtn.textContent = playing && !tap.running ? '■ Stop' : '▶ Play with click';
    playBtn.disabled = !tr;
    playBtn.title = tr ? 'Play the song with a click on every beat (Space or Enter)' : 'Audio playback is not available';
    el.classList.toggle('is-playing', playing);

    const top = undoStack[undoStack.length - 1], next = redoStack[redoStack.length - 1];
    undoBtn.disabled = !top;
    undoBtn.title = top ? `Undo ${top.label} (Ctrl+Z)` : 'Nothing to undo';
    redoBtn.disabled = !next;
    redoBtn.title = next ? `Redo ${next.label} (Ctrl+Y)` : 'Nothing to redo';
    wholeBtn.classList.toggle('active', wholeSong);

    tempoNote.textContent = Number.isFinite(bpm) ? `Halve → ${(bpm / 2).toFixed(2)} BPM · double → ${(bpm * 2).toFixed(2)} BPM` : '';

    if (selBeat >= 0 && selBeat <= g.lastPos) {
      const t = g.times[selBeat];
      const iv = selBeat < g.lastPos ? g.times[selBeat + 1] - t : t - g.times[selBeat - 1];
      fill(beatInfo, h('strong', null, beatName(g, selBeat)), ` · ${fmtTime(t)} · ${(iv * 1000).toFixed(1)} ms`,
        s.beats[selBeat].downbeat ? h('span.chip.small-chip', null, 'downbeat') : null,
        pins.includes(selBeat) ? h('span.chip.small-chip.pin-chip', null, 'pinned') : null);
    } else fill(beatInfo, h('span.muted', null, 'Click a beat line to select it.'));
    const hasSel = selBeat >= 0;
    downBtn.disabled = !hasSel;
    pinBtn.disabled = !hasSel;
    pinBtn.textContent = hasSel && pins.includes(selBeat) ? 'Unpin' : 'Pin';
    pinAroundBtn.disabled = !hasSel;
    beatNudgeL.disabled = beatNudgeR.disabled = !hasSel;
    clearPinsBtn.disabled = !pins.length;
    clearPinsBtn.textContent = pins.length ? `Clear pins (${pins.length})` : 'Clear pins';

    renderTap();
  }

  function anchorLevelText(x) {
    if (!Number.isFinite(x)) return '–';
    return x === 0.5 ? '½×' : `${+x.toFixed(2)}×`;
  }

  function renderTap() {
    const r = tap.result;
    fill(regionInfo, region ? h('span', null, 'Region: ', h('strong', null, regionText(region))) : h('span.muted', null, 'Drag across the waveform to select a region.'));
    tapBtn.disabled = !region || !transport();
    tapBtn.textContent = tap.running ? '■ Stop tapping' : '● Tap along (T)';
    tapBtn.classList.toggle('active', tap.running);
    tapPad.disabled = !tap.running;
    applyTapBtn.disabled = !r || r.mode === 'none' || tap.running;
    discardTapBtn.disabled = !tap.times.length && !tap.region;
    el.classList.toggle('is-tapping', tap.running);
    if (!tap.region) {
      fill(tapInfo, h('span.muted', null, tap.running ? '' : 'Select a region, press T, and tap T on every beat.'));
      fill(tapWarn);
      return;
    }
    const n = tap.times.length;
    if (!r) {
      fill(tapInfo, tap.running ? `Tap T on every beat… ${n} tap${n === 1 ? '' : 's'}` : `${n} tap${n === 1 ? '' : 's'}: need at least two on the beat.`);
      fill(tapWarn);
      return;
    }
    const f = r.fit;
    if (!f) { fill(tapInfo, `${n} taps`); fill(tapWarn, (r.warnings || []).map((w) => h('div', null, w))); return; }
    const delta = r.beats.length - state.song.beats.length;
    fill(tapInfo,
      h('div', null, h('strong', null, `${(60 / f.period).toFixed(2)} BPM`), ` · ${tap.used.length} of ${n} taps used${f.dropped ? `, ${f.dropped} ignored` : ''} · residual ${f.residualMs.toFixed(1)} ms`),
      Number.isFinite(f.anchorConfidence)
        ? h('div.anchor-info', { title: 'midio-pixel BeatAnchor: how consistently the taps fell on a beat of the old grid, and the beat level it settled on (1× = the grid beat, 2× = every other beat, ½× = between beats)' },
          `BeatAnchor: confidence ${pct(f.anchorConfidence)} · level ${anchorLevelText(f.anchorLevel)}`)
        : null,
      h('div', null, r.mode === 'keep' ? 'Keeps the beat count: positions stay, times move.'
        : r.mode === 'reindex' ? `Re-indexes the region (${delta >= 0 ? '+' : MINUS}${Math.abs(delta)} beats): later placements keep their times.` : 'No change.',
      f.runs > 1 ? ` ${f.runs} runs, longest pause ${f.longestPauseBeats} beats.` : ''));
    const warns = [...(r.warnings || [])];
    if (f.longestPauseBeats > LONG_PAUSE_BEATS && !warns.some((w) => /pause/.test(w))) warns.push(`the taps pause for ${f.longestPauseBeats} beats; check the beat count across the pause`);
    fill(tapWarn, warns.map((w) => h('div', null, `⚠ ${w}`)));
  }

  // ---- keyboard ----------------------------------------------------------------------------

  function onKey(e) {
    if (!state.isOpen) return false;
    if (drag?.kind === 'beat') {
      // The drag previews against the beats it started on; an edit made
      // while the button is held would be overwritten on release. Escape
      // cancels the drag; every other key waits for the release.
      if (e.key === 'Escape') cancelBeatDrag();
      return true;
    }
    if (e.ctrlKey || e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { undo(); return true; }
      if ((k === 'z' && e.shiftKey) || k === 'y') { redo(); return true; }
      return false;
    }
    if (e.altKey) return false;
    const step = e.shiftKey ? 10 : 1;
    switch (e.code) {
      case 'KeyT': if (!e.repeat) recordTap(e); return true;
      case 'Space': case 'Enter': case 'NumpadEnter': if (!e.repeat) togglePlay(); return true;
      case 'Escape':
        if (transport()?.playing) stopPlay();
        else if (region) setRegion(null);
        else if (selBeat >= 0) selectBeat(-1);
        else return false;
        return true;
      case 'ArrowLeft': if (!e.repeat) shiftBy(-step); return true;
      case 'ArrowRight': if (!e.repeat) shiftBy(step); return true;
      case 'Comma': if (!e.repeat) nudgeBeat(-step); return true;
      case 'Period': if (!e.repeat) nudgeBeat(step); return true;
      case 'BracketLeft': if (!e.repeat) halve(); return true;
      case 'BracketRight': if (!e.repeat) double(); return true;
      case 'KeyD': if (!e.repeat) makeDownbeat(); return true;
      case 'KeyP': if (!e.repeat) togglePin(selBeat); return true;
      case 'KeyN': if (!e.repeat) pinNeighbours(); return true;
      case 'KeyA': if (!e.repeat) applyTaps(); return true;
      case 'KeyL': loopBox.checked = !loopBox.checked; if (transport()?.playing && !tap.running) startPlay(); renderUi(); return true;
      case 'KeyC': clickBox.checked = !clickBox.checked; replayAfterEdit(true); return true;
      case 'KeyZ': toggleWhole(); return true;
      case 'PageDown': stepSection(+1); return true;
      case 'PageUp': stepSection(-1); return true;
      case 'Backspace': undo(); return true;
      default: return false;
    }
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  function mount() {
    live?.dispose();
    live = new Disposer();
    if (!state.isOpen) return;
    colors = null;
    if (state.song !== song) setupForSong(); else syncGrid();
    live.add(state.subscribe(['song'], () => { if (!applying) syncGrid(); }));
    live.add(state.subscribe(['events'], () => { if (!applying) view.invalidateStatic(); }));
    live.add(state.subscribe(['loaded'], () => { if (state.isOpen) setupForSong(); }));
    const tr = transport();
    if (tr) {
      live.on(tr, 'state', onTransportState);
      if (tr.playing) attachPlayhead();
    }
    renderPanels();
  }

  function unmount() {
    // The click audition belongs to this screen; leaving it stops the sound.
    if (transport()?.playing) stopPlay();
    clearTimeout(replayTimer);
    clearTimeout(flashTimer);
    view.setPlayheadSource(null);
    view.setPlayhead(null);
    drag = null;
    live?.dispose();
    live = null;
  }

  function destroy() {
    unmount();
    life.dispose();
  }

  return {
    el,
    title: 'Song',
    mount,
    unmount,
    destroy,
    onKey,
    /** Test and debug handle (e2e: window.__app.app.current.debug). */
    debug: {
      view,
      get pins() { return pins.slice(); },
      get selected() { return selBeat; },
      get region() { return region && { ...region }; },
      get playFrom() { return playFrom; },
      get tap() { return { running: tap.running, times: tap.times.slice(), used: tap.used.slice(), mode: tap.result?.mode ?? null, beats: tap.result?.beats.length ?? null, warnings: tap.result?.warnings?.slice() ?? [], fit: tap.result?.fit ? { period: tap.result.fit.period, residualMs: tap.result.fit.residualMs, longestPauseBeats: tap.result.fit.longestPauseBeats } : null }; },
      get undo() { return undoStack.map((x) => x.label); },
      get redo() { return redoStack.map((x) => x.label); },
      get spots() { return spots.map((s) => ({ ...s })); },
      get playOpts() { return playOpts && { ...playOpts }; },
      get countIn() { return countIn.times.slice(); },
      get chordLabels() { return chordLabels.map((c) => ({ ...c })); },
      get lastChordAudition() { return lastChordAudition && { ...lastChordAudition }; },
      auditionChordAt: (pos) => { const c = chordAt(pos); if (c) auditionChord(c); return !!c; },
      selectBeat,
      setRegion: (a, b) => setRegion(a, b),
      setTaps,
      applyTaps,
    },
  };
}
