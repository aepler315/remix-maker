# Remix Maker spec

Dec 17, 2026 · @Ashton Epler

## Overview

Remix Maker lets a person place the syllables of a spoken clip onto the beats of a song, one keypress per beat, and renders the result as a pitched, time-fitted vocal line over the song.

Running example: the clip “mother fucker son of a bitch” (8 syllables: moth · er · fuck · er · son · of · a · bitch) over Hyrule Castle from The Wind Waker.

Goals for v1:

- Automatic analysis of the song (beats, sections, key, chords) and a head start on cutting each speech clip into syllables.
- A waveform editor with a verified beat grid, where any beat can be zoomed and a fractional position chosen at any precision.
- A placement loop of three core actions: place the next syllable, repeat the previous syllable, or rest. The cursor and the syllable pointer advance automatically.
- Every placed syllable is pitch-shifted to fit the song’s chords, and either time-stretched to its slot or allowed to overlap what follows.
- The tool warns and never blocks. A 3-octave shift, an 8x stretch or 40 stacked voices all go through with a warning badge.

v1 is deliberately small: one audio engine, typed transcripts, hand-checked slices, WAV export, desktop Chrome. Everything cut from v1 is listed under Milestones.

## Core concepts

| Term | Meaning |
| --- | --- |
| Beat grid | Ordered list of beat timestamps for the song, with downbeats flagged. All positions in a project are stored in beats. |
| Section | A labeled span of the song (A, A′, B, bridge) from structure analysis. |
| Clip | One audio file of someone speaking. A project holds one or more. |
| Syllable | A slice of a clip with a start, an end, an anchor and a label. |
| Anchor | The point inside a syllable that lands on the chosen beat position. Defaults to the vowel onset. |
| Placement | One syllable instance at a beat position, with pitch and length settings. |
| Rest | An explicit silence at a beat position. It ends the slot of the placement before it. |
| Slot | The time from a placement’s anchor to the anchor of the next placement or rest in the same voice. |
| Cursor | The beat position waiting for the next action. |
| Pointer | The syllable that “place next” will use. |
| Step | How far the cursor advances after each action. Defaults to 1 beat. |

## Song analysis

Song analysis reuses midio-pixel’s `audioToTimeline` (analysis revision `analysis-v5`) and the tuning estimate from songprint-fable. Both are plain JavaScript that runs in the browser and under Node. The modules are copied into the new repo with their source commit recorded (midio-pixel `aa50582`, songprint-fable `ae99887`), the same way midio-pixel carries its own copy of songprint-fable. Results are cached per recording.

| Output | Source | State |
| --- | --- | --- |
| Tempo, tempo drift curve, bar grid with meter, downbeat | midio-pixel `OnsetDetector.js`, `Harmony.js` | Reused. Beat lines are each bar divided by its meter. Benchmark: beats 0.99, downbeats 0.99 (F-measure at 70 ms) |
| Sections with repeat labels | midio-pixel `StructureAnalyzer.js` | Reused. Benchmark: boundaries 0.86 within 0.5 s, labels 0.91 |
| Key, key regions, one chord per bar | midio-pixel `Harmony.js` | Reused. Benchmark: 1.00 |
| Melody notes (start, length, MIDI pitch, confidence) | midio-pixel `AudioAdapter.js`, `PitchTracker.js` | Reused with a correction step. Benchmark: 0.91 of notes found, 0.52 of those on the right pitch class |
| Tuning offset from A440 | songprint-fable `analyze.js` | Reused. Pitch targets are shifted by it so syllables match songs that sit off concert pitch |
| Tap-to-correct beat phase | midio-pixel `BeatAnchor.js` | Reused for tap-along grid correction |
| Analysis cache keyed by acoustic fingerprint | midio-pixel `AnalysisBundle.js`, `AnalysisCache.js`, `SongFingerprint.js` | Reused |
| Sub-beat refinement of each beat to its onset peak (±30 ms) | New, on midio-pixel’s existing onset envelope | To build |
| Instrument stems (drums, bass, vocals) | None. midio-pixel’s stems are seven frequency bands | Out of v1 |

