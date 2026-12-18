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

export { AlignerClient, AlignerTimeout, alignTimeoutMs } from './client.js';
export { MODELS, DEFAULT_MODEL, modelUrl } from './models.js';
export { TranscriptError } from './normalize.js';
export { AlignmentError } from './ctc.js';
export { alignTranscript, alignClip, suggestTranscript } from './aligner.js';
export { isModelCached, clearModelCache, CACHE_NAME } from './cache.js';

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
