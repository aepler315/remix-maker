import { test } from 'node:test';
import assert from 'node:assert/strict';

import { itemFor, paddedStart, Transport } from '../../src/audio/transport.js';

const entry = (o = {}) => ({
  key: '1@0', missing: false, anchorTime: 1.0, leadIn: 0.2, audioStart: 0.8, audioEnd: 1.6, soundEnd: 1.5, truncateAt: null, ...o,
});
const buf = (duration) => ({ duration, length: Math.round(duration * 44100), sampleRate: 44100 });

test('itemFor: the fitted buffer starts at audioStart with its cuts baked in', () => {
  const it = itemFor(entry({ truncateAt: 1.2 }), buf(0.4), null);
  assert.equal(it.kind, 'fit');
  assert.equal(it.start, 0.8);
  assert.ok(Math.abs(it.end - 1.2) < 1e-12);
  assert.equal(it.stopAt, null, 'the hard-rest cut is already in the buffer');
  assert.equal(it.detuneCents, 0);
  assert.equal(it.anchor, 1.0);
  assert.deepEqual([it.duckStart, it.duckEnd], [0.8, 1.5]);
});

test('itemFor: a raw slice played faster starts later so its anchor still lands on the beat', () => {
  const raw = { buffer: buf(0.5), detuneCents: 1200, leadIn: 0.2 };
  const it = itemFor(entry({ truncateAt: 1.3 }), null, raw);
  assert.equal(it.kind, 'raw');
  assert.equal(it.detuneCents, 1200);
  // Rate 2: the 0.2 s lead-in plays in 0.1 s.
  assert.ok(Math.abs(it.start - 0.9) < 1e-12);
  assert.ok(Math.abs(it.end - (0.9 + 0.25)) < 1e-12);
  assert.equal(it.stopAt, 1.3);
  assert.deepEqual([it.duckStart, it.duckEnd], [0.8, 1.5], 'ducks the entry span whichever buffer plays');
  const down = itemFor(entry(), null, { ...raw, detuneCents: -1200 });
  assert.ok(Math.abs(down.start - 0.6) < 1e-12, 'rate ½: the lead-in takes twice as long');
  assert.equal(itemFor(entry({ missing: true }), buf(1), raw), null);
  assert.equal(itemFor(entry(), null, null), null);
});

test('paddedStart: from the song start, every lead-in; mid-song, lead-ins of what follows', () => {
  const plan = [
    entry({ key: 'a', anchorTime: 0.1, audioStart: -0.16 }),
    entry({ key: 'b', anchorTime: 2.0, audioStart: 1.7 }),
    entry({ key: 'c', anchorTime: 3.0, audioStart: 2.95 }),
    entry({ key: 'm', anchorTime: 0.05, audioStart: -0.5, missing: true }),
  ];
  assert.equal(paddedStart(0, plan), -0.16);
  assert.equal(paddedStart(-1, plan), -1, 'already earlier');
  assert.equal(paddedStart(1.9, plan), 1.7, 'b anchors after 1.9 and starts before it');
  assert.equal(paddedStart(1.5, plan), 1.5, 'nothing starts earlier');
  assert.equal(paddedStart(2.5, plan), 2.5, 'b anchors before 2.5: it is a ringing tail, not a lead-in');
  assert.equal(paddedStart(1.9, plan, 1.95), 1.9, 'a loop end before b ignores b');
  assert.equal(paddedStart(1, []), 1);
});

class FakePreview extends EventTarget {
  constructor() {
    super();
    this.calls = [];
    this.playing = false;
  }
  setBed(b) { this.calls.push(['setBed', b]); }
  setGains(g) { this.calls.push(['setGains', g]); }
  setPlan(items) { this.items = items; this.calls.push(['setPlan', items.length]); }
  updateItem(key, item) { this.calls.push(['updateItem', key, item?.kind]); }
  playFrom(sec, opts) { this.playing = true; this.calls.push(['playFrom', sec, opts]); return { t0: 1, from: sec }; }
  stop() { this.playing = false; this.calls.push(['stop']); }
  currentTime() { return 0; }
  onTick() { return () => {}; }
  // Takes an AudioBuffer or { buffer, detuneCents }, like PreviewEngine.audition.
  audition(src) { const b = src.buffer || src; this.calls.push(['audition', src]); return { calledAt: 0, when: 0, duration: b.duration, detuneCents: src.detuneCents || 0 }; }
}

