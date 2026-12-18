# Engine trial (milestone 1, spec "Engines")

Status on 2026-12-17: criteria 1, 2 and 4 pass. Criterion 3 (does it sound acceptable) is a listening gate, **pending the user's listen** to `out/engine/listening-sheet.mp3`. The engine is Rubber Band 3.3.0 compiled to WebAssembly (`vendor/rubberband-wasm`), used through `src/engine/rubberband.js`, `fitWorker.js` and `fitClient.js`.

The key-frame map works in this build, so the spec's fallback is **not needed**. That fallback was an even stretch of the whole syllable, with start times solved from the last syllable in a voice back to the first. Every render below pins the anchor with the map in one pass, with no splice.

Setup:
- Windows 11, Intel i9-14900KF (32 threads; timings on this hybrid CPU swing by up to 1.5x between identical runs).
- Node v25.9.0, and Chrome 159 (headless, the installed channel driven by playwright-core).
- `tools/serve.mjs` as the static host, with no special headers.

Rerun everything with `node tools/engine-trial.mjs --browser`. It takes about 140 s.
- `--quick` uses 2 repetitions instead of 5.
- `--headed` shows the browser.
- `--boundaries` prints only the syllable table.

Outputs go to `out/engine/`:
- `trial-results.json`, `browser-results.json` and `trial-tables.md`
- the 72 renders
- the listening sheet

Unit tests: `node --test test/engine/` (34 tests; the clip1 ones skip without `fixtures/`).

## Criteria

