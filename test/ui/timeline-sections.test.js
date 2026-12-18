import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BeatGrid } from '../../src/core/grid.js';
import { sectionsTimeRange } from '../../src/ui/canvas/timeline.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FX_PATH = path.join(ROOT, 'fixtures/hyrule_castle.song.json');
// fixtures/ is not published (copyrighted audio); skip what needs it.
const FX_SKIP = !fs.existsSync(FX_PATH) && 'fixtures/ missing (npm run fixtures)';
const song = FX_SKIP ? null : JSON.parse(fs.readFileSync(FX_PATH, 'utf8'));
const grid = song && new BeatGrid(song.beats);
const S = song?.sections ?? [];
const last = S.length - 1;

test('sectionsTimeRange: an inner pair is exactly its two sections', { skip: FX_SKIP }, () => {
  const r = sectionsTimeRange(S, grid, 0, 2, { duration: song.duration_s });
  assert.equal(r.t0, grid.timeAt(S[0].start_beat));
  assert.equal(r.t1, grid.timeAt(S[1].end_beat));
});

test('sectionsTimeRange: the last pair reaches the end of the song (M3: last 0.7 s never shown)', { skip: FX_SKIP }, () => {
  const endLine = grid.timeAt(S[last].end_beat);
  assert.ok(song.duration_s > endLine, 'the fixture song outlasts its last beat line');
  const r = sectionsTimeRange(S, grid, last - 1, 2, { duration: song.duration_s });
  assert.ok(r.t1 > song.duration_s, `t1 ${r.t1} past the song end ${song.duration_s}`);
  assert.equal(r.t0, grid.timeAt(S[last - 1].start_beat));
  // A margin, but a small one.
  assert.ok(r.t1 - song.duration_s < 0.05 * (r.t1 - r.t0) + 0.3);
});

test('sectionsTimeRange: a time past the end (a cursor beyond the song) is brought in', { skip: FX_SKIP }, () => {
  const tc = song.duration_s + 2;
  const r = sectionsTimeRange(S, grid, last - 1, 2, { duration: song.duration_s, include: tc });
  assert.ok(r.t1 > tc);
  const r2 = sectionsTimeRange(S, grid, last - 1, 2, { duration: song.duration_s, include: grid.timeAt(S[last].start_beat) });
  assert.equal(r2.t1, sectionsTimeRange(S, grid, last - 1, 2, { duration: song.duration_s }).t1, 'an include inside the range changes nothing');
});

test('sectionsTimeRange: no sections or grid gives null', () => {
  assert.equal(sectionsTimeRange([], grid, 0), null);
  assert.equal(sectionsTimeRange(S, null, 0), null);
});
