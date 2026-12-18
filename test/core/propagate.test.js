import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BeatGrid } from '../../src/core/grid.js';
import { createProject, putEvent, validateProject, normalizeEvents } from '../../src/core/project.js';
import { suggestSource, propagate, applyPropagation, baseLabel, eventsInSection, barAnchor, inSection } from '../../src/core/propagate.js';
import { buildRenderPlan } from '../../src/core/renderPlan.js';

function makeBeats(count, { pickup = 0, downbeats = true } = {}) {
  const beats = [];
  let t = 0.512;
  for (let i = 0; i < count; i++) {
    beats.push({ t, downbeat: downbeats && i >= pickup && (i - pickup) % 4 === 0 });
    t += 0.7557 * (1 + 0.02 * Math.sin(i / 7));
  }
  return beats;
}

const syls = (clipId, labels, f0s) => labels.map((label, i) => ({
  id: `${clipId}s${i + 1}`, label, word: i, phrase: 0, kind: 'word',
  start: i * 0.3, end: i * 0.3 + 0.25, anchor: i * 0.3 + 0.04, f0_hz: f0s[i % f0s.length], f0_confident: true, f0_manual: false, voiced: 0.8,
}));
const C1 = { version: 1, id: 'c1', syllables: syls('c1', ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch'], [118.2, 112, 131.5, 117, 124, 119.5, 115, 140]) };
const C2 = { version: 1, id: 'c2', syllables: syls('c2', ['yeah', 'uh', 'ha'], [180, 200, 220]) };
const CLIPS = [C1, C2];

function makeSong(beats, sections) {
  const chords = [];
  const prog = [['D', 'min'], ['Bb', 'maj'], ['C', 'maj'], ['A', 'maj']];
  for (let b = 0; b * 4 < beats.length - 1; b++) chords.push({ start_beat: b * 4, end_beat: b * 4 + 4, root: prog[b % 4][0], quality: prog[b % 4][1] });
  return { version: 1, beats, sections, key: { tonic: 'D', scale: 'minor' }, chords, melody: [], tuning_cents: 0 };
}

const SECTIONS = [
  { label: 'A', start_beat: 0, end_beat: 32, repeat_of: null },
  { label: 'B', start_beat: 32, end_beat: 64, repeat_of: null },
  { label: 'A′', start_beat: 64, end_beat: 96, repeat_of: 0 },
  { label: 'C', start_beat: 96, end_beat: 112, repeat_of: null },
  { label: 'A″', start_beat: 112, end_beat: 160, repeat_of: 0 },
  { label: 'B′', start_beat: 160, end_beat: 199, repeat_of: 1 },
];

function setup({ beats = makeBeats(200), sections = SECTIONS } = {}) {
  const grid = new BeatGrid(beats);
  const song = makeSong(beats, sections);
  const project = createProject({ clipFiles: ['clip_c1.json', 'clip_c2.json'], clipIds: ['c1', 'c2'] });
  return { grid, song, project };
}
const place = (voice, pos, syllable, override) => ({ type: 'place', voice, pos, syllable, ...(override ? { override } : {}) });
const rest = (voice, pos, hard = false) => ({ type: 'rest', voice, pos, hard });
const put = (ctx, events) => { for (const e of events) putEvent(ctx.project, e); };
const summary = (events) => events.map((e) => (e.type === 'rest' ? `${e.voice}@${e.pos}:${e.hard ? 'X!' : 'X'}` : `${e.voice}@${e.pos}:${e.syllable}`));

// A main line on voice 1 typed as Space Space R X Space (hold) Space, plus a hard rest.
const MAIN = [
  place(1, 0, 'c1s1'), place(1, 1, 'c1s2'), place(1, 2, 'c1s2'), rest(1, 3), place(1, 4, 'c1s3'),
  /* beat 5 held */ place(1, 6, 'c1s4', { pitch_mode: 'manual', semitones: 3, length_mode: 'overlap' }), rest(1, 7.5, true),
];

test('baseLabel strips primes; suggestSource preselects exact from the most recent A for A′', () => {
  assert.equal(baseLabel('A′'), 'A');
  assert.equal(baseLabel('A″'), 'A');
  assert.equal(baseLabel("A'"), 'A');
  assert.equal(baseLabel(' b‴ '), 'B');
  assert.deepEqual(suggestSource(SECTIONS, 2), { mode: 'exact', from: 0 });
  assert.deepEqual(suggestSource(SECTIONS, 4), { mode: 'exact', from: 2 }, 'A″ takes the latest A, which is A′');
  assert.deepEqual(suggestSource(SECTIONS, 5), { mode: 'exact', from: 1 });
  assert.deepEqual(suggestSource(SECTIONS, 1), { mode: 'blank' });
  assert.deepEqual(suggestSource(SECTIONS, 3), { mode: 'blank' });
  assert.deepEqual(suggestSource(SECTIONS, 0), { mode: 'blank' });
  assert.deepEqual(suggestSource(SECTIONS, 99), { mode: 'blank' });
  // With the project, an empty A′ is passed over for the A that holds placements.
  const ctx = setup();
  put(ctx, MAIN);
  assert.deepEqual(suggestSource(SECTIONS, 4, { project: ctx.project }), { mode: 'exact', from: 0 });
  assert.deepEqual(suggestSource(SECTIONS, 5, { project: ctx.project }), { mode: 'exact', from: 1 }, 'nothing anywhere: still the latest match');
});

test('Blank: no events; the pointer stays where it was', () => {
  const ctx = setup();
  put(ctx, MAIN);
  const ptr = { c1: 3, c2: 1 };
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'blank', pointers: ptr });
  assert.deepEqual(r.events, []);
  assert.deepEqual(r.pointers, ptr);
  assert.notEqual(r.pointers, ptr, 'a new object');
});