The benchmark figures come from midio-pixel’s sixteen synthetic songs (`docs/analysis-evaluation.md`). That document records no result on real mastered music, so grid verification below is a required step.

The five neon-visualize repos and listening-instruments compute live per-frame features for visuals (stereo width, spectral flux, centroid, chroma). None of them produces whole-song beats, sections or notes, so Remix Maker takes nothing from them.

### Grid verification

A grid counts as perfectly aligned once the user has auditioned it. Setup plays a click on every beat over the song and offers these corrections:

- Shift the whole grid earlier or later.
- Halve or double the tempo.
- Set which beat is the downbeat.
- Drag a single beat line; neighbors re-interpolate between the nearest pinned beats.
- Tap along to a region to replace its beats, using midio-pixel’s BeatAnchor.

Positions are stored in beats, so every placement follows any later grid correction.

## Speech analysis

Slicing is a manual task with an automatic head start. Speech rarely has a clean dip in loudness between syllables (“son of a” runs together, and the stop inside “bitch” reads as a false start), so the user always confirms the cuts.

1. The user types the transcript. A spelling-rule splitter proposes syllable labels, and typing a dot inside a word (moth.er) sets a split by hand. No dictionary and no speech model.
2. Cuts are proposed from the loudness envelope with midio-pixel’s `vocalActivity` and `syllableOnsets` (`StemAlign.js`).
3. The slice editor opens with those cuts and the labels assigned in order. A count mismatch is shown, and the user fixes cuts until the two agree.
4. Each slice is measured: start, end, anchor, pitch, voiced fraction, loudness. The anchor is the steepest rise in the envelope. Pitch uses the autocorrelation method from midio-pixel’s `estimateBassPitchAt`, retuned to the speaking range.
5. Pitch estimates get an octave guard: any slice more than 7 semitones from the clip’s median is folded by octaves toward it and marked low-confidence. Each slice shows its measured note, and the user can type over it.
6. Boundaries are trimmed to zero crossings with 3–5 ms fades.

Phrases are split at pauses longer than 250 ms. Phrase boundaries show in the syllable tray and mark natural places for a rest.

The example clip yields:

| # | Label | Word |
| --- | --- | --- |
| 1 | moth | mother |
| 2 | er | mother |
| 3 | fuck | fucker |
| 4 | er | fucker |
| 5 | son | son |
| 6 | of | of |
| 7 | a | a |
| 8 | bitch | bitch |

### Slice editor

The slice editor is built for speed, because every clip passes through it. Clicking the waveform adds a cut, dragging moves one, and deleting a cut merges its two slices. Tap-to-split plays the clip, at half speed if wanted, while the user taps a key on each syllable. Clicking a slice auditions it. Each slice also has a draggable anchor. Any region can be added as its own slice, which covers laughs, breaths and other non-word sounds.

### Anchor

The perceived beat of a spoken syllable sits near its vowel onset, so the anchor defaults there. The leading consonant plays just before the beat and the vowel lands on it.

## Setup confirmation

One screen summarizes both analyses before the editor opens. Everything on it stays editable later.

- Song: title, BPM, time signature, key, section list with lengths, and the grid click audition.
- Each clip: transcript, syllable count, and the slice strip with a link to the slice editor.
- Project defaults: pitch mode (Chord), length mode (Stretch), step (1 beat), and the bed (the song, or a loaded instrumental).

Confirming opens the editor on sections 1 and 2 with the cursor on the first beat and the pointer on the first syllable.

## Placement editor

The editor shows two sections of the song at a time as a waveform with every beat drawn as a vertical line.

### Layout

- Waveform lane: beat lines, heavier downbeat lines with bar numbers, section boundaries with labels, and an optional read-only overlay of the melody notes.
- Vocal lanes under the waveform, one per voice in use, stacked and numbered, with the active voice highlighted. Each placement is a labeled block whose width is its fitted length and whose color marks its clip. Rests show as hatched blocks. With many voices the inactive lanes shrink to thin strips, and clicking a lane makes it active.
- Syllable tray at the bottom: all syllables grouped by clip and phrase, with the pointer highlighted.
- Action bar: Place next, Repeat, Rest, Undo, plus the step-size selector.

