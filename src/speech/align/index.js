// Transcript-driven syllable cuts (owner decision 2026-12-18): an in-browser
// CTC forced aligner (onnxruntime-web, WebGPU else WASM) over the typed
// transcript, with the envelope proposeCuts as the fallback.
//
// Units: one token the user types is one word. A word of several syllables
// splits where syllabify() splits its letters (moth|er), timed by the
// aligner's letters either side. Users who want a word split their own way
// type its syllables as words ("fuck in", "stew pid"): the word separator
// between typed tokens is optional to the aligner, so running them together
// costs nothing.
//
// Pipeline (worker.js): resample to 16 kHz (torchaudio's sinc kernel),
// zero-mean/unit-variance, 30 s windows with 2 s overlap on longer audio,
// CTC log-probs, one Viterbi over the stitched frames (ctc.js, as
// torchaudio forced_align plus optional separators and untranscribed-edge
// "garbage"), letters -> syllables (syllables.js), then cutsFromAlignment
// (speech/cuts.js): each cut at the band-envelope dip between the two
// syllables' vowel letters, pulled towards the aligner's boundary.
//
// Measurements (tools/eval-align.mjs, Chrome, RTX 3060, 2026-12-18):
//  - Model: HuBERT-large 960 h, 4-bit (241 MB; 3.8 s download from Hugging
//    Face here, 0.5-0.9 s reload from Cache Storage). clip1 boundaries
//    against truth.json: 15 -12 -37 -5 21 -6 36 4 -20 ms (7 of 9 within
//    30 ms; proposeCuts: 3 of 9, up to 367 ms off). vox_full with the full
//    transcript: 39 of 50 dev-set vowel onsets inside their own syllable,
//    anchor median 40.9 ms. Model time on the 27 s rant: 0.73 s WebGPU,
//    23 s WASM (one thread); identical cuts on both. The 8-bit models fall
//    off WebGPU (12 s on the rant) and HuBERT 8-bit aligns far worse (clip1
//    4 of 9, dev 23 of 50); wav2vec2 base fp32 / 8-bit get clip1 6 of 9 but
//    dev 31 / 15 of 50; XLSR-53 English clip1 3 of 9, dev 37 of 50.
//  - Acoustic refinement (cutsFromAlignment) helps clip1 (5 -> 7 of 9) and is
//    mixed on the dev set (own-slice 38 -> 39, anchor within 50 ms 34 -> 32).
//  - Known failure: one Viterbi path covers the whole clip, so a stretch the
//    model hears badly drags every later word. On vox_full the last six
//    syllables ("pid son of a bitch Fuck") are 0.7-4 s off with every model
//    and both transcripts: "pid" spans 19.6-22.0 s, "son" sits on the real
//    "Fuck" (22.74 s) and the rest land in the trailing music (23.5-27 s).
//    Aligning the phrase 18.5-21.6 s alone puts every syllable within
//    ~0.3 s of the dev labels, so per-phrase alignment (or trimming the
//    clip) contains it. Confidence is the model's letter probability, not a
//    boundary-reliability signal: correctly placed "of"/"a" on clip1 score
//    0.01 while the misplaced tail scores 0.07-0.32.
//    Two other per-syllable signals were measured for flagging misplaced
//    syllables and rejected (.smoke/feat/aligner/fit.mjs, default model):
//    the forced path's per-frame gap to the best label (correct clip1 "a"
//    4.84 nats, misplaced tail 0.21-0.54, "the quick brown fox jumps" on
//    clip1 0.28-2.74, two words on trailing music 0.2-1.96) and duration
//    (only "pid" 1.34 s and "bitch" 0.88 s stand out; every correct
//    syllable <= 0.46 s, but the misplaced "son"/"of"/"a" are 0.02-0.42 s).
//    Neither separates; nothing flags a wrong transcript.
//  - Requests run one at a time in the worker (worker-core.js), and
//    AlignerClient.align times out (alignTimeoutMs), tears the worker down
//    and falls back here to envelope cuts; the next call reloads it.
import { proposeCuts } from '../cuts.js';
import { syllabify } from '../syllabify.js';
import { detectWordsEnvelope, syllablesFromSegments, boxNeedsAlignment, reconcileSegments } from '../words.js';

