// Transcript + CTC log-probs -> timed words, letters and syllables; and the
// whole clip -> cuts pipeline around an injected model runner. Pure
// JavaScript (no DOM, no Worker), so Node tests drive it with synthetic
// log-probs or with onnxruntime-web's WASM backend.
import { syllableSpans } from '../syllabify.js';
import { cutsFromAlignment } from '../cuts.js';
import { buildTargets, vocabInfo, TranscriptError } from './normalize.js';
import { forcedAlign, greedyDecode, AlignmentError } from './ctc.js';
import { syllableFrames } from './syllables.js';
import { FRAME_S, MODEL_SR, modelInput, emissions, framesFor } from './features.js';

/** How the aligner treats the word separator between typed tokens.
 *  'optional' (default): the path may skip it, so syllables typed as words
 *  ("fuck in") that the speaker runs together cost nothing; 'required':
 *  torchaudio's forced_align as in the reference aligner; 'none': no separators. */
export const DEFAULT_SEPARATOR = 'optional';

/** Untranscribed speech before the first or after the last typed word costs
 *  this many nats a frame over the model's best letter (forcedAlign
 *  `garbage`). Without it a transcript that starts mid-clip pulls its first
 *  word back onto the speech before it: on vox_full with the owner's
 *  transcript (no "God damn it. Fuck.") "Moth" started at 1.26 s instead of
 *  3.06 s (stem: 1.18 / 3.04; dev onset 3.075). 0-0.5 fixed it on both;
 *  1 and above did not. The full-transcript and clip1 results are unchanged. */
export const DEFAULT_GARBAGE = 0.5;

/**
 * @typedef {Object} AlignedSyllable
 * @property {string} label
 * @property {number} word
 * @property {number} start first letter's start (s)
 * @property {number} end last letter's end (s)
 * @property {number} nucleus the middle of its first vowel letter's first frame (s)
 * @property {number} confidence mean letter probability on the path, 0..1
 */

/**
 * Forced alignment of a typed transcript.
 * @param {{ logp: Float32Array, T: number, V: number }} em log-probs [T x V]
 * @param {string} transcript as typed (syllabify rules: dots split, hyphens break words)
 * @param {{ vocab: Record<string, number>, frameS?: number, separator?: 'optional'|'required'|'none',
 *   garbage?: number|null }} opts garbage: DEFAULT_GARBAGE; null = plain forced_align edges
 * @returns {{ words: Array<{ text: string, start: number, end: number,
 *   chars: Array<{ char: string, start: number|null, end: number|null, score: number|null }> }>,
 *   syllables: AlignedSyllable[], tokens: Array<{ char: string, start: number, end: number, score: number }|null>,
 *   target: string, score: number }}
 *   chars[i].start is null for a character the model does not hear (a dropped apostrophe).
 * @throws {TranscriptError} empty transcript, or a word the vocabulary cannot spell
 * @throws {AlignmentError} more letters than frames
 */
export function alignTranscript({ logp, T, V }, transcript, { vocab, frameS = FRAME_S, separator = DEFAULT_SEPARATOR, garbage = DEFAULT_GARBAGE }) {
  const syl = syllableSpans(transcript);
  if (!syl.syllables.length) throw new TranscriptError('The transcript has no words to align', {});
  const targets = buildTargets(syl.words, vocab, { separator: separator !== 'none' });
  const info = vocabInfo(vocab);
  const r = forcedAlign(logp, T, V, targets.tokens, {
    blank: info.blank, optional: separator === 'optional' ? targets.separator : null, garbage,
  });
  const sec = (f) => f * frameS;
  const tokens = r.spans.map((sp, k) => (sp ? { char: info.chars[targets.tokens[k]], start: sec(sp.start), end: sec(sp.end), score: sp.score } : null));
  const words = syl.words.map((text, w) => {
    const chars = [];
    for (let i = 0; i < text.length; i++) {
      const [a, b] = targets.chars[w][i] ?? [-1, -2];
      let s = null, e = null, sum = 0, n = 0;
      for (let k = a; k <= b; k++) {
        const sp = r.spans[k];
        if (!sp) continue;
        s = s == null ? sp.start : Math.min(s, sp.start);
        e = e == null ? sp.end : Math.max(e, sp.end);
        sum += sp.score; n++;
      }
      chars.push({ char: text[i], start: s == null ? null : sec(s), end: e == null ? null : sec(e), score: n ? sum / n : null });
    }
    const heard = chars.filter((c) => c.start != null);
    return { text, start: heard.length ? Math.min(...heard.map((c) => c.start)) : null, end: heard.length ? Math.max(...heard.map((c) => c.end)) : null, chars };
  });
  const syllables = syllableFrames(r.spans, targets, syl).map((s) => ({
    label: s.label, word: s.word, start: sec(s.first), end: sec(s.last), nucleus: sec(s.vowel) + frameS / 2, confidence: s.confidence,
  }));
  return { words, syllables, tokens, target: targets.text, score: r.score };
}

