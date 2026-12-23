// The small inspector beside the tray (spec "Editing placements", "Fitting").
//
// With a placement selected it shows what the render plan made of it (target
// note, stretch, how its body ends, warnings) and its per-placement
// overrides: pitch mode, semitones and cents, length mode, fill, formant
// preservation, plus a syllable swap menu and Delete. The Ticks field moves
// the placement up or down a semitone (▲/▼, Alt+↑/↓) on top of whatever
// pitch target is active and of the syllable's own default tick, which it
// shows read-only beside the value. With a rest selected:
// hard or soft, and Delete. With nothing selected it shows what Enter would
// do next. Built once; update() only rewrites values.

import { noteLength, noteShort } from '../../../core/noteLength.js';
import { h, fill } from '../../dom.js';
import { chunkAt, chunksOf } from '../../../core/slices.js';
import { formatPosition, stepLabel } from '../../../core/positions.js';
import { midiName, nameToPc, keyPrefersFlats } from '../../../core/music.js';
import { effectiveSettings, transposeSt } from '../../../core/project.js';
import { pitchTarget } from '../../../core/pitchTarget.js';
import { fmtTime } from '../../dom.js';
import { melodySource, MELODY_LABEL, MELODY_TITLE, previewTargetArgs, offsetPlaceholders } from './selection.js';
import { clampNumber, capBadge, holdText, warningList, tickTag } from './rules.js';

const PITCH_LABEL = { chord: 'Chord', keysnap: 'Key-snap', melody: 'Melody', manual: 'Manual', natural: 'Natural' };
const USED_LABEL = {
  chord: 'chord', 'key-tonic': 'key tonic (no chord)', keysnap: 'key-snap', melody: 'melody',
  'chord-fallback': 'chord (no melody note)', manual: 'manual', natural: 'natural',
};
// Short: the Length fact must fit the inspector at 1366 px (the tooltip has the full line).
const END_LABEL = { next: 'to next', rest: 'to rest', 'hard-rest': 'cut by hard rest', natural: 'natural', 'section-end': 'natural (section end)', hold: 'held (H)', length: 'note length' };
const END_TITLE = { length: 'ends at its note length', next: 'meets the next one', rest: 'ends at a rest', 'hard-rest': 'cut by a hard rest', natural: 'natural length', 'section-end': 'natural length (section end)', hold: 'held through the H steps (Hold wins)' };
const MAX_WARNINGS = 2;

function signed(x, digits = 1) {
  const v = Number(x.toFixed(digits));
  return `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v)}`;
}

