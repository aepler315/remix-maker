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
    for (const [i, e] of ev.entries()) {
      assert.ok(e.pos >= 16 && e.pos < 32);
      if (i) assert.ok(grid.timeAt(e.pos) - grid.timeAt(ev[i - 1].pos) >= 0.1, `${ev[i - 1].pos} → ${e.pos}`);
      if (e.len && ev[i + 1]) assert.ok(e.pos + e.len <= ev[i + 1].pos + 1e-6);
    }
    assert.ok(ev.some((e) => e.pos < 20) && ev.some((e) => e.pos >= 28), 'first and last bar are used');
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

test('speech: a phrase that needs one bar of two answers in the second', () => {
  const slow = { ...clip, syllables: clip.syllables.map((x) => ({ ...x, start: x.start * 1.8, end: x.end * 1.8, anchor: x.anchor * 1.8 })) };
  const starts = draft('speech', { clip: slow }).filter((e) => e.syllable === 'c1s1-2').map((e) => e.pos);
  assert.equal(starts.length, 2);
  assert.ok(starts[0] >= 20 && starts[0] < 24 && starts[1] >= 28, String(starts));
});

test('melody: most syllables start on a note', () => {
  const ev = draft('melody');
  assert.ok(ev.filter((e) => Number.isInteger(e.pos * 2)).length / ev.length > 0.7);
});

test('nothing to place gives no events', () => {
  assert.deepEqual(draft('beat', { clip: { syllables: [] } }), []);
  assert.throws(() => draft('nope'), /unknown draft style/);
});
