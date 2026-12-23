# Remix Maker UI contract

This builds on `docs/spec.md` and `docs/ARCHITECTURE.md`. Everything here runs in desktop Chrome on Windows, the v1 target. The UI is vanilla JS, DOM plus Canvas 2D, with no framework.

## Shared pieces (written; extend them, don't fork them)

- `src/ui/dom.js`: `h()`, `clear`, `on`, `Disposer`, `autoCanvas` (DPR-correct canvas), `rafThrottle`, `toast`, `fmtTime`.
- `src/ui/canvas/peaks.js`: `Peaks` (a min/max pyramid) and `peaksOf(audioBuffer)`. `draw()` renders any time span at any zoom, down to the sample line.
- `src/ui/state.js`: `AppState`, the only owner of the open project. Read its header comment for the events. Screens mutate only through its methods:
  - placement-loop actions: `act(name, ...args)`;
  - undoable event edits: `edit(label, fn)`;
  - song and project changes: `applyGridEdit`, `setSongField`, `setClipJson`, `addClip`, `setDefaults`, `setMelody`, `setMidi`, `setMix`, `setBed`;
  - a syllable's default semitone tick: `setSyllableTranspose(clipId, syllableId, st)` (one Editor undo step; emits `clips` with `reason: 'transpose'`; ARCHITECTURE "Settled decisions", State);
  - persistence: `saveNow()`.
- `src/ui/app.js`: the shell. It holds the screen registry, the top bar, global keyboard routing and service wiring.
- `src/ui/styles.css`: design tokens and shared component classes.

## Screens

Each screen is a module `src/ui/screens/<name>.js` with a default export `create(state, app)` that returns:

```js
{
  el,                 // root element; the shell mounts it
  mount() {},         // called after el is in the document (start canvases, subscribe)
  unmount() {},       // remove listeners and subscriptions (use a Disposer)
  onKey(e) {},        // keydown routed by the shell; return true if handled (the shell then preventDefaults)
  title: 'Editor',    // top-bar tab label
}
```

| Name | Module | What |
| --- | --- | --- |
| `home` | `screens/home.js` | Project list (open, delete, export zip), new project, import zip |
| `new` | `screens/newProject.js` | Drop the song, an optional instrumental bed, and one or more speech clips, audio only (no transcript). Runs song analysis (with progress and cancel, cache by fingerprint), adds every clip with no slices and no words yet, then goes to `grid`. The words are found and typed in the Clips tab (see "New project screen") |
| `grid` | `screens/grid.js` | The Song tab. Grid verification (spec "Grid verification"): click audition, plus every correction, a Chords lane, and a 'Next: Clips →' button |
| `clips` | `screens/clips.js` | Slice editor for one clip at a time, with a clip picker (spec "Slice editor") and a 'Next: tap it in →' button |
| `setup` | `screens/setup.js` | Setup confirmation (spec "Setup confirmation") |
| `editor` | `screens/editor/index.js` | Placement editor (spec "Placement editor", "Placement loop", "Editing placements", section propagation chooser) |
| `mix` | `screens/mix.js` | Transport, levels, bed choice, MIDI melody source and alignment, export |

The top bar shows the project name, the tabs Song · Clips · Setup · Editor · Mix (disabled until a project is open), the save status, and a home button. Everything stays editable later, so any tab can be reopened.

Toasts stack at the top right, under the 44 px top bar, newest last. The two newest show in full, the next two collapse to 4 px bars, and older ones are hidden, so at 1366×768 they stay clear of the slice table and the hints at the bottom. A project whose project.json needed a repair on opening (a mix level or Manual default offset that was not a number) shows each repair as a warning toast.

### New project screen (`new`)

Audio first (owner decision 2026-12-18, "Words first": "Make it just detect words, and have an interface for the user to quickly type the word, click to next, type the word, click to next"). Nothing on this screen asks for a transcript.