test('Copy exactly: same positions (bar for bar) and same syllables, rests and overrides', () => {
  const ctx = setup();
  put(ctx, MAIN);
  put(ctx, [place(1, 40, 'c1s8')]); // in B: must not be copied
  const ptr = { c1: 5, c2: 0 };
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact', pointers: ptr });
  assert.deepEqual(summary(r.events), ['1@64:c1s1', '1@65:c1s2', '1@66:c1s2', '1@67:X', '1@68:c1s3', '1@70:c1s4', '1@71.5:X!']);
  assert.deepEqual(r.pointers, ptr, 'exact leaves the pointer');
  const ov = r.events.find((e) => e.pos === 70).override;
  assert.deepEqual(ov, { pitch_mode: 'manual', semitones: 3, length_mode: 'overlap' });
  ov.semitones = 9;
  assert.equal(ctx.project.events.find((e) => e.pos === 6).override.semitones, 3, 'overrides are copies');
  assert.deepEqual(r.warnings, []);
  assert.equal(r.info.passes, 1);
  assert.ok(validateProject({ ...ctx.project, events: normalizeEvents([...ctx.project.events, ...r.events]) }).ok);
});

test('Copy rhythm: positions, rests, repeats and holds; syllables continue from the pointer', () => {
  const ctx = setup();
  put(ctx, MAIN);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'rhythm', pointers: { c1: 4, c2: 0 } });
  // Space Space R X Space . Space → son of of X a . bitch
  assert.deepEqual(summary(r.events), ['1@64:c1s5', '1@65:c1s6', '1@66:c1s6', '1@67:X', '1@68:c1s7', '1@70:c1s8', '1@71.5:X!']);
  assert.equal(r.pointers.c1, 0, 'wrapped after the last syllable');
  assert.equal(r.pointers.c2, 0);
  assert.equal(r.events.find((e) => e.pos === 70).override.semitones, 3, 'overrides travel with the rhythm');
  assert.ok(!r.events.some((e) => e.pos === 69), 'the held beat stays empty');
});

test('Copy rhythm: pointer wraps mid-section; defaults to the session pointers, which are not mutated', () => {
  const ctx = setup();
  put(ctx, MAIN);
  ctx.project.session.pointers = { c1: 7, c2: 0 };
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'rhythm' });
  assert.deepEqual(summary(r.events).filter((s) => !s.includes('X')), ['1@64:c1s8', '1@65:c1s1', '1@66:c1s1', '1@68:c1s2', '1@70:c1s3']);
  assert.equal(r.pointers.c1, 3);
  assert.deepEqual(ctx.project.session.pointers, { c1: 7, c2: 0 });
});

