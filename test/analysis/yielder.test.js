import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnalysisYielder } from '../../src/analysis/yielder.js';

// Chrome's scheduler.yield continuations run ahead of timer tasks, so a loop
// that only ever yields through it starves setTimeout/setInterval. A
// scheduler whose yield is a microtask reproduces that in Node: without the
// periodic timer wait, no timer could fire until the loop ends.
test('the analysis yielder lets due timers run during a long cooperative loop', async () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'scheduler');
  Object.defineProperty(globalThis, 'scheduler', { value: { yield: () => Promise.resolve() }, configurable: true, writable: true });
  try {
    const maybeYield = createAnalysisYielder(4, { timerEveryMs: 50 });
    let ticks = 0;
    const id = setInterval(() => { ticks++; }, 20);
    const t0 = performance.now();
    let yields = 0;
    while (performance.now() - t0 < 350) {
      const end = performance.now() + 1;
      while (performance.now() < end) { /* work */ }
      if (await maybeYield()) yields++;
    }
    clearInterval(id);
    assert.ok(yields > 20, `yields ${yields}`);
    assert.ok(ticks >= 3, `interval ticks during the loop: ${ticks}`);
  } finally {
    if (had) Object.defineProperty(globalThis, 'scheduler', had); else delete globalThis.scheduler;
  }
});

test('the analysis yielder only yields once its budget has passed', async () => {
  let t = 0;
  const maybeYield = createAnalysisYielder(8, { now: () => t });
  assert.equal(await maybeYield(), false);
  t = 5;
  assert.equal(await maybeYield(), false);
  t = 9;
  assert.equal(await maybeYield(), true);
  assert.equal(await maybeYield(), false);
});