export class Inspector {
  /**
   * @param {{ onOverride: (patch: object) => void, onSwap: (sid: string) => void,
   *   onDelete: () => void, onHard: (hard: boolean) => void, onDeselect: () => void,
   *   onTick?: (delta: number) => void }} handlers
   */
  constructor(handlers) {
    this.on = handlers;
    const sel = (cls, options, onchange) => {
      const s = h(`select.${cls}`, null, options.map(([v, label]) => h('option', { value: v }, label)));
      s.addEventListener('change', () => { onchange(s.value); s.blur(); });
      return s;
    };
    // Typed values are clamped to the field's range (and written back), so an
    // out-of-range entry never reaches the override or the renderer.
    const num = (cls, { min, max, step }, onchange) => {
      const i = h(`input.${cls}.num`, { type: 'number', min, max, step });
      i.addEventListener('change', () => {
        const v = clampNumber(i.value, min, max);
        i.value = v == null ? '' : String(v);
        onchange(v == null ? '' : String(v));
      });
      i.addEventListener('keydown', (e) => { if (e.key === 'Enter') i.blur(); });
      return i;
    };
    const opt = (v) => (v === '' ? null : v);
    this.f = {
      pitch: sel('in-pitch', [['', 'Default'], ...Object.entries(PITCH_LABEL)], (v) => this.on.onOverride({ pitch_mode: opt(v) })),
      semis: num('in-semis', { min: -48, max: 48, step: 1 }, (v) => this.on.onOverride({ semitones: v === '' ? null : Number(v) })),
      cents: num('in-cents', { min: -100, max: 100, step: 1 }, (v) => this.on.onOverride({ cents: v === '' ? null : Number(v) })),
      length: sel('in-length', [['', 'Default'], ['natural', 'Natural'], ['stretch', 'Stretch'], ['overlap', 'Overlap']], (v) => this.on.onOverride({ length_mode: opt(v) })),
      fill: num('in-fill', { min: 5, max: 400, step: 5 }, (v) => this.on.onOverride({ fill: v === '' ? null : Number(v) / 100 })),
      formant: sel('in-formant', [['', 'Default'], ['on', 'Preserve'], ['off', 'Off (chipmunk)']], (v) => this.on.onOverride({ formant_preserve: v === '' ? null : v === 'on' })),
      swap: sel('in-swap', [], (v) => { if (v) this.on.onSwap(v); }),
      hard: h('input.in-hard', { type: 'checkbox' }),
    };
    this.f.hard.addEventListener('change', () => { this.on.onHard(this.f.hard.checked); this.f.hard.blur(); });
    // Semitone ticks: the syllable's default (syl ▼ value ▲) and this placement's (▼ value ▲).
    const tickBtn = (cls, text, delta, title) => h(`button.btn.small.ghost.${cls}`, { type: 'button', title, onclick: () => this.on.onTick?.(delta) }, text);
    this.f.tickDown = tickBtn('in-tick-down', '▼', -1, 'One semitone down for this placement (Alt+↓)');
    this.f.tickUp = tickBtn('in-tick-up', '▲', 1, 'One semitone up for this placement (Alt+↑)');
    this.f.tickVal = h('output.in-tick.num', { title: 'This placement\'s semitone ticks, added on top of its pitch target' }, '0');
    // The syllable's default: syl ▼ value ▲ (applies to every placement of the syllable).
    const sylBtn = (cls, text, delta, title) => h(`button.btn.small.ghost.${cls}`, { type: 'button', title, onclick: () => this.on.onSylTick?.(delta) }, text);
    this.f.tickSyl = h('span.in-tick-syl.muted');
    this.f.tickSylDown = sylBtn('in-tick-syl-down', '▼', -1, 'One semitone down for every placement of this syllable (Alt+Shift+↓)');
    this.f.tickSylUp = sylBtn('in-tick-syl-up', '▲', 1, 'One semitone up for every placement of this syllable (Alt+Shift+↑)');

    this.f.note = h('output.in-note.num', null, '');
    const noteBtn = (cls, text, dir, title) => h(`button.btn.small.${cls}`, { type: 'button', title, onclick: () => this.on.onNote?.(dir) }, text);
    this.f.noteSlower = noteBtn('in-note-slower', '−', -1, 'Longer note: 16th to 8th (-)');
    this.f.noteFaster = noteBtn('in-note-faster', '+', 1, 'Shorter note: 8th to 16th (+)');
    this.title = h('div.insp-title');
    this.facts = h('dl.insp-facts');
    this.warnings = h('ul.insp-warnings');
    // Two columns of compact fields so a selection fits the dock at 768 px tall.
    const field = (label, title, ...ctl) => h('label.insp-field', { title }, h('span', null, label), ...ctl);
    this.placeForm = h('div.insp-form', null,
      field('Pitch', 'Pitch mode for this placement', this.f.pitch),
      field('Syllable', 'Swap the syllable', this.f.swap),
      h('div.insp-row', null,
        field('st', 'Semitones (Manual pitch mode)', this.f.semis), field('¢', 'Cents (Manual pitch mode)', this.f.cents),
        field('Fill', 'Stretch fill %: the share of the slot the body fills', this.f.fill),
        h('div.insp-field.insp-note', { title: 'Note length (+ shorter, - longer). Syllables right after it in the bar move with it' }, h('span', null, 'Note'), this.f.noteSlower, this.f.note, this.f.noteFaster)),
      field('Length', 'Length mode for this placement', this.f.length),
      field('Formants', 'Formant preservation for this placement', this.f.formant));
    // In the head row, beside Delete, so a selection still fits the dock at 768 px.
    this.ticks = h('span.insp-ticks', { title: 'Semitone ticks: added on top of whatever pitch target is active (Alt+↑ / Alt+↓)' },
      this.f.tickSylDown, this.f.tickSyl, this.f.tickSylUp, h('span.in-tick-sep'), this.f.tickDown, this.f.tickVal, this.f.tickUp);
    this.restForm = h('div.insp-form', null, h('label.insp-check', null, this.f.hard, 'Hard rest (silences what still rings in the voice)'));
    this.del = h('button.btn.small.danger.insp-delete', { type: 'button', title: 'Delete (Delete key)', onclick: () => this.on.onDelete() }, 'Delete');
    this.desel = h('button.btn.small.ghost.insp-desel', { type: 'button', title: 'Deselect (Esc)', onclick: () => this.on.onDeselect() }, '×');
    this.join = h('button.btn.small.insp-join', { type: 'button', onclick: () => this.on.onJoin?.() }, 'Join ', h('span.key', null, 'J'));
    this.joinText = this.join.firstChild;
    this.split = h('button.btn.small.insp-split', { type: 'button', title: 'Split this word into its syllables (K)', onclick: () => this.on.onSplit?.() }, 'Split ', h('span.key', null, 'K'));
    // Shown in the tray's head: the inspector has no room for them.
    this.links = h('span.insp-links', null, this.join, this.split);
    this.buttons = h('div.insp-buttons', null, this.del, this.desel);
    this.el = h('section.ed-inspector', { 'aria-label': 'Placement' },
      h('div.insp-head', null, this.title, this.ticks, this.buttons),
      this.facts, this.warnings, this.placeForm, this.restForm);
    this._swapKey = '';
  }

