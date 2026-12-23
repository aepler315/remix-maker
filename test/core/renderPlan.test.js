import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { BeatGrid } from '../../src/core/grid.js';
import { createProject, putEvent } from '../../src/core/project.js';
import { chordPcs, nameToPc, nearestMidiWithPc, hzToMidi } from '../../src/core/music.js';
import {
  buildRenderPlan, indexSyllables, renderLengths, stretchFor,
  MIN_BODY_S, CROSSFADE_MS, REST_FADE_MS,
} from '../../src/core/renderPlan.js';

// ---- test data in the real shapes --------------------------------------
// A drifting grid near Hyrule Castle's tempo (~79 bpm), downbeat every 4,
// so nothing can silently assume a constant beat period.
function makeBeats(count = 200, { t0 = 0.512, period = 0.7557, pickup = 0 } = {}) {
  const beats = [];
  let t = t0;
  for (let i = 0; i < count; i++) {
    beats.push({ t, downbeat: i >= pickup && (i - pickup) % 4 === 0 });
    t += period * (1 + 0.02 * Math.sin(i / 7));
  }
  return beats;
}

// The running example clip "moth·er·fuck·er·son·of·a·bitch" (clip1.wav, 3.40 s).
// Times are hand-placed from the Whisper word/char timings of the source
// recording (vox_full 2.60 s → clip 0.0 s); "moth" is the spec's own example.
function S(n, label, word, start, end, anchor, f0, voiced) {
  return {
    id: `c1s${n}`, label, word, phrase: 0, kind: 'word', start, end, anchor,
    f0_hz: f0, f0_confident: true, f0_manual: false, voiced, loudness_db: -18, fade_in_ms: 4, fade_out_ms: 4,
  };
}
const CLIP1 = {
  version: 1, id: 'c1', audio: 'clip1.wav', sample_rate: 44100, duration_s: 3.4,
  transcript: 'moth.er fuck.er son of a bitch', words: ['mother', 'fucker', 'son', 'of', 'a', 'bitch'],
  f0_median_hz: 121.0, phrases: [{ index: 0, start: 0.041, end: 3.12 }],
  syllables: [
    S(1, 'moth', 0, 0.041, 0.233, 0.078, 118.2, 0.71),
    S(2, 'er', 0, 0.233, 0.402, 0.262, 112.0, 0.83),
    S(3, 'fuck', 1, 0.470, 0.700, 0.560, 131.5, 0.55),
    S(4, 'er', 1, 0.700, 0.905, 0.735, 117.0, 0.80),
    S(5, 'son', 2, 1.150, 1.420, 1.290, 124.0, 0.62), // long "s" lead-in (140 ms)
    S(6, 'of', 3, 1.560, 1.700, 1.585, 119.5, 0.88),
    S(7, 'a', 4, 1.940, 2.050, 1.960, 115.0, 0.92),
    S(8, 'bitch', 5, 2.500, 3.120, 2.560, 140.0, 0.48),
  ],
};
const syl = (id) => CLIP1.syllables.find((s) => s.id === id);

function makeSong(beats, extra = {}) {
  const chords = [];
  const prog = [['D', 'min'], ['Bb', 'maj'], ['C', 'maj'], ['A', 'maj']];
  for (let b = 0; b * 4 < beats.length - 1; b++) {
    chords.push({ start_beat: b * 4, end_beat: b * 4 + 4, root: prog[b % 4][0], quality: prog[b % 4][1], confidence: 0.9 });
  }
  const last = beats.length - 1;
  return {
    version: 1, audio: 'hyrule_castle.flac', sample_rate: 44100, duration_s: beats[last].t + 1, bpm: 79.4,
    beats,
    sections: [
      { label: 'A', start_beat: 0, end_beat: 32, repeat_of: null },
      { label: 'B', start_beat: 32, end_beat: 64, repeat_of: null },
      { label: 'A′', start_beat: 64, end_beat: last, repeat_of: 0 },
    ],
    key: { tonic: 'D', scale: 'minor', confidence: 0.8 },
    key_regions: [{ start_beat: 0, end_beat: last, tonic: 'D', scale: 'minor' }],
    melody: [],
    chords,
    tuning_cents: -12,
    grid_verified: true,
    ...extra,
  };
}

function setup({ beats = makeBeats(), song = null } = {}) {
  const grid = new BeatGrid(beats);
  const s = song ?? makeSong(beats);
  const project = createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  project.defaults.length_mode = 'stretch'; // these tests are about filled slots
  return { grid, song: s, project };
}
const place = (voice, pos, syllable, override) => ({ type: 'place', voice, pos, syllable, ...(override ? { override } : {}) });
const rest = (voice, pos, hard = false) => ({ type: 'rest', voice, pos, hard });

function plan(ctx, events, opts = {}) {
  for (const e of events) putEvent(ctx.project, e);
  return buildRenderPlan({ project: ctx.project, song: ctx.song, clips: [CLIP1], grid: ctx.grid, ...opts });
}
const byKey = (p, key) => p.find((e) => e.key === key);
const close = (a, b, eps = 1e-9, msg) => assert.ok(Math.abs(a - b) <= eps, msg ?? `${a} ≉ ${b}`);

// ---- the spec's example --------------------------------------------------

