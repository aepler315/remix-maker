# Remix Maker architecture

The spec is `docs/spec.md`. Read it first. This document fixes what the spec leaves open: file layout, module ownership, function contracts and the exact data formats. When the two disagree, the spec wins. Raise the conflict rather than silently picking one.

## Ground rules

- **No build step.** The app is native ES modules served as static files (`node tools/serve.mjs` → http://127.0.0.1:8120/). Nothing under `src/` may import a bare package name, because the browser loads every file directly. Third-party code lives in `vendor/` and is imported by relative path.
- **Workers.** A worker is created with `new Worker(new URL('./x.js', import.meta.url), { type: 'module' })`. No SharedArrayBuffer, no COOP/COEP: the site must work from a plain static host.
- **Node-testable core.** Everything in `src/core/`, `src/speech/`, `src/analysis/` (except `cache.js`), `src/engine/rubberband.js`, `src/audio/wav.js`, `src/audio/mixdown.js` and `src/store/zip.js` is pure JavaScript with no DOM and no Web Audio, so `node --test` covers it. Browser-only code is `src/ui/**`, `src/audio/preview.js`, `src/engine/fitWorker.js`, `src/engine/fitClient.js` and `src/store/projectStore.js`.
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

Extras: `version`, `fingerprint`, `bpm`, `beats_refined`, `key_regions`, `confidence` fields, `analysis`.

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
- `f0_hz` is null when the slice is unvoiced. `f0_manual: true` means the user typed it.

### project.json

The spec's fields, plus the extras marked †.

```json
{
  "version": 1,
  "song": "song.json",
  "clips": ["clip_c1.json"],
  "defaults": {"pitch_mode": "chord", "length_mode": "stretch", "fill": 1.0,
               "formant_preserve": true, "step": 1.0},
  "melody": {"source": "midi", "file": "hyrule_castle.mid", "track": 2,
             "offset_beats": -2.0, "beat_scale": 0.5, "chord_pick": "highest",
             "confidence_threshold": 0.35},
  "events": [
    {"type": "place", "voice": 1, "pos": 0.0, "syllable": "c1s1"},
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

Extras: `song`, `clips`, `melody.confidence_threshold`, override `cents`/`fill`/`formant_preserve`, `mix.bed_file`, `session`.

- `melody.source` is `"midi"`, `"detected"` or `null`.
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
- `setDownbeat(beats, index, meter = inferred)`: re-flag downbeats every `meter` beats through `index`. `mapPos` is the identity.
- `dragBeat(beats, index, newT, pinned: Set<number>)`: move one beat. Beats between the nearest pinned beat on each side, or the grid ends, re-interpolate linearly in index between those pins and the dragged beat. The dragged beat becomes pinned. Returns `{ beats, pinned, mapPos: identity }`.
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
- `effectiveSettings(project, event)` → `{ pitch_mode, length_mode, fill, formant_preserve, semitones, cents }`, with the override merged over the defaults.
- `validateProject(json)` → `{ ok, errors[], warnings[] }`. `serializeProject(p)` → a string with 2-space indent. `parseProject(text)` → a project, migrating missing optional fields.

### core/loop.js
`class PlacementLoop` wraps one project, its clips and the grid. It holds the cursor, the step and the pointers, and every action is undoable.

```js
new PlacementLoop({ project, clips /* clip json objects in order */, grid /* BeatGrid */, sections })
.state  -> { cursor, step, triplet, activeClip, activeVoice, pointers: {clipId: index}, lastUsed: {clipId: syllableId|null}, clipVoices: {clipId: voice} }
.effectiveStep -> step * (triplet ? 2/3 : 1)
.pointerSyllable(clipId = active) -> syllable object
// Actions. Each returns a Change: { added: Event[], removed: Event[], audition: Event|null, message: string|null }
.placeNext({ opposite = false })   // Space; Shift+Space toggles opposite length mode
.repeat({ opposite = false })      // R
.rest({ hard = false })            // X; Shift+X sets hard: true
.fullStop()                        // Ctrl+Shift+X: a hard rest on every voice in use (and the active voice) at the cursor
.hold()                            // H: advance only
.pick(syllableId, { opposite })    // a click in the tray: places it; the pointer moves to the one after it, in that syllable's clip
.skip()                            // S: the pointer moves on; the cursor stays
.undo()                            // Ctrl+Z / Backspace; returns the Change it reverted (added/removed swapped)
.redo()                            // Ctrl+Shift+Z / Ctrl+Y
.setCursor(pos) .halveStep() .doubleStep() .toggleTriplet() .setStep(beats)
.switchClip(dir = +1)              // Tab: the active clip cycles, and the active voice follows that clip's clipVoices entry
.setVoice(n)                       // number keys: active voice = n, recorded as the active clip's voice
.applyEdit(label, fn)              // runs fn(project), records the events it added and removed as one undoable step (used by the editor for drags, deletes, swaps, overrides, propagation, grid edits)
.toSession() / static fromSession(...)
```

- **Placing** writes `{ type: 'place', voice: activeVoice, pos: cursor, syllable }` through `putEvent`, so it replaces an event at the same `(voice, pos)` and Undo restores it. Then the cursor advances by `effectiveStep`.
- **Opposite:** `opposite: true` adds `override.length_mode`, set to the opposite of the project default.
- **Pointer wrap:** after the last syllable, the pointer goes back to the first.
- **lastUsed** is per clip. It is updated by place, repeat and pick. With no lastUsed, `repeat` places the pointer syllable without advancing the pointer, and its message says so.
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
  endReason,             // 'next' | 'rest' | 'hard-rest' | 'natural' | 'section-end'
  fadeInMs, fadeOutMs,   // boundary fades (slice fades; 10 ms when meeting a neighbour)
  truncateAt,            // for overlap syllables cut by a hard rest: song time, else null
  pitch: PitchTarget,    // from pitchTarget.js
  formantPreserve, fill,
  warnings: string[]     // from warnings.js
}
```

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

`stretchFor(entry)` and other helpers may be exported.

### core/pitchTarget.js
`pitchTarget({ mode, syllable, pos, song, grid, melodyNotes, manual: {semitones, cents} })` returns `PitchTarget { sourceMidi, targetMidi, shift, skipped, reason, usedMode }`.

- `sourceMidi = hzToMidi(syl.f0_hz)`. A missing `f0_hz` gives `skipped: true`, `shift: 0`, reason `'unvoiced'`.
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

### core/propagate.js
- `suggestSource(sections, toIndex)` → `{ mode: 'exact', from }`, or `{ mode: 'blank' }`.
  - It suggests `exact` from the most recent earlier section with the same base letter. The base letter is the label with primes stripped, so `A` and `A′` match.
- `propagate({ project, song, grid, clips, fromIndex, toIndex, mode, voices: 'all' | number, pointers })` → `{ events, pointers, warnings }`.
  - Pattern: the events of section `fromIndex` (the selected voices), relative to the section start.
  - Length mismatch: when the target is shorter, events at or past its end are dropped, which truncates by whole bars as far as the grid allows. When it is longer, the pattern repeats every source length.
  - `exact` keeps the syllables. `rhythm` replaces each place event's syllable with the current pointer syllable of the clip the source syllable came from. That pointer advances and wraps, except for a **repeat**: a source event whose syllable equals the previous place event's syllable in the same voice copies the previous *copied* syllable, without advancing.
  - Rests copy as-is, and overrides copy with their events.
  - The returned `events` are new events for the target section only. The caller applies them through `loop.applyEdit` and replaces target-section events in the selected voices.

### core/warnings.js
- `shiftWarning(shift)`: when `|shift| > 12`, returns `'shift ±N st'`.
- `stretchWarning(ratio)`: when the ratio falls outside `[0.25, 4]`, returns `'stretch N×'`.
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
- `measureSlice(mono, sampleRate, { start, end })` → `{ anchor, f0_hz, f0_confident, voiced, loudness_db }`.
  - `anchor` is the steepest rise of a 250–3500 Hz band envelope (6 ms smoothing, dB), searched in `[start, start + 0.6 × (end − start)]`.
  - Pitch is autocorrelation in the speaking range, 65–400 Hz, on 30–40 ms frames.
  - `voiced` is the fraction of frames whose normalized autocorrelation peak exceeds about 0.5. `f0_hz` is the median of the voiced frames.
- `octaveGuard(syllables, medianHz)`: a syllable more than 7 semitones from the clip median is folded by octaves toward it, and marked `f0_confident: false`. This skips `f0_manual`.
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
- **Speech pitch range.** It is 65–500 Hz (`F0_MAX_HZ` in `speech/measure.js`), because the example voice sits near 430 Hz.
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
- **The default anchor is the vowel onset** (owner's decision, 2026-12-18; the spec's Anchor section wins over step 4's "steepest rise"). Not yet implemented: today `findAnchor` is the gated steepest rise, and on clip1 'son' and 'bitch' land 56 and 44 ms early because a fricative or plosive burst wins. The voicing-check variants tried so far were worse on the dev set, so the new rule must be checked against measured vowel onsets and the drag-stability tests.
- Syllable ids are renumbered in clip order by `buildClip`. The clips screen moves placements to the new id they overlap most, matching only slices of the same kind.

**Owner decisions, 2026-12-18**
- **Beat drag and nudge warp, keeping detail.** Dragging a beat still moves its neighbours between the nearest pins (or the song ends), but each neighbour keeps its own offset from the old grid: the move is a smooth taper that is largest at the dragged beat and zero at the pins. Refined beats keep their refinement. Nudge (±1 / ±10 ms keys and buttons) moves only the selected beat. Alt+drag gives the old straight-line re-spacing between pins.
- **Hold wins.** An explicit H always keeps the previous syllable sounding through the held steps (Stretch stretches through them, Overlap sustains), even when no later event in the voice follows within the section. Natural length applies only when no H was pressed. project.json must record the hold so a reload plays the same.

**State and project.json**
- `AppState.setViewSection(i)` sets `view.section` and emits `view`, so the renderer re-prioritises the current and next section at once.
- `applyGridEdit` treats a map as the identity only if it moves none of the positions it could move (events, cursor, span ends), or if `map.identity === true`.
- `setMidi` drops a replaced MIDI from the project folder.
- `mix.bed_files` lists every stem summed into the bed; `mix.bed_file` names the first.
- Grid undo lives in the grid screen, and slice undo in the clips screen. `applyGridEdit` and syllable-renumbering clip edits rebuild the loop and drop its history.

**Audio**
- `PreviewEngine` owns the one scheduler (`setPlan`, `playFrom`, `updateItem`). `Transport` is the policy layer with the API that UI.md describes.
- The preview has a master limiter (a DynamicsCompressor). It peaks about −0.6 dBFS where the export's limiter gives −1.0, so preview and export match closely but not sample for sample.
- `exportMix` returns a WAV Blob carrying `frames`, `sampleRate`, `peak`, `peakDb`, `vocalPeak`, `offsetSec` and `warnings`. `exportFileName(state, kind)` names it.
- Known gaps: `preview.audition()` gives no way to stop an audition, so the clips screen plays slice auditions on its own node, which skips the vocal gain and limiter. A `clips` event (clip audio replaced under the same id and slice times) does not evict FitClient results, because `sourceKey` carries no audio identity.
