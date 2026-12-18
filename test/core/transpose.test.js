// Per-syllable semitone ticks (owner decision 2026-12-18): the clip
// syllable's default `transpose_st`, the place event's own `transpose_st`,
// and how they reach the pitch target, the render plan, the fit job key,
// the warnings, propagation, the loop's undo and the clip json.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BeatGrid } from '../../src/core/grid.js';
import {
  createProject, putEvent, normalizeEvent, normalizeEvents, parseProject, serializeProject, validateProject,
  remapEvent, transposeSt, TRANSPOSE_MAX_ST,
} from '../../src/core/project.js';
import { pitchTarget, pitchTargetIn, PitchContext, ticksOf } from '../../src/core/pitchTarget.js';
import { buildRenderPlan } from '../../src/core/renderPlan.js';
import { planWarnings, shiftLimitWarning, SHIFT_LIMIT_SEMITONES } from '../../src/core/warnings.js';
import { propagate } from '../../src/core/propagate.js';
import { PlacementLoop } from '../../src/core/loop.js';
import { buildClip, validateClip, syllableTranspose } from '../../src/speech/clip.js';
import { fitJobFor } from '../../src/audio/renderer.js';
import { fitJobKey } from '../../src/engine/rubberband.js';
import { hzToMidi } from '../../src/core/music.js';

const beats = Array.from({ length: 65 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 }));
const grid = new BeatGrid(beats);
const song = {
  beats, tuning_cents: 0,
  sections: [{ label: 'A', start_beat: 0, end_beat: 16, repeat_of: null }, { label: 'A′', start_beat: 16, end_beat: 32, repeat_of: 0 }],
  chords: [{ start_beat: 0, end_beat: 64, root: 'C', quality: 'maj' }],
  key: { tonic: 'C', scale: 'major' },
  key_regions: [{ start_beat: 0, end_beat: 64, tonic: 'C', scale: 'major' }],
  melody: [{ start_beat: 0, end_beat: 64, midi: 64, confidence: 1 }],
};
const syl = (i, extra = {}) => ({
  id: `c1s${i + 1}`, label: `s${i + 1}`, word: i, phrase: 0, kind: 'word',
  start: i * 0.3, end: i * 0.3 + 0.25, anchor: i * 0.3 + 0.04, f0_hz: 220, f0_confident: true, f0_manual: false, voiced: 0.8, ...extra,
});
const clipWith = (extra = {}) => ({ version: 1, id: 'c1', sample_rate: 44100, syllables: [syl(0, extra), syl(1), syl(2, { f0_hz: null, voiced: 0 })] });

test('transposeSt: integers within ±24; fractions round, out of range clamps, junk is 0', () => {
  assert.equal(TRANSPOSE_MAX_ST, 24);
  assert.equal(transposeSt(2), 2);
  assert.equal(transposeSt(-1), -1);
  assert.equal(transposeSt('3'), 3);
  assert.equal(transposeSt(1.6), 2);
  assert.equal(transposeSt(-0.2), 0);
  assert.ok(Object.is(transposeSt(-0.2), 0), 'no -0');
  assert.equal(transposeSt(99), 24);
  assert.equal(transposeSt(-99), -24);
  for (const v of [null, undefined, '', 'x', NaN, Infinity, {}, []]) assert.equal(transposeSt(v), 0, String(v));
});

test('transposeSt: a half rounds away from zero, so up and down mirror each other (review nit)', () => {
  for (const [v, want] of [[0.5, 1], [-0.5, -1], [1.5, 2], [-1.5, -2], [2.5, 3], [-2.5, -3], ['-1.5', -2], [23.5, 24], [-24.5, -24]]) {
    assert.equal(transposeSt(v), want, String(v));
    assert.equal(transposeSt(v), -transposeSt(typeof v === 'string' ? String(-Number(v)) : -v), `mirror of ${v}`);
  }
});

