// Engine checks on the real syllables of fixtures/clip1.wav (skipped when the
// fixture is missing). The full trial with timings is tools/engine-trial.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FIXTURES, WASM_PATH, CLIP1_SYLLABLES, readWav, sliceSyllables, anchorProbe, probeAnchorErrMs,
  probeShiftErrCents, onsetCrossing, MIN_ONSET_DEPTH_DB,
} from '../../tools/engine-trial.mjs';
import { loadRubberBand, renderFit } from '../../src/engine/rubberband.js';

const CLIP = path.join(FIXTURES, 'clip1.wav');
const skip = fs.existsSync(CLIP) ? false : 'fixtures/clip1.wav is missing (npm run fixtures)';

test('clip1 syllable table: contiguous, anchors inside, evidence recorded, near the prior anchors', { skip }, () => {
  assert.equal(CLIP1_SYLLABLES.length, 8);
  for (let i = 0; i < CLIP1_SYLLABLES.length; i++) {
    const s = CLIP1_SYLLABLES[i];
    assert.ok(s.start < s.anchor && s.anchor < s.end, s.label);
    assert.ok(typeof s.evidence === 'string' && s.evidence.length > 40, `${s.label} has evidence`);
    if (i > 0) assert.equal(s.start, CLIP1_SYLLABLES[i - 1].end, `${s.label} starts where the previous syllable ends`);
    if (s.prior != null) assert.ok(Math.abs(s.anchor - s.prior) <= 0.06, `${s.label} anchor ${s.anchor} vs prior ${s.prior}`);
  }
  assert.deepEqual(CLIP1_SYLLABLES.map((s) => s.label), ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch']);
});

test('clip1 syllables at +-7 st and 0.5x / 3x: exact length, anchor pinned, shift lands', { skip }, async () => {
  const { sampleRate: sr, channels } = readWav(fs.readFileSync(CLIP));
  const slices = sliceSyllables(channels[0], sr);
  const rb = await loadRubberBand(fs.readFileSync(WASM_PATH));
  const lines = [];
  const realLog = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    const w = Math.round(0.04 * sr);
    for (const s of slices) {
      const probe = anchorProbe(s.samples.length, s.leadIn, sr);
      const inOnset = onsetCrossing(s.samples, sr, Math.max(0, s.leadIn - w), s.leadIn, Math.min(s.samples.length - 1, s.leadIn + 1.5 * w));
      for (const st of [-7, 7]) {
        const base = { sampleRate: sr, leadIn: s.leadIn, semitones: st, formantPreserve: true, quality: 'export' };
        const ref = renderFit(rb, { ...base, samples: s.samples, bodyOut: s.bodyIn });
        const refOnset = onsetCrossing(ref, sr, Math.max(0, s.leadIn - w), s.leadIn, Math.min(ref.length - 1, s.leadIn + 1.5 * w));
        for (const r of [0.5, 3]) {
          const bodyOut = Math.round(s.bodyIn * r);
          const y = renderFit(rb, { ...base, samples: s.samples, bodyOut });
          assert.equal(y.length, s.leadIn + bodyOut, `${s.label} ${st} x${r}`);
          // Engine time map on this job's geometry.
          const py = renderFit(rb, { ...base, samples: probe, bodyOut });
          const err = probeAnchorErrMs(probe, py, sr, s.leadIn, s.bodyIn, bodyOut);
          assert.ok(Math.abs(err) <= 6, `${s.label} ${st} st x${r}: probe anchor ${err} ms`);
          const cents = probeShiftErrCents(py, sr, s.leadIn, st);
          assert.ok(Math.abs(cents) <= 6, `${s.label} ${st} st x${r}: shift error ${cents} cents`);
          // The real vowel onset, where it is distinct, against the same shift at 1x.
          if (inOnset && inOnset.depthDb >= MIN_ONSET_DEPTH_DB && refOnset) {
            const o = onsetCrossing(y, sr, Math.max(0, s.leadIn - w), s.leadIn, Math.min(y.length - 1, s.leadIn + (1.5 * w * bodyOut) / s.bodyIn));
            assert.ok(o, `${s.label}: onset found`);
            const realErr = (1000 * (o.at - refOnset.at)) / sr;
            assert.ok(Math.abs(realErr) <= 10, `${s.label} ${st} st x${r}: real onset moved ${realErr} ms`);
          }
        }
      }
    }
    assert.deepEqual(lines.filter((l) => l.startsWith('RubberBand')), [], 'no engine warnings');
  } finally {
    console.log = realLog;
    rb.dispose();
  }
});
