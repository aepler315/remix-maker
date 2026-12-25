import test from 'node:test';
import assert from 'node:assert/strict';
import { BeatGrid } from '../../src/core/grid.js';
import { draftSection, metricWeight, stressOf, tuneNotes, DRAFT_STYLES } from '../../src/core/autoDraft.js';

const grid = new BeatGrid(Array.from({ length: 65 }, (_, i) => ({ t: i * 0.6, downbeat: i % 4 === 0 })));
const words = ['mother', 'of', 'mine'];
const syl = (n, label, word, start, end) => ({ id: `c1s${n}`, label, word, phrase: 0, kind: 'word', start, end, anchor: start + 0.03 });
const clip = { id: 'c1', words, syllables: [syl(1, 'moth', 0, 0, 0.3), syl(2, 'er', 0, 0.3, 0.5), syl(3, 'of', 1, 0.5, 0.65), syl(4, 'mine', 2, 0.65, 1.2)] };
const melodyNotes = Array.from({ length: 32 }, (_, i) => ({ start_beat: 16 + i / 2, end_beat: 16.5 + i / 2, midi: 70 + (i % 5) }));
const draft = (style, extra = {}) => draftSection({ clip, grid, from: 16, to: 32, style, melodyNotes, ...extra });

test('stress: first syllables of content words are strong', () => {
  assert.deepEqual(clip.syllables.map((_, i) => stressOf(clip.syllables, i, words) > 0.5), [true, false, false, true]);
});

test('metric weight falls from downbeat to sixteenth', () => {
  const w = [16, 18, 17, 16.5, 16.25].map((p) => metricWeight(grid, p));
  assert.deepEqual([...w].sort((a, b) => b - a), w);
});

test('tune notes leave out the accompaniment', () => {
  const low = { start_beat: 17, end_beat: 18, midi: 45 };
  assert.ok(!tuneNotes([...melodyNotes, low], 16, 32).includes(low));
});

for (const style of Object.keys(DRAFT_STYLES)) {
  test(`${style}: fills the section, in order, inside it, never two sounds at once`, () => {
    const ev = draft(style);
    assert.ok(ev.length >= 6);
    const first = DRAFT_STYLES[style].answer ? 24 : 20;
    for (const [i, e] of ev.entries()) {
      assert.ok(e.pos >= 16 && e.pos < 32);
      if (i) assert.ok(grid.timeAt(e.pos) - grid.timeAt(ev[i - 1].pos) >= 0.1, `${ev[i - 1].pos} → ${e.pos}`);
      if (e.len && ev[i + 1]) assert.ok(e.pos + e.len <= ev[i + 1].pos + 1e-6);
    }
    assert.ok(ev.some((e) => e.pos < first) && ev.some((e) => e.pos >= 28), 'the start and the last bar are used');
    assert.deepEqual(draft(style), ev, 'same input, same draft');
  });
}

test('beat: the last word of a phrase lands on a beat', () => {
  for (const e of draft('beat').filter((x) => x.syllable === 'c1s4')) assert.ok(metricWeight(grid, e.pos) >= 0.5, String(e.pos));
});

test('speech: places words and keeps their spoken spacing', () => {
  const [a, b] = draft('speech');
  assert.equal(a.syllable, 'c1s1-2');
  assert.ok(Math.abs(grid.timeAt(b.pos) - grid.timeAt(a.pos) - 0.5) < 0.08);
});

test('speech: every line leaves the tune a bar first, short or long', () => {
  assert.deepEqual(draft('speech').filter((e) => e.syllable === 'c1s1-2').map((e) => Math.floor(e.pos / 4)), [5, 7]);
  const slow = { ...clip, syllables: clip.syllables.map((x) => ({ ...x, start: x.start * 1.8, end: x.end * 1.8, anchor: x.anchor * 1.8 })) };
  const starts = draft('speech', { clip: slow }).filter((e) => e.syllable === 'c1s1-2').map((e) => e.pos);
  assert.equal(starts.length, 2);
  assert.ok(starts[0] >= 20 && starts[0] < 24 && starts[1] >= 28, String(starts));
});

test('a line is said twice, then the next one, or the one before', () => {
  const at = (n, phrase, t) => ({ ...syl(n, `l${phrase}`, n, t, t + 1), phrase });
  const lines = { words: [], syllables: [at(1, 0, 0), at(2, 1, 2), at(3, 2, 4)] };
  const said = (o) => draft('speech', { clip: lines, line: 1, to: 48, ...o }).map((e) => e.syllable).slice(0, 4);
  assert.deepEqual(said({}), ['c1s2', 'c1s2', 'c1s3', 'c1s3']);
  assert.deepEqual(said({ step: -1 }), ['c1s2', 'c1s2', 'c1s1', 'c1s1']);
  assert.deepEqual(said({ line: 2 }), ['c1s3', 'c1s3', 'c1s1', 'c1s1'], 'past the last line the first comes round');
});

test('a pause starts a new line even inside one phrase', () => {
  const at = (n, t) => ({ ...syl(n, `w${n}`, n, t, t + 0.5) });
  const ev = draft('speech', { clip: { words: [], syllables: [at(1, 0), at(2, 0.5), at(3, 1.25)] }, to: 48 });
  assert.deepEqual(ev.slice(0, 5).map((e) => e.syllable), ['c1s1', 'c1s2', 'c1s1', 'c1s2', 'c1s3']);
});

test('melody: most syllables start on a note', () => {
  const ev = draft('melody');
  assert.ok(ev.filter((e) => Number.isInteger(e.pos * 2)).length / ev.length > 0.7);
});

test('nothing to place gives no events', () => {
  assert.deepEqual(draft('beat', { clip: { syllables: [] } }), []);
  assert.throws(() => draft('nope'), /unknown draft style/);
});
