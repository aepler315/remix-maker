# Vendored code

Everything under `vendor/` is a read-only copy of another repository at a recorded commit. Wrap it from `src/` rather than editing it. Any edit is listed here.

## midio-pixel @ aa50582

Source: github.com/aepler315/midio-pixel, merge of PR #179 (analysis revision `analysis-v5`). MIT licence (`vendor/midio-pixel/LICENSE`).

The copy is the import closure of the modules the spec names, kept at the same relative paths so the imports resolve unchanged:

- `src/audio/AudioAdapter.js` (`audioToTimeline`), with its closure: OnsetDetector, Harmony, StructureAnalyzer, PitchTracker, StemSeparator, EnergyCurves, the worker clients and the `pitchWorker`/`structureWorker` entries.
- `src/audio/AnalysisBundle.js`, `AnalysisCache.js` and `SongFingerprint.js`.
- `src/sim/BeatAnchor.js`.
- `src/lyrics/StemAlign.js` (`vocalActivity`, `syllableOnsets`).
- `tools/lib/offline-audio.mjs`, `tools/lib/truth-songs.mjs` and `tools/bench-analysis.mjs`, for Node runs and the benchmark.
- `src/world/RidgePortrait.js` and `src/audio/SongProfile.js` come in because `AudioAdapter` imports them. They are unused here, but are kept so the copy is unmodified.

Each file's first line records its origin. The exception is the shebang file `tools/bench-analysis.mjs`, which records it on line 2.

The `songprintWorker.js` and `fingerprintWorker.js` entries are left out. Remix Maker never sets the songprint flags, and it computes fingerprints in-thread.

**Parity:** `node tools/bench-parity.mjs` reproduces midio-pixel's `docs/analysis-evaluation.md` analysis-v5 column on all sixteen synthetic songs:

| Measure | This copy | Published |
| --- | --- | --- |
| Beats F | 0.989 | 0.99 |
| Downbeats F | 0.989 | 0.99 |
| Tempo | 1.000 | 1.00 |
| Key | 1.000 | 1.00 |
| Chord | 1.000 | 1.00 |
| Chord root | 0.996 | 1.00 |
| Melody recall | 0.913 | 0.91 |
| Melody pitch class | 0.523 | 0.52 |
| Boundaries at 3 s | 0.979 | 0.98 |
| Boundaries at 0.5 s | 0.863 | 0.86 |
| Labels | 0.912 | 0.91 |

**Known upstream quirk:** `bench-analysis.mjs` guards its CLI with ``import.meta.url === `file://${argv[1]}` ``, which never matches on Windows. `tools/bench-parity.mjs` calls its exported `runBench` instead.

## songprint-fable @ ae99887

Source: github.com/aepler315/songprint-fable (a private repo). The files are `src/analyze.js` and `src/dsp.js`.

**One edit:** `estimateTuning` in `analyze.js` is exported (`function` became `export function`), because Remix Maker needs only the global tuning offset, not the full descriptor. `dsp.js` is identical to the source.

## rubberband-wasm 3.3.0

From npm `rubberband-wasm@3.3.0` (github.com/Daninet/rubberband-wasm). This is the Rubber Band Library 3.3.0 C API compiled to WebAssembly, single-threaded, with no SharedArrayBuffer.

The files are `index.esm.js`, `rubberband.wasm`, `index.d.ts` (copied from `dist/types/index.d.ts`) and `LICENSE`.

**Licence: GPL-2.0.** A site that ships this file distributes GPL code, so Remix Maker as a whole must be GPL-compatible if it is distributed.