- **Clips are audio only.** A clip row is its drop zone and file card (name, length, channels, rate) with a ✕. There is no transcript field and no syllable preview. The panel note (`.clips-note`, `CLIPS_NOTE`) says the Clips tab finds each clip's words after the project is created, and the user types them there. A clip with nothing typed is not a problem: the create hint notes only a missing clip and files that cannot be decoded (`formProblems`).
- **Create** adds each clip as its audio alone (`newClipJson`, the same json Add clip on the Clips screen builds: `buildClip` with `transcript: ''` and `slices: []`). It has no syllables, no transcript and no `word_segments`, which Clips reads as "no words yet" (chip '0 slices · no words'). The progress step is 'Adding the speech clips'. No cut proposal runs, so there are no slice-count warnings.
- **Then Clips.** The first time a clip is shown in Clips, its words are found and the labeler opens by itself (`autoDetect`). With several clips, each is detected when it is first selected.
- **Before the words are typed,** every screen still works, with no error:
  - Setup shows the clip card with 0 syllables.
  - The Editor places nothing on Enter, R or S, and says why.
  - Mix and export render a silent vocal line ('no placements: the vocal line is silent').
  - The project saves, reopens and exports as a zip with the clip unlabelled.
  - Setup (the button 'Label words' and 'No words yet: label this clip in the Clips tab (its words are found for you to type)'), the Editor (tray, inspector, and the status line on Enter, R or S) and Mix (the export note and the empty-export toast, while nothing is placed) point to labelling in Clips for any clip with no syllables, including one whose words were found but not typed. They all test the same thing: the clip has no syllables. `tools/e2e/shell.mjs` asserts the Setup card, the tray, the status line, the inspector and the Mix export note as served, both on the new clip and once its words are found but not typed; it does not check the toast.

### Song screen (`grid`)

- **Chords lane.** A 'Chords' lane under the waveform shows the song's chords. Clicking a chord plays it: a short triad plus octave (root in octave 3, the song's `tuning_cents` applied) through `preview.auditionChord`, on the master bus and limiter. Leaving the screen stops it.
- **Tap pass count-in.** "Tap along" plays the selected region with a one-bar count-in. Count-in beats that fall before the song starts (song time < 0, where the preview plays silence) get metronome clicks through `preview.scheduleClicks`: the metronome's own click sound (1760 Hz downbeat, 1175 Hz beat, click gain 0.5) on the click bus and the master limiter, in time with the bed with no latency fudge. Clicks on the grid's bar lines get the downbeat sound. Before beat 0 the bar lines come from carrying the first full bar's meter backwards (`audio/countIn.js`), so the accent is not simply the count-in's first click, and a count-in that crosses no bar line has no accent. The pass itself plays no metronome, so the old grid's click cannot pull the taps.
- **'Next: Clips →'** (primary button) opens the Clips tab.

### Clips screen

