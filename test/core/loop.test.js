import test from 'node:test';
import assert from 'node:assert/strict';
import { PlacementLoop, STEP_MIN, STEP_MAX, normalizeEventList } from '../../src/core/loop.js';
import { LATTICE_MAX_DEN } from '../../src/core/positions.js';
import {
  createProject, findEvent, eventsInVoice, putEvent, serializeProject, parseProject, validateProject,
} from '../../src/core/project.js';
import { BeatGrid, canonicalPos } from '../../src/core/grid.js';
import { doubleTempo, replaceRegion } from '../../src/core/gridEdit.js';

// The spec's running example: "mother fucker son of a bitch", 8 syllables.
const LABELS = ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch'];
function exampleClip(id = 'c1', labels = LABELS) {
  return {
    version: 1, id, audio: `${id}.wav`,
    syllables: labels.map((label, i) => ({
      id: `${id}s${i + 1}`, label, word: i, phrase: 0, kind: 'word',
      start: i * 0.4, end: i * 0.4 + 0.3, anchor: i * 0.4 + 0.05, f0_hz: 120, voiced: 0.7,
    })),
  };
}

// Hyrule Castle runs about 79.4 bpm: a beat every 0.756 s, bars of 4.
function hyruleGrid(n = 340) {
  return new BeatGrid(Array.from({ length: n }, (_, i) => ({ t: 0.512 + i * 0.756, downbeat: i % 4 === 0 })));
}

function setup({ clips = [exampleClip()], session, defaults } = {}) {
  const project = createProject({ clipFiles: clips.map((c) => `clip_${c.id}.json`), clipIds: clips.map((c) => c.id) });
  if (defaults) Object.assign(project.defaults, defaults);
  const grid = hyruleGrid();
  const sections = [
    { label: 'A', start_beat: 0, end_beat: 32, repeat_of: null },
    { label: 'B', start_beat: 32, end_beat: 64, repeat_of: null },
    { label: 'A′', start_beat: 64, end_beat: 339, repeat_of: 0 },
  ];
  const opts = { project, clips, grid, sections };
  if (session !== undefined) opts.session = session;
  const loop = new PlacementLoop(opts);
  return { project, clips, grid, sections, loop };
}

const summary = (project) => project.events.map((e) => (e.type === 'rest'
  ? `${e.voice}@${e.pos}:${e.hard ? 'HARD' : 'rest'}`
  : `${e.voice}@${e.pos}:${e.syllable}`));

const press = (loop, n, fn = () => loop.placeNext()) => { for (let i = 0; i < n; i++) fn(); };

test('a new loop starts on the first beat with the pointer on the first syllable', () => {
  const { loop } = setup();
  assert.deepEqual(loop.state, {
    cursor: 0, step: 1, triplet: false, activeClip: 'c1', activeVoice: 1,
    pointers: { c1: 0 }, lastUsed: { c1: null }, clipVoices: { c1: 1 },
  });
  assert.equal(loop.effectiveStep, 1);
  assert.equal(loop.pointerSyllable().label, 'moth');
  assert.equal(loop.section.label, 'A');
});

