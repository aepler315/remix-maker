# Remix Maker architecture

The spec is `docs/spec.md`. Read it first. This document fixes what the spec leaves open: file layout, module ownership, function contracts and the exact data formats. When the two disagree, the spec wins, unless a settled decision below records a deliberate departure from the spec with its reason. Raise any other conflict rather than silently picking one. Items marked **OPEN** are owner questions, not decisions.

## Ground rules

- **No build step.** The app is native ES modules served as static files (`node tools/serve.mjs` → http://127.0.0.1:8120/). Nothing under `src/` may import a bare package name, because the browser loads every file directly. Third-party code lives in `vendor/` and is imported by relative path.
- **Workers.** A worker is created with `new Worker(new URL('./x.js', import.meta.url), { type: 'module' })`. No SharedArrayBuffer, no COOP/COEP: the site must work from a plain static host.
- **Node-testable core.** Everything in `src/core/`, `src/speech/`, `src/analysis/` (except `cache.js`), `src/engine/rubberband.js`, `src/audio/wav.js`, `src/audio/mixdown.js`, `src/audio/countIn.js` and `src/store/zip.js` is pure JavaScript with no DOM and no Web Audio, so `node --test` covers it. Browser-only code is `src/ui/**`, `src/audio/preview.js`, `src/engine/fitWorker.js`, `src/engine/fitClient.js` and `src/store/projectStore.js`.
- **Tests** live in `test/<area>/<module>.test.js` (`node:test` + `node:assert/strict`). `npm test` runs them all. Tests that need the real audio fixtures skip with a message when `fixtures/` is missing (`npm run fixtures` builds it from `V:/Development/hyrule-nail-remixes`).
- **Vendored code is read-only.** `vendor/midio-pixel/**` is midio-pixel at `aa50582`, and `vendor/songprint-fable/**` is songprint-fable at `ae99887` (one edit: `estimateTuning` is exported). Wrap these copies; don't edit them. See `vendor/PROVENANCE.md`.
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
    syllabify.js            transcript → syllable labels
    cuts.js                 proposed cuts from the loudness envelope
    measure.js              anchor, pitch, voiced fraction, loudness, octave guard, trims
    clip.js                 clip_<id>.json build and validation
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
vendor/                     read-only third-party copies
test/                       node --test
fixtures/                   gitignored test audio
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
- `start` and `end` are already trimmed to zero crossings. `anchor` lies in `[start, end)`.
- `f0_hz` is null when the slice is unvoiced. `f0_manual: true` means the user typed it. `f0_confident: false` marks a pitch the measurement does not trust (too few frames, frames that disagree, an ambiguous octave test, or an octave-guard fold). See OPEN (a) under "Owner decisions, 2026-12-18" for what the render does with it.

### project.json

The spec's fields, plus the extras marked †.

```json
{
  "version": 1,
  "song": "song.json",
  "clips": ["clip_c1.json"],
  "defaults": {"pitch_mode": "chord", "length_mode": "stretch", "fill": 1.0,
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

Extras: `song`, `clips`, `melody.confidence_threshold`, override `cents`/`fill`/`formant_preserve`, `defaults.semitones`/`defaults.cents`, place-event `hold`, `mix.bed_file`, `mix.bed_files`, `session`.

- `melody.source` is `"midi"`, `"detected"` or `null`. A new project starts with `null` (None).
- `defaults.semitones` and `defaults.cents` (default 0) are the Manual default offset that Setup writes. They are used only when the effective pitch mode is Manual, and a placement's own `override.semitones`/`cents` wins. Every newly saved file carries them. `parseProject` replaces a non-numeric value with 0 and reports a warning; `validateProject` warns too.
- `hold` (optional, place events only, beats > 0, relative to `pos`) records explicit H presses after the placement (owner decision "Hold wins"): the syllable keeps sounding to `pos + hold`. It travels with its event through drags, copies and propagation, and a grid remap scales it (`remapEvent`). An invalid `hold` drops the field, never the event.
- Mix levels (`song_gain_db`, `vocal_gain_db`, `duck_db`) are finite numbers. `parseProject` replaces a null, string or non-finite level with its default and reports it through its `warnings` option; the shell passes that option when it opens a project, so the repair shows as a warning toast.
- `pitch_mode` is one of `chord`, `keysnap`, `melody`, `manual`, `natural`. `length_mode` is `stretch` or `overlap`.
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
.placeNext({ opposite = false })   // Space; Shift+Space toggles opposite length mode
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
.applyEdit(label, fn)              // runs fn(project), records the events it added and removed as one undoable step (used by the editor for drags, deletes, swaps, overrides, propagation, grid edits)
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
  endReason,             // 'next' | 'rest' | 'hard-rest' | 'natural' | 'section-end' | 'hold'
  fadeInMs, fadeOutMs,   // boundary fades (slice fades; 10 ms when meeting a neighbour)
  truncateAt,            // for overlap syllables cut by a hard rest: song time, else null
  pitch: PitchTarget,    // from pitchTarget.js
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
`pitchTarget({ mode, syllable, pos, song, grid, melodyNotes, manual: {semitones, cents}, confidenceThreshold, project })` returns `PitchTarget { sourceMidi, targetMidi, shift, skipped, reason, usedMode, tuningCents }`. `project` is optional: with `melodyNotes` null it decides the notes through `project.melody.source`, as `buildRenderPlan` does, so the editor's "next (Space)" preview matches the render. `PitchContext({ song, melodyNotes, confidenceThreshold, project })` and `pitchTargetIn(ctx, …)` are the batched form the render plan uses.

- `sourceMidi = hzToMidi(syl.f0_hz)`. A missing `f0_hz` gives `skipped: true`, `shift: 0`, reason `'unvoiced'`. `f0_confident` is not read: a syllable whose pitch is not confident is still shifted from it (OPEN (a)).
- When `syl.voiced < 0.20`, the result is skipped with shift 0 and reason `'voiced<20%'`.
- **Chord:** the chord active at `pos` (the chord whose `[start_beat, end_beat)` contains pos). Take its tone nearest the source with `nearestMidiWithPc`. With no chord there, use the key tonic, from the key region at pos or else the global key (`usedMode: 'key-tonic'`).
- **Key-snap:** the scale tone of the key region at pos nearest the source.
- **Melody:** the melody note sounding at pos (`start_beat ≤ pos < end_beat`). Use the note's pitch class in the octave nearest the source.
  - A note whose `confidence` is below `project.melody.confidence_threshold` counts as no note. MIDI notes have confidence 1.
  - With no note, fall back to Chord (`usedMode: 'chord-fallback'`).
- **Manual:** `target = source + semitones + cents/100`. No tuning offset.
- **Natural:** target = source and shift 0. No tuning offset.
- **Tuning:** chord, keysnap and melody targets are equal-tempered integers plus `song.tuning_cents/100`.
- `shift = targetMidi − sourceMidi`.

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
  - Rests copy as-is. Overrides and holds copy with their events in both modes.
  - The returned `events` are new events for the target section only. The caller applies them through `loop.applyEdit` and replaces target-section events in the selected voices.

### core/warnings.js
- `shiftWarning(shift)`: when `|shift| > 12`, returns `'shift ±N st'`.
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
- `proposeCuts(mono, sampleRate, { expected })` → `{ cuts: [sec], speech: { start, end }, onsets: [sec], mismatch }`.
  - Onsets come from vendored `vocalActivity` and `syllableOnsets`. The cut between consecutive onsets is the envelope minimum between them.
  - With `expected` given and more onsets than that, keep the `expected` most prominent onsets.
  - The slices are `[speech.start, cuts[0]], [cuts[0], cuts[1]], …, [cuts[n-1], speech.end]`.
  - `mismatch` is `slices − expected`.
- `measureSlice(mono, sampleRate, { start, end })` → `{ anchor, f0_hz, f0_confident, voiced, loudness_db, octave_up }`.
  - `anchor` (`findAnchor`) is the **vowel onset** (owner's decision, 2026-12-18), searched in `[start, start + 0.6 × (end − start)]`. The clip's vowels are found once per clip, so a dragged cut moves the anchor only when a vowel onset enters or leaves the window. The anchor is the onset of the first vowel in the window whose peak is close to the loudest one there. An onset just before the start counts, clamped to the start, and a cut inside a still-loud connected vowel anchors at the start. With no usable vowel (whispered or unvoiced slices, or a raw mix whose music masks the voice), it falls back to the steepest rise of the 250–3500 Hz band envelope (6 ms smoothing, dB) leading into sound near the slice's loudest point, then the steepest rise of any level, then the start.
  - Pitch is autocorrelation on 40 ms frames at a 10 ms hop. The frame tracker covers 65–500 Hz (`F0_MIN_HZ`, `F0_FRAME_MAX_HZ`). `slicePitch` then decides per slice whether the pitch is really the octave above, up to `F0_MAX_HZ` (800 Hz), from the voice-band correlation at half the period and an odd-harmonic level check (`OCTAVE_ODD_UP_DB` −9, `OCTAVE_ODD_AMBIG_DB` −5). `octave_up` is true when that test clearly read the upper octave. An ambiguous test makes the pitch not confident.
  - `voiced` is the fraction of frames that are voiced (normalized autocorrelation ≥ 0.5) and also periodic in the voice band (≥ 0.4). `f0_hz` is the median of the voiced frames within 12 dB of the loudest one, and it is null when no frame is periodic in the voice band. `f0_confident` needs at least 3 such frames that agree within 3 semitones (interquartile spread).
- `octaveGuard(syllables, medianHz, clearUp)`: a syllable more than 7 semitones from the clip median is folded by octaves toward it, and marked `f0_confident: false`. This skips `f0_manual`. It also skips a pitch above the median whose slice clearly read the upper octave (`clearUp[i]`, from `octave_up`, which is not serialized) while it is under `OCTAVE_EXEMPT_MAX_ST` (9.5 st) over the median. At 9.5 st or more it folds like any other. `clipMedianHz` is the median over the same selected frames the slices use.
- `trimToZeroCrossings(mono, sampleRate, start, end, { searchMs: 5 })` → `{ start, end }`.
- `fadeMs(slice)` → 3–5 ms.
- `splitPhrases(slices, mono, sampleRate, { pauseMs: 250 })` → phrase indices.
- `buildClip({ id, audio, sampleRate, duration, transcript, slices, labels })` → clip json. It measures, guards, trims and splits phrases. `validateClip(json)`.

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
- `fitJobKey(job)`: a stable string. Rounding: semitones 1e-3, lengths to whole samples.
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
- **The default anchor is the vowel onset** (owner's decision, 2026-12-18; the spec's Anchor section wins over step 4's "steepest rise", which spec.md still says). Implemented in `findAnchor` (see "speech/*"); the steepest rise is now only the fallback when a slice has no usable vowel. Reason: a fricative, a stop burst or a noise hit can out-rise the vowel behind it, and connected syllables have no rise at their vowel. On clip1, against the acoustic reference (`.smoke/accept/m2-truth/truth.json`), the steepest rise was 62 ms early on "son", 42 ms early on "bitch" and 33 / 43 ms late on "of" / "a"; the vowel onset is within 11 ms on all eight. It scores worse on the dev set's onset labels: see OPEN (b).
- **Octave guard exemption** (departs from spec step 5, which folds every slice more than 7 semitones from the median). A pitch above the median whose own slice clearly read the upper octave is not folded while it is under 9.5 st over the median (`OCTAVE_EXEMPT_MAX_ST`), and it folds at 9.5 st or more. Reason: folding the example's 640 Hz "er" (6.9 st over the stem's median, 7.6 over the raw take's) would reintroduce the octave error its slice test rejected, while a clear octave-up reading a whole octave over the median is still the classic error.
- Syllable ids are renumbered in clip order by `buildClip`. The clips screen moves placements to the new id they overlap most, matching only slices of the same kind.

**Owner decisions, 2026-12-18**
- **Beat drag and nudge warp, keeping detail** (departs from spec "Grid verification", where neighbours re-interpolate between the pins). Dragging a beat still moves its neighbours between the nearest pins (or the song ends), but each neighbour keeps its own offset from the old grid: the move is a smooth taper that is largest at the dragged beat and zero at the pins. Refined beats keep their refinement. Nudge (±1 / ±10 ms keys and buttons) moves only the selected beat. Alt+drag gives the old straight-line re-spacing between pins. Implemented as `gridEdit.dragBeat` (`mode: 'taper'`) and `nudgeBeat`.
- **Hold wins** (departs from spec "Placement loop": Hold "writes no event", and has "no audible effect" in Overlap). An explicit H always keeps the previous syllable sounding through the held steps (Stretch stretches through them, Overlap sustains), even when no later event in the voice follows within the section. Natural length applies only when no H was pressed. project.json records it so a reload plays the same: still no new event, but a `hold` field on the held placement (see project.json, `loop.hold()` and the render plan's Hold rule). A hold never shortens a syllable.

**OPEN (owner questions, not decisions)**
- **(a) Pitch of syllables with `f0_confident: false`.** They are still shifted from their unreliable source pitch: Chord, Key-snap and Melody targets use `f0_hz` whatever `f0_confident` says (`pitchTargetIn` never reads it). On clip1, 'a' (c1s7, 306.6 Hz, not confident) is shifted from a pitch that is probably wrong. The spec does not say what low confidence should do. The core track's proposal is a check in `pitchTargetIn`, after the voiced check, for syllables with `f0_confident === false` that are not typed (`f0_manual`). It is not applied.
- **(b) The vowel-onset anchor scores worse than the old rule against the dev set's onset labels.** On the auto-slice anchors: vox_full median error 30.7 → 40.9 ms, within 50 ms 33 → 31; stem median 27.3 → 33.1 ms. The labels mark syllable onsets, not vowel onsets, so they measure a different point than the owner's rule asks for. The decision and the brief's "the dev set must not get worse" clause conflict here. An owner call, or relabelled vowel onsets, is needed.
- **(c) Unpinned taper drag reaches the song ends, as decided.** With no pins, a drag moves beats all the way to the grid ends, because the decision says "between the nearest pins (or the song ends)". On an unpinned drag the taper scores no better than linear for onset alignment (`.smoke/fix/grid/p6-dragspan.json`). If a drag should stop disturbing distant aligned beats, the decision text must change, for example to limit the reach to N bars or to stop at strong clear onsets.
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
- Grid undo lives in the grid screen, and slice undo in the clips screen. `applyGridEdit` and syllable-renumbering clip edits rebuild the loop and drop its history. A grid undo or redo entry is stale when `song.beats`, or the `sections`, `chords` or `key_regions` arrays, are not the ones that entry left (entries without a map record no spans and skip the span check). Undoing or redoing a stale entry clears the grid history with the toast "The grid was changed elsewhere…" instead of overwriting the other edit. The check is by identity, so after an external `setSongField('sections')`, for example from Setup, the next grid undo clears the history.
- Toasts stack at the top right under the 44 px top bar (`#toasts`, `top: 52px`), newest last. The two newest show in full, the next two collapse to 4 px bars, and older ones are hidden, so the stack stays clear of the bottom tables and hints at 1366×768.

**Audio**
- `PreviewEngine` owns the one scheduler (`setPlan`, `playFrom`, `updateItem`). `Transport` is the policy layer with the API that UI.md describes.
- The preview has a master limiter (a DynamicsCompressor). It peaks about −0.6 dBFS where the export's limiter gives −1.0, so preview and export match closely but not sample for sample.
- `exportMix` returns a WAV Blob carrying `frames`, `sampleRate`, `peak`, `peakDb`, `vocalPeak`, `offsetSec`, `vocalOnly`, `warnings`, `stats`, `levels` and `master`. `exportFileName(state, kind)` names it.
  - `levels` is `{ song_gain_db, vocal_gain_db, duck_db }` as mixed, a snapshot taken when the export starts, so a level change during the export never reaches the file.
  - `master` is `{ gainReductionDb (≤ 0), reducedSec, ceilingDb }` from the always-on master limiter. `reducedSec` is how long it held more than 1 dB of reduction.
  - `warnings` can include the master-limiter warning ('master limiter reduced the mix by up to N dB …'). It appears when the limiter takes more than 1 dB for 0.5 s or longer, or 3 dB at any point (`MASTER_WARN_DB`, `MASTER_WARN_SEC`, `MASTER_WARN_PEAK_DB` in mixdown.js). They can also include one capped-placement warning per entry past the engine's stretch cap ('<key>: stretched past the engine's limit; it fades out after X s of its Y s slot').
- The tap pass's count-in and the grid screen's chord audition go through the preview (`scheduleClicks` on the click bus, `auditionChord` on the master bus), so they pass the master limiter and stay in time with the bed with no latency fudge.
- Known gaps:
  - The clips screen plays slice auditions on its own node into `ctx.destination`, which skips the vocal gain and limiter. `preview.audition()` now returns a `stop()` handle, so this could move onto the preview.
  - A `clips` event (clip audio replaced under the same id and slice times) does not evict FitClient results, because `sourceKey` carries no audio identity.
  - Grid screen undo chain: undo and redo refresh the stored spans only on the entry they move. Double, Halve, Undo, Undo therefore reports stale history at the second Undo, because the entry left on top of the other stack still holds pre-`snapSpans` arrays (`.smoke/integ/core-state/grid-undo-chain.mjs` fails). The fix belongs in `src/ui/screens/grid.js`.
  - `grid.js` `remapWith`'s fallback path, taken when `applyGridEdit`'s identity probe misses a real map, still moves events as `{ ...e, pos: map(e.pos) }`, so a hold there is not rescaled and the spans are not snapped. It should use `remapEvent`, as `applyGridEdit` does.
