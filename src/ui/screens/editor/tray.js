// Syllable tray (spec "Layout"): every syllable grouped by clip and phrase,
// with each clip's pointer highlighted. A click is Pick (spec "Placement
// loop"); with a placement selected it swaps that placement's syllable
// instead (spec "Editing placements").
//
// The DOM is built once per clip change. A keypress only moves the pointer
// and last-used classes on the two buttons that changed.

import { h, fill } from '../../dom.js';
import { chunksOf } from '../../../core/slices.js';

export class Tray {
  /**
   * @param {{ onPick: (syllableId: string, e: MouseEvent) => void, onClip: (clipId: string) => void }} handlers
   */
  constructor({ onPick, onClip }) {
    this.onPick = onPick;
    this.onClip = onClip;
    this.hint = h('span.tray-hint.muted');
    this.body = h('div.tray-body');
    this.head = h('h3', null, 'Words');
    this.el = h('section.ed-tray', { 'aria-label': 'Words' },
      h('div.tray-head', null, this.head, this.hint),
      this.body);
    /** syllable id -> button */
    this.buttons = new Map();
    /** clip id -> { el, voice } */
    this.clipEls = new Map();
    this._pointer = new Map();
    this._last = null;
    this._active = null;
    this._swap = null;
    // Pressing a tray button must not take keyboard focus: Space would then
    // belong to the button, and the loop keys must keep working after a pick.
    this.body.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
    this.body.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.sid) this.onPick(b.dataset.sid, e);
      else if (b.dataset.clip) this.onClip(b.dataset.clip);
    });
  }

  /** Rebuild from the state's clips. */
  render(state, colorVarOf) {
    this.buttons.clear();
    this.clipEls.clear();
    this._pointer.clear();
    this._last = null;
    this._active = null;
    const unit = state.project?.defaults.unit;
    this.noun = unit === 'word' ? 'word' : 'syllable';
    this.head.textContent = unit === 'word' ? 'Words' : 'Syllables';
    this._swap = null;
    const groups = state.clips.map((c, ci) => {
      const json = c.json;
      const syls = chunksOf(json, unit).map((x) => x.slice);
      const phrases = [];
      let cur = null, curPhrase = Symbol('none');
      syls.forEach((s, i) => {
        if (s.phrase !== curPhrase || !cur) {
          curPhrase = s.phrase;
          cur = h('div.tray-phrase', { dataset: { phrase: String(s.phrase ?? '') } });
          phrases.push(cur);
        }
        const b = h('button.syl', {
          type: 'button',
          dataset: { sid: s.id, clip: json.id, index: String(i) },
          title: `${s.label} · ${s.id}${s.kind === 'region' ? ' (region)' : ''} · Shift+click: opposite length mode`,
        }, s.label || '·', h('span.syl-n', null, String(i + 1)));
        this.buttons.set(s.id, b);
        cur.append(b);
      });
      const voice = h('span.tray-voice.num');
      const head = h('button.tray-clip-head', { type: 'button', dataset: { clip: json.id }, title: 'Make this the active clip (Tab cycles)' },
        h('span.swatch', { style: { background: `var(${colorVarOf(ci)})` } }), json.id, voice);
      const el = h('div.tray-clip', { dataset: { clip: json.id } },
        head, h('div.tray-phrases', null, phrases.length ? phrases : h('span.muted.small', null, 'No words yet: label this clip in the Map voice tab')));
      // Custom properties need setProperty (Object.assign on style ignores them).
      el.style.setProperty('--clip-color', `var(${colorVarOf(ci)})`);
      this.clipEls.set(json.id, { el, voice });
      return el;
    });
    fill(this.body, groups.length ? groups : h('p.muted.small', null, 'No clips in this project.'));
    this.update(state, null);
  }

  /** Pointer, last-used and active-clip highlights; swap mode when a placement is selected. */
  update(state, selection) {
    const loop = state.loop;
    if (!loop) return;
    for (const [clipId, info] of this.clipEls) {
      const syl = loop.pointerSyllable(clipId);
      const prev = this._pointer.get(clipId);
      const next = syl ? this.buttons.get(syl.id) : null;
      if (prev !== next) {
        prev?.classList.remove('pointer');
        next?.classList.add('pointer');
        this._pointer.set(clipId, next);
      }
      const v = loop.clipVoices?.[clipId];
      const text = v ? `voice ${v}` : '';
      if (info.voice.textContent !== text) info.voice.textContent = text;
    }
    if (this._active !== loop.activeClip) {
      if (this._active) this.clipEls.get(this._active)?.el.classList.remove('active');
      this.clipEls.get(loop.activeClip)?.el.classList.add('active');
      this._active = loop.activeClip;
    }
    const lastId = loop.lastUsed?.[loop.activeClip];
    const last = lastId ? this.buttons.get(lastId) : null;
    if (last !== this._last) {
      this._last?.classList.remove('last');
      last?.classList.add('last');
      this._last = last;
    }
    const swap = selection && selection.type === 'place';
    if (swap !== this._swap) {
      this._swap = swap;
      this.el.classList.toggle('swap', !!swap);
      this.hint.textContent = swap
        ? `Click a ${this.noun} to swap the selected one (Esc deselects)`
        : 'Click to place at the cursor · Shift+click: opposite length';
    }
  }
}