export { AlignerClient, AlignerTimeout, alignTimeoutMs } from './client.js';
export { MODELS, DEFAULT_MODEL, modelUrl } from './models.js';
export { TranscriptError, numberMessage } from './normalize.js';
export { AlignmentError } from './ctc.js';
export { alignTranscript, alignClip, suggestTranscript } from './aligner.js';
export { isModelCached, clearModelCache, CACHE_NAME } from './cache.js';
export { detectWordsFromEmissions, segmentAligner, LETTER_MASS, SEPARATOR_PROB } from './words.js';
export {
  detectWordsEnvelope, syllablesFromSegments, segmentsNeedAlignment, boxNeedsAlignment, transcriptFromSegments,
  prefillSegmentText, reconcileSegments, boxProblem, cleanBoxText,
} from '../words.js';

// ---- audio-first Clips flow (owner decision 2026-12-18): detect words, label, syllables

/**
 * Word segments for a clip, no transcript: from the model when the aligner is
 * loaded (detectWords), else (or when it fails, or hears no letters at all)
 * from the loudness envelope (detectWordsEnvelope). Never waits for a model
 * download: call aligner.load() up front and detect again when it resolves,
 * passing the segments the user has worked on as `previous` so nothing typed
 * or dragged is lost (reconcileSegments).
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {{ aligner?: import('./client.js').AlignerClient|null, clipKey?: string, onProgress?: Function,
 *   timeoutMs?: number, previous?: Array<Object>|null }} [opts]
 *   previous: the clip's current segments; when given, every typed, skipped or hand-edged one is
 *   kept exactly and the new detection only fills the time between them
 * @returns {Promise<{ segments: Array<{ start: number, end: number, confidence: number|null, guess: string,
 *   level_db: number|null, letters?: number }>, source: 'aligner'|'envelope', fallbackReason?: string|null,
 *   model?: string, backend?: string, emissionsReused?: boolean, ms?: Object,
 *   reconciled?: { kept: number, added: number, trimmed: number, dropped: number } }>}
 *   fallbackReason (envelope only): null when no aligner was ready, the error's message when the
 *   model failed, 'the model heard no words' when the model found none and the envelope did
 *   (sung or processed vocals). When neither finds any (steady noise, silence) the result is
 *   { segments: [], source: 'aligner', fallbackReason: null }.
 *   With `previous`, segments are reconcileSegments' (kept ones carry their text and flags).
 */
export async function detectWordsWithAligner(mono, sampleRate, { aligner = null, clipKey = null, onProgress, timeoutMs, previous = null } = {}) {
  const finish = (r) => {
    if (!Array.isArray(previous)) return r;
    const m = reconcileSegments(previous, r.segments);
    return { ...r, segments: m.segments, reconciled: { kept: m.kept, added: m.added, trimmed: m.trimmed, dropped: m.dropped } };
  };
  let fallbackReason = null;
  if (aligner?.ready) {
    try {
      const r = await aligner.detectWords(mono, sampleRate, { clipKey, onProgress, timeoutMs });
      if (r.segments?.length) return finish({ ...r, source: 'aligner' });
      fallbackReason = 'the model heard no words';
    } catch (e) {
      fallbackReason = e?.message || String(e);
    }
  }
  const env = detectWordsEnvelope(mono, sampleRate);
  if (!env.segments.length && fallbackReason === 'the model heard no words') return finish({ segments: [], source: 'aligner', fallbackReason: null });
  return finish({ ...env, source: 'envelope', fallbackReason });
}