test('spec example: stretched syllable at 1.0 sounds until the rest at 4.0; voice 2 at 1.75 plays over it', () => {
  const ctx = setup();
  const { grid } = ctx;
  const p = plan(ctx, [
    place(1, 0.0, 'c1s1'),
    place(1, 1.0, 'c1s2'),
    place(2, 1.75, 'c1s8', { length_mode: 'overlap', pitch_mode: 'manual', semitones: 5 }),
    rest(1, 4.0, false),
  ]);
  assert.equal(p.length, 3, 'one entry per place event');
  assert.deepEqual(p.map((e) => e.key), ['1@0', '1@1', '2@1.75'], 'event order');

  const er = byKey(p, '1@1');
  assert.equal(er.lengthMode, 'stretch');
  assert.equal(er.endReason, 'rest');
  close(er.anchorTime, grid.timeAt(1));
  close(er.audioEnd, grid.timeAt(4), 1e-9, 'the 10 ms rest fade finishes at the rest time');
  close(er.bodyOut, grid.timeAt(4) - grid.timeAt(1));
  close(er.stretch, er.bodyOut / (0.402 - 0.262));
  assert.equal(er.fadeOutMs, REST_FADE_MS);
  assert.equal(er.truncateAt, null);
  assert.ok(er.audioEnd > byKey(p, '2@1.75').anchorTime, 'voice 2 lands while the stretched syllable still sounds');

  const bitch = byKey(p, '2@1.75');
  assert.equal(bitch.lengthMode, 'overlap');
  assert.equal(bitch.endReason, 'natural');
  close(bitch.bodyOut, 3.12 - 2.56);
  close(bitch.audioStart, grid.timeAt(1.75) - 0.06);
  assert.equal(bitch.pitch.usedMode, 'manual');
  close(bitch.pitch.shift, 5, 1e-9);
  assert.equal(bitch.pitch.tuningCents, 0, 'manual targets get no tuning offset');

  const moth = byKey(p, '1@0');
  const meet = grid.timeAt(1) - (0.262 - 0.233); // the next syllable's audio start
  assert.equal(moth.endReason, 'next');
  close(moth.bodyOut, meet - grid.timeAt(0));
  close(moth.audioEnd, meet + CROSSFADE_MS / 1000, 1e-9, 'body runs 10 ms past the meeting point');
  close(moth.tail, CROSSFADE_MS / 1000);
  close(moth.renderBody, moth.audioEnd - moth.anchorTime);
  assert.equal(moth.fadeOutMs, CROSSFADE_MS);
  assert.equal(er.fadeInMs, CROSSFADE_MS, 'the next syllable fades in over the crossfade');
  close(er.audioStart, meet);
  assert.equal(moth.fadeInMs, 4, 'first syllable keeps its slice fade');
  assert.equal(moth.section, 0);
  assert.equal(moth.sectionLabel, 'A');
});

test('a syllable on another voice never cuts a stretched one short', () => {
  const base = setup();
  const alone = plan(base, [place(1, 1, 'c1s2'), rest(1, 4)]);
  const busy = setup();
  const crowded = plan(busy, [
    place(1, 1, 'c1s2'), rest(1, 4),
    place(2, 1.5, 'c1s3'), place(2, 2, 'c1s4'), rest(2, 2.5, true), place(3, 3, 'c1s5'), place(3, 3.5, 'c1s6'),
  ]);
  const a = byKey(alone, '1@1'), b = byKey(crowded, '1@1');
  for (const k of ['bodyOut', 'audioStart', 'audioEnd', 'stretch', 'fadeOutMs', 'endReason', 'truncateAt']) {
    assert.equal(b[k], a[k], k);
  }
});

test('lead-in always natural: audioStart = anchorTime − leadIn whatever any stretch does', () => {
  const ctx = setup();
  const { grid } = ctx;
  const evs = [place(1, 0, 'c1s1'), place(1, 2, 'c1s5'), place(1, 2.25, 'c1s3', { fill: 0.5 }), place(1, 8, 'c1s8', { length_mode: 'overlap' }), rest(1, 9)];
  const p = plan(ctx, evs);
  for (const e of p) {
    const s = syl(e.syllableId);
    close(e.leadIn, s.anchor - s.start);
    close(e.audioStart, grid.timeAt(e.pos) - (s.anchor - s.start));
  }
  // Changing every body (fill, mode) leaves every start where it was.
  const ctx2 = setup();
  const p2 = plan(ctx2, evs.map((e) => (e.type === 'place' ? { ...e, override: { fill: 0.3, length_mode: 'overlap' } } : e)));
  p.forEach((e, i) => assert.equal(p2[i].audioStart, e.audioStart));
});

test('40 ms body floor: a close next syllable with a long lead-in overlaps the tail', () => {
  const ctx = setup();
  const p = plan(ctx, [place(1, 0, 'c1s1'), place(1, 0.125, 'c1s5'), rest(1, 2)]);
  const a = byKey(p, '1@0'), b = byKey(p, '1@0.125');
  assert.ok(b.audioStart < a.anchorTime, 'the next lead-in starts before this anchor');
  close(a.bodyOut, MIN_BODY_S);
  close(a.audioEnd, a.anchorTime + MIN_BODY_S, 1e-12, 'already past the meeting point: no extra tail');
  assert.ok(b.audioStart < a.audioEnd, "next lead-in overlaps the current body's tail");
  assert.equal(a.endReason, 'next');
  assert.equal(a.fadeOutMs, CROSSFADE_MS);
  assert.equal(b.fadeInMs, CROSSFADE_MS);
});

