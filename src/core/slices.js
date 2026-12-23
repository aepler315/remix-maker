// What one placement holds: a syllable of a clip, or a run of them played as
// one piece. A whole word is the default (owner decision 2026-12-23).
//
// A run's id names its ends: 'c1s1-2' is c1s1 to c1s2. Nothing is stored in
// the clip json: the run is read off the syllables whenever it is needed, so
// re-cutting the clip moves it too. A one-syllable word is its syllable.

export const UNITS = Object.freeze(['word', 'syllable']);
export const DEFAULT_UNIT = 'word';

const RUN = /^(.*s)(\d+)-(\d+)$/;

/** 'c1s1-2' → ['c1s1', 'c1s2']; a plain syllable id → [id, id]. */
export function runEnds(id) {
  const m = RUN.exec(String(id));
  return m ? [m[1] + m[2], m[1] + m[3]] : [String(id), String(id)];
}

/** The id of the run from one syllable id to another. */
export function runId(first, last) {
  const m = /s(\d+)$/.exec(last);
  return first === last || !m ? first : `${first}-${m[1]}`;
}

/** Syllables an id covers, in order; empty when the clip does not have them. */
export function syllablesIn(clip, id) {
  const [a, b] = runEnds(id);
  const s = clip?.syllables || [];
  const i = s.findIndex((x) => x.id === a);
  const k = a === b ? i : s.findIndex((x) => x.id === b);
  return i < 0 || k < i ? [] : s.slice(i, k + 1);
}

/**
 * Several syllables as one slice: the audio from the first to the last,
 * landing on the first vowel. It is tuned by one pitch, that of its longest
 * confidently pitched syllable, so the tune of the voice inside it is kept.
 */
function merge(list) {
  if (list.length < 2) return list[0] ?? null;
  const weight = (s) => (s.end - s.start) * (s.voiced ?? 1) * (s.f0_hz > 0 ? 1 : 0) * (s.f0_confident === false ? 0.01 : 1);
  const main = list.reduce((a, b) => (weight(b) > weight(a) ? b : a));
  const first = list[0], last = list[list.length - 1];
  return {
    ...main, id: runId(first.id, last.id), label: list.map((s) => s.label).join(''),
    start: first.start, end: last.end, anchor: first.anchor, anchor_manual: first.anchor_manual,
    fade_in_ms: first.fade_in_ms, fade_out_ms: last.fade_out_ms, parts: list.map((s) => s.id),
  };
}

/** The syllable or run an id names, or null. */
export function sliceOf(clip, id) {
  return merge(syllablesIn(clip, id));
}

/** The piece that syllable `index` belongs to: { slice, first, last } (syllable indices). */
export function chunkAt(clip, index, unit = DEFAULT_UNIT) {
  const s = clip?.syllables;
  if (!s?.[index]) return null;
  let first = index, last = index;
  const word = s[index].word;
  if (unit === 'word' && word != null && (s[index].kind ?? 'word') === 'word') {
    const same = (x) => x && x.word === word && (x.kind ?? 'word') === 'word';
    while (same(s[first - 1])) first--;
    while (same(s[last + 1])) last++;
  }
  return { slice: merge(s.slice(first, last + 1)), first, last };
}

/** Every piece of a clip in order. */
export function chunksOf(clip, unit = DEFAULT_UNIT) {
  const out = [];
  const n = clip?.syllables?.length || 0;
  for (let i = 0; i < n;) { const c = chunkAt(clip, i, unit); out.push(c); i = c.last + 1; }
  return out;
}

/** An id carried through a re-cut's id map (old → new, or null when gone). Undefined when it does not change. */
export function mapRun(map, id) {
  const [a, b] = runEnds(id);
  if (!map.has(a) && !map.has(b)) return undefined;
  const x = map.has(a) ? map.get(a) : a, y = map.has(b) ? map.get(b) : b;
  if (x === null && y === null) return null;
  const to = runId(x ?? y, y ?? x);
  return to === id ? undefined : to;
}