The view advances one section at a time, and zooming out to the whole song is always available.

### Beat zoom and fractional positions

Clicking any beat line zooms the view to one beat on either side of it and reveals subdivision lines.

- Click a subdivision line to select it.
- The scroll wheel changes the subdivision: 2, 3, 4, 6, 8, 12, 16, 24, 32 and onward with no upper limit.
- Hold Alt and drag for free placement at sample resolution.
- A numeric field accepts a fraction (`+1/3`, `-3/16`), a decimal in beats, or milliseconds.
- A readout shows the offset as a fraction, in beats and in milliseconds.

The selected position becomes the cursor, and Esc returns to the two-section view.

### Position storage

A position is one number in beats, such as 1.75. Every position has exactly one stored form, which keeps sorting, cursor lookups and section slicing simple. The editor displays it as a beat and a fraction (beat 2 − 1/4). Its time comes from interpolating between the two surrounding beat timestamps, so fractional placements stay correct through tempo changes and grid edits.

## Placement loop

Every action places something at the cursor, plays it back, and advances the cursor by one step. Place, Repeat and Rest are single keys and the three largest buttons on screen.

| Action | Key | Effect on audio | Pointer after |
| --- | --- | --- | --- |
| Place next | Space | Places the pointer syllable at the cursor | Moves to the next syllable |
| Repeat previous | R | Places the last-used syllable again | Unchanged |
| Rest | X | Marks silence; ends the previous slot | Unchanged |
| Hold | H | Nothing is placed; a stretched syllable keeps sounding through this step | Unchanged |
| Pick any | Click a syllable in the tray | Places that syllable at the cursor | Moves to the one after it |
| Skip syllable | S | Nothing placed; cursor stays | Moves to the next syllable |
| Undo | Ctrl+Z or Backspace | Removes the last action; cursor steps back | Restored |

Hold is the cursor advancing over a beat with nothing placed. It writes no event to the project file, because an unassigned beat already leaves the previous slot open. It has no audible effect on a syllable in Overlap mode, which plays at its natural length either way.

### Loop behavior

- Step size: 1 beat by default. `[` halves it, `]` doubles it, `T` toggles triplets. Clicking any beat or fractional position moves the cursor there.
- After the last syllable the pointer wraps to the first, so a phrase loops for as long as the user keeps pressing Space.
- With several clips, each clip keeps its own pointer and Tab switches the active clip.
- Beats the cursor skips over stay unassigned. An unassigned beat leaves the previous slot open; only a placement or a rest closes it.
- `P` plays from one bar before the cursor so the last few placements are heard in context.

### Voices

A voice is one line of syllables, and each clip starts on its own voice. Slots are worked out inside a voice: a stretched syllable ends at the next placement or rest in its own voice, so a syllable dropped in on another voice never cuts it short. Layering, ad-libs and stacked chords are done by placing on another voice, and the number of voices is unlimited. Number keys switch the active voice.

A voice holds one event per position. Placing on a position the active voice already uses replaces what was there, and Undo restores it.

### Editing placements

Clicking a block in the vocal lane selects it. A selected placement can be dragged or nudged with arrow keys, deleted, swapped to a different syllable, or given its own pitch and length overrides.

## Fitting: pitch and length

Every placement is rendered through two fits: its pitch is shifted to a target note, and its length is either stretched to its slot or left to overlap.

### Pitch

A syllable’s source pitch is the median pitch of its voiced part. The pitch mode sets the target:

| Mode | Target note |
| --- | --- |
| Chord (default) | The tone of the current bar’s chord nearest the source pitch |
| Key-snap | The scale tone nearest the source pitch |
| Melody (opt-in) | The melody note sounding at the placement’s position, in the octave nearest the source pitch |
| Manual | Source pitch plus a chosen offset in semitones and cents |
| Natural | No shift |

