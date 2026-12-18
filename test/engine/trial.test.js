// Engine checks on the real syllables of fixtures/clip1.wav (skipped when the
// fixture is missing). The full trial with timings is tools/engine-trial.mjs.
// The grid test slices and measures through the gate's own functions
// (trialSlices, renderGrid, gridSummary, criterionVerdicts), so it cannot
// report a different geometry or a different verdict from docs/engine-trial.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FIXTURES, WASM_PATH, CLIP1_SYLLABLES, readWav, sliceSyllables, loadTrialSyllables, trialSlices, appJobs,
  renderGrid, gridSummary, criterionVerdicts, CRITERIA, medianF0, f0Range,
} from '../../tools/engine-trial.mjs';
import { loadRubberBand, hashSamples } from '../../src/engine/rubberband.js';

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

// Real-onset renders over CRITERIA.realOnsetMaxMs (10 ms) on the gate's cut,
// as "label shift xstretch". Criterion 2b fails on exactly these; the doc says
// so. A change in either direction (a new exceedance, or one that is gone
// after an anchor or engine change) fails this test until the list and
// docs/engine-trial.md are updated together.
const KNOWN_REAL_ONSET_OVER = ['fuck -7 x0.5', 'fuck -7 x3'];
// Unscored syllables just under the 10 dB scoring line (NEAR_LINE_DB), and
// their renders that would exceed the 2b bound if scored. son sits at 9.9 dB;
// a 0.1 dB change to the cut would score it and 2b would read about 42 ms.
// docs/engine-trial.md discloses these next to the 2b verdict.
const KNOWN_NEAR_LINE = ['son 5 (9.9 dB)'];
const KNOWN_NEAR_LINE_OVER = ['son -7 x0.5', 'son 0 x3'];

test('the gate\'s grid (+-7/0 st x 0.5/1/3x on the gate\'s cut): exact length, probe anchor and shift in bounds, real onset as documented', { skip }, async () => {
  const { sampleRate: sr, channels } = readWav(fs.readFileSync(CLIP));
  const { slices, source } = trialSlices(channels[0], sr);
  // The geometry the gate reports: loadTrialSyllables(), not the default
  // CLIP1_SYLLABLES the test once sliced while the gate sliced clip_c1.json.
  const gate = sliceSyllables(channels[0], sr, loadTrialSyllables().syllables);
  assert.equal(source, loadTrialSyllables().source);
  assert.deepEqual(slices.map((s) => [s.label, s.leadIn, s.bodyIn, hashSamples(s.samples)]), gate.map((s) => [s.label, s.leadIn, s.bodyIn, hashSamples(s.samples)]));

  const rb = await loadRubberBand(fs.readFileSync(WASM_PATH));
  const lines = [];
  const realLog = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  let rows;
  try {
    rows = renderGrid(rb, slices, sr, { quality: 'export', measureShift: true });
  } finally {
    console.log = realLog;
    rb.dispose();
  }
  assert.deepEqual(lines.filter((l) => l.startsWith('RubberBand')), [], 'no engine warnings');
  const summary = gridSummary(rows);
  const v = criterionVerdicts({ summary, rows });
  assert.equal(summary.lengthsExact, summary.jobs, 'every length exact');
  assert.equal(summary.jobs, 72);
  for (const st of [-7, 0, 7]) assert.ok(Number.isFinite(summary.probeMaxAbsByShift[st]), `probe max at ${st} st is a number`);
  assert.equal(v['2a'].pass, true, `probe anchor max ${summary.probeMaxAbsMs} ms <= ${CRITERIA.probeAnchorMaxMs}`);
  assert.equal(v[3].objectivePass, true, `probe shift max ${summary.probeShiftMaxAbsCents} cents <= ${CRITERIA.probeShiftMaxCents}`);
  const over = v['2b'].over.map((o) => `${o.label} ${o.shift} x${o.stretch}`);
  assert.deepEqual(over, KNOWN_REAL_ONSET_OVER, `real onset over ${CRITERIA.realOnsetMaxMs} ms: ${JSON.stringify(v['2b'].over)}`);
  assert.equal(v['2b'].pass, KNOWN_REAL_ONSET_OVER.length === 0);
  assert.deepEqual(summary.nearLineSyllables, KNOWN_NEAR_LINE, 'syllables just under the scoring line');
  const nearOver = v['2b'].nearLineOver.map((o) => `${o.label} ${o.shift} x${o.stretch}`);
  assert.deepEqual(nearOver, KNOWN_NEAR_LINE_OVER, `near-line renders over ${CRITERIA.realOnsetMaxMs} ms: ${JSON.stringify(v['2b'].nearLineOver)}`);
  assert.ok(summary.nearLineMaxAbsMs > 40, `son's worst unscored onset error ${summary.nearLineMaxAbsMs} ms`);
});

