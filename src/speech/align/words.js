// Word detection from the CTC model's emissions (no transcript), and the
// per-segment aligner that times a typed box against its own segment only
// (owner decision 2026-12-18, audio-first Clips flow; see speech/words.js).
// Pure JavaScript: the emissions come from the worker's model run.
//
// Detection. Frames where the model puts at least LETTER_MASS of its
// probability on letters (not blank, not the word separator '|') are letter
// frames; letter frames inside a pause are dropped (the model "hears"
// letters in near silence: a breath, the bleed before clip1's first word).
// Consecutive letter frames belong to one word unless a pause
// (PAUSE_MIN_S) lies between them or the separator reaches
// SEPARATOR_PROB there. Each run of letters is a word core; its edges come
// from the audio (finishSegments): letters sit late in their sounds, so the
// cores only say which sound belongs to which word.
//
// Measured 2026-12-18 (tools/eval-words.mjs, Chrome WebGPU; the Node WASM
// emissions used while tuning give the same segments):
//  - clip1 ("mother fucker son of a bitch"), truth word starts 0.445 1.158
//    1.685 2.085 2.170 2.495, end 3.300: 6 segments, but not the 6 words
//    (target not met): the tail of the previous phrase's "fuck" (0.13-0.45 s,
//    which the crop keeps), mother, fuck | er (the model puts a separator,
//    p 0.55, between them), "son of a" as one segment (no separator or dip
//    inside it; the user types "son of a" in that box) and bitch. Nearest
//    segment edge to each truth edge: 0 11 21 -379 329 4 -35 ms, 5 of 7
//    within 40 ms ("of" and "a" start inside the merged segment). The
//    envelope fallback: 0 11 95 -305 329 4 -35 (4 of 7).
//  - vox_full: 50 segments for the 46 words of vox_align_whisper.json (23
//    one-to-one, 9 merged, 3 split, 15 extra); of the 48 dev-set words 26
//    stand alone in a segment, 21 share one, 1 is split, none is missed; 10
//    of the 13 segments holding no word are the music after 23.3 s. The
//    envelope fallback isolates 15 of 48.
//  - Cost: the model run 302 ms (clip1) and 730 ms (vox_full, 27 s) on
//    WebGPU, about 1.4 s and 12 s on Node WASM; detection itself 14 ms.
//  - The separator alone does not mark words on this speaker: it fires
//    inside "mother" (0.94 s, p 0.75) and at fuck|er (0.55) as strongly as at
//    er|son (0.60). Requiring a band-envelope dip as well (6-12 dB) cost more
//    real splits on vox_full than it saved (isolated dev words 27 -> 11-15 of 44);
//    pauses alone isolate 3 of 44. Thresholds 0.4-0.5 were best (27-28 of 44).
//  - Speed of the per-segment step (2026-12-19, tools/eval-words.mjs, Chrome
//    WebGPU): after detectWords the client keeps the clip's model output
//    (client.js), so alignWords runs on the main thread: every box of the
//    typed rant in one call 43-46 ms (two runs), which includes the envelope
//    analysis of a fresh sample array (the eval reloads the audio for each
//    call; about 3 ms in Node once the clip's envelope is cached), clip1 6 ms.
//    A typed word on clip1 came back in 6 ms while vox_full's detection under
//    a new key ran for 778 ms; before, it waited in the worker's queue for
//    that run (23 s on WASM in the review). A clip first seen by alignWords
//    costs one worker model run (774-786 ms), then 42-43 ms. syllablesForWords
//    with wait: false gave the envelope split in 16 ms and the aligner's slices
//    791-797 ms later, identical to wait: true.
//  - Letter probability does not say whether a segment is speech (the noise
//    tail scores 0.58, real words 0.16-0.96), so `confidence` is only shown,
//    never used to drop a segment. The music after 23.5 s in vox_full comes
//    out as about 11 extra segments (letters such as "ting"); the user skips
//    them.
import { syllableSpans } from '../syllabify.js';
import { finishSegments, wordPauses, SEGMENT_MARGIN_S } from '../words.js';
import { buildTargets, vocabInfo } from './normalize.js';
import { AlignmentError } from './ctc.js';
import { alignTranscript, DEFAULT_GARBAGE, DEFAULT_SEPARATOR } from './aligner.js';
import { FRAME_S } from './features.js';

/** A frame is a letter frame when the letters' probabilities sum to at least this. */
export const LETTER_MASS = 0.3;
/** The word separator splits two letter runs when it reaches this probability between them. */
export const SEPARATOR_PROB = 0.5;

/**
 * Word segments from a clip's emissions.
 * @param {{ logp: Float32Array, T: number, V: number }} em log-probs [T x V]
 * @param {Float32Array} mono the clip (edges are refined on it)
 * @param {number} sampleRate
 * @param {{ vocab: Record<string, number>, frameS?: number, letterMass?: number, separatorProb?: number }} opts
 * @returns {{ segments: Array<{ start: number, end: number, confidence: number, guess: string,
 *   letters: number, level_db: number|null }>, source: 'aligner' }}
 *   confidence: the mean probability of the segment's letters (display only);
 *   guess: the greedy spelling of its letters, lower case (display only, never applied);
 *   letters: its letter frames; level_db: its loudest instant re the clip's loudest.
 */
