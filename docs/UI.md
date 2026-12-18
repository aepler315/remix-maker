# Remix Maker UI contract

This builds on `docs/spec.md` and `docs/ARCHITECTURE.md`. Everything here runs in desktop Chrome on Windows, the v1 target. The UI is vanilla JS, DOM plus Canvas 2D, with no framework.

## Shared pieces (written; extend them, don't fork them)

- `src/ui/dom.js`: `h()`, `clear`, `on`, `Disposer`, `autoCanvas` (DPR-correct canvas), `rafThrottle`, `toast`, `fmtTime`.
- `src/ui/canvas/peaks.js`: `Peaks` (a min/max pyramid) and `peaksOf(audioBuffer)`. `draw()` renders any time span at any zoom, down to the sample line.
- `src/ui/state.js`: `AppState`, the only owner of the open project. Read its header comment for the events. Screens mutate only through its methods:
  - placement-loop actions: `act(name, ...args)`;
  - undoable event edits: `edit(label, fn)`;
  - song and project changes: `applyGridEdit`, `setSongField`, `setClipJson`, `addClip`, `setDefaults`, `setMelody`, `setMidi`, `setMix`, `setBed`;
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
| `new` | `screens/newProject.js` | Drop the song, an optional instrumental bed, and one or more clips, each with a typed transcript. Runs song analysis (with progress and cancel, cache by fingerprint) and a first cut proposal per clip, then goes to `grid` |
| `grid` | `screens/grid.js` | The Song tab. Grid verification (spec "Grid verification"): click audition, plus every correction, a Chords lane, and a 'Next: Clips →' button |
| `clips` | `screens/clips.js` | Slice editor for one clip at a time, with a clip picker (spec "Slice editor") and a 'Next: Setup →' button |
| `setup` | `screens/setup.js` | Setup confirmation (spec "Setup confirmation") |
| `editor` | `screens/editor/index.js` | Placement editor (spec "Placement editor", "Placement loop", "Editing placements", section propagation chooser) |
| `mix` | `screens/mix.js` | Transport, levels, bed choice, MIDI melody source and alignment, export |

The top bar shows the project name, the tabs Song · Clips · Setup · Editor · Mix (disabled until a project is open), the save status, and a home button. Everything stays editable later, so any tab can be reopened.

Toasts stack at the top right, under the 44 px top bar, newest last. The two newest show in full, the next two collapse to 4 px bars, and older ones are hidden, so at 1366×768 they stay clear of the slice table and the hints at the bottom. A project whose project.json needed a repair on opening (a mix level or Manual default offset that was not a number) shows each repair as a warning toast.

### Song screen (`grid`)

- **Chords lane.** A 'Chords' lane under the waveform shows the song's chords. Clicking a chord plays it: a short triad plus octave (root in octave 3, the song's `tuning_cents` applied) through `preview.auditionChord`, on the master bus and limiter. Leaving the screen stops it.
- **Tap pass count-in.** "Tap along" plays the selected region with a one-bar count-in. Count-in beats that fall before the song starts (song time < 0, where the preview plays silence) get metronome clicks through `preview.scheduleClicks`: the metronome's own click sound (1760 Hz downbeat, 1175 Hz beat, click gain 0.5) on the click bus and the master limiter, in time with the bed with no latency fudge. Clicks on the grid's bar lines get the downbeat sound. Before beat 0 the bar lines come from carrying the first full bar's meter backwards (`audio/countIn.js`), so the accent is not simply the count-in's first click, and a count-in that crosses no bar line has no accent. The pass itself plays no metronome, so the old grid's click cannot pull the taps.
- **'Next: Clips →'** (primary button) opens the Clips tab.

### Clips screen

- **Count chip.** It compares the transcript's syllables with the slices and uses correct plurals ('1 label · 1 slice'). When the counts differ it is amber and says how ('2 unlabeled', '1 label left over'). When they match it is neutral (no `good`/`warn` class), because matching counts say nothing about where the cuts are. It shows ✓ only after every slice has been heard (auditioned) or touched (cut, note or anchor set by hand). A slice whose edges move counts as new and must be heard again. The chip carries `data-reviewed`.
- **Slice table.** Its columns include 'Level' (`loudness_db`, RMS in dBFS). The table has a fixed height of at least 8 rows (`max(30vh, 266px)`) and scrolls.
- **Hints bar.** Below 1500 px width it uses short key names ('Drag knob', 'Drag wave', 'Click label', 'Ctrl+Z / Y'), with the full name as a tooltip, so it fits on one line at 1366×768.
- **'Next: Setup →'** (primary button) sits at the end of the clips bar and opens the Setup tab.
- Manual pitch entry warns outside 65–800 Hz (`F0_MIN_HZ`–`F0_MAX_HZ`).

### Editor screen

- **Hold.** A placement with a `hold` draws a sustain bar along the block's foot, from the anchor to where the syllable goes silent (`soundEnd`). A notch marks the recorded hold end (`holdEnd`), which the sound can run past when the natural length is longer. The inspector has a 'Hold' row, for example '3 beats, to beat 7', '…, sounds on: the natural length is longer' or '…, cut by a hard rest'. The block tooltip says 'held (H)'. Nudge, drag, tray swap, Copy exactly and Copy rhythm keep the hold.
- **Stretch cap.** A block whose slot is longer than the engine will stretch it (`renderer.cappedFor`) is darkened from where it goes silent to its end, with a red line at the cut. Its badge, 'capped at Nx, silent after X.XX s' (X measured from the syllable's audio start, lead-in included), is listed first in the inspector warnings and the block tooltip. The cap is listed once: when the badge shows, core's own 'capped at N×, …' line is dropped (`rules.warningList`). The fit status chip gains ' · k capped' (for example 'Fitted 8/8 · 1 capped') and sets `data-capped`.
- **Melody source None.** When `project.melody.source` is null, or MIDI with no notes loaded, the melody overlay draws no notes. The melody button reads 'Melody (none)', the pitch option 'Melody (none: Chord)', and the inspector's used mode 'chord (no melody source)'. The 'next (Space)' preview uses the same target as the render (`pitchTarget` with `project`).
- **Manual offset placeholders.** The inspector's st and ¢ fields show `project.defaults.semitones` / `cents` as placeholders, which is what a placement without its own offset renders with.

## Services (`state.services`, created by `app.js`)

| Service | Module | Contract |
| --- | --- | --- |
| `store` | `src/store/projectStore.js` | ARCHITECTURE.md `ProjectStore` |
| `fit` | `src/engine/fitClient.js` | ARCHITECTURE.md `FitClient` |
| `preview` | `src/audio/preview.js` | ARCHITECTURE.md `PreviewEngine` |
| `renderer` | `src/audio/renderer.js` | See below |
| `transport` | `src/audio/transport.js` | See below |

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

All of these come from the spec. The shell routes keys to the active screen. Inputs, textareas and contenteditable elements keep their own keys.

| Key | Action |
| --- | --- |
| Space | Place next (`act('placeNext')`) |
| Shift+Space | Place next with the opposite length mode |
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
| Enter | Play / stop the visible two sections |
| Esc | Leave beat zoom |
| ← / → | Move the cursor by one step, or nudge the selected placement |
| Delete | Delete the selected placement |
| PageDown / PageUp | Next / previous section |
| Z | Toggle the whole-song zoom-out |

Mouse:

- Click a beat line to zoom to that beat. In zoom, the scroll wheel changes the subdivision and a click selects a subdivision line.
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