test('Copy rhythm with two clips: a main line and its ad-libs each continue through their own clip', () => {
  const ctx = setup();
  put(ctx, MAIN);
  put(ctx, [place(2, 1.5, 'c2s1'), place(2, 3.5, 'c2s2'), place(2, 5.5, 'c2s2')]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'rhythm', pointers: { c1: 2, c2: 2 } });
  const v1 = summary(r.events.filter((e) => e.voice === 1 && e.type === 'place'));
  const v2 = summary(r.events.filter((e) => e.voice === 2));
  assert.deepEqual(v1, ['1@64:c1s3', '1@65:c1s4', '1@66:c1s4', '1@68:c1s5', '1@70:c1s6']);
  assert.deepEqual(v2, ['2@65.5:c2s3', '2@67.5:c2s1', '2@69.5:c2s1'], 'c2 continues from its own pointer, repeat kept');
  assert.deepEqual(r.pointers, { c1: 6, c2: 1 }, 'c2: s3, wrap, s1, then a repeat that does not advance');
  const sorted = r.events.every((e, i, a) => i === 0 || a[i - 1].pos < e.pos || (a[i - 1].pos === e.pos && a[i - 1].voice < e.voice));
  assert.ok(sorted, 'events come back sorted by (pos, voice)');
});

test('active voice only: copies one voice; applyPropagation replaces only that voice in the target', () => {
  const ctx = setup();
  put(ctx, MAIN);
  put(ctx, [place(2, 1.5, 'c2s1'), place(2, 3.5, 'c2s2')]);
  put(ctx, [place(1, 80, 'c1s8'), place(2, 66, 'c2s3'), place(3, 70, 'c1s1')]); // already in A′
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact', voices: 2 });
  assert.deepEqual(summary(r.events), ['2@65.5:c2s1', '2@67.5:c2s2']);
  const before = ctx.project.events.length;
  const { added, removed } = applyPropagation(ctx.project, ctx.song, { toIndex: 2, voices: 2, events: r.events });
  assert.equal(added.length, 2);
  assert.deepEqual(summary(removed), ['2@66:c2s3']);
  assert.equal(ctx.project.events.length, before - 1 + 2);
  assert.ok(ctx.project.events.some((e) => e.voice === 1 && e.pos === 80), 'voice 1 in A′ untouched');
  assert.ok(ctx.project.events.some((e) => e.voice === 3 && e.pos === 70), 'voice 3 in A′ untouched');
  assert.ok(validateProject(ctx.project).ok);
  assert.deepEqual(ctx.project.events, normalizeEvents(ctx.project.events), 'still sorted and unique');
});

test('all voices: applyPropagation clears every voice in the target section and nothing outside it', () => {
  const ctx = setup();
  put(ctx, MAIN);
  put(ctx, [place(3, 70, 'c1s1'), place(1, 96, 'c1s2'), place(1, 63.5, 'c1s3')]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact' });
  const { removed } = applyPropagation(ctx.project, ctx.song, { toIndex: 2, voices: 'all', events: r.events });
  assert.deepEqual(summary(removed), ['3@70:c1s1']);
  assert.ok(ctx.project.events.some((e) => e.pos === 96) && ctx.project.events.some((e) => e.pos === 63.5));
});

test('shorter target: the pattern is truncated at the target end', () => {
  const ctx = setup();
  put(ctx, MAIN);
  put(ctx, [place(1, 16, 'c1s5'), place(1, 20, 'c1s6'), rest(1, 31)]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 3, mode: 'exact' }); // A (32) → C (16)
  assert.ok(r.events.every((e) => e.pos >= 96 && e.pos < 112));
  assert.deepEqual(summary(r.events).slice(-2), ['1@102:c1s4', '1@103.5:X!']);
  assert.equal(r.info.dropped, 3);
  assert.match(r.warnings.join('\n'), /3 events from A did not fit in C/);
});