- Chord is the default because per-bar chords are the most reliable part of the analysis. A bar with no chord falls back to the key tonic.
- All targets are offset by the song’s measured tuning.
- v1 shifts each syllable as a whole and keeps its spoken glide.
- Formant preservation is on by default so the voice keeps its character. Turning it off gives the chipmunk or giant effect.
- Syllables with a voiced fraction under 20% (“s”, “ch”, “t”) skip pitch shifting.
- A warning badge appears on shifts beyond ±12 semitones.

Melody mode takes its notes from one of two sources. A MIDI file of the song is the accurate one: its notes are already in beats, so lining it up means choosing the bar it starts on, and it fits only when the MIDI follows the same arrangement as the recording. The detected notes are the rough one, right on pitch about half the time on the benchmark, and the mode is labeled that way in the editor.

A melody note below a confidence threshold, or a position with no melody note, uses the Chord target.

The MIDI source is the main path for Melody mode. Video game music is the expected use, and fan-made MIDI files exist for most well-known game soundtracks. Those files are transcriptions by ear and rarely drop straight onto the detected grid, so the editor has four alignment controls, previewed live as notes drawn over the waveform:

- Track: which MIDI track is the melody.
- Offset: where the MIDI’s first beat sits on the song’s grid, in beats and fractions of a beat. This covers pickup bars and intros.
- Beat scale: 0.5x, 1x, 2x or any typed ratio, for a MIDI written at half or double the detected tempo.
- Chords in the track: when several notes sound at once, the highest wins by default, with lowest and loudest as alternatives.

A MIDI whose length or structure differs from the recording is flagged and stays usable section by section.

### Length

| Mode | Behavior |
| --- | --- |
| Stretch (default) | The syllable is fitted to its slot times a fill amount (default 100%; 50% gives staccato) |
| Overlap | The syllable plays at natural length and rings over later placements |

- The mode is a project default with a per-placement override. Shift plus any placing key uses the opposite mode for that one placement.
- A syllable has two parts: the lead-in (start to anchor) and the body (anchor to end). The lead-in always plays at natural length. A syllable’s audio therefore starts at its anchor time minus its own lead-in, whatever happens to its body, and no syllable’s timing depends on another’s stretch.
- Stretch changes the body alone. The body runs from the anchor to the point where the next event in the same voice begins: the next syllable’s audio start, or a rest’s position. The two meet with a 10 ms crossfade.
- The body is never shorter than 40 ms. When placements are close and the next syllable has a long lead-in (“str”, “sh”), its lead-in overlaps the tail of the current body.
- A stretched syllable with no later event in its voice within the section plays at natural length.
- A rest ends a stretched syllable in its voice with a 10 ms fade. Syllables in Overlap mode ring through a rest. Shift+X is a hard rest, which also silences everything still ringing in that voice. Every rest belongs to one voice, like every placement. Ctrl+Shift+X is the full stop: it writes a hard rest on every voice at the cursor, replacing anything placed there.
- Overlap mode plays the syllable at natural length. A limiter on the vocal bus prevents clipping.
- A lead-in that would start before the song does is kept: preview and export pad the start with silence.
- A warning badge appears on stretch ratios outside 0.25x–4x.

### Engines

One engine does all fitting: Rubber Band compiled to WebAssembly, which stretches and pitch-shifts with formant preservation in a single pass, running in a Web Worker. The whole syllable goes through in one pass with a time map that pins the anchor, so the lead-in keeps its length and the body stretches with no splice.

The engine is the project’s biggest unknown, so its trial is the first task of milestone 1. The trial passes when the build:

- loads and runs in a Web Worker from a plain static host, with no special server headers;
- supports the anchor-pinning time map;
- sounds acceptable on the eight example syllables, the shortest about 150 ms, at shifts of ±7 semitones and stretches of 0.5x to 3x;
- renders a syllable in well under its own duration.

If the time map is missing from the WebAssembly build, the fallback is an even stretch of the whole syllable with start times solved from the last syllable in a voice back to the first. If the build fails outright, another single stretch library takes its place before any editor work starts.

