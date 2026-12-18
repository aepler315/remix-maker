// The grid screen's tap-pass count-in: which clicks get the downbeat sound.
// The accent follows the grid's bar pattern (carried back before the first
// beat), not "whichever click the count-in starts with".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { BeatGrid } from '../../src/core/grid.js';
import { countInClicks, isBarDownbeat } from '../../src/audio/countIn.js';

/** Beats every `period` s from `t0`, downbeats where `down(i)`. */
function grid(t0, period, n, down) {
  return new BeatGrid(Array.from({ length: n }, (_, i) => ({ t: t0 + i * period, downbeat: down(i) })));
}

test('a dragged region (fractional first beat): the bar line inside the count-in is accented', () => {
  // 4/4 bars from beat 0 at 0.5 s; the region starts at 0.3 s (position -0.4,
  // as after a drag), so the count-in starts at -1.7 s and the bar line
  // before the song (beat -4, -1.5 s) is its first click.
  const g = grid(0.5, 0.5, 40, (i) => i % 4 === 0);
  const p0 = g.posAt(0.3);
  const from = Math.min(g.timeAt(p0 - g.barAt(Math.max(0, p0)).meter), 0.3);
  const c = countInClicks(g, from, p0);
  assert.deepEqual(c.map((x) => [+x.t.toFixed(6), x.downbeat]), [[-1.5, true], [-1, false], [-0.5, false]]);
  // The old rule (downbeat only when the click time equals `from`) found none here.
  assert.ok(c.every((x) => Math.abs(x.t - from) > 1e-6));
});

test('a count-in that does not reach a bar line has no accent', () => {
  const g = grid(0.2, 0.5, 40, (i) => i % 4 === 0); // downbeat at beat 0 (inside the song)
  const p0 = g.posAt(0.25);
  const from = g.timeAt(p0 - 4);
  const c = countInClicks(g, from, p0);
  assert.ok(c.length >= 3 && c.every((x) => x.t < 0));
  assert.ok(c.every((x) => !x.downbeat), JSON.stringify(c));
  assert.ok(isBarDownbeat(g, -4) && !isBarDownbeat(g, -3) && isBarDownbeat(g, -8));
});

test('beats inside the grid use their own flag; no flags means 4-beat bars from beat 0', () => {
  const g = grid(-1.2, 0.5, 20, (i) => i === 2 || i === 5); // a 3-beat bar from beat 2
  const c = countInClicks(g, g.timeAt(0), 3);
  assert.deepEqual(c.map((x) => x.downbeat), [false, false, true]); // beats 0, 1, 2 (t < 0)
  assert.ok(isBarDownbeat(g, -1) && !isBarDownbeat(g, -2) && isBarDownbeat(g, -4)); // meter 3 back from beat 2
  const plain = grid(0.4, 0.5, 20, () => false);
  assert.ok(isBarDownbeat(plain, -4) && !isBarDownbeat(plain, -1) && !isBarDownbeat(plain, 0.5));
});

test('the grid screen takes its count-in clicks from countInClicks', () => {
  const src = fs.readFileSync(new URL('../../src/ui/screens/grid.js', import.meta.url), 'utf8');
  assert.ok(/countInClicks\(/.test(src), 'uses countInClicks');
  assert.ok(!/downbeat:\s*Math\.abs\(t - from\)/.test(src), 'not the "first click is the downbeat" rule');
});
