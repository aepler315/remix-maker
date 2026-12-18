// CTC forced alignment (Viterbi) and greedy decoding over per-frame
// log-probabilities, as torchaudio.functional.forced_align / merge_tokens do,
// with two additions the transcript-driven cuts need:
//  - word separators may be optional: a speaker who runs "fuck in" together
//    leaves the model no '|' frame to emit, and forcing one steals 20 ms from a
//    neighbouring letter;
//  - the leading and trailing blank may absorb untranscribed speech
//    ("garbage"), so a transcript that starts after the clip does (a user who
//    typed only the part they want) does not drag its first word back onto
//    the words before it.
// Pure JavaScript; the log-probs come from the acoustic model elsewhere.

/**
 * Row-wise log-softmax of logits [T x V], in place.
 * @param {Float32Array} x
 * @param {number} T
 * @param {number} V
 * @returns {Float32Array} x
 */
export function logSoftmaxRows(x, T, V) {
  for (let t = 0; t < T; t++) {
    const o = t * V;
    let m = -Infinity;
    for (let v = 0; v < V; v++) if (x[o + v] > m) m = x[o + v];
    let s = 0;
    for (let v = 0; v < V; v++) s += Math.exp(x[o + v] - m);
    const lse = m + Math.log(s);
    for (let v = 0; v < V; v++) x[o + v] -= lse;
  }
  return x;
}

/** The transcript needs more frames than the audio has. */
export class AlignmentError extends Error {
  constructor(message) { super(message); this.name = 'AlignmentError'; }
}

/**
 * Viterbi forced alignment of `tokens` to `logp`.
 *
 * States are the usual CTC expansion: blank, t1, blank, t2, ..., tL, blank.
 * A state is entered from itself, from the one before, or by jumping over
 * states that may be skipped (blanks, and optional tokens), but two equal
 * labels never meet without a blank between them (that would collapse to one).
 *
 * @param {Float32Array} logp [T x V] log-probabilities
 * @param {number} T frames
 * @param {number} V vocabulary size
 * @param {ArrayLike<number>} tokens target ids
 * @param {{ blank?: number, optional?: ArrayLike<number>|null, garbage?: number|null }} [opts]
 *   optional[k] = 1 lets the path skip token k (word separators).
 *   garbage: when a number, the leading and trailing blank states score
 *   max(blank, best non-blank - garbage) per frame, so untranscribed speech
 *   before the first or after the last word costs `garbage` nats a frame
 *   instead of a forced blank. null = plain forced_align.
 * @returns {{ score: number, states: Int32Array,
 *   spans: Array<{ start: number, end: number, score: number }|null> }}
 *   states: the state per frame (even = blank, 2k+1 = token k).
 *   spans[k]: frames [start, end) of token k and its mean probability, null if skipped.
 */
export function forcedAlign(logp, T, V, tokens, { blank = 0, optional = null, garbage = null } = {}) {
  const L = tokens.length;
  const S = 2 * L + 1;
  const label = new Int32Array(S);
  const skippable = new Uint8Array(S);
  for (let s = 0; s < S; s++) {
    if (s & 1) {
      const k = (s - 1) >> 1;
      label[s] = tokens[k];
      skippable[s] = optional && optional[k] ? 1 : 0;
    } else {
      label[s] = blank;
      skippable[s] = 1;
    }
  }
  // Allowed predecessor offsets per state (j = 1..4), as a bitmask.
  const MAXJ = 4;
  const pred = new Uint8Array(S);
  for (let s = 0; s < S; s++) {
    let mask = 0;
    for (let j = 1; j <= MAXJ && s - j >= 0; j++) {
      let ok = true;
      for (let m = s - j + 1; m < s; m++) if (!skippable[m]) { ok = false; break; }
      if (!ok) break; // a longer jump would pass the same unskippable state
      const from = s - j;
      if (j > 1 && (s & 1) && (from & 1) && label[from] === label[s]) continue;
      mask |= 1 << j;
    }
    pred[s] = mask;
  }
  const emit = (t, s) => {
    const o = t * V;
    if (garbage != null && (s === 0 || s === S - 1)) {
      let best = -Infinity;
      for (let v = 0; v < V; v++) if (v !== blank && logp[o + v] > best) best = logp[o + v];
      return Math.max(logp[o + blank], best - garbage);
    }
    return logp[o + label[s]];
  };

  let prev = new Float64Array(S).fill(-Infinity);
  let cur = new Float64Array(S);
  const back = new Uint8Array(T * S);
  // Start: any state with only skippable states before it.
  for (let s = 0; s < S; s++) {
    prev[s] = emit(0, s);
    if (!skippable[s]) { for (let r = s + 1; r < S; r++) prev[r] = -Infinity; break; }
  }
  for (let t = 1; t < T; t++) {
    const row = t * S;
    for (let s = 0; s < S; s++) {
      let best = prev[s], bj = 0;
      const mask = pred[s];
      for (let j = 1; j <= MAXJ; j++) {
        if (!(mask & (1 << j))) continue;
        const v = prev[s - j];
        if (v > best) { best = v; bj = j; }
      }
      cur[s] = best === -Infinity ? -Infinity : best + emit(t, s);
      back[row + s] = bj;
    }
    const tmp = prev; prev = cur; cur = tmp;
  }
  // End: any state with only skippable states after it.
  let end = -1;
  for (let s = S - 1; s >= 0; s--) {
    if (end < 0 || prev[s] > prev[end]) end = s;
    if (!skippable[s]) break;
  }
  if (!(prev[end] > -Infinity) || T === 0) {
    throw new AlignmentError(`${T} frames cannot hold ${L} tokens`);
  }
  const states = new Int32Array(T);
  let s = end;
  for (let t = T - 1; t >= 0; t--) {
    states[t] = s;
    if (t > 0) s -= back[t * S + s];
  }
  const spans = new Array(L).fill(null);
  for (let t = 0; t < T; t++) {
    const st = states[t];
    if (!(st & 1)) continue;
    const k = (st - 1) >> 1;
    const p = Math.exp(logp[t * V + label[st]]);
    if (!spans[k]) spans[k] = { start: t, end: t + 1, score: p };
    else { spans[k].end = t + 1; spans[k].score += p; }
  }
  for (const sp of spans) if (sp) sp.score /= sp.end - sp.start;
  return { score: prev[end], states, spans };
}

/**
 * Greedy (best path) CTC decode: argmax per frame, repeats collapsed, blanks
 * dropped, the word separator read as a space.
 * @param {Float32Array} logp [T x V]
 * @param {number} T
 * @param {number} V
 * @param {string[]} chars id -> character
 * @param {{ blank?: number, separator?: number|null }} [opts]
 * @returns {{ text: string, words: Array<{ text: string, start: number, end: number }> }}
 *   word frames [start, end)
 */
export function greedyDecode(logp, T, V, chars, { blank = 0, separator = null } = {}) {
  const words = [];
  let w = null, last = -1;
  for (let t = 0; t < T; t++) {
    const o = t * V;
    let a = 0;
    for (let v = 1; v < V; v++) if (logp[o + v] > logp[o + a]) a = v;
    if (a !== last && a !== blank) {
      if (a === separator) { if (w) { words.push(w); w = null; } } else {
        if (!w) w = { text: '', start: t, end: t + 1 };
        w.text += chars[a] ?? '';
      }
    }
    if (w && a !== blank && a !== separator) w.end = t + 1;
    last = a;
  }
  if (w) words.push(w);
  return { text: words.map((x) => x.text).join(' '), words };
}