test('longer target: the pattern loops by whole source lengths, the rhythm pointer keeps moving', () => {
  const ctx = setup();
  // C (16 beats) → A″ (48 beats): three passes.
  put(ctx, [place(1, 96, 'c1s1'), place(1, 97, 'c1s1'), place(1, 100, 'c1s2'), rest(1, 104), place(1, 111, 'c1s3')]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 3, toIndex: 4, mode: 'rhythm', pointers: { c1: 0 } });
  assert.deepEqual(summary(r.events), [
    '1@112:c1s1', '1@113:c1s1', '1@116:c1s2', '1@120:X', '1@127:c1s3',
    '1@128:c1s4', '1@129:c1s4', '1@132:c1s5', '1@136:X', '1@143:c1s6',
    '1@144:c1s7', '1@145:c1s7', '1@148:c1s8', '1@152:X', '1@159:c1s1',
  ]);
  assert.equal(r.info.passes, 3);
  assert.equal(r.pointers.c1, 1);
  assert.match(r.warnings.join('\n'), /repeats to fill/);
  // A partial last pass is cut at the target end: A (32) → B′ (39 beats).
  const ctx2 = setup();
  put(ctx2, MAIN);
  const q = propagate({ ...ctx2, clips: CLIPS, fromIndex: 0, toIndex: 5, mode: 'exact' });
  assert.deepEqual(summary(q.events).slice(5), ['1@166:c1s4', '1@167.5:X!', '1@192:c1s1', '1@193:c1s2', '1@194:c1s2', '1@195:X', '1@196:c1s3', '1@198:c1s4']);
  assert.ok(!q.events.some((e) => e.pos >= 199), 'the hard rest at pattern beat 7.5 would land past the end');
  assert.equal(q.info.dropped, 0, 'a partial last pass is not a loss');
});

