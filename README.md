# Remix Maker

Remix Maker places the syllables of a spoken clip onto the beats of a song, one keypress per beat. It then renders them as a vocal line, pitched and time-fitted to the music.

It is a static web app with no backend, built for desktop Chrome. Everything runs in the browser, including song analysis (beats, sections, chords, key, tuning) and Rubber Band time-stretching and pitch-shifting compiled to WebAssembly.

**Status:** in development. All seven screens (projects, new project, grid, slices, setup, editor, mix) and the core modules are built, with unit tests and Chrome end-to-end tests. Milestone acceptance and listening checks are in progress.

## Running it

Requirements: Node 22 or newer, and Chrome.

```
npm install
npm start          # serves the app on http://localhost:8120
npm test           # unit tests (node:test)
```

The browser end-to-end scripts in `tools/e2e/` drive the installed Chrome through `playwright-core`. They need local fixture audio in `fixtures/`, which is not in the repository. `tools/build-e2e-fixtures.mjs` builds the derived fixtures from your own audio.

## Docs

- `docs/spec.md`: the product spec and milestones.
- `docs/ARCHITECTURE.md`: modules, data formats and settled decisions.
- `docs/UI.md`: the screens and their build rules.

## License

Remix Maker is licensed under the GNU General Public License, version 2 or (at your option) any later version. See `LICENSE`.

It includes vendored code, recorded in `vendor/PROVENANCE.md`:

- `vendor/rubberband-wasm`: Rubber Band Library compiled to WebAssembly (GPL-2.0).
- `vendor/midio-pixel`: audio analysis from midio-pixel (MIT).
- `vendor/songprint-fable`: DSP and tuning estimation from songprint-fable.
