// Placement editor (spec "Placement editor", "Placement loop", "Editing
// placements", "Section propagation"; UI.md keyboard table, mouse rules and
// "Look"): the waveform with its beat grid, one lane per voice, the syllable
// tray, the action bar and a small inspector, all on src/ui/canvas/timeline.js.
//
// View modes
//   sections  two sections at a time (index ui.vi and ui.vi + 1). The view
//             follows the cursor: a loop action that takes the cursor past the
//             second section moves the view by one section (the new section
//             becomes the second one); PageDown / PageUp and a section chip
//             jump to a section and show it first.
//   song      the whole song (Z toggles).
//   beat      one beat either side of beat ui.zoomK with subdivision lines
//             (double-click a beat line). The wheel walks the subdivision ladder, a
//             click selects a line, the numeric field takes an offset, and
//             Esc returns to the two-section view. When a loop action takes
//             the cursor out of the window, the zoom moves to the cursor's beat.
//
// Propagation is offered when the cursor moves forward into an empty
// section while some earlier section holds events (the view advancing there
// is the usual way): a bar over the timeline, never a modal, so placing into
// the section simply means Blank. "Copy section…" opens it for any section.
// A jump (PageDown / PageUp, a section chip) offers it only once the cursor
// stays in the section for OFFER_DWELL_MS, so paging past sections pops
// nothing. Dismissing (×, Esc) holds only while the cursor stays in that
// section: coming back to it, still empty, offers it again.
//
// Fitting status: every placement block shows whether its fitted render is
// ready (renderer.bufferFor) or it still plays the instant detuned preview,
// and a chip in the top bar counts them.
//
// Keys go through state.act (loop actions, each auditioned through the
// optional transport) and state.edit (block drags, nudges, deletes, swaps,
// overrides, propagation: one undo step each). Nothing draws synchronously
// in a key handler: the timeline and the DOM readouts update in the next
// animation frame, so held Enter costs one plan build and one frame per key.

import { cutPlacement, spanOf } from '../../../core/trim.js';
import { chainOf, isJoined, joinChunks, moveChain, moveSeam, seamRange, sizesOf, splitRun, unjoin } from '../../../core/join.js';
import { syllablesIn } from '../../../core/slices.js';
import { noteLength, nextNoteLength, setNoteLength, noteName } from '../../../core/noteLength.js';
import { h, fill, Disposer, rafThrottle, toast, fmtTime, loadCss } from '../../dom.js';
import { TimelineView } from '../../canvas/timeline.js';
import { peaksOf } from '../../canvas/peaks.js';
import { sectionIndexAt, canonicalPos } from '../../../core/grid.js';
import {
  formatPosition, formatReadout, parseOffset, nextSubdivision, stepOptions, stepLabel, addBeats,
} from '../../../core/positions.js';
import { findEvent, putEvent, removeEvent, voicesInUse, transposeSt } from '../../../core/project.js';
import { suggestSource, propagate, applyPropagation, eventsInSection } from '../../../core/propagate.js';
import { resolveMelodyNotes } from '../../../core/melody.js';
import { BlockLayer, drawGhost } from './blocks.js';
import { laneVoices, laneHeights } from './lanes.js';
import { Tray } from './tray.js';
import { Inspector } from './inspector.js';
import { PropagationBar } from './propagation.js';
import { createTapIn } from './tapIn.js';
import { SNAPS } from '../../../core/tapIn.js';
import { snapTo, snapUnitFor, followSelection, melodySource, MELODY_TITLE, MELODY_BUTTON } from './selection.js';
import { songEndPos, clampCursor, offsetTarget, lastPlacedByClip, fitStatus, capBadge, warningList, applyTicks, tickTag, syllableTickRequest } from './rules.js';
import { clipIdOf } from '../../../core/project.js';

loadCss(new URL('./editor.css', import.meta.url));

const ZOOM_MS = 180;
const SECTION_MS = 220;
/** Seconds on screen: four bars, two while tapping. Never enough to lose your place. */
const CLOSE_S = [6, 10], TAP_S = [4, 6], MAX_SPAN_S = 15;
/** Pixels at a block's right edge that drag its length. */
const EDGE_PX = 7;
const DEFAULT_SUB = 4;
const LATENCY_LOG = 512;
/** A jump into an empty section offers propagation after the cursor stays there this long. */
const OFFER_DWELL_MS = 900;
/** Fitting status recount, at most this often. */
const FIT_COUNT_MS = 120;
/** Loop actions that start a new placement gesture: the selection is dropped. */
const PLACING = new Set(['placeNext', 'repeat', 'rest', 'fullStop', 'hold', 'pick', 'skip']);

// Peaks of a decoded song are costly (a pass over every sample) and the
// buffer never changes while it is loaded: one per buffer for the session.
const peaksCache = new WeakMap();
function peaksFor(buffer) {
  if (!buffer) return null;
  let p = peaksCache.get(buffer);
  if (!p) { p = peaksOf(buffer); peaksCache.set(buffer, p); }
  return p;
}

// snapTo lives in selection.js (DOM-free, unit-tested); re-exported for callers of this module.
export { snapTo };

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