test('pickups: events before the first downbeat keep their place relative to the section start', () => {
  // Beats 0-1 are a pickup; the first downbeat is beat 2. A = [0, 34), A′ = [66, 98).
  // Changed with the acceptance journey defect: the pickup used to be dropped
  // (bar-for-bar from the downbeat). The contract's pattern is relative to the
  // section start, so with pickups of different lengths it is copied beat for beat.
  const beats = makeBeats(120, { pickup: 2 });
  const sections = [
    { label: 'A', start_beat: 0, end_beat: 34, repeat_of: null },
    { label: 'B', start_beat: 34, end_beat: 66, repeat_of: null },
    { label: 'A′', start_beat: 66, end_beat: 98, repeat_of: 0 },
    { label: 'C', start_beat: 98, end_beat: 119, repeat_of: null },
  ];
  const ctx = setup({ beats, sections });
  assert.equal(barAnchor(ctx.grid, 0, 34), 2);
  assert.equal(barAnchor(ctx.grid, 66, 98), 66);
  put(ctx, [place(1, 1, 'c1s1'), place(1, 2, 'c1s2'), place(1, 3.5, 'c1s3'), place(1, 6, 'c1s4')]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact' });
  assert.deepEqual(summary(r.events), ['1@67:c1s1', '1@68:c1s2', '1@69.5:c1s3', '1@72:c1s4'], 'same positions from the section start; nothing lost');
  assert.equal(r.info.dropped, 0);
  assert.equal(r.info.barAligned, false);
  assert.match(r.warnings.join('\n'), /A opens with 2 beats before its first downbeat and A′ with 0 beats: copied beat for beat/);
  // A source without pickup events still aligns bar for bar.
  const ctx2 = setup({ beats, sections });
  put(ctx2, [place(1, 2, 'c1s2'), place(1, 3.5, 'c1s3')]);
  const r2 = propagate({ ...ctx2, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact' });
  assert.deepEqual(summary(r2.events), ['1@66:c1s2', '1@67.5:c1s3']);
  assert.equal(r2.info.barAligned, true);
});

test('pickups: the acceptance journey, A with a 3-beat pickup copied exactly into an 8-bar A′', () => {
  // A = 19 beats (3-beat pickup + 4 bars), A′ = 32 beats starting on a downbeat.
  const beats = makeBeats(120, { pickup: 3 });
  const sections = [
    { label: 'A', start_beat: 0, end_beat: 19, repeat_of: null },
    { label: 'B', start_beat: 19, end_beat: 63, repeat_of: null },
    { label: 'A′', start_beat: 63, end_beat: 95, repeat_of: 0 },
    { label: 'C', start_beat: 95, end_beat: 119, repeat_of: null },
  ];
  const ctx = setup({ beats, sections });
  assert.ok(ctx.grid.beats[63].downbeat && !ctx.grid.beats[0].downbeat);
  put(ctx, [0, 1, 2, 3, 4, 5, 6, 7].map((b) => place(1, b, `c1s${b + 1}`)));
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact' });
  const first = summary(r.events).slice(0, 8);
  assert.deepEqual(first, [0, 1, 2, 3, 4, 5, 6, 7].map((b) => `1@${63 + b}:c1s${b + 1}`), 'moth er fuck er son of a bitch, in order');
  assert.deepEqual(summary(r.events).slice(8), [0, 1, 2, 3, 4, 5, 6, 7].map((b) => `1@${82 + b}:c1s${b + 1}`), 'the loop repeats every 19 beats');
  assert.equal(r.info.dropped, 0);
});

// Beats with downbeats exactly where listed (mixed meters).
function beatsWithDownbeats(count, downs) {
  const set = new Set(downs);
  return makeBeats(count, { downbeats: false }).map((b, i) => ({ ...b, downbeat: set.has(i) }));
}
const downbeatsOf = (ctx, events) => events.filter((e) => !ctx.grid.beats[e.pos]?.downbeat).map((e) => e.pos);

test('mixed meter: a 3/4 bar in the target shifts nothing after it; the loop restarts on a real downbeat', () => {
  // Reviewer probe 7. 4/4 throughout except a 3/4 bar at beats 28-30.
  const downs = [];
  for (let b = 0; b <= 28; b += 4) downs.push(b);
  for (let b = 31; b < 80; b += 4) downs.push(b);
  const beats = beatsWithDownbeats(80, downs);
  const sections = [
    { label: 'A', start_beat: 0, end_beat: 16, repeat_of: null },
    { label: 'A′', start_beat: 16, end_beat: 47, repeat_of: 0 },
    { label: 'B', start_beat: 47, end_beat: 79, repeat_of: null },
  ];
  const ctx = setup({ beats, sections });
  // One hit per downbeat (four whole 4/4 bars), plus beat 4 of the last bar.
  put(ctx, [place(1, 0, 'c1s1'), place(1, 4, 'c1s2'), place(1, 8, 'c1s3'), place(1, 12, 'c1s4'), place(1, 15, 'c1s5')]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 1, mode: 'exact' });
  assert.deepEqual(summary(r.events), [
    '1@16:c1s1', '1@20:c1s2', '1@24:c1s3', '1@28:c1s4', // the source's beat 15 has no beat 4 in the 3/4 bar
    '1@31:c1s1', '1@35:c1s2', '1@39:c1s3', '1@43:c1s4', '1@46:c1s5',
  ]);
  const hits = r.events.filter((e) => e.syllable !== 'c1s5');
  assert.deepEqual(downbeatsOf(ctx, hits), [], 'every downbeat hit lands on a target downbeat');
  assert.equal(r.info.barAligned, true);
  assert.equal(r.info.periodBars, 4);
  assert.equal(r.info.passes, 2);
  assert.equal(r.info.shortBar, 1);
  assert.equal(r.info.dropped, 0);
  assert.match(r.warnings.join('\n'), /1 event from A fell past the end of a shorter bar in A′ and was dropped/);
  // A source with the 3/4 bar copied into all-4/4 bars keeps every event, bar for bar.
  const back = propagate({ ...ctx, clips: CLIPS, fromIndex: 1, toIndex: 2, mode: 'exact' });
  put(ctx, r.events);
  const again = propagate({ ...ctx, clips: CLIPS, fromIndex: 1, toIndex: 2, mode: 'exact' });
  assert.deepEqual(back.events, [], 'A′ was empty');
  assert.deepEqual(summary(again.events), ['1@47:c1s1', '1@51:c1s2', '1@55:c1s3', '1@59:c1s4', '1@63:c1s1', '1@67:c1s2', '1@71:c1s3', '1@75:c1s4', '1@78:c1s5']);
  assert.equal(again.info.shortBar, 0);
});

test('a source that ends part way through a bar loops as whole bars (partial bar kept, gap warned)', () => {
  // Reviewer probe 5 case 4: 18 beats = 4 bars + 2 beats, looped into 40 beats.
  const beats = makeBeats(120);
  const sections = [
    { label: 'A', start_beat: 0, end_beat: 18, repeat_of: null },
    { label: 'B', start_beat: 18, end_beat: 20, repeat_of: null },
    { label: 'A′', start_beat: 20, end_beat: 60, repeat_of: 0 },
    { label: 'C', start_beat: 60, end_beat: 119, repeat_of: null },
  ];
  const ctx = setup({ beats, sections });
  put(ctx, [0, 4, 8, 12, 16].map((b) => place(1, b, 'c1s1')));
  put(ctx, [place(1, 17, 'c1s2')]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact' });
  assert.deepEqual(summary(r.events), [
    '1@20:c1s1', '1@24:c1s1', '1@28:c1s1', '1@32:c1s1', '1@36:c1s1', '1@37:c1s2',
    '1@40:c1s1', '1@44:c1s1', '1@48:c1s1', '1@52:c1s1', '1@56:c1s1', '1@57:c1s2',
  ]);
  assert.deepEqual(downbeatsOf(ctx, r.events.filter((e) => e.syllable === 'c1s1')), [], 'second pass on the beat, not at 38, 42, …');
  assert.equal(r.info.periodBars, 5);
  assert.equal(r.info.period, 20);
  assert.match(r.warnings.join('\n'), /A ends 2 beats into its last bar: it repeats as 5 whole bars, leaving 2 beats empty before each repeat/);
  // Same length (no loop): an exact copy, partial bar and all, and no partial-bar warning.
  const sameLen = [
    { label: 'A', start_beat: 0, end_beat: 17, repeat_of: null },
    { label: 'B', start_beat: 17, end_beat: 32, repeat_of: null },
    { label: 'A′', start_beat: 32, end_beat: 49, repeat_of: 0 },
    { label: 'C', start_beat: 49, end_beat: 119, repeat_of: null },
  ];
  const ctx2 = setup({ beats, sections: sameLen });
  put(ctx2, [place(1, 0, 'c1s1'), place(1, 15, 'c1s2'), place(1, 16, 'c1s3')]);
  const q = propagate({ ...ctx2, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact' });
  assert.deepEqual(summary(q.events), ['1@32:c1s1', '1@47:c1s2', '1@48:c1s3']);
  assert.equal(q.info.passes, 1);
  assert.deepEqual(q.warnings, []);
});

test('Copy rhythm: a section that opens on R repeats the voice\'s previous syllable, not the pointer', () => {
  // Reviewer probe 5 case 3. A ends with c1s3; B opens with R (c1s3), then Space (c1s4).
  const beats = makeBeats(80);
  const sections = [
    { label: 'A', start_beat: 0, end_beat: 8, repeat_of: null },
    { label: 'B', start_beat: 8, end_beat: 16, repeat_of: null },
    { label: 'C', start_beat: 16, end_beat: 24, repeat_of: null },
    { label: 'D', start_beat: 24, end_beat: 40, repeat_of: null },
    { label: 'E', start_beat: 40, end_beat: 79, repeat_of: null },
  ];
  const ctx = setup({ beats, sections });
  put(ctx, [place(1, 6, 'c1s2'), place(1, 7, 'c1s3'), place(1, 8, 'c1s3'), place(1, 9, 'c1s4')]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 1, toIndex: 2, mode: 'rhythm', pointers: { c1: 5 } });
  assert.deepEqual(summary(r.events), ['1@16:c1s4', '1@17:c1s6'], 'R repeats B\'s last syllable (c1s4, kept before C); Space takes the pointer');
  assert.equal(r.pointers.c1, 6, 'the repeat did not advance the pointer');
  // Looped: each pass replays R Space, and the R repeats the previous pass's last copy.
  const loop = propagate({ ...ctx, clips: CLIPS, fromIndex: 1, toIndex: 3, mode: 'rhythm', pointers: { c1: 5 } });
  assert.deepEqual(summary(loop.events), ['1@24:c1s4', '1@25:c1s6', '1@32:c1s6', '1@33:c1s7']);
  assert.equal(loop.pointers.c1, 7);
  // Nothing in the voice before the target: R takes the pointer syllable without advancing
  // (loop.repeat with no lastUsed), so R Space places it twice.
  const back = propagate({ ...ctx, clips: CLIPS, fromIndex: 1, toIndex: 0, mode: 'rhythm', pointers: { c1: 5 } });
  assert.deepEqual(summary(back.events), ['1@0:c1s6', '1@1:c1s6']);
  assert.equal(back.pointers.c1, 6);
  // Copy exactly is unaffected by any of this.
  const exact = propagate({ ...ctx, clips: CLIPS, fromIndex: 1, toIndex: 2, mode: 'exact', pointers: { c1: 5 } });
  assert.deepEqual(summary(exact.events), ['1@16:c1s3', '1@17:c1s4']);
});

test('no downbeat flags: alignment falls back to the section starts (the contract rule)', () => {
  const beats = makeBeats(120, { downbeats: false });
  const sections = [{ label: 'A', start_beat: 0, end_beat: 30, repeat_of: null }, { label: 'A′', start_beat: 30, end_beat: 60, repeat_of: 0 }];
  const ctx = setup({ beats, sections });
  put(ctx, [place(1, 1, 'c1s1'), place(1, 29, 'c1s2')]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 1, mode: 'exact' });
  assert.deepEqual(summary(r.events), ['1@31:c1s1', '1@59:c1s2']);
});

test('copies are re-pitched downstream from the new section\'s own chords', () => {
  const ctx = setup();
  put(ctx, [place(1, 0, 'c1s1'), place(1, 4, 'c1s1')]); // Dm bar, then Bb bar
  // The target starts on bar 10, a C major bar, then bar 11 is A major.
  const sections = [
    { label: 'A', start_beat: 0, end_beat: 32, repeat_of: null },
    { label: 'B', start_beat: 32, end_beat: 40, repeat_of: null },
    { label: 'C', start_beat: 40, end_beat: 72, repeat_of: null },
    { label: 'D', start_beat: 72, end_beat: 199, repeat_of: null },
  ];
  const song = { ...ctx.song, sections };
  const r = propagate({ project: ctx.project, song, grid: ctx.grid, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact' });
  assert.deepEqual(summary(r.events), ['1@40:c1s1', '1@44:c1s1']);
  applyPropagation(ctx.project, song, { toIndex: 2, events: r.events });
  const plan = buildRenderPlan({ project: ctx.project, song, clips: CLIPS, grid: ctx.grid });
  const at = (pos) => plan.find((e) => e.pos === pos).pitch.targetMidi;
  assert.equal(at(0), 45, 'Dm: A2');
  assert.equal(at(4), 46, 'Bb: Bb2');
  assert.equal(at(40), 48, 'C major: C3 (1.76 up) beats G2 (3.24 down)');
  assert.notEqual(at(40), at(0), 'same syllable, new chord, new target');
  assert.equal(at(44), 45, 'A major: A2');
});

test('unloaded clip, empty source, bad indices and modes', () => {
  const ctx = setup();
  put(ctx, [place(1, 0, 'c7s2'), place(1, 1, 'c1s1')]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'rhythm', pointers: { c1: 0 } });
  assert.deepEqual(summary(r.events), ['1@64:c7s2', '1@65:c1s1']);
  assert.match(r.warnings.join(), /Clip c7 is not loaded/);
  const empty = propagate({ ...ctx, clips: CLIPS, fromIndex: 1, toIndex: 2, mode: 'exact' });
  assert.deepEqual(empty.events, []);
  assert.match(empty.warnings[0], /B has nothing to copy/);
  const v9 = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact', voices: 9 });
  assert.match(v9.warnings[0], /nothing on voice 9/);
  assert.deepEqual(propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 42, mode: 'exact' }).events, []);
  assert.throws(() => propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'linked' }), /Unknown propagation mode/);
});