  /** Fill the swap menu with every syllable (grouped by clip); rebuilt when clips change. */
  setSyllables(clips) {
    const key = clips.map((c) => `${c.json.id}:${(c.json.syllables || []).map((s) => `${s.id}=${s.label}`).join(',')}`).join('|');
    if (key === this._swapKey) return;
    this._swapKey = key;
    fill(this.f.swap, clips.map((c) => h('optgroup', { label: c.json.id },
      (c.json.syllables || []).map((s, i) => h('option', { value: s.id }, `${i + 1}. ${s.label}`)),
      chunksOf(c.json, 'word').filter((w) => w.last > w.first).map((w) => h('option', { value: w.slice.id }, w.slice.label)))));
  }

  _used(mode) {
    const t = USED_LABEL[mode] || mode;
    if (mode === 'chord-fallback' && this._msrc === 'none') return 'chord (no melody source)';
    return mode === 'melody' && this._msrc === 'detected' ? `${t}, detected (rough)` : t;
  }

  _facts(rows) {
    fill(this.facts, rows.filter(Boolean).map(([k, v, cls]) => [h('dt', null, k), h(`dd${cls ? `.${cls}` : ''}`, null, v)]));
  }

  /**
   * @param {object} state AppState
   * @param {{ type: 'place'|'rest', voice: number, pos: number }|null} selection
   * @param {object|null} event the selected event (from the project)
   * @param {object|null} entry its plan entry (places)
   */
  update(state, selection, event, entry) {
    // Spec "Pitch": the Melody option names its source; detected notes are the rough one.
    const msrc = melodySource(state);
    if (this._msrc !== msrc) {
      this._msrc = msrc;
      const o = this.f.pitch.querySelector('option[value="melody"]');
      if (o) { o.textContent = MELODY_LABEL[msrc]; o.title = MELODY_TITLE[msrc]; }
    }
    const song = state.song;
    const flats = song?.key?.tonic ? keyPrefersFlats(safePc(song.key.tonic), song.key.scale) : false;
    const note = (m) => (Number.isFinite(m) ? midiName(m, { flats }) : '–');
    const at = (pos) => {
      const g = state.grid;
      if (!g) return formatPosition(pos);
      const bar = g.barAt(pos);
      return `${formatPosition(pos)} · bar ${bar.number}.${Math.floor(pos - bar.startPos + 1e-9) + 1} · ${fmtTime(g.timeAt(pos))}`;
    };
    this.el.classList.toggle('has-selection', !!event);
    this.el.dataset.kind = event ? event.type : 'next';
    this.placeForm.hidden = !(event && event.type === 'place');
    this.restForm.hidden = !(event && event.type === 'rest');
    this.buttons.hidden = !event;
    this.ticks.hidden = !(event && event.type === 'place');
    const linked = !!(entry?.joined || entry?.joinedPrev);
    this.join.hidden = this.ticks.hidden;
    this.joinText.data = linked ? 'Separate ' : 'Join ';
    this.join.title = linked ? 'Separate this from the ones it is joined to (J)' : 'Join this to its nearest neighbour (J)';
    this.split.hidden = this.ticks.hidden || !state.syllableById(event.syllable)?.parts;

    if (!event) {
      const loop = state.loop;
      const syl = loop?.pointerSyllable();
      const clip = loop?.activeClip;
      const ci = state.clips.findIndex((c) => c.json.id === clip);
      const json = state.clipById(clip)?.json;
      const all = chunksOf(json, loop?.unit), n = all.length;
      const nth = all.findIndex((x) => x.first === chunkAt(json, loop?.pointers[clip] ?? 0, loop?.unit)?.first) + 1;
      fill(this.title, h('strong', null, syl ? syl.label : '—'), h('span.insp-kicker', null, 'next (Enter)'));
      let target = null;
      if (syl && song) {
        try {
          const set = effectiveSettings(state.project, null);
          target = pitchTarget(previewTargetArgs(state, { mode: set.pitch_mode, syllable: syl, pos: loop.cursor, manual: set }));
        } catch { target = null; }
      }
      this._facts([
        ['Clip', clip ? (n ? `${clip} · ${loop.unit === 'word' ? 'word' : 'syllable'} ${nth} of ${n}` : `${clip} · no words yet: label it in Clips`) : '—'],
        ['Voice', loop ? String(loop.activeVoice) : '—'],
        ['Cursor', loop ? at(loop.cursor) : '—', 'num'],
        ['Step', loop ? stepLabel(loop.step, loop.triplet) : '—'],
        syl && ['Spoken', Number.isFinite(syl.f0_hz) ? `${note(target?.sourceMidi)}${syl.f0_confident === false ? ' (low confidence)' : ''}` : 'unvoiced'],
        target && !target.skipped && ['Lands on', target.ticksOnly
          ? `${target.targetMidi != null ? `${note(target.targetMidi)} ` : ''}(${signed(target.shift)} st, ticks only)`
          : `${note(target.targetMidi)} (${signed(target.shift)} st, ${this._used(target.usedMode)})`, 'num'],
        ci < 0 && ['', 'No active clip'],
      ]);
      fill(this.warnings);
      return;
    }

    if (event.type === 'rest') {
      fill(this.title, h('strong', null, event.hard ? 'Hard rest' : 'Rest'), h('span.insp-kicker', null, `voice ${event.voice}`));
      this._facts([['Position', at(event.pos), 'num']]);
      this.f.hard.checked = !!event.hard;
      fill(this.warnings);
      return;
    }

    const syl = state.syllableById(event.syllable);
    fill(this.title, h('strong', null, syl?.label ?? event.syllable), h('span.insp-kicker', null, `voice ${event.voice} · ${event.syllable}`));
    const o = event.override || {};
    const set = effectiveSettings(state.project, event);
    const p = entry?.pitch;
    const ticks = p?.transposeSt ? `, ticks ${tickTag(p.transposeSt)}` : '';
    const pitchText = !entry ? '—' : entry.missing ? 'syllable missing'
      : p?.skipped ? `no shift (${p.reason || 'skipped'})`
        : p?.ticksOnly ? `${p.sourceMidi != null ? `${note(p.sourceMidi)} → ${note(p.targetMidi)} ` : ''}(${signed(p.shift)} st, ticks only: ${p.reason || 'no target'})`
          : `${note(p?.sourceMidi)} → ${note(p?.targetMidi)} (${signed(p?.shift ?? 0)} st, ${this._used(p?.usedMode)}${ticks})`;
    const endKey = entry && !entry.missing ? (entry.endReason === 'natural' && entry.lengthMode === 'overlap' ? 'natural' : entry.endReason) : null;
    const cut = entry?.truncateAt != null ? ' (cut)' : '';
    const ends = endKey ? `${END_LABEL[endKey] || endKey}${cut}` : '';
    const mode = entry?.lengthMode ?? 'natural';
    const factor = entry && !entry.missing ? `${entry.stretch >= 10 ? entry.stretch.toFixed(0) : entry.stretch.toFixed(2)}×` : '';
    const ms = entry && !entry.missing ? `${Math.round((entry.bodyOut || 0) * 1000)} ms` : '';
    const lengthText = !entry || entry.missing ? '—' : `${mode} ${factor} · ${ms} · ${ends}`;
    const lengthTitle = !entry || entry.missing ? '' : `${mode} ${factor} · ${ms} · ${END_TITLE[endKey] || endKey}${cut}`;
    const held = holdText(event, entry, state.grid, formatPosition);
    this.f.note.title = this.f.note.textContent === 'free' ? 'No note length set: it plays its natural length, then rests' : '';
    this._facts([
      ['Position', at(event.pos), 'num'],
      ['Pitch', pitchText, 'num'],
      ['Length', lengthText, 'num'],
      held && ['Hold', held, 'num'],
    ]);
    const lenDd = this.facts.querySelectorAll('dd')[2];
    if (lenDd) lenDd.title = lengthTitle;
    // The engine's stretch cap comes first: past it the placement is silent.
    let badge = '';
    if (entry && !entry.missing) { try { badge = capBadge(state.services?.renderer?.cappedFor?.(entry)); } catch { badge = ''; } }
    this.el.dataset.capped = badge ? 'true' : 'false';
    // At most two lines; the full list is in the tooltip (and on the block's dot).
    const ws = warningList(badge, entry?.warnings);
    fill(this.warnings, ws.slice(0, MAX_WARNINGS).map((w, i) => h('li', null, i === MAX_WARNINGS - 1 && ws.length > MAX_WARNINGS ? `${w} (+${ws.length - MAX_WARNINGS} more)` : w)));
    this.warnings.title = ws.join('\n');
    if (document.activeElement !== this.f.pitch) this.f.pitch.value = o.pitch_mode ?? '';
    // "Def." keeps the select readable at 1366 px; the option title spells it out.
    const pdef = PITCH_LABEL[state.project.defaults.pitch_mode] || state.project.defaults.pitch_mode;
    this.f.pitch.options[0].textContent = `Def. ${pdef}`;
    this.f.pitch.options[0].title = `Project default (${pdef})`;
    if (document.activeElement !== this.f.semis) this.f.semis.value = o.semitones ?? '';
    if (document.activeElement !== this.f.cents) this.f.cents.value = o.cents ?? '';
    // Empty fields fall back to the project's default offset (Setup, Manual).
    const ph = offsetPlaceholders(state.project);
    this.f.semis.placeholder = ph.semis;
    this.f.cents.placeholder = ph.cents;
    const manual = set.pitch_mode === 'manual';
    // st and ¢ only act in Manual pitch mode: elsewhere they are locked, not silently stored.
    this.f.semis.disabled = !manual;
    this.f.cents.disabled = !manual;
    this.f.semis.title = manual ? 'Semitones added to the spoken pitch' : 'Set the pitch mode to Manual to use semitones and cents';
    this.f.cents.title = this.f.semis.title;
    this.el.classList.toggle('manual', manual);
    this.f.note.textContent = entry?.endReason === 'natural' && event.len == null ? 'free' : noteShort(noteLength(state.project, event, { sections: state.sections, step: null, sounds: null }));
    if (document.activeElement !== this.f.length) this.f.length.value = o.length_mode ?? '';
    const ldef = { overlap: 'Overlap', stretch: 'Stretch' }[state.project.defaults.length_mode] ?? 'Natural';
    this.f.length.options[0].textContent = `Def. ${ldef}`;
    this.f.length.options[0].title = `Project default (${ldef})`;
    if (document.activeElement !== this.f.fill) this.f.fill.value = o.fill != null ? String(Math.round(o.fill * 100)) : '';
    this.f.fill.placeholder = String(Math.round((state.project.defaults.fill ?? 1) * 100));
    if (document.activeElement !== this.f.formant) this.f.formant.value = o.formant_preserve == null ? '' : o.formant_preserve ? 'on' : 'off';
    if (document.activeElement !== this.f.swap) this.f.swap.value = event.syllable;
    const own = transposeSt(event.transpose_st), def = transposeSt(syl?.transpose_st);
    this.f.tickVal.textContent = tickTag(own) || '0';
    this.f.tickVal.dataset.value = String(own);
    this.f.tickSyl.textContent = `syl ${tickTag(def) || '0'}`;
    this.f.tickSyl.dataset.value = String(def);
    this.f.tickSyl.title = `The syllable's default tick (${tickTag(def) || '0'} st): adds to every placement of it (Alt+Shift+↑ / ↓)`;
  }
}

function safePc(name) {
  try { return nameToPc(name); } catch { return 0; }
}