export default function create(state, app) {
  const d = new Disposer();
  let live = null;
  let view = null;
  let hostRO = null;
  const blocks = new BlockLayer();
  const ui = {
    mode: 'sections',
    vi: 0,
    zoomK: 0,
    sub: DEFAULT_SUB,
    sel: null,          // { type, voice, pos }
    drag: null,
    free: false,
    overlay: false,
    lastSec: -1,
    dismissed: new Set(),
    resumeOffer: -1,    // a dwell offer cut short by unmount, re-armed on mount
    lanesSig: '',
    laneMap: new Map(),
    colors: null,
    clipIndex: new Map(),
    wheelAcc: 0,
    wheelAt: 0,
    status: '',
    hoverKey: null,
    ensureSig: '',
    zoomFromVi: null,   // the section pair beat zoom was entered from (Esc returns there)
    offerTimer: 0,
    offerPending: -1,
    offsetAt: null,     // cursor when the offset field last wrote a message
    fitted: new WeakSet(),   // plan entries whose fitted render is ready
    fittedKeys: new Set(),   // their keys, for the frame between a plan change and the recount
    fitPlan: null,
    fitCounts: { fitted: 0, total: 0, visFitted: 0, visTotal: 0, capped: 0 },
    fitTimer: 0,
    fitAt: 0,
    warmed: false,
  };
  const perf = { keyAt: 0, keyCode: '', handlerMs: [], latency: new Float32Array(LATENCY_LOG), nLat: 0, keys: 0, frames: 0 };

  // ---- DOM ------------------------------------------------------------------

  const btn = (cls, label, title, onclick, extra = {}) => h(`button.btn${cls}`, { type: 'button', title, onclick, ...extra }, label);
  const kbd = (k) => h('span.key', null, k);

  const secLabel = h('span.ed-secs.num');
  const prevBtn = btn('.small.ed-prev', '◀', 'Previous section (PageUp)', () => pageBy(-1));
  const nextBtn = btn('.small.ed-next', '▶', 'Next section (PageDown)', () => pageBy(+1));
  const snapSel = h('select.ed-snap.num', { title: 'What taps, clicks and drags snap to' }, SNAPS.map(([v, t]) => h('option', { value: String(v) }, t)));
  snapSel.addEventListener('change', () => { const v = snapSel.value; state.setDefaults({ snap: v === 'step' ? v : Number(v) }); snapSel.blur(); });
  const unitSel = h('select.ed-unit', { title: 'What one tap or Enter places' }, [['word', 'Words'], ['syllable', 'Syllables']].map(([v, t]) => h('option', { value: v }, t)));
  unitSel.addEventListener('change', () => { state.setDefaults({ unit: unitSel.value }); unitSel.blur(); });
  const tapBtn = btn('.small.primary.ed-tap', ['Tap in ', kbd('A')], 'Place words by tapping along to the song (A)', () => openTap());
  const fineBtn = btn('.small.ed-fine', ['Edit by hand ', kbd('Esc')], 'Close tap in and show every editing tool (Esc)', () => tapIn.close());
  const cursorText = h('span.ed-cursor.num');
  const cursorBar = h('span.ed-cursor-bar.num.muted');
  const cursorTime = h('span.ed-cursor-time.num.muted');
  const clipsBox = h('div.ed-clips');
  const voiceInput = h('input.ed-voice-input.num', { type: 'number', min: 1, step: 1, title: 'Active voice (1–9 keys, Alt+1–9 for 10–18)' });
  voiceInput.addEventListener('change', () => { const v = Math.round(+voiceInput.value); if (v >= 1) doAct('setVoice', v); voiceInput.blur(); });
  voiceInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') voiceInput.blur(); });
  const copyBtn = btn('.small.ed-copy', 'Copy section…', 'Copy another section into the cursor’s section (Blank / Copy rhythm / Copy exactly)', () => openPropagation(cursorSection(), { manual: true }));
  const melodyBtn = btn('.small.ed-melody', 'Melody', 'Show the melody notes over the waveform (read-only)', () => setOverlay(!ui.overlay));
  const playBtn = btn('.small.primary.ed-play', ['Play ', kbd('Space')], 'Play from the cursor / stop (Space). Shift+Space plays this section and the next', (e) => (e.shiftKey ? playVisible() : playCursor()));
  const fitChip = h('span.ed-fit.num', { 'aria-live': 'polite' });
  const ctxBtn = btn('.small.ed-ctx', ['From bar before ', kbd('P')], 'Play from one bar before the cursor (P)', () => playContext());

  const topBar = h('header.ed-bar', null,
    h('div.ed-nav', null, prevBtn, secLabel, nextBtn),
    h('div.ed-pos', null, h('span.k', null, 'Cursor'), cursorText, cursorBar, cursorTime),
    h('div.ed-clip-pick', null, h('span.k', null, 'Clip'), clipsBox, h('span.key', { title: 'Tab / Shift+Tab' }, 'Tab')),
    h('label.ed-voice', null, h('span.k', null, 'Voice'), voiceInput),
    h('label.ed-snap-field', null, h('span.k', null, 'Place'), unitSel),
    h('label.ed-snap-field', null, h('span.k', null, 'Snap'), snapSel),
    h('span.spacer'),
    fineBtn, fitChip, copyBtn, melodyBtn, ctxBtn, playBtn, tapBtn);

  // The strip under the bar: hints, or the beat-zoom controls.
  const subText = h('span.zoom-sub.num');
  const subLess = btn('.small.zoom-less', '−', 'Coarser subdivision (wheel down)', () => setSub(nextSubdivision(ui.sub, -1)));
  const subMore = btn('.small.zoom-more', '+', 'Finer subdivision (wheel up)', () => setSub(nextSubdivision(ui.sub, +1)));
  const offsetInput = h('input.zoom-offset.num', { type: 'text', placeholder: '+1/3, -3/16, 0.25, 120ms', spellcheck: false, autocomplete: 'off', title: 'Offset from the zoomed beat: a fraction (+1/3, -3/16), a decimal in beats, or milliseconds (120ms)' });
  const offsetErr = h('span.zoom-err');
  const readFrac = h('span.zoom-frac.num');
  const readBeats = h('span.zoom-beats.num');
  const readMs = h('span.zoom-ms.num');
  const zoomBeatText = h('span.zoom-beat.num');
  const backBtn = btn('.small.zoom-back', ['Back ', kbd('Esc')], 'Return to the close view (Esc)', () => leaveBeatZoom());
  offsetInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); applyOffset(); }
  });
  offsetInput.addEventListener('change', () => applyOffset());
  const zoomBox = h('div.strip-zoom', null,
    h('span.strip-title', null, 'Beat zoom'), zoomBeatText,
    h('span.strip-group', null, h('span.k', null, 'Subdivision'), subLess, subText, subMore),
    h('label.strip-group', null, h('span.k', null, 'Offset'), offsetInput, offsetErr),
    h('span.strip-group.zoom-readout', { title: 'Cursor offset from the zoomed beat' }, readFrac, readBeats, readMs),
    h('span.spacer'), backBtn);
  const secStrip = h('div.strip-secs', { role: 'group', 'aria-label': 'Sections' });
  const strip = h('div.ed-strip', null, secStrip, zoomBox);

  const tlHost = h('div.ed-timeline');
  const tip = h('div.ed-tip', { hidden: true, role: 'tooltip' });
  const prop = new PropagationBar({ onApply: (c) => applyChoice(c), onDismiss: (k) => dismissPropagation(k) });
  const tapIn = createTapIn({
    state, app,
    jump: (pos) => { doAct('setCursor', pos); ui.vi = clamp(cursorSection(), 0, maxVi()); showPair(true, true); },
    select: (s) => select(s),
    setStatus: (t) => setStatus(t),
    endPos: () => endPos(),
    copySection: (from, toIndex) => applyChoice({ toIndex, mode: 'exact', from, activeOnly: true }),
    onPhase: (p) => onTapPhase(p),
  });
  const stage = h('div.ed-stage', null, tlHost, tip, prop.el, tapIn.cover, tapIn.card);

  // Action bar: Place, Repeat and Rest are the three largest buttons on screen.
  const big = (cls, label, key, title, fn) => h(`button.btn.ed-big${cls}`, { type: 'button', title, onclick: (e) => fn(e) }, h('span.big-label', null, label), kbd(key));
  const placeBtn = big('.place', 'Place next', 'Enter', 'Place the pointer syllable at the cursor (Enter; Shift+Enter: opposite length mode)', (e) => doAct('placeNext', { opposite: e.shiftKey }));
  const repeatBtn = big('.repeat', 'Repeat', 'R', 'Place the last-used syllable again (R; Shift+R: opposite length mode)', (e) => doAct('repeat', { opposite: e.shiftKey }));
  const restBtn = big('.rest', 'Rest', 'X', 'Silence: ends the previous slot (X; Shift+X: hard rest)', (e) => doAct('rest', { hard: e.shiftKey }));
  const undoBtn = btn('.small.ed-undo', 'Undo', 'Undo (Ctrl+Z or Backspace)', () => doAct('undo'));
  const redoBtn = btn('.small.ed-redo', 'Redo', 'Redo (Ctrl+Shift+Z or Ctrl+Y)', () => doAct('redo'));
  const stepSel = h('select.ed-step.num', { title: 'Step: how far the cursor moves after each action ([ halves, ] doubles)' });
  stepSel.addEventListener('change', () => { doAct('setStep', Number(stepSel.value)); stepSel.blur(); });
  const tripBtn = btn('.small.ed-triplet', ['Triplet ', kbd('T')], 'Triplets: the step becomes 2/3 of itself (T)', () => doAct('toggleTriplet'));
  const holdBtn = btn('.small.ed-hold', ['Hold ', kbd('H')], 'Advance one step with nothing placed (H)', () => doAct('hold'));
  const skipBtn = btn('.small.ed-skip', ['Skip ', kbd('S')], 'Move the pointer to the next syllable without placing (S)', () => doAct('skip'));
  const hardBtn = btn('.small.ed-hard', ['Hard rest ', kbd('⇧X')], 'Rest that also silences what still rings in the voice (Shift+X)', () => doAct('rest', { hard: true }));
  const stopBtn = btn('.small.ed-fullstop', ['Full stop ', kbd('Ctrl⇧X')], 'Hard rest on every voice at the cursor (Ctrl+Shift+X)', () => doAct('fullStop'));
  const statusLine = h('div.ed-status.muted', { 'aria-live': 'polite' });
  const actions = h('section.ed-actions', { 'aria-label': 'Placement loop' },
    h('div.big-row', null, placeBtn, repeatBtn, restBtn),
    h('div.act-row', null, undoBtn, redoBtn, h('label.step-field', null, h('span.k', null, 'Step'), stepSel), tripBtn),
    h('div.act-row.minor', null, holdBtn, skipBtn, hardBtn, stopBtn),
    statusLine);

  const tray = new Tray({ onPick: (sid, e) => onTrayPick(sid, e), onClip: (id) => switchToClip(id) });
  const inspector = new Inspector({
    onOverride: (patch) => editOverride(patch),
    onSwap: (sid) => swapSelected(sid),
    onDelete: () => deleteSelected(),
    onHard: (hard) => setRestHard(hard),
    onDeselect: () => select(null),
    onTick: (delta) => tickSelected(delta),
    onSylTick: (delta) => tickSyllableDefault(delta),
    onNote: (dir) => changeNote(dir),
    onJoin: () => toggleJoin(),
    onSplit: () => splitSelected(),
  });
  tray.el.querySelector('.tray-head').append(inspector.links);
  const dock = h('footer.ed-dock', null, tapIn.panel, actions, tray.el, inspector.el);

  const el = h('section.screen.editor-screen', { dataset: { mode: 'sections' } }, topBar, strip, stage, dock);
  // A clicked button keeps no focus (and no focus ring): Space and Enter stay
  // editor keys. Keyboard focus (Tab) is untouched.
  el.addEventListener('mousedown', (e) => { if (e.button === 0 && e.target.closest?.('button')) e.preventDefault(); });
  // A <select> opened with the mouse keeps focus after its popup closes, and
  // closing without a new value fires no change (Chrome's popup also eats the
  // Escape the shell would blur on), so Space would go to the select. A select
  // the pointer focused gives the keyboard back to the editor on the next
  // key; one reached with Tab keeps normal keyboard behaviour.
  let pointerSelect = null;
  el.addEventListener('pointerdown', (e) => { pointerSelect = e.target.closest?.('select') || null; }, true);
  el.addEventListener('focusout', (e) => { if (e.target === pointerSelect) pointerSelect = null; });

  // ---- helpers ----------------------------------------------------------------

  const loop = () => state.loop;
  const sections = () => state.sections;
  const maxVi = () => Math.max(0, sections().length - 2);
  const cursorSection = () => {
    const s = sections();
    return s.length && state.loop ? Math.max(0, sectionIndexAt(s, state.loop.cursor)) : 0;
  };
  const snapUnit = () => {
    if (ui.mode === 'beat') return 1 / ui.sub;
    const s = state.project?.defaults.snap;
    return s === 'step' ? snapUnitFor(loop()?.step || 1, !!loop()?.triplet) : s;
  };
  const sampleRate = () => state.songBuffer?.sampleRate || state.song?.sample_rate || 44100;
  const songDuration = () => state.song?.duration_s || state.songBuffer?.duration || 0;
  /** The last position the cursor may take: the song's end. */
  const endPos = () => songEndPos(state.grid, songDuration());

  function readColors() {
    const cs = getComputedStyle(el.isConnected ? el : document.documentElement);
    const get = (n, fb) => cs.getPropertyValue(n).trim() || fb;
    ui.colors = {
      clips: Array.from({ length: 8 }, (_, i) => get(`--clip-${i + 1}`, '#5aa9ff')),
      warn: get('--warn', '#ffb347'), bad: get('--bad', '#ff6b6b'), text: get('--text', '#e6e9ef'),
      muted: get('--muted', '#8a93a6'), accent: get('--accent', '#5aa9ff'), cursor: get('--cursor', '#ffe066'),
      font: get('--font', 'system-ui, sans-serif'), mono: get('--mono', 'ui-monospace, Consolas, monospace'),
    };
  }
  const clipColorVar = (i) => `--clip-${(i % 8) + 1}`;
  function indexClips() {
    ui.clipIndex.clear();
    state.clips.forEach((c, i) => ui.clipIndex.set(c.json.id, i));
  }
  const colorOf = (clipId) => ui.colors.clips[(ui.clipIndex.get(clipId) ?? 0) % 8];
  const labelOf = (sid) => state.loop?.syllable(sid)?.label ?? state.syllableById(sid)?.label ?? sid;

  function selectedEvent() {
    const s = ui.sel;
    return s && state.project ? findEvent(state.project, s.voice, s.pos) : null;
  }
  function entryOf(ev) {
    if (!ev || ev.type !== 'place') return null;
    const plan = state.plan || [];
    // Entries are in event order (sorted by position): bisect, then scan the few at that position.
    let lo = 0, hi = plan.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (plan[m].pos < ev.pos - 1e-6) lo = m + 1; else hi = m; }
    for (let i = lo; i < plan.length && plan[i].pos <= ev.pos + 1e-6; i++) if (plan[i].voice === ev.voice) return plan[i];
    return null;
  }

  // ---- redraw scheduling ---------------------------------------------------------

  const dirty = { readout: true, tray: true, inspector: true, lanes: true, strip: true, buttons: true };
  const flushUi = rafThrottle(() => {
    if (!state.isOpen || !state.loop) return;
    if (dirty.lanes) { dirty.lanes = false; updateLanes(); }
    if (dirty.readout) { dirty.readout = false; updateReadouts(); }
    if (dirty.strip) { dirty.strip = false; updateStrip(); }
    if (dirty.tray) { dirty.tray = false; tray.update(state, ui.sel); }
    if (dirty.inspector) { dirty.inspector = false; updateInspector(); }
    if (dirty.buttons) { dirty.buttons = false; updateButtons(); }
  });
  function touch(...keys) {
    for (const k of keys) dirty[k] = true;
    flushUi();
  }

  // ---- timeline ----------------------------------------------------------------

  function createView() {
    readColors();
    view = new TimelineView(tlHost, {
      header: 22,
      minWave: 64,
      maxSpan: MAX_SPAN_S,
      dragPan: 'middle',
      onPointerDown: (p) => onDown(p),
      onPointerMove: (p) => onMove(p),
      onPointerUp: (p) => onUp(p),
      onPointerLeave: () => hideTip(),
      onWheel: (p, e) => onWheel(p, e),
      onDrawStatic: (ctx, v) => drawStatic(ctx, v),
      onDrawDynamic: (ctx, v) => drawDynamic(ctx, v),
      onRangeChange: () => { touch('strip'); },
    });
    hostRO = new ResizeObserver(() => { ui.lanesSig = ''; touch('lanes'); });
    hostRO.observe(tlHost);
  }

  function drawStatic(ctx, v) {
    if (!state.isOpen) return;
    const plan = state.plan || [];
    blocks.draw(ctx, v, {
      plan, events: state.project.events, grid: state.grid, lanes: ui.laneMap,
      colorOf, labelOf, colors: ui.colors,
      selected: ui.sel, dimKeys: ui.drag?.moved ? ui.drag.keys : null,
      isFitted: state.services.renderer ? isFitted : null,
      cappedOf: state.services.renderer?.cappedFor ? cappedOf : null,
    });
    if (plan !== ui.fitPlan) scheduleFitCount();
    // Keep the visible entries fitted; after the frame, so it never delays a paint.
    const sig = `${blocks.visible.length}:${blocks.visible[0]?.key}:${blocks.visible[blocks.visible.length - 1]?.key}`;
    if (plan !== ui.ensurePlan || sig !== ui.ensureSig) {
      ui.ensurePlan = plan;
      ui.ensureSig = sig;
      const list = blocks.visible.slice();
      setTimeout(() => {
        const r = state.services.renderer;
        if (r && list.length) { try { r.ensure(list, 'now')?.catch?.(() => {}); } catch (e) { console.warn('renderer.ensure failed:', e); } }
      }, 0);
    }
  }

  // ---- fitting status ------------------------------------------------------------

  function isFitted(e) {
    if (ui.fitted.has(e)) return true;
    // Between a plan change and the recount, an entry keeps its last status.
    return ui.fitPlan !== state.plan && ui.fittedKeys.has(e.key);
  }

  /** The engine's stretch cap for an entry (renderer.cappedFor, memoised there), or null. */
  function cappedOf(e) {
    try { return state.services.renderer?.cappedFor?.(e) ?? null; } catch { return null; }
  }

  /** Recount fitted entries off the frame (bufferFor can shape a cached render). */
  function scheduleFitCount() {
    if (ui.fitTimer) return;
    const wait = Math.max(0, FIT_COUNT_MS - (performance.now() - ui.fitAt));
    ui.fitTimer = setTimeout(() => { ui.fitTimer = 0; countFitted(); }, wait);
  }

  function countFitted() {
    ui.fitAt = performance.now();
    const r = state.services.renderer;
    if (!r || !state.isOpen) return;
    const plan = state.plan || [];
    const fitted = new WeakSet(), keys = new Set();
    let n = 0, total = 0, capped = 0;
    for (const e of plan) {
      if (e.missing) continue;
      // An entry the renderer cannot render (no clip audio) is not counted.
      try { if (r.infoFor && !r.infoFor(e)) continue; } catch { continue; }
      let b = null;
      try { b = r.bufferFor(e); } catch { b = null; }
      total++;
      if (b) { n++; fitted.add(e); keys.add(e.key); }
      if (cappedOf(e)?.capped) capped++;
    }
    let vf = 0, vt = 0;
    for (const e of blocks.visible) { if (e.missing) continue; vt++; if (fitted.has(e)) vf++; }
    const changed = ui.fitPlan !== plan || ui.fitCounts.fitted !== n || ui.fitCounts.total !== total || ui.fitCounts.capped !== capped;
    ui.fitted = fitted;
    ui.fittedKeys = keys;
    ui.fitPlan = plan;
    ui.fitCounts = { fitted: n, total, visFitted: vf, visTotal: vt, capped };
    const st = fitStatus({ fitted: n, total, capped }, { fitted: vf, total: vt });
    if (fitChip.textContent !== st.text) fitChip.textContent = st.text;
    fitChip.dataset.state = st.state;
    fitChip.dataset.capped = String(capped);
    fitChip.title = st.title;
    if (changed) view?.invalidateStatic();
  }

  // ---- AudioContext warm-up -----------------------------------------------------

  /** Build and resume the preview's AudioContext ahead of the first key (a user gesture or sticky activation). */
  function warmAudio() {
    if (ui.warmed) return;
    const p = state.services.preview;
    if (!p) return;
    ui.warmed = true;
    try { if (p.resume) p.resume(); else p.ctx?.resume?.().catch?.(() => {}); } catch (e) { console.warn('audio warm-up failed:', e); ui.warmed = false; }
  }

  function drawDynamic(ctx, v) {
    if (!state.isOpen || !state.loop) return;
    const L = loop();
    // Next-up chip beside the cursor in the active lane: what Enter would place.
    const lane = ui.laneMap.get(L.activeVoice);
    if (lane && lane.h >= 16 && !ui.drag?.moved && !tapIn.phase) {
      const x = v.posToX(L.cursor);
      const syl = L.pointerSyllable();
      if (syl && x > -40 && x < v.width + 4) {
        ctx.font = `600 11px ${ui.colors.font}`;
        ctx.textBaseline = 'middle';
        const text = `▸ ${syl.label}`;
        let w = ctx.measureText(text).width + 10;
        const tx = Math.min(v.width - w - 2, x + 5);
        // Over a placed block the tag shrinks to the lane's top edge, so the
        // block's label (centred) stays readable.
        const covered = blocks.placeOverlaps(L.activeVoice, tx, tx + w);
        if (covered && lane.h >= 28) {
          ctx.font = `600 9px ${ui.colors.font}`;
          w = ctx.measureText(text).width + 8;
          ctx.fillStyle = 'rgba(15, 17, 22, 0.78)';
          ctx.fillRect(tx, lane.y + 1, w, 11);
          ctx.fillStyle = ui.colors.cursor;
          ctx.fillText(text, tx + 4, lane.y + 7);
        } else {
          const y = lane.y + lane.h / 2;
          ctx.fillStyle = 'rgba(15, 17, 22, 0.78)';
          ctx.fillRect(tx, y - 8, w, 16);
          ctx.fillStyle = ui.colors.cursor;
          ctx.fillText(text, tx + 5, y + 0.5);
        }
      }
    }
    for (const t of tapIn.taps) {
      const t1 = Math.max(t.up ?? (state.services.transport?.position() ?? t.down), t.down + t.natural);
      drawGhost(ctx, v, { t0: t.down, t1, tAnchor: t.down, lane, color: ui.colors.clips[(ui.clipIndex.get(L.activeClip) ?? 0) % 8], text: t.label });
    }
    const g = ui.drag;
    if (g?.moved && g.resize) {
      drawGhost(ctx, v, { t0: g.tStart, t1: state.grid.timeAt(g.pos + g.newLen), tAnchor: g.tAnchor, lane: ui.laneMap.get(g.voice), color: g.color, text: `${formatPosition(g.newLen)} long` });
    } else if (g?.moved && g.seam) {
      const tA = state.grid.timeAt(g.newPos), cut = tA - (g.tAnchor - g.tStart);
      const lane = ui.laneMap.get(g.voice);
      drawGhost(ctx, v, { t0: g.prevStart, t1: cut, tAnchor: g.prevAnchor, lane, color: g.color, text: '' });
      drawGhost(ctx, v, { t0: cut, t1: g.last ? tA + (g.tEnd - g.tAnchor) : g.tEnd, tAnchor: tA, lane, color: g.color, text: formatPosition(g.newPos) });
    } else if (g?.moved) {
      const by = state.grid.timeAt(g.newPos) - g.tAnchor;
      const lane = ui.laneMap.get(g.newVoice);
      const j = g.join;
      for (const p of g.pieces) {
        drawGhost(ctx, v, {
          t0: p.t0 + by, t1: p.t1 + by, tAnchor: p.tA + by, lane, color: g.color,
          text: p.pos !== g.pos ? '' : j ? `Join ${j.side} “${j.label}”` : `${formatPosition(g.newPos)}${g.newVoice !== g.voice ? ` · voice ${g.newVoice}` : ''}`,
        });
      }
      if (j) {
        ctx.strokeStyle = ui.colors.cursor;
        ctx.lineWidth = 2;
        ctx.strokeRect(j.x0, j.y0 - 1, j.x1 - j.x0, j.y1 - j.y0 + 2);
        ctx.fillStyle = ui.colors.cursor;
        ctx.fillRect((j.side === 'before' ? j.x0 : j.x1) - 3, j.y0 - 4, 6, j.y1 - j.y0 + 8);
      }
    }
    // Key-to-frame latency: this runs in the first frame after the key.
    if (perf.keyAt) {
      perf.latency[perf.nLat++ % LATENCY_LOG] = performance.now() - perf.keyAt;
      perf.keyAt = 0;
      perf.frames++;
    }
  }

  function updateLanes() {
    if (!view || !state.loop) return;
    const L = loop();
    const voices = laneVoices(voicesInUse(state.project), L.activeVoice);
    const H = view.height || tlHost.clientHeight || 400;
    const full = H >= 560 ? 96 : H >= 380 ? 76 : 40;
    const budget = Math.max(full, H - 22 - Math.max(110, Math.round(H * 0.42)));
    const ai = voices.indexOf(L.activeVoice);
    const hs = laneHeights(voices.length, ai, { budget, full, min: 22, strip: 5 });
    const sig = `${voices.join(',')}|${ai}|${hs.join(',')}`;
    if (sig === ui.lanesSig) return;
    ui.lanesSig = sig;
    view.setLanes(voices.map((v, i) => ({ id: v, height: hs[i], label: String(v), active: v === L.activeVoice })));
    ui.laneMap.clear();
    for (const l of view.layout.lanes) ui.laneMap.set(l.id, l);
    view.invalidate();
  }

  // ---- view modes -------------------------------------------------------------------

  function setMode(mode) {
    ui.mode = mode;
    el.dataset.mode = mode;
    if (view) view.setSubdivision(mode === 'beat' ? ui.sub : null);
    touch('strip', 'readout', 'buttons');
  }

  /** Seconds the close view covers at a position: whole bars, within limits. */
  function closeSpan(pos) {
    const g = state.grid, tap = !!tapIn.phase;
    const s = g.barAt(pos).meter * (tap ? 2 : 4) * g.periodAt(Math.max(0, pos));
    return tap ? clamp(s, ...TAP_S) : clamp(s, ...CLOSE_S);
  }

  /**
   * The close view around the cursor (ui.vi keeps the section it is in). The
   * range stays as it is while the cursor is well inside it; `explicit` (a
   * jump) puts the section's start, or the cursor, near the left edge.
   */
  function showPair(animate = true, explicit = false) {
    if (!view || !sections().length || !loop()) return;
    ui.vi = clamp(ui.vi, 0, maxVi());
    const pos = loop().cursor;
    const t = state.grid.timeAt(pos);
    const r = view.targetRange;
    const cur = r.t1 - r.t0;
    if (explicit || t < r.t0 || t > r.t1 - cur * 0.04 || cur > MAX_SPAN_S * 1.01) {
      const span = explicit || cur > MAX_SPAN_S * 1.01 ? closeSpan(pos) : cur;
      const s0 = state.grid.timeAt(sections()[cursorSection()].start_beat);
      const a = t >= s0 && t - s0 < span * 0.6 ? s0 - span * 0.04 : t - span * 0.1;
      view.setTimeRange(a, a + span, { animate: animate ? SECTION_MS : 0 });
    }
    // The renderer fits the visible section first.
    if (state.setViewSection) state.setViewSection(ui.vi); else state.view.section = ui.vi;
    touch('readout', 'buttons');
  }

  // ---- tap in -----------------------------------------------------------------------

  function openTap() {
    if (!view || !state.loop) return;
    if (ui.mode === 'beat') setMode('sections');
    cancelPendingOffer();
    prop.hide();
    tapIn.open();
  }

  function onTapPhase(p) {
    if (p) el.dataset.tap = p; else delete el.dataset.tap;
    if (!view || !state.loop) return;
    // The song runs under a fixed playhead while tapping.
    if (tapIn.recording) view.setFollow('center');
    else if (p === 'ready' || !p) showPair(true, true);
    view.setCursor(tapIn.recording ? null : loop().cursor);
    touch('readout', 'tray', 'inspector', 'buttons', 'strip');
  }

  function zoomBeat(k, { animate = true, moveCursor = true } = {}) {
    if (!view || !state.grid) return;
    ui.zoomK = Math.round(k);
    ui.sub = ui.sub || DEFAULT_SUB;
    if (ui.mode === 'sections') ui.zoomFromVi = ui.vi;
    setMode('beat');
    view.setBeatRange(ui.zoomK - 1, ui.zoomK + 1, { animate: animate ? ZOOM_MS : 0 });
    offsetInput.value = '';
    clearOffsetMessage();
    if (moveCursor) doAct('setCursor', ui.zoomK);
    touch('strip');
  }

  /** Esc: back to the section pair the zoom came from, when it still holds the cursor. */
  function leaveBeatZoom() {
    if (ui.mode !== 'beat') return false;
    setMode('sections');
    const k = cursorSection();
    const from = ui.zoomFromVi;
    ui.zoomFromVi = null;
    if (Number.isInteger(from) && k >= from && k <= from + 1) ui.vi = clamp(from, 0, maxVi());
    else followCursor(true);
    showPair(true, true);
    return true;
  }

  function setSub(n) {
    if (!(n >= 2)) return;
    ui.sub = n;
    if (ui.mode === 'beat') view?.setSubdivision(n);
    touch('strip');
  }

  /**
   * Keep the cursor on screen. In the two-section view a cursor past the second
   * section moves the view by one section (the cursor's section becomes the
   * second); one before the first makes it the first. `explicit` (a jump to a
   * section) shows the cursor's section first.
   */
  function followCursor(explicit = false) {
    const L = loop();
    if (!L || !view || !sections().length) return;
    const k = cursorSection();
    if (ui.mode === 'sections') {
      let vi = ui.vi;
      if (explicit) vi = k;
      else if (k > vi + 1) vi = k - 1;
      else if (k < vi) vi = k;
      vi = clamp(vi, 0, maxVi());
      ui.vi = vi;
      showPair();
    } else if (ui.mode === 'beat') {
      if (L.cursor < ui.zoomK - 1 - 1e-9 || L.cursor > ui.zoomK + 1 + 1e-9) zoomBeat(Math.round(L.cursor), { animate: false, moveCursor: false });
    }
  }

  /** PageDown / PageUp: the cursor jumps to the start of the next / previous section, shown first. */
  function pageBy(dir) {
    const s = sections();
    if (!s.length || !state.loop) return;
    goToSection(clamp(cursorSection() + dir, 0, s.length - 1));
  }

  function goToSection(k) {
    const s = sections();
    if (!s[k] || !state.loop) return;
    select(null);
    if (ui.mode !== 'sections') setMode('sections');
    ui.vi = clamp(k, 0, maxVi());
    jumpCursor(s[k].start_beat);
    showPair(true, true);
    tapIn.render();
  }

  // ---- actions ---------------------------------------------------------------------

  /**
   * Run a loop action. Placing actions are auditioned (the optional transport
   * plays the fitted render or the detuned raw slice) and drop the selection.
   * The view follows through the `session` event the action emits.
   */
  function doAct(name, ...args) {
    if (!state.loop) return null;
    // Clicked somewhere inside a syllable: placing replaces that syllable, on its beat.
    if ((name === 'placeNext' || name === 'repeat') && ui.sel?.type === 'place') {
      const cur = state.loop.cursor;
      if (cur > ui.sel.pos && cur < (spanFor(entryOf(selectedEvent()))?.end ?? -Infinity) - 1e-6) state.act('setCursor', ui.sel.pos);
    }
    if (PLACING.has(name)) select(null, { quiet: true });
    // The editor's own cursor moves (clicks, Alt+drag, arrows, the offset
    // field) stay inside the song: never before beat 0 nor past its end.
    if (name === 'setCursor' && Number.isFinite(args[0])) args[0] = clampCursor(args[0], endPos());
    let change;
    try {
      change = state.act(name, ...args);
    } catch (e) {
      console.warn(`editor: ${name} failed:`, e);
      setStatus(`${name} failed: ${e.message}`);
      return null;
    }
    if (change && typeof change === 'object' && change.audition) {
      try { state.services.transport?.audition?.(change.audition); } catch (e) { console.warn('audition failed:', e); }
    }
    if (change && typeof change === 'object') describe(name, change);
    return change;
  }

  /**
   * Alt+Shift+↑ / Alt+Shift+↓ and the inspector's syl ▼/▲: one semitone on
   * the selected placement's syllable default (clip json transpose_st), which
   * every placement of that syllable adds. One undo step (state.setSyllableTranspose).
   */
  function tickSyllableDefault(delta) {
    const ev = selectedEvent();
    if (!ev || ev.type !== 'place') { if (ui.sel) setStatus('Ticks move placements, not rests'); return null; }
    const syl = state.syllableById(ev.syllable);
    const req = syllableTickRequest(ev, syl, clipIdOf(ev.syllable), delta, transposeSt);
    if (!req) { setStatus(syl ? `Syllable tick is at its limit (${tickTag(transposeSt(syl.transpose_st)) || '0'} st)` : 'Syllable not found'); return null; }
    let r = null;
    try { r = state.setSyllableTranspose(req.clipId, req.syllableId, req.to); } catch (e) { setStatus(String(e?.message || e)); return null; }
    view?.invalidateStatic();
    touch('inspector', 'lanes');
    if (r) setStatus(`${labelOf(ev.syllable)}: syllable tick ${tickTag(r.to) || '0'} st on ${r.placements} placement${r.placements === 1 ? '' : 's'}`);
    if (r) { try { state.services.transport?.audition?.(ev); } catch { /* sound is optional */ } }
    return r;
  }

  /** Move the cursor as a jump to a section: the view shows that section first. */
  function jumpCursor(pos) {
    ui.explicit = true;
    try { return doAct('setCursor', pos); } finally { ui.explicit = false; }
  }

  function describe(name, change) {
    if (change.message) {
      // A clip with no syllables yet (New project makes them so): its words are typed in Clips.
      const cid = loop()?.activeClip;
      const unlabelled = ['placeNext', 'repeat', 'skip'].includes(name) && cid && !state.clipById(cid)?.json.syllables?.length;
      setStatus(unlabelled ? `${cid} has no words yet: label it in the Map voice tab` : change.message);
      return;
    }
    const added = change.added?.[0];
    let text = '';
    if ((name === 'placeNext' || name === 'repeat' || name === 'pick') && added) {
      text = `Placed ${labelOf(added.syllable)} at ${formatPosition(added.pos)} on voice ${added.voice}`;
      if (change.removed?.length) text += ' (replaced)';
      if (change.wrapped) text += ' · pointer wrapped to the first syllable';
      if (pastSongEnd(added.pos)) text += ' · past the end of the song: it will not be heard';
    } else if (name === 'rest' && added) text = `${added.hard ? 'Hard rest' : 'Rest'} at ${formatPosition(added.pos)} on voice ${added.voice}`;
    else if (name === 'hold') text = 'Hold';
    else if (name === 'skip') text = `Skipped to ${loop()?.pointerSyllable()?.label ?? '—'}${change.wrapped ? ' (wrapped)' : ''}`;
    if (text) setStatus(text);
  }

  /** True when a placement at `pos` lands after the song's audio ends. */
  function pastSongEnd(pos) {
    const dur = songDuration();
    return !!(state.grid && dur > 0 && state.grid.timeAt(pos) >= dur - 1e-6);
  }

  function setStatus(text) {
    ui.status = text;
    touch('buttons');
  }

  /** After the session changed (cursor, voice, clip, step): view, readouts, propagation offer. */
  function afterSession(explicit = false) {
    const L = loop();
    if (!L || !view) return;
    view.setCursor(L.cursor);
    updateLanes();
    followCursor(explicit);
    const k = cursorSection();
    if (k !== ui.lastSec) {
      const forward = k > ui.lastSec;
      ui.lastSec = k;
      cancelPendingOffer();
      // A dismissal holds only while the cursor stays in its section.
      for (const i of ui.dismissed) if (i !== k) ui.dismissed.delete(i);
      if (prop.visible && prop.toIndex !== k) prop.hide();
      if (explicit) deferOffer(k);
      else if (forward && k >= 1) maybeOfferPropagation(k);
    }
    // An offset-field message is about the move it made: any other move clears it.
    if (ui.offsetAt != null && Math.abs(L.cursor - ui.offsetAt) > 1e-9) clearOffsetMessage();
    touch('readout', 'tray', 'inspector', 'lanes', 'strip', 'buttons');
  }

  function switchToClip(id) {
    const L = loop();
    if (!L || L.activeClip === id) return;
    const n = L.clipIds.length;
    const i = L.clipIds.indexOf(id), j = L.clipIds.indexOf(L.activeClip);
    if (i < 0) return;
    const fwd = (i - j + n) % n, back = (j - i + n) % n;
    for (let s = 0; s < Math.min(fwd, back); s++) doAct('switchClip', fwd <= back ? 1 : -1);
  }

  function onTrayPick(sid, e) {
    if (ui.sel && ui.sel.type === 'place') { swapSelected(sid); return; }
    doAct('pick', sid, { opposite: !!e.shiftKey });
  }

  // ---- selection and edits -------------------------------------------------------------------

  function select(hit, { quiet = false } = {}) {
    const prev = ui.sel;
    if (!hit) ui.sel = null;
    else if (hit.kind || hit.type) {
      const ref = hit.ref || hit;
      ui.sel = { type: hit.kind || hit.type, voice: ref.voice, pos: ref.pos };
    }
    const same = (!prev && !ui.sel) || (prev && ui.sel && prev.voice === ui.sel.voice && Math.abs(prev.pos - ui.sel.pos) < 1e-9);
    if (same) return;
    view?.invalidateStatic();
    if (!quiet) touch('inspector', 'tray');
    else { dirty.inspector = true; dirty.tray = true; }
  }

  function revalidateSelection() {
    if (!ui.sel) return;
    const ev = selectedEvent();
    if (!ev || ev.type !== ui.sel.type) ui.sel = null;
  }

  /** One undoable edit of the selected event: fn(event, project) mutates it in place or returns a replacement. */
  function editSelected(label, fn) {
    const s = ui.sel;
    if (!s || !state.loop) return null;
    let moved = null;
    const change = state.edit(label, (project) => {
      const ev = findEvent(project, s.voice, s.pos);
      if (!ev) return;
      const r = fn(ev, project);
      if (r && r.moveTo) {
        removeEvent(project, ev.voice, ev.pos);
        const { event } = putEvent(project, { ...ev, voice: r.moveTo.voice, pos: r.moveTo.pos });
        moved = event;
      }
    });
    if (moved) ui.sel = { type: moved.type, voice: moved.voice, pos: moved.pos };
    revalidateSelection();
    view?.invalidateStatic();
    touch('inspector', 'tray', 'lanes');
    if (change?.message) setStatus(change.message);
    return change;
  }

  /**
   * One undoable edit of joined chunks: fn(event, project, { grid, sizeOf })
   * returns the event to keep selected. Sizes are read before anything moves.
   */
  function editChain(label, fn) {
    const s = ui.sel;
    if (!s || !state.loop) return null;
    const ctx = { grid: state.grid, sizeOf: sizesOf(state.plan) };
    let kept = null;
    const change = state.edit(label, (project) => {
      const ev = findEvent(project, s.voice, s.pos);
      if (ev) kept = fn(ev, project, ctx) ?? null;
      if (kept) kept = { type: kept.type, voice: kept.voice, pos: kept.pos };
    });
    if (kept) ui.sel = kept;
    revalidateSelection();
    view?.invalidateStatic();
    touch('inspector', 'tray', 'lanes');
    const now = selectedEvent();
    if (now?.type === 'place') { try { state.services.transport?.audition?.(now); } catch { /* sound is optional */ } }
    return change;
  }

  function joinSelected(target, side, alone = false) {
    const name = labelOf(target.syllable);
    editChain('join', (ev, project, ctx) => {
      if (alone) unjoin(project, ev, ctx);
      return joinChunks(project, ev, findEvent(project, target.voice, target.pos), side, ctx) ?? ev;
    });
    const ev = selectedEvent();
    if (ev) setStatus(`Joined ${labelOf(ev.syllable)} to ${name}. Drag the seam to move where they meet, J to separate`);
  }

  /** J: separate the selected chunk from the ones it is joined to, or join it to its nearest neighbour. */
  function toggleJoin() {
    const ev = selectedEvent();
    if (ev?.type !== 'place') { setStatus('Click a word first, then J joins it to its neighbour'); return; }
    if (chainOf(state.project, ev).length > 1) {
      editChain('unjoin', (e, project, ctx) => { unjoin(project, e, ctx); return e; });
      setStatus(`Separated ${labelOf(ev.syllable)}`);
      return;
    }
    const list = state.project.events.filter((e) => e.voice === ev.voice && e.type === 'place');
    const i = list.indexOf(ev), a = list[i - 1], b = list[i + 1];
    if (!a && !b) { setStatus('Nothing else on this voice to join to'); return; }
    if (a && (!b || ev.pos - a.pos <= b.pos - ev.pos)) joinSelected(a, 'after'); else joinSelected(b, 'before');
  }

  /** K: the selected word becomes one placement per syllable, joined, sounding where they did. */
  function splitSelected() {
    const ev = selectedEvent();
    const entry = entryOf(ev);
    const parts = ev?.type === 'place' ? syllablesIn(state.clipById(clipIdOf(ev.syllable))?.json, ev.syllable) : [];
    if (parts.length < 2 || !entry || entry.missing) { setStatus(ev ? 'This is a single syllable already' : 'Click a word first, then K splits it into syllables'); return; }
    const name = labelOf(ev.syllable);
    let n = 1;
    editChain('split', (e, project) => { n = splitRun(project, e, entry, parts, state.grid); return findEvent(project, e.voice, e.pos); });
    setStatus(n > 1 ? `Split ${name} into ${n} syllables. Drag a seam to move it` : 'Only one syllable of it is left');
  }

  function moveSelected(pos, voice, label = 'move', alone = false) {
    const s = ui.sel;
    if (!s) return null;
    const np = canonicalPos(pos);
    if (Math.abs(np - s.pos) < 1e-9 && voice === s.voice) return null;
    const isChain = !alone && chainOf(state.project, selectedEvent()).length > 1;
    const change = editChain(label, (e, project, ctx) => {
      if (alone) unjoin(project, e, ctx);
      return moveChain(project, e, np - e.pos, voice);
    });
    const ev = selectedEvent();
    if (ev) setStatus(`${label === 'nudge' ? 'Nudged' : 'Moved'} ${ev.type === 'place' ? labelOf(ev.syllable) : 'rest'} to ${formatPosition(ev.pos)}${voice !== s.voice ? ` on voice ${voice}` : ''}${change?.removed?.length > 1 && !isChain && !alone ? ' (replaced what was there)' : ''}`);
    return change;
  }

  function nudgeSelected(dir, coarse = false) {
    const s = ui.sel;
    if (!s) return;
    const unit = coarse ? loop()?.effectiveStep || 1 : snapUnit() || 1 / 64;
    moveSelected(addBeats(s.pos, dir * unit), s.voice, 'nudge');
  }

  function deleteSelected() {
    const ev = selectedEvent();
    if (!ev) return;
    const s = ui.sel;
    const ctx = { grid: state.grid, sizeOf: sizesOf(state.plan) };
    state.edit('delete', (project) => {
      const e = findEvent(project, s.voice, s.pos);
      if (e?.type === 'place') unjoin(project, e, ctx);
      removeEvent(project, s.voice, s.pos);
    });
    ui.sel = null;
    view?.invalidateStatic();
    touch('inspector', 'tray', 'lanes');
    setStatus(`Deleted ${ev.type === 'place' ? labelOf(ev.syllable) : ev.hard ? 'hard rest' : 'rest'} at ${formatPosition(ev.pos)}`);
  }

  function swapSelected(sid) {
    const ev = selectedEvent();
    if (!ev || ev.type !== 'place' || ev.syllable === sid) return;
    editSelected('swap', (e) => { e.syllable = sid; delete e.cut_in; delete e.cut_out; });
    setStatus(`Swapped to ${labelOf(sid)}`);
    const now = selectedEvent();
    if (now) { try { state.services.transport?.audition?.(now); } catch { /* sound is optional */ } }
  }

  function editOverride(patch) {
    const ev = selectedEvent();
    if (!ev || ev.type !== 'place') return;
    editSelected('override', (e) => {
      const o = { ...(e.override || {}) };
      for (const [k, v] of Object.entries(patch)) {
        if (v == null || (typeof v === 'number' && !Number.isFinite(v))) delete o[k]; else o[k] = v;
      }
      if (Object.keys(o).length) e.override = o; else delete e.override;
    });
    const now = selectedEvent();
    if (now) { try { state.services.transport?.audition?.(now); } catch { /* sound is optional */ } }
  }

  /**
   * The selected events as a list. The editor selects one event at a time
   * today; tickSelected works over this list so a multi-selection ticks
   * every selected placement in one undo step when one exists.
   */
  function selectionList() {
    return ui.sel ? [ui.sel] : [];
  }

  /**
   * Alt+↑ / Alt+↓ and the inspector's ▲/▼: one semitone tick up or down on
   * every selected placement (its `transpose_st`, added on top of whatever
   * pitch target is active and of the syllable's default tick). One undo step.
   */
  function tickSelected(delta) {
    const sels = selectionList().filter((s) => s.type === 'place');
    if (!sels.length || !state.loop) { if (ui.sel) setStatus('Ticks move placements, not rests'); return null; }
    let changed = [];
    const change = state.edit(delta > 0 ? 'tick up' : 'tick down', (project) => {
      changed = applyTicks(project, sels, delta, transposeSt, findEvent);
    });
    revalidateSelection();
    view?.invalidateStatic();
    touch('inspector', 'lanes');
    const ev = selectedEvent();
    if (!changed.length) setStatus(`Placement tick is at its limit (${tickTag(transposeSt(ev?.transpose_st)) || '0'} st)`);
    else if (changed.length === 1 && ev) setStatus(`${labelOf(ev.syllable)}: placement tick ${tickTag(changed[0].to) || '0'} st`);
    else setStatus(`${changed.length} placements ${delta > 0 ? 'up' : 'down'} one semitone`);
    if (changed.length && ev?.type === 'place') { try { state.services.transport?.audition?.(ev); } catch { /* sound is optional */ } }
    return change;
  }

  // ---- the syllable at the playhead: Up, Down, Q, W ------------------------------------------

  /** Song seconds of the playhead: what is being heard while playing, else the cursor. */
  function headTime() {
    const tr = state.services.transport;
    return tr?.playing ? tr.position() : state.grid.timeAt(loop().cursor);
  }

  const voiceEntries = () => (state.plan || []).filter((e) => e.voice === loop().activeVoice && !e.missing);

  /** Start and end in beats of a placement's syllable. */
  function spanFor(entry) {
    if (!entry || entry.missing) return null;
    const next = (state.plan || []).find((e) => e.voice === entry.voice && e.pos > entry.pos + 1e-6);
    return spanOf(entry, state.grid, next?.pos ?? null);
  }

  /** ↑ / ↓: the cursor to the start / end of the syllable at the playhead; already there, the one before / after. */
  function jumpSyllable(dir) {
    const list = voiceEntries();
    if (!list.length) { setStatus(`No syllables on voice ${loop().activeVoice}`); return; }
    const p = state.grid.posAt(headTime());
    const eps = 1e-4;
    const hit = dir < 0
      ? list.filter((e) => e.pos < p - eps).at(-1)
      : list.filter((e) => e.pos <= p + eps && spanFor(e).end > p + eps).at(-1) ?? list.find((e) => e.pos > p + eps);
    if (!hit) { setStatus(dir < 0 ? 'No syllable before this' : 'No syllable after this'); return; }
    select({ type: 'place', voice: hit.voice, pos: hit.pos });
    doAct('setCursor', dir < 0 ? hit.pos : spanFor(hit).end);
    seekIfPlaying();
  }

  /** Q (side 'start') / W (side 'end'): cut the syllable at the playhead from there to that side. */
  function cutAtPlayhead(side) {
    const t = headTime();
    const under = voiceEntries().filter((e) => e.audioStart < t && e.soundEnd > t);
    // Where a fade or a lead-in overlaps, the syllable whose beat has already come.
    const entry = under.filter((e) => e.anchorTime <= t).at(-1) ?? under[0];
    if (!entry) { setStatus(`No syllable at the playhead on voice ${loop().activeVoice}`); return; }
    const ev = findEvent(state.project, entry.voice, entry.pos);
    const r = cutPlacement(ev, entry, t, side, state.grid);
    if (!r.event) { setStatus(r.message); return; }
    if (Math.abs(r.event.pos - ev.pos) > 1e-9 && findEvent(state.project, ev.voice, r.event.pos)) { setStatus('Another syllable starts exactly there'); return; }
    select(ev);
    const ctx = { grid: state.grid, sizeOf: sizesOf(state.plan) };
    // The cut leaves a gap, so a joint on that side goes.
    const gap = side === 'end' || r.event.pos !== ev.pos;
    editSelected(side === 'end' ? 'cut end' : 'cut start', (e, project) => {
      if (gap) {
        const list = project.events.filter((x) => x.voice === e.voice);
        const i = list.indexOf(e);
        if (side === 'end') { if (isJoined(e, list[i + 1])) delete list[i + 1].join; } else if (isJoined(list[i - 1], e)) {
          const next = isJoined(e, list[i + 1]) ? list[i + 1] : null;
          unjoin(project, e, ctx);
          delete e.len;
          if (next) next.join = canonicalPos(next.pos - r.event.pos);
        } else if (isJoined(e, list[i + 1])) list[i + 1].join = canonicalPos(list[i + 1].pos - r.event.pos);
      }
      for (const k of ['hold', 'len', 'cut_in', 'cut_out']) { if (r.event[k] === undefined) delete e[k]; else e[k] = r.event[k]; }
      return r.event.pos === e.pos ? null : { moveTo: { pos: r.event.pos, voice: e.voice } };
    });
    setStatus(`Cut ${labelOf(ev.syllable)} from the playhead to its ${side}`);
    const now = selectedEvent();
    if (now && !state.services.transport?.playing) { try { state.services.transport?.audition?.(now); } catch { /* sound is optional */ } }
  }

  /**
   * + (dir 1, shorter) / - (dir -1, longer): the note length of the selected
   * placement, else of the one at the cursor in the active voice. On an empty
   * position they change the step, the length of the next note entered.
   */
  function changeNote(dir) {
    const L = loop();
    if (!L) return;
    if (!ui.sel) {
      const here = findEvent(state.project, L.activeVoice, L.cursor);
      if (here) select(here);
    }
    const ev = selectedEvent();
    if (!ev) {
      doAct(dir > 0 ? 'halveStep' : 'doubleStep');
      setStatus(`Step: ${noteName(L.effectiveStep)}`);
      return;
    }
    if (ev.type !== 'place') { setStatus('A rest lasts until the next syllable: it has no length to change'); return; }
    const entry = entryOf(ev);
    // At its natural length a syllable lasts as long as it is heard.
    const sounds = entry && !entry.missing && entry.endReason === 'natural' ? spanFor(entry).end - ev.pos : null;
    const opts = { grid: state.grid, sections: sections(), step: L.effectiveStep, sounds };
    const to = nextNoteLength(noteLength(state.project, ev, opts), dir);
    if (to == null) { setStatus(`${labelOf(ev.syllable)} is already at the ${dir > 0 ? 'shortest' : 'longest'} note length`); return; }
    // A refused length changes nothing, so try it on a copy: no empty undo step.
    const copy = { ...state.project, events: state.project.events.map((e) => ({ ...e })) };
    const dry = setNoteLength(copy, findEvent(copy, ev.voice, ev.pos), to, opts);
    if (!dry.ok) { setStatus(dry.message); return; }
    editSelected('note length', (e, project) => { setNoteLength(project, e, to, opts); });
    setStatus(`${labelOf(ev.syllable)}: ${noteName(to)}${dry.moved ? ` · ${dry.moved} after it moved` : ''}`);
    const now = selectedEvent();
    if (now) { try { state.services.transport?.audition?.(now); } catch { /* sound is optional */ } }
  }

  function setRestHard(hard) {
    const ev = selectedEvent();
    if (!ev || ev.type !== 'rest' || ev.hard === hard) return;
    editSelected(hard ? 'hard rest' : 'soft rest', (e) => { e.hard = !!hard; });
  }

  // ---- propagation ------------------------------------------------------------------------------

  function candidatesFor(k, { manual = false } = {}) {
    const s = sections();
    const out = [];
    for (let i = 0; i < s.length; i++) {
      if (i === k || (!manual && i > k)) continue;
      const count = eventsInSection(state.project, s[i]).length;
      if (count) out.push({ index: i, count });
    }
    // Earlier sections first, nearest on top; later ones (manual only) after them.
    const earlier = out.filter((c) => c.index < k).sort((a, b) => b.index - a.index);
    const later = out.filter((c) => c.index > k).sort((a, b) => a.index - b.index);
    return earlier.concat(later);
  }

  /** A jump: offer only if the cursor is still in section k after OFFER_DWELL_MS. */
  function deferOffer(k) {
    cancelPendingOffer();
    if (k < 1 || tapIn.phase) return;
    ui.offerPending = k;
    ui.offerTimer = setTimeout(() => {
      ui.offerTimer = 0;
      ui.offerPending = -1;
      if (!live || !state.isOpen || !state.loop || cursorSection() !== k) return;
      maybeOfferPropagation(k);
    }, OFFER_DWELL_MS);
  }
  function cancelPendingOffer() {
    if (ui.offerTimer) clearTimeout(ui.offerTimer);
    ui.offerTimer = 0;
    ui.offerPending = -1;
  }

  function maybeOfferPropagation(k) {
    if (ui.dismissed.has(k) || !state.project || tapIn.phase) return;
    const s = sections()[k];
    if (!s || eventsInSection(state.project, s).length) return;
    if (!candidatesFor(k).length) return;
    openPropagation(k);
  }

  function openPropagation(k, { manual = false } = {}) {
    const s = sections();
    if (!s[k] || !state.loop) return;
    const candidates = candidatesFor(k, { manual });
    if (!candidates.length) { toast('No other section holds anything to copy yet', 'info'); return; }
    const empty = eventsInSection(state.project, s[k]).length === 0;
    const sug = suggestSource(s, k, { project: state.project });
    // The bar covers the half of the view the user is not working in.
    const side = ui.mode === 'sections' && k === ui.vi + 1 ? 'left' : 'right';
    prop.show({ toIndex: k, sections: s, candidates, suggestion: sug, activeVoice: state.loop.activeVoice, empty, side });
    prop.manual = manual;
  }

  function dismissPropagation(k) {
    if (k >= 0) ui.dismissed.add(k);
    prop.hide();
  }

  function applyChoice({ toIndex, mode, from, activeOnly }) {
    const s = sections();
    if (mode === 'blank' || !s[toIndex]) { dismissPropagation(toIndex); setStatus(`${s[toIndex]?.label ?? 'Section'} starts blank`); return; }
    if (!s[from]) { toast('Choose a section to copy from', 'warn'); return; }
    const L = loop();
    const voices = activeOnly ? L.activeVoice : 'all';
    let r;
    try {
      r = propagate({ project: state.project, song: state.song, grid: state.grid, clips: state.clipJsons, fromIndex: from, toIndex, mode, voices, pointers: L.pointers });
    } catch (e) {
      console.warn('propagate failed:', e);
      toast(`Copy failed: ${e.message}`, 'error');
      return;
    }
    const label = mode === 'exact' ? 'copy exactly' : 'copy rhythm';
    state.edit(label, (project, lp) => {
      applyPropagation(project, state.song, { toIndex, voices, events: r.events });
      if (mode === 'rhythm') {
        for (const [id, i] of Object.entries(r.pointers)) lp.setPointer(id, i);
        // R repeats the last syllable the copy placed, as if it had been typed.
        const last = lastPlacedByClip(r.events, clipIdOf);
        for (const [id, sid] of Object.entries(last)) {
          if (typeof lp.setLastUsed === 'function') lp.setLastUsed(id, sid);
          else if (id in lp.lastUsed) lp.lastUsed[id] = sid;
        }
      }
    });
    for (const w of r.warnings) toast(w, 'warn', 5000);
    dismissPropagation(toIndex);
    revalidateSelection();
    view?.invalidateStatic();
    setStatus(`${mode === 'exact' ? 'Copied exactly' : 'Copied the rhythm of'} ${s[from].label} into ${s[toIndex].label}: ${r.events.length} event${r.events.length === 1 ? '' : 's'}${activeOnly ? ` (voice ${voices})` : ''}`);
    touch('readout', 'tray', 'inspector', 'lanes');
  }

  // ---- beat zoom numeric field ----------------------------------------------------------------

  function periodMsAt(k, negative) {
    const g = state.grid;
    return g ? g.periodAt(negative ? k - 1 : k) * 1000 : NaN;
  }

  function clearOffsetMessage() {
    offsetErr.textContent = '';
    offsetErr.classList.remove('note');
    offsetInput.classList.remove('bad');
    ui.offsetAt = null;
  }

  function applyOffset() {
    const text = offsetInput.value.trim();
    if (!text) { clearOffsetMessage(); return; }
    const negative = /^[\s]*[-−–]/.test(text);
    const r = parseOffset(text, { periodMs: periodMsAt(ui.zoomK, negative) });
    const tgt = r.error ? r : offsetTarget(ui.zoomK, r.beats, endPos());
    if (tgt.error) {
      offsetErr.textContent = tgt.error;
      offsetErr.classList.remove('note');
      offsetInput.classList.add('bad');
      ui.offsetAt = loop()?.cursor ?? null;
      return;
    }
    clearOffsetMessage();
    doAct('setCursor', tgt.pos);
    if (tgt.clamped) {
      // Kept inside the song: say so until the cursor moves another way.
      offsetErr.textContent = tgt.clamped === 'start' ? 'kept at the song start (beat 0)' : `kept at the song end (${formatPosition(tgt.pos)})`;
      offsetErr.classList.add('note');
      ui.offsetAt = loop()?.cursor ?? null;
    }
    offsetInput.blur();
  }

  // ---- pointer -------------------------------------------------------------------------------

  function freePos(time) {
    const sr = sampleRate();
    return canonicalPos(state.grid.posAt(Math.round(time * sr) / sr));
  }

  /** Seconds a plan entry is drawn over. */
  const boxOf = (e) => ({ pos: e.pos, tA: e.anchorTime, t0: e.audioStart, t1: e.soundEnd });

  /** The block a dragged chunk would join if dropped now: the one under it. */
  function dropTarget(g, p) {
    const by = state.grid.timeAt(g.newPos) - g.tAnchor;
    const x0 = view.timeToX(g.pieces[0].t0 + by), x1 = view.timeToX(g.pieces[g.pieces.length - 1].t1 + by);
    let best = null, most = 0;
    for (const b of blocks.list()) {
      if (b.kind !== 'place' || b.ref.voice !== g.newVoice || b.ref.missing || g.keys.has(b.ref.key)) continue;
      const over = Math.min(x1, b.x1) - Math.max(x0, b.x0);
      if (over <= 0) continue;
      const share = p.x >= b.x0 && p.x < b.x1 ? 1 : over / Math.min(x1 - x0, b.x1 - b.x0);
      if (share >= 0.4 && share > most) { most = share; best = b; }
    }
    return best && { voice: best.ref.voice, pos: best.ref.pos, syllable: best.ref.syllableId, label: labelOf(best.ref.syllableId), side: (x0 + x1) / 2 < (best.x0 + best.x1) / 2 ? 'before' : 'after', x0: best.x0, x1: best.x1, y0: best.y0, y1: best.y1 };
  }

  /** At the right edge of a block wide enough to have one: drags its length. */
  const onSeam = (hit, x) => !!hit.ref.joinedPrev && hit.x1 - hit.x0 > 2 * EDGE_PX && x < hit.x0 + EDGE_PX;
  const onEdge = (hit, x) => hit.x1 - hit.x0 > 3 * EDGE_PX && x > hit.x1 - EDGE_PX;

  function onDown(p) {
    if (p.button !== 0 || !state.isOpen || !state.loop) return false;
    hideTip();
    if (p.area === 'header') {
      const c = p.chip;
      if (c) { goToSection(c.index); ui.chipPress = true; seekIfPlaying(); }
      return true;
    }
    if (p.area === 'lane') {
      const hit = blocks.hit(p.x, p.y);
      if (hit) {
        select(hit);
        const ref = hit.ref;
        const isPlace = hit.kind === 'place';
        const tAnchor = state.grid.timeAt(ref.pos);
        ui.drag = {
          kind: hit.kind, key: isPlace ? ref.key : null, voice: ref.voice, pos: ref.pos,
          tAnchor, tStart: view.xToTime(hit.x0), tEnd: view.xToTime(hit.x1),
          grab: p.pos - ref.pos, startTime: p.time, x0: p.x, y0: p.y, newPos: ref.pos, newVoice: ref.voice, moved: false,
          color: isPlace ? colorOf(ref.clipId) : ui.colors.muted,
          resize: isPlace && onEdge(hit, p.x),
          keys: new Set(isPlace ? [ref.key] : []), pieces: [isPlace ? boxOf(ref) : { pos: ref.pos, tA: tAnchor, t0: view.xToTime(hit.x0), t1: view.xToTime(hit.x1) }],
        };
        if (isPlace && (ref.joined || ref.joinedPrev)) {
          const chain = chainOf(state.project, findEvent(state.project, ref.voice, ref.pos)).map((e) => entryOf(e));
          const i = chain.findIndex((e) => e.pos === ref.pos);
          const k = onSeam(hit, p.x) ? i : ui.drag.resize && ref.joined ? i + 1 : -1;
          if (k > 0) {
            // A seam: it moves between its two chunks, the other seams stay.
            const [a, b] = [chain[k - 1], chain[k]];
            select({ type: 'place', voice: b.voice, pos: b.pos });
            Object.assign(ui.drag, {
              seam: true, resize: false, pos: b.pos, newPos: b.pos, key: b.key, keys: new Set([a.key, b.key]), grab: p.pos - b.pos,
              tAnchor: b.anchorTime, tStart: b.audioStart, tEnd: b.soundEnd, prevStart: a.audioStart, prevAnchor: a.anchorTime,
              last: k === chain.length - 1, range: seamRange(state.project, findEvent(state.project, b.voice, b.pos)),
            });
          } else if (p.shiftKey) ui.drag.alone = true;
          else { ui.drag.keys = new Set(chain.map((e) => e.key)); ui.drag.pieces = chain.map(boxOf); }
        }
        return true;
      }
    }
    if (p.altKey && Number.isFinite(p.pos)) {
      ui.free = true;
      select(null);
      if (p.area === 'lane' && p.lane != null && p.lane !== loop().activeVoice) doAct('setVoice', p.lane);
      doAct('setCursor', freePos(p.time));
      return true;
    }
    // One click on a beat line moves the cursor there (onUp); a second one zooms in.
    if (ui.mode !== 'beat' && p.area === 'wave') {
      const b = p.beat, last = ui.beatClick;
      const now = performance.now();
      ui.beatClick = b ? { index: b.index, at: now } : null;
      if (b && last?.index === b.index && now - last.at < 400) { ui.beatClick = null; select(null); zoomBeat(b.index); return true; }
    }
    // Claimed: a click sets the cursor on release (no panning on the primary button).
    return true;
  }

  function onMove(p) {
    if (p.dragging) {
      const g = ui.drag;
      if (g) {
        // Vertical moves count too: a drag straight down changes the voice.
        if (!g.moved && Math.max(Math.abs(p.x - g.x0), Math.abs(p.y - g.y0)) < 4) return;
        g.moved = true;
        if (g.resize) {
          const end = p.altKey ? freePos(p.time) : snapTo(p.pos, snapUnit());
          g.newLen = Math.max(1 / 64, canonicalPos(end - g.pos));
          view.invalidate();
          return;
        }
        g.newPos = p.altKey
          ? freePos(g.tAnchor + (p.time - g.startTime))
          : snapTo(p.pos - g.grab, snapUnit());
        if (g.seam) { g.newPos = canonicalPos(clamp(g.newPos, g.range.min, g.range.max)); view.invalidate(); return; }
        g.newVoice = p.area === 'lane' && p.lane != null ? p.lane : g.newVoice;
        g.join = g.kind === 'place' && !p.altKey ? dropTarget(g, p) : null;
        view.invalidate();
        return;
      }
      if (ui.free && Number.isFinite(p.time)) doAct('setCursor', freePos(p.time));
      return;
    }
    if (p.area === 'lane') {
      const hit = blocks.hit(p.x, p.y);
      showTip(hit, p);
      view.setCursorStyle(!hit ? 'crosshair' : hit.kind === 'place' && (onSeam(hit, p.x) || onEdge(hit, p.x)) ? 'ew-resize' : 'grab');
    } else {
      hideTip();
      view.setCursorStyle(p.area === 'header' && p.chip ? 'pointer' : 'crosshair');
    }
  }

  function onUp(p) {
    const g = ui.drag;
    if (g) {
      ui.drag = null;
      if (g.moved && g.resize) {
        if (!p.cancelled) {
          editSelected('note length', (e) => { delete e.hold; e.len = g.newLen; });
          setStatus(`Length ${formatPosition(g.newLen)}`);
          const now = selectedEvent();
          if (now) { try { state.services.transport?.audition?.(now); } catch { /* sound is optional */ } }
        }
      } else if (g.moved && g.seam) {
        if (!p.cancelled && g.newPos !== g.pos) {
          editChain('move seam', (e, project) => moveSeam(project, e, g.newPos));
          setStatus(`Seam at ${formatPosition(g.newPos)}`);
        }
      } else if (g.moved && !p.cancelled) {
        if (g.join) joinSelected(g.join, g.join.side, !!g.alone);
        else moveSelected(g.newPos, g.newVoice, 'move', !!g.alone);
      }
      else if (!p.cancelled) {
        // A clicked block takes the cursor, so Space plays from it and Enter replaces it.
        if (g.voice !== loop().activeVoice) doAct('setVoice', g.voice);
        // Near its front edge the cursor goes to the syllable's beat, further in to the exact spot (for Q and W).
        const inside = g.kind === 'place' && Number.isFinite(p.time) && p.x > view.timeToX(g.tAnchor) + 6;
        doAct('setCursor', inside ? freePos(p.time) : g.pos);
      }
      view.invalidate();
      return;
    }
    if (ui.chipPress) { ui.chipPress = false; return; }
    if (ui.free) { ui.free = false; seekIfPlaying(); return; }
    if (!p.click || !p.claimed || !Number.isFinite(p.pos)) return;
    select(null);
    if (p.area === 'lane' && p.lane != null && p.lane !== loop().activeVoice) doAct('setVoice', p.lane);
    const pos = ui.mode === 'beat' && p.sub ? p.sub.pos : p.area === 'wave' && p.beat ? p.beat.index : snapTo(p.pos, snapUnit());
    doAct('setCursor', canonicalPos(pos));
    if (tapIn.phase) tapIn.render(); else seekIfPlaying();
  }

  function onWheel(p, e) {
    if (ui.mode !== 'beat' || e.ctrlKey) return false;
    // One subdivision step per wheel notch; trackpads send many small deltas.
    const now = performance.now();
    if (now - ui.wheelAt > 300) ui.wheelAcc = 0;
    ui.wheelAt = now;
    ui.wheelAcc += e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
    if (Math.abs(ui.wheelAcc) < 40) return true;
    const dir = ui.wheelAcc < 0 ? +1 : -1;
    ui.wheelAcc = 0;
    setSub(nextSubdivision(ui.sub, dir));
    return true;
  }

  function showTip(hit, p) {
    if (!hit) { hideTip(); return; }
    const ref = hit.ref;
    const key = hit.kind === 'place' ? ref.key : `rest@${ref.voice}@${ref.pos}`;
    if (key !== ui.hoverKey) {
      ui.hoverKey = key;
      if (hit.kind === 'place') {
        const badge = capBadge(cappedOf(ref));
        const ws = warningList(badge, ref.warnings);
        const ticks = ref.pitch?.transposeSt ? ` (ticks ${tickTag(ref.pitch.transposeSt)})` : '';
        const pitch = ref.pitch && !ref.pitch.skipped ? ` · ${ref.pitch.shift >= 0 ? '+' : '−'}${Math.abs(ref.pitch.shift).toFixed(1)} st${ticks}` : '';
        fill(tip,
          h('div.tip-head', null, h('strong', null, labelOf(ref.syllableId)), h('span.muted', null, ` ${ref.syllableId} · voice ${ref.voice}`)),
          h('div.num', null, `${formatPosition(ref.pos)}${pitch}${ref.missing ? '' : ` · ${ref.lengthMode} ${ref.stretch.toFixed(2)}×`}${ref.holdEnd != null && !ref.missing ? ' · held (H)' : ''}`),
          ws.length ? h('ul.tip-warn', null, ws.map((w) => h('li', null, w))) : null);
        tip.classList.toggle('has-warn', ws.length > 0);
      } else {
        fill(tip, h('div.tip-head', null, h('strong', null, ref.hard ? 'Hard rest' : 'Rest'), h('span.muted', null, ` voice ${ref.voice}`)), h('div.num', null, formatPosition(ref.pos)));
        tip.classList.remove('has-warn');
      }
    }
    tip.hidden = false;
    const W = tlHost.clientWidth;
    const tw = tip.offsetWidth || 200;
    tip.style.left = `${Math.min(W - tw - 6, Math.max(6, p.x + 14))}px`;
    tip.style.top = `${Math.max(4, hit.y0 - (tip.offsetHeight || 40) - 6)}px`;
  }
  function hideTip() {
    if (tip.hidden) return;
    tip.hidden = true;
    ui.hoverKey = null;
  }

  // ---- DOM updates ------------------------------------------------------------------------------

  function updateReadouts() {
    const L = loop();
    const g = state.grid;
    const s = sections();
    cursorText.textContent = formatPosition(L.cursor);
    const bar = g.barAt(L.cursor);
    cursorBar.textContent = `bar ${bar.number}.${Math.max(1, Math.floor(L.cursor - bar.startPos + 1e-9) + 1)}`;
    cursorTime.textContent = fmtTime(g.timeAt(L.cursor));
    const k = cursorSection();
    secLabel.textContent = s[k]?.label ?? '—';
    secLabel.title = s.length ? `Section ${k + 1} of ${s.length}` : '';
    snapSel.value = String(state.project.defaults.snap);
    unitSel.value = L.unit;
    if (document.activeElement !== voiceInput) voiceInput.value = String(L.activeVoice);
    // Clip chips: rebuilt only when the clip list changes.
    const key = L.clipIds.join(',');
    if (clipsBox.dataset.key !== key) {
      clipsBox.dataset.key = key;
      fill(clipsBox, L.clipIds.map((id) => {
        const b = h('button.clip-chip', { type: 'button', dataset: { clip: id }, title: `Make ${id} the active clip`, onclick: () => switchToClip(id) },
          h('span.swatch'), id);
        b.style.setProperty('--clip-color', `var(${clipColorVar(ui.clipIndex.get(id) ?? 0)})`);
        b.addEventListener('mousedown', (e) => e.preventDefault());
        return b;
      }));
    }
    for (const b of clipsBox.children) b.classList.toggle('active', b.dataset.clip === L.activeClip);
  }

  function updateStrip() {
    const L = loop();
    if (ui.mode === 'beat') {
      const g = state.grid;
      const k = ui.zoomK;
      const bar = g.barAt(k);
      zoomBeatText.textContent = `${formatPosition(k)} (bar ${bar.number}.${Math.floor(k - bar.startPos + 1e-9) + 1})`;
      subText.textContent = `1/${ui.sub}`;
      const off = canonicalPos(L.cursor - k);
      const r = formatReadout(off, periodMsAt(k, off < 0));
      readFrac.textContent = r.fraction;
      readBeats.textContent = `${r.beats} beats`;
      readMs.textContent = r.ms;
      subLess.disabled = ui.sub <= 2;
    } else {
      const s = sections();
      const k = cursorSection();
      const n = s.map((x) => eventsInSection(state.project, x).filter((e) => e.type === 'place').length);
      const sig = `${k}|${s.map((x, i) => `${x.label},${x.start_beat},${x.end_beat},${n[i]}`).join('|')}`;
      if (sig === secStrip.dataset.sig) return;
      secStrip.dataset.sig = sig;
      fill(secStrip, s.map((x, i) => {
        const b = h('button.strip-sec', { type: 'button', class: `strip-sec${i === k ? ' active' : ''}${n[i] ? ' has' : ''}`, title: `Section ${x.label}, ${fmtTime(state.grid.timeAt(x.start_beat))}${n[i] ? `, ${n[i]} syllables` : ''}`, onclick: () => { goToSection(i); seekIfPlaying(); } }, x.label);
        b.style.flexGrow = String(Math.max(1, x.end_beat - x.start_beat));
        return b;
      }));
    }
  }

  function updateButtons() {
    const L = loop();
    undoBtn.disabled = !L.canUndo;
    redoBtn.disabled = !L.canRedo;
    tripBtn.classList.toggle('active', !!L.triplet);
    // Step options plus the current step when [ / ] went past the list.
    const cur = L.step;
    const opts = stepOptions.map((o) => o.beats);
    if (!opts.some((b) => Math.abs(b - cur) < 1e-12)) opts.push(cur);
    opts.sort((a, b) => b - a);
    const sig = opts.join(',');
    if (stepSel.dataset.sig !== sig) {
      stepSel.dataset.sig = sig;
      fill(stepSel, opts.map((b) => h('option', { value: String(b) }, stepLabel(b))));
    }
    if (document.activeElement !== stepSel) stepSel.value = String(opts.find((b) => Math.abs(b - cur) < 1e-12));
    tripBtn.title = `Triplets: the step becomes 2/3 of itself (T) · now ${stepLabel(L.step, L.triplet)}`;
    statusLine.textContent = ui.status;
    const s = sections();
    prevBtn.disabled = cursorSection() <= 0 && ui.mode === 'sections';
    nextBtn.disabled = cursorSection() >= s.length - 1 && ui.mode === 'sections';
    melodyBtn.classList.toggle('active', ui.overlay);
    // Spec "Pitch": detected notes are the rough source and must read that way.
    const msrc = melodySource(state);
    const mtext = MELODY_BUTTON[msrc];
    if (melodyBtn.textContent !== mtext) melodyBtn.textContent = mtext;
    melodyBtn.dataset.source = msrc;
    melodyBtn.title = `Show the melody notes over the waveform (read-only). ${MELODY_TITLE[msrc]}`;
    const tr = state.services.transport;
    playBtn.disabled = !tr;
    ctxBtn.disabled = !tr;
    playBtn.classList.toggle('playing', !!tr?.playing);
    playBtn.firstChild.textContent = tr?.playing ? 'Stop ' : 'Play ';
  }

  function updateInspector() {
    revalidateSelection();
    const ev = selectedEvent();
    inspector.update(state, ui.sel, ev, ev ? entryOf(ev) : null);
  }

  function setOverlay(on) {
    ui.overlay = !!on;
    refreshNotes();
    touch('buttons');
  }
  function refreshNotes() {
    if (!view) return;
    if (!ui.overlay) { view.setNotes(null); return; }
    // As the plan reads them: no notes unless the source is "detected" or a loaded MIDI.
    const notes = resolveMelodyNotes({ project: state.project, song: state.song, midiNotes: state.melodyNotes });
    view.setNotes(notes);
  }

  // ---- playback -------------------------------------------------------------------------------

  function playVisible() {
    const tr = state.services.transport;
    if (!tr || !state.grid) return;
    if (tr.playing) { tr.stop(); return; }
    const s = sections();
    let from, to;
    if (ui.mode === 'sections' && s.length) {
      from = state.grid.timeAt(s[ui.vi].start_beat);
      to = state.grid.timeAt(s[Math.min(s.length - 1, ui.vi + 1)].end_beat);
    } else {
      from = Math.max(0, view.t0);
      to = view.t1;
    }
    try { tr.play({ from, to }); } catch (e) { console.warn('play failed:', e); }
  }

  /** Space: play from the cursor to the end of the song, or stop. The cursor stays put. */
  function playCursor() {
    const tr = state.services.transport;
    if (!tr || !state.grid || !state.loop) return;
    if (tr.playing) { tr.stop(); return; }
    playFromCursor(tr);
  }

  function playFromCursor(tr) {
    try { tr.play({ from: Math.max(0, state.grid.timeAt(state.loop.cursor)) }); } catch (e) { console.warn('play failed:', e); }
  }

  /** Ctrl+Space: play from the beginning of the song, also when already playing. */
  function playFromStart() {
    try { state.services.transport?.play({ from: 0 }); } catch (e) { console.warn('play failed:', e); }
  }

  /** A new cursor picked with the mouse while playing: playback jumps there. */
  function seekIfPlaying() {
    const tr = state.services.transport;
    if (tr?.playing) playFromCursor(tr);
  }

  function playContext() {
    const tr = state.services.transport;
    if (!tr || !state.loop) return;
    try { tr.playContext(state.loop.cursor); } catch (e) { console.warn('play failed:', e); }
  }

  function onTransportState(e) {
    const playing = !!e?.detail?.playing;
    const tr = state.services.transport;
    if (view) {
      if (playing && tr) { view.setPlayheadSource(() => (tr.playing ? tr.position() : null)); view.setFollow(tapIn.recording ? 'center' : ui.mode === 'beat' ? null : 'page'); } else { view.setPlayheadSource(null); view.setPlayhead(null); view.setFollow(null); }
    }
    touch('buttons');
  }

  // ---- keyboard -------------------------------------------------------------------------------

  function onKey(e) {
    if (!state.isOpen || !state.loop) return false;
    const t0 = performance.now();
    const handled = key(e);
    if (handled) {
      perf.keyAt = e.timeStamp || t0;
      perf.keyCode = e.code;
      perf.keys++;
      perf.handlerMs.push(performance.now() - t0);
      if (perf.handlerMs.length > LATENCY_LOG) perf.handlerMs.splice(0, perf.handlerMs.length - LATENCY_LOG);
      // The cursor layer always redraws, so the frame that answers the key is measured.
      view?.invalidateDynamic();
    }
    return handled;
  }

  /** Window capture, ahead of the shell: see pointerSelect. */
  function onSelectKey(e) {
    const t = e.target;
    if (!pointerSelect || t !== pointerSelect || document.activeElement !== t) return;
    if (e.key === 'Tab' || e.altKey || e.ctrlKey || e.metaKey || e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt') return;
    pointerSelect = null;
    t.blur();
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (document.querySelector('.modal-backdrop') || (app?.current && app.current.onKey !== onKey)) return;
    // The key still targets the select, so the shell would ignore it: route
    // it here and keep its default (a value change) off the now-blurred select.
    e.preventDefault();
    e.stopImmediatePropagation();
    onKey(e);
  }

  function key(e) {
    if (tapIn.onKey(e)) return true;
    const ctrl = e.ctrlKey || e.metaKey, shift = e.shiftKey, alt = e.altKey;
    const c = e.code;
    const plain = !ctrl && !alt;
    // By character, so every keyboard layout and the numpad work; = is the unshifted +.
    if (plain && (e.key === '+' || e.key === '=' || c === 'NumpadAdd')) { changeNote(+1); return true; }
    if (plain && (e.key === '-' || c === 'NumpadSubtract')) { changeNote(-1); return true; }
    switch (c) {
      case 'Space':
        if (ctrl && !alt && !shift) { if (!e.repeat) playFromStart(); return true; }
        if (!plain) return false; if (!e.repeat) { if (shift) playVisible(); else playCursor(); } return true;
      case 'KeyR': if (!plain) return false; doAct('repeat', { opposite: shift }); return true;
      case 'KeyX':
        if (alt) return false;
        if (ctrl && shift) { doAct('fullStop'); return true; }
        if (ctrl) return false;
        doAct('rest', { hard: shift });
        return true;
      case 'KeyH': if (!plain) return false; doAct('hold'); return true;
      case 'KeyQ': if (!plain) return false; if (!e.repeat) cutAtPlayhead('start'); return true;
      case 'KeyW': if (!plain) return false; if (!e.repeat) cutAtPlayhead('end'); return true;
      case 'KeyS': if (!plain) return false; doAct('skip'); return true;
      case 'KeyJ': if (!plain) return false; if (!e.repeat) toggleJoin(); return true;
      case 'KeyK': if (!plain) return false; if (!e.repeat) splitSelected(); return true;
      case 'KeyZ':
        if (alt) return false;
        if (!ctrl) return false;
        doAct(shift ? 'redo' : 'undo');
        afterUndo();
        return true;
      case 'KeyA': if (!plain) return false; if (!e.repeat) openTap(); return true;
      case 'KeyY': if (!ctrl || alt) return false; doAct('redo'); afterUndo(); return true;
      case 'Backspace': if (!plain) return false; doAct('undo'); afterUndo(); return true;
      case 'BracketLeft': if (!plain) return false; doAct('halveStep'); return true;
      case 'BracketRight': if (!plain) return false; doAct('doubleStep'); return true;
      case 'KeyT': if (!plain) return false; if (!e.repeat) doAct('toggleTriplet'); return true;
      case 'Tab': if (ctrl || alt) return false; if (!e.repeat) doAct('switchClip', shift ? -1 : 1); return true;
      case 'KeyP': if (!plain) return false; if (!e.repeat) playContext(); return true;
      case 'Enter': case 'NumpadEnter': if (!plain) return false; doAct('placeNext', { opposite: shift }); return true;
      case 'Escape':
        if (leaveBeatZoom()) return true;
        if (ui.sel) { select(null); return true; }
        if (prop.visible) { dismissPropagation(prop.toIndex); return true; }
        return false;
      case 'ArrowLeft': case 'ArrowRight': {
        if (ctrl || alt) return false;
        const dir = c === 'ArrowRight' ? 1 : -1;
        if (ui.sel) { nudgeSelected(dir, shift); return true; }
        const unit = ui.mode === 'beat' ? 1 / ui.sub : loop().effectiveStep;
        doAct('setCursor', addBeats(loop().cursor, dir * unit));
        return true;
      }
      case 'Delete': if (!plain) return false; if (ui.sel) deleteSelected(); return true;
      case 'ArrowUp': case 'ArrowDown':
        // Alt+↑ / Alt+↓: semitone tick on the selected placement(s);
        // Alt+Shift+↑ / ↓: on the selected placement's syllable default.
        // Plain ↑ / ↓: the start / end of the syllable at the playhead.
        if (plain && !shift) { jumpSyllable(c === 'ArrowUp' ? -1 : 1); return true; }
        if (!alt || ctrl) return false;
        if (!ui.sel) return false;
        if (shift) tickSyllableDefault(c === 'ArrowUp' ? 1 : -1);
        else tickSelected(c === 'ArrowUp' ? 1 : -1);
        return true;
      case 'PageDown': if (ctrl || alt) return false; pageBy(+1); return true;
      case 'PageUp': if (ctrl || alt) return false; pageBy(-1); return true;
      default: break;
    }
    const m = /^(?:Digit|Numpad)([1-9])$/.exec(c);
    if (m && !ctrl) {
      if (e.repeat) return true;
      doAct('setVoice', Number(m[1]) + (alt ? 9 : 0));
      return true;
    }
    return false;
  }

  /** Undo/redo can drop the selected event or bring the cursor back across sections. */
  function afterUndo() {
    revalidateSelection();
    view?.invalidateStatic();
  }

  // ---- state subscriptions --------------------------------------------------------------------

  function onEvents(change) {
    // Follow the selected placement through the change (a move, its undo or
    // redo) before checking it still exists: position alone is not identity.
    const next = followSelection(ui.sel, change);
    if (next !== ui.sel) { ui.sel = next; dirty.inspector = true; dirty.tray = true; }
    revalidateSelection();
    view?.invalidateStatic();
    // Placing into an offered section means Blank.
    if (prop.visible && !prop.manual) {
      const s = sections()[prop.toIndex];
      if (s && eventsInSection(state.project, s).length) dismissPropagation(prop.toIndex);
    }
    updateLanes();
    tapIn.onEvents();
    touch('inspector', 'buttons', 'strip');
  }

  function onSong() {
    if (!view || !state.grid) return;
    view.setGrid(state.grid);
    view.setSections(sections());
    refreshNotes();
    ui.vi = clamp(ui.vi, 0, maxVi());
    if (ui.mode === 'sections') showPair(false, true);
    view.setCursor(loop()?.cursor);
    view.invalidate();
    touch('readout', 'strip', 'inspector', 'buttons', 'tray');
  }

  function onClips() {
    ui.unit = state.project.defaults.unit;
    indexClips();
    tray.render(state, clipColorVar);
    inspector.setSyllables(state.clips);
    clipsBox.dataset.key = '';
    revalidateSelection();
    tapIn.render();
    view?.invalidateStatic();
    touch('readout', 'tray', 'inspector', 'lanes', 'buttons');
  }

  function syncAll() {
    readColors();
    indexClips();
    ui.unit = state.project.defaults.unit;
    view.setAudio(peaksFor(state.songBuffer), state.song.duration_s || state.songBuffer?.duration);
    view.setGrid(state.grid);
    view.setSections(sections());
    refreshNotes();
    tray.render(state, clipColorVar);
    inspector.setSyllables(state.clips);
    clipsBox.dataset.key = '';
    revalidateSelection();
    ui.lanesSig = '';
    updateLanes();
    const L = loop();
    view.setCursor(L.cursor);
    // Opening (or coming back to) the editor shows the cursor's section pair:
    // the one recorded in state.view when it holds the cursor, else the
    // cursor's section as the first of the two.
    const k = cursorSection();
    const want = Number.isInteger(state.view?.section) ? state.view.section : 0;
    ui.vi = clamp(k >= want && k <= want + 1 ? want : k, 0, maxVi());
    ui.lastSec = k;
    if (ui.mode === 'beat') zoomBeat(ui.zoomK, { animate: false, moveCursor: false });
    else showPair(false, true);
    const tr = state.services.transport;
    onTransportState({ detail: { playing: !!tr?.playing } });
    touch('readout', 'strip', 'tray', 'inspector', 'buttons', 'lanes');
  }

  // ---- screen contract ------------------------------------------------------------------------

  return {
    el,
    title: 'Editor',
    mount(opts = {}) {
      if (!state.isOpen) return;
      if (!view) createView();
      live?.dispose();
      live = new Disposer();
      live.add(state.subscribe('events', (change) => onEvents(change)));
      live.add(state.subscribe('session', () => afterSession(ui.explicit)));
      live.add(state.subscribe('song', () => onSong()));
      live.add(state.subscribe('clips', () => onClips()));
      live.add(state.subscribe('project', () => { if (ui.unit !== state.project.defaults.unit) onClips(); refreshNotes(); view?.invalidateStatic(); touch('inspector', 'buttons', 'readout'); }));
      live.on(window, 'keydown', (e) => onSelectKey(e), true);
      const tr = state.services.transport;
      if (tr?.addEventListener) live.on(tr, 'state', (e) => onTransportState(e));
      const rn = state.services.renderer;
      if (rn?.addEventListener) live.on(rn, 'rendered', () => scheduleFitCount());
      // Warm the AudioContext on the first gesture in the editor (pointer or
      // key, capture phase, ahead of the key's own handler), so the first
      // audition does not pay for building it. A page the user already
      // interacted with (sticky activation: the Editor tab was clicked) may
      // start it right away, off the mount's own task.
      if (!ui.warmed) {
        const warm = () => warmAudio();
        live.on(el, 'pointerdown', warm, true);
        live.on(window, 'keydown', warm, true);
        if (typeof navigator !== 'undefined' && navigator.userActivation?.hasBeenActive) {
          const id = setTimeout(warm, 0);
          live.add(() => clearTimeout(id));
        }
      }
      syncAll();
      scheduleFitCount();
      if (opts.tap) openTap();
      // An offer still waiting out its dwell when the editor was left resumes
      // if the cursor is still in that section (syncAll keeps ui.lastSec, so
      // afterSession would not offer it again on its own).
      const resume = ui.resumeOffer;
      ui.resumeOffer = -1;
      if (resume >= 1 && cursorSection() === resume && !(prop.visible && prop.toIndex === resume)) deferOffer(resume);
    },
    unmount() {
      tapIn.close();
      live?.dispose();
      live = null;
      ui.resumeOffer = ui.offerPending;
      cancelPendingOffer();
      if (ui.fitTimer) { clearTimeout(ui.fitTimer); ui.fitTimer = 0; }
      hideTip();
      ui.drag = null;
      ui.free = false;
      view?.setPlayheadSource(null);
    },
    destroy() {
      live?.dispose();
      live = null;
      cancelPendingOffer();
      if (ui.fitTimer) { clearTimeout(ui.fitTimer); ui.fitTimer = 0; }
      hostRO?.disconnect();
      view?.dispose();
      view = null;
      d.dispose();
    },
    onKey,
    /** Debug and e2e handle: what the editor shows and how fast it answered keys. */
    get debug() {
      return {
        view, mode: ui.mode, vi: ui.vi, zoomK: ui.zoomK, sub: ui.sub, selection: ui.sel ? { ...ui.sel } : null,
        lanes: view ? view.layout.lanes.map((l) => ({ id: l.id, y: l.y, h: l.h, active: !!l.lane.active })) : [],
        blocks: blocks.list().map((b) => ({
          kind: b.kind, voice: b.ref.voice, pos: b.ref.pos, key: b.kind === 'place' ? b.ref.key : null,
          syllable: b.kind === 'place' ? b.ref.syllableId : null, x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, warn: b.warn,
          warnings: b.kind === 'place' ? [...(b.ref.warnings || [])] : [],
          holdEnd: b.kind === 'place' ? (b.ref.holdEnd ?? null) : null,
          ticks: b.kind === 'place' ? (b.ref.pitch?.transposeSt ?? 0) : 0,
          joined: !!b.ref.joined, joinedPrev: !!b.ref.joinedPrev,
          cap: b.kind === 'place' ? (capBadge(cappedOf(b.ref)) || null) : null,
        })),
        blockStats: { ...blocks.stats },
        propagation: prop.visible ? { toIndex: prop.toIndex, mode: prop.mode, from: Number(prop.from.value), activeOnly: prop.activeOnly.checked, note: prop.note.textContent, side: prop.el.classList.contains('left') ? 'left' : 'right' } : null,
        pendingOffer: ui.offerPending,
        dismissed: [...ui.dismissed],
        fit: { ...ui.fitCounts, text: fitChip.textContent, state: fitChip.dataset.state || 'none', pendingDrawn: blocks.stats.pending, cappedDrawn: blocks.stats.capped, holdsDrawn: blocks.stats.holds },
        audioWarm: ui.warmed,
        zoomFromVi: ui.zoomFromVi,
        offsetMessage: offsetErr.textContent,
        overlay: ui.overlay,
        status: ui.status,
        tap: { phase: tapIn.phase, taps: tapIn.taps.length },
        perf: {
          keys: perf.keys,
          frames: perf.frames,
          handlerMs: perf.handlerMs.slice(),
          latencyMs: Array.from(perf.latency.subarray(0, Math.min(perf.nLat, LATENCY_LOG))),
        },
        resetPerf() { perf.handlerMs.length = 0; perf.nLat = 0; perf.keys = 0; perf.frames = 0; perf.keyAt = 0; },
        zoomBeat: (k) => zoomBeat(k),
        snapTo,
      };
    },
  };
}
