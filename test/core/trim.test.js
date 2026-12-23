import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BeatGrid } from '../../src/core/grid.js';
import { normalizeEvent } from '../../src/core/project.js';
import { buildRenderPlan } from '../../src/core/renderPlan.js';
import { cutPlacement, spanOf } from '../../src/core/trim.js';

const beats = Array.from({ length: 41 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 }));
const grid = new BeatGrid(beats);
const song = { beats, sections: [{ label: 'A', start_beat: 0, end_beat: 40 }], chords: [] };
const clips = [{ id: 'c1', syllables: [{ id: 'c1s1', label: 'a', start: 1, end: 1.35, anchor: 1.05 }] }];
const place = (pos, extra = {}) => ({ type: 'place', voice: 1, pos, syllable: 'c1s1', ...extra });
const planOf = (events, length_mode = 'natural') => buildRenderPlan({
  project: { events: events.map(normalizeEvent), defaults: { pitch_mode: 'natural', length_mode, fill: 1 } }, song, clips, grid });
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, `${m ?? ''} ${a} vs ${b}`);

test('Natural never fills the slot, and is only shortened when the next syllable comes sooner', () => {
  const p = planOf([place(4), place(6), place(6.25)]);
  near(p[0].stretch, 1); near(p[0].soundEnd, 2.3);
  assert.equal(p[0].endReason, 'natural');
  assert.ok(p[1].stretch < 1 && p[1].endReason === 'next');
  near(planOf([place(4, { hold: 2 }), place(8)])[0].soundEnd, 3, 'an explicit hold still sustains');
});

for (const [name, extra, mode] of [['natural', {}, 'natural'], ['stretched to the next', {}, 'stretch'], ['given a length', { len: 1.5 }, 'natural'], ['held', { hold: 1.5 }, 'natural'], ['overlap', {}, 'overlap']]) {
  test(`cutting a ${name} syllable leaves the rest at its place and speed`, () => {
    const ev = place(4, extra);
    const [was] = planOf([ev, place(6)], mode);
    const t = was.anchorTime + 0.4 * (was.soundEnd - was.anchorTime);
    const w = cutPlacement(ev, was, t, 'end', grid).event;
    const [a] = planOf([w, place(6)], mode);
    near(a.audioStart, was.audioStart, 'W start'); near(a.soundEnd, t, 'W end');
    const speed = (e) => e.renderBody / e.naturalBody;
    near(speed(a), speed(was), 'W speed');
    const q = cutPlacement(ev, was, t, 'start', grid).event;
    const [b] = planOf([q, place(6)], mode);
    near(b.audioStart, t, 'Q start');
    assert.ok(Math.abs(b.soundEnd - was.soundEnd) < 0.011, `Q end ${b.soundEnd} vs ${was.soundEnd}`);
    assert.ok(Math.abs(speed(b) / speed(was) - 1) < 0.03, `Q speed ${speed(b)} vs ${speed(was)}`);
  });
}

test('Q in the lead-in keeps the beat; two cuts add up; nothing is cut outside or down to nothing', () => {
  const ev = place(4);
  const [e] = planOf([ev]);
  const q = cutPlacement(ev, e, 1.97, 'start', grid).event;
  assert.equal(q.pos, 4);
  near(planOf([q])[0].audioStart, 1.97);
  const w = cutPlacement(q, planOf([q])[0], 2.2, 'end', grid).event;
  const w2 = cutPlacement(w, planOf([w])[0], 2.1, 'end', grid).event;
  near(planOf([w2])[0].soundEnd, 2.1); near(planOf([w2])[0].audioStart, 1.97);
  for (const [t, side] of [[1.9, 'end'], [2.4, 'start'], [1.98, 'end'], [2.295, 'start']]) assert.equal(cutPlacement(ev, e, t, side, grid).event, null);
});

test('spanOf: a natural end, or the next syllable when it runs into it', () => {
  const [a] = planOf([place(4)]);
  assert.deepEqual(spanOf(a, grid), { start: 4, end: 4.6 });
  const [b] = planOf([place(4), place(4.5)]);
  assert.deepEqual(spanOf(b, grid, 4.5), { start: 4, end: 4.5 });
});