test('floor against a rest: body keeps its 40 ms; a soft rest does not cut it', () => {
  const ctx = setup();
  const p = plan(ctx, [place(1, 0, 'c1s1'), rest(1, 0.02)]);
  close(p[0].bodyOut, MIN_BODY_S);
  assert.equal(p[0].truncateAt, null);
  assert.equal(p[0].endReason, 'rest');
});

test('no later event in the voice within the section → natural length', () => {
  const ctx = setup();
  const p = plan(ctx, [place(1, 28, 'c1s3'), place(1, 30, 'c1s8'), place(1, 33, 'c1s1'), place(2, 31, 'c1s2'), place(1, 40, 'c1s4')]);
  const last = byKey(p, '1@30');
  assert.equal(last.lengthMode, 'stretch');
  assert.equal(last.endReason, 'section-end', 'the voice continues, but in section B');
  close(last.bodyOut, 3.12 - 2.56);
  assert.equal(last.stretch, 1);
  assert.equal(last.fadeOutMs, 4);
  const only = byKey(p, '2@31');
  assert.equal(only.endReason, 'natural', 'nothing later in voice 2 at all');
  close(only.audioEnd, only.anchorTime + (0.402 - 0.262));
  assert.equal(byKey(p, '1@28').endReason, 'next', 'inside the section it still stretches');
  assert.equal(byKey(p, '1@40').endReason, 'natural');
  assert.equal(byKey(p, '1@33').section, 1);
});

test('fill multiplies the stretched body (50% = staccato) and leaves no crossfade', () => {
  const ctx = setup();
  const { grid } = ctx;
  const p = plan(ctx, [place(1, 0, 'c1s1', { fill: 0.5 }), place(1, 2, 'c1s2'), rest(1, 3)]);
  const a = p[0], b = p[1];
  const meet = grid.timeAt(2) - (0.262 - 0.233);
  close(a.bodyOut, (meet - grid.timeAt(0)) * 0.5);
  close(a.audioEnd, a.anchorTime + a.bodyOut);
  assert.equal(a.tail, 0);
  assert.equal(a.fadeOutMs, 4, 'its own (stretched) ending, not a crossfade');
  assert.equal(b.fadeInMs, 4, 'nothing to crossfade with');
  assert.equal(a.fill, 0.5);
  // Fill also scales a slot ending at a rest, and never runs past it.
  const ctx2 = setup();
  const q = plan(ctx2, [place(1, 0, 'c1s1', { fill: 0.5 }), rest(1, 2), place(2, 0, 'c1s1', { fill: 1.5 }), rest(2, 2)]);
  close(byKey(q, '1@0').bodyOut, (grid.timeAt(2) - grid.timeAt(0)) * 0.5);
  close(byKey(q, '2@0').audioEnd, grid.timeAt(2));
});

test('fill above 100% carries a body over the next syllable but never past a later rest', () => {
  // Reviewer probe 1B: fill 2, then an (overlap) syllable, then a soft rest.
  const ctx = setup();
  const { grid } = ctx;
  const p = plan(ctx, [place(1, 0, 'c1s1', { fill: 2 }), place(1, 1, 'c1s3', { length_mode: 'overlap' }), rest(1, 1.5)]);
  const a = byKey(p, '1@0');
  const T = grid.timeAt(1.5);
  assert.equal(a.endReason, 'rest');
  close(a.audioEnd, T, 1e-12, 'sound ends at the rest, not 0.197 s after it');
  close(a.bodyOut, T - a.anchorTime, 1e-12);
  close(a.stretch, a.bodyOut / (0.233 - 0.078), 1e-12);
  assert.equal(a.tail, 0);
  close(a.renderBody, a.audioEnd - a.anchorTime, 1e-12);
  assert.equal(a.truncateAt, null, 'refitted like a rest that is the next event');
  assert.equal(a.fadeOutMs, REST_FADE_MS);
  close(a.soundEnd, T, 1e-12);
  assert.equal(byKey(p, '1@1').fadeInMs, CROSSFADE_MS, 'the body still overlaps the next syllable, so it still crossfades in');
  assert.ok(a.audioEnd > byKey(p, '1@1').audioStart);
  // The same with a hard rest: same shape, hard-rest reason.
  const ctx2 = setup();
  const q = plan(ctx2, [place(1, 0, 'c1s1', { fill: 2 }), place(1, 1, 'c1s3'), rest(1, 1.5, true)]);
  assert.equal(byKey(q, '1@0').endReason, 'hard-rest');
  close(byKey(q, '1@0').audioEnd, T, 1e-12);
  assert.equal(byKey(q, '1@0').truncateAt, null);
  // A rest beyond the overfilled body changes nothing.
  const ctx3 = setup();
  const r = plan(ctx3, [place(1, 0, 'c1s1', { fill: 2 }), place(1, 1, 'c1s3'), rest(1, 3)]);
  assert.equal(byKey(r, '1@0').endReason, 'next');
  close(byKey(r, '1@0').bodyOut, 2 * (grid.timeAt(1) - (0.560 - 0.470) - grid.timeAt(0)), 1e-12);
});

