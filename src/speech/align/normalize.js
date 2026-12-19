// Transcript -> CTC target tokens for the forced aligner.
//
// The words come from syllableSpans() (speech/syllabify.js), never from a
// second tokenizer, so a hyphen, a dotted manual split (moth.er) or an
// apostrophe means the same thing to the slice labels and to the aligner.
// Each cleaned word is spelled in the model's vocabulary letter by letter,
// and every letter remembers the target tokens it became, so the aligner's
// per-token times give per-letter, then per-syllable, times.
//
// Normalisation, in order, per character of the cleaned word:
//  - case folds to the vocabulary's case (wav2vec2 960h models are upper case);
//  - the typographic apostrophes ’ and ʼ become ', which the 960h vocab spells
//    (you're, won't), and an apostrophe the vocab lacks is dropped silently
//    (it is never sounded on its own);
//  - accented letters fall back to their base letter (café -> CAFE);
//  - a token with a digit in it throws a TranscriptError asking for the
//    number as words (with numberWords' reading as the hint): each typed
//    token is one slicing unit, so "20" would be one slice where "twenty" is
//    two, and "2nd" / "70s" have no safe reading.
// Punctuation never reaches here: syllabify strips it.
// A character that is still not in the vocabulary (a Cyrillic letter, an
// emoji) throws a TranscriptError naming the
// word, so the user can retype it.

/** A transcript the model cannot spell. `token` is the typed word. */
export class TranscriptError extends Error {
  constructor(message, { token = null, char = null, word = null } = {}) {
    super(message);
    this.name = 'TranscriptError';
    this.token = token;
    this.char = char;
    this.word = word;
  }
}

const APOSTROPHES = /['’ʼ]/u;
const ONES = ['ZERO', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE', 'TEN',
  'ELEVEN', 'TWELVE', 'THIRTEEN', 'FOURTEEN', 'FIFTEEN', 'SIXTEEN', 'SEVENTEEN', 'EIGHTEEN', 'NINETEEN'];
const TENS = ['', '', 'TWENTY', 'THIRTY', 'FORTY', 'FIFTY', 'SIXTY', 'SEVENTY', 'EIGHTY', 'NINETY'];

/**
 * English reading of a non-negative integer below one million, as words.
 * @param {number} n
 * @returns {string[]|null} null when out of range
 */
export function numberWords(n) {
  if (!Number.isInteger(n) || n < 0 || n >= 1e6) return null;
  if (n < 20) return [ONES[n]];
  const out = [];
  const under1000 = (m) => {
    if (m >= 100) { out.push(ONES[Math.floor(m / 100)], 'HUNDRED'); m %= 100; }
    if (m >= 20) { out.push(TENS[Math.floor(m / 10)]); m %= 10; if (m) out.push(ONES[m]); } else if (m) out.push(ONES[m]);
  };
  if (n >= 1000) { under1000(Math.floor(n / 1000)); out.push('THOUSAND'); n %= 1000; }
  under1000(n);
  return out;
}

/**
 * The one message for a typed token with a digit in it: the aligner, the
 * per-segment checks (speech/words.js boxProblem) and validateClip all use it.
 * @param {string} word the typed token
 * @returns {string} e.g. '"2": type numbers as words (for example "two")'
 */
export function numberMessage(word) {
  const w = String(word);
  const reading = /^[0-9]+$/.test(w) ? numberWords(Number(w)) : null;
  const hint = reading ? ` (for example "${reading.join(' ').toLowerCase()}")` : '';
  return `"${w}": type numbers as words${hint}`;
}

/**
 * The vocabulary's id lookup and conventions.
 * @param {Record<string, number>} vocab char -> id (a model's vocab.json)
 * @returns {{ id: (ch: string) => number|undefined, blank: number, separator: number|null,
 *   upper: boolean, size: number, chars: string[] }}
 */
export function vocabInfo(vocab) {
  const map = new Map(Object.entries(vocab));
  const size = Math.max(...map.values()) + 1;
  const chars = new Array(size).fill('');
  for (const [c, i] of map) chars[i] = c;
  const blank = map.get('<pad>') ?? map.get('<blank>') ?? 0;
  const separator = map.has('|') ? map.get('|') : null;
  const upper = map.has('A') || !map.has('a');
  return { id: (ch) => map.get(ch), blank, separator, upper, size, chars };
}

/** One character of a cleaned word -> the vocab characters it reads as ('' = silent). */
function spellChar(c, info) {
  if (APOSTROPHES.test(c)) return info.id("'") != null ? "'" : '';
  const cased = info.upper ? c.toUpperCase() : c.toLowerCase();
  if (cased.length === 1 && info.id(cased) != null) return cased;
  // Accents: decompose and drop the combining marks.
  const base = cased.normalize('NFD').replace(/\p{M}+/gu, '');
  if (base && [...base].every((b) => info.id(b) != null)) return base;
  return null;
}

/**
 * Spells words in the vocabulary.
 * @param {string[]} words cleaned words (syllableSpans().words)
 * @param {Record<string, number>} vocab
 * @param {{ separator?: boolean }} [opts] put the vocab's word separator ('|')
 *   between words (as torchaudio's forced_align example does). It is marked
 *   optional; the aligner decides whether it may be skipped.
 * @returns {{ tokens: Int32Array, separator: Uint8Array,
 *   chars: Array<Array<[number, number]>>, words: Array<[number, number]>, text: string }}
 *   tokens: target ids. separator[k] = 1 for an inserted word separator.
 *   chars[w][i]: [first, last] token index for character i of word w ([-1, -2] when silent).
 *   words[w]: [first, last] token index of word w. text: the spelled target, for messages.
 */
export function buildTargets(words, vocab, { separator = true } = {}) {
  const info = vocabInfo(vocab);
  const tokens = [], sep = [], chars = [], wordSpan = [];
  let text = '';
  words.forEach((word, w) => {
    if (w > 0 && separator && info.separator != null) { tokens.push(info.separator); sep.push(1); text += '|'; }
    if (/[0-9]/.test(word)) {
      // A token is one unit to the slicer: "20" would get one slice where
      // "twenty" has two, and "2nd" / "70s" have no reliable reading. The
      // user types the number as the words (and syllables) they hear.
      throw new TranscriptError(numberMessage(word), { token: word, char: word.match(/[0-9]+/)[0], word: w });
    }
    const first = tokens.length;
    const units = [...word];
    const perChar = new Array(word.length);
    let off = 0;
    for (let u = 0; u < units.length; u++) {
      const c = units[u];
      const span = c.length;
      const spelled = spellChar(c, info);
      if (spelled == null) {
        throw new TranscriptError(`"${word}": the model cannot spell "${c}"; retype the word with English letters`, { token: word, char: c, word: w });
      }
      const a = tokens.length;
      for (const ch of spelled) { tokens.push(info.id(ch)); sep.push(0); text += ch; }
      const span2 = a <= tokens.length - 1 ? [a, tokens.length - 1] : [-1, -2];
      for (let k = 0; k < span; k++) perChar[off + k] = span2;
      off += span;
    }
    if (tokens.length === first) throw new TranscriptError(`"${word}" has nothing the model can hear`, { token: word, word: w });
    chars.push(perChar);
    wordSpan.push([first, tokens.length - 1]);
  });
  return { tokens: Int32Array.from(tokens), separator: Uint8Array.from(sep), chars, words: wordSpan, text };
}