test('spec: the example clip loops — Space ×10 wraps the pointer, events on beats 0..9', () => {
  const { loop, project } = setup();
  const changes = [];
  press(loop, 10, () => changes.push(loop.placeNext()));
  assert.deepEqual(summary(project), [
    '1@0:c1s1', '1@1:c1s2', '1@2:c1s3', '1@3:c1s4', '1@4:c1s5', '1@5:c1s6', '1@6:c1s7', '1@7:c1s8', '1@8:c1s1', '1@9:c1s2',
  ]);
  assert.deepEqual(project.events.map((e) => loop.syllable(e.syllable).label),
    ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch', 'moth', 'er']);
  assert.equal(loop.state.pointers.c1, 2);
  assert.equal(loop.pointerSyllable().label, 'fuck');
  assert.equal(loop.state.cursor, 10);
  assert.equal(loop.state.lastUsed.c1, 'c1s2');
  assert.deepEqual(changes.map((c) => c.wrapped), [false, false, false, false, false, false, false, true, false, false]);
  // Each placement auditions what it placed and reports it as added.
  assert.deepEqual(changes[0].audition, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
  assert.deepEqual(changes[0].added, [changes[0].audition]);
  assert.deepEqual(changes[0].removed, []);
  assert.ok(validateProject(project).ok);
});

test('spec: Repeat places the last-used syllable again and leaves the pointer', () => {
  const { loop, project } = setup();
  loop.placeNext(); // moth
  loop.repeat();
  loop.repeat();
  loop.placeNext(); // er
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1:c1s1', '1@2:c1s1', '1@3:c1s2']);
  assert.equal(loop.state.pointers.c1, 2);
  assert.equal(loop.state.lastUsed.c1, 'c1s2');
});

test('Repeat with nothing used yet places the pointer syllable without moving the pointer', () => {
  const { loop, project } = setup();
  const ch = loop.repeat();
  assert.deepEqual(summary(project), ['1@0:c1s1']);
  assert.equal(loop.state.pointers.c1, 0);
  assert.equal(loop.state.lastUsed.c1, 'c1s1');
  assert.match(ch.message, /Nothing to repeat/);
  assert.equal(loop.state.cursor, 1);
});

test('spec: a rest closes the slot of the placement before it', () => {
  const { loop, project } = setup();
  loop.placeNext();
  loop.hold();
  const ch = loop.rest();
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@2:rest']);
  assert.equal(ch.audition, null);
  assert.equal(loop.state.pointers.c1, 1, 'pointer unchanged by a rest');
  assert.equal(loop.state.cursor, 3);
  // The slot of the syllable at 0 ends at the next event in its voice: the rest.
  const voice = eventsInVoice(project, 1);
  assert.equal(voice[1].type, 'rest');
  assert.equal(voice[1].pos, 2);
});

test('Shift+X writes a hard rest', () => {
  const { loop, project } = setup();
  loop.rest({ hard: true });
  assert.deepEqual(project.events, [{ type: 'rest', voice: 1, pos: 0, hard: true }]);
});

test('spec: Hold advances with nothing placed and leaves the beat unassigned', () => {
  const { loop, project } = setup();
  loop.placeNext();
  const ch = loop.hold();
  loop.placeNext();
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@2:c1s2']);
  assert.equal(findEvent(project, 1, 1), null);
  // Hold wins (owner decision): no new event, but the held placement records it.
  assert.deepEqual(ch.added, [{ type: 'place', voice: 1, pos: 0, syllable: 'c1s1', hold: 2 }]);
  assert.deepEqual(ch.removed, [{ type: 'place', voice: 1, pos: 0, syllable: 'c1s1' }]);
  assert.equal(ch.audition, null);
  assert.equal(loop.state.pointers.c1, 2);
  // Hold is undoable: the cursor steps back.
  loop.undo(); // the second place
  loop.undo(); // the hold
  assert.equal(loop.state.cursor, 1);
});

test('spec: Skip moves the pointer on; the cursor stays and nothing is placed', () => {
  const { loop, project } = setup();
  loop.skip();
  assert.equal(loop.state.cursor, 0);
  assert.equal(project.events.length, 0);
  assert.equal(loop.pointerSyllable().label, 'er');
  loop.placeNext();
  assert.deepEqual(summary(project), ['1@0:c1s2']);
  loop.undo();
  loop.undo();
  assert.equal(loop.state.pointers.c1, 0, 'undoing skip restores the pointer');
  // Skipping past the last syllable wraps.
  press(loop, 8, () => loop.skip());
  assert.equal(loop.state.pointers.c1, 0);
});

test('spec: picking from the tray places that syllable; the pointer moves to the one after it', () => {
  const { loop, project } = setup();
  loop.pick('c1s5'); // son
  assert.deepEqual(summary(project), ['1@0:c1s5']);
  assert.equal(loop.pointerSyllable().label, 'of');
  assert.equal(loop.state.lastUsed.c1, 'c1s5');
  loop.placeNext();
  assert.deepEqual(summary(project), ['1@0:c1s5', '1@1:c1s6']);
  const ch = loop.pick('c1s8'); // bitch, the last: pointer wraps
  assert.equal(ch.wrapped, true);
  assert.equal(loop.state.pointers.c1, 0);
  loop.repeat();
  assert.deepEqual(summary(project).slice(-2), ['1@2:c1s8', '1@3:c1s8']);
  const bad = loop.pick('nope');
  assert.match(bad.message, /Unknown syllable/);
  assert.equal(project.events.length, 4);
});

test('spec: Undo after a replacement restores the replaced event', () => {
  const { loop, project } = setup();
  press(loop, 4); // moth er fuck er at 0..3
  loop.setCursor(1);
  const ch = loop.placeNext(); // son replaces er at 1
  assert.deepEqual(ch.removed, [{ type: 'place', voice: 1, pos: 1, syllable: 'c1s2' }]);
  assert.equal(findEvent(project, 1, 1).syllable, 'c1s5');
  assert.equal(project.events.length, 4, 'one event per voice and position');
  const u = loop.undo();
  assert.equal(findEvent(project, 1, 1).syllable, 'c1s2');
  assert.deepEqual(u.added, [{ type: 'place', voice: 1, pos: 1, syllable: 'c1s2' }]);
  assert.deepEqual(u.removed, [{ type: 'place', voice: 1, pos: 1, syllable: 'c1s5' }]);
  assert.equal(loop.state.cursor, 1);
  assert.equal(loop.state.pointers.c1, 4);
  assert.equal(loop.state.lastUsed.c1, 'c1s4');
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1:c1s2', '1@2:c1s3', '1@3:c1s4']);
});

test('replacing a hard rest or an overridden placement round-trips through undo and redo', () => {
  const { loop, project } = setup();
  loop.rest({ hard: true });
  loop.placeNext({ opposite: true });
  loop.setCursor(0);
  loop.placeNext();
  loop.placeNext();
  assert.deepEqual(summary(project), ['1@0:c1s2', '1@1:c1s3']);
  loop.undo();
  loop.undo();
  assert.deepEqual(project.events, [
    { type: 'rest', voice: 1, pos: 0, hard: true },
    { type: 'place', voice: 1, pos: 1, syllable: 'c1s1', override: { length_mode: 'overlap' } },
  ]);
  loop.redo();
  loop.redo();
  assert.deepEqual(summary(project), ['1@0:c1s2', '1@1:c1s3']);
  loop.undo();
  loop.undo();
  loop.undo();
  loop.undo();
  assert.deepEqual(project.events, []);
  assert.equal(loop.state.cursor, 0);
});

test('Undo restores cursor, pointers, lastUsed, active clip and active voice', () => {
  const { loop } = setup({ clips: [exampleClip('c1'), exampleClip('c2', ['yeah', 'uh', 'huh'])] });
  loop.placeNext();
  const afterFirst = loop.state;
  loop.placeNext();
  const mid = loop.state;
  loop.switchClip();
  loop.setVoice(5);
  loop.setCursor(17.5);
  loop.placeNext(); // c2s1 on voice 5 at 17.5
  loop.switchClip(); // back to c1, voice 1
  loop.undo();
  assert.deepEqual(loop.state, {
    ...mid, cursor: 17.5, activeClip: 'c2', activeVoice: 5, clipVoices: { c1: 1, c2: 5 },
  });
  loop.undo();
  assert.deepEqual(loop.state, afterFirst);
  loop.undo();
  assert.deepEqual(loop.state.cursor, 0);
  assert.equal(loop.undo().message, 'Nothing to undo');
  assert.equal(loop.redo().label, 'place');
  assert.equal(loop.state.cursor, 1);
});

test('redo re-applies, and a new action clears the redo stack', () => {
  const { loop, project } = setup();
  press(loop, 3);
  loop.undo();
  loop.undo();
  assert.equal(loop.canRedo, true);
  loop.redo();
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1:c1s2']);
  assert.equal(loop.state.cursor, 2);
  loop.rest();
  assert.equal(loop.canRedo, false);
  assert.equal(loop.redo().message, 'Nothing to redo');
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1:c1s2', '1@2:rest']);
});

test('step keys: [ halves, ] doubles, T toggles triplets', () => {
  const { loop } = setup();
  assert.equal(loop.halveStep(), 0.5);
  assert.equal(loop.halveStep(), 0.25);
  assert.equal(loop.doubleStep(), 0.5);
  assert.equal(loop.toggleTriplet(), true);
  assert.equal(loop.effectiveStep, 1 / 3);
  assert.equal(loop.toggleTriplet(), false);
  assert.equal(loop.setStep(2), 2);
  assert.equal(loop.setStep(-1), 2, 'a non-positive step is ignored');
  for (let i = 0; i < 30; i++) loop.halveStep();
  assert.equal(loop.state.step, STEP_MIN);
});

test('every step reachable with [ lands exactly, with and without triplets (review #8)', () => {
  assert.equal(STEP_MIN, 1 / 2048);
  assert.equal(STEP_MIN * (2 / 3), 1 / LATTICE_MAX_DEN, 'the finest triplet step is the finest exact lattice');
  const { loop } = setup();
  for (let step = 1; step >= STEP_MIN; step /= 2) {
    for (const triplet of [false, true]) {
      loop.setStep(step);
      if (loop.state.triplet !== triplet) loop.toggleTriplet();
      loop.setCursor(0);
      // Three triplet steps make two plain ones, so aim for beat 2 there.
      const target = triplet ? 2 : 1;
      const n = Math.round(target / loop.effectiveStep);
      for (let i = 0; i < n; i++) loop.hold();
      assert.equal(loop.state.cursor, target, `step ${step}${triplet ? ' triplet' : ''}: ${loop.state.cursor}`);
    }
  }
  loop.setStep(1 / 4096);
  assert.equal(loop.state.step, STEP_MIN, 'a finer step is clamped');
});

test('triplet placements land exactly on thirds and are found again', () => {
  const { loop, project } = setup();
  loop.toggleTriplet(); // effective 2/3
  press(loop, 4);
  assert.deepEqual(project.events.map((e) => e.pos), [0, canonicalPos(2 / 3), canonicalPos(4 / 3), 2]);
  assert.equal(findEvent(project, 1, 4 / 3).syllable, 'c1s3');
  loop.setCursor(4 / 3);
  loop.placeNext();
  assert.equal(project.events.length, 4, 'replaced, not duplicated');
});

test('the cursor does not drift over a whole song of triplet sixteenths', () => {
  const { loop } = setup();
  loop.setStep(1 / 8);
  loop.toggleTriplet(); // 1/12 beat
  for (let i = 0; i < 3960; i++) loop.hold();
  assert.equal(loop.state.cursor, 330);
});

test('spec: a fractional cursor from setCursor(1.75)', () => {
  const { loop, project } = setup();
  assert.equal(loop.setCursor(1.75), 1.75);
  loop.placeNext();
  assert.deepEqual(summary(project), ['1@1.75:c1s1']);
  assert.equal(loop.state.cursor, 2.75);
  loop.setStep(0.25);
  loop.placeNext();
  assert.equal(loop.state.cursor, 3);
  loop.setCursor(NaN);
  assert.equal(loop.state.cursor, 3, 'a bad cursor is ignored');
});

test('spec: with several clips each keeps its own pointer and Tab switches', () => {
  const { loop, project } = setup({ clips: [exampleClip('c1'), exampleClip('c2', ['yeah', 'uh', 'huh'])] });
  assert.deepEqual(loop.state.clipVoices, { c1: 1, c2: 2 }, 'each clip starts on its own voice');
  loop.placeNext();
  loop.placeNext();
  loop.switchClip();
  assert.equal(loop.state.activeClip, 'c2');
  assert.equal(loop.state.activeVoice, 2);
  loop.placeNext();
  loop.repeat();
  loop.switchClip(-1);
  assert.equal(loop.state.activeClip, 'c1');
  assert.equal(loop.state.activeVoice, 1);
  loop.placeNext();
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1:c1s2', '2@2:c2s1', '2@3:c2s1', '1@4:c1s3']);
  assert.deepEqual(loop.state.pointers, { c1: 3, c2: 1 });
  assert.deepEqual(loop.state.lastUsed, { c1: 'c1s3', c2: 'c2s1' });
  // Picking a syllable of the other clip moves that clip's pointer only.
  loop.pick('c2s2');
  assert.deepEqual(loop.state.pointers, { c1: 3, c2: 2 });
  assert.equal(loop.state.activeClip, 'c1');
  assert.equal(findEvent(project, 1, 5).syllable, 'c2s2', 'placed on the active voice');
});

test('spec: R after a tray pick from another clip repeats the picked syllable (review #9)', () => {
  const { loop, project, clips, grid, sections } = setup({ clips: [exampleClip('c1'), exampleClip('c2', ['yeah', 'uh', 'huh'])] });
  loop.placeNext(); // c1s1 at 0
  loop.pick('c2s3'); // at 1, from the other clip
  loop.repeat(); // at 2
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1:c2s3', '1@2:c2s3']);
  assert.deepEqual(loop.state.lastUsed, { c1: 'c2s3', c2: 'c2s3' });
  assert.deepEqual(loop.state.pointers, { c1: 1, c2: 0 }, 'the picked clip pointer wraps past huh');
  assert.equal(loop.state.activeClip, 'c1');
  // Space still takes the active clip's own pointer syllable.
  loop.placeNext();
  assert.equal(findEvent(project, 1, 3).syllable, 'c1s2');
  // Undo walks lastUsed back step by step.
  loop.undo();
  loop.undo();
  assert.deepEqual(loop.state.lastUsed, { c1: 'c2s3', c2: 'c2s3' });
  loop.undo();
  assert.deepEqual(loop.state.lastUsed, { c1: 'c1s1', c2: null });
  // A cross-clip repeat target survives a save and reload.
  loop.redo();
  const reopened = parseProject(serializeProject(project));
  const again = PlacementLoop.fromSession({ project: reopened, clips, grid, sections });
  assert.equal(again.state.lastUsed.c1, 'c2s3');
  again.repeat();
  assert.equal(findEvent(reopened, 1, 2).syllable, 'c2s3');
});

test('spec: number keys set the voice, recorded as the active clip voice', () => {
  const { loop, project } = setup({ clips: [exampleClip('c1'), exampleClip('c2', ['yeah'])] });
  loop.placeNext();
  loop.setVoice(3);
  loop.setCursor(0);
  loop.placeNext();
  assert.deepEqual(summary(project), ['1@0:c1s1', '3@0:c1s2'], 'two voices may share a position');
  loop.switchClip();
  assert.equal(loop.state.activeVoice, 2);
  loop.switchClip();
  assert.equal(loop.state.activeVoice, 3, 'the clip remembers voice 3');
  assert.match(loop.setVoice(0).message, /does not exist/);
  assert.equal(loop.state.activeVoice, 3);
  assert.match(setup().loop.switchClip().message, /Only one clip/);
});

test('spec: Shift places with the opposite length mode', () => {
  const { loop, project } = setup();
  loop.placeNext({ opposite: true });
  loop.repeat({ opposite: true });
  loop.pick('c1s3', { opposite: true });
  loop.placeNext();
  assert.deepEqual(project.events.map((e) => e.override?.length_mode ?? null), ['overlap', 'overlap', 'overlap', null]);
  const o = setup({ defaults: { length_mode: 'overlap' } });
  o.loop.placeNext({ opposite: true });
  assert.deepEqual(o.project.events[0].override, { length_mode: 'natural' });
});

test('spec: Ctrl+Shift+X writes a hard rest on every voice at the cursor', () => {
  const { loop, project } = setup();
  loop.placeNext(); // voice 1 @0
  loop.setVoice(2);
  loop.placeNext(); // voice 2 @1
  loop.setCursor(1);
  loop.setVoice(4);
  const ch = loop.fullStop();
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1:HARD', '2@1:HARD', '4@1:HARD']);
  assert.deepEqual(ch.removed, [{ type: 'place', voice: 2, pos: 1, syllable: 'c1s2' }]);
  assert.match(ch.message, /3 voices/);
  assert.equal(loop.state.cursor, 2);
  loop.undo();
  assert.deepEqual(summary(project), ['1@0:c1s1', '2@1:c1s2']);
  assert.equal(loop.state.cursor, 1);
});

test('placing with no syllables is refused without a history entry', () => {
  const { loop, project } = setup({ clips: [] });
  for (const ch of [loop.placeNext(), loop.repeat(), loop.skip()]) {
    assert.equal(ch.message, 'No syllables loaded');
    assert.deepEqual(ch.added, []);
  }
  assert.equal(project.events.length, 0);
  assert.equal(loop.canUndo, false);
  assert.equal(loop.pointerSyllable(), null);
  // A rest needs no syllable.
  loop.rest();
  assert.equal(project.events.length, 1);
});

test('state is a copy', () => {
  const { loop } = setup();
  const s = loop.state;
  s.pointers.c1 = 5;
  s.cursor = 99;
  s.clipVoices.c1 = 7;
  assert.equal(loop.state.pointers.c1, 0);
  assert.equal(loop.state.cursor, 0);
  assert.equal(loop.state.clipVoices.c1, 1);
});

test('applyEdit records a drag as one undoable step', () => {
  const { loop, project } = setup();
  press(loop, 3);
  const ch = loop.applyEdit('drag', (p) => {
    const e = p.events.find((x) => x.pos === 1);
    p.events.splice(p.events.indexOf(e), 1);
    putEvent(p, { ...e, pos: 1.5 });
  });
  assert.deepEqual(ch.removed, [{ type: 'place', voice: 1, pos: 1, syllable: 'c1s2' }]);
  assert.deepEqual(ch.added, [{ type: 'place', voice: 1, pos: 1.5, syllable: 'c1s2' }]);
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1.5:c1s2', '1@2:c1s3']);
  loop.setCursor(20); // navigation after the edit
  loop.undo();
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1:c1s2', '1@2:c1s3']);
  assert.equal(loop.state.cursor, 20, 'undoing an edit leaves the cursor alone');
  loop.redo();
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1.5:c1s2', '1@2:c1s3']);
});

test('applyEdit: an in-place drag onto an occupied position replaces it, in either direction (review #5)', () => {
  // Forward: the dragged event comes first in the array and used to lose.
  const fwd = setup();
  press(fwd.loop, 3);
  const ch = fwd.loop.applyEdit('drag', (p) => { p.events[0].pos = 1; });
  assert.deepEqual(summary(fwd.project), ['1@1:c1s1', '1@2:c1s3']);
  assert.deepEqual(ch.added, [{ type: 'place', voice: 1, pos: 1, syllable: 'c1s1' }]);
  assert.deepEqual(ch.removed, [
    { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' },
    { type: 'place', voice: 1, pos: 1, syllable: 'c1s2' },
  ]);
  fwd.loop.undo();
  assert.deepEqual(summary(fwd.project), ['1@0:c1s1', '1@1:c1s2', '1@2:c1s3'], 'undo restores both');
  fwd.loop.redo();
  assert.deepEqual(summary(fwd.project), ['1@1:c1s1', '1@2:c1s3']);
  // Backward.
  const back = setup();
  press(back.loop, 3);
  back.loop.applyEdit('drag', (p) => { p.events[2].pos = 1; });
  assert.deepEqual(summary(back.project), ['1@0:c1s1', '1@1:c1s3']);
  // A nudge by less than POS_EPSILON onto a neighbour is still the same position.
  const near = setup();
  press(near.loop, 2);
  near.loop.applyEdit('nudge', (p) => { p.events[0].pos = 1 - 4e-7; });
  assert.deepEqual(near.project.events.map((e) => e.syllable), ['c1s1']);
  // Swapping two placements in place keeps both.
  const swap = setup();
  press(swap.loop, 2);
  swap.loop.applyEdit('swap', (p) => { p.events[0].pos = 1; p.events[1].pos = 0; });
  assert.deepEqual(summary(swap.project), ['1@0:c1s2', '1@1:c1s1']);
  assert.ok(validateProject(swap.project).ok);
});

test('applyEdit drops invalid events and says so; the project stays sorted and searchable', () => {
  const { loop, project } = setup();
  press(loop, 3);
  const ch = loop.applyEdit('bad edit', (p) => {
    p.events.push({ type: 'place', voice: 1, pos: NaN, syllable: 'c1s5' });
    p.events.push({ type: 'rest', voice: 0, pos: 4 });
    p.events.push({ type: 'place', voice: 2, pos: 'x', syllable: 'c1s5' });
    p.events.push({ type: 'place', voice: 2, pos: 0.5 });
    p.events.push(null);
    p.events.push({ type: 'rest', voice: 3, pos: 5 }); // valid, gains hard: false
  });
  assert.equal(ch.message, '5 invalid events dropped');
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@1:c1s2', '1@2:c1s3', '3@5:rest']);
  assert.deepEqual(project.events[3], { type: 'rest', voice: 3, pos: 5, hard: false });
  assert.deepEqual(validateProject(project).warnings, []);
  loop.setCursor(1.5);
  loop.placeNext();
  assert.equal(findEvent(project, 1, 1.5).syllable, 'c1s4');
});

test('opening a hand-edited project repairs its event list (sorted, unique, finite)', () => {
  const clips = [exampleClip('c1')];
  const project = parseProject({
    version: 1,
    events: [
      { type: 'place', voice: 1, pos: 2, syllable: 'c1s3' },
      { type: 'place', voice: 1, pos: 'x', syllable: 'c1s9' },
      { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' },
      { type: 'place', voice: 1, pos: 0, syllable: 'c1s2' },
    ],
  });
  const eventsRef = project.events;
  const loop = new PlacementLoop({ project, clips, grid: hyruleGrid() });
  assert.equal(project.events, eventsRef);
  assert.deepEqual(summary(project), ['1@0:c1s2', '1@2:c1s3']);
  // parseProject already merged the pair at 0 and dropped the non-numeric position.
  assert.deepEqual(loop.repairs, []);
  loop.setCursor(1);
  loop.placeNext();
  assert.deepEqual(summary(project), ['1@0:c1s2', '1@1:c1s1', '1@2:c1s3']);
  assert.deepEqual(new PlacementLoop({ project: createProject(), clips }).repairs, []);
  // A project object built by hand (no parseProject) is merged and sorted too.
  const raw = createProject({ clipIds: ['c1'] });
  raw.events.push(
    { type: 'place', voice: 1, pos: 3, syllable: 'c1s3' },
    { type: 'place', voice: 1, pos: 1, syllable: 'c1s1' },
    { type: 'place', voice: 1, pos: 1, syllable: 'c1s2' },
  );
  const l2 = new PlacementLoop({ project: raw, clips });
  assert.deepEqual(summary(raw), ['1@1:c1s2', '1@3:c1s3']);
  assert.deepEqual(l2.repairs, ['1 event sharing a voice and position merged']);
});

test('normalizeEventList: O(n log n), later wins, priority wins over order', () => {
  const r = normalizeEventList([
    { type: 'place', voice: 1, pos: 1, syllable: 'a' },
    { type: 'place', voice: 1, pos: 1, syllable: 'b' },
    { type: 'rest', voice: 2, pos: 0 },
  ]);
  assert.deepEqual(r.events.map((e) => e.syllable ?? 'rest'), ['rest', 'b']);
  assert.equal(r.merged, 1);
  const pr = normalizeEventList([
    { type: 'place', voice: 1, pos: 1, syllable: 'a' },
    { type: 'place', voice: 1, pos: 1, syllable: 'b' },
  ], [1, 0]);
  assert.equal(pr.events[0].syllable, 'a');
  // 20 000 events with duplicates: project.js normalizeEvents took ~215 ms.
  const big = [];
  for (let i = 0; i < 20000; i++) big.push({ type: 'place', voice: 1 + (i % 4), pos: (i * 7919) % 15000 / 4, syllable: 'c1s1' });
  const t = performance.now();
  const out = normalizeEventList(big);
  const ms = performance.now() - t;
  assert.ok(ms < 100, `${ms.toFixed(1)} ms`);
  for (let i = 1; i < out.events.length; i++) {
    const a = out.events[i - 1], b = out.events[i];
    assert.ok(a.pos < b.pos || (a.pos === b.pos && a.voice < b.voice));
  }
});

test('applyEdit catches in-place mutation (override, swap) and unsorted pushes', () => {
  const { loop, project } = setup();
  press(loop, 2);
  const eventsRef = project.events;
  loop.applyEdit('override', (p) => {
    p.events[0].override = { pitch_mode: 'manual', semitones: 5 };
    p.events[1].syllable = 'c1s8';
  });
  loop.applyEdit('add', (p) => {
    p.events.push({ type: 'rest', voice: 1, pos: 0.5, hard: false });
  });
  assert.equal(project.events, eventsRef, 'the events array keeps its identity');
  assert.deepEqual(summary(project), ['1@0:c1s1', '1@0.5:rest', '1@1:c1s8']);
  assert.deepEqual(project.events[0].override, { pitch_mode: 'manual', semitones: 5 });
  loop.undo();
  loop.undo();
  assert.deepEqual(project.events, [
    { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' },
    { type: 'place', voice: 1, pos: 1, syllable: 'c1s2' },
  ]);
  // Redoing the placement that the override edit later changed puts back the
  // placement as it was first written, not the mutated object.
  loop.undo();
  loop.redo();
  assert.deepEqual(project.events[1], { type: 'place', voice: 1, pos: 1, syllable: 'c1s2' });
});

test('applyEdit: a throwing edit restores everything; a no-op records nothing', () => {
  const { loop, project } = setup();
  press(loop, 2);
  const before = JSON.stringify(project.events);
  const history = loop.history.length;
  assert.throws(() => loop.applyEdit('bad', (p, l) => {
    p.events.length = 0;
    l.setPointer('c1', 5);
    throw new Error('boom');
  }), /boom/);
  assert.equal(JSON.stringify(project.events), before);
  assert.equal(loop.state.pointers.c1, 2);
  assert.equal(loop.history.length, history);
  const ch = loop.applyEdit('nothing', () => {});
  assert.deepEqual(ch.added, []);
  assert.equal(loop.history.length, history);
});

test('applyEdit can move pointers (propagation) and run undo hooks (grid edits)', () => {
  const { loop } = setup();
  let beatsVersion = 1;
  loop.applyEdit('propagate', (p, l) => { l.setPointer('c1', 6); beatsVersion = 2; }, {
    undo: () => { beatsVersion = 1; },
    redo: () => { beatsVersion = 2; },
  });
  assert.equal(loop.state.pointers.c1, 6);
  loop.undo();
  assert.equal(loop.state.pointers.c1, 0);
  assert.equal(beatsVersion, 1);
  loop.redo();
  assert.equal(loop.state.pointers.c1, 6);
  assert.equal(beatsVersion, 2);
});

test('spec: placements follow a grid correction (double tempo) and undo restores them', () => {
  const { loop, project, grid } = setup();
  press(loop, 4);
  loop.setCursor(2.5);
  const oldTimes = project.events.map((e) => grid.timeAt(e.pos));
  const r = doubleTempo(grid.beats);
  const newGrid = new BeatGrid(r.beats);
  loop.remapPositions('double tempo', r.mapPos, { undo: () => loop.setGrid(grid), redo: () => loop.setGrid(newGrid) });
  loop.setGrid(newGrid);
  assert.deepEqual(project.events.map((e) => e.pos), [0, 2, 4, 6]);
  project.events.forEach((e, i) => assert.ok(Math.abs(newGrid.timeAt(e.pos) - oldTimes[i]) < 1e-9));
  assert.equal(loop.state.cursor, 5);
  loop.undo();
  assert.deepEqual(project.events.map((e) => e.pos), [0, 1, 2, 3]);
  assert.equal(loop.state.cursor, 2.5);
  assert.equal(loop.grid, grid);
});

test('a re-indexing tap correction keeps placements outside the region at their time', () => {
  const { loop, project, grid } = setup();
  for (const pos of [2, 9, 12, 20, 30]) { loop.setCursor(pos); loop.placeNext(); }
  const taps = [];
  for (let t = grid.timeAt(8); t <= grid.timeAt(16) + 1e-9; t += 0.6) taps.push(t);
  const r = replaceRegion(grid.beats, grid.timeAt(8) - 0.01, grid.timeAt(16) + 0.01, taps);
  assert.equal(r.mode, 'reindex');
  const newGrid = new BeatGrid(r.beats);
  const before = project.events.map((e) => grid.timeAt(e.pos));
  loop.remapPositions('tap region', r.mapPos);
  const after = project.events.map((e) => newGrid.timeAt(e.pos));
  for (const i of [0, 3, 4]) assert.ok(Math.abs(after[i] - before[i]) < 1e-9, `event ${i}`);
});

test('session: saved with the project and restored by fromSession', () => {
  const { loop, project, clips, grid, sections } = setup({ clips: [exampleClip('c1'), exampleClip('c2', ['yeah', 'uh'])] });
  press(loop, 3);
  loop.switchClip();
  loop.setVoice(4);
  loop.placeNext();
  loop.toggleTriplet();
  loop.setStep(0.5);
  loop.setCursor(7.25);
  assert.deepEqual(project.session, loop.toSession(), 'the project carries the live session');
  assert.deepEqual(Object.keys(loop.toSession()).sort(),
    ['active_clip', 'active_voice', 'clip_voices', 'cursor', 'last_used', 'pointers', 'step', 'triplet']);

  const reopened = parseProject(serializeProject(project));
  const again = PlacementLoop.fromSession(reopened.session, { project: reopened, clips, grid, sections });
  assert.deepEqual(again.state, loop.state);
  // The one-object form (as the UI calls it) restores the same state.
  const viaOpts = PlacementLoop.fromSession({ project: parseProject(serializeProject(project)), clips, grid, sections, session: reopened.session });
  assert.deepEqual(viaOpts.state, loop.state);
  const viaProject = PlacementLoop.fromSession({ project: parseProject(serializeProject(project)), clips, grid, sections });
  assert.deepEqual(viaProject.state, loop.state, 'session defaults to project.session');
  again.repeat();
  assert.equal(findEvent(reopened, 4, 7.25).syllable, 'c2s1', 'lastUsed survives a reload');
  again.switchClip();
  again.placeNext();
  assert.equal(findEvent(reopened, 1, addEff(7.25, again)).syllable, 'c1s4');
});
function addEff(pos, loop) { return canonicalPos(pos + loop.effectiveStep); }

test('session: a project without one opens on beat 0 with every pointer on the first syllable', () => {
  const clips = [exampleClip('c1'), exampleClip('c2', ['yeah', 'uh'])];
  const project = parseProject({ version: 1, events: [] });
  const loop = new PlacementLoop({ project, clips, grid: hyruleGrid(), sections: [] });
  assert.deepEqual(loop.state, {
    cursor: 0, step: 1, triplet: false, activeClip: 'c1', activeVoice: 1,
    pointers: { c1: 0, c2: 0 }, lastUsed: { c1: null, c2: null }, clipVoices: { c1: 1, c2: 2 },
  });
  // Junk in a session is repaired, not trusted.
  const junk = PlacementLoop.fromSession({
    cursor: 'x', pointers: { c1: 11, c2: -1 }, active_clip: 'zz', active_voice: 0, step: -2,
    clip_voices: { c1: 0 }, last_used: { c1: 'c9s1', c2: 7 },
  }, { project, clips });
  assert.deepEqual(junk.state.pointers, { c1: 3, c2: 1 });
  assert.equal(junk.state.activeClip, 'c1');
  assert.equal(junk.state.activeVoice, 1);
  assert.equal(junk.state.cursor, 0);
  assert.equal(junk.state.step, 1);
  assert.deepEqual(junk.state.lastUsed, { c1: null, c2: null });
  // A syllable of another clip is a valid repeat target (a tray pick).
  const cross = PlacementLoop.fromSession({ last_used: { c1: 'c2s2' } }, { project, clips });
  assert.equal(cross.state.lastUsed.c1, 'c2s2');
  // A step outside [STEP_MIN, STEP_MAX] is clamped.
  assert.equal(PlacementLoop.fromSession({ step: 1e9 }, { project, clips }).state.step, STEP_MAX);
  assert.equal(PlacementLoop.fromSession({ step: 1e-9 }, { project, clips }).state.step, STEP_MIN);
});

test('fromSession(undefined, opts) reads project.session; only an explicit null skips it (review #10)', () => {
  const clips = [exampleClip('c1')];
  const project = createProject({ clipIds: ['c1'] });
  project.session.cursor = 17;
  project.session.pointers.c1 = 2;
  const saved = JSON.parse(JSON.stringify(project.session));
  const l = PlacementLoop.fromSession(undefined, { project, clips });
  assert.equal(l.state.cursor, 17);
  assert.equal(l.state.pointers.c1, 2);
  assert.deepEqual({ cursor: project.session.cursor, pointers: project.session.pointers }, { cursor: 17, pointers: { c1: 2 } },
    'the saved session is not overwritten with defaults');
  const fresh = createProject({ clipIds: ['c1'] });
  const two = PlacementLoop.fromSession(saved, { project: fresh, clips });
  assert.deepEqual([two.state.cursor, two.state.pointers.c1], [17, 2]);
  const none = PlacementLoop.fromSession(null, { project, clips });
  assert.deepEqual([none.state.cursor, none.state.pointers.c1], [0, 0]);
});

test('setClips after re-slicing keeps pointers in range', () => {
  const { loop } = setup();
  press(loop, 7);
  loop.setClips([exampleClip('c1', ['moth', 'er', 'fuck'])]);
  assert.equal(loop.state.pointers.c1, 1);
  assert.equal(loop.state.lastUsed.c1, null, 'c1s7 no longer exists');
});

test('P plays from one bar before the cursor', () => {
  const { loop } = setup();
  loop.setCursor(9);
  assert.equal(loop.playFromPos(), 5);
  loop.setCursor(1);
  assert.ok(Math.abs(loop.playFromPos() - loop.grid.posAt(0)) < 1e-12, 'never before the song starts');
});

test('remapPositions on a long project is fast and merges collapsed events, later wins', () => {
  const { loop, project, grid } = setup();
  loop.setStep(0.25);
  for (let i = 0; i < 4200; i++) loop.placeNext();
  const r = doubleTempo(grid.beats);
  let t = performance.now();
  loop.remapPositions('double', r.mapPos);
  const ms = performance.now() - t;
  assert.ok(ms < 100, `remap of 4200 events took ${ms.toFixed(1)} ms`);
  assert.equal(project.events.length, 4200);
  assert.equal(project.events[4199].pos, 2 * 4199 * 0.25);
  // A map that collapses two positions keeps the later event.
  const { loop: l2, project: p2 } = setup();
  press(l2, 3);
  const ch = l2.remapPositions('squash', (p) => (p >= 1 ? p - 1 : p));
  assert.deepEqual(summary(p2), ['1@0:c1s2', '1@1:c1s3']);
  assert.match(ch.message, /1 event merged/);
  l2.undo();
  assert.deepEqual(summary(p2), ['1@0:c1s1', '1@1:c1s2', '1@2:c1s3']);
});

test('random sessions: undo all returns to empty, redo all returns to the end', () => {
  const clips = [exampleClip('c1'), exampleClip('c2', ['yeah', 'uh', 'huh'])];
  let seed = 42;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let trial = 0; trial < 20; trial++) {
    const { loop, project } = setup({ clips });
    const start = loop.state;
    for (let i = 0; i < 120; i++) {
      const r = rnd();
      if (r < 0.3) loop.placeNext({ opposite: rnd() < 0.2 });
      else if (r < 0.4) loop.repeat();
      else if (r < 0.48) loop.rest({ hard: rnd() < 0.3 });
      else if (r < 0.52) loop.fullStop();
      else if (r < 0.58) loop.hold();
      else if (r < 0.62) loop.skip();
      else if (r < 0.66) loop.pick(`c1s${1 + Math.floor(rnd() * 8)}`);
      else if (r < 0.71) loop.setCursor(Math.floor(rnd() * 24) / 4);
      else if (r < 0.74) loop.setVoice(1 + Math.floor(rnd() * 3));
      else if (r < 0.77) loop.switchClip();
      else if (r < 0.80) loop.toggleTriplet();
      else if (r < 0.83) (rnd() < 0.5 ? loop.halveStep() : loop.doubleStep());
      else if (r < 0.9) loop.undo();
      else loop.redo();
      assert.ok(validateProject(project).ok);
      assert.deepEqual(validateProject(project).warnings, [], 'sorted and unique');
    }
    const endEvents = JSON.stringify(project.events);
    const endState = loop.state;
    let n = 0;
    while (loop.canUndo) { loop.undo(); n++; }
    assert.deepEqual(project.events, []);
    assert.equal(loop.state.cursor, start.cursor);
    assert.deepEqual(loop.state.pointers, start.pointers);
    assert.deepEqual(loop.state.lastUsed, start.lastUsed);
    for (let i = 0; i < n; i++) loop.redo();
    assert.equal(JSON.stringify(project.events), endEvents);
    // Redo lands on the state right after the last recorded action; later
    // navigation (cursor clicks, Tab, voice keys) is not history.
    assert.deepEqual(loop.state.pointers, endState.pointers);
    assert.deepEqual(loop.state.lastUsed, endState.lastUsed);
  }
});

// ---- Hold wins (owner decision 2026-12-18; acceptance verify-M5) -----------

test('Hold wins: H records the hold on the previous placement; it survives save and reload; undo/redo', () => {
  const { loop, project, clips, grid, sections } = setup();
  loop.setCursor(70);
  loop.placeNext();
  loop.hold();
  loop.hold();
  assert.equal(loop.state.cursor, 73);
  assert.deepEqual(project.events, [{ type: 'place', voice: 1, pos: 70, syllable: 'c1s1', hold: 3 }]);
  // project.json keeps it, and a reload plays the same.
  const back = parseProject(serializeProject(project));
  assert.equal(back.events[0].hold, 3);
  assert.deepEqual(validateProject(JSON.parse(serializeProject(project))).warnings, []);
  const reloaded = new PlacementLoop({ project: back, clips, grid, sections });
  assert.equal(reloaded.project.events[0].hold, 3);
  // Undo one H: the hold shrinks back; undo the other: no hold at all.
  loop.undo();
  assert.equal(project.events[0].hold, 2);
  assert.equal(loop.state.cursor, 72);
  loop.undo();
  assert.equal(project.events[0].hold, undefined);
  assert.equal(loop.state.cursor, 71);
  loop.redo();
  assert.equal(project.events[0].hold, 2);
});

test('Hold wins: H after a rest, or on an empty voice, only advances; the hold is per voice', () => {
  const { loop, project } = setup();
  const empty = loop.hold();
  assert.deepEqual(empty.added, []);
  loop.placeNext(); // 1@1
  loop.rest(); // 1@2
  const afterRest = loop.hold();
  assert.deepEqual(afterRest.added, []);
  assert.equal(findEvent(project, 1, 1).hold, undefined);
  loop.setVoice(2);
  loop.placeNext(); // 2@4
  loop.setVoice(3);
  loop.hold(); // voice 3 has nothing: no hold anywhere
  assert.equal(findEvent(project, 2, 4).hold, undefined);
  loop.setVoice(2);
  loop.hold(); // 6 -> 7, but step 5 of voice 2 was never held: nothing
  assert.equal(findEvent(project, 2, 4).hold, undefined);
  loop.setCursor(5);
  loop.hold(); // 5 -> 6: voice 2's placement at 4 holds to 6
  assert.equal(findEvent(project, 2, 4).hold, 2);
  // A later H inside an existing hold never shortens it.
  loop.setCursor(4);
  const inside = loop.hold();
  assert.deepEqual(inside.added, []);
  assert.equal(findEvent(project, 2, 4).hold, 2);
  // H right at the end of a hold continues it; H with the cursor moved far
  // past the placement holds nothing (the steps between were never held).
  loop.setCursor(6);
  loop.hold();
  assert.equal(findEvent(project, 2, 4).hold, 3);
  loop.setCursor(20);
  const far = loop.hold();
  assert.deepEqual(far.added, []);
  assert.equal(findEvent(project, 2, 4).hold, 3);
  assert.equal(loop.state.cursor, 21);
});

test('acceptance M6 nit: a number key that makes two clips share a home voice says so', () => {
  const { loop } = setup({ clips: [exampleClip('c1'), exampleClip('c2')] });
  assert.equal(loop.setVoice(3).message, 'Voice 3');
  const ch = loop.setVoice(2);
  assert.match(ch.message, /^Voice 2, shared with clip c2: Tab no longer separates them/);
  assert.equal(loop.state.clipVoices.c1, 2, 'still re-homed (spec)');
});

test('Hold wins: remapPositions scales a hold so it keeps its musical end', () => {
  const { loop, project, grid } = setup();
  loop.setCursor(8);
  loop.placeNext();
  loop.hold(); // hold 2: to beat 10
  const r = doubleTempo(grid.beats);
  loop.remapPositions('double tempo', r.mapPos);
  assert.deepEqual(project.events, [{ type: 'place', voice: 1, pos: 16, syllable: 'c1s1', hold: 4 }]);
  loop.undo();
  assert.deepEqual(project.events, [{ type: 'place', voice: 1, pos: 8, syllable: 'c1s1', hold: 2 }]);
});

test('Hold wins: H straight after a placement holds even when the step changed in between (review finding)', () => {
  // Before the fix contiguity used the current step: after [, T or a smaller
  // step the H recorded nothing.
  {
    const { loop, project } = setup();
    loop.setCursor(70); loop.placeNext(); // cursor 71
    loop.halveStep();
    const ch = loop.hold(); // 71 -> 71.5
    assert.equal(loop.state.cursor, 71.5);
    assert.equal(findEvent(project, 1, 70).hold, 1.5);
    assert.deepEqual(ch.added.map((e) => e.hold), [1.5]);
    loop.hold();
    assert.equal(findEvent(project, 1, 70).hold, 2);
  }
  {
    const { loop, project } = setup();
    loop.setCursor(70); loop.placeNext();
    loop.toggleTriplet();
    loop.hold();
    assert.ok(Math.abs(findEvent(project, 1, 70).hold - (1 + 2 / 3)) < 1e-6);
  }
  {
    const { loop, project } = setup();
    loop.setStep(2); loop.setCursor(70); loop.placeNext(); // cursor 72
    loop.setStep(1); loop.hold(); // 72 -> 73
    assert.equal(findEvent(project, 1, 70).hold, 3);
    // Undo the H, then H again with a smaller step: still contiguous.
    loop.undo();
    assert.equal(findEvent(project, 1, 70).hold, undefined);
    loop.setStep(0.5); loop.hold(); // 72 -> 72.5
    assert.equal(findEvent(project, 1, 70).hold, 2.5);
  }
  {
    // A tray pick counts as a placement too; a cursor moved away still holds nothing.
    const { loop, project } = setup();
    loop.setStep(2); loop.setCursor(10); loop.pick('c1s3'); // cursor 12
    loop.setStep(0.5); loop.hold();
    assert.equal(findEvent(project, 1, 10).hold, 2.5);
    loop.setCursor(20); loop.hold();
    assert.equal(findEvent(project, 1, 10).hold, 2.5);
  }
});

test('Hold wins: after a tempo remap, H right where the placement left the cursor still holds', () => {
  const { loop, project, grid } = setup();
  loop.setCursor(8); loop.placeNext(); // cursor 9
  loop.remapPositions('double tempo', doubleTempo(grid.beats).mapPos); // event 16, cursor 18
  assert.equal(loop.state.cursor, 18);
  loop.hold(); // 18 -> 19: the anchor moved with the remap
  assert.equal(findEvent(project, 1, 16).hold, 3);
});

// ---- cursor bounds and setLastUsed (integrator, core-state) ------------------

test('setCursor and the advance after Space/R/X/H stay inside the song', () => {
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  const loop = new PlacementLoop({ project, clips: [exampleClip()], grid: hyruleGrid(), sections: [], end: 10 });
  assert.equal(loop.setCursor(-3), canonicalPos(loop.grid.posAt(0)), 'never before the song starts (time 0, a pickup before beat 0)');
  assert.ok(loop.grid.posAt(0) < 0 && loop.setCursor(-0.25) === -0.25, 'a pickup before beat 0 is reachable');
  assert.equal(loop.setCursor(12), 10, 'never past the end of the song');
  loop.setCursor(9);
  loop.placeNext();
  assert.equal(loop.cursor, 10);
  loop.placeNext();
  loop.repeat();
  loop.rest();
  loop.hold();
  assert.equal(loop.cursor, 10, 'held Space/R/X/H do not walk past the end');
  assert.ok(project.events.every((e) => e.pos <= 10), 'no event past the end');
  loop.setGrid(loop.grid, loop.sections, 20);
  loop.placeNext();
  assert.equal(loop.cursor, 11, 'setGrid moves the end');
});

test('with no end given only the lower bound applies', () => {
  const { loop } = setup();
  assert.equal(loop.setCursor(-1), canonicalPos(loop.grid.posAt(0)));
  assert.equal(loop.setCursor(5000), 5000);
});

test('setLastUsed records what R repeats, undoable inside applyEdit', () => {
  const { loop, project } = setup({ clips: [exampleClip('c1'), exampleClip('c2')] });
  loop.applyEdit('copy rhythm', (_p, lp) => lp.setLastUsed('c1', 'c2s3'));
  assert.equal(loop.state.lastUsed.c1, 'c2s3', 'any clip\'s syllable');
  assert.equal(project.session.last_used?.c1 ?? loop.lastUsed.c1, 'c2s3');
  loop.repeat();
  assert.equal(project.events[0].syllable, 'c2s3');
  loop.undo();
  loop.undo();
  assert.equal(loop.lastUsed.c1, null, 'undo restores it');
  loop.setLastUsed('c1', 'nope');
  assert.equal(loop.lastUsed.c1, null, 'unknown syllable ignored');
  loop.setLastUsed('zz', 'c1s1');
  assert.equal(loop.lastUsed.zz, undefined, 'unknown clip ignored');
  loop.setLastUsed('c1', 'c1s2');
  loop.setLastUsed('c1', null);
  assert.equal(loop.lastUsed.c1, null, 'null clears');
});

// ---- the cursor bound on load, setGrid and undo (second integrator, core-state) ----

test('a saved session cursor past the song end opens at the end, not past it', () => {
  const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  project.session.cursor = 5000;
  const loop = new PlacementLoop({ project, clips: [exampleClip()], grid: hyruleGrid(), sections: [], end: 100 });
  assert.equal(loop.cursor, 100);
  loop.placeNext();
  assert.ok(project.events.every((e) => e.pos <= 100), 'Space right after opening places inside the song');
  const again = PlacementLoop.fromSession({ cursor: 5000 }, { project, clips: [exampleClip()], grid: hyruleGrid(), sections: [], end: 100 });
  assert.equal(again.cursor, 100, 'fromSession too');
});

test('setGrid with a smaller end pulls a cursor already past it back in', () => {
  const { loop } = setup();
  loop.setCursor(300);
  loop.setGrid(loop.grid, loop.sections, 100);
  assert.equal(loop.cursor, 100);
  assert.equal(loop.project.session.cursor, 100, 'the saved session follows');
});

test('undo and redo do not restore a cursor past an end setGrid has since lowered', () => {
  const { loop } = setup();
  loop.setCursor(300);
  loop.placeNext(); // before: 300, after: 301
  loop.setGrid(loop.grid, loop.sections, 100);
  loop.undo();
  assert.equal(loop.cursor, 100, 'undo');
  loop.redo();
  assert.equal(loop.cursor, 100, 'redo');
});
