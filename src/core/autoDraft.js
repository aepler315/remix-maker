// Auto-draft: place a clip in a section without tapping.
//
// Each phrase of the clip gets a window of whole bars. Inside it a dynamic
// program picks one position per piece (word or syllable), weighing three
// things: the spacing the voice had when it was spoken, stressed pieces on
// strong beats (and weak ones off them), and note starts of the melody. A
// style is a set of those weights. The result is ordinary place events.

import { canonicalPos, POS_EPSILON } from './grid.js';
import { chunksOf } from './slices.js';

export const DRAFT_STYLES = Object.freeze({
  // As spoken, slid so its strongest words meet the beat. It answers the song: the phrase sits in the last
  // bars of its window, after the song has had the first (owner decision 2026-12-24).
  speech: Object.freeze({ unit: 'word', res: 16, spacing: 40, metric: 1, note: 0, late: 0.05, answer: true, pitch_mode: 'keysnap' }),
  // Stressed syllables on strong beats, weak ones between them.
  beat: Object.freeze({ unit: 'syllable', res: 4, spacing: 0.7, metric: 2.2, note: 0, echo: true, pitch_mode: 'chord' }),
  // One syllable per melody note, held for the note.
  melody: Object.freeze({ unit: 'syllable', res: 4, spacing: 0.25, metric: 0.5, note: 3, late: 0.25, sing: true, pitch_mode: 'melody' }),
});

const WEAK = new Set(('a an the of to in on at by for from with and or but nor as if so is am are was were be been do does did '
  + 'has have had it its he she we you they me him her us them my your his our their that this will would can could').split(' '));

const SAY_TWICE = 2;       // a line is said this often before the vocal moves on (owner decision 2026-12-24)
const LINE_GAP_S = 0.2;    // a pause this long between two pieces starts a new line
const BREATH = 1.2;        // a phrase's window is at least this much longer than the phrase
const MAX_BARS = 8;
const MIN_GAP_S = 0.11;    // never two onsets closer than this
const MAX_SQUEEZE = 0.55;  // nor a piece cut to less than this share of its length
const MAX_SUSTAIN = 2.5;   // sung pieces stretch at most this much
const TUNE_BELOW = 7;      // semitones under the section's median that still count as tune