test('a section-end Stretch body stops at a soft rest early in the next section; Overlap rings through it', () => {
  // Reviewer probe 1C: the rest has no section qualifier, so a body at natural length past the
  // section line still ends at the first rest in its voice.
  const ctx = setup();
  const { grid } = ctx;
  const p = plan(ctx, [place(1, 31.5, 'c1s8'), rest(1, 32), place(2, 31.5, 'c1s8', { length_mode: 'overlap' }), rest(2, 32)]);
  const s = byKey(p, '1@31.5');
  const T = grid.timeAt(32);
  assert.ok(grid.timeAt(31.5) + 0.56 > T, 'at natural length it would ring past the rest');
  assert.equal(s.endReason, 'rest');
  close(s.audioEnd, T, 1e-12);
  close(s.bodyOut, T - s.anchorTime, 1e-12);
  assert.ok(s.stretch < 1, 'compressed to fit, as a rest inside the section would');
  assert.equal(s.truncateAt, null);
  assert.equal(s.fadeOutMs, REST_FADE_MS);
  const o = byKey(p, '2@31.5');
  assert.equal(o.endReason, 'natural', 'Overlap rings through a soft rest');
  close(o.audioEnd, o.anchorTime + 0.56, 1e-12);
  assert.equal(o.truncateAt, null);
  // A rest in the next section that comes after the natural end leaves it at natural length.
  const ctx2 = setup();
  const q = plan(ctx2, [place(1, 31.5, 'c1s8'), rest(1, 34), place(1, 36, 'c1s1')]);
  assert.equal(byKey(q, '1@31.5').endReason, 'section-end');
  close(byKey(q, '1@31.5').bodyOut, 0.56, 1e-12);
  assert.equal(byKey(q, '1@31.5').stretch, 1);
});

test('rest ceiling keeps the 40 ms floor for a soft rest; a hard rest inside the floor still cuts', () => {
  const ctx = setup();
  const { grid } = ctx;
  // fill 3 over a syllable 0.01 beat later, then a rest 0.02 beat after the anchor (~15 ms).
  const p = plan(ctx, [
    place(1, 0, 'c1s1', { fill: 3 }), place(1, 0.01, 'c1s2', { length_mode: 'overlap' }), rest(1, 0.02),
    place(2, 0, 'c1s1', { fill: 3 }), place(2, 0.01, 'c1s2', { length_mode: 'overlap' }), rest(2, 0.02, true),
  ]);
  const soft = byKey(p, '1@0');
  assert.ok(grid.timeAt(0.02) - soft.anchorTime < MIN_BODY_S);
  close(soft.bodyOut, MIN_BODY_S, 1e-12);
  close(soft.audioEnd, soft.anchorTime + MIN_BODY_S, 1e-12);
  assert.equal(soft.endReason, 'next', 'the floored body met the next syllable; the rest inside the floor changes nothing');
  assert.equal(soft.truncateAt, null, 'the floor is the only thing that passes a soft rest');
  const hard = byKey(p, '2@0');
  close(hard.bodyOut, MIN_BODY_S, 1e-12);
  close(hard.truncateAt, grid.timeAt(0.02), 1e-12, 'a hard rest silences it even inside the floor');
  assert.equal(hard.endReason, 'hard-rest');
});

test('rest ceiling never lengthens a body: a rest inside the crossfade tail only shortens the tail', () => {
  // A syllable with no lead-in (anchor = start), so the next anchor is the meeting point and a
  // rest 5 ms later falls inside the 10 ms crossfade tail.
  const clip = structuredClone(CLIP1);
  clip.syllables.push({ ...syl('c1s7'), id: 'c1s9', label: 'ah', start: 1.960, anchor: 1.960 });
  const ctx = setup();
  const { grid } = ctx;
  const restPos = grid.posAt(grid.timeAt(1) + 0.005);
  putEvent(ctx.project, place(1, 0, 'c1s1'));
  putEvent(ctx.project, place(1, 1, 'c1s9', { length_mode: 'overlap' }));
  putEvent(ctx.project, rest(1, restPos));
  const p = buildRenderPlan({ project: ctx.project, song: ctx.song, clips: [clip], grid });
  const a = byKey(p, '1@0');
  const m = grid.timeAt(1);
  close(a.bodyOut, m - a.anchorTime, 1e-9, 'body still ends at the meeting point');
  close(a.audioEnd, grid.timeAt(restPos), 1e-9);
  close(a.tail, a.audioEnd - m, 1e-9);
  assert.ok(a.tail > 0 && a.tail < CROSSFADE_MS / 1000);
  assert.equal(a.endReason, 'rest');
});

test('Overlap plays natural length through soft rests and later placements', () => {
  const ctx = setup();
  const p = plan(ctx, [place(1, 10, 'c1s8', { length_mode: 'overlap' }), rest(1, 10.25), place(1, 10.5, 'c1s7')]);
  const a = byKey(p, '1@10');
  close(a.audioEnd, a.anchorTime + 0.56);
  assert.equal(a.truncateAt, null);
  assert.equal(a.endReason, 'natural');
  assert.equal(a.stretch, 1);
  assert.equal(byKey(p, '1@10.5').fadeInMs, 4, 'overlap does not crossfade into the next');
});

test('a hard rest silences everything still ringing in its voice, and only that voice', () => {
  const ctx = setup();
  const { grid } = ctx;
  const p = plan(ctx, [
    place(1, 10, 'c1s8', { length_mode: 'overlap' }), // rings 0.56 s ≈ 0.74 beat
    place(1, 10.25, 'c1s7'), // stretch, ends at the hard rest
    rest(1, 10.5, true),
    place(2, 10, 'c1s8', { length_mode: 'overlap' }), // other voice: untouched
  ]);
  const ring = byKey(p, '1@10');
  close(ring.truncateAt, grid.timeAt(10.5));
  assert.equal(ring.endReason, 'hard-rest');
  assert.equal(ring.fadeOutMs, REST_FADE_MS);
  close(ring.soundEnd, grid.timeAt(10.5));
  assert.ok(ring.audioEnd > ring.truncateAt, 'audio is rendered full length, then cut');
  const a = byKey(p, '1@10.25');
  assert.equal(a.endReason, 'hard-rest');
  close(a.audioEnd, grid.timeAt(10.5));
  assert.equal(a.truncateAt, null, 'the body already ends there');
  const other = byKey(p, '2@10');
  assert.equal(other.truncateAt, null);
  assert.equal(other.endReason, 'natural');
});

