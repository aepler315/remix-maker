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
| `grid` | `screens/grid.js` | Grid verification (spec "Grid verification"): click audition, plus every correction |
| `clips` | `screens/clips.js` | Slice editor for one clip at a time, with a clip picker (spec "Slice editor") |
| `setup` | `screens/setup.js` | Setup confirmation (spec "Setup confirmation") |
| `editor` | `screens/editor/index.js` | Placement editor (spec "Placement editor", "Placement loop", "Editing placements", section propagation chooser) |
| `mix` | `screens/mix.js` | Transport, levels, bed choice, MIDI melody source and alignment, export |

The top bar shows the project name, the tabs Song · Clips · Setup · Editor · Mix (disabled until a project is open), the save status, and a home button. Everything stays editable later, so any tab can be reopened.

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
- It emits `'rendered'` (entry key) on itself, as an EventTarget.
- It subscribes to `state` `plan`. It renders the visible section's entries first (`'now'`), then the rest (`'ahead'`), plus the next syllable in line ahead of time.
- Cache keys come from `fitJobKey`, so an unchanged entry never renders twice.
- Export renders at `quality: 'export'` through the same FitClient.

**Transport** plays the song and placements on one clock.

- `new Transport(state, preview, renderer)`.
- Playback: `.play({ from: sec, to: sec | null, loop: bool, solo: 'vocal' | 'song' | null, metronome: bool })`, `.stop()`, `.playing`, `.position()` (song seconds).
- `.audition(entry)`: the keypress playback. It plays the fitted buffer if one exists, otherwise the raw slice detuned.
- `.playContext(pos)`: spec `P`, playing from one bar before the cursor.
- `'tick'` events carry the position for playheads.
- Scheduling is sample-accurate: `AudioBufferSourceNode.start(when, offset)` on the `AudioContext` clock, through a lookahead scheduler. That means a 25 ms timer that schedules 150 ms ahead.

**Export** (`src/audio/exporter.js`):

- `exportMix(state, { vocalOnly, onProgress, signal })` → a WAV `Blob`. Every entry is re-rendered with `quality: 'export'`, then passed through `mixdown()` and `encodeWav` at 24-bit.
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
| H | Hold |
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
- **Warning badges.** A small amber dot sits on a block, and its tooltip lists the warnings from the plan entry. A warning never blocks anything.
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
