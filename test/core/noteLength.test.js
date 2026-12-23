import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BeatGrid } from '../../src/core/grid.js';
import { normalizeEvent, remapEvent } from '../../src/core/project.js';
import { buildRenderPlan } from '../../src/core/renderPlan.js';
import { followSelection } from '../../src/ui/screens/editor/selection.js';
import { nextNoteLength, noteLength, setNoteLength, noteName, noteShort } from '../../src/core/noteLength.js';

const beats = Array.from({ length: 41 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 }));
const grid = new BeatGrid(beats);
const place = (pos, extra = {}) => ({ type: 'place', voice: 1, pos, syllable: 'c1s1', ...extra });
const proj = (...events) => ({ events, defaults: {} });
const poss = (p, voice = 1) => p.events.filter((e) => e.voice === voice).map((e) => e.pos);
const step = (p, i, dir) => {
  const ev = p.events[i];
  return setNoteLength(p, ev, nextNoteLength(noteLength(p, ev), dir), { grid });
};

test('+ halves and - doubles; triplets and dots keep their kind; the ends stop', () => {
  assert.equal(nextNoteLength(0.5, 1), 0.25);
  assert.equal(nextNoteLength(0.25, -1), 0.5);
  assert.ok(Math.abs(nextNoteLength(2 / 3, 1) - 1 / 3) < 1e-9);
  assert.equal(nextNoteLength(1.5, 1), 0.75);
  assert.equal(nextNoteLength(1.3, 1), 1);
  assert.equal(nextNoteLength(1.3, -1), 2);
  assert.equal(nextNoteLength(1 / 32, 1), null);
  assert.equal(nextNoteLength(4, -1), null);
  assert.equal(noteName(0.5), '8th');
  assert.equal(noteName(1 / 3), '8th triplet');
  assert.deepEqual([4, 0.5, 0.75, 1 / 3, null].map(noteShort), ['1/1', '1/8', '1/8.', '1/8T', '–']);
});

test('8th to 16th pulls the rest of the bar in its voice, and - puts it back', () => {
  const p = proj(place(0), place(0.5), place(1), place(4), { ...place(0.5), voice: 2 });
  assert.deepEqual(step(p, 0, 1), { ok: true, message: null, moved: 2 });
  assert.equal(p.events[0].len, 0.25);
  assert.deepEqual(poss(p), [0, 0.25, 0.75, 4]);
  assert.equal(p.events[2].len, 3, 'the last syllable of the bar keeps its length');
  assert.deepEqual(poss(p, 2), [0.5]);
  assert.ok(step(p, 0, -1).ok);
  assert.deepEqual(poss(p), [0, 0.5, 1, 4]);
});

test('a gap after a note is used up before anything moves', () => {
  const p = proj(place(0, { len: 0.5 }), place(2));
  step(p, 0, -1);
  assert.equal(p.events[0].len, 1);
  assert.deepEqual(poss(p), [0, 2]);
});

test('a longer note never pushes over the bar line, and a refusal changes nothing', () => {
  const p = proj(place(0), place(1), place(2), place(3));
  const was = structuredClone(p);
  assert.equal(step(p, 0, -1).ok, false);
  assert.deepEqual(p, was);
  const q = proj(place(3), place(4));
  assert.equal(step(q, 0, -1).ok, false);
});

test('len is stored, remapped, and gives way to a hold', () => {
  assert.equal(normalizeEvent(place(1, { len: 0.25 })).len, 0.25);
  assert.equal(normalizeEvent(place(1, { len: -1 })).len, undefined);
  const both = normalizeEvent(place(1, { len: 0.25, hold: 2 }));
  assert.deepEqual([both.hold, both.len], [2, undefined]);
  assert.deepEqual([remapEvent(place(1, { len: 0.5 }), (x) => x * 2).pos, remapEvent(place(1, { len: 0.5 }), (x) => x * 2).len], [2, 1]);
});

test('the render ends at the note length, in both modes, shorter or longer than natural', () => {
  const clips = [{ id: 'c1', syllables: [{ id: 'c1s1', label: 'a', start: 0, end: 0.3, anchor: 0.02 }] }];
  const song = { beats, sections: [{ label: 'A', start_beat: 0, end_beat: 40 }], chords: [] };
  for (const length_mode of ['stretch', 'overlap']) {
    for (const len of [0.25, 2]) {
      const project = { events: [place(0, { len }), place(8)], defaults: { pitch_mode: 'natural', length_mode, fill: 1 } };
      const [e] = buildRenderPlan({ project, song, clips, grid });
      assert.equal(e.endReason, 'length');
      assert.ok(Math.abs(e.soundEnd - len * 0.5) < 1e-9, `${length_mode} ${len}: ${e.soundEnd}`);
    }
  }
});

test('the selection stays on the edited note when identical neighbours moved', () => {
  const sel = { type: 'place', voice: 1, pos: 0 };
  assert.equal(followSelection(sel, { removed: [place(0), place(0.5)], added: [place(0, { len: 0.25 }), place(0.25)] }), sel);
});
