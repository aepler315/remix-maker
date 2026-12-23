// Mix screen (spec "Playback, mix and export", the Melody sources of "Pitch",
// milestones 6 and 7): transport, the bed, levels, the melody source with the
// four MIDI alignment controls, and export.
//
// The timeline shows the bed being heard (song or loaded instrumental) on the
// song's grid, the melody notes Melody mode will read (previewed live as the
// alignment controls move), a lane with the vocal line, and for a MIDI source
// a lane with the per-section fit. Sound is optional: without the transport
// or the fit engine the screen still edits everything and only loses audio.
//
// Writes go through AppState only: setMix/setBed for the mix, setMidi/
// setMelody/setDefaults for the melody, act('setCursor') for the cursor.
// Melody controls commit on change (click, Enter, slider release) because
// each commit rebuilds the render plan; slider drags preview locally.
import { h, fill, Disposer, toast, loadCss, rafThrottle, fmtTime, fileDrop, downloadBlob } from '../dom.js';
import { TimelineView } from '../canvas/timeline.js';
import { peaksOf } from '../canvas/peaks.js';
import { parseMidi, midiMelody, midiFitReport } from '../../analysis/midi.js';
import { detectedMelody, noteConfidence } from '../../core/melody.js';
import { parseOffset, formatReadout } from '../../core/positions.js';
import { midiName, chordPcs, nameToPc, mod12 } from '../../core/music.js';
import { decodeFile, sumBuffers } from '../../audio/decode.js';
import { safeFileName, uniqueName } from '../../store/projectStore.js';

// At import, so the shell's cssReady() covers it before the first mount; the
// guard lets node:test import the pure helpers below.
if (typeof document !== 'undefined') loadCss(new URL('./mix.css', import.meta.url));

// The exporter is optional like every service: a failed import disables export only.
const exporterP = import('../../audio/exporter.js').catch((e) => { console.warn('exporter unavailable:', e.message); return null; });

const AUDIO_ACCEPT = '.wav,.flac,.mp3,.ogg,.oga,.opus,.m4a,.mp4,.aac,.webm,.aif,.aiff,audio/*';
const MIDI_ACCEPT = '.mid,.midi,.smf,.rmi,.kar,audio/midi,audio/x-midi';
const GAIN_MIN = -24, GAIN_MAX = 12, DUCK_MAX = 12;
const CHORD_PICKS = [['highest', 'Highest', 'When notes sound together, the highest is the melody (default)'],
  ['lowest', 'Lowest', 'When notes sound together, the lowest is the melody'],
  ['loudest', 'Loudest', 'When notes sound together, the loudest (highest velocity) is the melody']];
const SCALE_PRESETS = [0.5, 1, 2];
const GM_FAMILIES = ['Piano', 'Chromatic perc.', 'Organ', 'Guitar', 'Bass', 'Strings', 'Ensemble', 'Brass', 'Reed', 'Pipe',
  'Synth lead', 'Synth pad', 'Synth FX', 'Ethnic', 'Percussive', 'Sound FX'];
/** Below this share of note time on chord tones a section reads as chance (about 0.4 on real songs). */
const CHORD_MATCH_FLOOR = 0.4;
const pct = (x) => `${Math.round(x * 100)}%`;
const fmtDb = (db) => (Number.isFinite(db) ? `${db > 0 ? '+' : db < 0 ? '−' : ''}${Math.abs(db).toFixed(1)}` : '−∞');
/** A level for the export card: "+6.0 dB", "0.0 dB"; unsigned for ducking ("3.0 dB"). */
const fmtLevel = (db, signed = true) => (Number.isFinite(+db) ? `${signed ? fmtDb(+db) : Math.abs(+db).toFixed(1)} dB` : '–');

// Song peaks cost one pass over every sample; screens are recreated per
// project, buffers are not, so the cache lives with the buffer.
const peaksCache = new WeakMap();
function peaksFor(buffer) {
  if (!buffer) return null;
  let p = peaksCache.get(buffer);
  if (!p) { p = peaksOf(buffer); peaksCache.set(buffer, p); }
  return p;
}

// ---- pure helpers (exported for tests and the e2e) ---------------------------

const trackCache = new WeakMap();
/**
 * Per-track summary for the track picker: melodic note count (zero-length
 * and General MIDI drum notes excluded, as midiMelody excludes them), range,
 * channels and instrument family.
 * @returns {Array<{index, name, notes, drums, lo, hi, channels, program, family}>}
 */
export function midiTracks(parsed) {
  if (!parsed?.tracks) return [];
  let list = trackCache.get(parsed);
  if (list) return list;
  list = parsed.tracks.map((t) => {
    let notes = 0, drums = 0, lo = Infinity, hi = -Infinity;
    for (const n of t.notes) {
      if (!(n.durTicks > 0)) continue;
      if (n.channel === 9) { drums++; continue; }
      notes++;
      if (n.midi < lo) lo = n.midi;
      if (n.midi > hi) hi = n.midi;
    }
    const family = t.channels?.length === 1 && t.channels[0] === 9 ? 'Drums'
      : Number.isInteger(t.program) ? GM_FAMILIES[t.program >> 3] : null;
    return { index: t.index, name: t.name || null, notes, drums, lo: notes ? lo : null, hi: notes ? hi : null, channels: t.channels || [], program: t.program ?? null, family };
  });
  trackCache.set(parsed, list);
  return list;
}

/** The track a freshly loaded MIDI starts on: the one with the most melodic notes. */
export function bestTrack(parsed) {
  let best = null;
  for (const t of midiTracks(parsed)) if (t.notes > 0 && (!best || t.notes > best.notes)) best = t;
  return best ? best.index : 0;
}

/** Label for a track option: "Track 2 · Lead · 1605 notes · D2–A6 · Guitar". Numbered from 1 like a DAW. */
export function trackLabel(t) {
  if (!t.notes) return `Track ${t.index + 1}${t.name ? ` · ${t.name}` : ''} · no notes${t.drums ? ` (${t.drums} drum notes)` : ''}`;
  return [`Track ${t.index + 1}`, t.name, `${t.notes} notes`, `${midiName(t.lo)}–${midiName(t.hi)}`, t.family,
    t.channels.length > 1 ? `${t.channels.length} channels` : null].filter(Boolean).join(' · ');
}

/** Tempo of a parsed MIDI at its start, in quarter notes per minute (120 when it has none). */
export function midiBpm(parsed) {
  const t = parsed?.tempos?.[0];
  return t && t.tick === 0 && t.usPerQuarter > 0 ? 60e6 / t.usPerQuarter : 120;
}

/**
 * A typed beat-scale ratio: "0.649", "2/3", "77.9/120", "x0.5", "0.5×".
 * @returns {number|null} a positive finite ratio, or null
 */