A keypress never waits on that render. The raw slice plays at once at the target pitch through Web Audio’s built-in detune, which is instant and slightly chipmunked. The fitted render replaces it as soon as it is ready, and the next syllable in line is rendered ahead in the background. Fitted clips are cached by syllable, target pitch, length and settings, with the least recently used dropped when the cache passes a size cap.

## Section propagation

Each time the view advances to a new section, the user chooses how it starts:

| Option | Result |
| --- | --- |
| Blank | Empty section; the loop continues from the current pointer |
| Copy rhythm | Same positions, rests, repeats and holds as a chosen earlier section, with the syllable sequence continuing from the current pointer |
| Copy exactly | Same positions and the same syllables as the chosen earlier section |

- When the new section’s label matches an earlier one (A and A′), Copy exactly from that section is preselected.
- Pitches are recomputed from the new section’s own chords or melody.
- If the two sections differ in length, the pattern is truncated or looped by whole bars.
- Copies are ordinary placements and fully editable. Linked copies, where an edit to the source updates every copy, are a v2 feature.

Both copy options take every voice in the source section by default, with a switch to copy the active voice alone. In Copy rhythm, each copied placement draws its next syllable from the pointer of the clip its source syllable came from, so a main line and its ad-libs each continue through their own clip.

## Playback, mix and export

Preview plays cached fitted clips scheduled sample-accurately against the song; export re-renders everything offline at full quality.

- Transport: play from cursor, play section, loop section, metronome click, solo vocal, solo song.
- Bed: the song as loaded, or an instrumental or stem files the user loads in its place. Loading an instrumental is the way to get a backing without the song’s own vocals; Remix Maker does no vocal removal.
- Levels: song gain, vocal gain, and optional ducking of the song under each syllable (0–12 dB).
- Export: the mix as WAV, the vocal line alone as WAV, and the project file.

## Data model

A project is a folder holding the source audio, two kinds of analysis file and one project file, all JSON.

`song.json`, written by a small exporter from midio-pixel’s analysis result:

```json
{
  "audio": "hyrule_castle.flac",
  "hash": "sha256:...",
  "sample_rate": 44100,
  "beats": [{"t": 0.512, "downbeat": true}, {"t": 1.047, "downbeat": false}],
  "duration_s": 142.6,
  "sections": [{"label": "A", "start_beat": 0, "end_beat": 32, "repeat_of": null}],
  "key": {"tonic": "D", "scale": "minor"},
  "melody": [{"start_beat": 0.0, "end_beat": 1.5, "midi": 62}],
  "chords": [{"start_beat": 0, "end_beat": 4, "root": "D", "quality": "min"}],
  "tuning_cents": -12,
  "source": {"engine": "midio-pixel analysis-v5", "commit": "aa50582"},
  "grid_verified": true
}
```

Bars are drawn from the `downbeat` flags, so a song that slips a 2/4 bar into 4/4 needs no special handling and no global time signature is stored.

`clip_<id>.json`, one per speech clip:

```json
{
  "audio": "clip1.wav",
  "transcript": "moth.er fuck.er son of a bitch",
  "f0_median_hz": 121.0,
  "syllables": [
    {"id": "c1s1", "label": "moth", "word": 0, "phrase": 0,
     "start": 0.041, "end": 0.233, "anchor": 0.078,
     "f0_hz": 118.2, "f0_confident": true, "f0_manual": false,
     "voiced": 0.71}
  ]
}
```

`project.json`, the remix itself:

```json
{
  "version": 1,
  "defaults": {"pitch_mode": "chord", "length_mode": "stretch", "fill": 1.0,
               "formant_preserve": true, "step": 1.0},
  "melody": {"source": "midi", "file": "hyrule_castle.mid", "track": 2,
             "offset_beats": -2.0, "beat_scale": 0.5, "chord_pick": "highest"},
  "events": [
    {"type": "place", "voice": 1, "pos": 0.0, "syllable": "c1s1"},
    {"type": "place", "voice": 1, "pos": 1.0, "syllable": "c1s2"},
    {"type": "place", "voice": 2, "pos": 1.75, "syllable": "c1s8",
     "override": {"length_mode": "overlap", "pitch_mode": "manual", "semitones": 5}},
    {"type": "rest", "voice": 1, "pos": 4.0, "hard": false}
  ],
  "mix": {"bed": "song", "song_gain_db": 0, "vocal_gain_db": 0, "duck_db": 3}
}
```