export function detectWordsFromEmissions(em, mono, sampleRate, { vocab, frameS = FRAME_S, letterMass = LETTER_MASS, separatorProb = SEPARATOR_PROB } = {}) {
  const { logp, T, V } = em;
  const info = vocabInfo(vocab);
  const blank = info.blank, sep = info.separator;
  const pauses = wordPauses(mono, sampleRate);
  const inPause = (t) => {
    // pauses are in time order; few per clip, a linear scan is fine
    for (const q of pauses) { if (q.start >= t) break; if (t < q.end) return q; }
    return null;
  };
  const prob = (t, v) => (v == null ? 0 : Math.exp(logp[t * V + v]));
  const spikes = [];
  for (let t = 0; t < T; t++) {
    const mass = 1 - prob(t, blank) - prob(t, sep);
    if (mass < letterMass) continue;
    if (inPause((t + 0.5) * frameS)) continue;
    let a = -1;
    for (let v = 0; v < V; v++) {
      if (v === blank || v === sep || !info.chars[v] || info.chars[v].startsWith('<')) continue;
      if (a < 0 || logp[t * V + v] > logp[t * V + a]) a = v;
    }
    if (a >= 0) spikes.push({ t, ch: info.chars[a], p: prob(t, a) });
  }
  const cores = [], links = [];
  let cur = null;
  for (let i = 0; i < spikes.length; i++) {
    const s = spikes[i];
    if (cur) {
      const prev = spikes[i - 1];
      let best = 0, at = -1;
      for (let t = prev.t + 1; t < s.t; t++) { const p = prob(t, sep); if (p > best) { best = p; at = t; } }
      let pause = null;
      if (s.t > prev.t + 1) {
        const a = (prev.t + 1) * frameS, b = s.t * frameS;
        // Every pause in the gap: the word before ends by the first, the next starts after the last.
        for (const q of pauses) if (q.end > a && q.start < b) pause = pause ? { start: pause.start, end: q.end } : { start: q.start, end: q.end };
      }
      if (pause || best >= separatorProb) {
        cores.push(core(cur, frameS));
        links.push({ pause, at: pause ? null : (at + 0.5) * frameS });
        cur = null;
      }
    }
    (cur ??= []).push(s);
  }
  if (cur) cores.push(core(cur, frameS));
  return { segments: finishSegments(mono, sampleRate, cores, links), source: 'aligner' };
}

function core(spikes, frameS) {
  let guess = '', last = null, lt = -2, sum = 0;
  for (const x of spikes) {
    if (x.ch !== last || x.t !== lt + 1) guess += x.ch;
    last = x.ch; lt = x.t; sum += x.p;
  }
  return {
    first: spikes[0].t * frameS, last: (spikes[spikes.length - 1].t + 1) * frameS,
    confidence: Math.round((sum / spikes.length) * 1000) / 1000, guess: guess.toLowerCase(), letters: spikes.length,
  };
}

/**
 * The per-segment aligner for syllablesFromSegments: a box's text forced-aligned
 * against only its segment's emissions (plus `marginS` either side, whose audio
 * the Viterbi's garbage edges absorb), so a wrong box cannot drag any other.
 * @param {{ logp: Float32Array, T: number, V: number }} em the whole clip's emissions
 * @param {{ vocab: Record<string, number>, frameS?: number, marginS?: number, garbage?: number|null,
 *   separator?: 'optional'|'required'|'none' }} opts
 * @returns {(seg: { start: number, end: number }, text: string) =>
 *   Array<{ label: string, word: number, start: number, end: number, nucleus: number, confidence: number }>}
 *   syllable times in clip seconds
 * @throws (from the returned function) TranscriptError for a word the model cannot spell or a
 *   number; AlignmentError when the box has more letters than its segment has model frames
 */
export function segmentAligner(em, { vocab, frameS = FRAME_S, marginS = SEGMENT_MARGIN_S, garbage = DEFAULT_GARBAGE, separator = DEFAULT_SEPARATOR } = {}) {
  return ({ start, end }, text) => {
    const syl = syllableSpans(text);
    const targets = buildTargets(syl.words, vocab); // TranscriptError before any work
    const letters = targets.separator.reduce((n, s) => n + (s ? 0 : 1), 0);
    const own = Math.round((end - start) / frameS);
    if (letters > own) {
      throw new AlignmentError(`${letters} letters do not fit in ${Math.round((end - start) * 1000)} ms (${own} model frames): widen the segment or merge it with the next`);
    }
    const f0 = Math.max(0, Math.floor((start - marginS) / frameS));
    const f1 = Math.min(em.T, Math.ceil((end + marginS) / frameS));
    if (f1 - f0 < letters) throw new AlignmentError(`the segment is too short for ${letters} letters`);
    const sub = { logp: em.logp.subarray(f0 * em.V, f1 * em.V), T: f1 - f0, V: em.V };
    const a = alignTranscript(sub, text, { vocab, frameS, separator, garbage });
    const off = f0 * frameS;
    return a.syllables.map((s) => ({ ...s, start: s.start + off, end: s.end + off, nucleus: s.nucleus + off }));
  };
}
