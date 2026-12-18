import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BeatGrid } from '../../src/core/grid.js';
import { clipIdOf } from '../../src/core/project.js';
import { suggestSource } from '../../src/core/propagate.js';
import {
  songEndPos, clampCursor, offsetTarget, clampNumber, lastPlacedByClip, labelPlacement, fitStatus, SMALL_LABEL,
  capRatio, capBadge, holdBar, holdText, warningList,
} from '../../src/ui/screens/editor/rules.js';
import { initialChoice } from '../../src/ui/screens/editor/propagation.js';
import { fitCapOf } from '../../src/audio/renderer.js';
import { MAX_SEGMENT_RATIO } from '../../src/engine/rubberband.js';
import { createProject, putEvent } from '../../src/core/project.js';
import { buildRenderPlan } from '../../src/core/renderPlan.js';
import { formatPosition } from '../../src/core/positions.js';
import { MELODY_TITLE, MELODY_LABEL } from '../../src/ui/screens/editor/selection.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FX_PATH = path.join(ROOT, 'fixtures/hyrule_castle.song.json');
// fixtures/ is not published (copyrighted audio); skip what needs it.
const FX_SKIP = !fs.existsSync(FX_PATH) && 'fixtures/ missing (npm run fixtures)';
const song = FX_SKIP ? null : JSON.parse(fs.readFileSync(FX_PATH, 'utf8'));
const grid = song && new BeatGrid(song.beats);

test('songEndPos: the song end on the grid, past the last beat line', { skip: FX_SKIP }, () => {
  const end = songEndPos(grid, song.duration_s);
  assert.ok(end > grid.lastPos, `end ${end} past last beat ${grid.lastPos}`);
  assert.ok(Math.abs(grid.timeAt(end) - song.duration_s) < 1e-6);
  assert.equal(songEndPos(grid, 0), grid.lastPos);
  assert.equal(songEndPos(null, 10), Infinity);
});

test('clampCursor: never before beat 0 nor past the end (M3: -0.25 placed; 3.3e19 cursor)', () => {
  assert.equal(clampCursor(-0.25, 300), 0);
  assert.equal(clampCursor(3.33e19, 300), 300);
  assert.equal(clampCursor(12.5, 300), 12.5);
  assert.ok(Number.isNaN(clampCursor(NaN, 300)));
});

test('offsetTarget: an offset field result is clamped to the song and says so', { skip: FX_SKIP }, () => {
  const third = offsetTarget(10, 1 / 3, 300);
  assert.ok(Math.abs(third.pos - (10 + 1 / 3)) < 1e-8 && third.clamped === null);
  const huge = offsetTarget(10, 99999999999999999999 / 3, 300);
  assert.equal(huge.pos, 300);
  assert.equal(huge.clamped, 'end');
  assert.deepEqual(offsetTarget(0, -0.25, 300), { pos: 0, clamped: 'start' });
  assert.ok(offsetTarget(0, Infinity, 300).error);
});

test('clampNumber: inspector numbers stay in their field range (M5: st 60, fill 0)', () => {
  assert.equal(clampNumber('60', -48, 48), 48);
  assert.equal(clampNumber('-100', -48, 48), -48);
  assert.equal(clampNumber('0', 5, 400), 5);
  assert.equal(clampNumber('12', -48, 48), 12);
  assert.equal(clampNumber('', -48, 48), null);
  assert.equal(clampNumber('abc', -48, 48), null);
  assert.equal(clampNumber('−7', -48, 48), -7);
});

test('lastPlacedByClip: the last syllable a rhythm copy placed, per clip', () => {
  const ev = [
    { type: 'place', voice: 1, pos: 19, syllable: 'c1s7' },
    { type: 'place', voice: 1, pos: 37, syllable: 'c1s4' },
    { type: 'rest', voice: 1, pos: 40 },
    { type: 'place', voice: 1, pos: 21, syllable: 'c1s8' },
    { type: 'place', voice: 2, pos: 30, syllable: 'c2s3' },
    { type: 'place', voice: 3, pos: 30, syllable: 'c2s1' },
  ];
  assert.deepEqual(lastPlacedByClip(ev, clipIdOf), { c1: 'c1s4', c2: 'c2s1' });
  assert.deepEqual(lastPlacedByClip([], clipIdOf), {});
});