class FakeRenderer extends EventTarget {
  constructor(ready) { super(); this.ready = ready; this.ensured = []; }
  bufferFor(e) { return this.ready.has(e.key) ? buf(e.audioEnd - e.audioStart) : null; }
  rawFor(e) { return { buffer: buf(0.3), detuneCents: 100, leadIn: e.leadIn }; }
  ensure(entries, priority) { this.ensured.push([entries.map((e) => e.key), priority]); return Promise.resolve([]); }
}

function fakeState(plan) {
  const s = new EventTarget();
  Object.assign(s, {
    isOpen: true,
    plan,
    project: { mix: { song_gain_db: -2, vocal_gain_db: 1, duck_db: 6 } },
    bedOrSong: null,
    grid: { timeAt: (p) => p * 0.5, posAt: (t) => t / 0.5, barAt: () => ({ meter: 4 }), times: [0, 0.5], beats: [] },
    sections: [{ start_beat: 0, end_beat: 8 }, { start_beat: 8, end_beat: 16 }],
    loop: { cursor: 2 },
    view: { section: 0 },
    on(type, fn) { this.addEventListener(type, (e) => fn(e.detail)); return () => {}; },
  });
  return s;
}

test('Transport.play: fitted where ready, raw elsewhere, renders queued, padded from the song start', () => {
  const plan = [
    entry({ key: 'a', anchorTime: 0.1, audioStart: -0.16, audioEnd: 0.4, soundEnd: 0.4 }),
    entry({ key: 'b', anchorTime: 1.0, audioStart: 0.8, audioEnd: 1.4, soundEnd: 1.4 }),
  ];
  const preview = new FakePreview();
  const renderer = new FakeRenderer(new Set(['a']));
  const tr = new Transport(fakeState(plan), preview, renderer);
  tr.play({ from: 0 });
  const play = preview.calls.find((c) => c[0] === 'playFrom');
  assert.equal(play[1], -0.16, 'starts at the earliest lead-in');
  assert.equal(play[2].loop, null);
  assert.deepEqual(preview.items.map((i) => [i.key, i.kind]), [['a', 'fit'], ['b', 'raw']]);
  assert.deepEqual(renderer.ensured, [[['b'], 'now']]);
  // A loop without an end uses the section end (beat 8 → 4 s).
  tr.play({ from: 1, loop: true });
  const loop = preview.calls.filter((c) => c[0] === 'playFrom').pop();
  assert.deepEqual(loop[2].loop, [1, 4]);
  // Play context: one bar (4 beats) before the position: beat 2 = 1 s, then
  // back to 0.8 s for the lead-in of b, which anchors at 1 s.
  tr.playContext(6);
  assert.equal(preview.calls.filter((c) => c[0] === 'playFrom').pop()[1], 0.8);
  tr.playContext(7);
  assert.equal(preview.calls.filter((c) => c[0] === 'playFrom').pop()[1], 1.5);
});

test('Transport.audition: the fitted buffer when ready, else the raw slice detuned', () => {
  const plan = [entry({ key: '1@0' }), entry({ key: '1@1', anchorTime: 2, audioStart: 1.8, audioEnd: 2.4 })];
  const preview = new FakePreview();
  const tr = new Transport(fakeState(plan), preview, new FakeRenderer(new Set(['1@0'])));
  assert.equal(tr.audition({ voice: 1, pos: 0 }).kind, 'fit');
  const r = tr.audition(plan[1]);
  assert.equal(r.kind, 'raw');
  assert.equal(r.detuneCents, 100);
  assert.equal(tr.audition({ voice: 9, pos: 9 }), null);
});
