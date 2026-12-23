// Setup confirmation (spec "Setup confirmation"): one screen that sums up the
// song and clip analyses before the editor opens. Everything on it stays
// editable later; Confirm opens the editor on sections 1 and 2 with the
// cursor on the first beat and the pointer on the first syllable.
import { h, fill, Disposer, toast, loadCss, autoCanvas, rafThrottle, fmtTime, fileDrop } from '../dom.js';
import { peaksOf } from '../canvas/peaks.js';
import { inferMeter } from '../../core/gridEdit.js';
import { stepOptions, stepLabel } from '../../core/positions.js';
import { syllabify } from '../../speech/syllabify.js';
import { decodeFile, sumBuffers } from '../../audio/decode.js';
import { safeFileName, uniqueName } from '../../store/projectStore.js';
import { nameToPc } from '../../core/music.js';
import { effectiveSettings } from '../../core/project.js';

if (typeof document !== 'undefined') loadCss(new URL('./setup.css', import.meta.url));

const PITCH_MODES = [
  ['chord', 'Chord', 'The tone of the bar’s chord nearest the spoken pitch (default)'],
  ['keysnap', 'Key-snap', 'The scale tone nearest the spoken pitch'],
  ['melody', 'Melody (opt-in)', 'The melody note at the position; needs a MIDI file or the detected melody (Mix tab)'],
  ['manual', 'Manual', 'The spoken pitch plus a chosen offset'],
  ['natural', 'Natural', 'No pitch shift'],
];
const LENGTH_MODES = [
  ['natural', 'Natural', 'Each syllable plays its natural length, then rests until the next one (default)'],
  ['stretch', 'Stretch', 'Each syllable is stretched to fill the space up to the next one'],
  ['overlap', 'Overlap', 'Each syllable plays at its natural length and rings over later ones'],
];
const AUDIO_ACCEPT = '.wav,.flac,.mp3,.ogg,.oga,.opus,.m4a,.mp4,.aac,.webm,.aif,.aiff,audio/*';
const pct = (x) => `${Math.round(x * 100)}%`;
/**
 * Spec "Grid verification": a grid counts as aligned once the user has
 * auditioned it. Hearing the click this long without stopping it (a couple
 * of bars at any usual tempo) counts as that audition.
 */
export const AUDITION_VERIFY_MS = 4000;
const NO_TRANSPORT_HINT = 'Audio playback is not available yet, so the click cannot play.';

/** Facts about the grid the song panel shows (pure: song + BeatGrid). */
export function songFacts(song, grid) {
  const meter = inferMeter(song.beats);
  const bars = grid.bars();
  const full = bars.filter((b) => !b.pickup);
  // The last bar may be cut short by the recording's end; it is not an irregular bar.
  const irregular = full.slice(0, -1).filter((b) => b.meter !== meter).length;
  const sections = (song.sections || []).map((s, i) => {
    const t0 = grid.timeAt(s.start_beat), t1 = grid.timeAt(s.end_beat);
    const barCount = full.filter((b) => b.startPos >= s.start_beat - 1e-6 && b.startPos < s.end_beat - 1e-6).length;
    return {
      index: i, label: s.label, start: s.start_beat, end: s.end_beat, beats: s.end_beat - s.start_beat,
      bars: barCount, startBar: grid.barAt(s.start_beat).number, t0, t1, seconds: t1 - t0,
      repeatOf: s.repeat_of != null && s.repeat_of !== i ? song.sections[s.repeat_of]?.label ?? null : null,
    };
  });
  const bpm = song.bpm || (grid.count > 1 ? 60 / ((grid.times[grid.count - 1] - grid.times[0]) / (grid.count - 1)) : null);
  return { meter, timeSignature: `${meter}/4`, irregular, barCount: full.length, sections, bpm };
}

// ---- song edits (pure; Setup writes their results through state.setSongField) ----

/** Tonic choices, one spelling per pitch class (a song's own spelling is kept, see tonicOptions). */
export const TONIC_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
export const SCALE_NAMES = ['major', 'minor'];
/** Below this mode confidence the analysis could not tell major from minor on the tonic. */
export const MODE_TIE = 0.05;
const pcSafe = (name) => { try { return nameToPc(name); } catch { return null; } };

/** Tonic option names: TONIC_NAMES with the current spelling (e.g. "C#" vs "Db") in its pitch class's place. */
export function tonicOptions(current) {
  const pc = pcSafe(current);
  return TONIC_NAMES.map((n, i) => (pc === i ? current.trim() : n));
}