test('labelPlacement: a block under the lane chip keeps its label (M3: "moth" on beat 0)', () => {
  // The running example at 1920: anchor at x 0, 1-beat block ~40 px, chip inset 30, lane 42 px.
  const o = { xa: 0, x1: 40, inset: 30, y: 3, hh: 36, w: 25, chipBottom: 20 };
  const before = o.x1 - Math.max(o.xa + 4, o.inset + 2) - 3; // the old rule's room
  assert.ok(before < o.w, 'the old rule had no room');
  const p = labelPlacement(o);
  assert.notEqual(p.fit, 'none');
  assert.equal(p.x, 4);
  assert.ok(p.y >= o.chipBottom + 5 && p.y + 5 <= o.y + o.hh, `label below the chip (y ${p.y})`);
  // A block clear of the chip is unchanged: centred, from the anchor.
  assert.deepEqual(labelPlacement({ xa: 200, x1: 260, inset: 30, y: 3, hh: 36, w: 25 }), { x: 204, y: 21.5, fit: 'full' });
  // A tight block takes the smaller font before falling back to one letter (1366: "m", "b").
  const tight = labelPlacement({ xa: 200, x1: 228, inset: 30, y: 3, hh: 36, w: 25 });
  assert.equal(tight.fit, 'small');
  assert.ok(25 * SMALL_LABEL <= 228 - 204 - 3);
  assert.equal(labelPlacement({ xa: 200, x1: 217, inset: 30, y: 3, hh: 36, w: 25 }).fit, 'initial');
  assert.equal(labelPlacement({ xa: 200, x1: 208, inset: 30, y: 3, hh: 36, w: 25 }).fit, 'none');
});

test('fitStatus: counts fitted vs instant-preview placements', () => {
  assert.equal(fitStatus({ fitted: 0, total: 0 }).state, 'none');
  const p = fitStatus({ fitted: 3, total: 8 }, { fitted: 1, total: 4 });
  assert.equal(p.state, 'pending');
  assert.match(p.text, /Fitting 3\/8/);
  assert.match(p.text, /3 in view/);
  const d = fitStatus({ fitted: 8, total: 8 });
  assert.equal(d.state, 'done');
  assert.equal(d.text, 'Fitted 8/8');
});

test('fitStatus: counts capped placements in the status (stretch cap)', () => {
  const p = fitStatus({ fitted: 3, total: 8, capped: 2 }, { fitted: 1, total: 4 });
  assert.match(p.text, /Fitting 3\/8 · 3 in view · 2 capped/);
  assert.equal(p.capped, 2);
  assert.match(p.title, /2 placements are longer than the engine will stretch/);
  const d = fitStatus({ fitted: 8, total: 8, capped: 1 });
  assert.equal(d.text, 'Fitted 8/8 · 1 capped');
  assert.match(d.title, /1 placement is longer/);
  assert.equal(fitStatus({ fitted: 8, total: 8, capped: 0 }).text, 'Fitted 8/8');
});