/** 0 (weak) to 1 (strong), guessed from the text: function words and later syllables are weak. */
export function stressOf(syllables, i, words = []) {
  const s = syllables[i];
  const later = i > 0 && s.word != null && syllables[i - 1].word === s.word;
  if (later) return 0.2;
  const text = String((s.word != null ? words[s.word] : null) ?? s.label ?? '').toLowerCase().replace(/[^a-z']/g, '');
  return WEAK.has(text) ? 0.1 : 0.85;
}

/** How strong a position is in its bar: downbeat 1, mid-bar 0.8, other beats 0.55, then eighths and finer. */
export function metricWeight(grid, pos) {
  const bar = grid.barAt(pos);
  const p = canonicalPos(pos - bar.startPos);
  const near = (x) => Math.abs(x - Math.round(x)) < 1e-4;
  if (near(p)) {
    const k = Math.round(p);
    if (k === 0 || k === bar.meter) return 1;
    return bar.meter % 2 === 0 && k === bar.meter / 2 ? 0.8 : 0.55;
  }
  return near(p * 2) ? 0.3 : near(p * 4) ? 0.12 : 0;
}

/** The notes of [from, to) that carry the tune: accompaniment well under it is left out. */
export function tuneNotes(notes, from, to) {
  const list = (notes || []).filter((n) => n.start_beat >= from - 0.15 && n.start_beat < to && n.end_beat - n.start_beat >= 0.12);
  if (!list.length) return [];
  const len = (n) => n.end_beat - n.start_beat;
  const half = list.reduce((q, n) => q + len(n), 0) / 2;
  let sum = 0, median = list[0].midi;
  for (const n of [...list].sort((a, b) => a.midi - b.midi)) { sum += len(n); median = n.midi; if (sum >= half) break; }
  return list.filter((n) => n.midi >= median - TUNE_BELOW).sort((a, b) => a.start_beat - b.start_beat);
}

/** The clip as lines of pieces: { id, stress, lead, body, at } (seconds). A line ends with its phrase, or at a pause. */
function phrasesOf(clip, unit) {
  const syl = clip?.syllables || [];
  const out = [];
  let prev = null;
  for (const { slice, first, last } of chunksOf(clip, unit)) {
    if ((syl[first].kind ?? 'word') !== 'word') continue;
    let stress = 0;
    for (let i = first; i <= last; i++) stress = Math.max(stress, stressOf(syl, i, clip.words));
    if (!prev || (syl[first].phrase ?? 0) !== (prev.phrase ?? 0) || slice.start - prev.end >= LINE_GAP_S) out.push([]);
    prev = syl[last];
    out[out.length - 1].push({ id: slice.id, stress, lead: slice.anchor - slice.start, body: slice.end - slice.anchor, at: slice.anchor });
  }
  return out.map((pieces) => {
    const strong = pieces.filter((p) => p.stress > 0.5);
    if (strong.length) strong[strong.length - 1].stress = 1; // a phrase lands on its last strong word
    return pieces;
  });
}

const gapsOf = (pieces) => pieces.map((p, i) => (i === 0 ? 0 : p.at > pieces[i - 1].at ? p.at - pieces[i - 1].at : pieces[i - 1].body + p.lead));

/** Best position for each piece in [from, to), or null when they do not fit. */
function fit(pieces, { grid, from, to, style, notes }) {
  const gaps = gapsOf(pieces);
  const at = [];
  for (let k = 0; k <= Math.round((to - from) * style.res); k++) at.push(canonicalPos(from + k / style.res));
  while (at.length && at[at.length - 1] >= to - POS_EPSILON) at.pop();
  const time = at.map((p) => grid.timeAt(p));
  const endTime = grid.timeAt(to);
  const startTime = grid.timeAt(from);
  const beatW = at.map((p) => metricWeight(grid, p));
  // A transcribed note starts a little late, so it belongs to the nearest step.
  const noteW = at.map((p) => {
    const n = notes.find((x) => Math.abs(x.start_beat - p) <= 0.5 / style.res);
    return n ? 0.6 + Math.min(0.4, (n.end_beat - n.start_beat) * 0.5) : 0;
  });
  const gain = (i, k) => style.metric * (pieces[i].stress - 0.45) * beatW[k]
    + style.note * (noteW[k] > 0 ? noteW[k] * (0.6 + 0.4 * pieces[i].stress) : -0.5);
  const back = [];
  let best = at.map((p, k) => (time[k] - pieces[0].lead < startTime - 0.12 ? -Infinity : gain(0, k) - (style.late || 0) * (p - from)));
  for (let i = 1; i < pieces.length; i++) {
    const least = Math.max(MIN_GAP_S, MAX_SQUEEZE * (pieces[i - 1].body + pieces[i].lead));
    const next = at.map(() => -Infinity), from_ = at.map(() => -1);
    for (let k = 1; k < at.length; k++) {
      for (let j = 0; j < k; j++) {
        const gap = time[k] - time[j];
        if (best[j] === -Infinity || gap < Math.min(least, gaps[i] * 0.9)) continue;
        const off = Math.log2(gap / gaps[i]);
        const v = best[j] - style.spacing * off * off;
        if (v > next[k]) { next[k] = v; from_[k] = j; }
      }
      next[k] += gain(i, k);
    }
    back.push(from_);
    best = next;
  }
  const last = pieces[pieces.length - 1];
  let end = -1;
  for (let k = 0; k < at.length; k++) {
    if (best[k] === -Infinity || time[k] + last.body * 0.8 > endTime) continue;
    if (end < 0 || best[k] > best[end] + 1e-9) end = k;
  }
  if (end < 0) return null;
  const out = [end];
  for (let i = back.length - 1; i >= 0; i--) out.unshift(back[i][out[0]]);
  return out.map((k) => at[k]);
}

/**
 * Place events for a clip in [from, to), in one style. Each phrase is said
 * twice, then the next one takes over; after the clip's last phrase the
 * earlier ones come round again.
 * `line` is the phrase to start on, `step` -1 goes to the phrase before instead.
 * @param {{ clip: object, grid: BeatGrid, from: number, to: number, voice?: number,
 *           style?: 'speech'|'beat'|'melody', melodyNotes?: object[],
 *           line?: number, step?: 1|-1 }} opts
 * @returns {object[]} place events in song order; each carries the style's pitch mode as an override
 */
export function draftSection({ clip, grid, from, to, voice = 1, style = 'beat', melodyNotes = null, line = 0, step = 1 }) {
  const st = DRAFT_STYLES[style];
  if (!st) throw new Error(`unknown draft style: ${style}`);
  const phrases = phrasesOf(clip, st.unit).filter((p) => p.length);
  if (!phrases.length || !(to > from)) return [];
  const notes = st.note ? tuneNotes(melodyNotes, from, to) : [];
  const edges = grid.bars().filter((b) => b.startPos >= from - POS_EPSILON && b.startPos < to - POS_EPSILON).map((b) => b.startPos);
  if (!edges.length || edges[0] > from + POS_EPSILON) edges.unshift(from);
  edges.push(to);
  const out = [];
  for (let e = 0, turn = 0; e < edges.length - 1; turn++) {
    const n = phrases.length;
    let pieces = phrases[(((line + step * Math.floor(turn / SAY_TWICE)) % n) + n) % n];
    // The third of every four turns of a one-phrase clip says its second half twice, so a loop does not repeat unchanged.
    if (st.echo && n === 1 && turn % 4 === 2) {
      const cut = pieces.findIndex((p, i) => i >= pieces.length / 2 && p.stress > 0.5);
      if (cut > 0) pieces = [...pieces.slice(cut), ...pieces.slice(cut)];
    }
    const spoken = gapsOf(pieces).reduce((a, b) => a + b, 0) + pieces[0].lead + pieces[pieces.length - 1].body;
    let bars = 1;
    while (bars < MAX_BARS && grid.timeAt(edges[Math.min(e + bars, edges.length - 1)]) - grid.timeAt(edges[e]) < spoken * BREATH && e + bars < edges.length - 1) bars *= 2;
    let stop = Math.min(e + bars, edges.length - 1);
    // Answering: the line takes the bars it needs at the end of its window.
    const need = (last) => { let k = last - 1; while (k > e && grid.timeAt(edges[last]) - grid.timeAt(edges[k]) < spoken) k--; return k; };
    if (st.answer && need(stop) === e && e + bars * 2 < edges.length) stop = e + bars * 2; // no bar left for the tune: take a longer window
    const enter = st.answer ? need(stop) : e;
    const within = (a) => fit(pieces, { grid, from: edges[a], to: edges[stop], style: st, notes });
    const pos = within(enter) ?? (enter > e ? within(e) : null);
    if (pos) {
      pieces.forEach((p, i) => {
        const ev = { type: 'place', voice, pos: pos[i], syllable: p.id, override: { pitch_mode: st.pitch_mode } };
        if (st.sing) {
          const n = notes.find((x) => Math.abs(x.start_beat - pos[i]) <= 0.5 / st.res);
          const room = Math.min((n ? n.end_beat : 0) - pos[i], (pos[i + 1] ?? edges[stop]) - pos[i]);
          const natural = p.body / grid.periodAt(pos[i]);
          if (room > natural) ev.len = canonicalPos(Math.min(room, natural * MAX_SUSTAIN));
        }
        out.push(ev);
      });
    }
    e = stop;
  }
  return out;
}