test('a near-line syllable is reported but does not change the 2b verdict', () => {
  const row = (label, real, near, depth) => ({ syllable: 1, label, shift: -7, stretch: 0.5, lengthExact: true, probeAnchorErrMs: 1, onsetDepthDb: depth, realAnchorErrMs: real, ...(near === undefined ? {} : { nearLineOnsetErrMs: near }) });
  const rows = [row('moth', 3, undefined, 35.5), row('son', null, -41.8, 9.9)];
  const summary = gridSummary(rows);
  assert.deepEqual(summary.nearLineSyllables, ['son 1 (9.9 dB)']);
  assert.equal(summary.nearLineMaxAbsMs, 41.8);
  assert.equal(summary.realMaxAbsMs, 3);
  const v = criterionVerdicts({ summary, rows })['2b'];
  assert.equal(v.pass, true);
  assert.deepEqual(v.nearLineOver.map((o) => [o.label, o.errMs, o.depthDb]), [['son', -41.8, 9.9]]);
});

test('gridSummary ignores a job with no measurable probe (no lead-in) instead of turning the per-shift max into NaN', () => {
  const row = (shift, probe) => ({ syllable: 1, label: 'x', shift, stretch: 1, lengthExact: true, probeAnchorErrMs: probe, realAnchorErrMs: null });
  const s = gridSummary([row(-7, 1.5), row(-7, NaN), row(0, -2), row(7, NaN)]);
  assert.equal(s.probeMaxAbsByShift[-7], 1.5);
  assert.equal(s.probeMaxAbsByShift[0], 2);
  assert.equal(s.probeMaxAbsByShift[7], null);
  assert.equal(s.probeMaxAbsMs, 2);
  assert.equal(s.probeMeasured, 2);
  // A syllable with no measurable probe at all (the per-syllable table): null, not -Infinity, and 2a is not passed on it.
  const none = gridSummary([row(0, NaN)]);
  assert.equal(none.probeMaxAbsMs, null);
  assert.equal(none.probeMedianAbsMs, null);
  assert.equal(criterionVerdicts({ summary: none, rows: [] })['2a'].pass, false);
});

test('criterionVerdicts: criterion 4 needs every median ratio and the worst ratio under their bounds', () => {
  const summary = { jobs: 1, lengthsExact: 1, probeMaxAbsMs: 1, realScoredSyllables: 0, probeShiftMaxAbsCents: 1 };
  const per = (med, max) => Object.fromEntries([0.5, 1, 3].map((r) => [r, { medianRatio: med, maxRatio: max }]));
  const browser = (med, max) => ({
    page: { crossOriginIsolated: false }, headers: { page: {} }, ready: [{ info: { crossOriginIsolated: false } }],
    nodeParity: { identical: 1, differing: 0 }, consoleWarnings: [], matrix: { configs: [{ name: 'finer HQ reuse', perStretch: per(med, max) }] },
  });
  assert.equal(criterionVerdicts({ summary, browser: browser(0.1, 0.3) })[4].pass, true);
  assert.equal(criterionVerdicts({ summary, browser: browser(0.3, 0.3) })[4].pass, false);
  assert.equal(criterionVerdicts({ summary, browser: browser(0.1, 0.6) })[4].pass, false);
  assert.equal(criterionVerdicts({ summary, browser: browser(0.1, 0.3) })[1].pass, true);
  assert.equal(criterionVerdicts({ summary })[1].pass, null);
  assert.equal(criterionVerdicts({ summary })['2b'].pass, null, 'nothing scored: not judged');
});

