// Pure helpers the editor screen uses for snapping, following the selection
// through undo/redo and labelling the melody source. No DOM, so node:test
// covers them directly.

import { toFraction, LATTICE_MAX_DEN } from '../../../core/positions.js';
import { canonicalPos } from '../../../core/grid.js';

const EPS = 1e-9;

/** Nearest multiple of `unit` beats, exact for lattice units (1/3, 2/3, 1/16 ...). */
export function snapTo(pos, unit) {
  if (!Number.isFinite(pos)) return pos;
  if (!(unit > 0)) return canonicalPos(pos);
  const f = toFraction(unit, LATTICE_MAX_DEN);
  if (f.exact && f.num > 0) return canonicalPos((Math.round((pos * f.den) / f.num) * f.num) / f.den);
  return canonicalPos(Math.round(pos / unit) * unit);
}

function gcdInt(a, b) {
  a = Math.abs(a); b = Math.abs(b);
  while (b) { const t = a % b; a = b; b = t; }
  return a;
}

/**
 * The lattice a click or drag snaps to (spec "Loop behavior": clicking any
 * beat or fractional position moves the cursor there). Snapping to the
 * effective step alone fails under triplets: 2/3 counted from beat 0 skips
 * every odd beat. The unit is the largest one that holds both the plain step
 * (capped at a beat, so beats are always reachable) and the effective step:
 * 1/3 for a 1-beat triplet, 1/6 for a 1/2-beat triplet, min(1, step) otherwise.
 * @param {number} step loop.step in beats
 * @param {boolean} triplet loop.triplet
 * @returns {number} beats
 */
export function snapUnitFor(step, triplet) {
  const base = Math.min(1, step > 0 ? step : 1);
  if (!triplet) return base;
  const eff = (step > 0 ? step : 1) * (2 / 3);
  const a = toFraction(base, LATTICE_MAX_DEN), b = toFraction(eff, LATTICE_MAX_DEN * 3);
  if (!a.exact || !b.exact || !(a.num > 0) || !(b.num > 0)) return base / 3;
  // gcd(p/q, r/s) = gcd(p·s, r·q) / (q·s)
  const g = gcdInt(a.num * b.den, b.num * a.den);
  return g / (a.den * b.den);
}

const at = (e, voice, pos) => e.voice === voice && Math.abs(e.pos - pos) < EPS;

/**
 * Where a selection goes after a Change ({ added, removed }) from an edit,
 * an undo or a redo. Positions alone are not identity: undoing a move onto an
 * occupied spot restores the neighbour there, and the selection must follow
 * the moved placement back, not stay on the neighbour.
 * @param {{ type: string, voice: number, pos: number }|null} sel
 * @param {{ added?: object[], removed?: object[] }|null} change
 * @returns {{ type: string, voice: number, pos: number }|null} the new
 *   selection (the same object when the change does not touch it)
 */
export function followSelection(sel, change) {
  if (!sel || !change) return sel;
  const removed = change.removed || [], added = change.added || [];
  const gone = removed.find((e) => at(e, sel.voice, sel.pos));
  if (!gone) {
    // Something new at the selected spot with nothing removed there: the
    // selected event was not what the change saw, so drop the selection.
    return added.some((e) => at(e, sel.voice, sel.pos) && e.type !== sel.type) ? null : sel;
  }
  if (gone.type !== sel.type) return null;
  const same = (e) => e.type === gone.type && (gone.type !== 'place' || e.syllable === gone.syllable);
  // The same placement elsewhere (a move or its undo) wins, nearest first.
  // When several match (the same syllable placed twice), a match at the old
  // spot is the restored neighbour only if a match elsewhere exists too: a
  // move's undo puts both back, and the selection is the one that moved.
  const cands = added.filter(same);
  // An in-place edit that also moved others (a note length change): as many of
  // this syllable went as came, more than one, and one is still here.
  if (cands.length > 1 && removed.filter(same).length === cands.length && cands.some((e) => at(e, sel.voice, sel.pos))) return sel;
  const away = cands.filter((e) => !at(e, sel.voice, sel.pos));
  const pool = away.length && cands.length > 1 ? away : cands;
  let best = null, bestD = Infinity;
  for (const e of pool) {
    const d = Math.abs(e.pos - gone.pos) + (e.voice !== gone.voice ? 1e6 : 0);
    if (d < bestD) { best = e; bestD = d; }
  }
  if (best) return { type: best.type, voice: best.voice, pos: best.pos };
  // An in-place change of the same event (swap, override, hard flag) keeps
  // the selection when one event of that type still sits there.
  const here = added.find((e) => at(e, sel.voice, sel.pos) && e.type === sel.type);
  if (here && removed.filter((e) => e.type === sel.type).length === 1) return sel;
  return null;
}

/**
 * Which melody Melody mode reads (spec "Pitch"), as core resolveMelodyNotes
 * decides it: the MIDI when the source is MIDI and it gives notes; the
 * detected notes when the source is "detected" (the editor must label them
 * rough); otherwise none (source None, or MIDI with no notes loaded), and
 * every Melody placement uses the Chord target ('chord-fallback').
 * @param {object} state AppState-like ({ project, midi, melodyNotes })
 * @returns {'midi'|'detected'|'none'}
 */
export function melodySource(state) {
  const m = state?.project?.melody;
  const notes = state?.melodyNotes;
  if (m?.source === 'midi') return Array.isArray(notes) && notes.length ? 'midi' : 'none';
  return m?.source === 'detected' ? 'detected' : 'none';
}

export const MELODY_LABEL = { midi: 'Melody (MIDI)', detected: 'Melody (detected, rough)', none: 'Melody (none: Chord)' };
export const MELODY_TITLE = {
  midi: 'Melody notes from the MIDI file, aligned on the Mix tab',
  detected: 'Melody notes detected from the recording: rough, right on pitch about half the time. Load a MIDI file on the Mix tab for an accurate melody',
  none: 'No melody notes (source None, or the MIDI file is not loaded), so Melody mode uses the Chord target. Choose the detected melody or load a MIDI file on the Mix tab',
};
/** The editor's Melody overlay button text per source. */
export const MELODY_BUTTON = { midi: 'Melody (MIDI)', detected: 'Melody (rough)', none: 'Melody (none)' };

/**
 * The pitchTarget() arguments for the inspector's "next (Enter)" preview:
 * the project is passed so a null melodyNotes resolves the way the plan does
 * (no notes unless the source is "detected").
 */
export function previewTargetArgs(state, { mode, syllable, pos, manual }) {
  return {
    mode, syllable, pos, song: state.song, melodyNotes: state.melodyNotes ?? null, manual,
    project: state.project ?? null,
    confidenceThreshold: state.project?.melody?.confidence_threshold,
  };
}

/** Placeholders of the inspector's st and ¢ fields: the project's default offset (Setup, Manual). */
export function offsetPlaceholders(project) {
  const d = project?.defaults || {};
  const f = (v) => (Number.isFinite(v) ? String(v) : '0');
  return { semis: f(d.semitones), cents: f(d.cents) };
}