test('capRatio / capBadge: the limiting stretch and where it goes silent, as renderer.cappedFor reports', () => {
  const SR = 48000;
  const src = new Float32Array(300);
  // The renderer test's '600x a 200-sample body' case: capped at MAX_SEGMENT_RATIO.
  const job = { samples: src, sampleRate: SR, leadIn: 100, bodyOut: 200 * 600, semitones: 0, formantPreserve: true, quality: 'preview', sourceKey: 't' };
  const k = fitCapOf(job);
  assert.equal(k.capped, true);
  const c = { capped: true, audibleSec: k.audibleSamples / SR, wantSec: (job.leadIn + job.bodyOut) / SR, renderedSec: k.segOut / SR, ratio: k.ratio };
  const r = capRatio(c);
  assert.ok(Math.abs(r - k.segOut / k.segIn) < 1e-9, `cap ${r} = segOut/segIn ${k.segOut / k.segIn}`);
  assert.ok(r <= MAX_SEGMENT_RATIO + 1e-9 && r > 100, `${r}`);
  assert.equal(capBadge(c), `capped at ${r.toFixed(0)}x, silent after ${c.audibleSec.toFixed(2)} s`);
  assert.equal(capBadge({ ...c, capped: false }), '');
  assert.equal(capBadge(null), '');
  assert.ok(Number.isNaN(capRatio(null)));
});

test('holdBar / holdText: a recorded hold draws to where the syllable goes silent, not to holdEnd', { skip: FX_SKIP }, () => {
  const clip = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/clip_c1.json'), 'utf8'));
  const sid = clip.syllables[0].id;
  const planOf = (events, defaults = {}) => {
    const project = createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
    Object.assign(project.defaults, defaults);
    for (const e of events) putEvent(project, e);
    return buildRenderPlan({ project, song, clips: [clip], grid, melodyNotes: null });
  };
  const at = 64;
  // No hold: no bar.
  assert.equal(holdBar(planOf([{ type: 'place', voice: 1, pos: at, syllable: sid }])[0], grid), null);
  // A long hold: Stretch is held to the hold's end, and the bar ends where it sounds.
  const long = planOf([{ type: 'place', voice: 1, pos: at, syllable: sid, hold: 4 }])[0];
  const b = holdBar(long, grid);
  assert.ok(b, 'bar');
  assert.equal(b.tEnd, long.soundEnd);
  assert.equal(b.tStart, long.anchorTime);
  assert.ok(Math.abs(b.tHold - grid.timeAt(at + 4)) < 1e-9);
  assert.equal(b.past, false);
  assert.equal(holdText({ pos: at, hold: 4 }, long, grid, formatPosition), '4 beats, to beat 68');
  // A hold shorter than the natural body keeps the natural length: the bar runs past the recorded hold.
  const tiny = planOf([{ type: 'place', voice: 1, pos: at, syllable: sid, hold: 0.0625 }])[0];
  assert.notEqual(tiny.endReason, 'hold');
  const t = holdBar(tiny, grid);
  assert.ok(t.tEnd > t.tHold + 1e-3, `sound ${t.tEnd} past the hold ${t.tHold}`);
  assert.equal(t.tEnd, tiny.soundEnd);
  assert.equal(t.past, true);
  assert.match(holdText({ pos: at, hold: 0.0625 }, tiny, grid, formatPosition), /natural length is longer/);
  // A hard rest inside the hold cuts it: the bar ends at the cut.
  const cut = planOf([{ type: 'place', voice: 1, pos: at, syllable: sid, hold: 4 }, { type: 'rest', voice: 1, pos: at + 2, hard: true }]);
  const ce = cut.find((e) => e.syllableId === sid);
  const cb = holdBar(ce, grid);
  assert.ok(Math.abs(cb.tEnd - grid.timeAt(at + 2)) < 1e-6, `${cb.tEnd} vs ${grid.timeAt(at + 2)}`);
  assert.match(holdText({ pos: at, hold: 4 }, ce, grid, formatPosition), /cut by a hard rest/);
  // Missing entries and no grid: no bar.
  assert.equal(holdBar({ ...long, missing: true }, grid), null);
  assert.equal(holdBar(long, null), null);
  assert.equal(holdText({ pos: at }, long, grid, formatPosition), '');
});