/**
 * What the Setup KEY tile says about the song key (pure).
 * - tie: the analysis could not pick major or minor (mode confidence ~0),
 *   so the tile names both instead of only the losing-by-nothing one.
 * - regionsCover: key regions cover the whole song, so the pitch modes read
 *   the regions and the song key only names the song.
 * @returns {{ value: string, chip: string|null, chipClass: string, note: string, tie: boolean, regionsCover: boolean }}
 */
export function keyHeadline(key, regions = [], songEndBeat = null) {
  const k = key || {};
  const regs = Array.isArray(regions) ? regions : [];
  const covered = regs.length > 0 && regs[0].start_beat <= 1e-6
    && regs.every((r, i) => i === 0 || Math.abs(r.start_beat - regs[i - 1].end_beat) < 1e-6)
    && (songEndBeat == null || regs[regs.length - 1].end_beat >= songEndBeat - 1e-6);
  const value = k.tonic ? `${k.tonic} ${k.scale || 'major'}` : '–';
  const conf = Number.isFinite(k.confidence) ? k.confidence : null;
  const modeConf = Number.isFinite(k.mode_confidence) ? k.mode_confidence : null;
  const other = (k.scale || 'major') === 'minor' ? 'major' : 'minor';
  const modeTie = modeConf != null && modeConf < MODE_TIE;
  const tie = !k.edited && !!k.tonic && (modeTie || (conf != null && conf < MODE_TIE));
  let chip = null, chipClass = '';
  if (k.edited) { chip = 'set by you'; chipClass = '.good'; }
  else if (tie) { chip = modeTie ? `${pct(conf ?? 0)}: a tie with ${k.tonic} ${other}` : `${pct(conf ?? 0)}: tied with another key`; chipClass = '.warn'; }
  else if (conf != null) { chip = `${pct(conf)} confidence`; chipClass = conf < 0.5 ? '.warn' : '.good'; }
  const note = !regs.length ? (chip ? '' : 'confidence unknown')
    : covered ? 'Key-snap uses the key regions below (they cover the song)'
      : 'Key-snap uses the key regions below; this key elsewhere';
  return { value, chip, chipClass, note, tie, regionsCover: covered };
}

/** song.key with a new tonic/scale, marked edited; the first edit keeps the analysis reading. */
export function editedKey(key, tonic, scale) {
  const k = key || {};
  if (k.tonic === tonic && (k.scale || 'major') === scale) return null;
  const analysed = k.analysed ?? (k.tonic ? { tonic: k.tonic, scale: k.scale, confidence: k.confidence ?? null, mode_confidence: k.mode_confidence ?? null } : null);
  return { tonic, scale, edited: true, ...(analysed ? { analysed } : {}) };
}

/** song.key_regions with region i re-keyed (a new array), or null when nothing changes. */
export function editedRegions(regions, i, tonic, scale) {
  const r = regions?.[i];
  if (!r || pcSafe(tonic) === null || !SCALE_NAMES.includes(scale)) return null;
  const k = editedKey(r, tonic, scale);
  if (!k) return null;
  return regions.map((x, j) => (j === i ? { start_beat: x.start_beat, end_beat: x.end_beat, ...k } : x));
}

/** song.sections with section i relabelled (a new array), or null for an empty or unchanged label. */
export function relabelSection(sections, i, label) {
  const v = String(label ?? '').trim();
  if (!sections?.[i] || !v || v === sections[i].label) return null;
  return sections.map((s, j) => (j === i ? { ...s, label: v } : s));
}

/**
 * song.sections with section i starting at `beat` (the previous section now
 * ends there), or null when it would not leave both sections at least one
 * beat long, or for the first section (it starts with the song).
 */
export function moveSectionStart(sections, i, beat) {
  if (!(i > 0) || !sections?.[i] || !Number.isFinite(beat)) return null;
  const prev = sections[i - 1], cur = sections[i];
  if (Math.abs(beat - cur.start_beat) < 1e-9) return null;
  if (!(beat >= prev.start_beat + 1 - 1e-9 && beat <= cur.end_beat - 1 + 1e-9)) return null;
  return sections.map((s, j) => (j === i - 1 ? { ...s, end_beat: beat } : j === i ? { ...s, start_beat: beat } : s));
}

/** Fill percent text → fraction (5–400 %), or null. */
export function parseFillPct(text) {
  const v = Number(String(text ?? '').replace('%', '').trim());
  if (String(text ?? '').trim() === '' || !Number.isFinite(v) || v < 5 || v > 400) return null;
  return Math.round(v) / 100;
}