test('a hard rest past the end of the sound cuts nothing; a later section hard rest still cuts', () => {
  const ctx = setup();
  const { grid } = ctx;
  const p = plan(ctx, [
    place(1, 10, 'c1s8', { length_mode: 'overlap' }), rest(1, 12, true),
    place(2, 31.75, 'c1s8', { length_mode: 'overlap' }), rest(2, 32, true),
  ]);
  assert.equal(byKey(p, '1@10').truncateAt, null);
  close(byKey(p, '2@31.75').truncateAt, grid.timeAt(32), 1e-12, 'ringing audio crosses the section line');
});

test('full stop (hard rest on every voice) silences every ringing voice', () => {
  const ctx = setup();
  const { grid } = ctx;
  const events = [];
  for (let v = 1; v <= 5; v++) events.push(place(v, 20, 'c1s8', { length_mode: 'overlap' }));
  events.push(place(6, 20, 'c1s5')); // stretch: ends at the full stop
  for (let v = 1; v <= 6; v++) events.push(rest(v, 20.5, true));
  const p = plan(ctx, events);
  for (let v = 1; v <= 5; v++) close(byKey(p, `${v}@20`).truncateAt, grid.timeAt(20.5));
  const s = byKey(p, '6@20');
  assert.equal(s.endReason, 'hard-rest');
  close(s.audioEnd, grid.timeAt(20.5));
});

test('a lead-in before song start is kept (negative audioStart)', () => {
  const ctx = setup({ beats: makeBeats(64, { t0: 0.02 }) });
  const p = plan(ctx, [place(1, 0, 'c1s5'), rest(1, 1)]);
  close(p[0].audioStart, 0.02 - 0.14);
  assert.ok(p[0].audioStart < 0);
  assert.ok(!p[0].warnings.some((w) => /start/.test(w)), 'allowed, so no badge for it');
});

test('fractional positions follow the grid (tempo drift, grid edits)', () => {
  const beats = makeBeats(40);
  const ctx = setup({ beats });
  const p = plan(ctx, [place(1, 5.75, 'c1s1')]);
  close(p[0].anchorTime, beats[5].t + 0.75 * (beats[6].t - beats[5].t));
  // A grid correction moves the beats, not the stored positions.
  const moved = beats.map((b) => ({ ...b, t: b.t + 0.1 }));
  const q = buildRenderPlan({ project: ctx.project, song: makeSong(moved), clips: [CLIP1], grid: new BeatGrid(moved) });
  close(q[0].anchorTime, p[0].anchorTime + 0.1);
});

test('pitch is computed per position from that bar\'s chord, with the tuning offset', () => {
  const ctx = setup();
  const p = plan(ctx, [place(1, 0, 'c1s1'), place(1, 4, 'c1s1'), place(1, 8, 'c1s1'), place(1, 12, 'c1s1')]);
  const src = hzToMidi(118.2);
  const roots = [['D', 'min'], ['Bb', 'maj'], ['C', 'maj'], ['A', 'maj']];
  p.forEach((e, i) => {
    const pcs = chordPcs(nameToPc(roots[i][0]), roots[i][1]);
    const want = nearestMidiWithPc(src + 0.12, pcs) - 0.12;
    close(e.pitch.targetMidi, want, 1e-9);
    close(e.pitch.shift, want - src, 1e-9);
    assert.equal(e.pitch.usedMode, 'chord');
    assert.equal(e.pitch.tuningCents, -12);
  });
  assert.notEqual(p[0].pitch.targetMidi, p[1].pitch.targetMidi);
});