test('helpers: inSection is half-open and does not clamp; eventsInSection filters voices', () => {
  const s = { start_beat: 32, end_beat: 64 };
  assert.ok(inSection(32, s));
  assert.ok(!inSection(64, s));
  assert.ok(!inSection(-1, { start_beat: 0, end_beat: 32 }));
  const ctx = setup();
  put(ctx, [place(1, 32, 'c1s1'), place(2, 40, 'c1s1'), place(1, 64, 'c1s1')]);
  assert.equal(eventsInSection(ctx.project, s).length, 2);
  assert.equal(eventsInSection(ctx.project, s, 2).length, 1);
});

test('Copy rhythm: an R pressed on another voice is still a repeat (repeats are per clip, like the loop)', () => {
  // Acceptance verify-M6 v1: in C, v1 c1s1@47, key 2, v2 c1s2@48, key 1, R (v1 c1s2@49), Space (v1 c1s3@50).
  const beats = makeBeats(200);
  const sections = [
    { label: 'C', start_beat: 47, end_beat: 51, repeat_of: null },
    { label: 'C′', start_beat: 115, end_beat: 119, repeat_of: 0 },
  ];
  const ctx = setup({ beats, sections });
  put(ctx, [place(1, 47, 'c1s1'), place(2, 48, 'c1s2'), place(1, 49, 'c1s2'), place(1, 50, 'c1s3')]);
  const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 1, mode: 'rhythm', pointers: { c1: 3 } });
  assert.deepEqual(summary(r.events), ['1@115:c1s4', '2@116:c1s5', '1@117:c1s5', '1@118:c1s6']);
  assert.equal(r.pointers.c1, 6);
  // Copying one voice still reads the repeat from the whole source.
  const v1 = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 1, mode: 'rhythm', voices: 1, pointers: { c1: 3 } });
  assert.deepEqual(summary(v1.events), ['1@115:c1s4', '1@117:c1s4', '1@118:c1s5']);
});

