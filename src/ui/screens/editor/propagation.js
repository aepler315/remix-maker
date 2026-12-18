// Section propagation chooser (spec "Section propagation"): how a section
// starts. Blank, Copy rhythm or Copy exactly, from a chosen earlier section,
// all voices or the active voice alone.
//
// It is a bar over the timeline, not a modal: the shell gives a modal the
// whole keyboard, and the placement loop must keep running. Placing into the
// section while the bar is up simply means Blank.

import { h, fill } from '../../dom.js';

const MODES = [
  ['blank', 'Blank', 'Empty section; the loop continues from the current pointer'],
  ['rhythm', 'Copy rhythm', 'Same positions, rests and repeats; syllables continue from each clip’s pointer'],
  ['exact', 'Copy exactly', 'Same positions and the same syllables'],
];

/**
 * The bar's preselection and its note. Copy exactly is preselected only when
 * the suggested source (an earlier section with a matching label) is itself a
 * candidate, i.e. holds events; the note says what is actually selected.
 * @param {{ mode: string, from?: number }} suggestion core suggestSource()
 * @param {Array<{ index: number }>} candidates
 * @param {Array<{ label?: string }>} sections
 * @param {boolean} empty the target section holds nothing yet
 * @returns {{ mode: 'exact'|'blank', from: number|null, note: string }}
 */
export function initialChoice(suggestion, candidates, sections, empty) {
  const exact = suggestion?.mode === 'exact' && candidates.some((c) => c.index === suggestion.from);
  const from = exact ? suggestion.from : candidates[0]?.index ?? null;
  const fallback = empty ? 'Placing here without choosing starts it blank.' : 'Copying replaces what this section holds in the copied voices.';
  let note = fallback;
  if (exact) note = `Its label matches ${sections[suggestion.from]?.label}: Copy exactly is preselected.`;
  else if (suggestion?.mode === 'exact' && sections[suggestion.from]) {
    note = `Its label matches ${sections[suggestion.from].label}, which is empty: ${empty ? 'Blank is preselected.' : fallback}`;
  }
  return { mode: exact ? 'exact' : 'blank', from, note };
}

export class PropagationBar {
  /**
   * @param {{ onApply: (choice: { toIndex: number, mode: string, from: number, activeOnly: boolean }) => void,
   *   onDismiss: (toIndex: number) => void }} handlers
   */
  constructor({ onApply, onDismiss }) {
    this.onApply = onApply;
    this.onDismiss = onDismiss;
    this.toIndex = -1;
    this.mode = 'blank';
    this.title = h('div.prop-title');
    this.modeBtns = MODES.map(([m, label, tip]) => h('button.btn.small.prop-mode', {
      type: 'button', title: tip, dataset: { mode: m }, onclick: () => this.setMode(m),
    }, label));
    this.from = h('select.prop-from', { title: 'Section to copy from' });
    this.from.addEventListener('change', () => this.from.blur());
    this.activeOnly = h('input.prop-active', { type: 'checkbox' });
    this.activeOnly.addEventListener('change', () => this.activeOnly.blur());
    this.activeLabel = h('span');
    this.note = h('div.prop-note.muted');
    this.apply = h('button.btn.small.primary.prop-apply', { type: 'button', onclick: () => this._apply() }, 'Apply');
    this.close = h('button.btn.small.ghost.prop-close', { type: 'button', title: 'Close (placing here counts as Blank)', onclick: () => this.onDismiss(this.toIndex) }, '×');
    this.fromRow = h('label.prop-from-row', null, 'from', this.from);
    this.el = h('div.ed-propagate', { role: 'group', 'aria-label': 'Start this section', hidden: true },
      h('div.prop-head', null, this.title, this.close),
      h('div.prop-modes', null, this.modeBtns),
      h('div.prop-row', null, this.fromRow, h('label.prop-check', null, this.activeOnly, this.activeLabel)),
      this.note,
      h('div.prop-row.prop-actions', null, h('span.spacer'), this.apply));
    // Clicking the bar must not steal keyboard focus from the loop.
    this.el.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  }

  get visible() { return !this.el.hidden; }

  /**
   * @param {{ toIndex: number, sections: object[], candidates: Array<{ index: number, count: number }>,
   *   suggestion: { mode: string, from?: number }, activeVoice: number, empty: boolean,
   *   side?: 'left'|'right' }} o side: which half of the timeline the bar covers (the one the user is not working in)
   */
  show({ toIndex, sections, candidates, suggestion, activeVoice, empty, side = 'right' }) {
    this.toIndex = toIndex;
    const sec = sections[toIndex];
    fill(this.title, h('span.muted', null, empty ? 'New section' : 'Copy into'), h('strong', null, ` ${sec?.label ?? toIndex} `),
      h('span.muted.small.num', null, `beats ${sec?.start_beat}–${sec?.end_beat}`));
    fill(this.from, candidates.map((c) => h('option', { value: String(c.index) },
      `${sections[c.index]?.label ?? c.index} (beats ${sections[c.index]?.start_beat}–${sections[c.index]?.end_beat}, ${c.count} event${c.count === 1 ? '' : 's'})`)));
    const c = initialChoice(suggestion, candidates, sections, empty);
    if (c.from != null) this.from.value = String(c.from);
    this.activeOnly.checked = false;
    this.activeLabel.textContent = ` active voice only (voice ${activeVoice})`;
    this.note.textContent = c.note;
    this.setMode(c.mode);
    this.el.classList.toggle('left', side === 'left');
    this.el.hidden = false;
  }

  hide() {
    this.el.hidden = true;
    this.toIndex = -1;
  }

  setMode(mode) {
    this.mode = mode;
    for (const b of this.modeBtns) b.classList.toggle('active', b.dataset.mode === mode);
    const copy = mode !== 'blank';
    this.from.disabled = !copy || !this.from.options.length;
    this.activeOnly.disabled = !copy;
    this.apply.textContent = copy ? 'Apply' : 'Start blank';
  }

  _apply() {
    const from = Number(this.from.value);
    this.onApply({ toIndex: this.toIndex, mode: this.mode, from: Number.isFinite(from) ? from : -1, activeOnly: this.activeOnly.checked });
  }
}