export function parseRatio(text) {
  const s = String(text ?? '').trim().replace(/^[x×*]\s*/i, '').replace(/\s*[x×]$/i, '');
  const m = /^(\d*\.?\d+)\s*(?:[/:]\s*(\d*\.?\d+))?$/.exec(s);
  if (!m) return null;
  const v = m[2] != null ? parseFloat(m[1]) / parseFloat(m[2]) : parseFloat(m[1]);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** 0.6490833 -> "0.6491", 2 -> "2". */
export function fmtRatio(r) {
  return Number.isFinite(r) ? String(Math.round(r * 10000) / 10000) : '';
}

/**
 * Share of note time sitting on a tone of the chord under it, per section.
 * A MIDI that follows the recording keeps most of its melody on chord tones
 * (0.6–0.85 per section on Hyrule Castle once aligned); a section the MIDI
 * arranges differently drops toward chance (about 0.4). That is how a
 * structural mismatch shows even when the overall length agrees, which
 * midiFitReport's coverage cannot see. O(notes + chords + sections).
 * @param {Array<{start_beat, end_beat, midi}>} notes sorted by start
 * @param {{ sections?: Array, chords?: Array }} song
 * @returns {Float64Array} per section, NaN where no note overlaps a chord
 */
export function chordMatchBySection(notes, song) {
  const secs = song?.sections || [];
  const S = secs.length;
  const on = new Float64Array(S), tot = new Float64Array(S);
  const out = new Float64Array(S).fill(NaN);
  const chords = [];
  for (const c of song?.chords || []) {
    let mask = 0;
    try { for (const pc of chordPcs(nameToPc(c.root), c.quality)) mask |= 1 << pc; } catch { continue; }
    if (c.end_beat > c.start_beat) chords.push({ s: c.start_beat, e: c.end_beat, mask });
  }
  if (!S || !chords.length || !notes?.length) return out;
  chords.sort((a, b) => a.s - b.s);
  const C = chords.length;
  // Chords tile the song, so their ends rise with their starts and the
  // first-candidate pointer only moves forward over notes sorted by start.
  let ci = 0;
  for (const n of notes) {
    const a = n.start_beat, b = n.end_beat;
    if (!(b > a)) continue;
    const bit = 1 << mod12(n.midi);
    while (ci < C && chords[ci].e <= a) ci++;
    for (let k = ci; k < C && chords[k].s < b; k++) {
      let x = Math.max(a, chords[k].s);
      const y = Math.min(b, chords[k].e);
      if (!(y > x)) continue;
      const hit = (chords[k].mask & bit) !== 0;
      for (let si = sectionOf(secs, x); si >= 0 && si < S && x < y; si++) {
        const end = Math.min(y, secs[si].end_beat);
        if (end > x) { tot[si] += end - x; if (hit) on[si] += end - x; }
        x = end;
      }
    }
  }
  for (let i = 0; i < S; i++) if (tot[i] > 0) out[i] = on[i] / tot[i];
  return out;
}

/**
 * Beats in "one bar" for the MIDI offset's −bar / +bar nudges, at offset
 * `off` (song beats). It is the meter of the bar the offset moves through:
 * the bar under the offset for +bar, the bar just before it for −bar. A
 * pickup bar (beats before the first downbeat) or an offset before the song
 * counts as the first full bar, so a 3-beat pickup in a 4/4 song never makes
 * a bar nudge 3 beats (M6). 4 when the grid has no bars.
 * @param {{ bars: () => object[], barAt: (pos: number) => object }|null} grid BeatGrid
 * @param {number} off offset in beats
 * @param {1|-1} [dir] +1 for +bar, −1 for −bar
 * @returns {number}
 */
export function barNudgeBeats(grid, off, dir = 1) {
  const bars = grid?.bars?.();
  if (!bars?.length) return 4;
  const firstFull = bars.find((b) => !b.pickup) || bars[0];
  const x = +off || 0;
  const pos = dir < 0 ? x - 1e-4 : x; // past barAt's 1e-6 snap
  let bar = pos < firstFull.startPos ? firstFull : grid.barAt(pos);
  if (!bar || bar.pickup) bar = firstFull;
  const m = bar.meter;
  return Number.isFinite(m) && m > 0 ? m : 4;
}

function sectionOf(secs, pos) {
  let lo = 0, hi = secs.length - 1;
  if (!secs.length || pos < secs[0].start_beat || pos >= secs[hi].end_beat) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (secs[mid].start_beat <= pos) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * Per-section verdict for the fit strip: midiFitReport's notes and coverage
 * plus the chord match. Every section stays usable; a flag only warns.
 * @returns {Array<{index, label, status: 'ok'|'warn'|'empty', why: string, notes, coverage, match}>}
 */
export function sectionVerdicts(report, match, song) {
  const secs = song?.sections || [];
  const counted = [];
  report.sections.forEach((s, i) => { if (s.notes >= 4 && Number.isFinite(match[i])) counted.push(match[i]); });
  counted.sort((a, b) => a - b);
  const median = counted.length ? counted[counted.length >> 1] : NaN;
  const floor = Number.isFinite(median) ? Math.max(CHORD_MATCH_FLOOR, median - 0.2) : CHORD_MATCH_FLOOR;
  return report.sections.map((s, i) => {
    const sec = secs[i] || {};
    const m = match[i];
    let status = 'ok', why = 'usable';
    if (!s.notes && !(s.coverage > 0)) {
      status = 'empty';
      why = report.midiEndBeat != null && sec.start_beat >= report.midiEndBeat ? 'after the MIDI ends'
        : report.midiStartBeat != null && sec.end_beat <= report.midiStartBeat ? 'before the MIDI starts' : 'no MIDI notes';
    } else if (s.coverage < 0.2) {
      status = 'warn'; why = 'few MIDI notes';
    } else if (s.notes >= 4 && Number.isFinite(m) && m < floor) {
      status = 'warn'; why = 'notes miss the chords: the MIDI may be arranged differently here';
    }
    return { index: i, label: s.label, status, why, notes: s.notes, coverage: s.coverage, match: m };
  });
}

// ---- the screen ---------------------------------------------------------------

export default function create(state, app) {
  const d = new Disposer(); // per mount
  const melodyView = new Disposer(), bedView = new Disposer();
  let view = null;
  let mode = null; // what the transport is playing: 'cursor' | 'section' | 'loop' | null
  let solo = null; // 'vocal' | 'song' | null
  let metronome = false;
  let selSection = 0;
  let fitVerdicts = null; // per-section verdicts of the current MIDI alignment, for the fit lane
  let planBlocks = null; // [{ a, b, color }] vocal spans for the vocal lane
  let previewThreshold = null; // slider value while dragging, before it is committed
  let exporting = null; // { kind, controller }
  let lastExport = null; // { url, name, blob, kind, ms, seq } of the newest export
  const exportsByKind = new Map(); // kind -> the newest result of that kind (each keeps its own object URL)
  let exportSeq = 0;
  let bedSig = '';
  let laneSig = '';
  let laneFont = null;
  const clipColors = new Map();

  // ---- DOM skeleton ----
  const btn = (cls, props, ...kids) => h(`button.btn${cls}`, props, ...kids);
  // The play buttons are toggles (pressed while they play; a second click
  // stops), like Loop: '■ Stop' is only ever the one Stop button.
  const playCursorBtn = btn('.primary#mix-play-cursor', { title: 'Play from the cursor (Space)', 'aria-pressed': 'false', onclick: () => toggle('cursor') }, '▶ From cursor');
  const playSectionBtn = btn('#mix-play-section', { title: 'Play the chosen section (Enter)', 'aria-pressed': 'false', onclick: () => toggle('section') }, '▶ Section');
  const loopBtn = btn('#mix-loop', { title: 'Loop the chosen section (L)', 'aria-pressed': 'false', onclick: () => toggle('loop') }, '⟲ Loop section');
  const stopBtn = btn('#mix-stop', { title: 'Stop (Esc)', disabled: true, onclick: () => stop() }, '■ Stop');
  const sectionSel = h('select#mix-section', { title: 'Section to play or loop' });
  const metroBtn = btn('.toggle#mix-metronome', { title: 'Click on every beat (M)', 'aria-pressed': 'false', onclick: () => setMetronome(!metronome) }, 'Metronome');
  const soloVocalBtn = btn('.toggle#mix-solo-vocal', { title: 'Hear the vocal line alone', 'aria-pressed': 'false', onclick: () => setSolo(solo === 'vocal' ? null : 'vocal') }, 'Solo vocal');
  const soloSongBtn = btn('.toggle#mix-solo-song', { title: 'Hear the bed alone', 'aria-pressed': 'false', onclick: () => setSolo(solo === 'song' ? null : 'song') }, 'Solo song');
  const clockTime = h('span.mix-clock-time.num', null, '0:00.00');
  const clockBeat = h('span.mix-clock-beat.num.muted', null, '');
  const cursorRead = h('span.mix-cursor-read.num.muted.small', null, '');
  const wholeBtn = btn('.small#mix-whole', { title: 'Show the whole song (Z)', onclick: () => view?.showAll({ animate: 200 }) }, 'Whole song');
  const noAudio = h('span.small.warn-text.mix-noaudio.hidden', null, 'Audio playback is not available, so the transport is silent.');
  const transportBar = h('div.mix-transport', null,
    h('div.mix-group', null, playCursorBtn, playSectionBtn, loopBtn, sectionSel, stopBtn),
    h('div.mix-group', null, metroBtn, soloVocalBtn, soloSongBtn),
    noAudio,
    h('span.spacer'),
    h('div.mix-clock', { title: 'Playhead (song time, bar and beat)' }, clockTime, clockBeat),
    cursorRead,
    wholeBtn);

  const timelineHost = h('div.mix-timeline#mix-timeline');
  const waveLabel = h('div.mix-wave-label.small');
  const timelineWrap = h('div.mix-timeline-wrap', null, timelineHost, waveLabel);

  const melodyPanel = h('section.panel.mix-melody#mix-melody');
  const bedPanel = h('section.panel.mix-bed#mix-bed');
  const levelsPanel = h('section.panel.mix-levels#mix-levels');
  const exportPanel = h('section.panel.mix-export#mix-export');
  const el = h('section.screen.mix-screen', null,
    transportBar,
    timelineWrap,
    h('div.mix-panels', null,
      melodyPanel,
      h('div.mix-col', null, bedPanel, levelsPanel),
      exportPanel));

  // One MIDI input lives for the screen's lifetime, so the e2e and the
  // "MIDI file" source button can reach it while the panel re-renders.
  const midiDropEl = h('div.mix-drop.mix-midi-drop', { title: 'Load a MIDI file of the song (Standard MIDI File)' });
  const midiDrop = fileDrop(midiDropEl, { accept: MIDI_ACCEPT, multiple: false, onFiles: (f) => loadMidi(f[0]), id: 'mix-midi-input' });

  // ---- transport ----------------------------------------------------------------

  const transport = () => state.services.transport || null;

  function sectionRange(i) {
    const sec = state.sections[i];
    if (!sec || !state.grid) return null;
    return { a: state.grid.timeAt(sec.start_beat), b: state.grid.timeAt(sec.end_beat), sec };
  }

  function play(kind, from = null) {
    const tr = transport();
    if (!tr || !state.isOpen) { toast('Audio playback is not available', 'warn'); return; }
    const opts = { solo, metronome };
    try {
      if (kind === 'cursor') {
        tr.play({ ...opts, from: Number.isFinite(from) ? from : state.grid.timeAt(state.loop?.cursor ?? 0) });
      } else {
        const r = sectionRange(selSection);
        if (!r) return;
        // A loop restarts at its own start: Transport.play loops [from, to], so
        // starting it mid-section would shrink the loop.
        const start = kind === 'section' && Number.isFinite(from) && from >= r.a && from < r.b ? from : r.a;
        tr.play({ ...opts, from: start, to: r.b, loop: kind === 'loop' });
      }
    } catch (e) {
      console.warn('playback failed:', e);
      toast(`Playback failed: ${e?.message || e}`, 'error', 5000);
      mode = null;
      renderTransport();
      return;
    }
    mode = kind;
    view?.setPlayheadSource(() => (tr.playing ? tr.position() : null));
    view?.setFollow('page');
    renderTransport();
  }

  function stop() {
    transport()?.stop();
    mode = null;
    renderTransport();
  }

  function toggle(kind) {
    if (mode === kind && transport()?.playing) stop(); else play(kind);
  }

  /** Solo and the metronome are read when a play starts, so a change restarts it where it is. */
  function restart() {
    const tr = transport();
    if (!tr?.playing || !mode) return;
    play(mode, mode === 'loop' ? null : tr.position());
  }

  function setSolo(v) { solo = v; renderTransport(); restart(); }
  function setMetronome(v) { metronome = !!v; renderTransport(); restart(); }

  function renderTransport() {
    const tr = transport();
    const playing = !!tr?.playing;
    if (!playing) mode = null;
    for (const b of [playCursorBtn, playSectionBtn, loopBtn]) b.disabled = !tr;
    for (const [b, kind, title] of [[playCursorBtn, 'cursor', 'Play from the cursor (Space)'], [playSectionBtn, 'section', 'Play the chosen section (Enter)'], [loopBtn, 'loop', 'Loop the chosen section (L)']]) {
      b.classList.toggle('active', mode === kind);
      b.setAttribute('aria-pressed', String(mode === kind));
      b.title = mode === kind ? `${title}: playing, click again to stop` : title;
    }
    stopBtn.disabled = !playing;
    for (const [b, on] of [[metroBtn, metronome], [soloVocalBtn, solo === 'vocal'], [soloSongBtn, solo === 'song']]) {
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    }
    noAudio.classList.toggle('hidden', !!tr);
    el.classList.toggle('playing', playing);
  }

  function renderSections() {
    const secs = state.sections;
    if (selSection >= secs.length) selSection = Math.max(0, secs.length - 1);
    fill(sectionSel, secs.map((s, i) => {
      const bar = state.grid?.barAt(s.start_beat)?.number;
      return h('option', { value: String(i), selected: i === selSection }, `${i + 1}. ${s.label}${bar != null ? ` · bar ${bar}` : ''} · ${fmtTime(state.grid?.timeAt(s.start_beat))}`);
    }));
    view?.setSelection(secs[selSection] ? { p0: secs[selSection].start_beat, p1: secs[selSection].end_beat } : null);
  }

  function selectSection(i, { zoom = false } = {}) {
    if (!state.sections[i]) return;
    const changed = i !== selSection;
    selSection = i;
    sectionSel.value = String(i);
    const s = state.sections[i];
    view?.setSelection({ p0: s.start_beat, p1: s.end_beat });
    if (zoom) view?.showSections(i, 1, { animate: 220 });
    // A playing section or loop follows the pick, so what is heard is what is highlighted.
    // A click inside the playing section must not restart it.
    if (changed && (mode === 'section' || mode === 'loop') && transport()?.playing) play(mode);
  }

  let lastClock = '';
  function updateClock(sec) {
    const g = state.grid;
    let beat = '';
    if (g && Number.isFinite(sec)) {
      const pos = g.posAt(sec);
      const bar = g.barAt(pos);
      if (pos < -1e-6) beat = 'before beat 0';
      else if (bar) beat = `bar ${bar.number} · beat ${Math.floor(pos - bar.startPos + 1e-6) + 1}`;
    }
    const key = `${fmtTime(sec)}|${beat}`;
    if (key === lastClock) return;
    lastClock = key;
    clockTime.textContent = fmtTime(sec);
    clockBeat.textContent = beat;
  }

  function renderCursor() {
    const c = state.loop?.cursor ?? 0;
    view?.setCursor(c);
    cursorRead.textContent = `cursor beat ${Number.isInteger(c) ? c : c.toFixed(3)}`;
  }

  // ---- timeline -------------------------------------------------------------------

  function buildView() {
    view = new TimelineView(timelineHost, {
      playSpan: 10,
      header: 22,
      lanes: [],
      onPointerUp: (p) => {
        if (!p.click || p.button !== 0) return;
        const chip = p.chip;
        if (chip) { selectSection(chip.index, { zoom: true }); return; }
        if (!(p.area === 'wave' || p.area === 'lane') || !Number.isFinite(p.pos)) return;
        // A click lands on the nearest beat; Alt places freely.
        const pos = p.altKey ? p.pos : Math.round(p.pos);
        state.act('setCursor', pos);
        const i = sectionOf(state.sections, pos);
        if (i >= 0) selectSection(i);
        if (mode === 'cursor' && transport()?.playing) play('cursor');
      },
      onDrawStatic: (ctx, v) => drawLanes(ctx, v),
    });
  }

  function cssVar(name, fallback) {
    const v = getComputedStyle(el).getPropertyValue(name).trim();
    return v || fallback;
  }

  function colorOfClip(id) {
    if (!clipColors.has(id)) {
      const i = state.clips.findIndex((c) => c.json.id === id);
      clipColors.set(id, cssVar(`--clip-${(Math.max(0, i) % 8) + 1}`, '#5aa9ff'));
    }
    return clipColors.get(id);
  }

  function drawLanes(ctx, v) {
    for (const ln of v.layout.lanes) {
      if (ln.id === 'vocal' && planBlocks) {
        const y = ln.y + 3, hh = Math.max(2, ln.h - 6);
        let color = null;
        for (const b of planBlocks) {
          const x0 = v.timeToX(b.a), x1 = v.timeToX(b.b);
          if (x1 < 0 || x0 > v.width) continue;
          if (b.color !== color) { ctx.fillStyle = b.color; color = b.color; }
          ctx.fillRect(x0, y, Math.max(1, x1 - x0), hh);
        }
      } else if (ln.id === 'fit' && fitVerdicts) {
        const y = ln.y + 2, hh = Math.max(2, ln.h - 4);
        // Read once: getComputedStyle in a per-frame draw would force a style pass.
        laneFont ||= `600 10px ${cssVar('--font', 'sans-serif')}`;
        ctx.font = laneFont;
        ctx.textBaseline = 'middle';
        for (const f of fitVerdicts) {
          const s = state.sections[f.index];
          if (!s) continue;
          const x0 = v.posToX(s.start_beat) + 1, x1 = v.posToX(s.end_beat) - 1;
          if (x1 < 0 || x0 > v.width || x1 <= x0) continue;
          ctx.fillStyle = f.status === 'ok' ? 'rgba(90, 209, 154, 0.30)' : f.status === 'warn' ? 'rgba(255, 179, 71, 0.55)' : 'rgba(138, 147, 166, 0.18)';
          ctx.fillRect(x0, y, x1 - x0, hh);
          if (x1 - x0 > 34) {
            ctx.fillStyle = f.status === 'warn' ? '#ffd9a0' : f.status === 'ok' ? '#c8f2dd' : '#8a93a6';
            ctx.fillText(`${f.label} ${f.status === 'ok' ? '✓' : f.status === 'warn' ? '⚠' : '–'}`, Math.max(x0, 34) + 4, y + hh / 2);
          }
        }
      }
    }
  }

  function syncLanes() {
    const lanes = [{ id: 'vocal', height: 18, label: 'vox' }];
    if (state.project?.melody?.source === 'midi' && fitVerdicts) lanes.push({ id: 'fit', height: 18, label: 'fit' });
    const sig = lanes.map((l) => l.id).join();
    if (view && laneSig !== sig) { view.setLanes(lanes); laneSig = sig; }
  }

  function syncAudio() {
    const buf = state.bedOrSong;
    if (view && view.peaks !== peaksFor(buf)) view.setAudio(peaksFor(buf), buf ? buf.duration : state.song?.duration_s);
    const usesBed = !!state.bedBuffer && state.bedOrSong === state.bedBuffer;
    const names = bedNames();
    const m = state.project?.melody;
    const notes = currentNotes();
    const src = m?.source === 'midi' ? (state.midi ? `MIDI track ${(m.track ?? 0) + 1}` : 'MIDI (file missing)') : m?.source === 'detected' ? 'detected (rough)' : 'none';
    fill(waveLabel,
      h('span', null, 'Waveform: ', h('b', null, usesBed ? `bed (${names.length > 1 ? `${names.length} stems` : names[0] || 'instrumental'})` : 'song')),
      h('span.mix-wave-notes', null, ` · melody: ${src}${notes ? ` · ${notes.length} notes` : ''}`));
  }

  function syncGridAndSections() {
    if (!view) return;
    view.setGrid(state.grid);
    view.setSections(state.sections);
  }

  /** Notes for the overlay: what Melody mode reads (notes under the threshold count as no note). */
  function currentNotes() {
    const notes = state.melodyNotes;
    if (!notes) return null;
    const thr = previewThreshold ?? state.project?.melody?.confidence_threshold ?? 0;
    if (!(thr > 0)) return notes;
    return notes.filter((n) => noteConfidence(n) >= thr);
  }

  const refreshNotes = rafThrottle(() => {
    if (!view) return;
    view.setNotes(currentNotes());
    syncLanes();
    view.invalidateStatic();
    syncAudio();
  });

  const refreshPlan = rafThrottle(() => {
    if (!state.isOpen) return;
    const plan = state.plan || [];
    const blocks = [];
    for (const e of plan) {
      if (e.missing) continue;
      const end = Math.min(e.audioEnd, e.truncateAt ?? Infinity);
      if (end > e.audioStart) blocks.push({ a: e.audioStart, b: end, color: colorOfClip(e.clipId) });
    }
    planBlocks = blocks;
    view?.invalidateStatic();
    renderUsage(plan);
  });

  // ---- melody ---------------------------------------------------------------------

  function midiNameTaken(exclude = null) {
    const taken = new Set([...Object.keys(state.files || {}), 'song.json', 'project.json', ...(state.project?.clips || [])]);
    if (exclude) taken.delete(exclude);
    return taken;
  }

  async function loadMidi(file) {
    if (!file) return;
    let parsed;
    try {
      parsed = parseMidi(new Uint8Array(await file.arrayBuffer()));
    } catch (e) {
      toast(`${file.name}: ${e.message}`, 'error', 6000);
      return;
    }
    const tracks = midiTracks(parsed);
    if (!tracks.some((t) => t.notes > 0)) toast(`${file.name} has no melodic notes`, 'warn', 5000);
    // Replacing a MIDI frees its name, so loading the same file again keeps it.
    const m = state.project.melody;
    const name = uniqueName(safeFileName(file.name), midiNameTaken(state.midi?.name || m.file));
    const withNotes = tracks.filter((t) => t.notes).length;
    const summary = `MIDI: ${name}, ${withNotes} track${withNotes === 1 ? '' : 's'} with notes`;
    state.setMidi({ name, file, parsed });
    // The same file again (above all, the "missing: load it again" case of a
    // reopened project) keeps the saved alignment: mix settings are not
    // undoable, so resetting it here would lose the user's work for good.
    if (m.file === name && tracks.some((t) => t.index === m.track)) {
      state.setMelody({ source: 'midi', file: name });
      toast(`${summary}; alignment kept`);
      return;
    }
    // A new file starts from neutral alignment on its busiest track; the tempo
    // hint (never applied unasked) covers a MIDI written at another tempo.
    const prev = m.file ? { track: m.track, offset_beats: m.offset_beats || 0, beat_scale: m.beat_scale > 0 ? m.beat_scale : 1, chord_pick: m.chord_pick || 'highest' } : null;
    state.setMelody({ source: 'midi', file: name, track: bestTrack(parsed), offset_beats: 0, beat_scale: 1, chord_pick: 'highest' });
    const changed = prev && (prev.offset_beats !== 0 || prev.beat_scale !== 1 || prev.chord_pick !== 'highest' || prev.track !== state.project.melody.track);
    if (!changed || !tracks.some((t) => t.index === prev.track)) { toast(summary); return; }
    // A different file (perhaps a renamed copy) may still want the old
    // alignment, so it stays one click away for a while.
    const restore = h('button.link.mix-restore-align', {
      onclick: () => { if (state.project.melody.file === name) state.setMelody(prev); restore.disabled = true; restore.textContent = 'restored'; },
    }, 'restore previous alignment');
    toast(h('span', null, `${summary} · `, restore), 'info', 8000);
  }

  function setMelody(patch) {
    state.setMelody(patch);
  }

  function offsetPeriodMs() {
    const g = state.grid;
    const off = state.project.melody.offset_beats || 0;
    return g ? g.periodAt(Math.max(0, off)) * 1000 : 500;
  }

  function nudgeOffset(delta) {
    const off = (state.project.melody.offset_beats || 0) + delta;
    setMelody({ offset_beats: Math.abs(off) < 1e-9 ? 0 : Math.round(off * 1e9) / 1e9 });
  }

  function renderMelody() {
    melodyView.dispose();
    const v = melodyView;
    const focusSel = focusKey(document.activeElement);
    const m = state.project.melody;
    const src = m.source || null;
    const midi = state.midi;
    const parsed = midi?.parsed || null;
    const hasDetected = !!state.song?.melody?.length;
    const isMidi = src === 'midi';
    const midiOn = isMidi && !!parsed;

    const srcBtn = (value, label, title, disabled = false) => h('button.btn', {
      class: `btn${src === value ? ' active' : ''}`, title, disabled, role: 'radio', 'aria-checked': String(src === value), dataset: { source: String(value) },
      onclick: () => {
        if (value === 'midi' && !parsed) { midiDrop.input.click(); return; }
        setMelody(value === 'midi' ? { source: 'midi', file: midi.name } : { source: value });
      },
    }, label);
    const sourceRow = h('div.mix-seg#mix-source', { role: 'radiogroup', 'aria-label': 'Melody source' },
      srcBtn(null, 'None', 'No melody: Melody-mode placements use the Chord target'),
      srcBtn('detected', 'Detected (rough)', hasDetected ? 'The melody the song analysis detected: rough, right on pitch about half the time' : 'The analysis found no melody notes', !hasDetected),
      srcBtn('midi', 'MIDI file', parsed ? `Notes from ${midi.name}` : 'Load a MIDI file of the song'));

    // MIDI file row
    let fileInfo;
    if (parsed) {
      const nt = midiTracks(parsed).filter((t) => t.notes).length;
      const bpm = midiBpm(parsed);
      fileInfo = h('span.mix-file-info', { title: (parsed.warnings || []).join('\n') },
        h('b', null, midi.name), h('span.muted', null, ` · format ${parsed.format} · ${parsed.tracks.length} track${parsed.tracks.length === 1 ? '' : 's'} (${nt} with notes) · ${bpm.toFixed(1)} BPM${parsed.tempos.length > 1 ? ', tempo changes' : ''}${parsed.smpte ? ' · SMPTE timing read as 120 BPM' : ''}`));
    } else if (isMidi && m.file) {
      fileInfo = h('span.warn-text', null, `${m.file} is missing: Melody placements fall back to Chord. Load it again.`);
    } else {
      fileInfo = h('span.muted', null, 'No MIDI file loaded');
    }
    fill(midiDropEl, parsed ? 'Replace…' : 'Load MIDI…');
    midiDropEl.append(midiDrop.input);

    // Track
    const tracks = parsed ? midiTracks(parsed) : [];
    const trackSel = h('select#mix-track', { disabled: !midiOn, title: 'Which MIDI track is the melody' },
      tracks.map((t) => h('option', { value: String(t.index), selected: t.index === m.track }, trackLabel(t))));
    if (!tracks.length) trackSel.append(h('option', { value: '', selected: true }, '–'));
    else if (!tracks.some((t) => t.index === m.track)) trackSel.prepend(h('option', { value: String(m.track), selected: true }, `Track ${m.track + 1} (not in this file)`));
    v.on(trackSel, 'change', () => { const i = parseInt(trackSel.value, 10); if (Number.isInteger(i)) setMelody({ track: i }); });

    // Offset
    const off = m.offset_beats || 0;
    const periodMs = offsetPeriodMs();
    const ro = formatReadout(off, periodMs);
    const exact = !ro.fraction.startsWith('≈');
    const offInput = h('input.mix-offset-input.num#mix-offset', { type: 'text', value: off === 0 ? '0' : exact ? ro.fraction : ro.beats, disabled: !midiOn, spellcheck: false,
      title: 'Where the MIDI’s first beat sits on the song’s grid: a fraction (+1/3, −3/16, 1 1/2), beats (−2, 0.25) or milliseconds (120ms). Enter applies.' });
    const offErr = h('span.small.bad-text.mix-offset-err');
    const commitOffset = () => {
      const r = parseOffset(offInput.value, { periodMs });
      if (r.error) { offErr.textContent = r.error === 'empty' ? '' : r.error; offInput.classList.add('invalid'); return; }
      offErr.textContent = '';
      offInput.classList.remove('invalid');
      if (Math.abs(r.beats - off) > 1e-12) setMelody({ offset_beats: r.beats });
    };
    v.on(offInput, 'change', commitOffset);
    v.on(offInput, 'keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitOffset(); } });
    const barBack = barNudgeBeats(state.grid, off, -1);
    const barFwd = barNudgeBeats(state.grid, off, 1);
    const nudge = (delta, label, title) => h('button.btn.small.mix-nudge', { disabled: !midiOn, title, dataset: { nudge: String(delta) }, onclick: () => nudgeOffset(delta) }, label);
    const offRead = h('span.small.muted.num.mix-offset-read', null, `${ro.beats} beats · ${ro.ms}`);
    const offsetRow = h('div.mix-offset-row', null,
      nudge(-barBack, '−bar', `One bar earlier (${barBack} beats)`), nudge(-1, '−1', 'One beat earlier'), nudge(-0.25, '−¼', 'A quarter beat earlier'),
      offInput,
      nudge(0.25, '+¼', 'A quarter beat later'), nudge(1, '+1', 'One beat later'), nudge(barFwd, '+bar', `One bar later (${barFwd} beats)`),
      offRead, offErr);

    // Beat scale
    const scale = m.beat_scale > 0 ? m.beat_scale : 1;
    const scaleBtns = SCALE_PRESETS.map((s) => h('button.btn.small', {
      class: `btn small${Math.abs(scale - s) < 1e-9 ? ' active' : ''}`, disabled: !midiOn, dataset: { scale: String(s) },
      title: s === 1 ? 'MIDI beats are song beats' : s < 1 ? 'The MIDI is written at double the song’s tempo' : 'The MIDI is written at half the song’s tempo',
      onclick: () => setMelody({ beat_scale: s }),
    }, `${s}×`));
    const ratioInput = h('input.mix-ratio-input.num#mix-ratio', { type: 'text', value: fmtRatio(scale), disabled: !midiOn, spellcheck: false,
      title: 'Any ratio: 0.649, 2/3 or 77.9/120. Enter applies.' });
    const ratioErr = h('span.small.bad-text');
    const commitRatio = () => {
      const r = parseRatio(ratioInput.value);
      if (r == null) { ratioErr.textContent = 'a positive ratio, e.g. 0.75 or 3/4'; ratioInput.classList.add('invalid'); return; }
      ratioErr.textContent = '';
      ratioInput.classList.remove('invalid');
      if (Math.abs(r - scale) > 1e-12) setMelody({ beat_scale: r });
    };
    v.on(ratioInput, 'change', commitRatio);
    v.on(ratioInput, 'keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitRatio(); } });
    let tempoHint = null;
    if (parsed) {
      const mb = midiBpm(parsed);
      const sb = state.song?.bpm || null;
      const r = sb ? sb / mb : null;
      if (r && Math.abs(r - 1) > 0.03 && Math.abs(scale - r) / r > 0.005) {
        tempoHint = h('span.small.mix-tempo-hint', null,
          h('span.muted', null, `MIDI ${mb.toFixed(1)} BPM, song ${sb.toFixed(1)} BPM: `),
          h('button.link#mix-tempo-apply', { disabled: !midiOn, dataset: { ratio: String(r) }, onclick: () => setMelody({ beat_scale: r }) }, `use ×${fmtRatio(r)}`));
      }
    }

    // Chords in the track
    const pick = m.chord_pick || 'highest';
    const pickRow = h('div.mix-seg#mix-chord-pick', { role: 'radiogroup', 'aria-label': 'Chords in the track' }, CHORD_PICKS.map(([val, label, title]) => h('button.btn.small', {
      class: `btn small${pick === val ? ' active' : ''}`, disabled: !midiOn, title, role: 'radio', 'aria-checked': String(pick === val), dataset: { pick: val },
      onclick: () => setMelody({ chord_pick: val }),
    }, label)));

    // Confidence threshold
    const thr = Number.isFinite(m.confidence_threshold) ? m.confidence_threshold : 0.35;
    const thrRange = h('input#mix-threshold', { type: 'range', min: 0, max: 1, step: 0.05, value: thr, disabled: !src,
      title: 'A melody note below this confidence counts as no note, and the placement uses the Chord target. MIDI notes are always confident.' });
    const thrRead = h('span.num.mix-thr-read', null, pct(thr));
    const thrCount = h('span.small.muted.mix-thr-count');
    const countAbove = (t) => {
      const all = state.melodyNotes || [];
      let n = 0;
      for (const x of all) if (noteConfidence(x) >= t) n++;
      return { n, all: all.length };
    };
    const showCount = (t) => {
      if (src !== 'detected') { thrCount.textContent = isMidi ? 'MIDI notes are always confident' : ''; return; }
      const c = countAbove(t);
      thrCount.textContent = `${c.n} of ${c.all} detected notes at or above it`;
    };
    showCount(thr);
    v.on(thrRange, 'input', () => {
      const t = +thrRange.value;
      previewThreshold = t;
      thrRead.textContent = pct(t);
      showCount(t);
      refreshNotes();
    });
    v.on(thrRange, 'change', () => {
      const t = +thrRange.value;
      previewThreshold = null;
      if (Math.abs(t - thr) > 1e-9) setMelody({ confidence_threshold: t }); else refreshNotes();
    });

    const disabledHint = isMidi && !parsed ? null : !isMidi ? h('p.small.muted.mix-midi-off', null, src === 'detected'
      ? 'Detected notes are rough: right on pitch about half the time on the benchmark. A MIDI file of the song is the accurate source.'
      : 'Pick a melody source for Melody pitch mode. A MIDI file of the song is the accurate one; the detected notes are rough.') : null;

    fill(melodyPanel,
      h('div.mix-panel-head', null, h('h2', null, 'Melody'), h('span.muted.small', null, 'what Melody pitch mode follows')),
      h('div.mix-form', null,
        h('span.mix-label', null, 'Source'), sourceRow,
        h('span.mix-label', null, 'MIDI file'), h('div.mix-file-row', null, midiDropEl, fileInfo),
        h('span.mix-label', null, 'Track'), trackSel,
        h('span.mix-label', null, 'Offset'), offsetRow,
        h('span.mix-label', null, 'Beat scale'), h('div.mix-scale-row', null, h('div.mix-seg#mix-scale', null, scaleBtns), ratioInput, ratioErr, tempoHint),
        h('span.mix-label', null, 'Chords'), pickRow,
        h('span.mix-label', null, 'Confidence'), h('div.mix-thr-row', null, thrRange, thrRead, thrCount),
      ),
      disabledHint,
      renderFit(),
      h('div.small.mix-usage#mix-usage'),
    );
    // The panel is rebuilt on every change, so focus is carried over by a
    // stable key; without it a keyboard user drops to <body> after each press
    // and the next Enter starts playback instead of pressing again.
    if (focusSel) {
      const f = focusSel === midiDropEl ? midiDropEl : melodyPanel.querySelector(focusSel);
      if (f && !f.disabled && f !== document.activeElement) { f.focus(); if (f.select && f.type === 'text') f.select(); }
    }
    renderUsage(state.plan || []);
    refreshNotes();
  }

  /** A selector (or the persistent drop zone) that finds the focused panel control again after a rebuild. */
  function focusKey(a) {
    if (!a || !melodyPanel.contains(a)) return null;
    if (a === midiDropEl) return midiDropEl;
    if (a.id) return `#${CSS.escape(a.id)}`;
    for (const k of ['nudge', 'scale', 'pick', 'source', 'index']) {
      if (a.dataset?.[k] != null) {
        const attr = `data-${k}="${CSS.escape(a.dataset[k])}"`;
        return a.closest('.mix-fit') ? `.mix-fit [${attr}]` : `[${attr}]`;
      }
    }
    return null;
  }

  /** The fit report block: whole-file flags, then one chip per section. */
  function renderFit() {
    const m = state.project.melody;
    fitVerdicts = null;
    if (m.source === 'detected') {
      const all = detectedMelody(state.song);
      return h('div.mix-fit', null, h('div.small.muted', null, `${all.length} detected notes in the song.`));
    }
    if (m.source !== 'midi' || !state.midi?.parsed) return null;
    const notes = state.melodyNotes || [];
    const report = midiFitReport(notes, state.song);
    const match = chordMatchBySection(notes, state.song);
    const verdicts = sectionVerdicts(report, match, state.song);
    fitVerdicts = verdicts;
    const flagged = verdicts.filter((x) => x.status !== 'ok').length;
    const chips = report.flags.map((f, i) => h(`span.chip.${f === 'no-notes' ? 'bad' : 'warn'}.mix-flag`,
      { dataset: { flag: f }, title: report.messages[i] || f }, `⚠ ${flagText(f, report)}`));
    if (!report.flags.length) chips.push(h('span.chip.good.mix-flag', { dataset: { flag: 'ok' }, title: `The MIDI ends at beat ${report.midiEndBeat.toFixed(1)}; the song at ${report.songEndBeat}` }, 'Length matches the song'));
    const span = notes.length ? `${notes.length} notes · beats ${report.midiStartBeat.toFixed(1)}–${report.midiEndBeat.toFixed(1)} of ${report.songEndBeat}` : 'no notes';
    const secChips = verdicts.map((x) => {
      const s = state.sections[x.index];
      const title = `${x.label} · beats ${s?.start_beat}–${s?.end_beat} · ${x.notes} notes · ${pct(x.coverage)} covered${Number.isFinite(x.match) ? ` · ${pct(x.match)} on chord tones` : ''}\n${x.why}`;
      return h(`button.mix-sec-chip.${x.status}`, {
        title, dataset: { index: String(x.index), status: x.status },
        onclick: () => selectSection(x.index, { zoom: true }),
      }, h('span.mix-sec-label', null, x.label), h('span.mix-sec-mark', null, x.status === 'ok' ? '✓' : x.status === 'warn' ? '⚠' : '–'),
      h('span.mix-sec-cov.num', null, pct(x.coverage)));
    });
    return h('div.mix-fit#mix-fit', null,
      h('div.mix-fit-head', null, h('span.small.num', null, span), chips, h('span.spacer'),
        h('span.small.muted.mix-fit-count', { title: flagged ? 'Every section still uses its MIDI notes; a flag only warns.' : 'Every section has MIDI notes that sit on the song’s chords.' },
          flagged ? `${flagged} of ${verdicts.length} sections flagged` : 'all sections fit')),
      h('div.mix-sec-chips', { 'aria-label': 'Fit per section' }, secChips));
  }

  function flagText(f, report) {
    if (f === 'ends-late') return `runs ${Math.round(report.midiEndBeat - report.songEndBeat)} beats past the song`;
    if (f === 'ends-early') return `ends ${Math.round(report.songEndBeat - report.midiEndBeat)} beats before the song`;
    if (f === 'starts-before-song') return `starts ${fmtRatio(-report.midiStartBeat)} beats before the song`;
    if (f === 'no-notes') return 'no notes in this track';
    return f;
  }

  /** Which placements Melody mode actually reaches, and the default pitch mode. */
  function renderUsage(plan) {
    const box = melodyPanel.querySelector('#mix-usage');
    if (!box || !state.isOpen) return;
    let melody = 0, fallback = 0;
    for (const e of plan) {
      const u = e.pitch?.usedMode;
      if (u === 'melody') melody++; else if (u === 'chord-fallback') fallback++;
    }
    const def = state.project.defaults.pitch_mode;
    const parts = [];
    if (melody || fallback) parts.push(h('span', null, `Melody mode: ${melody} placement${melody === 1 ? '' : 's'} on melody notes, ${fallback} fall${fallback === 1 ? 's' : ''} back to Chord.`));
    if (def !== 'melody') {
      parts.push(h('span.muted', null, ` Default pitch mode is ${def}. `),
        h('button.link#mix-use-melody', { onclick: () => state.setDefaults({ pitch_mode: 'melody' }) }, 'Make Melody the default'));
    }
    fill(box, parts);
    box.dataset.melody = String(melody);
    box.dataset.fallback = String(fallback);
  }

  // ---- bed ------------------------------------------------------------------------

  function bedNames() {
    const mix = state.project?.mix || {};
    return mix.bed_files?.length ? mix.bed_files : mix.bed_file ? [mix.bed_file] : [];
  }

  async function loadBed(files) {
    if (!files?.length) return;
    const rate = state.songBuffer?.sampleRate;
    try {
      const buffers = await Promise.all(files.map((f) => decodeFile(f, { sampleRate: rate })));
      const taken = new Set([...Object.keys(state.files), 'song.json', 'project.json', ...state.project.clips]);
      // The bed being replaced frees its names.
      for (const n of bedNames()) taken.delete(n);
      const stems = files.map((file) => { const fileName = uniqueName(safeFileName(file.name), taken); taken.add(fileName); return { fileName, file }; });
      state.setBed(sumBuffers(buffers), { stems });
      toast(files.length > 1 ? `Bed: ${files.length} stems summed` : `Bed: ${files[0].name}`);
    } catch (e) {
      toast(e.message, 'error', 6000);
    }
  }

  function renderBed(force = false) {
    const mix = state.project.mix;
    const names = bedNames();
    const sig = `${mix.bed}|${names.join('/')}|${state.bedBuffer?.length ?? 0}|${state.songBuffer?.length ?? 0}`;
    if (!force && sig === bedSig) return;
    bedSig = sig;
    bedView.dispose();
    const v = bedView;
    const hasBed = !!state.bedBuffer;
    const usesBed = hasBed && mix.bed !== 'song';
    const bedLabel = names.length > 1 ? `${names.length} stems, summed` : names[0] || 'instrumental';
    const radio = (value, label, title, disabled) => {
      const input = h('input', { type: 'radio', name: 'mix-bed', value, checked: value === 'file' ? usesBed : !usesBed, disabled });
      v.on(input, 'change', () => { if (input.checked) state.setMix({ bed: value }); });
      return h('label.radio', { class: `radio${disabled ? ' disabled' : ''}`, title, dataset: { bed: value } }, input, label);
    };
    const drop = h('div.mix-drop.mix-bed-drop', { title: 'Load an instrumental, or several stems to sum into one bed' }, hasBed ? 'Replace…' : 'Load instrumental or stems…');
    const fd = fileDrop(drop, { accept: AUDIO_ACCEPT, multiple: true, onFiles: loadBed, id: 'mix-bed-input' });
    v.add(fd.dispose);
    const songDur = state.songBuffer?.duration ?? state.song?.duration_s;
    const bedDur = state.bedBuffer?.duration;
    const diff = hasBed && Number.isFinite(songDur) ? bedDur - songDur : 0;
    const active = usesBed ? `Bed: ${bedLabel}` : `Song: ${state.song?.audio || 'song'}`;
    fill(bedPanel,
      h('div.mix-panel-head', null, h('h2', null, 'Bed'), h('span.chip.mix-bed-active#mix-bed-active', { class: `chip mix-bed-active${usesBed ? ' good' : ''}`, dataset: { active: usesBed ? 'file' : 'song' } }, `Playing: ${usesBed ? 'loaded bed' : 'song'}`)),
      h('div.mix-bed-options', null,
        radio('song', 'The song', state.song?.audio || '', false),
        radio('file', hasBed ? `Loaded: ${bedLabel}` : 'Loaded instrumental', hasBed ? names.join('\n') : 'Load an instrumental first', !hasBed)),
      h('div.mix-bed-row', null, drop,
        hasBed ? h('button.btn.small.ghost#mix-bed-clear', { title: 'Remove the loaded bed and play the song', onclick: () => state.setBed(null) }, 'Remove') : null),
      h('div.small.muted.num.mix-bed-durs', { title: active }, `song ${fmtTime(songDur)}`,
        hasBed ? ` · bed ${fmtTime(bedDur)} ` : null,
        hasBed ? h('span.mix-bed-stems', null, `(${names.join(' + ')})`) : null,
        hasBed && Math.abs(diff) > 1 ? h('span.warn-text.mix-bed-warn', null,
          ` · ${Math.abs(diff).toFixed(1)} s ${diff < 0 ? 'shorter' : 'longer'} than the song; placements follow the song’s grid`) : null),
      // Once a bed is loaded the user has found the way; until then, say why one would.
      hasBed ? null : h('p.small.muted.mix-bed-note', null, 'Remix Maker does no vocal removal: load an instrumental for a backing without the song’s own vocals.'));
    syncAudio();
  }

  // ---- levels ---------------------------------------------------------------------

  const levelRows = [];
  function buildLevels() {
    const row = (key, label, min, max, def, title) => {
      const range = h(`input#mix-${key.replace(/_/g, '-')}`, { type: 'range', min, max, step: 0.5, value: 0, title });
      const num = h('input.num.mix-level-num', { type: 'number', step: 0.5, title: `${label} in dB (Enter applies; any value)` });
      const r = { key, range, num, def, min, max };
      range.addEventListener('input', () => setLevel(r, +range.value));
      range.addEventListener('dblclick', () => setLevel(r, def));
      num.addEventListener('change', () => { const x = parseFloat(num.value); if (Number.isFinite(x)) setLevel(r, x); else syncLevels(); });
      levelRows.push(r);
      return h('label.mix-level', { title }, h('span.mix-label', null, label), range, h('span.mix-level-val', null, num, h('span.muted.small', null, 'dB')));
    };
    fill(levelsPanel,
      h('div.mix-panel-head', null, h('h2', null, 'Levels'), h('span.muted.small', null, 'applied live')),
      row('song_gain_db', 'Song', GAIN_MIN, GAIN_MAX, 0, 'Bed gain (double-click resets)'),
      row('vocal_gain_db', 'Vocal', GAIN_MIN, GAIN_MAX, 0, 'Vocal line gain (double-click resets)'),
      row('duck_db', 'Ducking', 0, DUCK_MAX, 3, 'How far the bed dips under each syllable, 0–12 dB (double-click resets)'),
      h('p.small.muted', null, 'A limiter on the vocal bus keeps stacked syllables from clipping.'));
  }

  function setLevel(r, value) {
    let x = Math.round(value * 100) / 100;
    if (r.key === 'duck_db') x = Math.min(DUCK_MAX, Math.max(0, x));
    state.setMix({ [r.key]: x });
  }

  function syncLevels() {
    const mix = state.project?.mix;
    if (!mix) return;
    for (const r of levelRows) {
      const v = Number.isFinite(mix[r.key]) ? mix[r.key] : r.def;
      if (document.activeElement !== r.range) r.range.value = String(Math.min(r.max, Math.max(r.min, v)));
      if (document.activeElement !== r.num) r.num.value = String(v);
      r.range.classList.toggle('beyond', v < r.min || v > r.max);
    }
  }

  // ---- export ---------------------------------------------------------------------

  const exportBtns = {
    mix: btn('.primary#mix-export-mix', { onclick: () => runExport('mix') }, 'Mix WAV'),
    vocal: btn('#mix-export-vocal', { onclick: () => runExport('vocal') }, 'Vocal line WAV'),
    zip: btn('#mix-export-zip', { onclick: () => runExport('zip') }, 'Project zip'),
  };
  const progressBar = h('div');
  const progressText = h('span.small.num.mix-progress-text');
  const cancelBtn = btn('.small#mix-export-cancel', { onclick: () => exporting?.controller.abort() }, 'Cancel');
  const progressBox = h('div.mix-progress.hidden#mix-progress', null, h('div.progress', null, progressBar), h('div.row', null, progressText, h('span.spacer'), cancelBtn));
  const resultBox = h('div.mix-export-result#mix-export-result');
  const exportStatus = h('div.small.mix-export-status');
  const exportList = h('div.mix-export-list');
  resultBox.append(exportStatus, exportList);
  const exportNote = h('p.small.muted.mix-export-note');
  let exporter = null;

  function buildExport() {
    fill(exportPanel,
      h('div.mix-panel-head', null, h('h2', null, 'Export')),
      h('div.mix-export-btns', null, exportBtns.mix, exportBtns.vocal, exportBtns.zip),
      exportNote, progressBox, resultBox);
  }

  /** Clips with no syllables yet (New project and Add clip make them so): their words are typed in Clips. */
  function unlabelledHint() {
    const bare = state.clips.filter((c) => !c.json.syllables.length).map((c) => c.json.id);
    return bare.length ? `${bare.join(', ')} ${bare.length === 1 ? 'has' : 'have'} no words yet: label ${bare.length === 1 ? 'it' : 'them'} in the Map voice tab` : '';
  }

  function renderExport() {
    const fit = !!state.services.fit;
    const busy = !!exporting;
    const noModule = !exporter;
    exportBtns.mix.disabled = busy || noModule || !fit;
    exportBtns.vocal.disabled = busy || noModule || !fit;
    exportBtns.zip.disabled = busy || noModule;
    const why = noModule ? 'The exporter is not available.' : !fit ? 'WAV export needs the fit engine, which is not available.' : '';
    for (const k of ['mix', 'vocal']) exportBtns[k].title = why || (k === 'mix' ? 'The bed and the vocal line, 24-bit WAV' : 'The vocal line alone, 24-bit WAV, on the same timeline as the mix');
    exportBtns.zip.title = noModule ? why : 'Every file of the project: audio, MIDI and the JSON files';
    const n = state.plan?.length || 0;
    const usesBed = !!state.bedBuffer && state.bedOrSong === state.bedBuffer;
    const hint = n ? '' : unlabelledHint();
    exportNote.textContent = why || `${n} placement${n === 1 ? '' : 's'} over the ${usesBed ? 'loaded bed' : 'song'}. WAV exports re-render every syllable at full quality.${n ? '' : ' With nothing placed the vocal line is silent.'}${hint ? ` ${hint}, then place syllables in the Editor.` : ''}`;
  }

  function showProgress(p) {
    const frac = p.phase === 'render' ? (p.total ? (p.done / p.total) * 0.9 : 0) : p.phase === 'mix' ? 0.92 : p.phase === 'encode' ? 0.97 : 1;
    progressBar.style.width = `${Math.round(frac * 100)}%`;
    progressText.textContent = p.phase === 'render' ? `Rendering ${p.done} of ${p.total}` : p.phase === 'mix' ? 'Mixing' : p.phase === 'encode' ? 'Writing WAV' : 'Done';
  }

  async function runExport(kind) {
    if (exporting || !exporter || !state.isOpen) return;
    const controller = new AbortController();
    exporting = { kind, controller };
    renderExport();
    progressBox.classList.remove('hidden');
    showProgress({ phase: 'render', done: 0, total: 0 });
    progressText.textContent = kind === 'zip' ? 'Packing the project' : 'Starting';
    fill(exportStatus);
    const t0 = performance.now();
    try {
      let blob;
      if (kind === 'zip') blob = await exporter.exportProjectZip(state);
      else {
        if (!(state.plan?.length)) { const hint = unlabelledHint(); toast(`Nothing is placed yet: the vocal line is silent${hint ? `. ${hint}` : ''}`, 'warn', hint ? 6000 : undefined); }
        blob = await exporter.exportMix(state, { vocalOnly: kind === 'vocal', onProgress: showProgress, signal: controller.signal });
      }
      if (controller.signal.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      const name = exporter.exportFileName(state, kind);
      downloadBlob(blob, name);
      showResult(kind, blob, name, performance.now() - t0);
    } catch (e) {
      if (e?.name === 'AbortError') {
        fill(exportStatus, h('div.small.muted.mix-export-cancelled', { dataset: { kind } }, 'Export cancelled.'));
      } else {
        console.warn('export failed:', e);
        fill(exportStatus, h('div.small.bad-text.mix-export-failed', { dataset: { kind } }, `Export failed: ${e?.message || e}`));
        toast(`Export failed: ${e?.message || e}`, 'error', 6000);
      }
    } finally {
      exporting = null;
      progressBox.classList.add('hidden');
      renderExport();
    }
  }

  /**
   * Every export stays downloadable: one card per kind (mix, vocal, zip),
   * newest first. Exporting a kind again replaces its card and frees only its
   * old object URL. The newest card's link is #mix-download.
   */
  function showResult(kind, blob, name, ms) {
    const old = exportsByKind.get(kind);
    if (old?.url) URL.revokeObjectURL(old.url);
    const url = URL.createObjectURL(blob);
    lastExport = { url, name, blob, kind, ms, seq: ++exportSeq };
    exportsByKind.set(kind, lastExport);
    renderResults();
  }

  function renderResults() {
    const list = [...exportsByKind.values()].sort((a, b) => b.seq - a.seq);
    fill(exportList, list.map((x, i) => resultCard(x, i === 0)));
  }

  function resultCard({ kind, blob, name, ms, url, seq }, newest) {
    const what = kind === 'zip' ? 'Project zip' : kind === 'vocal' ? 'Vocal line WAV' : 'Mix WAV';
    const link = h(`a.btn.small.mix-download${newest ? '#mix-download' : ''}`, { href: url, download: name, title: name, dataset: { kind } }, 'Download again');
    if (!newest) {
      // Older exports stay compact: name and link on one line, then size or peak
      // and the warning count on a second line that wraps rather than clipping
      // (the Export panel is ~345 px wide at 1366x768).
      const nWarn = blob.warnings?.length || 0;
      const brief = [h('span.mix-export-brief-main', null, kind === 'zip' ? `${(blob.size / 1e6).toFixed(1)} MB` : `peak ${fmtDb(blob.peakDb)} dBFS`)];
      if (nWarn) brief.push(' · ', h('span.warn-text.mix-export-brief-warn', { dataset: { warnings: String(nWarn) } }, `${nWarn} warning${nWarn === 1 ? '' : 's'}`));
      return h('div.mix-export-done.compact', { dataset: { kind, seq: String(seq) }, title: nWarn ? blob.warnings.slice(0, 10).join('\n') : name },
        h('div.row', null, h('b', null, what), h('span.spacer'), link),
        h('div.muted.small.num.mix-export-brief', null, brief));
    }
    const lines = [];
    if (kind !== 'zip') {
      const dur = blob.frames / blob.sampleRate;
      lines.push(h('div.num', null, `${fmtTime(dur)} · ${blob.sampleRate / 1000} kHz · 24-bit · ${(blob.size / 1e6).toFixed(1)} MB`));
      lines.push(h('div.num.mix-peak', { dataset: { peak: String(blob.peak), peakDb: String(blob.peakDb) } }, 'Peak ', h('b', null, `${fmtDb(blob.peakDb)} dBFS`),
        Number.isFinite(blob.vocalPeak) && blob.vocalPeak > 0 ? h('span.muted', null, ` · vocal bus before the limiter ${fmtDb(20 * Math.log10(blob.vocalPeak))} dBFS`) : null));
      const m = blob.master;
      if (m) {
        const gr = Number.isFinite(m.gainReductionDb) ? m.gainReductionDb : 0;
        const heavy = !!blob.warnings?.some((w) => w.startsWith('master limiter'));
        lines.push(h(`div.num.mix-master${heavy ? '.warn-text' : ''}`, { dataset: { gainReductionDb: String(gr), reducedSec: String(m.reducedSec ?? 0) } },
          'Master limiter ', h('b', null, gr < -0.05 ? `−${(-gr).toFixed(1)} dB` : 'idle'),
          gr < -0.05 ? h('span.muted', null, ` at most${m.reducedSec > 0 ? ` · over 1 dB for ${m.reducedSec.toFixed(1)} s` : ''}`) : null,
          heavy ? h('span', null, ' · lower the song or vocal level to avoid it') : null));
      }
      const lv = blob.levels;
      if (lv) {
        lines.push(h('div.num.muted.mix-levels-used', { dataset: { song: String(lv.song_gain_db), vocal: String(lv.vocal_gain_db), duck: String(lv.duck_db) } },
          `Levels: song ${fmtLevel(lv.song_gain_db)} · vocal ${fmtLevel(lv.vocal_gain_db)} · ducking ${fmtLevel(lv.duck_db, false)}`));
      }
      if (blob.offsetSec > 0) lines.push(h('div.muted', null, `Starts ${blob.offsetSec.toFixed(3)} s before the song: a lead-in is padded with silence.`));
      if (blob.warnings?.length) {
        lines.push(h('details.mix-export-warn', null, h('summary.warn-text', null, `${blob.warnings.length} warning${blob.warnings.length === 1 ? '' : 's'}`),
          h('ul', null, blob.warnings.slice(0, 50).map((w) => h('li', null, w)))));
      }
    } else {
      lines.push(h('div.num', null, `${(blob.size / 1e6).toFixed(1)} MB`));
    }
    return h('div.mix-export-done', { dataset: { kind, seq: String(seq) } },
      h('div.row', null, h('b', null, what), h('span.muted.small.num', null, `in ${(ms / 1000).toFixed(1)} s`), h('span.spacer'), link),
      h('div.small', null, lines));
  }

  // ---- keyboard -------------------------------------------------------------------

  function onKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    // Enter keeps activating a focused button or link; Space is play/stop
    // everywhere, as in a DAW.
    const onControl = /^(BUTTON|A|SUMMARY)$/.test(e.target?.tagName || '');
    // A focused drop zone opens its file picker on Enter or Space (fileDrop's
    // own handler), which the shell's capture listener would otherwise preempt.
    if ((e.key === ' ' || e.key === 'Enter') && e.target?.classList?.contains('dropzone')) return false;
    switch (e.key) {
      case ' ': toggle('cursor'); return true;
      case 'Enter': if (onControl) return false; toggle('section'); return true;
      case 'l': case 'L': toggle('loop'); return true;
      case 'm': case 'M': setMetronome(!metronome); return true;
      case 'Escape': if (transport()?.playing) { stop(); return true; } return false;
      case 'z': case 'Z': view?.showAll({ animate: 200 }); return true;
      default: return false;
    }
  }

  // ---- lifecycle ------------------------------------------------------------------

  buildLevels();
  buildExport();
  exporterP.then((mod) => { exporter = mod; renderExport(); });

  function renderAll() {
    if (!state.isOpen) return;
    clipColors.clear();
    syncGridAndSections();
    renderSections();
    renderCursor();
    renderBed(true);
    syncLevels();
    renderMelody();
    renderExport();
    renderTransport();
    refreshPlan();
    updateClock(transport()?.position?.() ?? 0);
  }

  return {
    el,
    title: 'Mix',
    get view() { return view; },
    mount() {
      if (!view) buildView();
      if (!state.isOpen) return;
      const i = sectionOf(state.sections, state.loop?.cursor ?? 0);
      if (i >= 0) selSection = i;
      renderAll();
      d.on(sectionSel, 'change', () => selectSection(parseInt(sectionSel.value, 10), { zoom: false }));
      d.add(state.subscribe('loaded', () => { previewThreshold = null; renderAll(); }));
      d.add(state.subscribe('song', () => { syncGridAndSections(); renderSections(); renderMelody(); refreshPlan(); }));
      d.add(state.subscribe('project', () => { renderMelody(); refreshPlan(); }));
      d.add(state.subscribe(['events', 'clips'], () => { if (state.isOpen) { refreshPlan(); renderExport(); } }));
      d.add(state.subscribe('session', () => renderCursor()));
      d.add(state.subscribe(['mix', 'bed'], () => { syncLevels(); renderBed(); renderExport(); }));
      const tr = transport();
      // Playback started on another screen keeps its playhead here.
      if (tr?.playing) view.setPlayheadSource(() => (tr.playing ? tr.position() : null));
      if (tr?.addEventListener) {
        d.on(tr, 'tick', (e) => updateClock(e.detail?.pos));
        d.on(tr, 'state', (e) => {
          const playing = e.detail?.playing ?? tr.playing;
          if (!playing) {
            mode = null;
            view?.setPlayheadSource(null);
            view?.setPlayhead(null);
            updateClock(tr.position());
          }
          renderTransport();
        });
      }
    },
    unmount() {
      if (transport()?.playing) { try { transport().stop(); } catch { /* stopped */ } }
      mode = null;
      view?.setPlayheadSource(null);
      view?.setPlayhead(null);
      d.dispose();
    },
    destroy() {
      d.dispose();
      melodyView.dispose();
      bedView.dispose();
      midiDrop.dispose();
      exporting?.controller.abort();
      for (const x of exportsByKind.values()) if (x.url) URL.revokeObjectURL(x.url);
      exportsByKind.clear();
      lastExport = null;
      view?.dispose();
      view = null;
    },
    onKey,
    // For the e2e and the shell's debugging.
    get lastExport() { return lastExport; },
    /** Every kept export, newest first: [{ url, name, blob, kind, ms, seq }]. */
    get exports() { return [...exportsByKind.values()].sort((a, b) => b.seq - a.seq); },
    get fitVerdicts() { return fitVerdicts; },
  };
}