/**
 * Syllable slices for labelled word segments (syllablesFromSegments): boxes
 * of one syllable are their segment; boxes of several are aligned against
 * their own segment by the aligner (alignWords), else split by the envelope
 * inside the segment. No aligner call at all unless some box needs a split
 * (boxNeedsAlignment). Never waits for a model download.
 *
 * How long it takes. The Clips screen builds a typed word at once with
 * syllablesFromSegments (envelope split, synchronous) and calls this in the
 * background to refine boxes of several syllables; that is the intended use.
 *  - The clip's model output is on the main thread (aligner.hasEmissions:
 *    after detectWords or a first alignWords with the same clipKey and audio):
 *    answered on the main thread, no worker, a few ms (`local: true`).
 *  - Otherwise one model run for the clip in the worker, behind whatever the
 *    worker is doing: 0.3-0.7 s on WebGPU, up to 23 s on WASM for the 27 s
 *    rant (review 2026-12-18: a clip detected by the envelope before the
 *    model loaded). With `wait: false` the envelope split comes back at once
 *    instead, with `pending`: a promise of what this call would have returned
 *    with wait: true.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {Array<{ start: number, end: number, text?: string, skip?: boolean }>} segments
 * @param {{ aligner?: import('./client.js').AlignerClient|null, clipKey?: string, onProgress?: Function,
 *   timeoutMs?: number, wait?: boolean }} [opts] wait (default true): false = never wait on the worker
 * @returns {Promise<Object>} syllablesFromSegments' result. source 'aligner' | 'envelope' | 'none';
 *   from the aligner also model, backend, emissionsReused, ms, local; fallbackReason: null when no
 *   aligner was ready (or none was needed), else why the aligner was not used; pending (wait: false,
 *   only when the worker had to be asked): Promise<that same result with the aligner's slices>.
 */
export async function syllablesForWords(mono, sampleRate, segments, { aligner = null, clipKey = null, onProgress, timeoutMs, wait = true } = {}) {
  const local = !!aligner && typeof aligner.hasEmissions === 'function' && aligner.hasEmissions(mono, sampleRate, clipKey);
  const usable = !!aligner && (aligner.ready || local);
  const aligned = async () => {
    try {
      return { ...(await aligner.alignWords(mono, sampleRate, segments, { clipKey, onProgress, timeoutMs })), fallbackReason: null };
    } catch (e) {
      return { ...syllablesFromSegments(mono, sampleRate, segments), fallbackReason: e?.message || String(e) };
    }
  };
  if (usable && Array.isArray(segments) && segments.some(boxNeedsAlignment)) {
    if (wait || local) return aligned();
    return { ...syllablesFromSegments(mono, sampleRate, segments), fallbackReason: null, pending: aligned() };
  }
  return { ...syllablesFromSegments(mono, sampleRate, segments), fallbackReason: null };
}

/**
 * Cuts for a clip: from the aligner when one is loaded and the transcript
 * has words, else (or when alignment fails) proposeCuts' envelope cuts.
 * Never waits for a model download: call aligner.load() up front and
 * re-propose when it resolves.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {string} transcript
 * @param {{ aligner?: import('./client.js').AlignerClient|null, clipKey?: string, onProgress?: Function,
 *   timeoutMs?: number }} [opts] timeoutMs: client.align's (default alignTimeoutMs); when it runs
 *   out the worker is torn down, these are envelope cuts and the aligner reloads on its next call
 * @returns {Promise<Object>} proposeCuts' shape plus `source` ('aligner' | 'envelope');
 *   from the aligner also labels, confidence, alignment; from the fallback
 *   `fallbackReason` (null when no aligner was ready) and, for a word the
 *   model cannot spell, `token`.
 */
export async function proposeCutsWithAligner(mono, sampleRate, transcript, { aligner = null, clipKey = null, onProgress, timeoutMs } = {}) {
  const expected = syllabify(transcript || '').syllables.length;
  let fallbackReason = null, token = null;
  if (aligner?.ready && expected) {
    try {
      return { ...(await aligner.align(mono, sampleRate, transcript, { clipKey, onProgress, timeoutMs })), source: 'aligner' };
    } catch (e) {
      fallbackReason = e?.message || String(e);
      token = e?.token ?? null;
    }
  } else if (!expected) {
    fallbackReason = aligner?.ready ? 'no transcript' : null;
  }
  return { ...proposeCuts(mono, sampleRate, { expected: expected || null }), source: 'envelope', fallbackReason, token };
}