/** Manual offset field text → number within [lo, hi] (integers), or null. */
export function parseOffsetField(text, lo, hi) {
  const t = String(text ?? '').trim();
  const v = Number(t);
  if (t === '' || !Number.isFinite(v)) return null;
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

/**
 * Does a project-default Manual offset (defaults.semitones / cents) reach
 * the render settings? Setup offers the default offset fields only when it
 * does, so a user never types an offset that renders ignore. `es` is the
 * effectiveSettings to probe (injected by tests).
 */
export function defaultOffsetHonoured(es = effectiveSettings) {
  try {
    const s = es({ defaults: { pitch_mode: 'manual', semitones: 1, cents: 1 } }, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
    return s?.semitones === 1 && s?.cents === 1;
  } catch { return false; }
}

/** Show the project-default Manual offset fields? Manual mode, and only if renders honour them. */
export function showDefaultOffset(defaults, es = effectiveSettings) {
  return defaults?.pitch_mode === 'manual' && defaultOffsetHonoured(es);
}

/** Song fields the Song grid's undo entries snapshot and restore (spansBefore / spansAfter). */
export const GRID_SPAN_FIELDS = ['sections', 'chords', 'key_regions'];

export default function create(state, app) {
  const d = new Disposer();
  // Per-panel listeners and canvases, disposed when that panel re-renders.
  const songView = new Disposer(), clipsView = new Disposer(), defaultsView = new Disposer();
  const songPanel = h('section.panel.setup-song');
  const clipsPanel = h('section.panel.setup-clips');
  const defaultsPanel = h('section.panel.setup-defaults');
  const confirmBtn = h('button.btn.primary.big.confirm-btn', { onclick: () => confirm() }, 'Confirm and open the editor');
  const el = h('section.screen.setup-screen', null,
    h('div.page.setup-page', null,
      h('header.setup-head', null,
        h('div.grow', null, h('h1', null, 'Setup'), h('p.muted', null, 'Check both analyses before you start placing. Everything here stays editable later.')),
        confirmBtn),
      h('div.setup-grid', null,
        h('div.col', null, songPanel),
        h('div.col', null, clipsPanel, defaultsPanel)),
    ),
  );
  let clickPlaying = false;
  let auditionTimer = null;
  // Setup's own undo for its song edits (key, key regions, section labels
  // and starts): [{ label, field, before }]. A song change made elsewhere
  // (a grid edit remaps these fields) clears it, so an undo never puts back
  // positions from before a remap.
  const undoStack = [];
  const UNDO_MAX = 50;
  let ownWrite = false;

  function editSong(field, value, label) {
    if (value == null || !state.isOpen) return;
    undoStack.push({ label, field, before: state.song[field], after: value });
    if (undoStack.length > UNDO_MAX) undoStack.shift();
    ownWrite = true;
    // A grid undo never reverts this edit: the Song grid's history records
    // the identity of the GRID_SPAN_FIELDS arrays it left, and setSongField
    // installs a new array, so that history reads as stale and is cleared.
    try { state.setSongField(field, value); } finally { ownWrite = false; }
  }

  function undo() {
    const u = undoStack.pop();
    if (!u || !state.isOpen) return false;
    // Changed since (a grid edit while Setup was not shown remaps these
    // fields into new arrays, as does a reload): the snapshot is stale.
    if (state.song[u.field] !== u.after) {
      undoStack.length = 0;
      renderSong();
      toast('Nothing to undo: the song changed elsewhere since that edit', 'error');
      return false;
    }
    ownWrite = true;
    try { state.setSongField(u.field, u.before); } finally { ownWrite = false; }
    toast(`Undid: ${u.label}`);
    return true;
  }

  function stopAuditionTimer() { clearTimeout(auditionTimer); auditionTimer = null; }
  function startAuditionTimer() {
    stopAuditionTimer();
    if (state.song?.grid_verified) return;
    auditionTimer = setTimeout(() => {
      auditionTimer = null;
      if (clickPlaying && state.isOpen && !state.song.grid_verified) state.setSongField('grid_verified', true);
    }, AUDITION_VERIFY_MS);
  }

  // ---- song --------------------------------------------------------------------

  function renderSong() {
    songView.dispose();
    const view = songView;
    const song = state.song;
    const facts = songFacts(song, state.grid);
    const key = song.key || {};
    const regions = song.key_regions || [];
    const head = keyHeadline(key, regions, state.grid.count ? state.grid.count - 1 : null);
    const a = song.analysis || {};
    const title = h('input.song-title', { type: 'text', value: song.title || '', placeholder: 'Song title', spellcheck: false, title: 'Song title (editable)' });
    view.on(title, 'change', () => { const v = title.value.trim(); if (v && v !== song.title) state.setSongField('title', v); });
    const transport = state.services.transport;
    const playBtn = h('button.btn.click-btn', { disabled: !transport, title: transport ? '' : NO_TRANSPORT_HINT, onclick: () => toggleClick() }, clickPlaying ? '■ Stop' : '▶ Play the grid click');
    const last = undoStack[undoStack.length - 1];
    const undoBtn = h('button.btn.small.setup-undo', {
      disabled: !last, title: last ? `Undo: ${last.label} (Ctrl+Z)` : 'Nothing to undo (key and section edits made here can be undone)',
      onclick: () => undo(),
    }, last ? `↶ Undo ${last.label}` : '↶ Undo');

    // The song key: editable tonic and scale. The analysis reading stays in key.analysed.
    const keyPick = keySelects(key, 'song-key', (tonic, scale) => editSong('key', editedKey(key, tonic, scale), `key → ${tonic} ${scale}`));
    const keyNote = h('div.note', null,
      head.chip ? h(`span.chip${head.chipClass}`, { title: head.tie ? 'The analysis could not tell major from minor on this tonic' : 'Key confidence from the analysis' }, head.chip) : null,
      head.note ? h('span.key-pointer', null, head.chip ? ` ${head.note}` : head.note) : null);
    const keyFact = h('div.fact.fact-key', { title: key.analysed ? `Analysis read ${key.analysed.tonic} ${key.analysed.scale}` : '' },
      h('div.k', null, 'Key'), h('div.v.key-edit', { dataset: { key: head.value } }, keyPick), keyNote);

    const regionRows = regions.map((r, i) => {
      const pick = keySelects(r, `region-${i}`, (tonic, scale) => editSong('key_regions', editedRegions(regions, i, tonic, scale), `region ${i + 1} key → ${tonic} ${scale}`));
      const rc = Number.isFinite(r.confidence) ? r.confidence : null;
      return h('span.key-region', { dataset: { region: String(i) } }, pick,
        h('span.muted.num', null, ` beats ${r.start_beat}–${r.end_beat}`),
        r.edited ? h('span.chip.good', null, 'set by you')
          : rc != null ? h(`span.chip${rc < 0.5 ? '.warn' : ''}`, { title: 'Region key confidence from the analysis' }, pct(rc)) : null);
    });

    fill(songPanel,
      h('div.song-head', null,
        h('div.grow', null, title, h('div.muted.small', null, [song.artist, song.audio].filter(Boolean).join(' · '))),
        undoBtn,
        song.grid_verified ? h('span.chip.good', null, 'Grid verified')
          : h('span.chip.warn', { title: `Play the click (${AUDITION_VERIFY_MS / 1000} s marks it verified) and correct the grid before placing` }, 'Grid not verified')),
      h('div.facts', null,
        fact('BPM', facts.bpm ? facts.bpm.toFixed(1) : '–', 'bpm', a.tempo_confidence != null ? `tempo confidence ${pct(a.tempo_confidence)}` : ''),
        fact('Time signature', facts.timeSignature, 'meter', facts.irregular ? `${facts.irregular} bar${facts.irregular === 1 ? '' : 's'} in another meter` : `${facts.barCount} bars`),
        keyFact,
        fact('Length', fmtTime(song.duration_s), 'duration', `${state.grid.count} beats`),
        fact('Tuning', Number.isFinite(song.tuning_cents) ? `${song.tuning_cents > 0 ? '+' : ''}${song.tuning_cents.toFixed(1)} ¢` : '–', 'tuning', 'from A440'),
      ),
      regions.length ? h('div.key-regions.small', null,
        h('span.muted', { title: 'Key-snap, and Chord where a bar has no chord, read the key region at each position; the song key only where no region covers' }, 'Key regions (used by Key-snap and the no-chord fallback): '),
        regionRows) : null,
      h('div.click-row', null,
        playBtn,
        transport ? h('span.muted.small', null, 'Every beat clicks over the song; the clicks should sit on the music.')
          : h('span.muted.small.hint-absent', null, NO_TRANSPORT_HINT),
        h('span.spacer'),
        h('button.link', { onclick: () => app.show('grid') }, 'Correct the grid →')),
      a.downbeat_confidence != null ? h('div.muted.small.conf-line', null,
        `Analysis confidence: downbeats ${pct(a.downbeat_confidence)} · meter ${pct(a.meter_confidence ?? 0)} · sections ${pct(a.structure_confidence ?? 0)}`) : null,
      h('h3.sub-head', null, `Sections (${facts.sections.length})`, h('span.muted.small.sub-hint', null, ' Labels and start bars are editable; propagation matches sections by label.')),
      h('table.data.sections-table', null,
        h('thead', null, h('tr', null, h('th', null, '#'), h('th', null, 'Label'), h('th.num', null, 'Bar'), h('th.num', null, 'Starts'),
          h('th.num', null, 'Bars'), h('th.num', null, 'Beats'), h('th.num', null, 'Length'), h('th', null, ''))),
        h('tbody', null, facts.sections.map((s) => h('tr', { dataset: { section: String(s.index) } },
          h('td.muted.num', null, String(s.index + 1)),
          h('td', null, sectionLabelInput(s)),
          h('td.num', null, sectionBarInput(s)),
          h('td.num', null, fmtTime(s.t0)),
          h('td.num', null, String(s.bars)),
          h('td.num', null, Number.isInteger(s.beats) ? String(s.beats) : s.beats.toFixed(2)),
          h('td.num', null, `${s.seconds.toFixed(1)} s`),
          h('td.muted.small', null, s.repeatOf ? `repeats ${s.repeatOf}` : ''))))),
    );

    function sectionLabelInput(s) {
      const input = h('input.section-label.section-chip', { type: 'text', value: s.label ?? '', maxlength: 24, spellcheck: false, title: 'Section label (editable)', 'aria-label': `Section ${s.index + 1} label` });
      view.on(input, 'change', () => {
        const next = relabelSection(state.song.sections, s.index, input.value);
        if (next) editSong('sections', next, `label ${s.label} → ${input.value.trim()}`);
        else input.value = s.label ?? '';
      });
      return input;
    }

    function sectionBarInput(s) {
      if (s.index === 0) return h('span.bar-fixed', { title: 'The first section starts with the song' }, String(s.startBar));
      const input = h('input.section-bar', { type: 'number', value: String(s.startBar), step: 1, min: 1, title: 'Bar this section starts on (editable; the previous section ends there)', 'aria-label': `Section ${s.index + 1} start bar` });
      view.on(input, 'change', () => {
        const n = Math.round(Number(input.value));
        const bar = state.grid.bars().find((b) => b.number === n);
        const next = bar ? moveSectionStart(state.song.sections, s.index, bar.startPos) : null;
        if (next) editSong('sections', next, `${s.label} start → bar ${n}`);
        else {
          input.value = String(s.startBar);
          if (n !== s.startBar) toast(bar ? `Bar ${n} cannot start ${s.label}: it must come after the previous section's start and before this section's end` : `There is no bar ${n}`, 'error');
        }
      });
      return input;
    }

    function keySelects(k, id, onPick) {
      const tonic = h(`select.key-tonic#${id}-tonic`, { 'aria-label': 'Tonic' }, tonicOptions(k.tonic || '').map((n) => h('option', { value: n, selected: pcSafe(n) === pcSafe(k.tonic || '') }, n)));
      if (!k.tonic) tonic.prepend(h('option', { value: '', selected: true }, '–'));
      const scale = h(`select.key-scale#${id}-scale`, { 'aria-label': 'Scale' }, SCALE_NAMES.map((n) => h('option', { value: n, selected: (k.scale || 'major') === n }, n)));
      const pick = () => { if (tonic.value) onPick(tonic.value, scale.value); };
      view.on(tonic, 'change', pick);
      view.on(scale, 'change', pick);
      return h('span.key-pick', null, tonic, scale);
    }
  }

  function fact(label, value, cls, note) {
    return h(`div.fact.fact-${cls}`, null, h('div.k', null, label), h('div.v', null, value), note ? h('div.note', null, note) : null);
  }

  async function toggleClick() {
    const t = state.services.transport;
    if (!t) return;
    try {
      if (clickPlaying || t.playing) {
        t.stop();
        clickPlaying = false;
        stopAuditionTimer();
      } else {
        // Soloed like the Song grid screen: placed vocals would sound over the
        // grid being checked.
        await t.play({ from: 0, to: null, loop: false, solo: 'song', metronome: true });
        clickPlaying = true;
        startAuditionTimer();
      }
    } catch (e) {
      clickPlaying = false;
      stopAuditionTimer();
      toast(`Playback failed: ${e.message}`, 'error');
    }
    renderSong();
  }

  // ---- clips ---------------------------------------------------------------------

  function renderClips() {
    clipsView.dispose();
    const list = state.clips;
    fill(clipsPanel,h('div.row', null, h('h2', null, `Clips (${list.length})`), h('span.spacer'),
      h('button.link', { onclick: () => app.show('clips') }, 'Open the slice editor →')));
    if (!list.length) {
      clipsPanel.append(h('p.muted', null, 'No speech clip yet. Add one in the Map voice tab.'));
      return;
    }
    list.forEach((c, i) => {
      const json = c.json;
      const expected = syllabify(json.transcript || '').syllables.length;
      const words = json.syllables.filter((s) => (s.kind ?? 'word') === 'word').length;
      const regions = json.syllables.length - words;
      // A clip with no syllables yet (New project and Add clip make them so): its words are typed in Clips.
      // The test the Editor uses (tray, inspector, status), so the screens agree.
      const unlabelled = !json.syllables.length;
      const color = `var(--clip-${(i % 8) + 1})`;
      const canvas = h('canvas.slice-strip', { title: 'Slices: label, cut and anchor' });
      const card = h('div.clip-card', { style: { '--clip-color': color }, dataset: { clip: json.id } },
        h('div.row.clip-card-head', null,
          h('span.clip-swatch'),
          h('strong', null, `Clip ${i + 1}`),
          h('span.muted.small.clip-file', { title: json.audio }, json.audio),
          h('span.spacer'),
          h('span.syl-total.num', null, `${json.syllables.length} syllable${json.syllables.length === 1 ? '' : 's'}`),
          expected && words !== expected
            ? h('span.chip.warn', { title: 'The slice count and the transcript disagree; fix the cuts in the slice editor' }, `${words} slices for ${expected} in the transcript`)
            : null,
          regions ? h('span.chip', null, `${regions} region${regions === 1 ? '' : 's'}`) : null,
          h('button.btn.small.edit-slices', { onclick: () => app.show('clips', { clipId: json.id }) }, unlabelled ? 'Label words' : 'Edit slices')),
        h('div.transcript-line', null, json.transcript ? `“${json.transcript}”`
          : unlabelled ? h('span.warn-text.label-hint', null, 'No words yet: label this clip in the Map voice tab (its words are found for you to type)')
            : h('span.muted', null, 'No transcript')),
        canvas);
      clipsPanel.append(card);
      drawStrip(canvas, c, color);
    });
  }

  function drawStrip(canvas, clip, colorVar) {
    const peaks = peaksOf(clip.buffer);
    // Speech clips sit well below full scale; draw them at a readable height.
    let peak = 0;
    for (const v of clip.mono) { const a = v < 0 ? -v : v; if (a > peak) peak = a; }
    const gain = peak > 1e-4 ? Math.min(12, 0.95 / peak) : 1;
    const color = getComputedStyle(clipsPanel).getPropertyValue(colorVar.slice(4, -1)).trim() || '#5aa9ff';
    let ac = null;
    const draw = rafThrottle(() => {
      if (!ac) return;
      const { ctx, width: w, height: hgt } = ac;
      const dur = clip.buffer.duration || 1;
      const x = (t) => (t / dur) * w;
      ctx.clearRect(0, 0, w, hgt);
      ctx.fillStyle = '#0f1116';
      ctx.fillRect(0, 0, w, hgt);
      const syls = clip.json.syllables;
      syls.forEach((s, k) => {
        ctx.fillStyle = k % 2 ? 'rgba(255,255,255,0.035)' : 'rgba(255,255,255,0.075)';
        ctx.fillRect(x(s.start), 0, Math.max(1, x(s.end) - x(s.start)), hgt);
      });
      peaks.draw(ctx, { x: 0, y: 14, w, h: hgt - 16, t0: 0, t1: dur, color: `${color}aa`, gain });
      ctx.font = '11px system-ui, sans-serif';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'center';
      for (const s of syls) {
        const x0 = x(s.start), x1 = x(s.end);
        ctx.fillStyle = 'rgba(230,233,239,0.55)';
        ctx.fillRect(Math.round(x0), 0, 1, hgt);
        ctx.fillStyle = '#ffe066';
        ctx.fillRect(Math.round(x(s.anchor)), 12, 1, hgt - 12);
        ctx.fillStyle = '#e6e9ef';
        if (x1 - x0 > 14) ctx.fillText(s.label || '·', (x0 + x1) / 2, 2, x1 - x0 - 4);
      }
      if (syls.length) { ctx.fillStyle = 'rgba(230,233,239,0.55)'; ctx.fillRect(Math.round(x(syls[syls.length - 1].end)) - 1, 0, 1, hgt); }
    });
    ac = autoCanvas(canvas, () => draw());
    clipsView.add(() => ac.dispose());
    draw();
  }

  // ---- defaults ------------------------------------------------------------------

  function renderDefaults() {
    defaultsView.dispose();
    const view = defaultsView;
    const p = state.project;
    const def = p.defaults;
    const pitch = h('select#default-pitch', null, PITCH_MODES.map(([v, label, tip]) => h('option', { value: v, selected: def.pitch_mode === v, title: tip }, label)));
    view.on(pitch, 'change', () => state.setDefaults({ pitch_mode: pitch.value }));
    const lengthBtns = h('div.segmented', { role: 'radiogroup' }, LENGTH_MODES.map(([v, label, tip]) => h('button.btn', {
      class: `btn${def.length_mode === v ? ' active' : ''}`, title: tip, role: 'radio', 'aria-checked': String(def.length_mode === v), dataset: { mode: v },
      onclick: () => state.setDefaults({ length_mode: v }),
    }, label)));
    const step = h('select#default-step', null, stepOptions.map((o) => h('option', { value: String(o.beats), selected: Math.abs(def.step - o.beats) < 1e-9 }, o.label)));
    if (!stepOptions.some((o) => Math.abs(def.step - o.beats) < 1e-9)) step.prepend(h('option', { value: String(def.step), selected: true }, stepLabel(def.step)));
    view.on(step, 'change', () => {
      const v = Number(step.value);
      state.setDefaults({ step: v });
      // The editor opens with this step too.
      state.act('setStep', v);
    });
    const mix = p.mix;
    const bedNames = mix.bed_files?.length ? mix.bed_files : mix.bed_file ? [mix.bed_file] : [];
    const hasBed = !!state.bedBuffer;
    const usesBed = hasBed && mix.bed !== 'song';
    const bedLabel = bedNames.length > 1 ? `${bedNames.length} stems, summed` : bedNames[0] || 'instrumental';
    const bedSong = h('label.radio', null, h('input', { type: 'radio', name: 'bed', value: 'song', checked: !usesBed }), 'The song');
    const bedFile = h('label.radio', { class: `radio${hasBed ? '' : ' disabled'}`, title: hasBed ? bedNames.join(', ') : 'Load an instrumental first' },
      h('input', { type: 'radio', name: 'bed', value: 'file', checked: usesBed, disabled: !hasBed }), hasBed ? `Instrumental (${bedLabel})` : 'Instrumental');
    for (const r of [bedSong, bedFile]) {
      const input = r.querySelector('input');
      view.on(input, 'change', () => { if (input.checked) state.setMix({ bed: input.value }); });
    }
    // Manual offset (spec "Manual: source pitch plus a chosen offset in
    // semitones and cents"): the project default, used by every placement
    // without its own offset. Shown only when Manual is the default mode.
    const manual = def.pitch_mode === 'manual';
    // Only offered when renders read it (see defaultOffsetHonoured); until
    // then Manual takes its offset per placement in the Editor's inspector.
    const offsetHonoured = defaultOffsetHonoured();
    const semis = h('input#default-semis', { type: 'number', min: -48, max: 48, step: 1, value: String(def.semitones ?? 0), title: 'Semitones added to the spoken pitch' });
    const cents = h('input#default-cents', { type: 'number', min: -100, max: 100, step: 1, value: String(def.cents ?? 0), title: 'Cents added to the spoken pitch' });
    view.on(semis, 'change', () => { const v = parseOffsetField(semis.value, -48, 48); if (v === null) semis.value = String(def.semitones ?? 0); else state.setDefaults({ semitones: v }); });
    view.on(cents, 'change', () => { const v = parseOffsetField(cents.value, -100, 100); if (v === null) cents.value = String(def.cents ?? 0); else state.setDefaults({ cents: v }); });
    // Stretch fill (spec "Length": default 100 %, 50 % for staccato).
    const fillPct = h('input#default-fill', { type: 'number', min: 5, max: 400, step: 5, value: String(Math.round((def.fill ?? 1) * 100)), title: 'Stretch fills this share of each slot (100 % default, 50 % staccato)' });
    view.on(fillPct, 'change', () => { const v = parseFillPct(fillPct.value); if (v === null) fillPct.value = String(Math.round((def.fill ?? 1) * 100)); else state.setDefaults({ fill: v }); });
    // Formant preservation (spec "Pitch": on by default; off gives the chipmunk or giant effect).
    const formant = h('select#default-formant', null,
      h('option', { value: 'on', selected: def.formant_preserve !== false }, 'Preserve'),
      h('option', { value: 'off', selected: def.formant_preserve === false }, 'Off (chipmunk / giant)'));
    view.on(formant, 'change', () => state.setDefaults({ formant_preserve: formant.value === 'on' }));

    const loadBed = h('div.load-bed', { title: 'Load an instrumental, or several stems to sum' }, hasBed ? 'Replace instrumental…' : 'Load instrumental…');
    const drop = fileDrop(loadBed, { accept: AUDIO_ACCEPT, multiple: true, onFiles: loadStems, id: 'setup-bed-input' });
    view.add(drop.dispose);

    fill(defaultsPanel,
      h('h2', null, 'Project defaults'),
      h('div.defaults-grid', null,
        h('label.field', null, 'Pitch mode', pitch),
        h('div.field', null, h('span', null, 'Length mode'), lengthBtns),
        manual && offsetHonoured ? h('div.field.manual-field', null, h('span', null, 'Manual offset'),
          h('div.offset-pair', null, h('label.offset', null, semis, h('span', null, 'st')), h('label.offset', null, cents, h('span', null, '¢'))),
          h('span.small.faint', null, 'Placements with their own offset keep it')) : null,
        manual && !offsetHonoured ? h('div.field.manual-field.manual-note#default-offset-note', null, h('span', null, 'Manual offset'),
          h('span.small.faint', null, 'Set per placement in the Editor (select a placement, then st / ¢ in the inspector). Without one a placement keeps its spoken pitch.')) : null,
        h('label.field', null, 'Step', step),
        h('label.field', null, h('span', null, 'Fill (Stretch)'), h('span.offset', null, fillPct, h('span', null, '%'))),
        h('label.field', null, 'Formants', formant),
        h('div.field.bed-field', null, h('span', null, 'Bed'), h('div.bed-options', null, bedSong, bedFile, loadBed))),
      def.pitch_mode === 'melody' && !p.melody?.source
        ? h('p.warn-text.small', null, 'Melody mode has no melody source yet: every placement uses the Chord target until you pick a MIDI file or the detected melody in the Mix tab.') : null,
    );
  }

  async function loadStems(files) {
    const rate = state.songBuffer?.sampleRate;
    try {
      const buffers = await Promise.all(files.map((f) => decodeFile(f, { sampleRate: rate })));
      const taken = new Set([...Object.keys(state.files), ...Object.keys(state.textFiles())]);
      // The bed being replaced frees its names.
      for (const n of [...(state.project.mix.bed_files || []), state.project.mix.bed_file].filter(Boolean)) taken.delete(n);
      const stems = files.map((file) => { const fileName = uniqueName(safeFileName(file.name), taken); taken.add(fileName); return { fileName, file }; });
      state.setBed(sumBuffers(buffers), { stems });
      toast(files.length > 1 ? `Bed: ${files.length} stems summed` : `Bed: ${files[0].name}`);
    } catch (e) {
      toast(e.message, 'error', 6000);
    }
  }

  // ---- confirm -------------------------------------------------------------------

  async function confirm() {
    if (clickPlaying) { state.services.transport?.stop(); clickPlaying = false; stopAuditionTimer(); }
    state.act('setCursor', 0);
    for (const c of state.clips) state.act('setPointer', c.json.id, 0);
    state.setViewSection(0);
    // A fresh editor: a cached one keeps its own zoom (whole song, one beat),
    // and the spec opens on sections 1 and 2.
    await app.show('editor', { fresh: true, tap: !state.project.events.length });
  }

  function disposeViews() { songView.dispose(); clipsView.dispose(); defaultsView.dispose(); }

  function renderAll() {
    disposeViews();
    if (!state.isOpen) return;
    renderSong();
    renderClips();
    renderDefaults();
  }

  return {
    el,
    title: 'Setup',
    mount() {
      renderAll();
      d.add(state.subscribe('loaded', () => { undoStack.length = 0; renderAll(); }));
      d.add(state.subscribe('song', (detail) => {
        // Another screen's song change (a grid edit remaps sections and key
        // regions) makes Setup's snapshots stale. Title and the verified
        // flag touch nothing Setup's undo restores.
        if (!ownWrite && !['title', 'grid_verified'].includes(detail?.reason)) undoStack.length = 0;
        renderSong();
      }));
      d.add(state.subscribe('clips', () => renderClips()));
      d.add(state.subscribe(['project', 'mix', 'bed'], () => renderDefaults()));
      const t = state.services.transport;
      if (t?.addEventListener) {
        // The transport reports every start/stop as 'state' {playing}; the
        // song ending (or any other stop) puts the button back.
        d.on(t, 'state', (e) => { if (clickPlaying && !(e.detail?.playing ?? t.playing)) { clickPlaying = false; stopAuditionTimer(); renderSong(); } });
      }
    },
    unmount() {
      if (clickPlaying) { try { state.services.transport?.stop(); } catch { /* already stopped */ } clickPlaying = false; }
      stopAuditionTimer();
      d.dispose();
      disposeViews();
    },
    onKey(e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { confirm(); return true; }
      if ((e.key === 'z' || e.key === 'Z') && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) { undo(); return true; }
      return false;
    },
    confirm,
    undo,
  };
}
