// Tap in: the way syllables get into a song. The editor hosts it.
//
//   ready   the cursor sits on a spot where a voice would come in; Space starts
//   count   one bar of the song with clicks and a countdown (a tap already counts)
//   rec     each press places the next syllable, held until the release
//   review  the take plays back and every block can be edited; Enter goes on
//
// Taps are kept here while the song runs and become one undo step at the end.
// The time of a tap is the song position being heard when the key went down
// (the event's own timestamp, not the time it was handled).

import { chunksOf } from '../../../core/slices.js';
import { h, fill, Disposer, fmtTime, toast } from '../../dom.js';
import { voiceSpots, nextSpot, leadBeats, leadClicks, tapEvents, emptyRepeats } from '../../../core/tapIn.js';
import { predictNext } from '../../../audio/renderer.js';
import { putEvent, removeEvent } from '../../../core/project.js';
import { sectionIndexAt, canonicalPos } from '../../../core/grid.js';

const NUDGE = 1 / 64;
const EPS = 1e-6;

export function createTapIn({ state, app, jump, select, setStatus, onPhase, endPos, copySection }) {
  let phase = null;       // null (closed) | ready | count | rec | review
  let live = null;
  let taps = [];
  let held = null;        // { id, tap }
  let take = null;        // { before, index, spot, from, a, b }
  let run = null;         // { spot, from, index, syllables, voice }

  const kbd = (k) => h('span.key', null, k);
  const btn = (cls, label, title, fn) => h(`button.btn${cls}`, { type: 'button', title, onclick: fn }, label);
  const loop = () => state.loop;
  const transport = () => state.services.transport;
  /** The clip's words (or syllables), as { slice, first, last }. */
  const chunks = () => chunksOf(state.clipById(loop().activeClip)?.json, loop().unit);
  const syllablesOf = () => chunks().map((c) => c.slice);
  /** Which of them the clip's pointer is in. */
  const pointerAt = () => { const p = loop().pointers[loop().activeClip] ?? 0; return Math.max(0, chunks().findIndex((c) => p <= c.last)); };
  const noun = () => (loop().unit === 'word' ? 'word' : 'syllable');
  const voiceEvents = () => state.project.events.filter((e) => e.voice === loop().activeVoice);
  const spots = () => voiceSpots(state.sections, state.grid);

  // ---- DOM ------------------------------------------------------------------

  const where = h('div.tap-where');
  const go = btn('.primary.tap-go', ['I’m ready ', kbd('Space')], 'Start the song one bar before this spot (Space)', () => start());
  const prevSpot = btn('.small.tap-prev', '◀ Earlier spot', 'The spot before (←)', () => stepSpot(-1));
  const nextSpotBtn = btn('.small.tap-next', 'Later spot ▶', 'The spot after (→)', () => stepSpot(1));
  const how = h('p.tap-how');
  const card = h('div.tap-card', { hidden: true }, where, go,
    how,
    h('div.tap-spots', null, prevSpot, nextSpotBtn));
  const number = h('div.tap-count.num');
  const cover = h('div.tap-cover', { hidden: true }, number);

  const words = h('div.tap-words');
  const note = h('div.tap-note', { 'aria-live': 'polite' });
  const keepBtn = btn('.primary.tap-keep', ['Keep, next spot ', kbd('Enter')], 'Keep this take and go to the next spot (Enter)', () => keep());
  const redoBtn = btn('.tap-redo', ['Again ', kbd('Backspace')], 'Throw this take away and record it again (Backspace)', () => again());
  const hearBtn = btn('.tap-hear', ['Hear it ', kbd('Space')], 'Play the take (Space)', () => hear());
  const earlier = btn('.small.tap-earlier', '◀ Earlier', 'Move the whole take 1/64 beat earlier (,)', () => shift(-1));
  const later = btn('.small.tap-later', 'Later ▶', 'Move the whole take 1/64 beat later (.)', () => shift(1));
  const copyBtn = btn('.tap-copy', '', 'Put the same vocals in the sections that repeat this one (C)', () => copy());
  const reviewRow = h('div.tap-review', null, keepBtn, redoBtn, hearBtn, copyBtn, h('span.tap-shift', null, earlier, later));
  const pad = h('button.btn.tap-pad', { type: 'button' }, 'Tap and hold');
  const panel = h('section.tap-panel', { 'aria-label': 'Tap in' }, words, note, reviewRow, pad);

  const press0 = (e) => { if (e.button !== 0) return; e.preventDefault(); e.currentTarget.setPointerCapture?.(e.pointerId); press(`p${e.pointerId}`, e.timeStamp); };
  const release0 = (e) => release(`p${e.pointerId}`, e.timeStamp);
  for (const el of [cover, pad]) {
    el.addEventListener('pointerdown', press0);
    el.addEventListener('pointerup', release0);
    el.addEventListener('pointercancel', release0);
  }

  function setPhase(p) {
    phase = p;
    render();
    onPhase(p);
  }

  function render() {
    if (!phase) { card.hidden = true; cover.hidden = true; }
    if (!phase || !state.isOpen) return;
    const L = loop();
    const syl = syllablesOf();
    const recording = phase === 'count' || phase === 'rec';
    card.hidden = phase !== 'ready' || !syl.length;
    cover.hidden = !recording;
    reviewRow.hidden = phase !== 'review';
    pad.hidden = !recording;
    const next = recording ? run.index + taps.length : pointerAt();
    fill(how, 'Tap ', kbd('Space'), ` on each ${noun()}. Hold it to stretch one.`);
    const list = chunks();
    const from = recording ? run.index : phase === 'review' ? take.index : -1;
    const done = recording ? next : phase === 'review' ? take.index + take.n : -1;
    fill(words, syl.length
      ? syl.map((s, i) => h('button.tap-word', {
        type: 'button', disabled: recording, title: `Start from this ${noun()}`, onclick: () => { state.act('setPointer', L.activeClip, list[i].first); render(); },
        class: `tap-word${from >= 0 && i >= from && i < done ? ' done' : ''}${i === next && phase !== 'review' ? ' next' : ''}`,
      }, s.label))
      : h('span', null, 'This clip has no words yet. ', btn('.primary.small.tap-map', 'Map the voice', 'Type the words of the clip first', () => app.show('clips'))));
    words.querySelector('.next')?.scrollIntoView({ block: 'nearest' });
    if (phase === 'ready') {
      const k = Math.max(0, sectionIndexAt(state.sections, L.cursor));
      const bar = state.grid.barAt(L.cursor);
      fill(where, h('b', null, `Section ${state.sections[k]?.label ?? ''}`), ` · bar ${bar.number} · ${fmtTime(state.grid.timeAt(L.cursor))}`);
      const all = spots();
      prevSpot.disabled = !all.some((s) => s.pos < L.cursor - EPS);
      nextSpotBtn.disabled = !all.some((s) => s.pos > L.cursor + EPS);
      note.textContent = syl.length ? `Starts with “${syl[next]?.label ?? ''}”. Click another ${noun()} to start from it, or the timeline for a different spot.` : '';
    } else if (recording) note.textContent = 'Any letter key works too. Enter ends the take, Backspace starts it over, Esc cancels.';
    else {
      note.textContent = 'Wrong spot? Drag a block to move it, onto another to join them, or by its right edge to change its length. Click one to swap or delete it.';
      const reps = repeats();
      copyBtn.hidden = !reps.length;
      fill(copyBtn, `Copy to ${reps.map((k) => state.sections[k].label).join(', ')} `, kbd('C'));
    }
  }

  // ---- spots ----------------------------------------------------------------

  function stepSpot(dir) {
    const c = loop().cursor;
    const all = spots();
    const s = dir > 0 ? all.find((x) => x.pos > c + EPS) : all.filter((x) => x.pos < c - EPS).at(-1);
    if (s) jump(s.pos);
    render();
  }

  // ---- a take ---------------------------------------------------------------

  /** Song seconds heard at an event's timestamp. */
  function heardAt(stamp) {
    const late = Math.max(0, Math.min(0.25, (performance.now() - (stamp || performance.now())) / 1000));
    return transport().position() - late;
  }

  function start({ spot = loop().cursor, index = null } = {}) {
    const tr = transport();
    const syllables = syllablesOf();
    if (!tr || !syllables.length) return;
    const L = loop(), g = state.grid;
    const lead = leadBeats(g, spot);
    const from = g.timeAt(spot - lead);
    run = { spot, from, lead, syllables, voice: L.activeVoice, clip: L.activeClip, index: index ?? pointerAt(), firsts: chunks().map((c) => c.first) };
    taps = [];
    held = null;
    take = null;
    select(null);
    // Vocals already in this voice would talk over the new ones.
    const old = voiceEvents().some((e) => e.pos >= spot - lead);
    number.textContent = '';
    setPhase('count');
    tr.play({ from, solo: old ? 'song' : null });
    tr.preview?.scheduleClicks?.(leadClicks(g, spot - lead, spot));
  }

  function press(id, stamp) {
    if (phase !== 'count' && phase !== 'rec') return;
    const t = heardAt(stamp);
    if (held) letGo(t);
    const s = run.syllables[run.index + taps.length];
    if (!s) return;
    const anchor = Number.isFinite(s.anchor) ? s.anchor : s.start;
    const tap = { syllable: s.id, label: s.label, down: t, up: null, natural: Math.max(0.02, s.end - anchor) };
    taps.push(tap);
    held = { id, tap };
    pad.classList.add('down');
    sound(tap);
    render();
  }

  function letGo(t) {
    held.tap.up = Math.max(t, held.tap.down);
    held = null;
    pad.classList.remove('down');
  }

  function release(id, stamp) {
    if (held?.id === id) letGo(heardAt(stamp));
  }

  /** The syllable, at its target pitch, under the finger. */
  function sound(tap) {
    try {
      const pos = canonicalPos(state.grid.posAt(tap.down));
      const plan = predictNext({ project: state.project, song: state.song, clips: state.clipJsons, grid: state.grid, melodyNotes: state.melodyNotes, voice: run.voice, pos, syllableId: tap.syllable });
      const entry = plan.find((e) => Math.abs(e.pos - pos) < EPS);
      if (entry) transport().audition(entry);
    } catch (e) { console.warn('tap sound failed:', e); }
  }

  function onTick(pos) {
    if (phase !== 'count' && phase !== 'rec') return;
    const g = state.grid;
    const left = run.spot - g.posAt(pos);
    if (phase === 'count') {
      const m = g.barAt(run.spot)?.meter || 4;
      const n = Math.ceil(left - EPS);
      number.textContent = left > 0 ? String(((n - 1) % m) + 1) : '';
      if (left <= 0) setPhase('rec');
    }
    if (held || !taps.length) return;
    const quiet = pos - taps[taps.length - 1].up;
    const all = run.index + taps.length >= run.syllables.length;
    const twoBars = 2 * (g.barAt(run.spot)?.meter || 4) * g.periodAt(Math.max(0, g.posAt(pos)));
    if (quiet > (all ? 0.3 : Math.max(5, twoBars))) finish();
  }

  function finish() {
    if (phase !== 'count' && phase !== 'rec') return;
    if (held) letGo(transport().position());
    const list = tapEvents(taps, { grid: state.grid, voice: run.voice, snap: state.project.defaults.snap, end: endPos() });
    phase = 'stopping';
    transport().stop();
    if (!list.length) { setPhase('ready'); return; }
    const last = list[list.length - 1];
    const a = list[0].pos;
    const b = Math.max(last.pos + (last.len ?? 0), state.grid.posAt(taps[list.length - 1].down + taps[list.length - 1].natural));
    take = { before: state.project.events.map((e) => structuredClone(e)), index: run.index, n: list.length, spot: run.spot, from: run.from, a, b };
    state.edit('tap in', (project, lp) => {
      for (const e of project.events.filter((x) => x.voice === run.voice && x.pos >= a - EPS && x.pos < b - EPS)) removeEvent(project, e.voice, e.pos);
      for (const e of list) putEvent(project, e);
      lp.setPointer(run.clip, run.firsts[run.index + list.length] ?? 0);
    });
    setPhase('review');
    setStatus(`${list.length} ${noun()}${list.length === 1 ? '' : 's'} in`);
    hear();
  }

  const inTake = (e) => e.voice === run.voice && e.pos >= take.a - EPS && e.pos <= take.b + EPS;

  function hear() {
    const tr = transport();
    if (tr.playing) { tr.stop(); return; }
    tr.play({ from: take.from, to: state.grid.timeAt(take.b) + 0.8 });
  }

  function again() {
    const { before, index, spot } = take;
    transport().stop();
    state.edit('discard take', (project, lp) => { project.events = before; lp.setPointer(run.clip, run.firsts[index] ?? 0); });
    start({ spot, index });
  }

  /** Move the whole take by 1/64 beat, for a tap that runs early or late. */
  function shift(dir) {
    const d = dir * NUDGE;
    if (take.a + d < 0) return;
    select(null);
    state.edit('shift take', (project) => {
      const mine = project.events.filter(inTake);
      for (const e of mine) removeEvent(project, e.voice, e.pos);
      for (const e of mine) putEvent(project, { ...e, pos: canonicalPos(e.pos + d) });
      take.a += d;
      take.b += d;
    });
  }

  function repeats() {
    const s = state.sections;
    const k = sectionIndexAt(s, take.a);
    if (k < 0 || take.b > s[k].end_beat + EPS) return [];
    return emptyRepeats(s, state.project.events, k);
  }

  function copy() {
    const from = sectionIndexAt(state.sections, take.a);
    const to = repeats();
    for (const k of to) copySection(from, k);
    if (to.length) toast(`Copied to ${to.map((k) => state.sections[k].label).join(', ')}`);
    render();
  }

  function keep() {
    transport().stop();
    select(null);
    const s = nextSpot(spots(), state.project.events, loop().activeVoice, take.b);
    take = null;
    if (!s) {
      toast('Every spot has vocals. Ctrl+Space plays the whole song.', 'info', 6000);
      close();
      return;
    }
    jump(s.pos);
    setPhase('ready');
  }

  // ---- open, close, keys ------------------------------------------------------

  function open() {
    if (phase || !state.isOpen || !loop()) return;
    live = new Disposer();
    const tr = transport();
    if (tr) {
      tr.stop();
      live.on(tr, 'tick', (e) => onTick(e.detail.pos));
      live.on(tr, 'state', (e) => { if (!e.detail.playing) finish(); });
    }
    live.on(window, 'keyup', (e) => release(e.code, e.timeStamp));
    live.on(window, 'blur', () => { if (held) letGo(transport().position()); });
    const s = nextSpot(spots(), state.project.events, loop().activeVoice, loop().cursor);
    select(null);
    if (s) jump(s.pos);
    setPhase('ready');
  }

  function close() {
    if (!phase) return;
    // Leaving in the middle of a take keeps what was tapped.
    finish();
    transport()?.stop();
    live?.dispose();
    live = null;
    take = null;
    setPhase(null);
  }

  /** @returns {boolean} true when the key was used (or must do nothing here) */
  function onKey(e) {
    if (!phase) return false;
    const c = e.code;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    if (phase === 'count' || phase === 'rec') {
      if (e.repeat) return true;
      if (c === 'Escape') { taps = []; held = null; phase = 'stopping'; transport().stop(); setPhase('ready'); } else if (c === 'Enter' || c === 'NumpadEnter') finish();
      else if (c === 'Backspace') start({ spot: run.spot, index: run.index });
      else if (plain && (c === 'Space' || /^Key[A-Z]$/.test(c))) press(c, e.timeStamp);
      return true;
    }
    if (!plain) return false;
    if (c === 'Escape') { close(); return true; }
    if (phase === 'ready') {
      if (c === 'Space' || c === 'Enter' || c === 'NumpadEnter') { if (!e.repeat) start(); return true; }
      if (c === 'ArrowLeft' || c === 'ArrowRight') { stepSpot(c === 'ArrowRight' ? 1 : -1); return true; }
      return !/^(Tab|PageUp|PageDown|Digit\d|Numpad\d)$/.test(c);
    }
    switch (c) {
      case 'Enter': case 'NumpadEnter': if (!e.repeat) keep(); return true;
      case 'Backspace': if (!e.repeat) again(); return true;
      case 'Space': if (!e.repeat) hear(); return true;
      case 'KeyC': if (!e.repeat) copy(); return true;
      case 'Comma': shift(-1); return true;
      case 'Period': shift(1); return true;
      default: return false;
    }
  }

  return {
    card, cover, panel, open, close, onKey, render,
    get phase() { return phase; },
    get recording() { return phase === 'count' || phase === 'rec'; },
    /** Taps so far, for the timeline: { label, down, up } in song seconds. */
    get taps() { return phase === 'count' || phase === 'rec' ? taps : []; },
    /** An undo can take the whole take away: back to ready. */
    onEvents() {
      if (phase !== 'review') return;
      if (!state.project.events.some(inTake)) { transport().stop(); take = null; setPhase('ready'); } else render();
    },
  };
}