| # | Criterion (spec) | Result | Evidence | Numbers |
| --- | --- | --- | --- | --- |
| 1 | Loads and runs in a Web Worker from a plain static host, with no special server headers | **Pass** | `trial/engine.html` renders through `FitClient`. Its module workers fetch `vendor/rubberband-wasm/rubberband.wasm` relative to `fitWorker.js` and compile it with `WebAssembly.compile` from bytes. `tools/engine-trial.mjs --browser` drives Chrome through `tools/lib/browser.mjs` on port 8131. | <ul><li>Page, worker module and wasm were all served with no COOP, COEP, CORP or CORS headers. `crossOriginIsolated` is false in the page and in the workers, and `SharedArrayBuffer` is absent.</li><li>Per worker: wasm 265,101 bytes fetched in 2.8-4.2 ms, compiled in 0.4-0.9 ms, instantiated in 0.2-0.5 ms, then a warm-up render of 59-61 ms. Ready at 64-65 ms; the 3-worker pool was ready in 76 ms.</li><li>The 72 grid renders made in Chrome are **bit-identical to the Node renders (72/72)**.</li><li>0 console warnings or errors, and 0 engine log lines in the workers.</li></ul> |
| 2 | Supports the anchor-pinning time map | **Pass** | One key frame `{leadIn -> leadIn}` in offline mode. The lead-in keeps its length and the body stretches. Measured on all 72 job geometries of the listening grid with a synthetic probe, and on the 5 syllables with a distinct vowel onset. Method: [Measuring the anchor](#measuring-the-anchor). | <ul><li>Probe anchor error: max **4.2 ms**, median 0.7 ms (72 jobs).</li><li>Real vowel onset: max **6.1 ms** (5 syllables x 6 shifted or stretched jobs).</li><li>Without the map (even stretch) the probe error reaches 110.5 ms and the real-onset error 140 ms.</li><li>Synthetic syllables in the unit tests stay within 6 ms at +-7 st and 0.5x-8x.</li></ul> |
| 3 | Sounds acceptable on the eight example syllables at +-7 st and 0.5x-3x | **Pending the user's listen** | `out/engine/listening-sheet.mp3` (and `.wav`): each syllable raw, then its 9 renders. `listening-sheet.txt` lists the start time of every item. Individual renders are `out/engine/NN_label_st±N_xR.wav`. | Objective checks, all on the export config:<ul><li>Lengths exact 72/72.</li><li>Probe pitch error at most **5.0 cents** at +-7 st on all 48 shifted geometries.</li><li>0 engine warnings.</li><li>Real syllables: see [Pitch on the real syllables](#pitch-on-the-real-syllables). Most land within 13 cents, but "er" (#2) reads 23-37 cents flat at +-7 st with formants preserved. Listen for it.</li></ul> |
| 4 | Renders a syllable in well under its own duration | **Pass** | Speed matrix in Node and in the Chrome worker: 8 syllables x 5 repetitions per cell, shift +7 st, formants preserved, after warm-up. | <ul><li>Export config (R3 Finer, reused stretcher) in the Chrome worker: median render time / output duration **0.128 / 0.097 / 0.053** at 0.5x / 1x / 3x, worst **0.19**. That is 24 / 33 / 48 ms median per syllable.</li><li>All 72 grid jobs submitted at once to the 3-worker pool: 0.74 s wall for 38.0 s of audio (0.019).</li><li>Cold first render (no warm-up) 52.8 ms, then 35-39 ms.</li></ul> |

The spec gives the shortest example syllable as about 150 ms. The boundaries derived here make "of" 120 ms.

## Decision: preview and export configs

| | Preview | Export |
| --- | --- | --- |
| Engine | R3 (`EngineFiner`), standard window | R3 (`EngineFiner`), standard window |
| Pitch scale | snapped to p/q with p, q <= 4096 (at most 0.21 cents off) | same |
| Formants | preserved (job default) | preserved |
| Stretcher | one per worker per option set, reset and reused | same |
| Chrome worker cost | ratio 0.05-0.13 median, 0.19 worst | same |

Preview uses the same config as export. The brief asked for two configs, so here is why:
- R3 standard is already far under real time. A typical 300 ms syllable renders in about 30 ms, inside one worker, while the instant detune preview covers the wait.
- Using one config means what the user auditions is bit-for-bit what export writes.

The alternatives:
- **R3 short window** (`engineConfig: {window: 'short'}`) is about 2x faster (ratio 0.03-0.05). Its anchor is looser:
  - probe max 8.9 ms against 4.2 ms;
  - real-onset max 32.1 ms (son +7 st x3) against 6.1 ms.

  Keep it as a fallback for slow machines only.
- **R2** (`EngineFaster`) is disqualified, though it is 2-3x faster:
  - It misplaces the anchor whenever it shifts pitch: probe max 50.4 ms (32.9 ms at +7 st, 50.4 ms at -7 st), against 3.3 ms at 0 st.
  - It logged 16 "draining: shiftIncrement == 0" warnings in 144 renders, even with fresh instances.
  - Its `rubberband_reset` is broken: after a reset, only 31 of 72 renders matched a fresh instance, 15 came out the wrong length and 22 threw.

`ENGINE_PRESETS` in `src/engine/rubberband.js` encodes this. `quality` therefore does not switch between Finer and Faster as ARCHITECTURE "engine/*" suggests (reported as a contract issue).

## What the engine needs (measured, and relied on by `renderFit`)

- **Offline study + process with a one-entry key-frame map.**
  - `set_expected_input_duration`, the time ratio and the pitch scale are set on every render.
  - The output length comes out exact; `renderFit` additionally trims to exactly `leadIn + bodyOut` samples.
  - Debug level 0.
  - Every `malloc` is freed in a `finally`.
- **Small process blocks.**
  - Feeding the whole slice in one `process()` call makes R3 silently drop output above about 1.4x (12,420 of 27,342 samples), with `available()` returning -1.
  - With 1024-sample blocks and `set_max_process_size(ceil(1024 x largest local ratio))`, output is exact with no warnings up to 150x. This held for long bodies; short bodies also need the tail guard below.
  - A max process size equal to the block gives "Forced to increase output buffer" from about 30x.
- **Tail guard.** R3 cannot fully stretch a short segment at the end of the input.
  - Without a guard, renders failed for segments of 2,048 samples or fewer, while 3,000 and 4,410 rendered in full at every ratio tried. The guard uses 4,096 as a margin.
  - A failing render stops at about n + 3,600 samples (at +7 st) or n + 5,500 (at -7 st), whatever was asked.
  - Example: a 46 ms body at 3x returned 12,390 of 12,916 samples.
  - Fix: `renderFit` appends zeros so the stretched segment is at least 4,096 samples (scaled up above 48 kHz). The whole segment, zeros included, keeps one ratio, so the real body still ends exactly at `leadIn + bodyOut`, and the extra output is cut.
  - Padding with a second key frame at the end does not work: R3 then fails to reach large ratios inside the segment.
  - Cost: the zeros are stretched too. A 46 ms body at 3x costs a few ms. A near-empty body at 64x costs 260-300 ms (see open questions).
  - On clip1 only "of" (3,881-sample body) is padded, as a precaution rather than out of need. Its probe anchor and shift numbers were the same before and after the guard.
- **Stretch cap.** The segment after the anchor is stretched at most 64x (`MAX_SEGMENT_RATIO`).
  - A longer request is rendered at 64x, faded over 5 ms, and filled with silence to the exact length.
  - Only a near-empty body can hit this: a 20 ms body holds at most 1.28 s.
  - The engine's own limit (max process size 524,288 with 1024-sample blocks) would allow about 512x, so 64 is a choice.
- **Minimum body.** The engine always renders at least 4 body samples and trims afterwards. A 0-1 sample body makes R3 log "outhop calculated as: 0".
- **Pitch scale snapping.** R3's resampler is 2-4x slower on ratios it cannot express as a small fraction:
  - 2^(7/12): 75-90 ms for one syllable;
  - 442/295, 0.002 cents away: 29 ms.

  The scale is snapped to the best p/q with p, q <= 4096, which costs at most 0.21 cents over +-36 st (unit-tested on every 0.001 st). Worst error and median render time by term limit:

  | Max term | Worst error | Median render |
  | --- | --- | --- |
  | 64 | 14.6 cents | 19.3 ms |
  | 1024 | 0.85 cents | 19.3 ms |
  | 4096 | 0.21 cents | 21.1 ms |
  | 16384 | 0.05 cents | 29.9 ms |
  | exact | 0 | 48.3 ms |

  Snapping also keeps the wasm heap at 16 MB. The unsnapped configs grow it to 74-82 MB, and it never shrinks.
- **Reset and reuse.**
  - `rubberband_reset()` clears the key-frame map. Without setting the map again, a reused stretcher's onset drifted 151 ms at 3x and 373 ms at 8x.
  - With the map set again on every render, a reset R3 stretcher is bit-identical to a fresh one: 72/72 on clip1 renders, plus the unit tests.
  - Reuse saves 0-5% (Node 24.9 / 34.1 / 46.0 ms against 25.8 / 33.8 / 47.2 ms fresh, within noise), but it costs nothing and avoids allocation churn, so it stays on for R3.
  - R2 is never reused, because its reset is broken (see above).
- **The pitch option has no effect offline.** HighQuality and HighSpeed produced bit-identical output in 48 of 48 compared jobs, and their timings match. It is not a knob.
- **Identity fast path.** Natural length with no shift returns a copy without touching the engine.
- **Warm-up.** V8 compiles wasm with its baseline tier first.
  - In the Chrome worker with no warm-up, the first render took 52.8 ms and the same job then settled at 35-39 ms. An earlier quick run measured 72.9 ms.
  - The worker therefore renders one 150 ms synthetic syllable after loading. It took 59-61 ms in the final run and 82-88 ms in the quick run, off the critical path.
- **Why earlier measurements said 70-120 ms per render:** unsnapped pitch plus a cold JIT. With unsnapped pitch the Chrome worker medians are 72-93 ms (ratio up to 0.92 worst), and the cold first render is 53 ms (73 ms in an earlier quick run).

## Measuring the anchor

Two measures, because finding "the" vowel onset in connected speech is ambiguous.

1. **Probe (all 72 jobs).**
   - For each job, a synthetic signal with the same length and lead-in is rendered with the same settings: band noise at -40 dBFS up to `leadIn`, then a 200 Hz 10-harmonic tone with a 1 ms ramp.
   - The onset is the first upward crossing of the midpoint (in dB) between the quietest frame before the anchor and the loudest after it. The envelope is 250-3500 Hz, with 4 ms RMS windows on a 0.5 ms hop.
   - Error = output onset minus input onset. This measures the engine's time map for exactly that job geometry.
2. **Real onset (syllables with an onset of at least 10 dB).**
   - Scored: moth 35.7 dB, fuck 17.9, bitch 20.6, er #2 12.0, son 10.8. Not scored: er #4, of and a, where voicing runs straight through the anchor (6.6-9.5 dB).
   - The same level-crossing onset is compared against the render with the **same shift at 1x**, where the map is the identity. At shift 0 that is the input itself.
   - The same-shift reference is needed because a pitch shift moves a level crossing by itself: son at +7 st and 1x moves 37 ms with or without a map.

An earlier steepest-rise detector reported errors up to 144 ms (median 7.9 ms). Under pitch shift it picked different rises in the input and the output, so it could not tell engine error from detector error. It was replaced by the two measures above.

| Config | Probe max / median (ms) | Probe max at -7 / 0 / +7 st | Real-onset max (ms) | Probe shift max (cents) | Engine log lines (144 renders) |
| --- | --- | --- | --- | --- | --- |
| R3 Finer (export, preview) | 4.2 / 0.7 | 4.2 / 1.1 / 1.8 | 6.1 | 5.0 | 0 |
| R3 Finer, short window | 8.9 / 1.3 | 8.9 / 1.5 / 2.2 | 32.1 | 2.4 | 0 |
| R2 Faster | 50.4 / 6.7 | 50.4 / 3.3 / 32.9 | 30.7 | 4.4 | 16 |
| R3 Finer, no key-frame map | 110.5 / 13.9 | 110.5 / 108.6 / 106.7 | 140.0 | 4.9 | 0 |

## Pitch on the real syllables

The shift is verified exactly on the probe: at most 5.0 cents error on all 48 shifted geometries of the export config.

On the real syllables, the applied shift is measured as follows:
- Each voiced output frame's f0 is compared with the f0 of the input frame the map says it came from.
- Only frames after the anchor are used, from an autocorrelation tracker with 30 ms frames, a 10 ms hop and confidence 0.6.
- Errors are folded into an octave-wide window around the expected shift, and the median is taken over at least 5 frames.
- Shift-0 stretched renders read at most 7.8 cents, which is the tracker's noise floor.

| Outcome (48 shifted renders) | Count |
| --- | --- |
| Within 30 cents | 29 (median 8.6 cents) |
| Over 30 cents | 6 |
| Not measurable (fewer than 5 confident frames: "a", most of "of", some 0.5x renders) | 13 |

The renders over 30 cents:
- **er (#2) +7 st** reads -35 to -37 cents at all three stretches, and **-7 st** reads -23 to -25 cents.
  - With formant preservation off, the same jobs read -3 to +9 cents. The engine's formant processing on this rhotic vowel is involved.
  - This trial does not separate a real flat pitch from tracker bias under a reshaped spectrum: the probe, with formants preserved, is exact.
  - The same pattern appears at +12 st:
    - moth reads -15 to -25 cents with formants preserved and +1 to +6 without;
    - son reads +490 to +499 cents with formants preserved (a 4:3 harmonic mis-pick by the tracker) and +4 to +6 without.
  - Listen to er (#2) in the sheet.
- **fuck -7 st x0.5** reads 489 cents (7 frames) and **fuck +7 st x0.5** reads 36 cents (7 frames). Both are short renders, and fuck at 1x and 3x reads -21 to +11 cents.
- **of -7 st x3** reads 342 cents (9 frames, all of them octave-folded). "of" has a weak, doubled fundamental: the input tracks at 397 Hz against the voice's ~215 Hz.

Shift on the real syllables is therefore not claimed as verified, beyond the 29 renders that read within 30 cents.

## Syllables of clip1

Boundaries and anchors were derived for this trial from clip1's own envelope, not from the speech module, and are recorded with their evidence in `CLIP1_SYLLABLES` in `tools/engine-trial.mjs`.
- clip1 starts at vox_full 2.600 s.
- The Whisper word times are wrong for the early words (MOTHER 0.02-0.36, FUCKIN 0.46-0.89, SON 1.187); BITCH at 2.535 agrees.
- Anchors are read by hand as the voicing onset. The automatic detector (steepest rise of the 250-3500 Hz envelope) agrees within 10 ms on moth, son, of and bitch, and lands 30-90 ms late inside the vowel on the others.
- The speaker's f0 is about 215 Hz with a weak fundamental. A 60-600 Hz search picks about 430 Hz, so the tracker searches 65-400 Hz.

| # | Label | Start s | End s | Length ms | Anchor s | Detector s | Prior s | f0 Hz |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | moth | 0.440 | 0.795 | 355 | 0.476 | 0.468 | 0.475 | 226.6 |
| 2 | er | 0.795 | 1.160 | 365 | 0.813 | 0.859 | 0.81 | 310.9 |
| 3 | fuck | 1.160 | 1.487 | 327 | 1.240 | 1.317 | 1.23 | 219.3 |
| 4 | er | 1.487 | 1.690 | 203 | 1.506 | 1.597 | 1.53 | 213.0 |
| 5 | son | 1.690 | 2.085 | 395 | 1.784 | 1.785 | 1.84 | 214.6 |
| 6 | of | 2.085 | 2.205 | 120 | 2.117 | 2.125 | - | 397.4 |
| 7 | a | 2.205 | 2.440 | 235 | 2.224 | 2.255 | - | 219.5 |
| 8 | bitch | 2.440 | 3.390 | 950 | 2.538 | 2.548 | 2.55 | 237.2 |

The f0 column is the whole-slice median and inherits the tracker's harmonic mis-picks: "er" #2 reads 311 Hz and "of" 397 Hz, against a voice at about 215 Hz.

Per syllable, export config, 9 renders each:

| # | Label | Onset depth dB | Lengths exact | Probe anchor max ms | Real anchor max ms | Probe shift max cents | Real shift measured / max cents |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | moth | 35.7 | 9/9 | 3.8 | 3.2 | 0.2 | 6/6, 12.4 |
| 2 | er | 12.0 | 9/9 | 1.4 | 1.8 | 0.1 | 5/6, 36.8 |
| 3 | fuck | 17.9 | 9/9 | 1.8 | 6.1 | 0.1 | 6/6, 489.1 |
| 4 | er | 6.6 | 9/9 | 1.5 | not scored | 0.2 | 5/6, 9.7 |
| 5 | son | 10.8 | 9/9 | 4.2 | 5.5 | 0.1 | 6/6, 15.5 |
| 6 | of | 6.6 | 9/9 | 1.1 | not scored | 5.0 | 2/6, 341.9 |
| 7 | a | 9.5 | 9/9 | 1.8 | not scored | 0.2 | 0/6, - |
| 8 | bitch | 20.6 | 9/9 | 2.8 | 4.0 | 0.0 | 5/6, 12.6 |

## Speed matrix

Shift +7 st, formants preserved. Each cell covers the 8 syllables x 5 repetitions, after 2 warm-up passes.
- ms is the render time: in the Chrome table, inside the worker. The round trip through `FitClient` adds 0.2-0.5 ms.
- The ratio is render time / output duration.
- p90 is dominated by "bitch" (950 ms).
- The R2 "reuse" rows force reuse (`reuse: 'always'`) so the cell is timed, but their output is invalid: 25 of 120 renders threw and others came out the wrong length. `renderFit` never reuses R2.

### Chrome 159 module worker (time inside the worker)

| Config | 0.5x median ms (p90) | 1x median ms (p90) | 3x median ms (p90) | Median ratio 0.5x / 1x / 3x | Worst ratio |
| --- | --- | --- | --- | --- | --- |
| finer HQ fresh | 25.3 (52.7) | 33.6 (76.2) | 46.2 (114.4) | 0.131 / 0.099 / 0.052 | 0.241 |
| **finer HQ reuse (export, preview)** | 24.1 (50.6) | 32.6 (75.7) | 47.7 (115.0) | 0.128 / 0.097 / 0.053 | 0.192 |
| finer HS fresh | 25.4 (52.8) | 34.5 (76.6) | 48.3 (115.0) | 0.133 / 0.100 / 0.053 | 0.217 |
| finer HS reuse | 24.8 (52.5) | 34.1 (76.9) | 46.9 (117.5) | 0.129 / 0.099 / 0.053 | 0.203 |
| faster HQ fresh | 11.0 (24.3) | 12.4 (28.8) | 27.7 (72.0) | 0.058 / 0.037 / 0.031 | 0.080 |
| faster HQ reuse (forced, invalid output) | 10.6 (23.5) | 13.1 (28.8) | 29.4 (33.9) | 0.060 / 0.041 / 0.031 | 0.079 |
| faster HS fresh | 11.2 (24.5) | 12.4 (28.7) | 28.8 (71.9) | 0.058 / 0.037 / 0.030 | 0.083 |
| faster HS reuse (forced, invalid output) | 10.7 (24.1) | 13.0 (29.1) | 28.9 (33.2) | 0.058 / 0.041 / 0.030 | 0.082 |
| finer HQ reuse, short window | 9.6 (19.4) | 13.3 (29.3) | 26.8 (65.3) | 0.050 / 0.039 / 0.028 | 0.086 |
| finer HQ reuse, unsnapped pitch | 71.8 (94.3) | 79.1 (122.5) | 93.3 (157.6) | 0.377 / 0.257 / 0.109 | 0.916 |
| faster HQ fresh, unsnapped pitch | 67.9 (79.9) | 63.5 (75.1) | 71.5 (115.1) | 0.356 / 0.203 / 0.083 | 0.926 |

### Node v25.9.0

| Config | 0.5x median ms (p90) | 1x median ms (p90) | 3x median ms (p90) | Median ratio 0.5x / 1x / 3x | Worst ratio |
| --- | --- | --- | --- | --- | --- |
| finer HQ fresh | 25.8 (53.6) | 33.8 (77.3) | 47.2 (117.2) | 0.135 / 0.101 / 0.053 | 0.240 |
| **finer HQ reuse (export, preview)** | 24.9 (52.5) | 34.1 (77.3) | 46.0 (114.7) | 0.131 / 0.100 / 0.052 | 0.209 |
| finer HS fresh | 25.9 (52.4) | 35.5 (78.2) | 47.2 (115.4) | 0.135 / 0.102 / 0.054 | 0.217 |
| finer HS reuse | 24.5 (51.2) | 33.8 (76.1) | 48.0 (113.8) | 0.127 / 0.098 / 0.052 | 0.211 |
| faster HQ fresh | 11.0 (24.1) | 12.5 (28.2) | 26.4 (70.5) | 0.058 / 0.037 / 0.030 | 0.079 |
| faster HQ reuse (forced, invalid output) | 10.5 (23.4) | 12.8 (28.7) | 29.1 (33.8) | 0.058 / 0.040 / 0.031 | 0.078 |
| faster HS fresh | 11.0 (24.0) | 12.4 (28.5) | 27.1 (72.1) | 0.058 / 0.036 / 0.031 | 0.079 |
| faster HS reuse (forced, invalid output) | 10.3 (23.2) | 12.7 (28.3) | 28.5 (33.8) | 0.058 / 0.039 / 0.030 | 0.076 |
| finer HQ reuse, short window | 9.7 (19.6) | 13.5 (29.0) | 24.8 (62.8) | 0.050 / 0.040 / 0.028 | 0.083 |
| finer HQ reuse, unsnapped pitch | 75.8 (94.2) | 91.0 (121.6) | 85.9 (153.3) | 0.408 / 0.275 / 0.101 | 1.002 |
| faster HQ fresh, unsnapped pitch | 52.1 (65.7) | 57.4 (69.9) | 72.4 (110.9) | 0.275 / 0.176 / 0.085 | 0.688 |

## FitClient in Chrome

- **Pool.** `hardwareConcurrency` is 32 here, so the pool has 3 workers (the default is `min(3, hardwareConcurrency - 1)`, raised to at least 2). At most 2 run 'ahead' jobs, so one worker is always free for 'now'.
- **Priority.** 24 'ahead' jobs were queued; each takes about 36 ms, and the last waited 409 ms. Three 'now' jobs were then submitted one after another, with 20-22 'ahead' jobs still queued. Each 'now' job **waited 0 ms** and returned in 17-33 ms.
- **De-duplication.** The same job was requested three times while in flight ('ahead', then 'now' twice). It rendered once, the other two requests shared the result, and all three promises resolved to the same array.
- **Cache.** A hit resolves without a worker (measured 0 ms). The LRU is byte-capped (256 MiB by default) and keyed by `fitJobKey`.
- **Memory.**
  - Workers that only ran the shipping config stayed at 16 MiB of wasm memory.
  - Worker 0, which also ran the unsnapped speed-matrix configs, grew to 75 MiB. That is the resampler's filter tables, and wasm memory never shrinks.
  - In Node, 240 repeated renders of the shipping config leave memory unchanged (unit test).
- **Engine log.** No worker logged an engine line during the Chrome trial.
- **Engine log in Node.** The only engine log lines are the R2 ones: 16 in its anchor grid with fresh instances, and 16 in the forced-reuse correctness check.

## Listening sheet (criterion 3)

`out/engine/listening-sheet.mp3` (61.0 s; `.wav` alongside) holds 80 items with 250 ms gaps, in syllable order. Each syllable plays raw first, then shift -7, 0 and +7 st, each at 0.5x, 1x and 3x. The items have 4 ms fades.

`listening-sheet.txt` gives the start time of every item. Listen especially for:
- "er" (#2) at +-7 st (possibly flat);
- "of", the shortest syllable, at 120 ms;
- the 3x renders of "a" and "of", whose vowels have no clear onset.

## Open items

- Criterion 3 needs the user's listen.
- The tail guard stretches its zero padding with the body, so a near-empty body (under about 6 ms) at 64x costs 260-300 ms to render. That is longer than the audio it keeps. Real syllables do not reach this, but a mis-set anchor at the very end of a slice would.
- Pitch accuracy on bodies shorter than about 50 ms was not characterised: the probe reads 10-19 cents there at +7 st, where its own tone is very short.