test('the f0 tracker reads clip1\'s voice at about 430 Hz, not the 215 Hz subharmonic', { skip }, () => {
  const { sampleRate: sr, channels } = readWav(fs.readFileSync(CLIP));
  const { slices } = trialSlices(channels[0], sr);
  for (const label of ['moth', 'fuck', 'son']) {
    const s = slices.find((x) => x.label === label);
    const f0 = medianF0(s.samples, sr, f0Range(0));
    assert.ok(Math.abs(f0 / 430 - 1) <= 0.1, `${label}: ${f0} Hz`);
  }
});

const C1 = path.join(FIXTURES, 'clip_c1.json');
const SONG = path.join(FIXTURES, 'hyrule_castle.song.json');
const skipC1 = skip || (fs.existsSync(C1) ? false : 'fixtures/clip_c1.json is missing');
const skipApp = skipC1 || (fs.existsSync(SONG) ? false : 'fixtures/hyrule_castle.song.json is missing');

test('the trial is driven by the app\'s hand-checked cuts (clip_c1.json) when present', { skip: skipC1 }, () => {
  const t = loadTrialSyllables();
  assert.equal(t.source, 'fixtures/clip_c1.json');
  assert.deepEqual(t.syllables.map((s) => s.label), CLIP1_SYLLABLES.map((s) => s.label));
  const c1 = JSON.parse(fs.readFileSync(C1, 'utf8'));
  t.syllables.forEach((s, i) => {
    assert.equal(s.anchor, c1.syllables[i].anchor);
    assert.equal(s.start, c1.syllables[i].start);
    assert.equal(s.end, c1.syllables[i].end);
    // An anchor may sit at the start (no lead-in: clip_c1's "of"), never past the end.
    assert.ok(s.start <= s.anchor && s.anchor < s.end, s.label);
    assert.equal(s.prior, CLIP1_SYLLABLES[i].anchor);
  });
  // Without the file, the trial's own table.
  assert.equal(loadTrialSyllables(path.join(FIXTURES, 'no-such-dir')).syllables, CLIP1_SYLLABLES);
});

test('app jobs (clip_c1 one beat each on Hyrule, and "of" held for a bar): exact, uncapped, sounding to the end', { skip: skipApp }, async () => {
  const { sampleRate: sr, channels } = readWav(fs.readFileSync(CLIP));
  const rb = await loadRubberBand(fs.readFileSync(WASM_PATH));
  const lines = [];
  const realLog = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    const app = await appJobs(rb, channels[0], sr);
    assert.deepEqual(app.map((a) => a.scenario), ['one-beat', 'of-held']);
    assert.equal(app[0].jobs.length, 8);
    for (const sc of app) {
      for (const j of sc.jobs) {
        const tag = `${sc.scenario} ${j.label} x${j.stretch}`;
        assert.ok(j.lengthExact, `${tag}: length`);
        assert.equal(j.capped, false, `${tag}: not capped`);
        // Audible about as far as the uniformly stretched input: within one 10 ms
        // window, with a 2 dB level tolerance (22 dB below the peak for the render
        // against 20 dB for the ideal). A tolerance in time would not do: bitch's
        // "tch" sits at -19.3 to -20.8 dB for 50 ms, so a 0.5 dB level change
        // moves its 20 dB line by 40 ms (570 vs 610 ms at 1.02x, also at 0 st).
        // The fade the zero tail caused is covered on synthetic bodies in
        // rubberband.test.js ("keeps sounding to the end of its slot").
        assert.ok(j.audibleEnd22dBMs >= j.idealAudibleEndMs - 10, `${tag}: audible to ${j.audibleEnd22dBMs} ms at -22 dB, ideal ${j.idealAudibleEndMs}`);
      }
    }
    const of1 = app[0].jobs.find((j) => j.label === 'of');
    const of4 = app[1].jobs.find((j) => j.label === 'of');
    // Holding "of" for a bar is the largest stretch the app sends here, beyond the 0.5-3x grid.
    assert.ok(of1.stretch > 3 && of4.stretch > of1.stretch, `of at ${of1.stretch}x and ${of4.stretch}x`);
    assert.ok(app.every((sc) => sc.jobs.every((j) => j.stretch <= of4.stretch)));
    assert.deepEqual(lines.filter((l) => l.startsWith('RubberBand')), [], 'no engine warnings');
  } finally {
    console.log = realLog;
    rb.dispose();
  }
});
