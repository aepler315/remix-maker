import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syllabify, splitWord } from '../../src/speech/syllabify.js';

// Expected splits under the rules documented in src/speech/syllabify.js.
// Entries marked "limit" are wrong for speech but are what the documented
// rules say; a typed dot fixes each.
const TABLE = [
  ['mother', 'moth|er'],
  ['fucker', 'fuck|er'],
  ['son', 'son'],
  ['of', 'of'],
  ['a', 'a'],
  ['bitch', 'bitch'],
  ['table', 'ta|ble'],
  ['hello', 'hel|lo'],
  ['water', 'wa|ter'],
  ['remix', 're|mix'],
  ['fucking', 'fuck|ing'],
  ['going', 'go|ing'],
  ['doing', 'do|ing'],
  ['being', 'be|ing'],
  ['hole', 'hole'],
  ['floor', 'floor'],
  ['through', 'through'],
  ['nail', 'nail'],
  ['stupid', 'stu|pid'],
  ['little', 'lit|tle'],
  ['people', 'peo|ple'],
  ['every', 'e|ve|ry'], // limit: spoken ev-ry
  ['chocolate', 'cho|co|late'], // limit: often choc-late
  ['banana', 'ba|na|na'],
  ['apple', 'ap|ple'],
  ['cheese', 'cheese'],
  ['strength', 'strength'],
  ['rhythm', 'rhythm'], // limit: rhy.thm
  ['the', 'the'],
  ["you're", "you're"],
  ["don't", "don't"],
  ['get', 'get'],
  ['in', 'in'],
  ['why', 'why'],
  ["won't", "won't"],
  ['you', 'you'],
  ['damn', 'damn'],
  ['fuck', 'fuck'],
  ['better', 'bet|ter'],
  ['sister', 'sist|er'], // limit: a blend before final -er stays behind
  ['faster', 'fast|er'],
  ['singer', 'sing|er'],
  ['wishes', 'wish|es'],
  ['boxes', 'box|es'],
  ['hopes', 'hopes'],
  ['wanted', 'wan|ted'],
  ['jumped', 'jumped'],
  ['fucked', 'fucked'],
  ['hundred', 'hun|dred'],
  ['tables', 'ta|bles'],
  ['player', 'pla|yer'],
  ['beyond', 'be|yond'],
  ['yellow', 'yel|low'],
  ['happy', 'hap|py'],
  ['monster', 'mon|ster'],
  ['children', 'chil|dren'],
  ['pumpkin', 'pump|kin'],
  ['english', 'eng|lish'],
  ['kitchen', 'kit|chen'],
  ['require', 're|quire'],
  ['syllable', 'syl|la|ble'],
  ['animal', 'a|ni|mal'],
  ['computer', 'com|pu|ter'],
  ['elephant', 'e|le|phant'],
  ['motherfucker', 'mo|ther|fuck|er'],
  ['seeing', 'see|ing'],
  ['saying', 'sa|ying'],
  ['okay', 'o|kay'],
  ['pickle', 'pick|le'],
  ['single', 'sing|le'], // limit: spoken sin-gle
  ['able', 'a|ble'],
  ['whale', 'whale'],
  ['idea', 'i|dea'], // limit: i-de-a
  ['quiet', 'quiet'], // limit: qui-et
  ['awesome', 'a|we|some'], // limit: compound
  ['hmm', 'hmm'],
  ['shh', 'shh'],
];

test(`syllabify: ${TABLE.length} words split by the documented spelling rules`, () => {
  assert.ok(TABLE.length >= 60);
  const wrong = [];
  for (const [word, want] of TABLE) {
    const got = splitWord(word).join('|');
    if (got !== want) wrong.push(`${word}: got ${got}, want ${want}`);
  }
  assert.deepEqual(wrong, []);
});