test('initialChoice: the note matches the preselected mode (M6: D empty, Blank selected)', () => {
  const sections = [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: 'D' }, { label: 'C′' }, { label: 'D′' }];
  // D′ suggests Copy exactly from D, but D is empty: only C is a candidate.
  const sug = { mode: 'exact', from: 3 };
  const c = initialChoice(sug, [{ index: 4 }, { index: 2 }], sections, true);
  assert.equal(c.mode, 'blank');
  assert.doesNotMatch(c.note, /Copy exactly is preselected/);
  assert.match(c.note, /Blank is preselected/);
  assert.equal(c.from, 4);
  // C′ with C filled: Copy exactly from C.
  const e = initialChoice({ mode: 'exact', from: 2 }, [{ index: 2 }, { index: 0 }], sections, true);
  assert.deepEqual([e.mode, e.from], ['exact', 2]);
  assert.match(e.note, /matches C: Copy exactly is preselected/);
  // No suggestion.
  const b = initialChoice({ mode: 'blank' }, [{ index: 0 }], sections, true);
  assert.deepEqual([b.mode, b.from], ['blank', 0]);
  assert.match(b.note, /starts it blank/);
});

test('initialChoice on the fixture: the note never claims Copy exactly while Blank is selected', { skip: FX_SKIP }, () => {
  const s = song.sections;
  for (let k = 1; k < s.length; k++) {
    const sug = suggestSource(s, k, { project: { events: [] } });
    const c = initialChoice(sug, [{ index: 0 }], s, true);
    if (c.mode === 'blank') assert.doesNotMatch(c.note, /Copy exactly is preselected/, `section ${k}`);
  }
});

test('melody tooltips point at the Mix tab, where the MIDI and its alignment live (M6)', () => {
  for (const t of Object.values(MELODY_TITLE)) {
    assert.doesNotMatch(t, /Song screen/);
  }
  assert.match(MELODY_TITLE.midi, /Mix tab/);
  assert.match(MELODY_TITLE.detected, /Mix tab/);
  assert.ok(MELODY_LABEL.detected);
});

test('BlockLayer.placeOverlaps: the next-up tag knows when it would cover a placed block (journey: "▸ moth" over A′)', async () => {
  const { BlockLayer } = await import('../../src/ui/screens/editor/blocks.js');
  const b = new BlockLayer();
  b._push(1, 100, 140, 10, 40, { voice: 1, pos: 0 }, false);
  b._push(2, 200, 240, 10, 40, { voice: 1, pos: 4 }, false); // a rest: never covered
  assert.equal(b.placeOverlaps(1, 105, 150), true);
  assert.equal(b.placeOverlaps(2, 105, 150), false, 'another voice');
  assert.equal(b.placeOverlaps(1, 150, 190), false, 'clear of the block');
  assert.equal(b.placeOverlaps(1, 205, 230), false, 'rests do not count');
});

test('warningList: the cap badge replaces core\'s own capped warning, so the cap is listed once', async () => {
  const { capWarning } = await import('../../src/core/warnings.js');
  assert.equal(typeof capWarning, 'function');
  const coreCap = 'capped at 455\u00d7, silent after 38.7 s';
  const badge = 'capped at 455x, silent after 38.71 s';
  const ws = ['stretch 1357\u00d7', coreCap];
  assert.deepEqual(warningList(badge, ws), [badge, 'stretch 1357\u00d7']);
  assert.deepEqual(ws, ['stretch 1357\u00d7', coreCap], 'input not mutated');
  // No badge (renderer cannot tell): core's line stays, it is the only cap report.
  assert.deepEqual(warningList('', ws), ws);
  assert.deepEqual(warningList('', undefined), []);
  assert.deepEqual(warningList(badge, null), [badge]);
});

test('inspector and block tooltip build their warning lists through warningList', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/ui/screens/editor');
  for (const f of ['inspector.js', 'index.js']) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.match(src, /warningList\(badge,/, `${f} uses warningList`);
    assert.doesNotMatch(src, /\[badge, \.\.\./, `${f} does not prepend the badge by hand`);
  }
});
