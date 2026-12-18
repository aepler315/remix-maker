// Aligned letters -> syllable times.
//
// One token the user typed is one word (syllableSpans); a word of several
// syllables is split where syllabify splits its letters (moth|er), and the
// boundary is read from the aligner's time for the letters either side of
// that split. A CTC model emits each letter as a short spike, often a frame
// or two, so "where the letter starts" is only known to a frame (20 ms); the
// rule for turning two neighbouring spikes into one cut is a parameter here
// and was chosen by measurement (tools/eval-align.mjs, docs in index.js).
import { FRAME_S } from './features.js';

const VOWELS = /[aeiouyAEIOUY]/;

/**
 * @typedef {Object} SyllableTime
 * @property {string} label
 * @property {number} word
 * @property {number} first first frame of the syllable's first letter
 * @property {number} last end frame (exclusive) of its last letter
 * @property {number} vowel start frame of its first vowel letter (first letter when none)
 * @property {number} confidence mean per-letter probability on the path, 0..1
 */

/**
 * @param {Array<{start: number, end: number, score: number}|null>} spans forcedAlign().spans
 * @param {{ chars: Array<Array<[number, number]>> }} targets buildTargets()
 * @param {{ words: string[], syllables: Array<{label: string, word: number, start: number, end: number}> }} syl syllableSpans()
 * @returns {SyllableTime[]}
 */
export function syllableFrames(spans, targets, syl) {
  return syl.syllables.map((s) => {
    const per = targets.chars[s.word];
    const word = syl.words[s.word];
    let first = Infinity, last = -Infinity, vowel = null, sum = 0, n = 0;
    for (let i = s.start; i < s.end; i++) {
      const [a, b] = per[i] ?? [-1, -2];
      for (let k = a; k <= b; k++) {
        const sp = spans[k];
        if (!sp) continue;
        if (sp.start < first) first = sp.start;
        if (sp.end > last) last = sp.end;
        if (vowel == null && VOWELS.test(word[i])) vowel = sp.start;
        sum += sp.score; n++;
      }
    }
    if (!Number.isFinite(first)) { first = NaN; last = NaN; }
    return { label: s.label, word: s.word, first, last, vowel: vowel ?? first, confidence: n ? sum / n : 0 };
  });
}

/**
 * Boundary times between consecutive syllables (seconds).
 * @param {SyllableTime[]} st
 * @param {{ rule?: 'next'|'prev'|'mid', offsetS?: number, frameS?: number, timeScale?: number }} [opts]
 *   next: the next syllable's first letter starts the boundary; prev: the
 *   previous syllable's last letter ends it; mid: halfway between.
 *   offsetS shifts frame times (frame i covers i * 20 ms + [0, 25) ms).
 * @returns {{ start: number, end: number, cuts: number[], vowels: number[] }}
 */
export function syllableBoundaries(st, { rule = 'mid', offsetS = 0, frameS = FRAME_S, timeScale = 1 } = {}) {
  const sec = (f) => (f * frameS + offsetS) * timeScale;
  const cuts = [];
  for (let i = 0; i + 1 < st.length; i++) {
    const a = st[i].last, b = st[i + 1].first;
    const f = rule === 'next' ? b : rule === 'prev' ? a : (a + b) / 2;
    cuts.push(sec(f));
  }
  return {
    start: st.length ? sec(st[0].first) : 0,
    end: st.length ? sec(st[st.length - 1].last) : 0,
    cuts,
    vowels: st.map((s) => sec(s.vowel)),
  };
}