test('holds copy with their events (Copy exactly and Copy rhythm)', () => {
  const ctx = setup();
  put(ctx, [{ ...place(1, 0, 'c1s1'), hold: 3 }, place(1, 4, 'c1s2')]);
  for (const mode of ['exact', 'rhythm']) {
    const r = propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode, pointers: { c1: 0 } });
    assert.equal(r.events[0].pos, 64);
    assert.equal(r.events[0].hold, 3, mode);
    assert.equal(r.events[1].hold, undefined);
  }
});

test('pickups: where a voice lands does not depend on which voices are copied (review nit)', () => {
  // A = [0, 19) with a 3-beat pickup; A′ = [63, 95) opens on a downbeat.
  // Voice 1 has a pickup event, voice 2 only on-bar events.
  const beats = makeBeats(120, { pickup: 3 });
  const sections = [
    { label: 'A', start_beat: 0, end_beat: 19, repeat_of: null },
    { label: 'B', start_beat: 19, end_beat: 63, repeat_of: null },
    { label: 'A′', start_beat: 63, end_beat: 95, repeat_of: 0 },
  ];
  const ctx = setup({ beats, sections });
  put(ctx, [place(1, 0, 'c1s1'), place(1, 3, 'c1s2'), place(2, 3, 'c1s3'), place(2, 4, 'c1s4')]);
  const run = (voices) => summary(propagate({ ...ctx, clips: CLIPS, fromIndex: 0, toIndex: 2, mode: 'exact', voices }).events).filter((s) => +s.split('@')[1].split(':')[0] < 82);
  const all = run('all');
  assert.deepEqual(all.filter((s) => s.startsWith('2@')), ['2@66:c1s3', '2@67:c1s4']);
  assert.deepEqual(run(2), ['2@66:c1s3', '2@67:c1s4'], 'voice 2 alone lands where it does with every voice');
  assert.deepEqual(run(1), all.filter((s) => s.startsWith('1@')));
});