/**
 * A transcript suggestion from the model alone (greedy CTC decode), for a
 * clip with none typed. Never meant to overwrite what the user typed.
 * @param {{ logp: Float32Array, T: number, V: number }} em
 * @param {Record<string, number>} vocab
 * @returns {{ text: string, words: Array<{ text: string, start: number, end: number }> }} seconds
 */
export function suggestTranscript({ logp, T, V }, vocab, { frameS = FRAME_S } = {}) {
  const info = vocabInfo(vocab);
  const g = greedyDecode(logp, T, V, info.chars, { blank: info.blank, separator: info.separator });
  return { text: g.text.toLowerCase(), words: g.words.map((w) => ({ text: w.text.toLowerCase(), start: w.start * frameS, end: w.end * frameS })) };
}

/**
 * Model log-probs for a clip.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {(samples: Float32Array) => Promise<{ data: Float32Array, frames: number, vocab: number }>} run
 *   one forward pass (raw logits [frames x vocab])
 * @param {{ normalize?: boolean, chunkS?: number, overlapS?: number,
 *   onProgress?: (p: { phase: 'align', done: number, total: number }) => void }} [opts]
 * @returns {Promise<{ logp: Float32Array, T: number, V: number }>}
 */
export async function clipEmissions(mono, sampleRate, run, { normalize = true, chunkS, overlapS, onProgress } = {}) {
  const x = modelInput(mono, sampleRate, { normalize });
  // Shorter than one model frame (25 ms): ORT would fail inside its first
  // convolution with an unreadable shape error.
  if (framesFor(x.length) < 1) throw new AlignmentError(`the clip is too short to align (${Math.round((1000 * mono.length) / sampleRate)} ms)`);
  return emissions(x, (s) => run(s), {
    chunkS, overlapS, onChunk: (done, total) => onProgress?.({ phase: 'align', done, total }),
  });
}

/**
 * Clip + transcript -> cuts in proposeCuts' shape (cutsFromAlignment), with
 * the alignment behind them.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {string} transcript
 * @param {{ run: Function, vocab: Record<string, number>, normalize?: boolean, separator?: string,
 *   garbage?: number|null, refine?: boolean, chunkS?: number, overlapS?: number, onProgress?: Function,
 *   emissions?: { logp: Float32Array, T: number, V: number } }} opts
 *   `emissions` skips the model (already computed for this clip).
 * @returns {Promise<{ cuts: Object, alignment: Object, emissions: Object, ms: { model: number, align: number } }>}
 */
export async function alignClip(mono, sampleRate, transcript, opts) {
  // Validate the transcript before spending seconds on the model.
  const syl = syllableSpans(transcript);
  if (!syl.syllables.length) throw new TranscriptError('The transcript has no words to align', {});
  const targets = buildTargets(syl.words, opts.vocab);
  if (!opts.emissions) {
    // Every letter needs a frame (plus a blank between doubled letters);
    // say so before spending seconds on the model.
    const frames = framesFor(Math.round((mono.length * MODEL_SR) / sampleRate));
    const letters = targets.separator.reduce((n, s) => n + (s ? 0 : 1), 0);
    if (frames < letters) throw new AlignmentError(`the clip (${Math.round((1000 * mono.length) / sampleRate)} ms) is too short for ${letters} letters`);
  }
  const t0 = now();
  const em = opts.emissions ?? await clipEmissions(mono, sampleRate, opts.run, opts);
  const t1 = now();
  const alignment = alignTranscript(em, transcript, opts);
  const cuts = cutsFromAlignment(mono, sampleRate, alignment, { refine: opts.refine !== false });
  return { cuts, alignment, emissions: em, ms: { model: t1 - t0, align: now() - t1 } };
}

const now = () => (globalThis.performance?.now?.() ?? Date.now());

/**
 * Key for reusing a clip's emissions between transcript edits: the caller's
 * clip id plus the audio's length, rate and 64 spread samples, so audio
 * replaced under the same id runs the model again. null when no id is given.
 * @param {string|number|null|undefined} clipKey
 * @param {Float32Array} mono
 * @param {number} sampleRate
 */
export function emissionsKey(clipKey, mono, sampleRate) {
  if (clipKey == null) return null;
  let h = 2166136261;
  const n = mono.length;
  for (let i = 0; i < 64 && n; i++) {
    h = Math.imul(h ^ Math.round(mono[Math.floor((i * n) / 64)] * 32767), 16777619) >>> 0;
  }
  return `${clipKey}|${n}|${sampleRate}|${h.toString(16)}`;
}
