// Transcript -> syllable labels by spelling rules alone (spec "Speech
// analysis" step 1: no dictionary, no speech model). The labels only name
// slices; the audio decides where the cuts go. So a rule that is wrong for a
// word costs one typed dot (rhy.thm), never a wrong cut.
//
// Rules, in order:
//  1. Words split on whitespace and on hyphens and dashes (son-of-a-bitch is
//     four words, mother-fucker two). Punctuation is stripped, except an apostrophe
//     inside a word (you're) and a dot inside a word, which is a manual split:
//     moth.er gives "moth", "er", and a dotted word is split at its dots only.
//  2. Nuclei are runs of vowel letters: a e i o u, and y unless it is
//     word-initial (yes) or directly before a vowel (player, beyond: a glide).
//     The u of qu is a consonant (require).
//  3. Silent endings add no syllable (unless the word would have none):
//     a final e after a consonant (hole, cheese, you're); -es except after
//     s x z ch sh g c (hopes, but wish·es, box·es); -ed except after t, d or
//     a consonant plus r (jumped, but wan·ted, hun·dred).
//  4. -le, -les and -led after a consonant are a syllable that takes that
//     consonant as its onset (ta·ble, lit·tle, peo·ple, ta·bles), unless the
//     consonant ends a digraph (pick·le).
//  5. -ing after a vowel is its own syllable (go·ing, do·ing, be·ing).
//  6. Consonants between two nuclei are read as units: the digraphs
//     ch sh th ph wh gh ck ng qu, the blends bl br cl cr dr fl fr gl gr pl pr
//     sc sk sl sm sn sp st sw tr tw and str, else single letters. A unit is
//     never split. The next syllable takes the last unit as its onset and the
//     rest stay behind (VC|CV: hel·lo, pump·kin, hun·dred), so a lone unit
//     goes forward (V|CV: wa·ter, stu·pid, e·le·phant), except:
//       - ck, ng and x stay with the syllable before (fuck·ing, sing·er, box·es);
//       - before a final -er/-ed/-es, a lone multi-letter unit (a digraph or
//         blend: a consonant cluster) stays behind (moth·er, fuck·er, fast·er,
//         wish·es), while a single letter still goes forward (wa·ter).
//  7. Labels are the word's own characters, case and apostrophes kept.
//
// Known limits (a dot fixes each): rhythm (1, rhy.thm), every (e·ve·ry),
// chocolate (cho·co·late), idea (i·dea), quiet (1), sister (sist·er),
// awesome (a·we·some), single (sing·le), shouldn't (1).

const APOSTROPHES = new Set(["'", '’', 'ʼ']);
const VOWEL_LETTERS = new Set(['a', 'e', 'i', 'o', 'u']);
const DIGRAPHS = ['ch', 'sh', 'th', 'ph', 'wh', 'gh', 'ck', 'ng', 'qu'];
const BLENDS = ['bl', 'br', 'cl', 'cr', 'dr', 'fl', 'fr', 'gl', 'gr', 'pl', 'pr', 'sc', 'sk', 'sl', 'sm', 'sn', 'sp', 'st', 'sw', 'tr', 'tw'];
const UNITS2 = new Set([...DIGRAPHS, ...BLENDS]);
/** Units that cannot start a syllable, so they stay with the one before. */
const STAY_BEHIND = new Set(['ck', 'ng', 'x']);
const DIGRAPH_SET = new Set(DIGRAPHS);

/** Word breaks: whitespace, and the hyphen and dash characters (ASCII
 *  hyphen-minus, Unicode hyphen, non-breaking hyphen, figure dash, en and em
 *  dashes, horizontal bar, minus sign, small and fullwidth hyphen-minus). */
const WORD_BREAK = /[\s\-\u2010-\u2015\u2212\uFE63\uFF0D]+/u;
const isLetterOrDigit = (ch) => /[\p{L}\p{N}]/u.test(ch);

/**
 * @param {string} text the typed transcript
 * @returns {{ words: string[], syllables: Array<{ label: string, word: number }> }}
 */
export function syllabify(text) {
  const words = [];
  const syllables = [];
  for (const token of String(text ?? '').split(WORD_BREAK)) {
    const pieces = cleanToken(token);
    if (!pieces) continue;
    const w = words.length;
    words.push(pieces.join(''));
    const labels = pieces.length > 1 ? pieces : splitWord(pieces[0]);
    for (const label of labels) syllables.push({ label, word: w });
  }
  return { words, syllables };
}

/**
 * syllabify() plus where each syllable sits in its word: `start` and `end`
 * are UTF-16 offsets into `words[word]` (the cleaned word, dots removed), so
 * a forced aligner that times each letter of the word can time each
 * syllable. A word's labels concatenate to the word, so the spans tile it.
 * @param {string} text
 * @returns {{ words: string[], syllables: Array<{ label: string, word: number, start: number, end: number }> }}
 */
export function syllableSpans(text) {
  const { words, syllables } = syllabify(text);
  const at = new Array(words.length).fill(0);
  return {
    words,
    syllables: syllables.map((s) => {
      const start = at[s.word];
      at[s.word] += s.label.length;
      return { label: s.label, word: s.word, start, end: at[s.word] };
    }),
  };
}

/**
 * Strips punctuation from one whitespace token. Returns its dot-separated
 * pieces (one piece when there is no internal dot), or null when nothing
 * word-like is left.
 */