test('normalizeEvent keeps a placement tick (stored only when non-zero); rests never carry one', () => {
  assert.deepEqual(normalizeEvent({ type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: 2 }),
    { type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: 2 });
  assert.equal('transpose_st' in normalizeEvent({ type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: 0 }), false);
  assert.equal(normalizeEvent({ type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: 'junk' }).syllable, 'c1s1', 'an invalid tick drops the field, not the event');
  assert.equal(normalizeEvent({ type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: 40 }).transpose_st, 24);
  assert.equal('transpose_st' in normalizeEvent({ type: 'rest', voice: 1, pos: 0, transpose_st: 3 }), false);
});

test('project.json round trip: ticks survive save/load; an old file without them is unchanged', () => {
  const p = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  putEvent(p, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: -1 });
  putEvent(p, { type: 'place', voice: 1, pos: 1, syllable: 'c1s2', hold: 1, transpose_st: 3 });
  putEvent(p, { type: 'place', voice: 1, pos: 3, syllable: 'c1s1' });
  const back = parseProject(serializeProject(p));
  assert.deepEqual(back.events, p.events);
  assert.equal(back.events[0].transpose_st, -1);
  assert.equal(back.events[1].transpose_st, 3);
  assert.equal('transpose_st' in back.events[2], false);
  // An old file (no field anywhere) serializes back exactly as it was.
  const old = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  putEvent(old, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
  const text = serializeProject(old);
  assert.equal(serializeProject(parseProject(text)), text);
  assert.ok(!text.includes('transpose_st'));
});

test('validateProject warns on a bad tick and on a tick on a rest', () => {
  const r = validateProject({ version: 1, events: [
    { type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: 1.5 },
    { type: 'rest', voice: 1, pos: 1, hard: false, transpose_st: 1 },
    { type: 'place', voice: 1, pos: 2, syllable: 'c1s1', transpose_st: 2 },
  ] });
  assert.equal(r.ok, true);
  assert.equal(r.warnings.filter((w) => w.includes('transpose_st')).length, 2, r.warnings.join('\n'));
});

test('remapEvent keeps the placement tick through a grid remap', () => {
  const e = remapEvent({ type: 'place', voice: 1, pos: 2, syllable: 'c1s1', transpose_st: 2, hold: 1 }, (p) => p * 2);
  assert.equal(e.pos, 4);
  assert.equal(e.transpose_st, 2);
  assert.equal(e.hold, 2);
});

