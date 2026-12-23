# Remix Maker architecture

The spec is `docs/spec.md`. Read it first. This document fixes what the spec leaves open: file layout, module ownership, function contracts and the exact data formats. When the two disagree, the spec wins, unless a settled decision below records a deliberate departure from the spec with its reason. Raise any other conflict rather than silently picking one. Items marked **OPEN** are owner questions, not decisions.

## Ground rules

- **No build step.** The app is native ES modules served as static files (`node tools/serve.mjs` → http://127.0.0.1:8120/). Nothing under `src/` may import a bare package name, because the browser loads every file directly. Third-party code lives in `vendor/` and is imported by relative path.
- **Workers.** A worker is created with `new Worker(new URL('./x.js', import.meta.url), { type: 'module' })`. No SharedArrayBuffer, no COOP/COEP: the site must work from a plain static host.
- **Node-testable core.** Everything in `src/core/`, `src/speech/` (except the four browser-only aligner files below), `src/analysis/` (except `cache.js`), `src/engine/rubberband.js`, `src/audio/wav.js`, `src/audio/mixdown.js`, `src/audio/countIn.js` and `src/store/zip.js` is pure JavaScript with no DOM and no Web Audio, so `node --test` covers it. Browser-only code is `src/ui/**`, `src/audio/preview.js`, `src/engine/fitWorker.js`, `src/engine/fitClient.js`, `src/store/projectStore.js` and `src/speech/align/{client,worker,runtime,cache}.js` (`cache.js` degrades to a plain fetch where `caches` is missing). `src/speech/align/worker-core.js` holds the worker's logic with its dependencies injected, so it is pure and Node-tested. Node tests that run the real aligner model load `onnxruntime-web` from `node_modules` (a devDependency); that is outside `src/`, so the no-bare-imports rule still holds.
- **Tests** live in `test/<area>/<module>.test.js` (`node:test` + `node:assert/strict`). `npm test` runs them all. Tests that need the real audio fixtures skip with a message when `fixtures/` is missing (`npm run fixtures` builds it from `V:/Development/hyrule-nail-remixes`).
- **Vendored code is read-only.** `vendor/midio-pixel/**` is midio-pixel at `aa50582`, and `vendor/songprint-fable/**` is songprint-fable at `ae99887` (one edit: `estimateTuning` is exported). `vendor/onnxruntime-web/**` is onnxruntime-web 1.31.1 (MIT; its own `PROVENANCE.md` lists the files and SHA-256 hashes). Wrap these copies; don't edit them. See `vendor/PROVENANCE.md`.
- **Model weights are never committed.** The aligner's weights download from Hugging Face at a pinned revision and live in the browser's Cache Storage. A local copy for Node tests, `tools/eval-align.mjs` and `tools/eval-words.mjs` goes in `models/`, which is gitignored.
- **Warn, never block** (spec Goals). Validation returns warnings. An action is refused only when it is structurally impossible, such as placing with no syllables loaded.
- **Units:** clip times and song times are in seconds (float). Positions are in beats. Pitch is a float MIDI note. Gains are in dB in the project file and linear in the engine.
- **Style:** 2-space indent, single quotes, semicolons, JSDoc on exports. Keep comments to the *why*.

## Layout

```
index.html                  app shell
src/
  core/                     pure model (Node-testable)
    grid.js                 BeatGrid, sectionAt          (written; the shared clock)
    music.js                pitch classes, scales, chords (written)
    gridEdit.js             grid corrections
    positions.js            fractions, subdivisions, parsing, display
    project.js              project model and event list
    loop.js                 placement loop state machine and undo
    renderPlan.js           slots, lead-in/body, stretch/overlap, rests, fades
    pitchTarget.js          pitch modes, tuning, skip rules
    propagate.js            section propagation
    melody.js               melody-note lookup (detected or MIDI)
    warnings.js             warning badges
  analysis/
    analyzeSong.js          AudioBuffer-like → song.json (runs vendored audioToTimeline)
    songJson.js             pure exporter: midio result → song.json
    refine.js               sub-beat refinement (±30 ms onset peak)
    tuning.js               songprint-fable tuning → cents
    midi.js                 Standard MIDI File parser + melody alignment
    cache.js                fingerprint-keyed IndexedDB cache (browser)
  speech/
    syllabify.js            transcript → syllable labels (and letter spans: syllableSpans)
    cuts.js                 cutsFromAlignment (aligner cuts, refined) and proposeCuts (envelope fallback)
    measure.js              anchor, pitch, voiced fraction, loudness, octave guard, trims
    clip.js                 clip_<id>.json build and validation (word_segments included)
    words.js                word segments (owner decision "Words first"): shared edge rules, envelope word
                            detector, per-segment syllables, box checks, prefill, reconcile (pure)
    align/                  in-browser CTC model: word detection and per-segment alignment (owner decisions 2026-12-18)
      index.js              detectWordsWithAligner, syllablesForWords (model, else envelope),
                            proposeCutsWithAligner (whole clip, kept), re-exports
      models.js             MODELS (pinned Hugging Face revisions), DEFAULT_MODEL, modelUrl
      normalize.js          transcript tokens → model targets, TranscriptError, numberMessage
      features.js           16 kHz resampler, normalisation, frame arithmetic, chunk plan
      ctc.js                Viterbi forced alignment, greedy decode, AlignmentError
      syllables.js          aligned letters → syllable times
      aligner.js            emissions + alignment + cuts pipeline around an injected model runner
      words.js              word segments from emissions (no transcript), segmentAligner (a box against its own segment)
      worker-core.js        worker message handling, queue, emissions LRU (pure)
      worker.js             worker entry (browser)
      client.js             AlignerClient: main-thread handle, timeouts, kept model output (browser)
      runtime.js            onnxruntime-web session, WebGPU else WASM (browser)
      cache.js              weights download + Cache Storage (browser)
  engine/
    rubberband.js           Rubber Band WASM wrapper: renderFit() (Node + worker)
    fitWorker.js            worker entry
    fitClient.js            worker pool, job queue, LRU cache
  audio/
    wav.js                  WAV encode/decode
    mixdown.js              pure JS mix: placement scheduling, ducking, limiter
    countIn.js              grid tap-pass count-in clicks and bar downbeats (pure)
    preview.js              Web Audio preview engine (browser)
    decode.js               file → AudioBuffer (browser) helpers
  store/
    zip.js                  store-only zip writer/reader with CRC-32
    projectStore.js         IndexedDB project folders, zip export/import
  ui/                       screens (browser)
tools/
  serve.mjs                 static dev server (no special headers)
  fixtures.mjs              builds fixtures/ from the hyrule-nail-remixes folder
  bench-parity.mjs          analysis benchmark vs midio-pixel's published numbers
  analyze.mjs               CLI: audio file → song.json (decodes with ffmpeg)
  lib/node-audio.mjs        ffmpeg decode → AudioBuffer-like, WAV write
  eval-align.mjs            Chrome evaluation and gates for the aligner models (whole-clip alignment)
  eval-words.mjs            Chrome evaluation of the word flow: detection, per-segment syllables, speed
vendor/                     read-only third-party copies (midio-pixel, songprint-fable, rubberband-wasm, onnxruntime-web)
test/                       node --test
fixtures/                   gitignored test audio
models/                     gitignored local mirror of aligner weights (Node tests, eval-align, eval-words)
```

## Data formats

### song.json

The spec's fields, plus the extras marked †. Every position is in beats on this file's own `beats`.

```json
{
  "version": 1,
  "audio": "hyrule_castle.flac",
  "hash": "sha256:<hex of the file bytes>",
  "fingerprint": "<midio SongFingerprint key, for the cache>",
  "sample_rate": 44100,
  "duration_s": 248.79,
  "bpm": 79.4,
  "beats": [{"t": 0.512, "downbeat": true}],
  "beats_refined": true,
  "sections": [{"label": "A", "start_beat": 0, "end_beat": 32, "repeat_of": null}],
  "key": {"tonic": "D", "scale": "minor", "confidence": 0.8},
  "key_regions": [{"start_beat": 0, "end_beat": 300, "tonic": "D", "scale": "minor"}],
  "melody": [{"start_beat": 0.0, "end_beat": 1.5, "midi": 62, "confidence": 0.7}],
  "chords": [{"start_beat": 0, "end_beat": 4, "root": "D", "quality": "min", "confidence": 0.9}],
  "tuning_cents": -12,
  "analysis": {"downbeat_confidence": 0.9, "phase_confidence": 0.8, "meter_confidence": 0.9, "structure_confidence": 0.7},
  "source": {"engine": "midio-pixel analysis-v5", "commit": "aa50582", "tuning": "songprint-fable ae99887"},
  "grid_verified": false
}
```

Extras: `version`, `fingerprint`, `bpm`, `beats_refined`, `key_regions`, `confidence` fields, `analysis`, `tempo_curve`, and the `edited`/`analysed` key marks.

- `tempo_curve` (the spec's "tempo drift curve") is one `{ beat, bpm }` per bar of the final beats, from `tempoCurve(beats)` in `analysis/songJson.js`. `AppState.applyGridEdit` and `setSongField('beats')` recompute it, so it always matches `beats`.
- After a Setup edit, `key` and each edited `key_regions[]` entry carry `edited: true` and `analysed: { tonic, scale, confidence, mode_confidence }` (the analysis reading, kept from the first edit). An edited key drops its top-level `confidence`. Only `tonic` and `scale` are read by pitchTarget.

- **Beats:** each drift-aware bar from `barGrid` is divided by its `numerator`. The last bar ends at `bar.ms + numerator × beatPeriodMs`. A pickup before the first bar extends backward with the first bar's beat period, keeping only beats with `t ≥ 0`. After the last bar, beats continue at the local period until `duration_s`. `downbeat` is true on each bar's first beat. A free-time result (no bar grid) gets a fallback grid: beats every `beatPeriodMs` (or 0.5 s), with a downbeat every 4.
- **Sections:** `structure.boundariesMs` with its integer `labels` become beat positions rounded to the nearest whole beat. The first new label is `A`, the next `B`, and so on. A label that repeats an earlier one gets a prime: `A′`, then `A″`, then `A‴`. `repeat_of` is the index of the first section with the same base letter, or null. Sections tile the grid from beat 0 to the last beat with no gaps. With no structure result there is one section, `A`.
- **Chords:** the `harmony.chords` windows (`tMs`, `endMs`, pitch-class `root`, `'major'|'minor'`) become beats, with a name root (`pcName`, flats when the key prefers them) and quality `maj`/`min`. A bar with no chord has no entry.
- **Melody:** `timeline` events with `role === Role.MELODY` become notes `{start_beat, end_beat, midi, confidence: pitchConfidence}`.
- **Key:** names use the same spelling rule as chords.
- `tuning_cents` = 100 × songprint-fable `estimateTuning`. Positive means the recording is sharp of A440. A target note's frequency is `midiToHz(target + tuning_cents/100)`.

### clip_<id>.json

```json
{
  "version": 1,
  "id": "c1",
  "audio": "clip1.wav",
  "sample_rate": 44100,
  "duration_s": 3.4,
  "transcript": "moth.er fuck.er son of a bitch",
  "words": ["mother", "fucker", "son", "of", "a", "bitch"],
  "f0_median_hz": 121.0,
  "phrases": [{"index": 0, "start": 0.041, "end": 3.1}],
  "syllables": [
    {"id": "c1s1", "label": "moth", "word": 0, "phrase": 0, "kind": "word",
     "start": 0.041, "end": 0.233, "anchor": 0.078,
     "f0_hz": 118.2, "f0_confident": true, "f0_manual": false,
     "voiced": 0.71, "loudness_db": -18.2, "fade_in_ms": 4, "fade_out_ms": 4}
  ]
}
```

- Syllable ids are `<clipId>s<n>`, with n counting from 1 in clip order. A region slice (a laugh or a breath) has `kind: "region"`, `word: null` and a user label.
- `start` and `end` are already trimmed to zero crossings, except where moving an edge would leave a word slice of at least `MIN_SYLLABLE_S` (30 ms) shorter than that. That edge stays where it was, and so does the same edge of every slice that shared it (matched by time to the microsecond), so they still meet. `anchor` lies in `[start, end)`.
- `f0_hz` is null when the slice is unvoiced. `f0_manual: true` means the user typed it. `f0_confident: false` marks a pitch the measurement does not trust (too few frames, frames that disagree, an ambiguous octave test, or an octave-guard fold). See OPEN (a) under "Owner decisions, 2026-12-18" for what the render does with it.
- `transpose_st` (optional, owner decision 2026-12-18 "Semitone ticks"): the syllable's default semitone ticks, added to every placement of it on top of the active pitch target. A whole number within ±24 (`TRANSPOSE_MAX_ST`), written only when it is not 0. `syllableTranspose(syl)` (`speech/clip.js`) reads it, giving 0 for a missing or junk value. `buildClip` keeps it from its slice input, and `validateClip` warns (does not block) on a value that is not an integer within ±24. Old files have no field and read as 0; they re-serialize byte for byte.
- `word_segments` and `word_source` (optional; owner decision 2026-12-18 "Words first"): the word segments found in the audio and what the user typed in each, in time order. clip1 as the model found it and a user typed it:

  ```json
  "word_source": "aligner",
  "word_segments": [
    {"start": 0.128, "end": 0.445, "text": "", "skip": true, "guess": "ke", "confidence": 0.584},
    {"start": 0.446, "end": 1.169, "text": "mother", "guess": "ater", "confidence": 0.39},
    {"start": 1.169, "end": 1.485, "text": "fuck", "guess": "olnl", "confidence": 0.225},
    {"start": 1.485, "end": 1.706, "text": "er", "guess": "your", "confidence": 0.531},
    {"start": 1.706, "end": 2.499, "text": "son of a", "guess": "so", "confidence": 0.634},
    {"start": 2.499, "end": 3.3, "text": "bitch", "end_manual": true, "guess": "death", "confidence": 0.447}
  ]
  ```

  (The model ended "bitch" at 3.265 s; here the user dragged that edge to 3.3 s.)

  - `start` / `end`: seconds, the segment's edges, which are also the outer cuts of its slices. Segments do not tile the clip: a pause between two words belongs to neither, and two words with no pause between them share one edge (1.706 above).
  - `text`: the box, whitespace collapsed, `''` until typed. Each space-separated token is one unit (`syllabify`): `son of a` makes three slices, `fuck in` two, `mother` two by the spelling rules, `moth.er` two by hand.
  - `skip: true`: not a word (a breath, the previous phrase's tail, music). It makes no slices and is left out of the transcript.
  - `start_manual` / `end_manual`: that edge was dragged by hand. Detect again keeps such a segment exactly (`reconcileSegments`).
  - `guess` / `confidence`: the model's greedy spelling (lower case) and mean letter probability. They are for display only and are never used as text unless the user takes the guess (Tab in the labeler).
  - `word_source`: `'aligner'` (the speech model) or `'envelope'`, the detector that found the segments (`WORD_SOURCES`).
  - Both fields are written only when `buildClip` gets `wordSegments` (an array, even an empty one), and `word_source` only when it is valid, so older files re-serialize byte for byte. `normalizeWordSegments` stores the segments: entries without numeric edges or empty inside the clip are dropped with a warning, edges are clamped to `[0, duration_s]`, and the list is sorted. Files without the fields still load; the Clips screen treats them as old clips (UI.md "Clips screen").
  - **The transcript is derived from the boxes.** With segments and no transcript, `buildClip` uses `transcriptFromSegments`: the typed boxes in time order, leaving out skipped boxes, boxes with no syllable (`!!!`) and boxes whose own segment cannot hold their syllables (`boxProblem` `'empty'` or `'fit'`). The Clips screen passes its own transcript, made from the words that make slices (`wordsWithSlices`, which also leaves out a box with a problem: see "Known gaps"). So `words` follows the typed tokens: the segments above give `"transcript": "mother fuck er son of a bitch"` and the seven words `mother, fuck, er, son, of, a, bitch`.
  - A box's problems (`boxProblem`: a number typed as digits, no letters, more syllables than fit) are not stored, because they follow from the text and edges. `validateClip` warns `word segment N "<text>": <message>` for each one, and also warns when the transcript's words are not the typed boxes' words.

### project.json

The spec's fields, plus the extras marked †.

```json
{
  "version": 1,
  "song": "song.json",
  "clips": ["clip_c1.json"],
  "defaults": {"pitch_mode": "chord", "length_mode": "natural", "fill": 1.0,
               "formant_preserve": true, "step": 1.0, "semitones": 0, "cents": 0},
  "melody": {"source": "midi", "file": "hyrule_castle.mid", "track": 2,
             "offset_beats": -2.0, "beat_scale": 0.5, "chord_pick": "highest",
             "confidence_threshold": 0.35},
  "events": [
    {"type": "place", "voice": 1, "pos": 0.0, "syllable": "c1s1", "hold": 2},
    {"type": "place", "voice": 2, "pos": 1.75, "syllable": "c1s8",
     "override": {"length_mode": "overlap", "pitch_mode": "manual", "semitones": 5, "cents": 0,
                  "fill": 1.0, "formant_preserve": true}},
    {"type": "rest", "voice": 1, "pos": 4.0, "hard": false}
  ],
  "mix": {"bed": "song", "bed_file": null, "song_gain_db": 0, "vocal_gain_db": 0, "duck_db": 3},
  "session": {"cursor": 0, "pointers": {"c1": 0}, "active_clip": "c1", "active_voice": 1,
              "step": 1.0, "triplet": false, "clip_voices": {"c1": 1}}
}
```

Extras: `song`, `clips`, `melody.confidence_threshold`, override `cents`/`fill`/`formant_preserve`, `defaults.semitones`/`defaults.cents`, place-event `hold`, place-event `transpose_st`, `mix.bed_file`, `mix.bed_files`, `session`.

- `syllable` may name a run of syllables played as one slice: `c1s1-2` is c1s1 to c1s2 (`core/slices.js`). Runs are read off the clip's syllables and never stored in the clip json. One pitch tunes the whole run: that of its longest confidently pitched syllable. `defaults.unit` ('word' or 'syllable') decides what the loop places; pointers stay syllable indices.
- `join` (optional, place events only) is the distance in beats to the placement before it in its voice, which it is joined to (`core/join.js`). It counts only while a placement sits exactly there with nothing between, so an edit that ignores joins breaks one and never stretches a chunk over a hole. The earlier placement is fitted to end where the later one's audio starts, whatever its own `len` or `hold`.
- `transpose_st` (optional, place events only; owner decision 2026-12-18 "Semitone ticks") is the placement's own semitone ticks, for example `{"type": "place", "voice": 1, "pos": 4, "syllable": "c1s3", "transpose_st": -1}`. It adds to the syllable's default (clip json `syllables[i].transpose_st`) on top of the active pitch target. `transposeSt(v)` (`core/project.js`) gives the stored value: an integer clamped to ±24 (`TRANSPOSE_MAX_ST`), a fraction rounded with halves away from zero (−1.5 → −2), 0 for junk, never −0. It is stored only when not 0. An invalid value drops the field, never the event. `normalizeEvent`, `putEvent`, `parseProject` and `serializeProject` keep it, and so does the loop's event diff, so an in-place tick is a real undo step. Drags, swaps, `remapEvent`, the loop's event copies and `propagate` (Copy exactly and Copy rhythm) carry it. `validateProject` warns on a bad value and on a tick on a rest.

- `melody.source` is `"midi"`, `"detected"` or `null`. A new project starts with `null` (None).
- `defaults.semitones` and `defaults.cents` (default 0) are the Manual default offset that Setup writes. They are used only when the effective pitch mode is Manual, and a placement's own `override.semitones`/`cents` wins. Every newly saved file carries them. `parseProject` replaces a non-numeric value with 0 and reports a warning; `validateProject` warns too.
- `len` (optional, place events only, beats > 0) is an explicit note length (owner decision 2026-12-22): the body is fitted to end at `pos + len` in either length mode (`endReason: 'length'`), or at the next event in its voice if that comes first. It moves, remaps and copies like `hold`; an event keeps only one of them, `hold` when both appear. `src/core/noteLength.js` holds the note values and the edit (`noteLength`, `nextNoteLength`, `setNoteLength`).
- `cut_in`, `cut_out` (optional, place events only, seconds > 0) come off the start and end of the syllable's slice for this placement (Q / W, `src/core/trim.js`). A swap drops them, and so does a rhythm copy that changes the syllable.
- `hold` (optional, place events only, beats > 0, relative to `pos`) records explicit H presses after the placement (owner decision "Hold wins"): the syllable keeps sounding to `pos + hold`. It travels with its event through drags, copies and propagation, and a grid remap scales it (`remapEvent`). An invalid `hold` drops the field, never the event.
- Mix levels (`song_gain_db`, `vocal_gain_db`, `duck_db`) are finite numbers. `parseProject` replaces a null, string or non-finite level with its default and reports it through its `warnings` option; the shell passes that option when it opens a project, so the repair shows as a warning toast.
- `pitch_mode` is one of `chord`, `keysnap`, `melody`, `manual`, `natural`. `length_mode` is `natural` (the default since project version 2), `stretch` or `overlap`. `parseProject` turns a version 1 default of `stretch` into `natural`; overrides on events stay.
- Events are sorted by `pos`, then `voice`, and `(voice, pos)` is unique within `POS_EPSILON`. Positions are stored through `canonicalPos`. Voices are integers ≥ 1.
- `session` is convenience UI state. A project without it opens with the cursor on beat 0 and every pointer on the first syllable.

## Module contracts

The signatures below are binding: other modules are written against them. An implementer may add exports but may not change these. When you hit a real problem with a contract, say so in your report.

### core/grid.js (written)
`BeatGrid(beats)` provides `.timeAt(pos)`, `.posAt(t)`, `.periodAt(pos)`, `.bars()`, `.barAt(pos)`, `.lastPos` and the static `BeatGrid.snap(pos, sub)`. The module also exports `sectionAt(sections, pos)`, `sectionIndexAt`, `canonicalPos`, `samePos` and `POS_EPSILON`.

### core/music.js (written)
`nameToPc`, `pcName`, `keyPrefersFlats`, `hzToMidi`, `midiToHz`, `midiName`, `scalePcs(tonicPc, scale)`, `chordPcs(rootPc, quality)`, `nearestMidiWithPc(src, pcs)`, `nearestOctaveOf(pc, src)`, `mod12`.

### core/gridEdit.js
Pure functions on a `beats` array (`[{t, downbeat}]`). Each returns `{ beats, mapPos }`, where `mapPos(oldPos) → newPos` keeps existing placements at the same musical moment.

- `shiftGrid(beats, dtSec)`: every beat moves. `mapPos` is the identity.
- `halveTempo(beats)`: keep every other beat, counted from the downbeat phase. `mapPos = p/2`.
- `doubleTempo(beats)`: insert midpoints. `mapPos = p*2`. Downbeats keep their beats.
- `setDownbeat(beats, index, meter = inferred, { scope = 'local' })`: re-flag downbeats every `meter` beats through `index`. `mapPos` is the identity. With `scope: 'local'` only the run of regular bars around `index` is re-flagged; the run stops at an irregular bar, which keeps its flags (on a uniform grid the run is the whole grid). `scope: 'all'` re-flags the whole grid. Also returns `meter`, `range` and `warnings`.
- `dragBeat(beats, index, newT, pinned, { mode = 'taper' })`: move one beat (owner decision "Beat drag and nudge warp, keeping detail"). Beats between the nearest pinned beat on each side (or the grid ends, which stay) move by d·w(j): d is the dragged beat's move and w is a raised-cosine taper in index (`taperWeight(u) = (1 − cos πu)/2`, 0 at the pin, 1 at the dragged beat). So each beat keeps its own offset from the old grid, and refined beats keep their refinement. If the taper would put two beats closer than `MIN_BEAT_GAP_S` (10 ms), it falls back to linear with a warning. `mode: 'linear'` (Alt+drag) re-interpolates the in-between beats linearly in index between the pins and the dragged beat (the old rule). `mode: 'ramp'` (a triangular taper) is kept for compatibility. `newT` is clamped so that every interval to a pin stays at least `MIN_BEAT_GAP_S` per beat. The dragged beat becomes pinned. Returns `{ beats, pinned, mapPos: identity, warnings }`.
- `nudgeBeat(beats, index, dtSec, pinned)`: the ±1 / ±10 ms keys and buttons. Only that beat moves. It is clamped to stay `MIN_BEAT_GAP_S` from both neighbours, and it becomes pinned. Returns `{ beats, pinned, mapPos: identity, warnings }`.
- `snapSpans(list, { tile = false, start = 0, end = null })`: puts span boundaries back on whole beats after a re-indexing map. Each boundary is rounded to the nearest beat and clamped to beat 0 or later, and spans that collapse are dropped. `tile: true` (sections) also makes the list tile `[start, end]` with no gaps and recomputes `repeat_of` when a span is dropped. Melody notes and placements are not spans and keep their exact moments.
- `replaceRegion(beats, t0, t1, tapTimes)`: tap-along. Fit period and phase to the taps with vendored `BeatAnchor`, mean interval and least squares. Replace the beats in `[t0, t1]` with the fitted beats, keeping the beat count in the region when the fitted tempo is within 15% of the old one. Otherwise, re-index and return a `mapPos` that is piecewise linear across the region.
- `inferMeter(beats)`: the most common downbeat spacing.

### core/positions.js
- `SUBDIVISIONS`: `[2, 3, 4, 6, 8, 12, 16, 24, 32]`.
- `nextSubdivision(n, dir = +1 | -1)`: moves along the ladder and keeps going past 32 with no upper limit (48, 64, 96, 128, …: alternately ×1.5 and ×4/3). Below 2 it stops at 2.
- `parseOffset(text, { periodMs })` → `{ beats } | { error }`. Accepts `+1/3`, `-3/16`, `1/4`, a decimal in beats (`0.25`, `-.5`), and milliseconds (`120ms`, `-35 ms`, `12.5ms`). Milliseconds are converted with `periodMs`.
- `toFraction(x, maxDen = 64)` → `{ num, den, exact }`, the best rational approximation.
- `formatPosition(pos)` → `"beat 3"`, `"beat 2 − 1/4"` or `"beat 2 + 1/3"`. It uses the nearest integer beat (ties go to the later beat, so 1.5 reads `beat 2 − 1/2`) and a U+2212 minus. Beats are numbered from 1 in the display: position 0 is "beat 1".
- `formatReadout(offsetBeats, periodMs)` → `{ fraction: '+1/3', beats: '+0.333', ms: '+176.4 ms' }`.
- `stepOptions`: the step-size selector entries.

### core/project.js
- `createProject({ songFile = 'song.json', clipFiles = [], clipIds = [] })`: defaults as in the example above. Each clip gets its own home voice: `clip_voices[c] = index + 1`.
- `normalizeEvents(events)`: canonicalize `pos`, sort by `(pos, voice)`, and drop exact duplicates, keeping the last.
- `findEvent(project, voice, pos)` → the event or null.
- `putEvent(project, event)` → `{ replaced: event | null }`. Insert in sorted order, replacing at the same `(voice, pos)`. This mutates `project.events`.
- `removeEvent(project, voice, pos)` → the removed event or null.
- `eventsInVoice(project, voice)`: sorted. `voicesInUse(project)` → sorted voice numbers.
- `effectiveSettings(project, event)` → `{ pitch_mode, length_mode, fill, formant_preserve, semitones, cents }`, with the override merged over the defaults. `semitones` and `cents` read the override, then `defaults.semitones`/`cents`, then 0. Only Manual mode uses them.
- `transposeSt(v)` and `TRANSPOSE_MAX_ST` (24): the tick value rule (see project.json).
- `holdBeats(v)` → a valid hold length, else 0. `holdEnd(event)` → `pos + hold`, or null. `remapEvent(event, mapPos)` → a copy at `mapPos(pos)` whose hold keeps its musical end (`mapPos(pos + hold) − mapPos(pos)`).
- `validateProject(json)` → `{ ok, errors[], warnings[] }`. `serializeProject(p)` → a string with 2-space indent. `parseProject(text, { warnings })` → a project, migrating missing optional fields. It pushes onto `warnings` every repair a hand-edited file needed: a non-numeric mix level or default offset. `normalizeMix(mix, warnings)` and `MIX_LEVELS` are exported.

### core/loop.js
`class PlacementLoop` wraps one project, its clips and the grid. It holds the cursor, the step and the pointers, and every action is undoable.

```js
new PlacementLoop({ project, clips /* clip json objects in order */, grid /* BeatGrid */, sections, session, end /* song end in beats, default Infinity */ })
.state  -> { cursor, step, triplet, activeClip, activeVoice, pointers: {clipId: index}, lastUsed: {clipId: syllableId|null}, clipVoices: {clipId: voice} }
.effectiveStep -> step * (triplet ? 2/3 : 1)
.pointerSyllable(clipId = active) -> syllable object
// Actions. Each returns a Change: { added: Event[], removed: Event[], audition: Event|null, message: string|null }
.placeNext({ opposite = false })   // Enter; Shift+Enter toggles opposite length mode
.repeat({ opposite = false })      // R
.rest({ hard = false })            // X; Shift+X sets hard: true
.fullStop()                        // Ctrl+Shift+X: a hard rest on every voice in use (and the active voice) at the cursor
.hold()                            // H: advance, and extend the previous placement's `hold` (see below)
.pick(syllableId, { opposite })    // a click in the tray: places it; the pointer moves to the one after it, in that syllable's clip
.skip()                            // S: the pointer moves on; the cursor stays
.undo()                            // Ctrl+Z / Backspace; returns the Change it reverted (added/removed swapped)
.redo()                            // Ctrl+Shift+Z / Ctrl+Y
.setCursor(pos) .halveStep() .doubleStep() .toggleTriplet() .setStep(beats)
.switchClip(dir = +1)              // Tab: the active clip cycles, and the active voice follows that clip's clipVoices entry
.setVoice(n)                       // number keys: active voice = n, recorded as the active clip's voice
.applyEdit(label, fn, hooks = null) // runs fn(project), records the events it added and removed as one undoable step (used by the editor for drags, deletes, swaps, overrides, ticks, propagation, grid edits); hooks { undo, redo } run when that step is undone or redone, for state outside the event list (AppState.setSyllableTranspose); with hooks, a step that changes no event is still recorded
.setGrid(grid, sections, end)      // after a grid or song change; end is optional
.setPointer(clipId, index)         // inside applyEdit: undoable
.setLastUsed(clipId, syllableId|null) // inside applyEdit: undoable; unknown ids are ignored
.toSession() / static fromSession(...)
```

- **Cursor bounds.** `end` is the song's last position in beats. AppState passes `grid.posAt(song.duration_s)` (or the decoded song's length), else the last beat, which is the editor's `songEndPos` rule. The cursor is clamped to `[min(0, grid.posAt(0)), end]` by `setCursor`, the advance after Space/R/X/H/full stop, on load (constructor, `fromSession`, `setClips`), in `setGrid` (a smaller `end` re-bounds the cursor and re-syncs `project.session`), and after undo and redo. The lower bound is song time 0, not beat 0, so a pickup before beat 0 stays reachable (OPEN: see "Owner decisions, 2026-12-18"). At the end, the cursor stays at `end`, so held Space keeps replacing the placement there.

- **Placing** writes `{ type: 'place', voice: activeVoice, pos: cursor, syllable }` through `putEvent`, so it replaces an event at the same `(voice, pos)` and Undo restores it. Then the cursor advances by `effectiveStep`.
- **Opposite:** `opposite: true` adds `override.length_mode`, set to the opposite of the project default.
- **Pointer wrap:** after the last syllable, the pointer goes back to the first.
- **lastUsed** is per clip. It is updated by place, repeat and pick, and by `setLastUsed` (the editor's Copy rhythm). With no lastUsed, `repeat` places the pointer syllable without advancing the pointer, and its message says so.
- **Hold** (owner decision "Hold wins") advances the cursor. When the active voice's last event at or before the old cursor is a placement that is still sounding into this step, H sets that placement's `hold` to `newCursor − pos` (only ever lengthening it) and records it as one undoable step; no new event is written. "Still sounding" means either that the step starts where the placement (or the last H on it) left the cursor, whatever the step is now, or that it starts within one current step of the placement or of its hold's end. The first anchor is in memory only, so a reopened project uses the step rule. After a rest, or with no previous event, H only advances.
- **Undo** restores cursor, pointers, lastUsed, active clip and active voice, and every event removed or added.
- **History** is unbounded and kept in memory only.

### core/renderPlan.js
`buildRenderPlan({ project, song, clips, grid, melodyNotes = null })` returns one `PlanEntry` per place event, in event order.

Here, "syllable" means `clipsById[clipOf(syllableId)].syllables` (find by id). Times are in song seconds, using `grid.timeAt`.

```
PlanEntry {
  key, voice, pos, syllableId, clipId, section,
  anchorTime,            // grid.timeAt(pos)
  leadIn,                // syl.anchor - syl.start   (always natural length)
  naturalBody,           // syl.end - syl.anchor
  lengthMode,            // 'stretch' | 'overlap' (effective)
  bodyOut,               // output body length in seconds
  stretch,               // bodyOut / naturalBody
  audioStart,            // anchorTime - leadIn   (may be < 0: export pads)
  audioEnd,              // anchorTime + bodyOut (+ crossfade tail when ending at a next syllable)
  endReason,             // 'next' | 'rest' | 'hard-rest' | 'natural' | 'section-end' | 'hold' | 'length'
  fadeInMs, fadeOutMs,   // boundary fades (slice fades; 10 ms when meeting a neighbour)
  truncateAt,            // for overlap syllables cut by a hard rest: song time, else null
  pitch: PitchTarget,    // from pitchTarget.js, with the event's transpose_st passed in: pitch.shift includes the ticks
  formantPreserve, fill,
  warnings: string[],    // from warnings.js
  // extras
  eventIndex, sectionLabel, sliceStart, sliceEnd,
  renderBody,            // audioEnd − anchorTime: the body to render, crossfade tail included
  tail,                  // crossfade tail in seconds
  soundEnd,              // where it actually goes silent: truncateAt ?? audioEnd
  holdEnd,               // pos + event.hold in beats (the recorded hold), else null
  sampleRate,            // the clip's sample_rate, 44100 when it has none (the stretch cap counts in it)
  missing                // the syllable id was not found in any clip
}
```

`melodyNotes = null` means the project's melody source decides (`resolveMelodyNotes`, below).

Rules, all from the spec's Length section:

- **Natural** (default, owner decision 2026-12-22). The body plays its natural length and the rest of the slot is silent. When the next event in the voice, in any section, comes sooner, the body is fitted into the slot as Stretch does it. An explicit `len` or `hold` still lengthens it.
- **Stretch.** Find the next event in the same voice after `pos` and inside the same section.
  - If the next event is a place, the body runs to that syllable's `audioStart`. If it is a rest, the body runs to the rest's time.
  - `bodyOut = max(0.040, (end − anchorTime) × fill)`. The body meets a next syllable with a 10 ms crossfade: it extends 10 ms past the meeting point and fades out over those 10 ms, while the next syllable fades in over its first 10 ms.
  - A rest ends the body with a 10 ms fade that finishes at the rest time.
  - With no next event in the voice within the section, the syllable plays at natural length (`endReason: 'natural'`).
- **Overlap.** Natural length. A soft rest doesn't stop it. A hard rest in its own voice at a time `T` inside its span sets `truncateAt = T` with a 10 ms fade, as does a full stop, which is a hard rest on every voice.
- **Stretch and hard rests.** A hard rest also cuts any *stretch* syllable still ringing. Normally the body already ends there.
- **Timing independence.** No entry's `audioStart` depends on another entry's stretch. Only `bodyOut` looks at the next entry.
- **Fill** applies to stretch only.
- **Rests across sections.** The first rest after a Stretch placement in its voice, in any section, still ends it (a fill over 100%, or a section-end body playing into the next section, is refitted to end there).
- **Hold wins.** A placement with a `hold` keeps sounding to `holdEnd`. A Stretch body whose next event is in a later section (or that has none) stretches to the hold's end (`endReason: 'hold'`), or meets the next syllable as in-section when that syllable starts by the hold's end. An Overlap body sustains to at least the hold's end. A hold never shortens a syllable: when the held slot (× fill) is shorter than the natural body, the natural length stays, `endReason` is `'natural'` or `'section-end'`, and the sound runs past `holdEnd`. So the sounding extent is `soundEnd`, and `holdEnd` is only the recorded hold. Rests and hard rests still cut a held body.

`stretchFor(entry)` and other helpers may be exported.

### core/pitchTarget.js
`pitchTarget({ mode, syllable, pos, song, grid, melodyNotes, manual: {semitones, cents}, confidenceThreshold, project, transpose = 0 })` returns `PitchTarget { sourceMidi, targetMidi, shift, skipped, reason, usedMode, tuningCents, transposeSt, baseShift, ticksOnly }`. `project` is optional: with `melodyNotes` null it decides the notes through `project.melody.source`, as `buildRenderPlan` does, so the editor's "next (Space)" preview matches the render. `PitchContext({ song, melodyNotes, confidenceThreshold, project })` and `pitchTargetIn(ctx, { mode, syllable, pos, manual, transpose })` are the batched form the render plan uses. `transpose` is the placement's own ticks (place event `transpose_st`); the syllable's default ticks are read from `syllable.transpose_st`.

- `sourceMidi = hzToMidi(syl.f0_hz)`. With no ticks, a missing `f0_hz` gives `skipped: true`, `shift: 0`, reason `'unvoiced'`. `f0_confident` is not read: a syllable whose pitch is not confident is still shifted from it (OPEN (a)).
- With no ticks, when `syl.voiced < 0.20`, the result is skipped with shift 0 and reason `'voiced<20%'`.
- **Semitone ticks** (owner decision 2026-12-18): `ticksOf(syllable, transpose)` = the syllable's `transpose_st` + the placement's, each through `transposeSt`. After the mode below has found its target, the ticks are added to it in every mode, Chord, Key-snap, Melody, Natural and Manual alike: `targetMidi` and `shift` both move by the sum. So the final **shift = the mode's own shift (`baseShift`) + syllable tick + placement tick**, and `transposeSt` is that tick sum. A syllable the modes skip (unvoiced, or voiced < 20%) has "no shift" as its target, so with ticks ≠ 0 it comes back `skipped: false`, `ticksOnly: true`, `baseShift: 0`, `shift` = the ticks exactly (no chord, key or melody snap), and its skip reason kept; `targetMidi = sourceMidi + ticks` when the f0 is known, else both stay null. With no ticks the result is exactly as before (`ticksOnly: false`, `transposeSt: 0`, `baseShift = shift`).
- **Chord:** the chord active at `pos` (the chord whose `[start_beat, end_beat)` contains pos). Take its tone nearest the source with `nearestMidiWithPc`. With no chord there, use the key tonic, from the key region at pos or else the global key (`usedMode: 'key-tonic'`).
- **Key-snap:** the scale tone of the key region at pos nearest the source.
- **Melody:** the melody note sounding at pos (`start_beat ≤ pos < end_beat`). Use the note's pitch class in the octave nearest the source.
  - A note whose `confidence` is below `project.melody.confidence_threshold` counts as no note. MIDI notes have confidence 1.
  - With no note, fall back to Chord (`usedMode: 'chord-fallback'`).
- **Manual:** `target = source + semitones + cents/100`. No tuning offset.
- **Natural:** target = source and shift 0. No tuning offset.
- **Tuning:** chord, keysnap and melody targets are equal-tempered integers plus `song.tuning_cents/100`.
- `shift = targetMidi − sourceMidi`, ticks included.

### core/melody.js
- `detectedMelody(song)`: notes from `song.melody`, in beats.
- `noteAt(notes, pos)`: the note sounding at pos. When several sound at once, the highest wins.
- `resolveMelodyNotes({ project, song, midiNotes })`: the notes Melody mode uses. Notes passed in (an aligned MIDI melody) win. With a project, only `melody.source: "detected"` reads the song's detected melody. Source `null` (None, a new project's default) or `"midi"` with no notes loaded gives none, so every Melody placement uses the Chord target (`usedMode: 'chord-fallback'`). Without a project, it returns the detected melody.

### core/propagate.js
- `suggestSource(sections, toIndex, { project })` → `{ mode: 'exact', from }`, or `{ mode: 'blank' }`.
  - It suggests `exact` from the most recent earlier section with the same base letter. The base letter is the label with primes stripped, so `A` and `A′` match. With a project, a matching section that holds events is preferred over a more recent empty one.
- `propagate({ project, song, grid, clips, fromIndex, toIndex, mode, voices: 'all' | number, pointers })` → `{ events, pointers, warnings }`.
  - Pattern: the events of section `fromIndex` (the selected voices), relative to the section start.
  - Alignment is by bars, from the downbeat flags: each source event is laid on the same bar, counted from the first downbeat, at the same offset into it. Pickup events before the source's first downbeat keep their place relative to the section start; when source and target open with different pickups, the whole pattern is laid out beat by beat from the target's start. A grid or section with no downbeat aligns on the section starts and loops every source length in beats.
  - Length mismatch: when the target is shorter, events at or past its end are dropped (an event past the end of a shorter target bar is dropped with a warning). When it is longer, pass p starts on target bar p × (source bar count). A source that ends part way through a bar still counts it as a whole bar, and a warning says so.
  - `exact` keeps the syllables. `rhythm` replaces each place event's syllable with the current pointer syllable of the clip the source syllable came from. That pointer advances and wraps, except for a **repeat**. Like the loop's R, a repeat is detected per clip: a source placement is a repeat when its syllable equals the previous placement of the same clip, on any voice, and that previous placement may lie before the source section. A repeat copies the clip's previous *copied* syllable without advancing.
  - Rests copy as-is. Overrides, holds and placement ticks (`transpose_st`) copy with their events in both modes.
  - The returned `events` are new events for the target section only. The caller applies them through `loop.applyEdit` and replaces target-section events in the selected voices.

### core/warnings.js
- `shiftWarning(shift)`: when `|shift| > 12`, returns `'shift ±N st'`. `planWarnings` reads the total shift (ticks included) and appends `' (ticks ±N)'` when ticks contribute.
- `shiftLimitWarning(shift)`: when `|shift| > SHIFT_LIMIT_SEMITONES` (36, the range over which the engine's pitch-scale snap is measured; not a hard limit), returns `'shift past the engine's tested ±36 st'`. Ticks on top of a Manual offset can reach it. The engine has no hard pitch clamp; its real limit is the stretch cap, which already reads the total shift.
- A ticks-only entry (pitchTarget `ticksOnly`) is not skipped, so it gets the normal shift, ±36 and cap warnings.
- `stretchWarning(ratio)`: when the ratio falls outside `[0.25, 4]`, returns `'stretch N×'`.
- `stretchCap(entry)` → `{ capped, cap, audibleSec, wantSec }` or null. It is the engine's own stretch cap for a plan entry, computed with `engine/rubberband.js` `fitSegmentOf` on the fit job's lengths (`leadIn + renderBody` out of `leadIn + naturalBody`, in `entry.sampleRate`). The body stretches at most `MAX_SEGMENT_RATIO / max(1, 2^(shift/12))` times, within the `MAX_ENGINE_SECONDS` output budget it shares with the tail extension. `audibleSec` counts from `audioStart`, lead-in included. The numbers equal the renderer's `fitCapOf`.
- `capWarning(entry)`: when the cap binds, returns `'capped at N×, silent after X s'` (X to one decimal). `planWarnings` adds it next to the unchanged `'stretch N×'` badge. The editor shows its own badge and drops this line when it does (UI.md), so the text must keep starting with `capped at`.
- `stackWarning(n)`: from 16 simultaneously sounding voices. The threshold is a constant.
- `planWarnings(plan)`: per entry.

### analysis/*
- `analyzeSong(buffer, { fileName, fileBytes, onProgress, signal, cooperative })` → `song.json`.
  - `buffer` is AudioBuffer-like: `{ sampleRate, length, numberOfChannels, getChannelData(c) }`.
  - It runs vendored `audioToTimeline`. In Node, `installOfflineAudio()` comes first, because the band renders need `OfflineAudioContext`.
  - Then `measureTuningCents`, then `refineBeats`, then `exportSongJson`.
- `exportSongJson(result, { audio, hash, fingerprint, sampleRate, durationS, tuningCents, refinedBeatTimes })`: pure.
- `refineBeats(beatTimesSec, channels, sampleRate, { windowMs: 30 })` → `{ times, moved: [deltaMs] }`.
  - Each beat moves to the strongest onset-envelope peak within ±30 ms. The envelope is a spectral-flux or rising-energy envelope at a 2–5 ms hop.
  - A beat with no clear peak (peak/median below a threshold) stays where it is.
- `measureTuningCents(channels, sampleRate)` → cents in [-50, 50), via songprint-fable `prepare` and `estimateTuning`.
- `midi.js`:
  - `parseMidi(bytes)` → `{ format, ppq, tracks: [{ index, name, notes: [{ tick, durTicks, midi, velocity, channel }] }], tempos: [{ tick, usPerQuarter }], timeSigs }`.
  - `midiMelody(parsed, { track, offsetBeats, beatScale, chordPick: 'highest'|'lowest'|'loudest' })` → notes `{ start_beat, end_beat, midi, confidence: 1 }` in song beats.
    - A MIDI beat is a quarter note, so `songBeat = offsetBeats + (tick / ppq) × beatScale`.
    - Simultaneous notes, where one starts within 1/32 beat of another or overlaps it, are reduced to one per `chordPick`.
  - `midiFitReport(notes, song)` → `{ lengthRatio, flags: [] }`. It flags a MIDI that ends more than one section before or after the song.
- `cache.js` (browser): `getCachedSong(fingerprintKey)` and `putCachedSong(key, songJson)` in IndexedDB database `remix-maker-analysis`. The key comes from vendored `SongFingerprint`.

### speech/*
- `syllabify(text)` → `{ words: string[], syllables: [{ label, word }] }`.
  - Words split on whitespace. Punctuation is stripped, except an internal `.`, which is a manual split (`moth.er` gives `moth`, `er`). An apostrophe stays inside a word.
  - Words without dots use spelling rules:
    - Vowel groups (`a e i o u`, plus `y` when it isn't word-initial) define the nuclei.
    - Consonants between nuclei split VC|CV. A single consonant goes to the next syllable (V|CV), except a final `-er`/`-ed`/`-es` after a consonant cluster.
    - Digraphs `ch sh th ph wh ck ng qu` and blends `bl br cl cr dr fl fr gl gr pl pr sc sk sl sm sn sp st str sw tr tw` are never split. `ck` and `ng` stay with the preceding syllable.
    - Silent final `e` (`-e` after a consonant, but not `-le`) adds no syllable.
    - `-le` after a consonant forms a syllable (`ta·ble`).
  - The labels are the actual letters of each piece.
- `syllableSpans(text)` → `{ words, syllables: [{ label, word, start, end }] }`: syllabify plus each syllable's UTF-16 offsets into its cleaned word (dots removed). A word's labels concatenate to the word, so the spans tile it; the aligner uses them to time each syllable from its letters.
- **Where slices come from** (owner decision 2026-12-18 "Words first", which replaced "Cuts come from word recognition"). Word segments are found in the audio with no transcript: by the speech model (`detectWordsFromEmissions`, see "speech/align/*") when it is loaded, else by the envelope (`detectWordsEnvelope`). The user types each segment's word or words, and each box's syllables are cut inside its own segment (`syllablesFromSegments`, below). The segment edges are the outer cuts. Inside a box of several syllables the boundaries come from the per-segment aligner, refined by `cutsFromAlignment`, or else from `proposeCuts` run on that segment alone (`envelopeSplit`). `proposeCuts` also supplies the envelope detector's split candidates.
- `cutsFromAlignment(mono, sampleRate, aligned, { pullDbPer10ms = 0.5, refine = true })`: one slice per transcript syllable by construction. `aligned.syllables` are `{ label, start, end, nucleus, confidence }` in clip seconds (first letter's start, last letter's end, vowel letter's time). Each cut goes to the minimum of the 1 ms band envelope between the two syllables' nuclei (searched no closer than 20 ms to either), pulled toward the aligner's boundary (the midpoint between one syllable's last letter and the next one's first) at 0.5 dB per 10 ms, then moves to just before the next syllable when a pause lies between them, as proposeCuts' cuts do. The speech extent walks out from the first and last nuclei as in proposeCuts, reaching at most 100 ms past the first and last aligned letters. `refine: false` keeps the aligner's boundaries. Returns proposeCuts' shape (`detected`/`added`/`merged` empty, `mismatch` 0) plus `labels`, `confidence` (0..1, the mean letter probability) per slice, `aligned` (the unrefined boundary behind each cut) and `source: 'aligner'`.
- `proposeCuts(mono, sampleRate, { expected })` → `{ cuts: [sec], speech: { start, end }, onsets: [sec], mismatch }`. The envelope fallback.
  - Onsets come from vendored `vocalActivity` and `syllableOnsets`. The cut between consecutive onsets is the envelope minimum between them.
  - With `expected` given and more onsets than that, keep the `expected` most prominent onsets.
  - The slices are `[speech.start, cuts[0]], [cuts[0], cuts[1]], …, [cuts[n-1], speech.end]`.
  - `mismatch` is `slices − expected`.
- **Word segments** (`speech/words.js`, pure; owner decision "Words first"). The model's half is in `speech/align/words.js`.
  - `wordPauses(mono, sampleRate)` returns the pauses between words: `activityEnvelope`'s quiet runs, joined when they overlap or lie within 10 ms of each other, of at least `PAUSE_MIN_S` (40 ms), in time order. A shorter quiet run is a stop closure inside a word.
  - `finishSegments(mono, sampleRate, cores, links)` holds the edge rules both detectors share. `cores` (`[{ first, last, ...}]`, time order) are the stretches each word is known to cover. `links[i]` joins core i and i + 1: either the pause between them, or `{ pause: null, at }` with a preferred cut time. A detected word is at least `MIN_SYLLABLE_S` (30 ms) long where the next word leaves room (20 ms before 2026-12-19).
    - A word after a pause starts `PREROLL_S` (30 ms) before the sound resumes.
    - A word before a pause ends where its level (the 1 ms activity envelope) has fallen `DROP_DB` (30 dB) below its loudest instant, or has reached the clip's noise floor plus `FLOOR_MARGIN_DB` (1 dB). The floor is the level of the clip's quietest 2% of milliseconds. The end never passes the next word's start and lies at most `TAIL_S` (0.5 s) after the core's end.
    - The first word walks back over its sound by the same rule, at most `LEAD_S` (0.3 s), unless a pause comes before it.
    - Two words with no pause between them share one cut: the band envelope's minimum between their cores, pulled towards `at` by `PULL_DB_PER_10MS` (0.5 dB per 10 ms).
    - It returns one `{ start, end, ...core fields, level_db }` per core. `level_db` is the core's loudest instant, in dB relative to the clip's loudest.
  - `detectWordsEnvelope(mono, sampleRate, { dipDb = ENVELOPE_DIP_DB })` → `{ segments, source: 'envelope' }`, the detector used when there is no model. It finds the sound islands between pauses and drops any shorter than `ISLAND_MIN_S` (60 ms). It splits each island at a `proposeCuts` cut whose band-envelope dip lies at least `ENVELOPE_DIP_DB` (10 dB) below the quieter peak on either side, then applies `finishSegments`. An island less than `ISLAND_ABOVE_FLOOR_DB` (6 dB) above the noise floor that is also unvoiced (`measureSlice` voiced < `ISLAND_VOICED_MIN`, 0.3) counts as noise and is dropped. So steady noise, silence and hum with clicks give `[]`, while a held vowel cropped to fill the clip still gives one word. Its segments carry `confidence: null` and `guess: ''`.
  - `cleanBoxText(text)`: trimmed, with inner whitespace collapsed.
  - `boxProblem(seg)` → `{ name, message, token, kind }`, or null for a box with no problem, one not typed yet and a skipped one. The kinds are:
    - `'letters'` (TranscriptError): no syllable in it.
    - `'number'` (TranscriptError): a token with a digit. The message comes from `numberMessage` (`align/normalize.js`), the aligner's own wording: `"2": type numbers as words (for example "two")`.
    - `'empty'` (AlignmentError): the segment is 0.1 ms long or less.
    - `'fit'` (AlignmentError): two or more syllables and less than `MIN_SYLLABLE_S` (30 ms) per syllable, counted in whole microseconds (`segmentHolds`). One syllable fits any segment that is not empty: its slice is the segment as detected or drawn.

    The Clips screen (`segmentStatus`), `syllablesFromSegments` and `validateClip` all use this wording. The aligner can add one more problem when it runs: a letter the model cannot spell.
  - `segmentHolds(start, end, n)`: the segment is longer than 0.1 ms and, for n ≥ 2, gives each syllable at least `MIN_SYLLABLE_S`, in whole microseconds (60 ms holds two syllables even when `end - start` reads 0.05999...). One syllable needs only a segment that is not empty. It is the one rule behind `'empty'` / `'fit'`, `boxNeedsAlignment`, and the boxes `syllablesFromSegments` and `transcriptFromSegments` leave out.
  - `holdApart(cuts, s, e, want)` → the `want` inner cuts, sorted and moved as little as possible (least squares) so every piece of [s, e] is at least `MIN_SYLLABLE_S` long. That needs room for `want + 1` such pieces; with less, every piece is at least a (`want + 1`)-th of the segment. `syllablesFromSegments` never asks it for more than fits (`segmentHolds`). Used by `envelopeSplit` and the aligner path of `syllablesFromSegments`.
  - `boxNeedsAlignment(seg)`: the box is typed, not skipped, has two or more syllables, and has room for them (`segmentHolds`). `segmentsNeedAlignment(segs)`: some box has two or more syllables.
  - `transcriptFromSegments(segs)` joins the typed boxes in time order with spaces. It leaves out skipped boxes, boxes with no syllable, and boxes whose own segment cannot hold their syllables (`segmentHolds`: `'empty'`, `'fit'`).
    - Each box is judged on its own edges, as `boxProblem` and the Clips screen's `wordsWithSlices` judge it. The screen makes slices for every box it keeps and takes its transcript from here, so judging a box differently would shift every label after it.
    - For segments that do not overlap and lie inside the clip, it gives the same transcript as `syllablesFromSegments`.
    - Overlapping segments come only from old or hand-edited files. There `syllablesFromSegments` raises a box's start to the end of the box before, and a box of several syllables left too little room makes no slices. It stays in this transcript, though, and the screen gives it equal parts of its own segment.
  - `prefillSegmentText(segments, transcript, { syllables })` → `{ segments, applied, method: 'time'|'order'|null, placed, lost }`. It fills only empty boxes that are not skipped.
    - With `syllables` (an old clip's labelled word slices), each syllable goes to the segment it overlaps most. A box gets its syllables in order, with one word's syllables joined back (with dots where `syllabify` would otherwise split the joined word differently). So a word cut by a segment edge is typed as its parts (`fuck` | `er`). This is method `'time'`, and it gives the same boxes as the Clips screen's `prefillFromSlices`.
    - With no timing, word k goes to the k-th segment that is not skipped, and only when the counts match (method `'order'`). A matching count can still be one box off (clip1's first segment is the previous phrase's tail), so the screen asks the user to check each box.
  - `reconcileSegments(previous, detected, { minS = ISLAND_MIN_S })` → `{ segments, kept, added, trimmed, dropped }`. Every previous segment that is typed, skipped or hand-edged is kept exactly: edges, text and flags. The new segments fill the time between them, trimmed off the kept ones, and pieces shorter than `minS` are dropped.
  - `envelopeSplit(mono, sampleRate, s, e, n)` → n + 1 bounds. It runs `proposeCuts` on the segment alone with `expected: n` and fits the result to exactly n − 1 inner cuts: extra cuts are dropped closest-pair first, missing ones are added at the middle of the longest piece, and with no cut at all the parts are equal. Every slice is at least `MIN_SYLLABLE_S` (30 ms) long when the segment has room for that (`segmentHolds`, which `syllablesFromSegments` checks first): the cuts go through `holdApart`.
  - `syllablesFromSegments(mono, sampleRate, segments, { alignSegment = null })` → `{ slices, labels, syllables, confidence, segmentOf, transcript, words, segments, source }`. It takes the boxes in time order, any input order, with overlaps clamped (a later start is raised to the earlier end).
    - Skipped and no-letter boxes make no slices. Neither does a box on an empty segment, nor a box of several syllables whose segment cannot hold them at `MIN_SYLLABLE_S` each (`segmentHolds`; this also applies behind a `'number'` problem reported first). Such a box gets `status: 'error'`, `count: 0`, `method: null` and is left out of the transcript, as the Clips screen does. Until 2026-12-19 a crowded box got equal parts (39 syllables in 793 ms: 20 ms slices) and an empty one got a zero-length slice.
    - A one-syllable box is its segment (`method: 'single'`, no aligner call). It keeps that segment however short, as long as it is not empty: the screen keeps a hand-cut 20 ms word slice, and refusing it deleted the slice (second review 2026-12-19).
    - A box of several syllables is split by `alignSegment(seg, text)` (`'aligner'`). Its syllable times go through `cutsFromAlignment`, then `holdApart`, held inside the segment. Without `alignSegment`, or when it throws or returns the wrong count, the box gets `envelopeSplit` (`'envelope'`). No slice cut from a box of several syllables is shorter than `MIN_SYLLABLE_S` (30 ms). Review 2026-12-19: per-segment alignment had written 10-29 ms slices (clip1's "twenty-two" ended in a 10 ms "two"; the rant had moth 29, the 25, a 20 and of 20 ms).
    - Errors never throw. A `boxProblem`, TranscriptError, AlignmentError or wrong syllable count comes back as that segment's `status: 'error'` and `error`. A box that fits its segment still gets as many slices as it has syllables (an aligner error falls back to `envelopeSplit`). One that does not fit gets none (count 0). No other box is affected.
    - `segments[i]` follows the input order: `{ index, start, end, text, skip, status: 'ok'|'skipped'|'unlabeled'|'error', error, first, count, method }`, with `method` one of `'single'|'aligner'|'envelope'|null` and `count` 0 for a box that makes no slices.
    - `syllables` equals `syllabify(transcript).syllables`, so `buildClip({ transcript, slices })` labels every slice from its own box.
    - `source` is `'aligner'` when every split box was aligned, `'envelope'` when any was split by the envelope, and `'none'` when no box needed a split.
- `measureSlice(mono, sampleRate, { start, end })` → `{ anchor, f0_hz, f0_confident, voiced, loudness_db, octave_up }`.
  - `anchor` (`findAnchor`) is the **vowel onset** (owner's decision, 2026-12-18), searched in `[start, start + 0.6 × (end − start)]`. The clip's vowels are found once per clip, so a dragged cut moves the anchor only when a vowel onset enters or leaves the window. The anchor is the onset of the first vowel in the window whose peak is close to the loudest one there. An onset just before the start counts, clamped to the start, and a cut inside a still-loud connected vowel anchors at the start. With no usable vowel (whispered or unvoiced slices, or a raw mix whose music masks the voice), it falls back to the steepest rise of the 250–3500 Hz band envelope (6 ms smoothing, dB) leading into sound near the slice's loudest point, then the steepest rise of any level, then the start.
  - Pitch is autocorrelation on 40 ms frames at a 10 ms hop. The frame tracker covers 65–500 Hz (`F0_MIN_HZ`, `F0_FRAME_MAX_HZ`). `slicePitch` then decides per slice whether the pitch is really the octave above, up to `F0_MAX_HZ` (800 Hz), from the voice-band correlation at half the period and an odd-harmonic level check (`OCTAVE_ODD_UP_DB` −9, `OCTAVE_ODD_AMBIG_DB` −5). `octave_up` is true when that test clearly read the upper octave. An ambiguous test makes the pitch not confident.
  - `voiced` is the fraction of frames that are voiced (normalized autocorrelation ≥ 0.5) and also periodic in the voice band (≥ 0.4). `f0_hz` is the median of the voiced frames within 12 dB of the loudest one, and it is null when no frame is periodic in the voice band. `f0_confident` needs at least 3 such frames that agree within 3 semitones (interquartile spread).
- `octaveGuard(syllables, medianHz, clearUp)`: a syllable more than 7 semitones from the clip median is folded by octaves toward it, and marked `f0_confident: false`. This skips `f0_manual`. It also skips a pitch above the median whose slice clearly read the upper octave (`clearUp[i]`, from `octave_up`, which is not serialized) while it is under `OCTAVE_EXEMPT_MAX_ST` (9.5 st) over the median. At 9.5 st or more it folds like any other. `clipMedianHz` is the median over the same selected frames the slices use.
- `trimToZeroCrossings(mono, sampleRate, start, end, { searchMs: 5 })` → `{ start, end }`.
- `fadeMs(slice)` → 3–5 ms.
- `splitPhrases(slices, mono, sampleRate, { pauseMs: 250 })` → phrase indices.
- `buildClip({ id, audio, sampleRate, duration, transcript, slices, labels, mono, warnings, wordSegments, wordSource })` → clip json. It measures, guards, trims and splits phrases. The zero-crossing trim never shortens a word slice of at least `MIN_SYLLABLE_S` below that. Such an edge stays put, and so does the same edge of every slice that shared it, matched by time, so a region sorted between two words cannot leave them overlapping. Before 2026-12-19, 30 ms slices were saved up to 0.34 ms shorter on the eval clips (moth at 29.66 ms on the rant). A slice input's `transpose_st` is kept on its syllable, so a caller that rebuilds a clip (cut edits, word rebuilds) must pass each surviving syllable's ticks through its slice input. The Clips screen does this with `sliceInput`, `carryManual`, `carryTicks` and `spliceWordSlices`. `wordSegments` and `wordSource` become `word_segments` / `word_source` (see clip json). With `wordSegments` and `transcript` left undefined, the transcript is derived from the segments.
- `validateClip(json)` → `{ ok, errors, warnings }`. For `word_segments` it reports these errors: not an array, an entry that is not an object, non-numeric or reversed edges, edges outside the clip, non-string text, non-boolean `skip`/`start_manual`/`end_manual`. It warns on: a bad `word_source`, a non-string guess, confidence outside [0, 1], segments out of time order or overlapping, each `boxProblem`, and a transcript whose words are not the typed boxes' words. No code under `src/` calls it; tests and tools do.
- `normalizeWordSegments(list, duration, warn)` and `WORD_SOURCES` (`['aligner', 'envelope']`) are exported.

### speech/align/*
A CTC speech model that runs in the browser. Under the owner decision "Words first" (2026-12-18), which is what the Clips screen does now, it has two jobs:

1. **Detect** the word segments of a clip with no transcript (`detectWordsFromEmissions`).
2. **Time the syllables inside each typed box** against that box's own segment only (`segmentAligner`).

The whole-clip forced aligner of the earlier decision "Cuts come from word recognition" is kept for `tools/eval-align.mjs` and for compatibility; nothing in `src/ui` calls it any more. That covers `align`, `suggest`, `alignClip`, `suggestTranscript` and `proposeCutsWithAligner`. The notes and measurements are in the headers of `src/speech/align/words.js` and `src/speech/words.js` (words) and `src/speech/align/index.js` (whole clip).

- **Units.** Each space-separated token the user types in a box is one word to the aligner, and its slices are its syllables.
  - A one-syllable token is one slice.
  - A token of several syllables (`mother`) is split where `syllabify` splits its letters (`syllableSpans`). The boundary is timed from the aligner's letters on either side of the split.
  - A box can hold several tokens when the detector merged words (`son of a` is three slices).
  - Typing syllables as separate tokens is how the user forces a split of their own (`fuck in`, `stew pid`), and a dot splits by hand (`moth.er`).
  - The word separator between tokens is optional to the Viterbi (`DEFAULT_SEPARATOR = 'optional'`), so a speaker running them together costs nothing.
- **Detection** (`words.js` `detectWordsFromEmissions(em, mono, sampleRate, { vocab, letterMass = LETTER_MASS, separatorProb = SEPARATOR_PROB })` → `{ segments, source: 'aligner' }`).
  - A frame is a letter frame when the letters (not blank, not the word separator `|`) hold at least `LETTER_MASS` (0.3) of its probability.
  - Letter frames inside a pause (`wordPauses`) are dropped: the model "hears" letters in a breath or in the bleed before clip1's first word.
  - Consecutive letter frames are one word unless a pause lies between them or the separator reaches `SEPARATOR_PROB` (0.5) there. Each run of letters is a word core, from its first letter frame to its last.
  - Its edges come from the audio (`finishSegments`), because letters sit late in their sounds: "mother"'s first letter is 195 ms in on clip1.
  - Each segment carries `confidence` (the mean letter probability), `guess` (the greedy spelling, lower case), `letters` and `level_db`.
  - Neither `confidence` nor `guess` drops or names a segment. Letter probability does not say whether a segment is speech: a noise tail scores 0.58, real words 0.16–0.96. The user skips what is not a word.
- **Per-segment syllables** (`words.js` `segmentAligner(em, { vocab, marginS = SEGMENT_MARGIN_S, garbage, separator })`). It returns the `alignSegment(seg, text)` that `syllablesFromSegments` calls.
  - It force-aligns the box's text (`alignTranscript`, the same Viterbi with garbage edges) against only the emission frames of `[start − 0.1 s, end + 0.1 s]` (`SEGMENT_MARGIN_S`). So a wrong box cannot move any other box's cuts, and the whole-clip drift (Known limits) cannot happen.
  - It throws `TranscriptError` (a digit, a letter the model cannot spell). It throws `AlignmentError` when the box has more letters than its segment has model frames (20 ms each).
  - `syllablesFromSegments` refines the returned syllable times with `cutsFromAlignment`, held inside the segment. The segment's own edges stay the outer cuts.
- **Model.** `MODELS[DEFAULT_MODEL]` (`models.js`) is `hubert-large-q4`: `Xenova/hubert-large-ls960-ft` `onnx/model_q4.onnx`, pinned to revision `51ae75e…`, 241,498,349 bytes, the 32-symbol upper-case wav2vec2 960 h vocabulary, input normalised. Licence Apache-2.0, upstream `facebook/hubert-large-ls960-ft` (the Xenova ONNX repos declare none of their own). The other `MODELS` entries (`hubert-large-q8`, `xlsr-en-q4`, `base-960h`, `base-960h-q8`) are measured alternatives kept for `tools/eval-align.mjs`. `modelUrl(model, baseUrl)` gives the Hugging Face URL at the pinned revision, or a local mirror laid out as `models/<repo with _>/<file>`.
- **Caching** (`cache.js`). `fetchModel(url, { onProgress, signal, expectBytes })` downloads once and stores the response in Cache Storage `remix-maker-aligner-v1` (`CACHE_NAME`), keyed by the pinned URL, so a new revision is a new entry and the app works offline after the first load. Bump `CACHE_VERSION` when the stored format changes; the old cache is deleted on the next load. Progress reports `{ phase: 'download', loaded, total, cached }`. `isModelCached(url)`, `clearModelCache()`.
- **Runtime** (`runtime.js`). onnxruntime-web from `vendor/onnxruntime-web/`, imported by relative URL. `resolveBackend(requested, { detect })`: `'auto'` uses WebGPU when `navigator.gpu` gives an adapter, else WASM. An explicit `'webgpu'` with no adapter runs on WASM with `fallbackReason` `'no WebGPU adapter in this browser'`, so the reported backend is the real one. A WebGPU session that fails to create falls back to WASM with the error as its reason. The WebGPU bundle is used only on WebGPU; WASM uses the smaller WASM-only bundle. With no COOP/COEP the page is not cross-origin isolated, so WASM runs on one thread.
- **Pipeline** (`features.js`, `aligner.js`, `ctc.js`, `syllables.js`). Resample to 16 kHz mono (a sinc resampler equivalent to torchaudio's), zero-mean unit-variance, then the model; audio longer than 30 s runs as 30 s windows (`planChunks`, `chunkS` 30, `overlapS` 2) that keep only frames at least 2 s from their inner edges, stitched to one frame sequence (20 ms frames). Then come log-softmax emissions, computed once per clip and shared by detection, the per-segment Viterbi and the whole-clip one.
  - The Viterbi is `forcedAlign`, which works like torchaudio's `forced_align`, plus the optional separators and "garbage". Untranscribed audio before the first or after the last typed word costs `DEFAULT_GARBAGE` (0.5 nats a frame) over the best label, so a text that starts inside its span does not drag its first word back.
  - The words flow runs it on one segment's frames, and the old flow ran it over the whole clip.
  - Letters → syllable times (`syllableFrames`, `syllableBoundaries`), then `cutsFromAlignment` (see "speech/*").
- **Transcript normalisation** (`normalize.js`, `buildTargets`). Case folds to the vocabulary's; typographic apostrophes become `'`; accented letters fall back to their base letter. Any token containing a digit throws a `TranscriptError` with a hint in words (`"20": type numbers as words (for example "twenty")`), because "20" would be one slice where "twenty" is two. A character the model cannot spell throws `TranscriptError` naming the typed token (`e.token`), so the UI can select it.
- **Errors.** `TranscriptError` (`token`); `AlignmentError` when the clip (or segment) is shorter than one model frame (25 ms), when it has fewer frames than the text has letters (checked before the Viterbi runs) or when the Viterbi cannot fit the tokens; `AlignerTimeout`; load and runtime failures. In the words flow a box's own problems are found first (`boxProblem`), and per-box errors come back on that box's result entry, never as a failed request.
- **Worker** (`worker.js` wires `worker-core.js` `createAlignerHandler({ post, fetchModel, createSession, models })` to `self`).
  - The messages are `load`, `align`, `suggest`, `detect` (`{ mono, sampleRate, clipKey, opts, wantEmissions }`), `alignWords` (`{ mono, sampleRate, segments, clipKey, opts, wantEmissions }`) and `dispose`.
  - They run strictly one at a time from a promise queue, because two overlapping `session.run()` calls on one WebGPU session never return (reproduced: two concurrent `align()` calls hung the worker for good).
  - On dequeue it posts `{ type: 'progress', id, phase: 'start' }`. Then it posts `download` and `compile` progress, and `{ phase, done, total }` after each 30 s chunk of the model run (a clip under 30 s gets a single 1/1 when the model finishes). The phase is `'detect'` for a `detect` request and `'align'` for the others. Last comes `result` or `error { name, message, token }`.
  - `detect` returns `detectWordsFromEmissions`' result plus `model`, `backend`, `emissionsReused` and `ms { model, detect }`.
  - `alignWords` returns `syllablesFromSegments` with `segmentAligner`, plus `model`, `backend`, `emissionsReused` and `ms { model, align }`.
  - **Emissions cache.** The worker keeps the model output of the last `EM_CACHE_SIZE` (8) clips, least recently used first. The key is `emissionsKey(clipKey, mono, sampleRate)`: clip id, sample count, sample rate and a hash of 64 samples, so audio replaced under the same id re-runs the model.
    - Any request with the same key reuses them (`emissionsReused: true`, `ms.model` 0), including one sent while that clip's first run is still going.
    - A failed run is never reused. `dispose` and a model change clear the cache.
    - With `wantEmissions: true`, `detect` and `alignWords` also return `emissions: { logp, T, V, vocab }`, a copy transferred to the client.
- **Client** (`client.js`).
  - `new AlignerClient({ model = DEFAULT_MODEL, baseUrl = null, backend = 'auto' })`.
  - `.load({ onProgress })` → `info { model, backend, fallbackReason, cached, bytes, ms }`. `.ready` is true once it has finished.
  - `.detectWords(mono, sampleRate, { clipKey, onProgress, opts: { letterMass, separatorProb }, timeoutMs })` → the worker's `detect` result.
  - `.alignWords(mono, sampleRate, segments, { clipKey, onProgress, opts: { marginS }, timeoutMs })` → the worker's `alignWords` result, plus `local`.
  - `.hasEmissions(mono, sampleRate, clipKey)` → whether this clip's model output is kept here. It needs a clipKey.
  - `.align(mono, sampleRate, transcript, { clipKey, onProgress, opts, timeoutMs })` (whole clip) → `cutsFromAlignment`'s result plus `alignment`, `model`, `backend`, `emissionsReused`, `ms { model, align }`.
  - `.suggest(mono, sampleRate, { clipKey, onProgress, timeoutMs })`: a greedy decode of the whole clip. It is never applied automatically, and it is poor on the example speaker.
  - `.dispose()`.
  - Samples are always copied, never transferred away from the caller.
  - **Kept model output.** The client keeps each clip's emissions on the main thread, in an LRU of `EM_CACHE_SIZE` (8) keyed by model and `emissionsKey`, about 170 KB for the 27 s rant. The first `detectWords` or `alignWords` for a clip (with a clipKey) fills it, through `wantEmissions`.
    - From then on `alignWords` runs synchronously on the main thread inside the call, with no `load()`, no worker and no queue. The result has `local: true`, `emissionsReused: true` and `ms.model` 0.
    - So a typed word never waits behind another clip's model run (review 2026-12-18: 23 s on WASM).
    - `dispose()` clears the kept output; a timeout teardown keeps it (the same model reloads).
  - **Timeout.** `alignTimeoutMs(seconds, backend)` = 20 s + clip length × (1 s on WebGPU, 4 s on WASM). It counts from the worker's `start` message, so time queued behind other clips never counts. It applies to `align`, `suggest`, `detectWords`, and `alignWords` when the call goes to the worker; `load` and `dispose` have none. `timeoutMs: 0` disables it. On expiry the worker is terminated, every pending request rejects with `AlignerTimeout`, `info` is cleared, and the next call reloads the model (about 1 s from Cache Storage).
- **Entry points** (`index.js`). None of them waits for a download: the caller loads the aligner (`load()`) and calls again when it is ready.
  - `detectWordsWithAligner(mono, sampleRate, { aligner, clipKey, onProgress, timeoutMs, previous })` → `{ segments, source, fallbackReason, model?, backend?, emissionsReused?, ms?, reconciled? }`.
    - It returns the model's segments when `aligner.ready` and the model finds some.
    - Otherwise it returns `detectWordsEnvelope`'s with `source: 'envelope'` and a `fallbackReason`: null when no aligner was ready, the error's message when the model failed, or `'the model heard no words'` when the model found none and the envelope did (sung or processed vocals).
    - When neither finds any (steady noise, silence) the result is `{ segments: [], source: 'aligner', fallbackReason: null }`.
    - With `previous`, the segments go through `reconcileSegments(previous, detected)` and the result carries `reconciled { kept, added, trimmed, dropped }`.
  - `syllablesForWords(mono, sampleRate, segments, { aligner, clipKey, onProgress, timeoutMs, wait = true })` → `syllablesFromSegments`' result plus `fallbackReason`. From the aligner it also carries `model`, `backend`, `emissionsReused`, `ms` and `local`.
    - It calls the aligner only when some box passes `boxNeedsAlignment` and the aligner is ready or already holds this clip's output (`hasEmissions`). Otherwise it returns the envelope result with `fallbackReason: null`.
    - When the aligner call fails, it returns the envelope result with the error as `fallbackReason`.
    - `wait: false` matters only when the clip's output is not kept and the worker must run the model. It then returns the envelope result at once, plus `pending`: a promise of what `wait: true` would have returned.
  - `proposeCutsWithAligner(mono, sampleRate, transcript, { aligner, clipKey, onProgress, timeoutMs })` is the old whole-clip entry point, kept. It returns `{ ...aligner result, source: 'aligner' }` when the aligner is ready and the transcript has syllables. Otherwise, or when alignment throws, it returns `{ ...proposeCuts(...), source: 'envelope', fallbackReason, token }`:
    - `fallbackReason` is null when no aligner was ready, `'no transcript'` when one was ready but the transcript has no syllables, or the error's message (for a timeout, `'aligner did not answer within N s; it will reload on the next call'`).
    - `token` is the TranscriptError's.
- **Measured, words** (`tools/eval-words.mjs`, Chrome WebGPU, RTX 3060, 2026-12-19, default model; report `.smoke/words/detect/eval-words.json`).
  - **Detection on clip1** (truth word starts 0.445 1.158 1.685 2.085 2.170 2.495, end 3.300). The model gives 6 segments, but not the 6 words:
    - the previous phrase's "fuck" tail that the crop keeps (0.13–0.45 s);
    - mother;
    - fuck | er (the separator reaches p 0.55 between them);
    - "son of a" as one segment;
    - bitch.

    The nearest segment edge to each truth edge is off by 0 11 21 −379 329 4 −35 ms, 5 of 7 within 40 ms; the starts of "of" and "a" lie inside the merged segment. The envelope detector gives 0 11 95 −305 329 4 −35 ms (4 of 7).
  - **Detection on vox_full.**
    - Against whisper: the model gives 50 segments for whisper's 46 words (23 one-to-one, 9 merged, 3 split, 15 extra).
    - Against the dev set: of its 48 words, 26 stand alone in a segment, 21 share one, 1 is split and none is missed. 10 of the 13 segments holding no word are the music after 23.3 s.
    - The envelope detector gives 53 segments and isolates 15 of the 48.
  - **Detection cost.** On WebGPU the model run takes 287 ms (clip1) and 738 ms (vox_full); the whole request takes 304 and 784 ms. Detection from the emissions takes 16 and 44 ms, and the envelope detector 15 and 47 ms.
  - **Syllables on clip1.** With the detected segments typed `(skip) | mother | fuck | er | son of a | bitch`, the errors against truth are 1 −12 11 −5 21 −6 36 4 −35 ms: 7 of 9 within 30 ms, all within 40 ms. The last edge is the detected segment's own end. The old whole-clip `align()` gives 15 −12 −37 −5 21 −6 36 4 −20 ms. With the truth word segments typed, the errors are 0 −12 0 −5 0 0 0 0 0 ms: only moth|er and fuck|er are aligned there. The Clips screen with the real model gives the same 1 −12 11 −5 21 −6 36 4 −35 ms (`tools/e2e/clips.mjs --only=words`, cold and warm).
  - **Syllables on the rant** (vox_full), with the detected segments typed from the dev set, "God damn it" included:
    - 46 of 50 dev-set onsets lie inside their own slice (20 of the 24 in boxes of several syllables). The anchor median is 32.2 ms, and 38 anchors lie within 50 ms.
    - The whole-clip `align()` of the same words on the same emissions gets 39 of 50 (17 of 24), 40.9 ms and 32, and loses the last six syllables. Per segment, only "of" of that tail misses.
    - Typed as whole words (each word in its first syllable's segment, no merges), 45 of 50.
    - With the rant's segments typed as the review typed them in the labeler (`REVIEW_RANT`, step "syllables vox_full, the review's typing"), per-segment syllables give 34 of 50 onsets in their own slice (16 of the 30 in boxes of several syllables), an anchor median of 42.1 ms and 29 within 50 ms.
    - No slice that `syllablesFromSegments` makes in the eval clips is under 30 ms, in its output or in the saved clip.
  - **Negative result: the aligner is no better than the envelope inside a segment.** With no aligner (`envelopeSplit` inside the same typed segments):
    - clip1 gives 1 −12 11 −5 21 −6 −3 4 −35 ms, 8 of 9 within 30 ms ("a" −3 instead of 36).
    - The rant gives 50 of 50 onsets in their own slice (24 of 24), an anchor median of 33.1 ms and 36 within 50 ms.

    So on these two clips the per-segment aligner keeps fewer onsets in their slices than the envelope split, and is only slightly better on anchors (38 against 36 within 50 ms). Its four rant misses are boxes it is unsure of ("go" 0.03, "of" 0.00). A confidence gate tuned on these two clips was not adopted: there is no held-out data, and anchors got worse. See OPEN (d).
  - **Speed of the per-segment step.**
    - After `detectWords`, `alignWords` is local: every box of the rant in one call takes 43 ms on the main thread (cold envelope analysis; about 3 ms warm in Node), and clip1 takes 6 ms.
    - A typed word on clip1 answered in 6.1 ms while vox_full was being detected under a new key (778 ms).
    - A clip first seen by `alignWords` costs one worker run (774 ms, 724 ms of it the model), then 43 ms locally with the same slices.
    - With `wait: false`, the envelope split arrives in 16 ms and the aligner's slices 791 ms later, identical to `wait: true`.
  - **In the app** (`tools/e2e/clips.mjs --only=words`, real model, 31 keystrokes for clip1).
    - Cold (browser cache cleared, the model fetched from the local mirror): the labeler opens on the envelope's words 34 ms after Add clip, the model's words replace them at 2.0 s, and the slices are built at 2.2 s.
    - Warm: the model wins the 250 ms race, the labeler opens on its words at 172 ms, and the slices are built at 241 ms.
  - **Background noise** (Node, on the review's signals; `.smoke/words/detect/review-probe-after.txt`).
    - clip1 with white noise about 20 dB under the speech: the last word ends 78 ms early (it was 100 ms late).
    - With 1 s of that noise padded before and after: 43 ms early, from either detector (it was 159 ms late from the model's segments and 408 ms from the envelope's). But only 3 and 2 of 7 edges lie within 40 ms, because the padded noise hides clip1's short pauses.
    - Noise alone, silence, and hum with clicks give no segments.
- **Measured, whole clip** (`tools/eval-align.mjs`, Chrome, RTX 3060, 2026-12-18; default model, identical on both backends). This is the old flow, still the model gate.
  - clip1 boundaries against `.smoke/accept/m2-truth/truth.json` are 15 −12 −37 −5 21 −6 36 4 −20 ms, 7 of 9 within 30 ms. proposeCuts gets 3 of 9, up to 367 ms off. Refinement takes the aligner from 5 to 7 of 9.
  - vox_full: 39 of 50 dev-set vowel onsets lie inside their own slice with the full transcript, 35 of 46 with the owner's; the anchor median is 40.9 ms. vox_vocals: 35 of 50.
  - Model time on the 27 s rant is 0.73 s on WebGPU and 22.9 s on WASM. A reload from Cache Storage takes 0.5–0.9 s. A re-align after a transcript edit takes 0 ms in the model and about 5 ms to align.
  - The other models were worse on clip1 or the dev set, or fell off WebGPU (numbers in `index.js`).
- **Gates.**
  - `node tools/eval-align.mjs` exits 1 when the default model fails any of these:
    - clip1 at least 7 of 9 boundaries within 30 ms;
    - deterministic output;
    - a second load from Cache Storage;
    - the right `TranscriptError` token (`Жfucker`);
    - a transcript edit reusing the emissions;
    - concurrent requests (an edit during vox_full's first run, plus clip1) reusing them with clip1's cuts unchanged;
    - a WebGPU-labelled run spending under 5 s in the model on vox_full;
    - WebGPU actually used when an adapter exists;
    - no page errors.
  - `node tools/eval-words.mjs` (port 8441, one Chrome, closed in `finally`; `--rescore` re-scores a saved run) exits 1 when any of these fails:
    - detection is deterministic across model runs;
    - the model output is reused;
    - `alignWords` after detection runs on the main thread;
    - a typed word does not wait for another clip's detection;
    - `wait: false` gives the envelope result and then the aligner's identical result;
    - a new clip key costs one worker run and is then local;
    - syllables are deterministic;
    - a wrong box leaves the other segments unchanged;
    - the typed rant keeps "God damn it";
    - the clip json built from typed segments validates, round-trips and has 8 syllables;
    - detection does not fall back to the envelope;
    - the page logs no errors.

    It has no accuracy threshold, and it exits 0 without running when `fixtures/` or `models/` is absent.
  - The accuracy gate is `test/speech/words-model.test.js` (Node WASM; skips without the weights or the fixture). It checks:
    - clip1 gives 5–7 non-overlapping segments, with every truth word edge except the starts of "of" and "a" within 40 ms;
    - the truth segments give the oracle labels, with moth|er and fuck|er within 20 ms;
    - a wrong box leaves the other segments' slices bit-identical.
  - The pure parts on synthetic data are covered by `test/speech/align.test.js` and `align-worker.test.js`, and for words by `words.test.js`, `words-worker.test.js` (a real `worker-core` run in-process, the client's kept output, and a hung run on another clip) and `clip-words.test.js`. `align-model.test.js` runs the whole-clip aligner through Node WASM on clip1 and skips when `models/` lacks the weights.
- **Known limits.**
  - **Detection does not find exactly the words.**
    - Words that run together share a segment (clip1's "son of a"); the user types them all in one box.
    - The separator fires inside words as strongly as between them. On clip1 it fires inside "mother" (0.94 s, p 0.75) and at fuck|er (0.55) as strongly as at er|son (0.60), and fuck | er come out as two segments. The user types such a split word as its parts (`fuck` | `er`) or merges it.
    - Audio left by the crop and music become extra segments: in vox_full, 10 of the 13 segments holding no dev-set word are the music after 23.3 s, with letters such as "ting". The user skips them.
    - Requiring a band-envelope dip as well as the separator cost more real splits than it saved, so it was not adopted. On the 44-word tuning set in the `align/words.js` header, isolated words fell from 27 to 11–15.
  - **Background noise.** Noise within about 23 dB of the speech hides every pause (`activityEnvelope`'s `SILENCE_MAX_DB` cap). In the padded-noise case the model's word splits come from the separator alone ("mother" in three pieces) and the envelope's islands run on. This was not tuned further: `activityEnvelope` also drives `proposeCuts`, and these are synthetic signals with no held-out data.
  - **The whole-clip aligner drifts.** One Viterbi path covers the whole clip, so a stretch the model hears badly drags every later word. On vox_full the last six syllables ("pid son of a bitch Fuck") land 0.7–4 s off with every model. The words flow contains this by aligning each box in its own segment (above); only `align()` and `proposeCutsWithAligner` still have it.
  - **Nothing detects a wrong box.** A wrong word in a box still gets confident-looking slices, but only inside its own segment. Per-syllable confidence is the model's letter probability, not a reliability signal: the correct "of" and "a" on clip1 score 0.01. The frame-gap and duration signals were measured and do not separate the cases either.
  - onnxruntime-web prints its node-assignment warnings through `console.error`, so an e2e "no console errors" check must filter them (`tools/e2e/clips.mjs` does).
  - `AlignerClient.load()` cancelled by `dispose()` and called again can see the old load's cleanup clear `_loading` after the new load started; no failure seen.
  - On a CPU about 4× slower than the test host, WASM runs may pass `alignTimeoutMs` and fall back to the envelope every time (envelope words, envelope splits); pass a larger `timeoutMs` then.
- **Example transcripts.** clip1 (a crop of the vocal stem at 2.600 s) is "mother fucker son of a bitch". For vox_full the owner's transcript is "Mother fucker son of a bitch. Get in the fuck in hole. Why won't the nail go through the fuck in floor. You're a nail! You're a nail! Go in the hole! Go in the fuck in hole you stew pid son of a bitch! Fuck!". Against `fixtures/vox_align_whisper.json` and a greedy decode of the model's emissions, the audio opens with "God damn it. Fuck." (0.2–2.9 s), which the owner's text leaves out (harmless: leading audio is garbage to the Viterbi); whisper hears "MOTHER FUCKIN" where the owner wrote "fucker" (unresolved); "fucking" is typed "fuck in" and "stupid" "stew pid" as decided; after about 23.5 s the raw file holds music and the stem quiet non-transcript voicing. The whisper fixture is not a reliable boundary reference (it puts MOTHER at 0.02 s on clip1). In the words flow the leading audio is just more detected segments, which a user types or skips. `tools/eval-words.mjs` types the rant's segments from the dev set, so "God damn it" gets boxes of its own.

### engine/*
- `loadRubberBand(wasmSource)` → `rb`. `wasmSource` is a `WebAssembly.Module`, an `ArrayBuffer` or a `Uint8Array`. Compile with `WebAssembly.compile(bytes)`, never `compileStreaming`, so a wrong MIME type still works.
- `renderFit(rb, job)` → `Float32Array`. The job:
  - `{ samples: Float32Array (mono slice, start..end), sampleRate, leadIn (samples), bodyOut (samples), semitones, formantPreserve, quality: 'preview'|'export' }`.
  - The output length is exactly `leadIn + bodyOut`. The key-frame map pins the input anchor (`leadIn`) to the output sample `leadIn`, so the lead-in keeps its length.
  - `quality` selects the engine (Finer or Faster), as decided in `docs/engine-trial.md`.
  - When stretch is 1 and shift is 0, it returns a copy without engine processing.
  - **Stretch cap.** The segment after the anchor stretches at most `MAX_SEGMENT_RATIO` (500) divided by the snapped pitch scale when shifting up (R3's ratio × scale limit is 512), and the engine renders at most `MAX_ENGINE_SECONDS` (60 s, tail extension included). A longer request fades over 5 ms and is silent to its exact length; `rb.lastRender.capped` and `lastRender.segOut` report it.
  - **Reuse.** A reused R3 stretcher is set to time ratio 1, then the new pitch scale, then the new time ratio (a fresh one skips the first step), so ratio × scale stays at or under 512 at every step and R3's inhop warning no longer appears after a capped render. Output is bit-identical to the old order.
- `fitSegmentOf(job)`: renderFit's segment arithmetic without rendering. Returns `{ engine, capped, segStart, segIn, segOut, keep, outLen, leadIn, semitones, cfg, scale, pin, extend, ext, total, want, engineLen, ratio, maxProcess, block }`, or null when the job has no sample length or valid sample rate (`samples` only needs a `length`). `renderFit` itself uses it. Also exported: `TAIL_GUARD` (4096), `MIN_ENGINE_BODY` (4), `MAX_SEGMENT_RATIO`, `MAX_ENGINE_SECONDS`. The renderer's `fitCapOf` and core `stretchCap` call it and mirror no constants.
- `shapeClip(samples, { fadeInMs, fadeOutMs, truncateAtSample, sampleRate })` → `Float32Array`, with equal-power fades. It is pure.
- `fitJobKey(job)`: a stable string. Rounding: semitones 1e-3, lengths to whole samples. The job's semitones are the plan entry's total shift, ticks included, so a syllable tick changes only the keys of that syllable's entries and a placement tick only that entry's key.
- `FitClient` (browser): `new FitClient({ poolSize = navigator.hardwareConcurrency - 1, capped at 3, maxCacheBytes = 256 MiB })`.
  - Methods: `.render(job, { priority: 'now'|'ahead' }) → Promise<Float32Array>`, `.prefetch(job)`, `.has(job)`, `.clear()`.
  - LRU eviction by bytes. An `'ahead'` job never delays a `'now'` job.

### audio/*
- `encodeWav(channels: Float32Array[], sampleRate, { bitDepth: 16 | 24 | 32 })` → `Uint8Array`. 32 means float. `decodeWav(bytes)` → `{ sampleRate, channels }`.
- `mixdown({ bed: { channels, sampleRate } | null, entries: [{ startSec, samples: Float32Array, gain }], sampleRate, songGainDb, vocalGainDb, duckDb, duckAttackMs: 10, duckReleaseMs: 120, vocalOnly = false, limiter: true })` → `{ channels: [L, R], offsetSec }`.
  - The mix starts at `min(0, earliest startSec)`, so a lead-in before the song is padded, and `offsetSec` says by how much.
  - Ducking lowers the bed by `duckDb` while any vocal entry sounds, smoothed with attack and release.
  - The vocal bus (sum of entries × vocal gain) passes through a lookahead peak limiter at −1 dBFS before it is added to the bed.
- `PreviewEngine` (browser): one `AudioContext`.
  - Methods: `.setBed(audioBuffer)`, `.setGains({ songDb, vocalDb, duckDb })`, `.playFrom(sec, { loop: [a, b] | null, solo: 'vocal'|'song'|null, metronome: bool, grid })`, `.stop()`, `.audition(audioBuffer | { samples, sampleRate, detuneCents })`, `.setPlan(entries with buffers or raw-preview fallbacks)`, `.currentTime()`, `.onTick(cb)`.
  - The vocal bus has a `DynamicsCompressorNode` limiter. Ducking is gain automation on the bed.
  - `.audition(...)` returns `{ calledAt, when, duration, detuneCents, sampleRate, length, stop }`, where `stop()` fades it out over 5 ms. `Transport.audition` passes the result through with `kind` and `key`. Drop `stop` before cloning or posting such a result.
  - `.scheduleClicks(songTimes)`: metronome clicks (numbers or `{ t, downbeat }`) on the current play session's click bus (click gain 0.5, then the master limiter). Times map through the session's first-pass clock, times already past are skipped, and `stop()` on playback ends them. Returns `{ times, when, downbeats, stop }`, or null when nothing is playing. A downbeat click is 1760 Hz, a beat click 1175 Hz.
  - `.auditionChord(midi, { cents = 0, level = 0.22, holdS = 0.6, durationS = 1.1 })`: triangle oscillators on the master bus (master limiter and trim, not the vocal bus, so it neither ducks nor is ducked). `level` is clamped to at least 1e-4, and a non-number falls back to 0.22. Returns `{ calledAt, when, duration, midi, cents, stop }`, also kept as `preview.lastChordAudition`.
- `audio/countIn.js` (pure): `countInClicks(grid, from, p0)` → `[{ t, downbeat }]`, the whole beats from song time `from` up to the region's first beat `p0` that fall before song time 0. `isBarDownbeat(grid, k)`: a beat inside the grid uses its own downbeat flag. A beat before the grid continues the first full bar's meter and phase backwards, and a grid with no flags uses 4-beat bars from beat 0.

### store/*
- `writeZip([{ name, data: Uint8Array }])` → `Uint8Array`. It uses the store method only, with CRC-32. `readZip(bytes)` → `[{ name, data }]`, and it handles the store and deflate methods, deflate through `DecompressionStream('deflate-raw')` when available.
- `ProjectStore` (browser, IndexedDB `remix-maker`): `.list()`, `.save(folder)`, `.load(id)`, `.remove(id)`, `.exportZip(folder)`, `.importZip(bytes)`.
  - A folder is `{ id, name, files: { 'song.json': text, 'project.json': text, 'clip_c1.json': text, 'hyrule_castle.flac': Blob, ... } }`.

## Engine decision

See `docs/engine-trial.md`. That document is the gate for milestone 1.

## Settled decisions (after the first build and review round)

These override anything above that disagrees.

- **The render plan is a plain array** of entries: `buildRenderPlan(...)` and `state.plan` return `Entry[]`. Never use `plan.entries`. That is `Array.prototype.entries`, so it is a function, not a field.
- **Fit job lengths.** A fit job renders `renderLengths(entry, sampleRate)` (`core/renderPlan.js`, in samples). Its body is `entry.renderBody` (= `audioEnd − anchorTime`), which includes the 10 ms crossfade tail, never `entry.bodyOut`. Set `job.sourceKey` to `` `${syllableId}@${start}-${end}` `` so `fitJobKey` doesn't hash the samples.
- **Engine.** Both `quality: 'preview'` and `quality: 'export'` use R3 Finer (`ENGINE_PRESETS` in `engine/rubberband.js`). R2 (Faster) is disqualified (`docs/engine-trial.md`).
- **Export loudness.** `exportMix` calls `mixdown` with `masterLimiter: true`. With the vocal-bus limiter alone, Hyrule plus a +6 dB vocal peaks at +2.6 dBFS. Export also shows the returned `peak`.
- **Zip.** `readZip(bytes)` is async (it returns a Promise), so `ProjectStore.importZip` must await it. `readZipSync` and `listZip` exist for store-only archives.
- **Position display.** `formatPosition` (`core/positions.js`) follows the spec's numbering: position 1.75 reads "beat 2 − 1/4", and position 0 reads "beat 0". `{ oneBased: true }` exists but is not used.
- **Speech pitch range** (departs from spec step 4's "speaking range"). A slice is measured in 65–800 Hz (`F0_MIN_HZ`, `F0_MAX_HZ` in `speech/measure.js`): the frame tracker covers 65–500 Hz (`F0_FRAME_MAX_HZ`), and a per-slice octave-up test (`slicePitch`) decides whether the pitch is the octave above. Reason: the example voice sits near 430 Hz, and its "er" of "mother" is a 640 Hz yelp (Praat agrees), which the 500 Hz tracker read an octave low. Raising the frame tracker itself to 650–800 Hz caused octave-up errors on the dev set (syllables within a semitone of Praat fell from 40/50 to 35 and 31 of 50).
- **Invalid events.** `normalizeEvent` returns null for an event it cannot place: a non-finite position, a voice below 1, or a place without a syllable. `normalizeEvents` and `parseProject` drop such events, and `putEvent` throws on them.
- **`node --test test/<dir>/`** (the directory form) fails on Node 25 on Windows. Use a glob, `node --test "test/<dir>/*.test.js"`, or `npm test`.

## Settled decisions (after the UI build round)

These also override anything above that disagrees.

**song.json**
- `key.confidence` and `key_regions[].confidence` are the pitch-set margin (`analysis/keyConfidence.js`). The vendored Harmony margin, which is 0 whenever a key ties with its relative mode, is kept as `mode_confidence`.
- `melody` is corrected, not copied: monophonic, no overlaps, every note at least 1/16 beat, nothing before beat 0.
- `key_regions` end at the nominal end of the bar holding the last beat, like chords.
- `grid_pins` (beat indices) holds the grid screen's pinned beats. `grid_verified` is cleared by any grid correction made after it was set.

**Decoding**
- `decodeFile` puts 16-bit WAV and FLAC on the k/32768 scale (`rescalePcm16`). Chrome divides positive samples by 32767, and that 0.6 LSB difference was enough to lose a section in the analysis and make exports differ from the Node render. The correction runs only when the samples show the 32767 pattern. The e2e fixture loader decodes through `decodeFile` too.

**Speech**
- `proposeCuts` merges nuclei by boundary strength; it does not keep the top-k onsets. Merging was better or equal on every measure on clip1 and the dev phrases. Its result also carries `speech`, `onsets`, `detected`, `added`, `merged` and `slices`.
- **The default anchor is the vowel onset** (owner's decision, 2026-12-18; the spec's Anchor section wins over step 4's "steepest rise", which spec.md still says). Implemented in `findAnchor` (see "speech/*"); the steepest rise is now only the fallback when a slice has no usable vowel. Reason: a fricative, a stop burst or a noise hit can out-rise the vowel behind it, and connected syllables have no rise at their vowel. On clip1, against the acoustic reference (`.smoke/accept/m2-truth/truth.json`), the steepest rise was 62 ms early on "son", 42 ms early on "bitch" and 33 / 43 ms late on "of" / "a"; the vowel onset is within 11 ms on all eight. It scores worse on the dev set's onset labels, and the owner kept it anyway: see "The vowel-onset anchor stays" under "Owner decisions, 2026-12-18".
- **Octave guard exemption** (departs from spec step 5, which folds every slice more than 7 semitones from the median). A pitch above the median whose own slice clearly read the upper octave is not folded while it is under 9.5 st over the median (`OCTAVE_EXEMPT_MAX_ST`), and it folds at 9.5 st or more. Reason: folding the example's 640 Hz "er" (6.9 st over the stem's median, 7.6 over the raw take's) would reintroduce the octave error its slice test rejected, while a clear octave-up reading a whole octave over the median is still the classic error.
- Syllable ids are renumbered in clip order by `buildClip`. The clips screen moves placements to the new id they overlap most, matching only slices of the same kind.

**Owner decisions, 2026-12-18**
- **Beat drag and nudge warp, keeping detail** (departs from spec "Grid verification", where neighbours re-interpolate between the pins). Dragging a beat still moves its neighbours between the nearest pins (or the song ends), but each neighbour keeps its own offset from the old grid: the move is a smooth taper that is largest at the dragged beat and zero at the pins. Refined beats keep their refinement. Nudge (±1 / ±10 ms keys and buttons) moves only the selected beat. Alt+drag gives the old straight-line re-spacing between pins. Implemented as `gridEdit.dragBeat` (`mode: 'taper'`) and `nudgeBeat`.
- **Hold wins** (departs from spec "Placement loop": Hold "writes no event", and has "no audible effect" in Overlap). An explicit H always keeps the previous syllable sounding through the held steps (Stretch stretches through them, Overlap sustains), even when no later event in the voice follows within the section. Natural length applies only when no H was pressed. project.json records it so a reload plays the same: still no new event, but a `hold` field on the held placement (see project.json, `loop.hold()` and the render plan's Hold rule). A hold never shortens a syllable.
- **Cuts come from word recognition. Superseded the same day by "Words first" (next item):** the Clips screen no longer aligns a typed transcript against the whole clip. What still holds from this decision:
  - the model choice;
  - the model is downloaded once from Hugging Face, kept in Cache Storage and never committed;
  - it runs on WebGPU, else WASM;
  - the tokens the user types are the units;
  - the envelope is the fallback.

  The original text follows for the record (departs from spec "Speech analysis" step 2, "Cuts are proposed from the loudness envelope", and from step 1's "no speech model"; the labels still come from the spelling-rule splitter). With a transcript, the cuts come from an in-browser wav2vec2-family CTC forced aligner (by measurement the default is HuBERT large, which shares wav2vec2's architecture and vocabulary; ONNX through onnxruntime-web, WebGPU when available, else WASM), run against the typed transcript. The weights download once from Hugging Face and stay in the browser's Cache Storage; they are never committed. The transcript tokens the user types are the units: syllables typed as separate words (`fuck in`, `stew pid`) are split there, and an ordinary multi-syllable word (`mother`) is split where the syllabifier splits its letters, timed by the aligner's per-letter times. The envelope `proposeCuts` stays as the fallback when the model is not loaded yet, fails, or there is no transcript. Implemented in `src/speech/align/` and `cutsFromAlignment` (see "speech/align/*" for the architecture and measurements).
- **Words first: the Clips flow is audio first** (supersedes "Cuts come from word recognition"). It departs from spec "Speech analysis" steps 1–3: the transcript is no longer typed first, the cuts no longer come from the loudness envelope alone, and labels are no longer assigned to the cuts in order. The owner: "Make it just detect words, and have an interface for the user to quickly type the word, click to next, type the word, click to next."
  1. **Detect.** When a clip is added on the Clips screen, when a clip with no words yet (a New project clip) is first shown there, or on Detect words / Detect again, its word segments are found with no transcript.
     - With the speech model loaded, they come from the letter and word-separator structure of its emissions (`detectWordsFromEmissions`). Otherwise, or when the model finds nothing, they come from the loudness envelope (`detectWordsEnvelope`).
     - Both detectors refine the edges to the audio by the same rules (`finishSegments`).
     - Non-speech should not become a word, but a false word is cheap: the user skips it.
     - Adding a clip never waits for the model. The envelope's words come first while the model loads, and the model's replace them or are offered over them (UI.md).
  2. **Label.** The labeler plays the current word and the user types it: type, Enter, type, Enter, keyboard only. It also offers Back, Replay, Skip, Merge with next, edge drags and 'Word 3 of 6', and a click on a word reopens the labeler at that word (UI.md "Clips screen").
  3. **Syllables.**
     - Each space-separated token in a box is one unit: "fuck in" is two, and "son of a" in one box is three. A token of several syllables is split by the syllabifier.
     - The boundaries inside a box come from forced alignment of that box's text against that segment's emissions alone, plus 0.1 s either side, never the whole clip. So one wrong word cannot drag the rest, and the long-rant tail failure is gone.
     - The segment edges are the outer cuts.
     - Without the model, the envelope splits the box inside its segment.
  4. **Saved.** The segments and typed text persist in the clip json (`word_segments`, `word_source`), so reopening keeps the labels and hand-moved edges, and the transcript is derived from the typed words.
     - Old clip files without word data still load.
     - On Detect words, their boxes are prefilled from their labelled slices by time. A clip with only a transcript is prefilled from it in order, when the word count matches.

  The ticks, slice table, cut editing, vowel-onset anchors and audition are unchanged. The model's greedy spelling shows only as a faint guess and is used only when the user takes it (Tab), so spec "After v1: Automatic transcription" stays out of v1. Implemented in `speech/words.js`, `speech/align/words.js`, `detectWordsWithAligner` / `syllablesForWords` (`speech/align/index.js`) and the Clips screen; see "speech/*", "speech/align/*", clip json and UI.md. The New Project screen follows it: it takes each clip's audio alone and adds it with no slices and no words (`newClipJson`, the json Add clip builds), and the Clips screen finds the words and opens the labeler when the clip is first shown (`autoDetect`).
- **Semitone ticks** (an addition to spec "Pitch"). Each syllable can be ticked up or down in whole semitones, ±1 per tick, and the ticks add on top of whatever pitch target is active: Chord, Key-snap, Melody, Natural or Manual. There are two levels, and they add: a per-syllable default in the clip json (`syllables[i].transpose_st`, which applies to every placement of the syllable) and a per-placement tick in project.json (place event `transpose_st`). So a placement's final shift = the mode's shift + the syllable tick + the placement tick. A syllable the modes leave unshifted (unvoiced, voiced < 20%) is shifted by its ticks alone. Each level is limited to ±24. See project.json, clip json, "core/pitchTarget.js" and `AppState.setSyllableTranspose`.
- **The vowel-onset anchor stays.** It was kept even though it scores worse than the old steepest-rise rule against the dev set's onset labels (auto-slice anchors: vox_full median error 30.7 → 40.9 ms, within 50 ms 33 → 31; stem median 27.3 → 33.1 ms). Those labels mark syllable onsets, not vowel onsets, so they measure a different point than the rule asks for. The owner accepted the worse dev-set score, so this closes the former OPEN (b).

**OPEN (owner questions, not decisions)**
- **(a) Pitch of syllables with `f0_confident: false`.** They are still shifted from their unreliable source pitch: Chord, Key-snap and Melody targets use `f0_hz` whatever `f0_confident` says (`pitchTargetIn` never reads it). On clip1, 'a' (c1s7, 306.6 Hz, not confident) is shifted from a pitch that is probably wrong. The spec does not say what low confidence should do. The core track's proposal is a check in `pitchTargetIn`, after the voiced check, for syllables with `f0_confident === false` that are not typed (`f0_manual`). It is not applied.
- **(c) Unpinned taper drag reaches the song ends, as decided.** With no pins, a drag moves beats all the way to the grid ends, because the decision says "between the nearest pins (or the song ends)". On an unpinned drag the taper scores no better than linear for onset alignment (`.smoke/fix/grid/p6-dragspan.json`). If a drag should stop disturbing distant aligned beats, the decision text must change, for example to limit the reach to N bars or to stop at strong clear onsets.
- **(d) Does the per-segment aligner earn its place?** The decision asks for forced alignment inside each segment, and that is what runs whenever the model is loaded. On the two test clips, though, the envelope split inside the same typed segments did as well or better (`tools/eval-words.mjs`, "Measured, words"):
  - clip1: 8 of 9 boundaries within 30 ms of truth, against the aligner's 7;
  - the rant: 50 of 50 dev-set onsets in their own slice, against the aligner's 46;
  - anchors on the rant: the aligner is slightly better, 38 within 50 ms against 36, with a median of 32.2 ms against 33.1.

  The options are:
  - keep it as decided, since more varied speech may favour it;
  - use it only for boxes where the model is confident (not tuned: no held-out data, and anchors got worse in the one try);
  - keep the model for detection and the guesses, and split boxes with the envelope only.
- **Cursor lower bound.** The loop clamps the cursor at song time 0 (`min(0, grid.posAt(0))`), so a pickup before beat 0 stays reachable, while the editor's `rules.clampCursor` floors at beat 0. `test/audio/exporter.test.js` places a pickup at beat −0.25 with `setCursor` and relies on the song-time-0 bound. If the owner wants beat 0, that test must place its pickup with `putEvent` or `state.edit`.
- **Placing at the song end.** At `end` the cursor stays put, so Space, R, X and a tray pick keep replacing the placement there (`tools/e2e/editor.mjs` asserts this). Should they be refused instead?

**State and project.json**
- `AppState.setViewSection(i)` sets `view.section` and emits `view`, so the renderer re-prioritises the current and next section at once.
- `applyGridEdit` treats a map as the identity only if it moves none of the positions it could move (events, cursor, span ends), or if `map.identity === true`.
- After a real map, `applyGridEdit` moves events through `remapEvent` (a hold stays in beat units, so halve and double rescale it) and snaps the spans with `snapSpans` for every caller: sections tile beat 0 to `beats.length − 1`, chords and key regions are snapped but not tiled, and melody notes are left at their exact moments. It sets `song.tempo_curve = tempoCurve(beats)` on every call, map or not, and `setSongField('beats')` does the same.
- The loop gets the song end from `AppState` (`_songEndPos`: `grid.posAt(song.duration_s || songBuffer.duration)`, else the last beat) when it is rebuilt and from `setSongField` for `beats`, `sections` and `duration_s` (through `loop.setGrid`).
- `setMix(patch)` replaces `project.mix` with `{ ...mix, ...patch }`, so a reader holding the old object keeps a consistent snapshot.
- `setMidi` drops a replaced MIDI from the project folder.
- `mix.bed_files` lists every stem summed into the bed; `mix.bed_file` names the first.
- Grid undo lives in the grid screen, and slice undo in the clips screen. `applyGridEdit` and syllable-renumbering clip edits rebuild the loop and drop its history.
- **Grid undo staleness** (`src/ui/screens/grid.js`). Each grid history entry made with a position map records the `sections`, `chords` and `key_regions` arrays it found and left (`spansBefore`, `spansAfter`); entries without a map (pins, nudges, shifts) record none and skip the span part of the check. Undoing or redoing an entry is refused when `song.beats` is not, by identity, the beats array that entry left (every entry checks this), or when its recorded span arrays are not the song's current ones (`spansMoved`); that clears the grid history with the toast "The grid was changed elsewhere…" instead of overwriting the other edit. After an undo or redo installs a span snapshot, `adoptSpans` re-points every snapshot in both stacks that held a replaced array to its replacement, so chained remapping edits (halve, double, pin, nudge, tap re-index in any order) undo and redo cleanly; before this, the entry left on top of the other stack kept the pre-remap arrays and the second Undo of Double, Halve wrongly reported stale history. An array that another screen replaced in between keeps its old reference in the older entry, so that entry is still refused. Any screen that replaces `song.sections`, `chords` or `key_regions` through `setSongField` (Setup does) therefore makes the older map entries stale, while an older span-less grid undo keeps the later Setup edit. Setup no longer writes `song.beats` to force this.
- `remapWith` in the grid screen always calls `state.applyGridEdit({ beats, mapPos })`, which moves events through `remapEvent` (holds rescale) and snaps the spans. Its old fallback path (`{ ...e, pos: map(e.pos) }`, taken when the identity probe missed a real map) is gone, because `applyGridEdit` now probes every stored position (`_gridProbePoints`). The grid history also records each hold's end, so undo restores a hold exactly.
- **`AppState.setSyllableTranspose(clipId, syllableId, st)`** sets a syllable's default tick (`transposeSt(st)`; 0 removes the field) and returns `{ clipId, syllableId, from, to, placements }`, or null when nothing changed. It edits the syllable in place, so the clip json keeps its identity and the Clips screen's slice history survives. It records one step in the Editor's history through `loop.applyEdit(label, () => {}, { undo, redo })`, emits `clips` with `{ clipId, syllableId, reason: 'transpose', transpose_st }` on the change and again on undo and redo (which drops the render plan; only the syllable's entries get new fit keys), and marks the project dirty so the clip file saves with the field. The Clips screen keeps its own history in step through `tickStepAction`, which reads the loop's private `_undo`/`_redo` stacks to see whether the tick's Editor entry is on top.
- Toasts stack at the top right under the 44 px top bar (`#toasts`, `top: 52px`), newest last. The two newest show in full, the next two collapse to 4 px bars, and older ones are hidden, so the stack stays clear of the bottom tables and hints at 1366×768.

**Audio**
- `PreviewEngine` owns the one scheduler (`setPlan`, `playFrom`, `updateItem`). `Transport` is the policy layer with the API that UI.md describes.
- The preview has a master limiter (a DynamicsCompressor). It peaks about −0.6 dBFS where the export's limiter gives −1.0, so preview and export match closely but not sample for sample.
- `exportMix` returns a WAV Blob carrying `frames`, `sampleRate`, `peak`, `peakDb`, `vocalPeak`, `offsetSec`, `vocalOnly`, `warnings`, `stats`, `levels` and `master`. `exportFileName(state, kind)` names it.
  - `levels` is `{ song_gain_db, vocal_gain_db, duck_db }` as mixed, a snapshot taken when the export starts, so a level change during the export never reaches the file.
  - `master` is `{ gainReductionDb (≤ 0), reducedSec, ceilingDb }` from the always-on master limiter. `reducedSec` is how long it held more than 1 dB of reduction.
  - `warnings` can include the master-limiter warning ('master limiter reduced the mix by up to N dB …'). It appears when the limiter takes more than 1 dB for 0.5 s or longer, or 3 dB at any point (`MASTER_WARN_DB`, `MASTER_WARN_SEC`, `MASTER_WARN_PEAK_DB` in mixdown.js). They can also include one capped-placement warning per entry past the engine's stretch cap ('<key>: stretched past the engine's limit; it fades out after X s of its Y s slot').
- The tap pass's count-in and the grid screen's chord audition go through the preview (`scheduleClicks` on the click bus, `auditionChord` on the master bus), so they pass the master limiter and stay in time with the bed with no latency fudge.
- Known gaps (audio first, then the other open code gaps):
  - The clips screen plays slice auditions on its own node into `ctx.destination`, which skips the vocal gain and limiter. `preview.audition()` now returns a `stop()` handle, so this could move onto the preview.
  - A `clips` event (clip audio replaced under the same id and slice times) does not evict FitClient results, because `sourceKey` carries no audio identity.
  - The Renderer drops every entry's raw and shaped buffers on each `clips` event, including a semitone tick (`reason: 'transpose'`), whose audio is unchanged. Nothing refits (the FitClient cache survives; one tick costs one miss), but every entry is re-shaped. `_onState` would need the event detail to skip it.
  - `AppState._gridProbePoints` leaves out hold ends (`pos + hold`), so a grid map that moved only a hold's end would read as the identity and the hold would not rescale. No current grid edit can do that.
  - The `AppState.applyGridEdit` docstring still says the grid screen's `remapWith()` makes a 'grid remap' edit of its own; it no longer does.
  - Hand-moved cuts.
    - Word edges dragged in the labeler persist (`word_segments[].start_manual` / `end_manual`), and Detect again keeps those words exactly. Hand anchors (`anchor_manual`), typed pitches and ticks persist on their syllables.
    - A syllable cut moved by hand inside a word has no flag of its own. It survives only while that word's edges, text and skip are unchanged (`spliceWordSlices` keeps the word's slices, including after a reload, because the saved `word_segments` are the basis). Retyping the word, or moving one of its edges, splits it again.
  - **The screen and the engine disagree on a `number` box that fits** (`boxProblem` kind `number`: a digit, such as `2`).
    - The Clips screen makes no slices for it and leaves it out of the transcript (`wordsWithSlices`).
    - `syllablesFromSegments` and `transcriptFromSegments` still give it slices and a place in the transcript.
    - Both sides leave out boxes of kind `fit`, `empty` and `letters` (for `fit` and `empty` since 2026-12-19).
    - So `validateClip` on a screen-saved clip with a number box warns "the transcript is not the typed words" as well as the box's own warning.
    - Nothing under `src/` calls `validateClip`, so the user never sees the extra warning.
  - **Overlapping word segments** (old or hand-edited files only).
    - `syllablesFromSegments` raises a later box's start to the earlier box's end. A box of several syllables left under 30 ms a syllable then makes no slices there.
    - `boxProblem`, `transcriptFromSegments` and the screen judge the box on its own edges and keep it. The screen gives it equal parts of its own segment, overlapping the box before.
    - The screen's labels stay one per slice.
  - **A one-syllable word slice can be under 30 ms** (down to 20 ms by the slice editor; shorter in an old file or where the next detected word leaves no room).
    - Cuts the engine makes are at least `MIN_SYLLABLE_S` (30 ms).
    - A one-syllable slice is its segment, and the Clips slice editor allows word slices down to `MIN_SLICE_S` (20 ms). Detected words (where the next word leaves room) and the labeler's edge drags (`MIN_SEGMENT_S`) keep 30 ms.
    - Raising the editor's word minimum to `MIN_SYLLABLE_S` would make 30 ms hold everywhere.
  - The Clips screen's tick undo reads `loop._undo` / `loop._redo`, which are private to `core/loop.js`. A public peek (`loop.peekUndo()` / `peekRedo()`) would make it safe against renames; until then a rename silently drops it to its 'set'/'skip' paths.