test('pitch modes and overrides flow through: keysnap, natural, melody (MIDI and detected)', () => {
  const beats = makeBeats();
  const song = makeSong(beats, { melody: [{ start_beat: 0, end_beat: 2, midi: 74, confidence: 0.9 }, { start_beat: 2, end_beat: 4, midi: 69, confidence: 0.1 }] });
  const ctx = setup({ beats, song });
  ctx.project.defaults.pitch_mode = 'melody';
  ctx.project.melody.source = 'detected';
  const evs = [place(1, 0, 'c1s1'), place(1, 2, 'c1s1'), place(1, 6, 'c1s1'), place(2, 0, 'c1s1', { pitch_mode: 'natural' }), place(3, 0, 'c1s1', { pitch_mode: 'keysnap' })];
  const p = plan(ctx, evs);
  assert.equal(byKey(p, '1@0').pitch.usedMode, 'melody');
  close(byKey(p, '1@0').pitch.targetMidi, 50 - 0.12, 1e-9); // D3 is the D nearest 46.24
  assert.equal(byKey(p, '1@2').pitch.usedMode, 'chord-fallback');
  assert.equal(byKey(p, '1@2').pitch.reason, 'melody note below confidence');
  assert.equal(byKey(p, '1@6').pitch.reason, 'no melody note');
  assert.equal(byKey(p, '2@0').pitch.shift, 0);
  assert.equal(byKey(p, '3@0').pitch.usedMode, 'keysnap');

  // A MIDI source with no notes loaded never borrows the detected notes...
  ctx.project.melody.source = 'midi';
  let q = buildRenderPlan({ project: ctx.project, song, clips: [CLIP1], grid: ctx.grid });
  assert.equal(byKey(q, '1@0').pitch.usedMode, 'chord-fallback');
  // ...and uses them once they are passed in (MIDI notes have confidence 1).
  q = buildRenderPlan({ project: ctx.project, song, clips: [CLIP1], grid: ctx.grid, melodyNotes: [{ start_beat: 0, end_beat: 8, midi: 65, confidence: 1 }] });
  assert.equal(byKey(q, '1@0').pitch.usedMode, 'melody');
  close(byKey(q, '1@0').pitch.targetMidi, 41 - 0.12, 1e-9); // in the tuned frame 46.36 is 5.36 above F2, 6.64 below F3
  assert.equal(byKey(q, '1@6').pitch.usedMode, 'melody');

  // Source None (null): the Mix screen promises the Chord target, so the
  // detected notes in song.json are not used (acceptance M6 p5-none).
  ctx.project.melody.source = null;
  q = buildRenderPlan({ project: ctx.project, song, clips: [CLIP1], grid: ctx.grid });
  assert.equal(byKey(q, '1@0').pitch.usedMode, 'chord-fallback');
  assert.equal(byKey(q, '1@0').pitch.reason, 'no melody note');

  // project threshold applies
  ctx.project.melody.source = 'detected';
  ctx.project.melody.confidence_threshold = 0.05;
  q = buildRenderPlan({ project: ctx.project, song, clips: [CLIP1], grid: ctx.grid });
  assert.equal(byKey(q, '1@2').pitch.usedMode, 'melody');
});

test('voiced < 20% skips pitch shifting; formant and fill settings carry through', () => {
  const clip = structuredClone(CLIP1);
  clip.syllables.push({ id: 'c1s9', label: 'ch', word: 5, phrase: 0, kind: 'region', start: 3.12, end: 3.30, anchor: 3.14, f0_hz: null, f0_confident: false, f0_manual: false, voiced: 0.05, fade_in_ms: 3, fade_out_ms: 5 });
  clip.syllables[2].voiced = 0.15;
  const ctx = setup();
  putEvent(ctx.project, place(1, 0, 'c1s9'));
  putEvent(ctx.project, place(1, 1, 'c1s3', { formant_preserve: false, pitch_mode: 'manual', semitones: 7 }));
  const p = buildRenderPlan({ project: ctx.project, song: ctx.song, clips: [clip], grid: ctx.grid });
  assert.equal(p[0].pitch.skipped, true);
  assert.equal(p[0].pitch.reason, 'unvoiced');
  assert.equal(p[0].fadeInMs, 3);
  assert.equal(p[1].pitch.skipped, true);
  assert.equal(p[1].pitch.reason, 'voiced<20%');
  assert.equal(p[1].pitch.shift, 0);
  assert.equal(p[1].formantPreserve, false);
  assert.equal(p[0].formantPreserve, true);
});

test('missing syllable: still one entry, flagged, and earlier bodies meet it at its anchor', () => {
  const ctx = setup();
  const { grid } = ctx;
  const p = plan(ctx, [place(1, 0, 'c1s1'), place(1, 2, 'c9s4')]);
  assert.equal(p.length, 2);
  assert.equal(p[1].missing, true);
  assert.deepEqual(p[1].warnings, ['missing syllable c9s4']);
  assert.equal(p[1].clipId, 'c9');
  assert.equal(p[1].audioStart, p[1].audioEnd);
  close(p[0].bodyOut, grid.timeAt(2) - grid.timeAt(0));
});

test('warnings: big shift and extreme stretch get badges; 15 stacked voices do not', () => {
  const ctx = setup();
  const events = [
    place(1, 0, 'c1s1', { pitch_mode: 'manual', semitones: -14 }), place(1, 6, 'c1s2'), rest(1, 7),
    place(3, 20, 'c1s5'), place(3, 20.25, 'c1s6'), // a 164 ms slot for a 130 ms body
  ];
  for (let v = 4; v <= 18; v++) events.push(place(v, 40, 'c1s8', { length_mode: 'overlap' }));
  const p = plan(ctx, events);
  assert.ok(byKey(p, '1@0').warnings.includes('shift -14 st'), byKey(p, '1@0').warnings.join());
  const s = byKey(p, '1@6');
  assert.ok(s.stretch > 4, 'a ~0.75 s slot for a 140 ms body');
  assert.ok(s.warnings.includes(`stretch ${Number(s.stretch.toFixed(2))}×`), s.warnings.join());
  const ok = byKey(p, '3@20');
  assert.ok(ok.stretch > 1 && ok.stretch < 4 && Math.abs(ok.pitch.shift) < 12);
  assert.deepEqual(ok.warnings, [], 'chord shift and stretch inside the limits');
  for (const e of p.filter((x) => x.pos === 40)) assert.deepEqual(e.warnings, [], '15 voices: no badge');
});

test('stack badge appears at exactly 16 voices', () => {
  const ctx = setup();
  const events = [];
  for (let v = 1; v <= 16; v++) events.push(place(v, 40, 'c1s8', { length_mode: 'overlap' }));
  for (let v = 1; v <= 15; v++) events.push(place(v, 48, 'c1s8', { length_mode: 'overlap' }));
  const p = plan(ctx, events);
  for (const e of p.filter((x) => x.pos === 40)) assert.ok(e.warnings.includes('16 voices stacked'), e.warnings.join());
  for (const e of p.filter((x) => x.pos === 48)) assert.ok(!e.warnings.some((w) => w.endsWith('stacked')));
});

