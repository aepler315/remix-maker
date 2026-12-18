// Tap-to-split placement with a lag per tap (src/ui/screens/clips.js
// placeTapCuts). Accept M2: a tapper hits vowels, so one global lag carries a
// typical consonant lead; it put vowel-initial "of a" 57-71 ms early at 1x and
// er|son 76 ms late at 1/2x (the dip after the "s").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { placeTapCuts, fricationTrack, envelopeOnsets } from '../../src/ui/screens/clips.js';
import { activityEnvelope } from '../../src/speech/cuts.js';
import { fixture, skipUnless, readWavMono } from '../speech/helpers.js';

// Acoustic reference cuts for clip1.wav and their tolerances (the M2
// acceptance's reference.json: formant, frication and energy evidence).
const REF = [0.795, 1.17, 1.49, 1.695, 2.075, 2.168, 2.5];
const TOL = [0.04, 0.02, 0.03, 0.03, 0.03, 0.03, 0.02];
// The acceptance probe's recorded taps: each aimed at a vowel onset plus a
// 180 ms reaction (90 ms of clip time at 1/2x) with ±20 ms of jitter.
const TAPS_1X = [0.639, 1.015, 1.425, 1.676, 1.975, 2.273, 2.352, 2.76];
const TAPS_HALF = [0.55, 0.902, 1.327, 1.586, 1.883, 2.171, 2.273, 2.651];

const SKIP = skipUnless('clip1.wav', 'clip_c1.json');
const load = () => {
  const { mono, sampleRate } = readWavMono(fixture('clip1.wav'));
  return { fine: activityEnvelope(mono, sampleRate).fine, fric: fricationTrack(mono, sampleRate) };
};

for (const [name, taps] of [['1x', TAPS_1X], ['1/2x', TAPS_HALF]]) {
  test(`vowel-aimed taps at ${name}: every cut within the reference tolerance (clip1)`, { skip: SKIP }, () => {
    const { fine, fric } = load();
    const { cuts, lag, reaction } = placeTapCuts(taps, fine, { from: 0.456, to: 3.28, expect: 8, fric });
    assert.equal(cuts.length, 7);
    const err = cuts.map((x, i) => Math.round((x - REF[i]) * 1000));
    assert.ok(err.every((e, i) => Math.abs(e) <= TOL[i] * 1000), `errors ${err.join(', ')} ms (tol ${TOL.map((x) => x * 1000).join(', ')}; global lag ${Math.round(lag * 1000)} ms, reaction ${Math.round(reaction * 1000)} ms)`);
  });
}

// Review of the per-tap fix: at 1/2x these taps (recorded in the browser by
// the acceptance tap step, seeds 17 and 19) left a|bitch's tap with no dip
// near the global guess and no onset within the jitter, and "one reaction
// before the tap" put the cut at 2.554/2.561, past bitch's vowel onset (2.517),
// so the "b" went into the "a" slice. A cut never crosses a vowel onset now.
const TAPS_HALF_LATE = [
  [0.554, 0.9, 1.337, 1.602, 1.87, 2.176, 2.278, 2.653],
  [0.55, 0.901, 1.331, 1.597, 1.872, 2.164, 2.281, 2.658],
];
for (const [i, taps] of TAPS_HALF_LATE.entries()) {
  test(`1/2x taps (browser seed ${i ? 19 : 17}): a|bitch stays before bitch's vowel onset (clip1)`, { skip: SKIP }, () => {
    const { fine, fric } = load();
    const { cuts } = placeTapCuts(taps, fine, { from: 0.456, to: 3.28, expect: 8, fric });
    assert.equal(cuts.length, 7);
    const onset = envelopeOnsets(fine.db, fine.hop).find((o) => o > 2.4);
    assert.ok(cuts[6] < onset, `a|bitch ${cuts[6]} before the onset ${onset}`);
    const err = cuts.map((x, k) => Math.round((x - REF[k]) * 1000));
    assert.ok(err.every((e, k) => Math.abs(e) <= TOL[k] * 1000), `errors ${err.join(', ')} ms`);
  });
}

test('cut-aimed taps (late, jittery) through placeTapCuts stay within 30 ms of the hand cuts (clip1)', { skip: SKIP }, () => {
  const { fine, fric } = load();
  const hand = JSON.parse(fs.readFileSync(fixture('clip_c1.json'), 'utf8'));
  const cuts = hand.syllables.slice(1).map((s) => s.start);
  const from = hand.syllables[0].start, to = hand.syllables[hand.syllables.length - 1].end;
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
  for (const lagMs of [0, 40, 80, 120, 160, 200]) {
    for (let run = 0; run < 5; run++) {
      const jit = () => (run ? rnd() * 0.03 : 0);
      const taps = [from + 0.1 + lagMs / 1000 + jit(), ...cuts.map((x) => x + lagMs / 1000 + jit())];
      const got = placeTapCuts(taps, fine, { from, to, expect: 8, fric }).cuts;
      assert.equal(got.length, 7, `lag ${lagMs} ms run ${run}: 7 cuts`);
      const err = got.map((x, i) => Math.abs(x - cuts[i]) * 1000);
      assert.ok(Math.max(...err) <= 30, `lag ${lagMs} ms run ${run}: errors ${err.map(Math.round).join(', ')} ms`);
    }
  }
});

test('placeTapCuts with too few taps snaps each one back to a dip (no lag)', () => {
  const db = new Float32Array(1000).fill(-10);
  for (let k = 495; k <= 505; k++) db[k] = -30;
  const r = placeTapCuts([0.52, 0.8], { db, hop: 0.001 }, { from: 0, to: 1 });
  assert.equal(r.lag, 0);
  assert.ok(Math.abs(r.cuts[0] - 0.495) < 0.002, `snapped to the dip: ${r.cuts[0]}`);
});

test('envelopeOnsets finds one onset per rise', () => {
  const db = new Float32Array(400).fill(-40);
  for (let k = 100; k < 400; k++) db[k] = k < 110 ? -40 + (k - 100) * 3 : -10;
  assert.deepEqual(envelopeOnsets(db, 0.001).map((x) => Math.round(x * 1000)), [95]);
});