function cleanToken(token) {
  const chars = [...token];
  // Keep letters, digits, apostrophes and dots; everything else goes.
  const kept = chars.filter((c) => isLetterOrDigit(c) || APOSTROPHES.has(c) || c === '.');
  // A dot or apostrophe counts only between two word characters.
  let s = kept.join('');
  const edge = /^[.'’ʼ]+|[.'’ʼ]+$/gu;
  s = s.replace(edge, '');
  if (!s || ![...s].some(isLetterOrDigit)) return null;
  const pieces = s.split(/\.+/).map((p) => p.replace(edge, '')).filter((p) => [...p].some(isLetterOrDigit));
  return pieces.length ? pieces : null;
}

/** Splits one word (no dots) by the spelling rules; returns its labels. */
export function splitWord(word) {
  const chars = [...word];
  const pos = []; // char index of each letter, apostrophes skipped
  let s = '';
  chars.forEach((c, i) => { if (!APOSTROPHES.has(c)) { pos.push(i); s += c.toLowerCase(); } });
  const starts = syllableStarts(s);
  if (!starts.length) return [word];
  const labels = [];
  let from = 0;
  for (const k of starts) {
    const at = pos[k];
    labels.push(chars.slice(from, at).join(''));
    from = at;
  }
  labels.push(chars.slice(from).join(''));
  return labels;
}

/** Letter indices (into the lower-cased, apostrophe-free word) where syllables 2..n start. */
function syllableStarts(s) {
  const n = s.length;
  const isVowelLetter = (i) => i >= 0 && i < n && VOWEL_LETTERS.has(s[i]) && !(s[i] === 'u' && s[i - 1] === 'q');
  const isV = (i) => {
    if (i < 0 || i >= n) return false;
    if (s[i] === 'y') return i > 0 && !isVowelLetter(i + 1);
    return isVowelLetter(i);
  };

  // Rule 2: nuclei as maximal vowel runs.
  const groups = [];
  for (let i = 0; i < n;) {
    if (!isV(i)) { i++; continue; }
    let j = i;
    while (j < n && isV(j)) j++;
    groups.push({ s: i, e: j });
    i = j;
  }
  if (groups.length === 0) return [];

  // Rule 5: -ing after a vowel splits off its own nucleus.
  if (n >= 4 && s.endsWith('ing')) {
    const g = groups[groups.length - 1];
    if (g.s < n - 3 && g.e === n - 2) groups.splice(groups.length - 1, 1, { s: g.s, e: n - 3 }, { s: n - 3, e: n - 2 });
  }

  // Rules 3-4: silent endings and the -le syllable.
  let leOnset = -1; // letter index where an -le syllable starts, if any
  let finalSuffix = false; // last nucleus is a sounded final -er/-ed/-es
  const last = groups[groups.length - 1];
  const consonantAt = (i) => i >= 0 && i < n && !isV(i);
  if (groups.length > 1 && last.e - last.s === 1 && s[last.s] === 'e') {
    const endsE = last.s === n - 1;
    const endsSuffix = last.s === n - 2 && (s[n - 1] === 's' || s[n - 1] === 'd' || s[n - 1] === 'r');
    if (endsE || (endsSuffix && s[n - 1] !== 'r')) {
      const lAt = last.s - 1;
      if (s[lAt] === 'l' && consonantAt(lAt - 1)) {
        // -le / -les / -led after a consonant: a syllable of its own.
        const pair = s.slice(lAt - 2, lAt);
        leOnset = DIGRAPH_SET.has(pair) ? lAt : lAt - 1;
      } else if (consonantAt(last.s - 1)) {
        let sounded = false;
        if (endsSuffix) {
          const pre = s[n - 3], pre2 = s.slice(n - 4, n - 2);
          sounded = s[n - 1] === 's'
            ? 'sxzgc'.includes(pre) || pre2 === 'ch' || pre2 === 'sh'
            : pre === 't' || pre === 'd' || (pre === 'r' && consonantAt(n - 4));
        }
        if (sounded) finalSuffix = true; else groups.pop();
      }
    } else if (endsSuffix && s[n - 1] === 'r') {
      finalSuffix = true;
    }
  }

  // Rule 6: place each boundary in the consonant run between two nuclei.
  const starts = [];
  for (let k = 0; k + 1 < groups.length; k++) {
    const a = groups[k].e, b = groups[k + 1].s;
    const isLast = k + 1 === groups.length - 1;
    if (isLast && leOnset >= 0) { starts.push(Math.max(a, leOnset)); continue; }
    if (b === a) { starts.push(b); continue; }
    const units = tokenize(s.slice(a, b));
    const lastUnit = units[units.length - 1];
    if (STAY_BEHIND.has(lastUnit)) { starts.push(b); continue; }
    if (units.length === 1 && isLast && finalSuffix && lastUnit.length > 1) { starts.push(b); continue; }
    starts.push(b - lastUnit.length);
  }
  return starts;
}

/** Consonant run -> units, longest match first, left to right. */
function tokenize(run) {
  const units = [];
  for (let i = 0; i < run.length;) {
    if (run.startsWith('str', i)) { units.push('str'); i += 3; continue; }
    const two = run.slice(i, i + 2);
    if (two.length === 2 && UNITS2.has(two)) { units.push(two); i += 2; continue; }
    units.push(run[i]);
    i += 1;
  }
  return units;
}
