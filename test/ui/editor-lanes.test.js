import test from 'node:test';
import assert from 'node:assert/strict';
import { laneVoices, laneHeights } from '../../src/ui/screens/editor/lanes.js';

const sum = (a) => a.reduce((s, x) => s + x, 0);
// updateLanes() budgets at the two target viewports (timeline host height H):
// budget = max(full, H - 22 - max(110, round(H * 0.42))).
const budgetFor = (H) => {
  const full = H >= 560 ? 54 : H >= 380 ? 42 : 32;
  return { full, budget: Math.max(full, H - 22 - Math.max(110, Math.round(H * 0.42))), min: 22, strip: 5 };
};
const VIEWPORTS = { '1920x1080': budgetFor(640), '1366x768': budgetFor(380) };

test('laneVoices adds the active voice in order and copies the input', () => {
  const inUse = [1, 3];
  assert.deepEqual(laneVoices(inUse, 2), [1, 2, 3]);
  assert.deepEqual(laneVoices(inUse, 5), [1, 3, 5]);
  assert.deepEqual(laneVoices(inUse, 3), [1, 3]);
  assert.deepEqual(laneVoices([], 1), [1]);
  assert.notEqual(laneVoices(inUse, 3), inUse);
  assert.deepEqual(laneVoices(inUse, 0), [1, 3]);
  assert.deepEqual(laneVoices(inUse, 1.5), [1, 3]);
});

test('laneHeights: all lanes full height when they fit', () => {
  assert.deepEqual(laneHeights(3, 1, { budget: 132, full: 44 }), [44, 44, 44]);
  assert.deepEqual(laneHeights(0, -1, { budget: 100 }), []);
});

for (const [name, o] of Object.entries(VIEWPORTS)) {
  test(`laneHeights at ${name}: the active lane keeps a working height and the total fits`, () => {
    for (const count of [2, 4, 8, 12, 18]) {
      for (const ai of [0, Math.floor(count / 2), count - 1]) {
        const hs = laneHeights(count, ai, o);
        assert.equal(hs.length, count);
        assert.ok(hs.every((x) => Number.isInteger(x) && x >= o.strip), `${count}/${ai}: ${hs}`);
        if (count * o.strip <= o.budget) assert.ok(sum(hs) <= o.budget, `${count}/${ai}: ${sum(hs)} > ${o.budget}`);
        if (count * o.full > o.budget && (count - 1) * o.strip + o.min <= o.budget) {
          assert.ok(hs[ai] >= o.min, `active ${hs[ai]} < ${o.min} (${count}/${ai})`);
          assert.ok(hs.every((x, i) => i === ai || x <= hs[ai]), `an inactive lane is taller than the active one: ${hs}`);
        }
      }
    }
  });
}

test('laneHeights: strips fill the budget exactly when it is tight', () => {
  // 10 lanes, budget 70: all strips (60) fit, so the total must too.
  const hs = laneHeights(10, 4, { budget: 70, full: 44, min: 24, strip: 6 });
  assert.ok(sum(hs) <= 70, String(hs));
  assert.ok(hs[4] >= 6);
});

test('laneHeights: overflows only when even strips do not fit', () => {
  const hs = laneHeights(10, 3, { budget: 40, full: 44, min: 24, strip: 6 });
  assert.ok(hs.every((x) => x === 6), String(hs));
});

test('laneHeights: no active lane splits evenly, never below a strip', () => {
  assert.deepEqual(laneHeights(4, -1, { budget: 100, full: 44, strip: 6 }), [25, 25, 25, 25]);
  assert.deepEqual(laneHeights(4, -1, { budget: 10, full: 44, strip: 6 }), [6, 6, 6, 6]);
});