test('loop.applyEdit records an in-place tick as one undoable step', () => {
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  putEvent(project, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
  const loop = new PlacementLoop({ project, clips: [clipWith()], grid, sections: song.sections });
  const ch = loop.applyEdit('transpose', (p) => { p.events[0].transpose_st = 1; });
  assert.equal(ch.added.length, 1, 'the diff sees the tick');
  assert.equal(ch.added[0].transpose_st, 1);
  assert.equal(project.events[0].transpose_st, 1);
  loop.undo();
  assert.equal('transpose_st' in project.events[0], false);
  loop.redo();
  assert.equal(project.events[0].transpose_st, 1);
});

test('pitchTargetIn: ticks add on top of every mode (Chord, Key-snap, Melody, Natural, Manual)', () => {
  const ctx = new PitchContext({ song });
  const s0 = syl(0);
  const sTick = syl(0, { transpose_st: 2 });
  for (const mode of ['chord', 'keysnap', 'melody', 'natural', 'manual']) {
    const manual = { semitones: 3, cents: 0 };
    const base = pitchTargetIn(ctx, { mode, syllable: s0, pos: 1, manual });
    const syllableOnly = pitchTargetIn(ctx, { mode, syllable: sTick, pos: 1, manual });
    const both = pitchTargetIn(ctx, { mode, syllable: sTick, pos: 1, manual, transpose: -3 });
    assert.equal(base.transposeSt, 0, mode);
    assert.ok(Math.abs(syllableOnly.shift - (base.shift + 2)) < 1e-9, `${mode}: syllable +2`);
    assert.ok(Math.abs(syllableOnly.targetMidi - (base.targetMidi + 2)) < 1e-9, `${mode}: target moves too`);
    assert.ok(Math.abs(both.shift - (base.shift - 1)) < 1e-9, `${mode}: +2 and −3 add`);
    assert.equal(both.transposeSt, -1, mode);
    assert.ok(Math.abs(both.baseShift - base.shift) < 1e-9, `${mode}: baseShift is the mode's own`);
    assert.equal(both.usedMode, base.usedMode, mode);
  }
  // Natural: the shift is exactly the ticks.
  assert.equal(pitchTargetIn(ctx, { mode: 'natural', syllable: s0, pos: 1, transpose: 1 }).shift, 1);
  assert.equal(ticksOf(sTick, 1), 3);
});

test('pitchTargetIn: a syllable the modes skip takes its ticks alone (shift = ticks, no snap); with no ticks it stays skipped', () => {
  const ctx = new PitchContext({ song });
  for (const mode of ['chord', 'keysnap', 'melody', 'manual', 'natural']) {
    // Unvoiced: no f0, so no notes, but the engine still shifts by the ticks.
    const u = pitchTargetIn(ctx, { mode, syllable: syl(2, { f0_hz: null, voiced: 0, transpose_st: 2 }), pos: 1, transpose: 1, manual: { semitones: 7 } });
    assert.equal(u.skipped, false, mode);
    assert.equal(u.ticksOnly, true, mode);
    assert.equal(u.shift, 3, mode);
    assert.equal(u.baseShift, 0, mode);
    assert.equal(u.transposeSt, 3, mode);
    assert.equal(u.sourceMidi, null, mode);
    assert.equal(u.targetMidi, null, mode);
    assert.equal(u.reason, 'unvoiced', mode);
    // Voiced < 20% with a known f0 (233 Hz, off the C chord): ticks exactly, not snapped to a chord tone.
    const w = pitchTargetIn(ctx, { mode, syllable: syl(0, { f0_hz: 233, voiced: 0.19, transpose_st: 3 }), pos: 1, transpose: 2, manual: { semitones: 7 } });
    assert.equal(w.skipped, false, mode);
    assert.equal(w.shift, 5, mode);
    assert.ok(Math.abs(w.targetMidi - (hzToMidi(233) + 5)) < 1e-9, mode);
    assert.equal(w.reason, 'voiced<20%', mode);
    // No ticks: unchanged behaviour.
    const z = pitchTargetIn(ctx, { mode, syllable: syl(0, { f0_hz: 233, voiced: 0.19 }), pos: 1, manual: { semitones: 7 } });
    assert.equal(z.skipped, true, mode);
    assert.equal(z.shift, 0, mode);
    assert.equal(z.ticksOnly, false, mode);
  }
  // A ticked voiced syllable is not 'ticks only'.
  assert.equal(pitchTargetIn(ctx, { mode: 'chord', syllable: syl(0), pos: 1, transpose: 1 }).ticksOnly, false);
});

test('the review\'s "bitch" case (clip_c1_auto, voiced 0.193): +3 syllable and +2 placement reach the fit job; untouched it stays skipped', async (t) => {
  const fs = await import('node:fs');
  const fx = new URL('../../fixtures/clip_c1_auto.json', import.meta.url);
  if (!fs.existsSync(fx)) { t.skip('fixtures/ missing (npm run fixtures)'); return; }
  const clip =JSON.parse(fs.readFileSync(new URL('../../fixtures/clip_c1_auto.json', import.meta.url), 'utf8'));
  const i = clip.syllables.findIndex((x) => x.label === 'bitch');
  assert.ok(i >= 0 && clip.syllables[i].voiced < 0.2, 'fixture: bitch is voiced < 20%');
  const sid = clip.syllables[i].id;
  const project = createProject({ clipFiles: [`clip_${clip.id}.json`], clipIds: [clip.id] });
  putEvent(project, { type: 'place', voice: 1, pos: 0, syllable: sid, transpose_st: 2 });
  putEvent(project, { type: 'place', voice: 1, pos: 2, syllable: sid });
  const mono = new Float32Array(Math.ceil((clip.syllables.at(-1).end + 0.5) * clip.sample_rate));
  const plain = buildRenderPlan({ project, song, clips: [clip], grid });
  assert.equal(plain[1].pitch.skipped, true, 'no ticks: still skipped');
  assert.equal(fitJobFor(plain[1], mono, clip.sample_rate).semitones, 0);
  const keyBefore = fitJobKey(fitJobFor(plain[1], mono, clip.sample_rate));
  const ticked = structuredClone(clip);
  ticked.syllables[i].transpose_st = 3;
  const p = buildRenderPlan({ project, song, clips: [ticked], grid });
  assert.equal(p[0].pitch.skipped, false);
  assert.equal(p[0].pitch.shift, 5);
  assert.equal(fitJobFor(p[0], mono, clip.sample_rate).semitones, 5, 'the engine shifts it by 5');
  assert.equal(fitJobFor(p[1], mono, clip.sample_rate).semitones, 3, 'the default alone on the other placement');
  assert.notEqual(fitJobKey(fitJobFor(p[1], mono, clip.sample_rate)), keyBefore);
  assert.ok(!planWarnings(p)[0].some((x) => x.includes('not applied')));
  // Untouched again: back to the same key as before.
  assert.equal(fitJobKey(fitJobFor(buildRenderPlan({ project, song, clips: [clip], grid })[1], mono, clip.sample_rate)), keyBefore);
});

test('pitchTarget (the editor\'s next-placement preview) reads the syllable default and a transpose arg', () => {
  const r = pitchTarget({ mode: 'natural', syllable: syl(0, { transpose_st: -2 }), pos: 0, song, transpose: 0 });
  assert.equal(r.shift, -2);
  assert.ok(Math.abs(r.targetMidi - (hzToMidi(220) - 2)) < 1e-9);
});

function plan(project, clip) {
  return buildRenderPlan({ project, song, clips: [clip], grid });
}

test('buildRenderPlan: entry shift = target shift + syllable tick + placement tick', () => {
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  putEvent(project, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
  putEvent(project, { type: 'place', voice: 1, pos: 1, syllable: 'c1s1', transpose_st: 1 });
  putEvent(project, { type: 'place', voice: 1, pos: 2, syllable: 'c1s2', transpose_st: -2 });
  const plain = plan(project, clipWith());
  const ticked = plan(project, clipWith({ transpose_st: 2 }));
  assert.ok(Math.abs(plain[1].pitch.shift - (plain[0].pitch.shift + 1)) < 1e-9, 'placement +1');
  assert.ok(Math.abs(ticked[0].pitch.shift - (plain[0].pitch.shift + 2)) < 1e-9, 'syllable +2 on every placement');
  assert.ok(Math.abs(ticked[1].pitch.shift - (plain[0].pitch.shift + 3)) < 1e-9, 'both add');
  assert.equal(ticked[1].pitch.transposeSt, 3);
  assert.equal(ticked[2].pitch.transposeSt, -2, 'another syllable keeps only its placement tick');
  assert.ok(Math.abs(ticked[2].pitch.shift - plain[2].pitch.shift) < 1e-9);
});

test('fit job keys: a syllable tick changes only the keys of that syllable\'s placements', () => {
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  putEvent(project, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
  putEvent(project, { type: 'place', voice: 1, pos: 2, syllable: 'c1s2' });
  putEvent(project, { type: 'place', voice: 1, pos: 4, syllable: 'c1s1' });
  putEvent(project, { type: 'place', voice: 2, pos: 1, syllable: 'c1s2', transpose_st: 1 });
  const mono = new Float32Array(44100);
  const keys = (p) => p.map((e) => fitJobKey(fitJobFor(e, mono, 44100)));
  const a = keys(plan(project, clipWith()));
  const b = keys(plan(project, clipWith({ transpose_st: 1 })));
  const changed = a.map((k, i) => k !== b[i]);
  const bySyl = plan(project, clipWith()).map((e) => e.syllableId);
  assert.deepEqual(changed, bySyl.map((s) => s === 'c1s1'), 'only c1s1 placements refit');
  // Export re-renders from the same plan: its jobs carry the ticks too.
  const p1 = plan(project, clipWith({ transpose_st: 1 })), p0 = plan(project, clipWith());
  assert.ok(Math.abs(fitJobFor(p1[0], mono, 44100, 'export').semitones - (fitJobFor(p0[0], mono, 44100, 'export').semitones + 1)) < 1e-9, 'export job +1 st');
  // A placement tick changes that one entry only.
  const before = keys(plan(project, clipWith()));
  project.events[1].transpose_st = 2; // voice 2 @ 1 (events sorted by pos)
  const after = keys(plan(project, clipWith()));
  assert.deepEqual(before.map((k, i) => k !== after[i]), [false, true, false, false]);
});

test('warnings: a tick-driven big shift says so; past ±36 st gets the engine-range badge; ticks on an unvoiced syllable apply', () => {
  assert.equal(SHIFT_LIMIT_SEMITONES, 36);
  assert.equal(shiftLimitWarning(36), null);
  assert.match(shiftLimitWarning(-37), /±36 st/);
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  project.defaults.pitch_mode = 'manual';
  project.defaults.semitones = 30;
  putEvent(project, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: 10 });
  putEvent(project, { type: 'place', voice: 2, pos: 0, syllable: 'c1s3', transpose_st: 1 });
  const p = plan(project, clipWith());
  const w = planWarnings(p);
  assert.ok(w[0].some((x) => /^shift \+40 st \(ticks \+10\)$/.test(x)), w[0].join(' | '));
  assert.ok(w[0].some((x) => x.includes('±36 st')), w[0].join(' | '));
  const s = p.findIndex((e) => e.syllableId === 'c1s3');
  assert.equal(p[s].pitch.shift, 1);
  assert.ok(!w[s].some((x) => x.includes('not applied')), w[s].join(' | '));
});

test('propagate copies a placement tick in both modes', () => {
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  putEvent(project, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: 2 });
  putEvent(project, { type: 'place', voice: 1, pos: 1, syllable: 'c1s2' });
  for (const mode of ['exact', 'rhythm']) {
    const r = propagate({ project, song, grid, clips: [clipWith()], fromIndex: 0, toIndex: 1, mode, voices: 'all', pointers: { c1: 0 } });
    const first = r.events.find((e) => e.pos === 16);
    assert.equal(first.transpose_st, 2, mode);
    assert.equal('transpose_st' in r.events.find((e) => e.pos === 17), false, mode);
  }
});

test('clip json: buildClip keeps a syllable tick from its slice input; 0 is not written; validateClip warns on a bad one', () => {
  const clip = buildClip({
    id: 'c1', audio: 'c1.wav', sampleRate: 44100, duration: 2, transcript: 'one two',
    slices: [{ start: 0, end: 0.5, transpose_st: 2 }, { start: 0.5, end: 1, transpose_st: 0 }],
  });
  assert.equal(clip.syllables[0].transpose_st, 2);
  assert.equal('transpose_st' in clip.syllables[1], false);
  assert.equal(syllableTranspose(clip.syllables[0]), 2);
  assert.equal(syllableTranspose(clip.syllables[1]), 0);
  assert.equal(validateClip(clip).warnings.some((w) => w.includes('transpose_st')), false);
  // Round trip through JSON text.
  assert.deepEqual(JSON.parse(JSON.stringify(clip)).syllables[0].transpose_st, 2);
  const bad = structuredClone(clip);
  bad.syllables[0].transpose_st = 2.5;
  const v = validateClip(bad);
  assert.equal(v.ok, true, 'a bad tick warns, never blocks');
  assert.ok(v.warnings.some((w) => w.includes('transpose_st')), v.warnings.join('\n'));
});

test('normalizeEvents de-duplicates with ticks: the later event wins whole', () => {
  const ev = normalizeEvents([
    { type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: 1 },
    { type: 'place', voice: 1, pos: 0, syllable: 'c1s1', transpose_st: -1 },
  ]);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].transpose_st, -1);
});