test('helpers: indexSyllables accepts arrays, maps and objects; renderLengths includes the tail', () => {
  assert.equal(indexSyllables([CLIP1]).get('c1s5').clipId, 'c1');
  assert.equal(indexSyllables(new Map([['c1', CLIP1]])).size, 8);
  assert.equal(indexSyllables({ c1: CLIP1 }).get('c1s8').syl.label, 'bitch');
  assert.equal(indexSyllables(CLIP1).size, 8);
  const ctx = setup();
  const p = plan(ctx, [place(1, 0, 'c1s1'), place(1, 1, 'c1s2')]);
  const L = renderLengths(p[0], 44100);
  assert.equal(L.leadIn, Math.round(0.037 * 44100));
  assert.equal(L.bodyOut, Math.round((p[0].bodyOut + 0.010) * 44100));
  assert.equal(stretchFor(p[0]), p[0].stretch);
});

test('grid falls back to song.beats; unsorted hand-edited events still slot by position', () => {
  const ctx = setup();
  ctx.project.events = [place(1, 4, 'c1s2'), rest(1, 6), place(1, 0, 'c1s1')];
  const p = buildRenderPlan({ project: ctx.project, song: ctx.song, clips: [CLIP1] });
  const first = p.find((e) => e.pos === 0);
  assert.equal(first.endReason, 'next');
  close(first.audioEnd, ctx.grid.timeAt(4) - 0.029 + 0.010, 1e-9);
  assert.equal(p.find((e) => e.pos === 4).endReason, 'rest');
});

test('performance: 2,000 events across 40 voices in < 50 ms', (t) => {
  const beats = makeBeats(400);
  const sections = [];
  for (let b = 0; b < 399; b += 32) sections.push({ label: 'ABCD'[(b / 32) % 4], start_beat: b, end_beat: Math.min(b + 32, 399), repeat_of: null });
  const melody = [];
  for (let b = 0; b < 399; b += 0.5) melody.push({ start_beat: b, end_beat: b + 0.75, midi: 60 + ((b * 7) % 12), confidence: (b * 13 % 10) / 10 });
  const song = makeSong(beats, { sections, melody });
  const ctx = setup({ beats, song });
  ctx.project.melody.source = 'detected';
  const modes = ['chord', 'keysnap', 'melody', 'manual', 'natural'];
  let n = 0;
  for (let v = 1; v <= 40; v++) {
    for (let k = 0; k < 50; k++) {
      const pos = (k * 7.75 + v * 0.25) % 396;
      const r = (v * 31 + k * 17) % 10;
      if (r === 0) putEvent(ctx.project, rest(v, pos, k % 3 === 0));
      else putEvent(ctx.project, place(v, pos, `c1s${1 + ((v + k) % 8)}`, r < 4 ? { length_mode: 'overlap', pitch_mode: modes[k % 5], semitones: 3 } : { pitch_mode: modes[(v + k) % 5] }));
      n++;
    }
  }
  assert.equal(ctx.project.events.length, 2000);
  const run = () => buildRenderPlan({ project: ctx.project, song, clips: [CLIP1], grid: ctx.grid });
  let t0 = performance.now();
  const first = run();
  const cold = performance.now() - t0;
  for (let i = 0; i < 3; i++) run();
  const times = [];
  for (let i = 0; i < 5; i++) { t0 = performance.now(); run(); times.push(performance.now() - t0); }
  times.sort((a, b) => a - b);
  const median = times[2];
  t.diagnostic(`buildRenderPlan 2000 events/40 voices: cold ${cold.toFixed(2)} ms, warm median ${median.toFixed(2)} ms (min ${times[0].toFixed(2)})`);
  assert.ok(first.length > 1500);
  assert.ok(median < 50, `median ${median} ms`);
  // The cold run (JIT warm-up included) is reported, not asserted: on a loaded
  // machine one cold sample is noise, and the median carries the budget.
});

// ---- Hold wins (owner decision 2026-12-18; acceptance verify-M5) -----------

test('Hold wins: an explicit hold stretches a Stretch body to pos + hold with no later event', () => {
  const ctx = setup();
  // Space@70, H, H (case E): no later event at all.
  const p = plan(ctx, [{ ...place(3, 70, 'c1s6'), hold: 3 }, place(4, 70, 'c1s6')]);
  const held = byKey(p, '3@70');
  assert.equal(held.endReason, 'hold');
  assert.equal(held.holdEnd, 73);
  close(held.audioEnd, ctx.grid.timeAt(73), 1e-9, 'the body runs to beat 73');
  close(held.bodyOut, ctx.grid.timeAt(73) - ctx.grid.timeAt(70));
  assert.ok(held.stretch > 4, `stretched ${held.stretch}`);
  const plain = byKey(p, '4@70');
  assert.equal(plain.endReason, 'natural', 'no H pressed: natural length, as before');
  assert.equal(plain.holdEnd, null);
});