test('syllabify: the running example (spec table) with manual dots', () => {
  const r = syllabify('moth.er fuck.er son of a bitch');
  assert.deepEqual(r.words, ['mother', 'fucker', 'son', 'of', 'a', 'bitch']);
  assert.deepEqual(r.syllables.map((s) => s.label), ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch']);
  assert.deepEqual(r.syllables.map((s) => s.word), [0, 0, 1, 1, 2, 3, 4, 5]);
});

test('syllabify: the running example without dots gives the same labels by rule', () => {
  const r = syllabify('mother fucker son of a bitch');
  assert.deepEqual(r.syllables.map((s) => s.label), ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch']);
});

test('syllabify: a dotted word splits only at its dots', () => {
  assert.deepEqual(syllabify('rhy.thm').syllables.map((s) => s.label), ['rhy', 'thm']);
  assert.deepEqual(syllabify('ba.nana').syllables.map((s) => s.label), ['ba', 'nana']);
  assert.deepEqual(syllabify('ev.ry').words, ['evry']);
  // Repeated and edge dots do not make empty syllables.
  assert.deepEqual(syllabify('moth..er.').syllables.map((s) => s.label), ['moth', 'er']);
});

test('syllabify: punctuation is stripped, apostrophes inside words stay, case is kept', () => {
  const r = syllabify('  "Motherfucker," son of a BITCH!!  ... you’re don\'t \'cause  ');
  assert.deepEqual(r.words, ['Motherfucker', 'son', 'of', 'a', 'BITCH', 'you’re', "don't", 'cause']);
  assert.deepEqual(r.syllables.map((s) => s.label),
    ['Mo', 'ther', 'fuck', 'er', 'son', 'of', 'a', 'BITCH', 'you’re', "don't", 'cause']);
  assert.deepEqual(r.syllables.map((s) => s.word), [0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7]);
});

test('syllabify: hyphens and dashes are word breaks (acceptance M2: son-of-a-bitch read as one word)', () => {
  const labels = (t) => syllabify(t).syllables.map((s) => s.label);
  const words = (t) => syllabify(t).syllables.map((s) => s.word);
  assert.deepEqual(syllabify('son-of-a-bitch').words, ['son', 'of', 'a', 'bitch']);
  assert.deepEqual(labels('mother-fucker son-of-a-bitch'), ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch']);
  assert.deepEqual(words('mother-fucker son-of-a-bitch'), [0, 0, 1, 1, 2, 3, 4, 5]);
  // The same labels and word indices as the space-separated, dotted example.
  assert.deepEqual(syllabify('mother-fucker son-of-a-bitch').syllables, syllabify('moth.er fuck.er son of a bitch').syllables.map((s, i) => ({ ...s, word: [0, 0, 1, 1, 2, 3, 4, 5][i] })));
  // Unicode hyphen, en and em dashes, minus; dots still split inside each piece.
  assert.deepEqual(syllabify('son\u2010of\u2013a\u2014bitch \u2212x').words, ['son', 'of', 'a', 'bitch', 'x']);
  assert.deepEqual(labels('moth.er-fuck.er'), ['moth', 'er', 'fuck', 'er']);
  // Stray and edge hyphens make no empty words.
  assert.deepEqual(syllabify('- well- -done --').words, ['well', 'done']);
});

test('syllabify: every word gets at least one syllable; empty input gives none', () => {
  assert.deepEqual(syllabify(''), { words: [], syllables: [] });
  assert.deepEqual(syllabify('  ...  !! '), { words: [], syllables: [] });
  assert.deepEqual(syllabify(null), { words: [], syllables: [] });
  for (const w of ['the', 'he', 'shh', 'tsk', '2', 'x']) {
    assert.equal(syllabify(w).syllables.length, 1, w);
  }
});

test('syllabify: labels concatenate back to the word', () => {
  for (const [word] of TABLE) assert.equal(splitWord(word).join(''), word);
  assert.equal(splitWord("rock'n'roll").join(''), "rock'n'roll");
});