- **Count chip.** It compares the typed words' syllables (the derived transcript) with the slices; a mismatch's tooltip points at the labeler (L), and with no words it reads '1 slice · no words'. It uses correct plurals ('1 label · 1 slice'). When the counts differ it is amber and says how ('2 unlabeled', '1 label left over'). When they match it is neutral (no `good`/`warn` class), because matching counts say nothing about where the cuts are. It shows ✓ only after every slice has been heard (auditioned) or touched (cut, note or anchor set by hand). A slice whose edges move counts as new and must be heard again. The chip carries `data-reviewed`.
- **Slice table.** Its columns include 'Level' (`loudness_db`, RMS in dBFS). The table has a fixed height of at least 8 rows (`max(30vh, 266px)`) and scrolls.
- **Hints bar.** Below 1500 px width it uses short key names ('Drag knob', 'Drag wave', 'Click label', 'Ctrl+Z / Y'), with the full name as a tooltip, so it fits on one line at 1366×768. While the labeler is open it lists the labeler's keys instead.
- **'Next: tap it in →'** (primary button) sits at the end of the clips bar and opens tap in on the Place tab.
- Manual pitch entry warns outside 65–800 Hz (`F0_MIN_HZ`–`F0_MAX_HZ`).
- **Words first** (owner decision 2026-12-18: "Make it just detect words, and have an interface for the user to quickly type the word, click to next, type the word, click to next"). A clip's slices come from its words; there is no transcript field and no Propose / Re-align.
  - **Detect.** Adding a clip (the add panel takes only the audio; choosing a file focuses **Add clip**, so Enter adds it) finds its words with no transcript (`detectWordsWithAligner`). A clip with no words yet (no word slices and no `word_segments`, as New project makes them) is detected the same way when it is first shown (`autoDetect`, once per clip per session), so the first visit opens the labeler. **The labeler never waits for the model** (labeler review 2026-12-19: 2.8 s on WASM for clip1, 24 s for the rant). The loudness envelope's words (`detectWordsEnvelope`) open it at once when the model still has to load from the browser cache or download (241.5 MB, `MODELS[DEFAULT_MODEL]`); a loaded model gets a head start of `MODEL_RACE_MS` (250 ms) and its words open the labeler if they come within it, else the envelope's do and the model keeps running behind them (chip 'model working…'). A download shows in the progress line ('Downloading speech model 120 MB / 241.5 MB', 'Preparing the speech model…', 'Finding words…') with **Cancel**. The model's words then replace the envelope's: untouched, as they are; after typing or dragging, carried over word for word when every typed or skipped word has exactly one model word that covers at least 75% of it and that it covers at least 75% of (`carryOneToOne`; never over a hand-dragged edge), the labeler staying on its word with the box as it was. Otherwise a bar offers them (**Use them** Alt+U / **Keep mine** Alt+K, keyboard reachable from the box): **Use them** saves them at once with what was typed (the boxes filled from the typed slices, skips kept, the labeler on the word that overlaps the one it was on, or closed if every word is typed); the slices are rebuilt from the clip's own words as basis, so a word whose edges moved is split again inside its new edges and no slice lies outside its word. A clip added while the model downloads gets the envelope's words at once too and is queued; its model words follow the same way when its turn comes. **Cancel** (or Escape while words are being found, unless the envelope's words already stand in for them) stops the model; Escape does not cancel a model running behind the envelope's words, and cancelling a download leaves the queued clips on the envelope's words.
  - **Type-ahead.** Keys typed between Enter on **Add clip** and the labeler opening (decoding, the race) are held (`typeAhead`, letters, Space, Backspace, Enter) and typed into the labeler when it opens, so a fast typist loses nothing and no letter acts as a screen hotkey ('t' would start tap-to-split). Escape drops them; a toast says when held keys are dropped (no words found, cancelled, another clip chosen). The aligner is `state.services.aligner`, created on first need. An old clip (slices but no `word_segments`) shows its transcript read-only and **Detect words** (also L), which asks first.
  - **The labeler** (`.labeler`, a row above the waveform; the slice table is hidden while it is open) opens at word 1 with the word playing and the box focused. 'Word 3 of 6'. Type the word and press Enter (or **Next →**): it is kept and the next word plays. Enter on an empty box marks the word *not a word* (skipped: no slices, left out of the transcript). Shift+Enter / **← Back**, ↑ (or Space when the focus is not in the box) / **↻ Replay**, Tab takes the model's faint guess (shown as the placeholder, never saved unless taken), Alt+S / **Skip** (on a skipped word it keeps it again), Alt+M / **Merge →** (this word and the next in one box), Alt+R / **Skip rest** (this word if empty and every empty word after it are not words, music after the speech; the labeler closes), Esc / Ctrl+Enter / **Done**. Ctrl+Z / Ctrl+Y in the box undo the screen's last step when the box holds nothing new. Enter on the last word closes it and the slice table comes back. **The focus stays in the box**: buttons (the labeler's, **Use them** / **Keep mine**, the align **Cancel**) and clicks anywhere on the screen outside a text field (the waveform, a pause, the regions lane) do not take it; if it is lost anyway, a printable key goes into the box rather than to a screen hotkey, and the Alt keys work from anywhere on the screen.
  - **Waveform while labelling.** A band per word (the current one in the accent colour), its text (or its guess, faint) in the slices lane, the syllable cuts inside each word faintly. Every word edge drags (a shared edge moves both words; `start_manual`/`end_manual` are set); a click on a word goes to it. Long clips scroll to keep the current word in view.
  - **Word chips** (`.word-strip`, `.word-chip[data-status]`: ok, unlabeled, skipped, error) replace the transcript field; a click opens the labeler at that word.
  - **Syllables.** Each space-separated token in a box is one unit ("fuck in" is 2, "son of a" is 3); a token of several syllables is split by the syllabifier (a dot splits by hand: moth.er). Every change rebuilds the clip at once (`syllablesFromSegments`: the segment edges are the outer cuts, a box of several syllables is split by the envelope inside it); then the loaded aligner splits those boxes against their own segment (`syllablesForWords`) and that lands in the same undo step. Each labeler step (a word kept, skipped, merged, an edge dragged) is one undo step. Only the words that changed are split (`keptWordKeys`); on a long clip, whose build takes over 60 ms (`buildClip` measures every slice), the words wait in a draft and are built when the labeler closes, moves to another clip or rests for 2.5 s, so typing never waits; those words are one undo step. Words whose edges, text and skip did not change keep their slices (`spliceWordSlices`), so hand-moved cuts, anchors, notes and ticks inside them stay; a cut edit in the slice editor that moves a word's outer edge moves the word (`syncSegmentsToSlices`).
  - **Problems** are per word: a digit ('type numbers as words'), a box with no letters, or more syllables than fit (30 ms each) mark that word's chip red (its tooltip: 'it makes no slices until it is fixed') and show in the labeler under the box. The message is the engine's (`boxProblem`, as `validateClip` and the aligner say it). **A word with a problem makes no slices** and is left out of the transcript until it is fixed (`wordsWithSlices`), so no slice under the minimum length is written; Ctrl+Z brings the old word and its slices back. Chip tooltips count the syllables ('mother (2 syllables)'). Low confidence is 'uncertain', never an error.
  - **Saved.** `word_segments` (start, end, text, skip, start/end_manual, guess, confidence) and `word_source` are written to the clip json; the transcript is derived from the boxes. Clips without them still load. **Detect again** finds the words again, with the boxes prefilled.
  - **Prefill.** An old clip's boxes are filled from its labelled slices (`prefillFromSlices`: each slice to the word it overlaps most, a word's syllables joined back), else from its transcript (`prefillSegmentText`; when the words were filled in order rather than by time the toast says to check each box); the user confirms each with Enter. A prefilled word's edges snap to its labelled slices (`snapToSlices`), so confirmed words keep every hand cut and each lies inside its word. Until the first change the detected words are a draft and the clip is untouched. **Detect again** passes the words with hand-dragged edges as `previous`, so they are kept.
- **Word-source chip** (`.word-source`, `data-source`, `data-loading`, `data-low`): 'Words: model · 2 uncertain' (the tooltip names the model and backend); 'Words: envelope (model loading…)' (download or cache load) or '(model working…)' (a loaded model running behind them), both saying the model's words replace these when they are ready; '(model words offered)' while the bar is up; '(kept over the model)' after **Keep mine**; amber 'Words: envelope (model unavailable / cancelled / timed out / heard no words)' with the reason in the tooltip; amber 'Words: envelope (no model)' when there is no reason, for example after a reload of a clip saved with envelope words.
- **Confidence.** Each row the aligner split shows its letter confidence after the label (`.conf`). Under 5% (`LOW_CONF`) it is amber with '!' and counted as uncertain in the chip. This is the model's probability for the letters, not a check of the cut: correct "of"/"a" on clip1 score 1%. A slice whose edges move loses its value.
- **Ticks column.** ▼ value ▲ per row (`.tick-down`, `.tick-val[data-st]`, `.tick-up`; Alt+↑/↓ on the selected slice). It is the syllable's default semitone ticks (`transpose_st`, ±24), set through `state.setSyllableTranspose` and added on top of whatever pitch target is active for every placement of the syllable. A tick is one undo step in the clip's history and in the Editor's (`state.act('undo')`), and both stay in step (`tickStepAction`): Ctrl+Z / Ctrl+Y on a tick in Clips pops the Editor's own entry (`state.act('undo'/'redo')`) when it is on top there; a tick already undone or redone in the Editor is passed over, and the Ctrl+Z goes on to the newest step still in effect; when the Editor history no longer holds it (the loop was rebuilt), the value is set directly. The audition plays the slice at the ticked pitch (tape rate 2^(st/12), as the raw preview does). Cut edits, word rebuilds and their undos keep the ticks (`sliceInput`, `carryTicks`, `spliceWordSlices`). The Alt+↑/↓ hint shows only from 1500 px wide.

### Editor screen

- **Hold.** A placement with a `hold` draws a sustain bar along the block's foot, from the anchor to where the syllable goes silent (`soundEnd`). A notch marks the recorded hold end (`holdEnd`), which the sound can run past when the natural length is longer. The inspector has a 'Hold' row, for example '3 beats, to beat 7', '…, sounds on: the natural length is longer' or '…, cut by a hard rest'. The block tooltip says 'held (H)'. Nudge, drag, tray swap, Copy exactly and Copy rhythm keep the hold.
- **Rests.** Silence between a syllable and the next event in its voice is drawn as a faint hatched rest. It is not an event.
- **Stretch cap.** A block whose slot is longer than the engine will stretch it (`renderer.cappedFor`) is darkened from where it goes silent to its end, with a red line at the cut. Its badge, 'capped at Nx, silent after X.XX s' (X measured from the syllable's audio start, lead-in included), is listed first in the inspector warnings and the block tooltip. The cap is listed once: when the badge shows, core's own 'capped at N×, …' line is dropped (`rules.warningList`). The fit status chip gains ' · k capped' (for example 'Fitted 8/8 · 1 capped') and sets `data-capped`.
- **Melody source None.** When `project.melody.source` is null, or MIDI with no notes loaded, the melody overlay draws no notes. The melody button reads 'Melody (none)', the pitch option 'Melody (none: Chord)', and the inspector's used mode 'chord (no melody source)'. The 'next (Space)' preview uses the same target as the render (`pitchTarget` with `project`).
- **Manual offset placeholders.** The inspector's st and ¢ fields show `project.defaults.semitones` / `cents` as placeholders, which is what a placement without its own offset renders with.
- **Semitone ticks** (owner decision 2026-12-18). Ticks add ±1 st on top of whatever pitch target is active, at two levels that add: the placement's own (`transpose_st` on the event) and the syllable's default (clip json, every placement of the syllable). See ARCHITECTURE "core/pitchTarget.js".
  - **Inspector head:** `syl ▼ N ▲` for the syllable default (`.in-tick-syl-down`, `.in-tick-syl` reading 'syl +2' or 'syl 0', `.in-tick-syl-up`), then `▼ N ▲` for the placement (`.in-tick-down`, `.in-tick`, `.in-tick-up`). They sit in the head row, not the form, so a selection with warnings still fits the dock at 1366×768; the syllable label keeps its width (up to 7em) and the kicker shrinks first, so the title is not truncated.
  - **Keys:** Alt+↑ / Alt+↓ tick the selected placement; Alt+Shift+↑ / Alt+Shift+↓ tick the selected placement's syllable default (`syllableTickRequest`, then `state.setSyllableTranspose`), and the status line says how many placements moved. With nothing selected the keys are not claimed, and a rest is not changed. Each tick is one undo step.
  - **Pitch line:** ', ticks ±N' is appended when ticks contribute. A syllable the modes skip (unvoiced, voiced < 20%) with ticks reads 'A4 → C5 (+3 st, ticks only: voiced<20%)', or '(+3 st, ticks only: unvoiced)' with no notes; the inspector's 'Lands on' preview of the next placement (nothing selected) reads '(+N st, ticks only)'.
  - **Blocks:** a ticked placement draws a small tag ('+2', '−1', the total ticks) at its top right, left of the warning dot, and its tooltip adds '(ticks ±N)'. The over-12 st badge ends with '(ticks ±N)' when ticks contribute, and a shift past ±36 st gets its own badge.

## Services (`state.services`, created by `app.js`)

| Service | Module | Contract |
| --- | --- | --- |
| `store` | `src/store/projectStore.js` | ARCHITECTURE.md `ProjectStore` |
| `fit` | `src/engine/fitClient.js` | ARCHITECTURE.md `FitClient` |
| `preview` | `src/audio/preview.js` | ARCHITECTURE.md `PreviewEngine` |
| `renderer` | `src/audio/renderer.js` | See below |
| `transport` | `src/audio/transport.js` | See below |
| `aligner` | `src/speech/align/client.js` | ARCHITECTURE "speech/align/*" `AlignerClient`. Not created by `app.js`: the Clips screen creates it on first need (a lazy import of `src/speech/align/index.js`) and stores it here, so nothing downloads until a clip's words are first detected (Add clip, the first visit to a clip with no words yet, or Detect words / L). It detects the words and splits boxes of several syllables against their own word (`detectWordsWithAligner`, `syllablesForWords`); once it has seen a clip, that clip's splits run on the main thread (`hasEmissions`) |

**Renderer** keeps a fitted buffer for every plan entry.

- `new Renderer(state, fit)`.
- `.bufferFor(entry)` → AudioBuffer or null. This is the final shaped audio: lead-in, body, fades and truncation.
- `.rawFor(entry)` → `{ buffer, detuneCents }`, the instant preview. It is the raw slice, played with Web Audio detune.
- `.ensure(entries, priority)`.
- `.cappedFor(entry)` → `{ capped, audibleSec, wantSec, renderedSec, ratio }`, or null when the entry cannot render. When `capped`, the slot is longer than the engine will stretch the syllable: the render fades out (5 ms) after `audibleSec`, counted from the entry's `audioStart`, and is silent to the end of the slot. `ratio` is the requested stretch, not the cap; the editor derives the cap (segOut/segIn) from these fields (`rules.capRatio`). It uses the engine's own arithmetic (`fitCapOf` → `fitSegmentOf`), and a render that reports its own `capped` overrides the prediction. It is cheap enough to call for every entry on each redraw.
- `.cappedEntries()` → `[{ key, entry, ...cappedFor(entry) }]` for the current plan's capped entries.
- It emits `'rendered'` (entry key) on itself, as an EventTarget.
- It subscribes to `state` `plan`. It renders the visible section's entries first (`'now'`), then the rest (`'ahead'`), plus the next syllable in line ahead of time.
- Cache keys come from `fitJobKey`, so an unchanged entry never renders twice.
- Export renders at `quality: 'export'` through the same FitClient.

**Transport** plays the song and placements on one clock.

- `new Transport(state, preview, renderer)`.
- Playback: `.play({ from: sec, to: sec | null, loop: bool, solo: 'vocal' | 'song' | null, metronome: bool })`, `.stop()`, `.playing`, `.position()` (song seconds).
- `.audition(entry)`: the keypress playback. It plays the fitted buffer if one exists, otherwise the raw slice detuned. It returns `{ kind: 'fit'|'raw', key, calledAt, when, duration, …, stop }` or null; `stop()` fades the audition out. Drop `stop` before cloning or posting the result.
- `.preview` is the `PreviewEngine`. Screens that need extra sounds on the same clock use its `scheduleClicks` and `auditionChord` (ARCHITECTURE "audio/*") rather than their own nodes on `ctx.destination`.
- `.playContext(pos)`: spec `P`, playing from one bar before the cursor.
- `'tick'` events carry the position for playheads.
- Scheduling is sample-accurate: `AudioBufferSourceNode.start(when, offset)` on the `AudioContext` clock, through a lookahead scheduler. That means a 25 ms timer that schedules 150 ms ahead.

**Export** (`src/audio/exporter.js`):

- `exportMix(state, { vocalOnly, onProgress, signal })` → a WAV `Blob`. Every entry is re-rendered with `quality: 'export'`, then passed through `mixdown()` and `encodeWav` at 24-bit. The Blob's extra fields (`levels`, `master`, `warnings`, …) are listed in ARCHITECTURE "Settled decisions", Audio.
- `exportProjectZip(state)` → a `Blob`, holding every file of the folder: audio, MIDI and the three JSON kinds.

## Keyboard (editor)

All of these come from the spec, except the semitone ticks (owner decision 2026-12-18) and Space, Enter, + and - (owner decision 2026-12-22: Space plays, note lengths work as in Guitar Pro). The shell routes keys to the active screen. Inputs, textareas and contenteditable elements keep their own keys.

| Key | Action |
| --- | --- |
| Space | Play from the cursor / stop (the cursor stays) |
| J | Join the selected chunk to its nearest neighbour, or separate it |
| K | Split the selected word into joined syllables |
| A | Tap in (Esc leaves it) |
| Ctrl+Space | Play from the beginning of the song |
| Shift+Space | Play / stop the cursor's section and the next |
| ↑ / ↓ | Cursor to the start / end of the syllable at the playhead in the active voice; already there, the previous / next syllable |
| Q / W | Cut the syllable at the playhead from there to its beginning / its end. What is left keeps its place and speed. The playhead is the playing position, else the cursor |
| Enter | Place next (`act('placeNext')`) |
| Shift+Enter | Place next with the opposite length mode |
| `+` / `-` | One note value shorter / longer (8th ↔ 16th) on the selected placement, else the one at the cursor in the active voice, else the step. Events directly after it in the same voice and bar move with its end; a longer note that would push past the bar line is refused |
| R / Shift+R | Repeat previous / with the opposite length mode |
| X | Rest |
| Shift+X | Hard rest |
| Ctrl+Shift+X | Full stop |
| H | Hold: advance, and record the step as a `hold` on the previous placement in the active voice when it is still sounding (no new event) |
| S | Skip syllable |
| Ctrl+Z, Backspace | Undo |
| Ctrl+Shift+Z, Ctrl+Y | Redo |
| `[` / `]` | Halve / double the step |
| T | Triplet toggle |
| Tab / Shift+Tab | Next / previous clip |
| 1–9 | Active voice (Alt+1–9 for voices 10–18; the voice field accepts any number) |
| P | Play from one bar before the cursor |
| Esc | Leave beat zoom |
| ← / → | Move the cursor by one step, or nudge the selected placement |
| Alt+↑ / Alt+↓ | Semitone tick up / down on the selected placement |
| Alt+Shift+↑ / Alt+Shift+↓ | Semitone tick up / down on the selected placement's syllable default (all its placements) |
| Delete | Delete the selected placement |
| PageDown / PageUp | Next / previous section |

Mouse:

- Click anywhere (a beat line, a lane, the header) to move the cursor there; while playing, playback jumps to it. Clicking a block selects it and moves the cursor to the exact spot clicked (to its beat near the front edge), without a jump; Enter then replaces it on its beat.
- Double-click a beat line to zoom to that beat. In zoom, the scroll wheel changes the subdivision and a click selects a subdivision line.
- Alt+drag places freely at sample resolution.
- Click a block to select it. Drag it to move it. Click the tray to pick a syllable.

## Look

The app is a dark, dense audio-tool UI, and it has to stay readable at 1920×1080 and at 1366×768.

- **Colors.** The tokens in `styles.css` are: `--bg` #0f1116, `--panel` #171a21, `--line` #262b36, `--text` #e6e9ef, `--muted` #8a93a6, `--accent` #5aa9ff, `--warn` #ffb347 and `--bad` #ff6b6b.
  - Clips are colored from `--clip-1` to `--clip-8`.
  - Downbeat lines are heavier than beat lines.
  - Section labels sit in chips along the top of the waveform.
- **Warning badges.** A small amber dot sits on a block, and its tooltip lists the warnings from the plan entry (the editor's stretch-cap badge first, see "Editor screen"). A warning never blocks anything.
- **Action buttons.** The three largest buttons on screen are Place, Repeat and Rest (spec). Undo and the step selector sit next to them.
- **Numbers** (positions, ms, BPM) use `font-variant-numeric: tabular-nums`.

## Testing

`tools/e2e/*.mjs` drive real Chrome through `tools/lib/browser.mjs` against `fixtures/` audio.

Each screen needs an e2e script that performs the spec's user actions and asserts on visible state. It reads the DOM, `window.__app` (the debug handle the shell exposes: `{ state, app }`) and screenshots.

Screenshots go to `out/e2e/`.

## Build rules for the UI tracks

- **File ownership.** Each track writes only its own files.
  - `src/ui/state.js` and `src/ui/app.js` belong to the shell track.
  - Other tracks that need an `AppState` method or event that doesn't exist put the logic in their own module, or call `state.emit(...)` with an existing event type. They report the gap in their result. They do not edit `state.js` or `app.js`.
- **CSS.** Each screen has its own stylesheet, `src/ui/screens/<name>.css` (the editor's is `src/ui/screens/editor/editor.css`), loaded with `loadCss(new URL('./<name>.css', import.meta.url))` from `dom.js`. `styles.css` holds the shared tokens and components and belongs to the shell track. Use its tokens; do not redefine them.
- **Stubs.** Every screen and service in the tables above starts as a stub that loads cleanly, so `t.errors()` is empty on a fresh page. A track replaces its stubs in full and keeps the exported names.
- **Services are optional.** Screens reach services through `state.services.x?.method(...)`. While a service stub is in place, a screen must still work (render, edit, keyboard) and only lose sound.
- **e2e.** Each track has a script `tools/e2e/<track>.mjs`, which uses `tools/e2e/lib.mjs` (`openFixtureProject`, `openBlank`, `checker`, `t.app(fn)`, `t.shot(name)`, `t.errors()`). Each track has its own port (listed in its brief), so tracks can run in parallel. A script exits non-zero on failure and ends by asserting `t.errors()` is empty.
- **Plan entries.** `state.plan` is an array (see ARCHITECTURE "Settled decisions").
- **Git.** Tracks do not commit or run git commands that change the tree.

## Tap in

The first thing Place shows in a project with nothing placed, and `A` at any time (`src/ui/screens/editor/tapIn.js`, pure parts in `src/core/tapIn.js`).

1. **Ready.** The cursor sits on a spot: a section start, or every 8 bars in a section over 16 bars. The first section (three or more sections), an outro under 4 bars and anything under 2 bars are skipped. ←/→ change the spot; a click on the timeline or the section strip picks any other. Space starts.
2. **Count.** At least one bar of the song with clicks and a countdown. A tap already counts, for pickups.
3. **Record.** Space, any letter, or a press on the pad or the timeline places the next syllable with its vowel at the press (the song position heard at the event's timestamp), and sounds it. Holding past its natural length (and 180 ms) sustains it to the release. The take ends after the last syllable, after two quiet bars, or on Enter. Backspace restarts, Esc cancels.
4. **Review.** The take plays. Enter keeps it and goes to the next empty spot, Backspace records it again, Space plays it, C copies it to the empty sections that repeat this one, `,` and `.` move the whole take 1/64 beat. Blocks are edited as in the editor. Dragging a block's right edge changes its length.

A take is one undo step. The view is two bars wide while tapping and scrolls under a fixed playhead.

## Words and joints

A placement holds a word by default; the Place menu (`project.defaults.unit`) switches to syllables. Everything above that says "places the next syllable" places the next word then.

- **Join:** drag a chunk onto another. The yellow bar shows which side it will join. The target stays put and chunks after the joint make room. Alt while dragging places freely and never joins.
- **Move:** dragging or nudging one joined chunk moves the whole group. Shift+drag pulls one out.
- **Seam:** the yellow handle between two joined chunks. Dragging it moves only that seam: the chunk before it stretches to meet it, and so does the one after it when another seam follows (the last chunk slides instead).
- **Length:** `+`/`-` on a joined chunk moves its seam and carries everything joined after it. The last chunk's right edge drags its length.
- **Separate:** J, deleting a chunk, or a Q/W cut that leaves a gap.
