// The CTC acoustic models the aligner can use. Weights are never committed:
// they download once from Hugging Face (pinned to a revision) and live in the
// browser's Cache Storage (see cache.js). All of these spell English in the
// same 32-symbol character vocabulary (upper case, ' and the | word
// separator), except xlsr-53-english, which is lower case with its own ids.
//
// Chosen by measurement (tools/eval-align.mjs; numbers in index.js): the
// default is HuBERT-large (LibriSpeech 960 h fine-tune) at 4-bit weights.

/** wav2vec2 / HuBERT 960 h character vocabulary (vocab.json). */
export const VOCAB_960H = Object.freeze({
  '<pad>': 0, '<s>': 1, '</s>': 2, '<unk>': 3, '|': 4, E: 5, T: 6, A: 7, O: 8, N: 9, I: 10, H: 11, S: 12, R: 13, D: 14, L: 15,
  U: 16, M: 17, W: 18, C: 19, F: 20, G: 21, Y: 22, P: 23, B: 24, V: 25, "'": 27, K: 26, X: 28, J: 29, Q: 30, Z: 31,
});

/** jonatasgrosman/wav2vec2-large-xlsr-53-english vocabulary. */
export const VOCAB_XLSR_EN = Object.freeze({
  '<pad>': 0, '<s>': 1, '</s>': 2, '<unk>': 3, '|': 4, "'": 5, '-': 6, a: 7, b: 8, c: 9, d: 10, e: 11, f: 12, g: 13, h: 14,
  i: 15, j: 16, k: 17, l: 18, m: 19, n: 20, o: 21, p: 22, q: 23, r: 24, s: 25, t: 26, u: 27, v: 28, w: 29, x: 30, y: 31, z: 32,
});

const HF = 'https://huggingface.co';

/**
 * @typedef {Object} AlignModel
 * @property {string} id
 * @property {string} label
 * @property {string} repo Hugging Face repo
 * @property {string} revision pinned commit
 * @property {string} file path in the repo
 * @property {number} bytes download size
 * @property {Record<string, number>} vocab
 * @property {boolean} normalize zero-mean unit-variance input (preprocessor_config do_normalize)
 * @property {string} license
 */

/** @type {Record<string, AlignModel>} */
export const MODELS = Object.freeze({
  'hubert-large-q4': {
    id: 'hubert-large-q4', label: 'HuBERT large 960 h (4-bit, 241 MB)',
    repo: 'Xenova/hubert-large-ls960-ft', revision: '51ae75ea609cbcf2e9e6d3af4abac7a102f28656',
    file: 'onnx/model_q4.onnx', bytes: 241498349, vocab: VOCAB_960H, normalize: true, license: 'Apache-2.0',
  },
  'hubert-large-q8': {
    id: 'hubert-large-q8', label: 'HuBERT large 960 h (8-bit, 319 MB)',
    repo: 'Xenova/hubert-large-ls960-ft', revision: '51ae75ea609cbcf2e9e6d3af4abac7a102f28656',
    file: 'onnx/model_quantized.onnx', bytes: 318560895, vocab: VOCAB_960H, normalize: true, license: 'Apache-2.0',
  },
  'xlsr-en-q4': {
    id: 'xlsr-en-q4', label: 'wav2vec2 XLSR-53 English (4-bit, 241 MB)',
    repo: 'Xenova/wav2vec2-large-xlsr-53-english', revision: '1069a135be5e7a72b173421acc29111b0763adf8',
    file: 'onnx/model_q4.onnx', bytes: 241408614, vocab: VOCAB_XLSR_EN, normalize: true, license: 'Apache-2.0',
  },
  'base-960h': {
    id: 'base-960h', label: 'wav2vec2 base 960 h (fp32, 378 MB)',
    repo: 'Xenova/wav2vec2-base-960h', revision: 'a19f851b3d42865797e410752b4c570c871e4825',
    file: 'onnx/model.onnx', bytes: 377887594, vocab: VOCAB_960H, normalize: true, license: 'Apache-2.0',
  },
  'base-960h-q8': {
    id: 'base-960h-q8', label: 'wav2vec2 base 960 h (8-bit, 95 MB)',
    repo: 'Xenova/wav2vec2-base-960h', revision: 'a19f851b3d42865797e410752b4c570c871e4825',
    file: 'onnx/model_quantized.onnx', bytes: 95286046, vocab: VOCAB_960H, normalize: true, license: 'Apache-2.0',
  },
});

export const DEFAULT_MODEL = 'hubert-large-q4';

/**
 * Where a model's weights download from.
 * @param {AlignModel|string} model
 * @param {string|null} [baseUrl] a mirror laid out like models/<repo with _>/<file>
 *   (tools/eval-align.mjs serves the local models/ folder this way); null = Hugging Face
 * @returns {string}
 */
export function modelUrl(model, baseUrl = null) {
  const m = typeof model === 'string' ? MODELS[model] : model;
  if (!m) throw new Error(`unknown aligner model ${model}`);
  if (baseUrl) return `${baseUrl.replace(/\/$/, '')}/${m.repo.replace('/', '_')}/${m.file}`;
  return `${HF}/${m.repo}/resolve/${m.revision ?? 'main'}/${m.file}`;
}