There are two event types, place and rest, kept sorted by `pos`. The pair of `voice` and `pos` is unique. In the example, the stretched syllable at 1.0 on voice 1 sounds until the rest at 4.0, and the voice 2 syllable at 1.75 plays over it.

The event list is the whole remix. Undo history, fitted-clip caches and waveform peaks are derived data and can be rebuilt from these three files.

## Architecture

Remix Maker is a browser app with no backend. The reused analysis code is browser JavaScript, so analysis, editing, fitting and export all run on the user’s device from a static site. v1 targets desktop Chrome on Windows.

| Component | Tech | Job |
| --- | --- | --- |
| Song analysis | Copied midio-pixel and songprint-fable modules, in Web Workers | Produces `song.json`; cached per recording |
| Speech analysis | Copied `StemAlign.js` functions plus new label splitting and pitch measurement | Proposes cuts; produces `clip_<id>.json` once the user confirms them |
| Fit renderer | Rubber Band as WebAssembly, in a Web Worker | Renders and caches one fitted clip per request; renders the export |
| Editor | Canvas for waveform and lanes | Grid, zoom, cursor, placement loop, slice editor |
| Preview audio | Web Audio API | Instant detuned preview, then the bed and fitted clips on one clock |
| Project store | Browser storage, with export and import as a zip of JSON and audio | Portable and safe to hand-edit |
| Command-line runner | Node, using midio-pixel’s offline audio stand-in (`tools/lib/offline-audio.mjs`) | Runs analysis on files for tests and benchmarks |

Memory stays bounded: one song is decoded at a time, the fitted-clip cache has a size cap, and no speech model is loaded.

The project lives in a new standalone repo. Android is a later goal. The site will open in Chrome on a phone, untested and unsupported in v1. The phone version starts with the placement loop alone (waveform, syllable tray, large Place, Repeat and Rest buttons); fine slicing and sample-level placement stay desktop tasks.

## Milestones

Each milestone ends in something playable with the example clip and Hyrule Castle.

| # | Deliverable | Done when |
| --- | --- | --- |
| 1 | Engine trial, then analysis modules copied in, running in the browser and from the command line | `song.json` beats click in time across the whole song, its chords sound right against it, and the engine trial has passed |
| 2 | Slice editor with typed transcript | The example clip becomes 8 labeled, correctly bounded syllables in under a minute |
| 3 | Placement editor | Two-section waveform with grid, beat zoom with fractional positions, Place / Repeat / Rest / Hold / Undo, instant detuned preview in Chord mode |
| 4 | Grid correction | Any beat can be fixed by hand or by tapping, and placements follow |
| 5 | Fitting | Stretch and Overlap modes; Chord, Key-snap, Manual and Natural pitch modes; fitted renders replace the instant preview |
| 6 | Propagation, multiple clips, Melody mode | Copy rhythm and Copy exactly across sections; per-clip pointers and voices; melody from a MIDI file with its four alignment controls, or from detected notes |
| 7 | Mix and export | Loaded-instrumental bed, ducking, WAV export of the mix and of the vocal line |

### After v1

- Retune strength: flattening a syllable’s spoken glide onto its note, user-set per project and per placement, default 80%.
- Follow melody: a stretched syllable gliding through later melody notes, user-set, default off.
- Consonant-preserving stretch, where only the vowel changes length.
- Editing melody notes on a piano roll.
- Automatic transcription. Word timings bound each word first, and syllables are split inside each word’s window.
- MP3 and FLAC export.
- Phone layout, then a packaged Android app.
- Linked section copies.
