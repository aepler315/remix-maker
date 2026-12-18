// The analysis's own cooperative yield.
//
// The vendored createYielder yields through scheduler.yield where Chrome has
// it, and Chrome runs those continuations ahead of timer tasks: across the
// tuning, key, relock and refine phases (1.2-1.9 s on a 4-minute song) no
// setTimeout or setInterval callback ran at all, so the new-project progress
// bar, which creeps on a setInterval, froze. Input and rAF were unaffected.
// This yielder is the vendored one plus, at most every `timerEveryMs`, a
// setTimeout(0) wait instead, which lets every timer already due run first
// (timers fire in due order). At 100 ms that costs about one 4 ms clamp per
// 100 ms of work.
import { yieldToMain } from '../../vendor/midio-pixel/src/utils/yieldToMain.js';

const clock = () => globalThis.performance?.now?.() ?? Date.now();

/**
 * A per-loop yield check, like the vendored createYielder(budgetMs): call it
 * every iteration; it yields once `budgetMs` of work has passed since the
 * last yield, and resolves true when it did.
 * @param {number} [budgetMs]
 * @param {{timerEveryMs?: number, now?: () => number}} [opts]
 * @returns {() => Promise<boolean>}
 */
export function createAnalysisYielder(budgetMs = 8, { timerEveryMs = 100, now = clock } = {}) {
  let last = now(), lastTimer = last;
  return async function maybeYield() {
    const t = now();
    if (t - last < budgetMs) return false;
    if (t - lastTimer >= timerEveryMs) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      lastTimer = now();
    } else {
      await yieldToMain();
    }
    last = now();
    return true;
  };
}
