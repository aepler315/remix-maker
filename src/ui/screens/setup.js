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

loadCss(new URL('./setup.css', import.meta.url));

const PITCH_MODES = [
  ['chord', 'Chord', 'The tone of the bar’s chord nearest the spoken pitch (default)'],
  ['keysnap', 'Key-snap', 'The scale tone nearest the spoken pitch'],
  ['melody', 'Melody (opt-in)', 'The melody note at the position; needs a MIDI file or the detected melody (Mix tab)'],
  ['manual', 'Manual', 'The spoken pitch plus a chosen offset'],
  ['natural', 'Natural', 'No pitch shift'],
];
const LENGTH_MODES = [
  ['stretch', 'Stretch', 'Each syllable is fitted to its slot (default)'],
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
    const keyConf = Number.isFinite(key.confidence) ? key.confidence : null;
    const regions = song.key_regions || [];
    const a = song.analysis || {};
    const title = h('input.song-title', { type: 'text', value: song.title || '', placeholder: 'Song title', spellcheck: false, title: 'Song title (editable)' });
    view.on(title, 'change', () => { const v = title.value.trim(); if (v && v !== song.title) state.setSongField('title', v); });
    const transport = state.services.transport;
    const playBtn = h('button.btn.click-btn', { disabled: !transport, title: transport ? '' : NO_TRANSPORT_HINT, onclick: () => toggleClick() }, clickPlaying ? '■ Stop' : '▶ Play the grid click');
    fill(songPanel,
      h('div.song-head', null,
        h('div.grow', null, title, h('div.muted.small', null, [song.artist, song.audio].filter(Boolean).join(' · '))),
        song.grid_verified ? h('span.chip.good', null, 'Grid verified')
          : h('span.chip.warn', { title: `Play the click (${AUDITION_VERIFY_MS / 1000} s marks it verified) and correct the grid before placing` }, 'Grid not verified')),
      h('div.facts', null,
        fact('BPM', facts.bpm ? facts.bpm.toFixed(1) : '–', 'bpm', a.tempo_confidence != null ? `tempo confidence ${pct(a.tempo_confidence)}` : ''),
        fact('Time signature', facts.timeSignature, 'meter', facts.irregular ? `${facts.irregular} bar${facts.irregular === 1 ? '' : 's'} in another meter` : `${facts.barCount} bars`),
        fact('Key', key.tonic ? `${key.tonic} ${key.scale}` : '–', 'key',
          keyConf != null ? h(`span.chip${keyConf < 0.5 ? '.warn' : '.good'}`, { title: 'Key confidence from the analysis' }, `${pct(keyConf)} confidence`) : 'confidence unknown'),
        fact('Length', fmtTime(song.duration_s), 'duration', `${state.grid.count} beats`),
        fact('Tuning', Number.isFinite(song.tuning_cents) ? `${song.tuning_cents > 0 ? '+' : ''}${song.tuning_cents.toFixed(1)} ¢` : '–', 'tuning', 'from A440'),
      ),
      regions.length > 1 ? h('div.key-regions.small', null, h('span.muted', null, 'Key regions: '),
        regions.map((r, i) => h('span.key-region', null, i ? ' · ' : '',
          `${r.tonic} ${r.scale} `, h('span.muted.num', null, `beats ${r.start_beat}–${r.end_beat}${Number.isFinite(r.confidence) ? `, ${pct(r.confidence)}` : ''}`)))) : null,
      h('div.click-row', null,
        playBtn,
        transport ? h('span.muted.small', null, 'Every beat clicks over the song; the clicks should sit on the music.')
          : h('span.muted.small.hint-absent', null, NO_TRANSPORT_HINT),
        h('span.spacer'),
        h('button.link', { onclick: () => app.show('grid') }, 'Correct the grid →')),
      a.downbeat_confidence != null ? h('div.muted.small.conf-line', null,
        `Analysis confidence: downbeats ${pct(a.downbeat_confidence)} · meter ${pct(a.meter_confidence ?? 0)} · sections ${pct(a.structure_confidence ?? 0)}`) : null,
      h('h3.sub-head', null, `Sections (${facts.sections.length})`),
      h('table.data.sections-table', null,
        h('thead', null, h('tr', null, h('th', null, '#'), h('th', null, 'Label'), h('th.num', null, 'Bar'), h('th.num', null, 'Starts'),
          h('th.num', null, 'Bars'), h('th.num', null, 'Beats'), h('th.num', null, 'Length'), h('th', null, ''))),
        h('tbody', null, facts.sections.map((s) => h('tr', null,
          h('td.muted.num', null, String(s.index + 1)),
          h('td', null, h('span.section-chip', null, s.label)),
          h('td.num', null, String(s.startBar)),
          h('td.num', null, fmtTime(s.t0)),
          h('td.num', null, String(s.bars)),
          h('td.num', null, Number.isInteger(s.beats) ? String(s.beats) : s.beats.toFixed(2)),
          h('td.num', null, `${s.seconds.toFixed(1)} s`),
          h('td.muted.small', null, s.repeatOf ? `repeats ${s.repeatOf}` : ''))))),
    );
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
        await t.play({ from: 0, to: null, loop: false, solo: null, metronome: true });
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
      clipsPanel.append(h('p.muted', null, 'No speech clip yet. Add one in the Clips tab.'));
      return;
    }
    list.forEach((c, i) => {
      const json = c.json;
      const expected = syllabify(json.transcript || '').syllables.length;
      const words = json.syllables.filter((s) => (s.kind ?? 'word') === 'word').length;
      const regions = json.syllables.length - words;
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
          h('button.btn.small.edit-slices', { onclick: () => app.show('clips', { clipId: json.id }) }, 'Edit slices')),
        h('div.transcript-line', null, json.transcript ? `“${json.transcript}”` : h('span.muted', null, 'No transcript')),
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
    const loadBed = h('div.load-bed', { title: 'Load an instrumental, or several stems to sum' }, hasBed ? 'Replace instrumental…' : 'Load instrumental…');
    const drop = fileDrop(loadBed, { accept: AUDIO_ACCEPT, multiple: true, onFiles: loadStems, id: 'setup-bed-input' });
    view.add(drop.dispose);

    fill(defaultsPanel,
      h('h2', null, 'Project defaults'),
      h('div.defaults-grid', null,
        h('label.field', null, 'Pitch mode', pitch),
        h('div.field', null, h('span', null, 'Length mode'), lengthBtns),
        h('label.field', null, 'Step', step),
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
    await app.show('editor', { fresh: true });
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
      d.add(state.subscribe('loaded', () => renderAll()));
      d.add(state.subscribe('song', () => renderSong()));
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
      return false;
    },
    confirm,
  };
}