test('Hold wins: a hold reaching a next syllable in the next section meets it with the crossfade', () => {
  const ctx = setup();
  // Section A ends at 32. Space@30, H@31, Space@32 (case F).
  const p = plan(ctx, [{ ...place(4, 30, 'c1s7'), hold: 2 }, place(4, 32, 'c1s8'), place(5, 30, 'c1s7'), place(5, 32, 'c1s8')]);
  const a = byKey(p, '4@30'), b = byKey(p, '4@32');
  assert.equal(a.endReason, 'next');
  close(a.bodyOut, b.audioStart - a.anchorTime);
  close(a.audioEnd, b.audioStart + CROSSFADE_MS / 1000);
  assert.equal(b.fadeInMs, CROSSFADE_MS);
  assert.equal(byKey(p, '5@30').endReason, 'section-end', 'without H the section rule still applies');
  // A hold that ends before the next-section event: the body stops at the hold's end.
  const ctx2 = setup();
  const q = plan(ctx2, [{ ...place(4, 30, 'c1s7'), hold: 1 }, place(4, 34, 'c1s8')]);
  assert.equal(byKey(q, '4@30').endReason, 'hold');
  close(byKey(q, '4@30').audioEnd, ctx2.grid.timeAt(31));
});

test('Hold wins: rests still end a held body; a next event in the section is unchanged; fill applies', () => {
  const ctx = setup();
  const p = plan(ctx, [{ ...place(1, 70, 'c1s6'), hold: 4 }, rest(1, 72), { ...place(2, 10, 'c1s6'), hold: 1 }, place(2, 14, 'c1s7')]);
  const r = byKey(p, '1@70');
  assert.equal(r.endReason, 'rest');
  close(r.audioEnd, ctx.grid.timeAt(72));
  const n = byKey(p, '2@10');
  assert.equal(n.endReason, 'next', 'a later event in the section already holds it longer');
  close(n.bodyOut, byKey(p, '2@14').audioStart - n.anchorTime);
  const ctx2 = setup();
  const q = plan(ctx2, [{ ...place(1, 70, 'c1s6', { fill: 0.5 }), hold: 2 }]);
  close(byKey(q, '1@70').bodyOut, (ctx2.grid.timeAt(72) - ctx2.grid.timeAt(70)) * 0.5);
});

test('Hold wins: Overlap sustains to the hold end; a hard rest still cuts it', () => {
  const ctx = setup();
  const p = plan(ctx, [
    { ...place(1, 70, 'c1s6', { length_mode: 'overlap' }), hold: 2 },
    place(1, 71, 'c1s7', { length_mode: 'overlap' }),
    { ...place(2, 70, 'c1s8', { length_mode: 'overlap' }), hold: 0.25 },
    { ...place(3, 70, 'c1s6', { length_mode: 'overlap' }), hold: 3 }, rest(3, 71, true),
  ]);
  const o = byKey(p, '1@70');
  assert.equal(o.endReason, 'hold');
  close(o.audioEnd, ctx.grid.timeAt(72), 1e-9, 'rings over the later placement, sustained to beat 72');
  const longNatural = byKey(p, '2@70');
  assert.equal(longNatural.endReason, 'natural', 'a natural body longer than the hold is left alone');
  close(longNatural.bodyOut, longNatural.naturalBody);
  const cut = byKey(p, '3@70');
  assert.equal(cut.endReason, 'hard-rest');
  close(cut.truncateAt, ctx.grid.timeAt(71));
});

test('Hold wins: a hold never shortens a Stretch syllable below its natural length (review finding)', () => {
  const ctx = setup();
  // A hold of a quarter beat is shorter than c1s8's natural body: before the
  // fix fitHold cut the body to pos + hold (stretch < 1).
  const p = plan(ctx, [
    { ...place(1, 70, 'c1s8'), hold: 0.25 },
    { ...place(2, 30, 'c1s8'), hold: 0.25 }, place(2, 34, 'c1s7'),
    { ...place(3, 70, 'c1s8', { fill: 0.5 }), hold: 1 },
  ]);
  const short = byKey(p, '1@70');
  assert.ok(ctx.grid.timeAt(70.25) - ctx.grid.timeAt(70) < short.naturalBody, 'the hold is shorter than the natural body');
  assert.equal(short.endReason, 'natural');
  close(short.bodyOut, short.naturalBody);
  assert.equal(short.stretch, 1);
  assert.equal(short.holdEnd, 70.25, 'the hold is still reported');
  const sec = byKey(p, '2@30');
  assert.equal(sec.endReason, 'section-end', 'a short hold leaves the section rule in place');
  close(sec.bodyOut, sec.naturalBody);
  // Fill scales the held slot; a filled slot under the natural body keeps natural.
  const filled = byKey(p, '3@70');
  if ((ctx.grid.timeAt(71) - ctx.grid.timeAt(70)) * 0.5 < filled.naturalBody) {
    assert.equal(filled.endReason, 'natural');
    close(filled.bodyOut, filled.naturalBody);
  } else {
    assert.equal(filled.endReason, 'hold');
  }
});

test('plan entries carry the clip\'s sample rate (the stretch cap counts in it)', () => {
  const ctx = setup();
  const [e44] = plan(ctx, [place(1, 4, 'c1s1')]);
  assert.equal(e44.sampleRate, 44100);
  const [e48] = buildRenderPlan({ project: ctx.project, song: ctx.song, clips: [{ ...CLIP1, sample_rate: 48000 }], grid: ctx.grid });
  assert.equal(e48.sampleRate, 48000);
  const { sample_rate: _drop, ...noRate } = CLIP1;
  const [eNone] = buildRenderPlan({ project: ctx.project, song: ctx.song, clips: [noRate], grid: ctx.grid });
  assert.equal(eNone.sampleRate, 44100, 'no sample_rate: 44.1 kHz, as assembleFolder decodes it');
});
