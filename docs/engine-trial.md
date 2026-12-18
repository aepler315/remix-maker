# Engine trial (milestone 1, spec "Engines")

Status on 2026-12-18, from one run of `node tools/engine-trial.mjs --browser` on the current `fixtures/clip_c1.json` cut:

| # | Criterion | Verdict |
| --- | --- | --- |
| 1 | Runs in a Web Worker from a plain static host | **Pass** |
| 2a | Anchor-pinning time map: implemented, and the engine's time map is within 6 ms on every measurable job | **Pass** (3.8 ms) |
| 2b | Real vowel onsets stay within 10 ms on the scored syllables | **Fail** (14.3 ms, "fuck" at -7 st; see [criterion 2b](#criterion-2b-why-fuck-at--7-st-fails)). son, 0.13 dB under the scoring line and so not scored, would read 41.8 ms ([son](#son-just-under-the-scoring-line)) |
| 3 | Sounds acceptable | **Pending the user's listen**; its objective checks pass |
| 4 | Renders well under real time | **Pass** (worst render 0.35 of its duration) |

The engine is Rubber Band 3.3.0 compiled to WebAssembly (`vendor/rubberband-wasm`), used through `src/engine/rubberband.js`, `fitWorker.js` and `fitClient.js`.

The key-frame map works in this build, so the spec's fallback (an even stretch of the whole syllable, with start times solved from the last syllable in a voice back to the first) is **not needed**. Every pinned render below places the anchor with the map in one pass, with no splice.

The verdicts are computed by `criterionVerdicts()` in `tools/engine-trial.mjs` from the bounds in `CRITERIA`, and written to `out/engine/trial-results.json` (`verdicts`) and the top of `out/engine/trial-tables.md`. `test/engine/trial.test.js` slices and measures through the same functions (`trialSlices`, `renderGrid`, `gridSummary`, `criterionVerdicts`), so it cannot report a different geometry or verdict. It lists the renders over the 2b bound (`KNOWN_REAL_ONSET_OVER`) and the unscored near-line renders over it (`KNOWN_NEAR_LINE_OVER`, son): if either set changes, the test fails until the lists and this document are updated together.

Setup:
- Windows 11, Intel i9-14900KF (32 threads; timings on this hybrid CPU swing by up to 1.5x between identical runs).
- Node v25.9.0, and Chrome 159 (headless, the installed channel driven by playwright-core).
- `tools/serve.mjs` as the static host, with no special headers.

Rerun everything with `node tools/engine-trial.mjs --browser`. It took 134 s.
- `--port N` serves the Chrome half on port N (default 8131; this run used 8308).
- `--quick` uses 2 repetitions instead of 5; `--reps N` sets them.
- `--headed` shows the browser.
- `--boundaries` prints only the syllable table.
- `--sheet` writes only the listening renders, app jobs and sheet (`listening-results.json`), leaving the timing and anchor tables as the last full run wrote them. The `listening-results.json` in `out/engine/` is from a `--sheet` run straight after this run, on the same cut: its 72 renders are hash-identical to this run's.

Outputs go to `out/engine/`:
- `trial-results.json`, `browser-results.json` and `trial-tables.md`
- the 72 grid renders, and the app-job renders (`app_*.wav`)
- the listening sheet

Unit tests: `node --test test/engine/*.test.js` (46 tests; the clip1 ones skip without `fixtures/`).

## Criteria

Bounds are the values of `CRITERIA` in `tools/engine-trial.mjs`.

| # | Criterion (spec) | Bound | Result | Evidence | Numbers |
| --- | --- | --- | --- | --- | --- |
| 1 | Loads and runs in a Web Worker from a plain static host, with no special server headers | No COOP, COEP, CORP or CORS header on page, worker module or wasm; `crossOriginIsolated` false in page and workers; every worker ready; Chrome renders bit-identical to Node on all 72 grid jobs; 0 console warnings or errors | **Pass** | `trial/engine.html` renders through `FitClient`. Its module workers fetch `vendor/rubberband-wasm/rubberband.wasm` relative to `fitWorker.js` and compile it with `WebAssembly.compile` from bytes. `tools/engine-trial.mjs --browser` drives Chrome through `tools/lib/browser.mjs`. | <ul><li>No such headers; `crossOriginIsolated` false and `SharedArrayBuffer` absent in the page and all 3 workers.</li><li>Per worker: wasm 265,101 bytes fetched in 2.3-2.6 ms, compiled in 0.4-0.8 ms, instantiated in 0.2-0.8 ms, then a warm-up render of 53.9-55.3 ms. Ready at 58.0-59.0 ms; the 3-worker pool was ready in 68.2 ms.</li><li>Chrome renders **bit-identical to Node: 72/72**.</li><li>0 console warnings or errors, and 0 engine log lines in the workers.</li></ul> |
| 2a | Supports the anchor-pinning time map: the map is implemented, and the engine places the anchor where it should | Probe anchor error at most **6 ms** on every measurable job | **Pass** | One key frame `{leadIn -> leadIn}` in offline mode (`renderFit`). The lead-in keeps its length and the body stretches. Measured with a synthetic probe on every job geometry of the grid. Method: [Measuring the anchor](#measuring-the-anchor). | <ul><li>Probe anchor error: max **3.8 ms**, median 0.4 ms, over 63 of the 72 jobs.</li><li>The 9 "of" jobs are not measured: the current cut puts its anchor at its start, so it has no lead-in, `renderFit` does not pin it (`pin` needs `leadIn > 0`), and the even stretch is already the right map.</li><li>Without the map (even stretch) the probe error reaches 105.5 ms.</li><li>Synthetic syllables in the unit tests stay within 6 ms at +-7 st and 0.5x-8x.</li></ul> |
| 2b | The same, on real speech: the vowel onset of the real syllables | Real-onset error at most **10 ms** on every scored render (syllables with an onset of at least 10 dB) | **Fail** | The level-crossing onset of each render against the render with the same shift at 1x. Scored: moth (35.5 dB), er #2 (11.4), fuck (16.0), bitch (13.4). Not scored: er #4 (6.9 dB), son (9.9), a (5.1), and "of" (no lead-in). | <ul><li>Real-onset error: max **14.3 ms** (fuck -7 st x0.5); fuck -7 st x3 reads 11.8 ms. The other 34 scored renders are within 9.7 ms (bitch +7 st x0.5: -9.65 ms).</li><li>The probe on the same two fuck jobs reads about 1 ms.</li><li>Without the map the real-onset error reaches 54.8 ms.</li><li>**Near the line, not scored:** son's onset is 9.9 dB, 0.13 dB under the 10 dB line. Measured the same way it reads **-41.8 ms** at -7 st x0.5 and **+25.6 ms** at 0 st x3 (its other 7 renders within 2.2 ms). If a small change to the cut or the envelope put son over the line, 2b would read about 42 ms with a different cause. See [below](#son-just-under-the-scoring-line).</li></ul> |
| 3 | Sounds acceptable on the eight example syllables at +-7 st and 0.5x-3x | A human listen. Objective part: lengths exact on all 72 jobs, probe pitch error at most **6 cents** on every shifted job, 0 engine warnings | **Pending the user's listen**; objective part **passes** | `out/engine/listening-sheet.mp3` (and `.wav`): the app jobs first, then each syllable raw and its 9 renders. `listening-sheet.txt` lists the start time of every item. Individual renders are `out/engine/NN_label_st±N_xR.wav`. | <ul><li>Lengths exact 72/72.</li><li>Probe pitch error at most **2.0 cents** on all 48 shifted geometries.</li><li>0 engine warnings.</li><li>Real syllables: see [Pitch on the real syllables](#pitch-on-the-real-syllables). 29 of the 37 measurable renders read within 30 cents; "er" (#2) reads 69-94 cents flat at 5 of its 6 shifted renders, and is the one to listen for.</li></ul> |
| 4 | Renders a syllable in well under its own duration | Export config in the Chrome worker: median render time / output duration at most **0.25** at each stretch, and at most **0.5** for every single render. (Chosen so that a typical render finishes within a quarter of the syllable it replaces, and none takes more than half; the spec gives no number.) | **Pass** | Speed matrix in Node and in the Chrome worker: 8 syllables x 5 repetitions per cell, shift +7 st, formants preserved, after warm-up. | <ul><li>Export config (R3 Finer, reused stretcher) in the Chrome worker: median ratio **0.144 / 0.109 / 0.058** at 0.5x / 1x / 3x, worst **0.345**. That is 27.0 / 37.7 / 53.6 ms median per syllable.</li><li>All 72 grid jobs submitted at once to the 3-worker pool: 0.776 s wall for 36.89 s of audio (0.021).</li><li>Cold first render (no warm-up) 59.1 ms, then 36.8-41.4 ms.</li></ul> |

The spec gives the shortest example syllable as about 150 ms. In the current cut "of" is 85 ms, all of it body (anchor at its start): listen to it knowing that.

### Criterion 2b: why "fuck" at -7 st fails

- The engine's time map is not the cause: the probe with the same geometry and settings reads within 1.2 ms (fuck's per-syllable probe max is 2.2 ms).
- The anchor's position drives it. The current cut puts fuck's anchor at 1.248 s, just after the steepest vowel rise (1.237-1.247 s) and 11 ms after the acoustic vowel onset (1.237 s +-10 ms in `.smoke/accept/m2-truth/truth.json`). With the gate's start and end and only the anchor moved, the two jobs read 1.2 / -0.5 ms at 1.240 s and 0.8 / -0.9 ms at 1.244 s, against 14.3 / 11.8 ms at 1.248 s (`.smoke/fix/engine-doc/fuck-anchor.mjs`). The probe reads within 2.8 ms at every one of those anchors.
- So the failure on fuck is a 12-14 ms shift of the level crossing when the anchor sits past the rise, under a -7 st shift plus a stretch, measured against the same shift at 1x. Moving the anchor is the speech track's call; whether the current one is audible is part of the listen. The verdict stays Fail against the 10 ms bound; this document does not widen the bound to pass it.
- fuck is not the whole story: see son, next.

### son, just under the scoring line

son is not scored because its onset rises 9.873 dB, 0.13 dB under `MIN_ONSET_DEPTH_DB` (10). The trial still measures every syllable within `NEAR_LINE_DB` (1 dB) of the line and reports it, unjudged: `nearLineOnsetErrMs` per row, `nearLineSyllables` and `nearLineMaxAbsMs` in the summary, `nearLineOver` in the 2b verdict, and a "Near the scoring line" table in `trial-tables.md`. son is the only such syllable on this cut.

| son (9.9 dB) | x0.5 | x1 | x3 |
| --- | --- | --- | --- |
| -7 st | **-41.8 ms** | 0 (reference) | 0.1 ms |
| 0 st | 2.2 ms | 0 (reference) | **+25.6 ms** |
| +7 st | 1.7 ms | 0 (reference) | 1.4 ms |

- These are the largest real-onset errors in the grid, larger than fuck's. At 0 st the reference is the unshifted input.
- The engine's map is not the cause here either: son's probe max is 3.7 ms over its 9 jobs.
- A shallow onset (under 10 dB) is where the level-crossing measure is least reliable, which is why the line exists. Whether the onset audibly moves is part of the listen.
- If a change to the cut or the envelope moves son over the line, 2b would fail on about 42 ms with a different cause from fuck's. `test/engine/trial.test.js` pins both lists (`KNOWN_REAL_ONSET_OVER` and `KNOWN_NEAR_LINE_OVER`), so either change fails the test until the lists and this document are updated together.

## Decision: preview and export configs

| | Preview | Export |
| --- | --- | --- |
| Engine | R3 (`EngineFiner`), standard window | R3 (`EngineFiner`), standard window |
| Pitch scale | snapped to p/q with p, q <= 4096 (at most 0.21 cents off) | same |
| Formants | preserved (job default) | preserved |
| Stretcher | one per worker per option set, reset and reused | same |
| Chrome worker cost | ratio 0.058-0.144 median, 0.345 worst | same |

Preview uses the same config as export. The brief asked for two configs, so here is why:
- R3 standard is already far under real time. A typical 350 ms syllable renders in about 38 ms, inside one worker, while the instant detune preview covers the wait.
- Using one config means what the user auditions is bit-for-bit what export writes.

The alternatives:
- **R3 short window** (`engineConfig: {window: 'short'}`) is about 2x faster (median ratio 0.030-0.058). Its time map is looser:
  - probe max 11.0 ms against 3.8 ms (11.0 at -7 st);
  - real-onset max 12.5 ms against 14.3 ms; it also fails the 10 ms bound.

  Keep it as a fallback for slow machines only.
- **R2** (`EngineFaster`) is disqualified, though it is about 2x faster:
  - It misplaces the anchor whenever it shifts pitch: probe max 82.4 ms (39.3 ms at +7 st, 82.4 ms at -7 st), against 1.7 ms at 0 st.
  - It logged 48 "draining: shiftIncrement == 0" warnings in its 144 anchor-grid renders, with fresh instances.
  - Its `rubberband_reset` is broken: after a reset, only 17 of 72 renders matched a fresh instance; 23 came out the wrong length and 8 threw. (The counts move between runs and cuts; the earlier cut gave 30 of 72, 15 and 21.)

`ENGINE_PRESETS` in `src/engine/rubberband.js` encodes this. `quality` therefore does not switch between Finer and Faster. ARCHITECTURE's "Settled decisions" (the Engine entry) already records this; the older "engine/*" line that says `quality` selects Finer or Faster is superseded by it.

## What the engine needs (relied on by `renderFit`)

The first five items were measured while building `renderFit` (not rerun by the gate); the numbers in the later items are from this run unless marked.

- **Offline study + process with a one-entry key-frame map.**
  - `set_expected_input_duration`, the time ratio and the pitch scale are set on every render.
  - The output length comes out exact; `renderFit` additionally trims to exactly `leadIn + bodyOut` samples.
  - Debug level 0.
  - Every `malloc` is freed in a `finally`.
  - With no lead-in (anchor at the slice start, as clip_c1's "of") there is nothing to pin: the map is left empty and the whole slice stretches evenly.
- **Small process blocks.**
  - Feeding the whole slice in one `process()` call makes R3 silently drop output above about 1.4x (12,420 of 27,342 samples), with `available()` returning -1.
  - With 1024-sample blocks and `set_max_process_size(ceil(1024 x largest local ratio))`, output is exact with no warnings.
  - A max process size equal to the block gives "Forced to increase output buffer" from about 30x.
- **Tail extension.** R3 cannot fully stretch a short segment at the end of the input, and fades out wherever its analysis windows run into the end of the input.
  - Without a guard, segments of 2,048 samples or fewer stopped at about n + 3,600 samples (at +7 st) or n + 5,500 (at -7 st), whatever was asked: a 46 ms body at 3x returned 12,390 of 12,916 samples.
  - Fix: every render appends a tail extension of continuing signal after the body (`fillTail`): a pitch period of the body's end looped, or a mirror where it is unvoiced. It is at least `TAIL_EXTEND` (1,024) samples and long enough that the stretched segment reaches `TAIL_GUARD` (4,096) samples (both scaled up above 48 kHz). So every render is padded (`lastRender.pad >= 1024`).
  - The whole segment, extension included, keeps one ratio, so the real body still ends exactly at `leadIn + bodyOut`, and the extra output is cut.
  - Zeros in place of the extension (`engineConfig: {tail: 'zero'}`, kept for the trial only) fix the length but not the fade: on an earlier 37 ms cut of "of" at 19x the zero tail was audible for 550 of 725 ms. On the current 85 ms "of" (9.0x and 36.1x) the zero tail and the extension both sound to the end (760 of 767 ms, 3,070 of 3,078 ms). The fade is covered on synthetic bodies by `rubberband.test.js`.
  - Padding with a second key frame at the end does not work: R3 then fails to reach large ratios inside the segment.
  - Cost follows the engine's output, extension included (41-64 ms of render per second of output in the app jobs): the "of"-held app job renders 3.08 s in 127.4 ms (0.041).
- **Stretch cap and engine budget.** The segment after the anchor is stretched at most `MAX_SEGMENT_RATIO` = 500x, divided by the pitch scale when shifting up (250x at +12 st). That sits just under R3's own limits: its effective stretch (time ratio x pitch scale) cannot pass 512, and it refuses a max process size over 524,288.
  - The engine output is also budgeted: at most `MAX_TAIL_OVERHEAD` (4) x the requested output, never less than `ENGINE_FLOOR_SECONDS` (6 s), never more than `MAX_ENGINE_SECONDS` (60 s).
  - A request past either limit is rendered up to it, faded over 5 ms (`CAP_FADE_MS`), and filled with silence to the exact length. `lastRender.capped` and `lastRender.segOut` report it. A 37 ms body fills at most 18.5 s unshifted; the current 85 ms "of" about 42 s.
  - The arithmetic lives in one pure function, `fitSegmentOf(job)` (engine/rubberband.js), which `renderFit` itself uses. Everything that predicts the cap calls it rather than repeating it: the renderer's `fitCapOf(job)` and `cappedFor(entry)` (audio/renderer.js; a flag a FitClient result reports itself wins over the prediction), core's `stretchCap` / `capWarning` (core/warnings.js: "capped at Nx, silent after X s"), and the exporter, which adds a warning per capped placement.
  - **The app surfaces it** (acceptance defect M5, fixed). In the editor a capped block is darkened from where its render goes silent to the end of its slot, with a red edge at that point; its warning list leads with the cap badge ("capped at Nx, silent after X s", `rules.js capBadge`, replacing core's equivalent line so the cap is listed once); and the fit chip adds "· N capped" with an explanation in its title. On the earlier 37 ms cut of "of", a Stretch slot planned at 966x over 36.08 s sounded for 17.2 s and was then silent while the badge only read "stretch 966x"; the mechanism above would now mark that case (cap badge in the hover readout and inspector, darkened block end), though it was not re-rendered for this document. No app job in this trial is capped.
  - **Reuse after a cap.** `rubberband_reset()` keeps the last ratio and pitch scale, so setting either one first on a reused stretcher would briefly pair it with the other one from the previous job (after a capped +12 st render, about 352x x the old scale 2 = about 704x; after a capped 0 st render at about 500x, a new scale 2 gives about 1000x), past R3's 512, and R3 would log `Ratio yields ideal inhop < minimum, results may be suspect`. `renderFit` therefore sets a reused stretcher's time ratio back to 1, then the new pitch scale, then the new time ratio (a fresh stretcher starts at 1 and 1), so ratio x scale stays inside the limit at every step. The output was bit-identical either way (`.smoke/integ/engine-audio/hashes.mjs`); the change only removes the log line.
- **Minimum body.** The engine always renders at least 4 body samples and trims afterwards. A 0-1 sample body makes R3 log "outhop calculated as: 0".
- **Pitch scale snapping.** R3's resampler is 2-4x slower on ratios it cannot express as a small fraction (measured while building it):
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

  Snapping also keeps the wasm heap small: workers that only ran the shipping config stayed at 16 MiB. The unsnapped configs grew worker 0 to 75 MiB, and wasm memory never shrinks.
- **Reset and reuse.**
  - `rubberband_reset()` clears the key-frame map. Without setting the map again, a reused stretcher's onset drifted 151 ms at 3x and 373 ms at 8x (measured while building it).
  - With the map set again on every render, a reset R3 stretcher is bit-identical to a fresh one: 72/72 on the grid renders, plus the unit tests.
  - Reuse saves 1-3% (Node 26.0 / 36.0 / 50.8 ms against 26.6 / 36.8 / 51.4 ms fresh, within noise), but it costs nothing and avoids allocation churn, so it stays on for R3.
  - R2 is never reused, because its reset is broken (see above).
- **The pitch option has no effect offline.** HighQuality and HighSpeed produced bit-identical output in 48 of 48 compared jobs, and their timings match. It is not a knob.
- **Identity fast path.** Natural length with no shift returns a copy without touching the engine.
- **Warm-up.** V8 compiles wasm with its baseline tier first.
  - In the Chrome worker with no warm-up, the first render took 59.1 ms and the same job then settled at 36.8-41.4 ms.
  - The worker therefore renders one 150 ms synthetic syllable after loading. It took 53.9-55.3 ms in this run, off the critical path.
- **Why earlier measurements said 70-120 ms per render:** unsnapped pitch plus a cold JIT. With unsnapped pitch the Chrome worker medians are 57-100 ms (worst ratio 1.45), and the cold first render is 59 ms.

## Measuring the anchor

Two measures, because finding "the" vowel onset in connected speech is ambiguous.

1. **Probe (criterion 2a, every job with a lead-in).**
   - For each job, a synthetic signal with the same length and lead-in is rendered with the same settings: band noise at -40 dBFS up to `leadIn`, then a 200 Hz 10-harmonic tone with a 1 ms ramp.
   - The onset is the first upward crossing of the midpoint (in dB) between the quietest frame before the anchor and the loudest after it. The envelope is 250-3500 Hz, with 4 ms RMS windows on a 0.5 ms hop.
   - Error = output onset minus input onset. This measures the engine's time map for exactly that job geometry.
2. **Real onset (criterion 2b, syllables with an onset of at least 10 dB).**
   - Scored: moth 35.5 dB, fuck 16.0, bitch 13.4, er #2 11.4. Not scored: son 9.9 dB (just under the line), er #4 6.9, a 5.1, and "of", which has no lead-in.
   - Syllables within 1 dB under the line (`NEAR_LINE_DB`; on this cut only son) are still measured and reported, not judged. son reads -41.8 ms at -7 st x0.5 and +25.6 ms at 0 st x3: see [son, just under the scoring line](#son-just-under-the-scoring-line).
   - The same level-crossing onset is compared against the render with the **same shift at 1x**, where the map is the identity. At shift 0 that is the input itself.
   - The same-shift reference is needed because a pitch shift moves a level crossing by itself: son at +7 st and 1x moved 37 ms with or without a map on an earlier cut.

An earlier steepest-rise detector reported errors up to 144 ms (median 7.9 ms). Under pitch shift it picked different rises in the input and the output, so it could not tell engine error from detector error. It was replaced by the two measures above.

| Config | Probe max / median (ms) | Probe max at -7 / 0 / +7 st | Real-onset max (ms) | Probe shift max (cents) | Engine log lines (144 renders) |
| --- | --- | --- | --- | --- | --- |
| R3 Finer (export, preview) | 3.8 / 0.4 | 3.8 / 1.2 / 1.3 | 14.3 | 2.0 | 0 |
| R3 Finer, short window | 11.0 / 1.2 | 11.0 / 2.0 / 2.4 | 12.5 | 4.1 | 0 |
| R2 Faster | 82.4 / 4.9 | 82.4 / 1.7 / 39.3 | 31.7 | 3.0 | 48 |
| R3 Finer, no key-frame map | 105.5 / 8.2 | 92.5 / 92.9 / 105.5 | 54.8 | 2.0 | 0 |

Every scored real-onset render of the export config is listed in `out/engine/trial-tables.md` ("Real vowel onset, every scored render").

## Pitch on the real syllables

The shift is verified exactly on the probe: at most 2.0 cents error on all 48 shifted geometries of the export config.

On the real syllables, the applied shift is measured as follows:
- Each voiced output frame's f0 is compared with the f0 of the input frame the map says it came from.
- Only frames after the anchor are used, from an autocorrelation tracker with 30 ms frames, a 10 ms hop and confidence 0.6, searching 150-800 Hz moved with the shift (`f0Range`). This run is the first with that range; earlier runs searched 65-400 Hz, below the speaker's ~430 Hz f0, and tracked the 215 Hz subharmonic.
- Errors are folded into an octave-wide window around the expected shift, and the median is taken over at least 5 frames.
- Shift-0 stretched renders read at most 6.2 cents, the tracker's noise floor, except er #2 at 0.5x (34.1 cents): on er #2 the tracker itself is unreliable (see below).

| Outcome (48 shifted renders) | Count |
| --- | --- |
| Within 30 cents | 29 (median 5.8 cents) |
| Over 30 cents | 8 |
| Not measurable (fewer than 5 confident frames: most of "a" and "of", some 0.5x renders) | 11 |

The renders over 30 cents:
- **er (#2)** reads -69.2 and -76.1 cents at -7 st x1 / x3, and -83.3 / -93.9 / -89.9 cents at +7 st x0.5 / x1 / x3. Nearly all of its frames needed octave folding: the tracker reads this "er" at about 640 Hz, a harmonic of a ~320 Hz fundamental. This trial does not separate a real flat pitch from tracker error under the formant-preserved spectrum (the probe, with formants preserved, is exact). Listen to er (#2) in the sheet.
- **of** reads -128.4 cents at -7 st x3 (10 frames, all folded) and 36.1 cents at +7 st x3 (11 frames).
- **a** reads -90.1 cents at +7 st x3 (6 frames, all folded); it is creaky and mostly unmeasurable.

Shift on the real syllables is therefore not claimed as verified, beyond the 29 renders that read within 30 cents.

## Syllables of clip1

The gate slices the syllables of `fixtures/clip_c1.json` (the app's hand-checked cuts, owned by the speech track) when the file is present, through `loadTrialSyllables()` / `trialSlices()`. Without it, it falls back to the trial's own table `CLIP1_SYLLABLES` in `tools/engine-trial.mjs`, derived from clip1's envelope with its evidence recorded there.
- clip1 starts at vox_full 2.600 s.
- The Whisper word times are wrong for the early words (MOTHER 0.02-0.36, FUCKIN 0.46-0.89, SON 1.187); BITCH at 2.535 agrees.
- The automatic detector (steepest rise of the 250-3500 Hz envelope) agrees within 5 ms with the clip_c1 anchor on moth and bitch, lands 64 ms before it on son (on the drum-confounded rise at 1.785 s), and 40-93 ms later, inside the vowel, on the others.
- The speaker's f0 is about 430 Hz (moth 450, fuck 438, son 427 Hz below), with a weak fundamental: the spectra show a ~430 Hz harmonic series with nothing at the odd multiples of 215 Hz. The low "voicing" near 1.786 and 2.512 s lines up with drum hits in `clip1_raw.wav`.

| # | Label | Start s | End s | Length ms | Anchor s | Detector s | Prior s | f0 Hz |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | moth | 0.444 | 0.803 | 358.9 | 0.471 | 0.467 | 0.476 | 449.8 |
| 2 | er | 0.803 | 1.158 | 354.8 | 0.811 | 0.860 | 0.813 | 641.7 |
| 3 | fuck | 1.158 | 1.490 | 331.9 | 1.248 | 1.317 | 1.24 | 437.6 |
| 4 | er | 1.490 | 1.685 | 195.1 | 1.504 | 1.597 | 1.506 | 417.1 |
| 5 | son | 1.685 | 2.085 | 399.8 | 1.849 | 1.785 | 1.784 | 427 |
| 6 | of | 2.085 | 2.170 | 85.1 | 2.085 | 2.125 | 2.117 | 396.9 |
| 7 | a | 2.170 | 2.495 | 325.3 | 2.183 | 2.255 | 2.224 | 656.1 |
| 8 | bitch | 2.495 | 3.300 | 804.6 | 2.548 | 2.549 | 2.538 | 455.8 |

"Prior" is the `CLIP1_SYLLABLES` anchor. The f0 column is the whole-slice median and inherits the tracker's harmonic picks: er #2 reads 642 Hz and "a" 656 Hz.

Per syllable, export config, 9 renders each:

| # | Label | Onset depth dB | Lengths exact | Probe anchor max ms | Real anchor max ms | Probe shift max cents | Real shift measured / max cents |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | moth | 35.5 | 9/9 | 3.8 | 3.2 | 0.1 | 6/6, 6.9 |
| 2 | er | 11.4 | 9/9 | 1.9 | 2.7 | 0.1 | 5/6, 93.9 |
| 3 | fuck | 16.0 | 9/9 | 2.2 | 14.3 | 0.2 | 6/6, 9.1 |
| 4 | er | 6.9 | 9/9 | 1.1 | not scored | 0.2 | 6/6, 22.1 |
| 5 | son | 9.9 | 9/9 | 3.7 | not scored | 0.2 | 6/6, 5.9 |
| 6 | of | - (no lead-in) | 9/9 | not measured | not scored | 2.0 | 2/6, 128.4 |
| 7 | a | 5.1 | 9/9 | 1.4 | not scored | 0.2 | 1/6, 90.1 |
| 8 | bitch | 13.4 | 9/9 | 1.2 | 9.7 | 0.1 | 5/6, 20.0 |

## Speed matrix

Shift +7 st, formants preserved. Each cell covers the 8 syllables x 5 repetitions, after 2 warm-up passes.
- ms is the render time: in the Chrome table, inside the worker.
- The ratio is render time / output duration.
- p90 is dominated by "bitch" (805 ms in the current cut).
- The R2 "reuse" rows force reuse (`reuse: 'always'`) so the cell is timed, but their output is invalid: 11 of 120 renders threw in each and others came out the wrong length. `renderFit` never reuses R2.

### Chrome 159 module worker (time inside the worker)

| Config | 0.5x median ms (p90) | 1x median ms (p90) | 3x median ms (p90) | Median ratio 0.5x / 1x / 3x | Worst ratio |
| --- | --- | --- | --- | --- | --- |
| finer HQ fresh | 27.7 (49.3) | 38.8 (73.5) | 54.7 (109.3) | 0.151 / 0.113 / 0.059 | 0.352 |
| **finer HQ reuse (export, preview)** | 27.0 (47.8) | 37.7 (72.4) | 53.6 (109.1) | 0.144 / 0.109 / 0.058 | 0.345 |
| finer HS fresh | 27.7 (48.6) | 38.3 (73.1) | 54.3 (109.0) | 0.148 / 0.111 / 0.059 | 0.345 |
| finer HS reuse | 26.7 (47.8) | 37.3 (72.5) | 53.2 (109.5) | 0.146 / 0.109 / 0.058 | 0.317 |
| faster HQ fresh | 11.5 (21.8) | 13.3 (25.4) | 29.3 (64.7) | 0.064 / 0.038 / 0.032 | 0.141 |
| faster HQ reuse (forced, invalid output) | 11.7 (21.2) | 14.0 (19.7) | 44.0 (76.6) | 0.065 / 0.041 / 0.050 | 0.150 |
| faster HS fresh | 11.3 (21.4) | 13.4 (25.2) | 29.1 (64.8) | 0.064 / 0.038 / 0.032 | 0.139 |
| faster HS reuse (forced, invalid output) | 11.9 (21.4) | 13.9 (19.7) | 44.5 (76.5) | 0.066 / 0.041 / 0.051 | 0.152 |
| finer HQ reuse, short window | 10.9 (18.5) | 14.9 (27.7) | 28.8 (60.8) | 0.058 / 0.043 / 0.031 | 0.143 |
| finer HQ reuse, unsnapped pitch | 72.1 (92.7) | 82.6 (117.7) | 100.4 (155.6) | 0.393 / 0.243 / 0.110 | 1.449 |
| faster HQ fresh, unsnapped pitch | 56.6 (64.8) | 60.8 (71.7) | 74.0 (108.7) | 0.310 / 0.181 / 0.081 | 1.299 |

### Node v25.9.0

| Config | 0.5x median ms (p90) | 1x median ms (p90) | 3x median ms (p90) | Median ratio 0.5x / 1x / 3x | Worst ratio |
| --- | --- | --- | --- | --- | --- |
| finer HQ fresh | 26.6 (46.6) | 36.8 (70.2) | 51.4 (102.9) | 0.142 / 0.108 / 0.056 | 0.337 |
| **finer HQ reuse (export, preview)** | 26.0 (46.1) | 36.0 (69.1) | 50.8 (103.2) | 0.139 / 0.105 / 0.055 | 0.317 |
| finer HS fresh | 26.4 (46.5) | 36.6 (69.9) | 51.6 (104.5) | 0.145 / 0.107 / 0.056 | 0.330 |
| finer HS reuse | 25.6 (45.9) | 36.9 (68.9) | 50.8 (103.4) | 0.137 / 0.105 / 0.056 | 0.312 |
| faster HQ fresh | 11.4 (21.5) | 13.2 (25.2) | 29.2 (65.1) | 0.063 / 0.039 / 0.032 | 0.140 |
| faster HQ reuse (forced, invalid output) | 11.8 (21.5) | 14.0 (16.8) | 44.4 (75.9) | 0.065 / 0.042 / 0.051 | 0.151 |
| faster HS fresh | 11.3 (21.6) | 13.3 (25.3) | 29.7 (65.2) | 0.063 / 0.038 / 0.032 | 0.145 |
| faster HS reuse (forced, invalid output) | 11.8 (21.3) | 13.9 (16.8) | 44.8 (76.5) | 0.066 / 0.041 / 0.051 | 0.153 |
| finer HQ reuse, short window | 10.6 (17.7) | 14.3 (26.5) | 27.3 (57.6) | 0.056 / 0.042 / 0.030 | 0.138 |
| finer HQ reuse, unsnapped pitch | 67.8 (87.5) | 81.5 (110.9) | 94.6 (147.0) | 0.364 / 0.240 / 0.108 | 1.482 |
| faster HQ fresh, unsnapped pitch | 52.3 (62.5) | 55.2 (66.8) | 74.0 (105.0) | 0.287 / 0.163 / 0.081 | 1.387 |

## FitClient in Chrome

- **Pool.** `hardwareConcurrency` is 32 here, so the pool has 3 workers (the default is `min(3, hardwareConcurrency - 1)`, raised to at least 2). At most `aheadLimitFor(live) = max(1, live - 2)` = 1 runs an 'ahead' job, so 2 workers stay free for 'now' jobs: the two 'now' jobs a placement produces both start at once. Renders cannot be pre-empted, so more simultaneous 'now' jobs than free workers can still wait behind a running 'ahead' render, and a 2-worker pool keeps only one worker free.
- **Priority.** 24 'ahead' jobs were queued; each takes about 39 ms, and the last waited 908.5 ms. Three 'now' jobs were then submitted one after another, with 22-23 'ahead' jobs still queued. Each 'now' job **waited 0 ms** and returned in 23.4-37.0 ms. Two 'now' jobs submitted together while an 'ahead' job ran both waited 0 ms.
- **De-duplication.** The same job was requested three times while in flight ('ahead', then 'now' twice). It rendered once, the other two requests shared the result, and all three promises resolved to the same array.
- **Cache.** A hit resolves without a worker (measured 0.1 ms). The LRU is byte-capped (256 MiB by default) and keyed by `fitJobKey`.
- **Memory.**
  - Workers that only ran the shipping config stayed at 16 MiB of wasm memory.
  - Worker 0, which also ran the unsnapped speed-matrix configs, grew to 75 MiB. That is the resampler's filter tables, and wasm memory never shrinks.
  - In Node, 240 repeated renders of the shipping config leave memory unchanged (unit test).
- **Engine log.** No worker logged an engine line during the Chrome trial. At the time of the trial, a stretcher reused after a capped render at +12 st logged `Ratio yields ideal inhop < minimum, results may be suspect` once (the new time ratio briefly met the old pitch scale), with output bit-identical to a fresh render. `renderFit` now goes through time ratio 1 before setting the new pitch scale and ratio, which avoids it (see "Stretch cap and engine budget").
- **Engine log in Node.** The only engine log lines are the R2 ones: 48 in its anchor grid with fresh instances, and 24 in the forced-reuse correctness check.

## Listening sheet (criterion 3)

`out/engine/listening-sheet.mp3` (89.4 s; `.wav` alongside) holds 95 items with 250 ms gaps; every item has 4 ms fades.
- First the app jobs (15 items): the clip_c1 syllables placed one per beat on Hyrule Castle, and "of" held for a bar, each as a vocal line, then each fitted render, and for "of" the same job with the old zero tail for comparison.
- Then the grid in syllable order: each syllable raw, then shift -7, 0 and +7 st, each at 0.5x, 1x and 3x.

`listening-sheet.txt` gives the start time of every item. Listen especially for:
- "er" (#2) at +-7 st (possibly flat);
- "of", the shortest syllable, 85 ms with no lead-in, at 3x and in the app jobs at 9x and 36x;
- "fuck" at -7 st, whose vowel onset moved 12-14 ms (criterion 2b);
- "son" at -7 st x0.5 and at 0 st x3, whose onset reads -41.8 and +25.6 ms (not scored: 9.9 dB, just under the 10 dB line);
- the 3x renders of "a" and "of", whose vowels have no clear onset.

## Open items

- Criterion 3 needs the user's listen.
- Criterion 2b fails on "fuck" at -7 st (14.3 ms). The engine's time map is within 3.8 ms; the failure depends on where the cut puts the anchor on the vowel rise. The speech track's anchor and the listen decide whether it matters.
- son, unscored at 9.9 dB, reads up to 41.8 ms (-7 st x0.5) and 25.6 ms (0 st x3). A 0.13 dB change would score it, and 2b would then fail on son as well, at about 42 ms. The listen decides whether it matters.
- The zero-tail comparison no longer shows the fade on clip1: the current "of" is 85 ms and not pinned. The fade is covered by the synthetic unit tests only.
- Pitch accuracy on bodies shorter than about 50 ms was not characterised: the probe read 10-19 cents there at +7 st on earlier runs, where its own tone is very short.
- Real-shift measurement on "er" (#2) and "a" is dominated by tracker harmonic picks; a better tracker (or Praat) is needed before the real-syllable shift can be called verified.
