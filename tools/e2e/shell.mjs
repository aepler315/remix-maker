#!/usr/bin/env node
// e2e for the shell track: the project flow end to end in real Chrome.
//   node tools/e2e/shell.mjs            full run (real song analysis in the browser)
//   node tools/e2e/shell.mjs --quick    seeds the project from the fixture json instead
//                                       of analysing (layout iteration; not the real check)
//
// Creates a project from the fixture files through the real file inputs,
// runs the analysis, checks the setup screen and confirms it, places a few
// events, reloads and reopens the project from IndexedDB (twice, to prove
// autosave after a reload), re-creates it from the same song (analysis cache
// hit), exports a zip, imports it back as a second project, and deletes the
// extra projects through the confirm dialog. Screenshots: out/e2e/shell-*.png.
import path from 'node:path';
import fs from 'node:fs';
import { openBlank, checker, ROOT, OUT } from './lib.mjs';

const PORT = Number(process.env.SHELL_PORT) || 8181;
const QUICK = process.argv.includes('--quick');
const FX = path.join(ROOT, 'fixtures');
const SONG = path.join(FX, 'hyrule_castle.flac');
const CLIP = path.join(FX, 'clip1.wav');
const TRANSCRIPT = 'moth.er fuck.er son of a bitch';
const BIG = { width: 1920, height: 1080 };
const SMALL = { width: 1366, height: 768 };

if (!fs.existsSync(SONG) || !fs.existsSync(CLIP)) {
  console.error('fixtures/ missing: run npm run fixtures');
  process.exit(1);
}

const c = checker('shell');
const t = await openBlank({ port: PORT, viewport: BIG });
const { page } = t;
const report = {};
const log = (...a) => console.log(' ', ...a);

const screenName = () => page.evaluate(() => window.__app.app.currentName);
const waitScreen = (name, timeout = 30000) => page.waitForFunction((n) => window.__app.app.currentName === n, name, { timeout });
/** Waits for autosave (not a forced save) to settle: nothing dirty, status "Saved". */
async function waitSaved(timeout = 15000) {
  await page.waitForFunction(() => {
    const s = window.__app.state;
    return s.isOpen && !s.dirty && !s.saving && document.getElementById('save-status')?.textContent === 'Saved';
  }, null, { timeout });
}
async function reloadApp() {
  await page.reload();
  await page.waitForFunction(() => window.__app?.app?.currentName === 'home' && document.querySelector('.project-list'), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('.project-row, .project-list .empty'), null, { timeout: 10000 });
}
async function openFromHome(name) {
  const row = page.locator('.project-row', { has: page.locator('.project-title', { hasText: name }) }).first();
  const t0 = Date.now();
  await row.locator('.project-main').click();
  await page.waitForFunction(() => window.__app.state.isOpen && ['grid', 'clips', 'setup', 'editor', 'mix'].includes(window.__app.app.currentName)
    && !document.querySelector('.busy-overlay'), null, { timeout: 30000 });
  return Date.now() - t0;
}
async function snap(name) {
  await page.waitForTimeout(150);
  const file = await t.shot(name);
  return path.relative(ROOT, file);
}

try {
  // ---- home, empty -----------------------------------------------------------
  await page.waitForSelector('.home-screen .empty', { timeout: 10000 });
  c.eq(await screenName(), 'home', 'starts on home');
  c.ok(await page.locator('#topbar .tab:disabled').count() === 5, 'all five tabs disabled with no project');
  await snap('shell-home-empty');

  // ---- new project through the real inputs ------------------------------------
  let createMs;
  if (!QUICK) {
    await page.click('.home-screen .new-project');
    await waitScreen('new');
    await page.setInputFiles('#song-input', SONG);
    await page.setInputFiles('.clip-row .file-input', CLIP);
    await page.fill('.clip-row .transcript', TRANSCRIPT);
    await page.waitForFunction(() => document.querySelector('#project-name')?.placeholder === 'Hyrule Castle', null, { timeout: 10000 });
    c.eq(await page.textContent('.clip-row .syl-count'), '8 syllables', 'live syllable preview counts 8');
    c.eq(await page.locator('.clip-row .syl').allTextContents(), ['moth', 'er', 'fuck', 'er', 'son', 'of', 'a', 'bitch'], 'syllable preview labels');
    await page.waitForFunction(() => !document.querySelector('.create-btn').disabled && document.querySelector('.song-zone .file-title'), null, { timeout: 15000 });
    c.eq(await page.textContent('.song-zone .file-title'), 'Hyrule Castle', 'song card shows the tag title');
    await page.fill('#project-name', 'Hyrule remix');
    await snap('shell-new-filled');
    await page.setViewportSize(SMALL);
    await snap('shell-new-1366');
    await page.setViewportSize(BIG);

    // Cancel works and leaves the form intact.
    await page.click('.create-btn');
    await page.waitForFunction(() => window.__app.app.current?.running, null, { timeout: 5000 });
    await page.waitForTimeout(400);
    await page.click('.cancel-btn');
    await page.waitForFunction(() => !window.__app.app.current?.running, null, { timeout: 30000 });
    c.eq(await screenName(), 'new', 'cancel stays on the new-project screen');
    c.eq(await page.inputValue('.clip-row .transcript'), TRANSCRIPT, 'cancel keeps the form');
    c.eq(await t.app(({ state }) => state.isOpen), false, 'cancel opens nothing');

    const t0 = Date.now();
    await page.click('.create-btn');
    await page.waitForFunction(() => window.__app.app.current?.running, null, { timeout: 5000 });
    await page.waitForTimeout(1500);
    await snap('shell-new-progress');
    await waitScreen('grid', 300000);
    createMs = Date.now() - t0;
    const lc = await t.app(({ app }) => app.lastCreate);
    report.create = { wallMs: createMs, ...lc };
    log(`create (real analysis): ${createMs} ms wall, ${lc.ms} ms in app, steps ${JSON.stringify(lc.steps)}, analysis ${JSON.stringify(lc.analysis)}`);
    c.eq(lc.cacheHit, false, 'first create runs the analysis');
  } else {
    // Seed the same project from the fixture json (no analysis).
    await t.app(async ({ state, app }) => {
      const { createProject } = await import('/src/core/project.js');
      const get = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u); return r; };
      const { decodeFile } = await import('/src/audio/decode.js');
      const song = await (await get('/fixtures/hyrule_castle.song.json')).json();
      song.title = 'Hyrule Castle';
      const clip = await (await get('/fixtures/clip_c1_auto.json')).json();
      const songBlob = await (await get('/fixtures/hyrule_castle.flac')).blob();
      const clipBlob = await (await get('/fixtures/clip1.wav')).blob();
      const project = createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
      state.load({ folder: { id: 'seeded', name: 'Hyrule remix' }, files: { 'hyrule_castle.flac': songBlob, 'clip1.wav': clipBlob }, song, clips: [{ json: clip, buffer: await decodeFile(clipBlob) }], project, songBuffer: await decodeFile(songBlob) });
      await state.saveNow();
      app.resetScreens();
      await app.show('grid');
    });
  }

  const after = await t.app(({ state }) => ({
    title: state.song.title, audio: state.song.audio, beats: state.song.beats.length, sections: state.song.sections.length,
    clips: state.clips.map((x) => ({ id: x.json.id, n: x.json.syllables.length, labels: x.json.syllables.map((s) => s.label), audio: x.json.audio })),
    folder: state.folder, files: Object.keys(state.files).sort(), dirty: state.dirty,
  }));
  report.song = { beats: after.beats, sections: after.sections, clips: after.clips };
  c.eq(after.title, 'Hyrule Castle', 'song title from the FLAC tag');
  c.eq(after.audio, 'hyrule_castle.flac', 'song.json audio names the stored file');
  c.ok(after.beats > 250, `song has a beat grid (${after.beats} beats)`);
  c.ok(after.sections >= 2, `song has sections (${after.sections})`);
  c.eq(after.clips.length, 1, 'one clip');
  c.ok(after.clips[0].n >= 6 && after.clips[0].n <= 10, `clip c1 has ${after.clips[0].n} proposed slices`);
  log(`proposed slices: ${after.clips[0].labels.join(' · ')}`);
  c.eq(after.files, ['clip1.wav', 'hyrule_castle.flac'], 'folder audio files');
  c.eq(after.folder.name, 'Hyrule remix', 'project name');
  const stored = await t.app(({ state }) => state.services.store.list());
  c.eq(stored.length, 1, 'project stored after create');
  c.eq(stored[0]?.songTitle, 'Hyrule Castle', 'stored meta song title');
  c.eq(stored[0]?.files.sort(), ['clip1.wav', 'clip_c1.json', 'hyrule_castle.flac', 'project.json', 'song.json'], 'stored folder files');
  c.ok(await page.locator('#topbar .tab:not(:disabled)').count() === 5, 'tabs enabled with a project open');
  c.eq(await page.textContent('#topbar .project-name'), 'Hyrule remix', 'top bar shows the project name');

  // ---- setup ----------------------------------------------------------------------
  await page.click('#topbar .tab[data-screen="setup"]');
  await waitScreen('setup');
  await page.waitForSelector('.setup-screen .sections-table tbody tr');
  await page.waitForFunction(() => document.querySelector('.slice-strip')?.height === Math.round(62 * devicePixelRatio), null, { timeout: 5000 }).catch(() => {});
  const setup = await page.evaluate(() => ({
    title: document.querySelector('.song-title').value,
    bpm: document.querySelector('.fact-bpm .v').textContent,
    meter: document.querySelector('.fact-meter .v').textContent,
    key: document.querySelector('.fact-key .v').textContent,
    keyNote: document.querySelector('.fact-key .note').textContent,
    sectionRows: document.querySelectorAll('.sections-table tbody tr').length,
    clipCards: document.querySelectorAll('.clip-card').length,
    transcript: document.querySelector('.clip-card .transcript-line').textContent,
    strip: (() => { const cv = document.querySelector('.slice-strip'); return cv ? [cv.width, cv.height] : null; })(),
    clickDisabled: document.querySelector('.click-btn').disabled,
    clickHint: !!document.querySelector('.hint-absent'),
    hasTransport: !!window.__app.state.services.transport,
    pitch: document.querySelector('#default-pitch').value,
    length: document.querySelector('.segmented .btn.active')?.dataset.mode,
    step: document.querySelector('#default-step').value,
    bedSong: document.querySelector('input[name=bed][value=song]').checked,
  }));
  report.setup = setup;
  log(`setup: ${JSON.stringify(setup)}`);
  const song = await t.app(({ state }) => ({ bpm: state.song.bpm, key: state.song.key, sections: state.song.sections.length }));
  c.eq(setup.title, 'Hyrule Castle', 'setup shows the title');
  c.eq(setup.bpm, song.bpm.toFixed(1), 'setup shows the BPM');
  c.eq(setup.meter, '4/4', 'setup shows the time signature');
  c.eq(setup.key, `${song.key.tonic} ${song.key.scale}`, 'setup shows the key');
  c.ok(/confidence/.test(setup.keyNote), 'setup shows the key confidence');
  c.eq(setup.sectionRows, song.sections, 'one row per section');
  c.eq(setup.clipCards, 1, 'one clip card');
  c.eq(setup.transcript, `“${TRANSCRIPT}”`, 'clip transcript');
  c.ok(setup.strip && setup.strip[0] > 300 && setup.strip[1] > 40, `slice strip canvas drawn (${setup.strip})`);
  c.eq(setup.clickDisabled, !setup.hasTransport, 'click audition enabled exactly when a transport exists');
  if (!setup.hasTransport) c.ok(setup.clickHint, 'disabled click audition explains why');
  c.eq([setup.pitch, setup.length, setup.step, setup.bedSong], ['chord', 'stretch', '1', true], 'project defaults: Chord, Stretch, 1 beat, song bed');
  // Grid click audition through the real transport: plays the song from the
  // top with the metronome on, toggles off, and stops when setup is left.
  if (setup.hasTransport) {
    const playing = () => t.app(({ state }) => { const tr = state.services.transport; return { playing: tr.playing, metronome: !!tr._opts?.metronome, from: tr._opts?.from ?? null }; });
    await page.click('.click-btn');
    await page.waitForFunction(() => window.__app.state.services.transport.playing, null, { timeout: 5000 });
    const on = await playing();
    c.ok(on.playing && on.metronome, `click audition plays with the metronome (${JSON.stringify(on)})`);
    c.eq(await page.textContent('.click-btn'), '■ Stop', 'click button turns into Stop');
    await page.waitForTimeout(600);
    await page.click('.click-btn');
    c.eq((await playing()).playing, false, 'second press stops the click');
    c.eq(await page.textContent('.click-btn'), '▶ Play the grid click', 'button back to Play');
    await page.click('.click-btn');
    await page.waitForFunction(() => window.__app.state.services.transport.playing, null, { timeout: 5000 });
    await page.click('#topbar .tab[data-screen="grid"]');
    await waitScreen('grid');
    c.eq((await playing()).playing, false, 'leaving setup stops the click');
    await page.click('#topbar .tab[data-screen="setup"]');
    await waitScreen('setup');
  }
  await snap('shell-setup-1920');
  await page.setViewportSize(SMALL);
  await snap('shell-setup-1366');
  await page.setViewportSize(BIG);

  // Defaults are editable and persist into project.json.
  await page.selectOption('#default-pitch', 'keysnap');
  await page.click('.segmented .btn[data-mode="overlap"]');
  c.eq(await t.app(({ state }) => [state.project.defaults.pitch_mode, state.project.defaults.length_mode]), ['keysnap', 'overlap'], 'defaults change through the controls');
  await page.selectOption('#default-pitch', 'chord');
  await page.click('.segmented .btn[data-mode="stretch"]');

  // Move the cursor and pointer away so Confirm has something to reset.
  await t.app(({ state }) => { state.act('setCursor', 7.5); state.act('setPointer', 'c1', 3); });
  await page.click('.confirm-btn');
  await waitScreen('editor');
  const conf = await t.app(({ state }) => ({ cursor: state.loop.cursor, pointers: state.loop.state.pointers, section: state.view.section }));
  c.eq(conf, { cursor: 0, pointers: { c1: 0 }, section: 0 }, 'confirm: editor on sections 1-2, cursor on the first beat, pointer on the first syllable');

  // ---- autosave, reload, reopen ------------------------------------------------------
  await t.app(({ state }) => { state.act('placeNext'); state.act('placeNext'); state.act('repeat'); state.act('rest'); });
  await waitSaved();
  const events1 = await t.app(({ state }) => state.project.events);
  c.eq(events1.length, 4, 'four events placed');
  c.eq((await t.app(({ state }) => state.services.store.list()))[0].eventCount, 4, 'autosave stored the events');
  await snap('shell-editor-saved');

  await reloadApp();
  await snap('shell-home-after-reload');
  c.eq(await page.locator('.project-row').count(), 1, 'project listed after reload');
  const rowText = await page.textContent('.project-row');
  c.ok(/Hyrule remix/.test(rowText) && /Hyrule Castle/.test(rowText) && /1 clip/.test(rowText), `home row shows name, song, clips (${rowText.replace(/\s+/g, ' ').trim()})`);
  report.openMs = await openFromHome('Hyrule remix');
  report.openAppMs = await t.app(({ app }) => app.lastOpenMs);
  log(`reopen from IndexedDB: ${report.openMs} ms wall, ${report.openAppMs} ms in app`);
  c.eq(await screenName(), 'editor', 'reopens on the screen it was last on');
  const re1 = await t.app(({ state }) => ({ events: state.project.events, cursor: state.loop.cursor, title: state.song.title, beats: state.song.beats.length, clip: state.clips[0].json.syllables.length, songLen: state.songBuffer.length, rate: state.songBuffer.sampleRate, dirty: state.dirty }));
  c.eq(re1.events, events1, 'events intact after reload');
  c.eq(re1.cursor, 4, 'cursor restored from the session');
  c.eq([re1.title, re1.beats, re1.clip], [after.title, after.beats, after.clips[0].n], 'song and clip json intact after reload');
  c.eq(re1.rate, 44100, 'song decoded at its recorded rate');
  c.eq(re1.dirty, false, 'a reopened project is not dirty');

  // Autosave after a reload, then reload again.
  await t.app(({ state }) => { state.act('placeNext'); });
  await waitSaved();
  let events2 = await t.app(({ state }) => state.project.events);
  c.eq(events2.length, 5, 'fifth event placed after the reload');
  await reloadApp();
  await openFromHome('Hyrule remix');
  c.eq(await t.app(({ state }) => state.project.events), events2, 'events intact after the second reload');

  // The screen last shown is remembered (setup this time).
  await page.click('#topbar .tab[data-screen="setup"]');
  await waitScreen('setup');
  await page.waitForFunction(async () => {
    const { state } = window.__app;
    return (await state.services.store.meta(state.folder.id))?.lastScreen === 'setup';
  }, null, { timeout: 5000, polling: 50 });
  await reloadApp();
  await openFromHome('Hyrule remix');
  c.eq(await screenName(), 'setup', 'reopens on setup after leaving from setup');

  // ---- review regressions ----------------------------------------------------------
  // h() style objects set custom properties: each clip card carries its colour.
  const clipColor = await page.evaluate(() => {
    const card = document.querySelector('.setup-screen .clip-card, .clip-card');
    const sw = card?.querySelector('.clip-swatch');
    return { prop: card?.style.getPropertyValue('--clip-color') || '', swatch: sw ? getComputedStyle(sw).backgroundColor : null };
  });
  c.ok(clipColor.prop !== '', `clip card sets --clip-color (${clipColor.prop})`);
  c.ok(clipColor.swatch && !/rgba\(0, 0, 0, 0\)|transparent/.test(clipColor.swatch), `clip swatch is painted (${clipColor.swatch})`);

  // Ctrl+S saves from a text field (Chrome's "Save page as" must not open).
  await t.app(({ state }) => {
    state.act('setCursor', 2);
    window.__ctrlS = null;
    // Not { once }: the Control keydown comes first.
    window.addEventListener('keydown', (e) => { if (e.ctrlKey && e.key === 's') window.__ctrlS = e.defaultPrevented; });
  });
  c.eq(await t.app(({ state }) => state.dirty), true, 'dirty before Ctrl+S');
  await page.focus('.song-title');
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => !window.__app.state.dirty && !window.__app.state.saving, null, { timeout: 5000 });
  c.eq(await page.evaluate(() => window.__ctrlS), true, 'Ctrl+S in the song title input is taken by the app');
  await page.evaluate(() => document.activeElement?.blur());

  // Confirm opens a fresh editor on sections 1-2 even after zooming to the whole song.
  await page.click('#topbar .tab[data-screen="editor"]');
  await waitScreen('editor');
  await page.evaluate(() => document.activeElement?.blur());
  for (let i = 0; i < 3; i++) await page.keyboard.press('PageDown');
  await page.keyboard.press('z');
  const zoomed = await page.evaluate(() => document.querySelector('.editor-screen')?.dataset.mode);
  c.eq(zoomed, 'song', 'Z zooms the editor to the whole song');
  await page.click('#topbar .tab[data-screen="setup"]');
  await waitScreen('setup');
  const oldEditor = await page.evaluate(() => {
    const ed = window.__app.app.instances.get('editor');
    window.__oldEditor = ed;
    window.__oldEditorDestroyed = false;
    const d = ed?.destroy;
    if (typeof d !== 'function') return false;
    ed.destroy = function () { window.__oldEditorDestroyed = true; return d.apply(this, arguments); };
    return true;
  });
  c.ok(oldEditor, 'the cached editor instance has a destroy()');
  await page.click('.confirm-btn');
  await waitScreen('editor');
  const fresh = await page.evaluate(() => ({ mode: document.querySelector('.editor-screen')?.dataset.mode, section: window.__app.state.view.section, cursor: window.__app.state.loop.cursor, replaced: window.__app.app.instances.get('editor') !== window.__oldEditor, destroyed: window.__oldEditorDestroyed, label: document.querySelector('.editor-screen')?.textContent.includes('Whole song') }));
  c.eq([fresh.mode, fresh.section, fresh.cursor, fresh.replaced, fresh.destroyed], ['sections', 0, 0, true, true], `confirm after Z: fresh editor in sections mode (${JSON.stringify(fresh)})`);
  await snap('shell-editor-after-confirm');

  // Edits made inside the autosave debounce survive an immediate reload,
  // with no leave prompt. First deterministically (the store never commits,
  // so only the journal has them), then the natural race twice.
  let dialogs = 0;
  page.on('dialog', (d) => { dialogs++; d.accept().catch(() => {}); });
  for (let run = 0; run < 3; run++) {
    // On empty beats past every event, so the two placements add (not replace).
    const n0 = await page.evaluate(async (beat) => {
      const { state } = window.__app;
      state.act('setCursor', beat);
      await state.saveNow();
      return state.project.events.length;
    }, 64 + run * 8);
    await page.evaluate((hang) => {
      if (hang) window.__app.state.services.store.save = () => new Promise(() => {});
      document.activeElement?.blur();
    }, run === 0);
    await page.keyboard.press('Space');
    await page.keyboard.press('Space');
    const placed = await t.app(({ state }) => ({ events: state.project.events, dirty: state.dirty }));
    c.eq([placed.events.length, placed.dirty], [n0 + 2, true], `run ${run}: two placements, unsaved`);
    await reloadApp();
    await openFromHome('Hyrule remix');
    const got = await t.app(({ state }) => state.project.events);
    c.eq(got, placed.events, `run ${run}: both placements back after the reload`);
    await waitSaved();
    const stored = (await t.app(({ state }) => state.services.store.list())).find((m) => m.name === 'Hyrule remix');
    c.eq(stored.eventCount, n0 + 2, `run ${run}: the replayed journal reached the store`);
    c.eq(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('remix-maker:journal:')).length), 0, `run ${run}: journal dropped once saved`);
    if (await screenName() !== 'editor') { await page.click('#topbar .tab[data-screen="editor"]'); await waitScreen('editor'); }
  }
  c.eq(dialogs, 0, 'no leave prompt on reload with unsaved edits (journaled)');
  events2 = await t.app(({ state }) => state.project.events);

  // A fresh New-project form destroys the one it replaces (aborting its work).
  await page.click('#topbar .home-btn');
  await waitScreen('home');
  await page.click('.home-screen .new-project');
  await waitScreen('new');
  c.eq(await page.evaluate(() => {
    const s = window.__app.app.instances.get('new');
    window.__oldNew = s;
    window.__oldNewDestroyed = false;
    const d = s?.destroy;
    if (typeof d !== 'function') return false;
    s.destroy = function () { window.__oldNewDestroyed = true; return d.apply(this, arguments); };
    return true;
  }), true, 'the New-project screen has a destroy()');
  await page.click('#topbar .home-btn');
  await waitScreen('home');
  await page.click('.home-screen .new-project');
  await waitScreen('new');
  c.eq(await page.evaluate(() => ({ destroyed: window.__oldNewDestroyed, replaced: window.__app.app.instances.get('new') !== window.__oldNew })), { destroyed: true, replaced: true }, 'fresh New-project form destroys the old one');
  await page.click('#topbar .home-btn');
  await waitScreen('home');
  await openFromHome('Hyrule remix');

  // ---- re-create from the same song: analysis cache hit ------------------------------
  if (!QUICK) {
    await page.click('#topbar .home-btn');
    await waitScreen('home');
    await page.click('.home-screen .new-project');
    await waitScreen('new');
    await page.setInputFiles('#song-input', SONG);
    await page.setInputFiles('.clip-row .file-input', CLIP);
    await page.fill('.clip-row .transcript', TRANSCRIPT);
    await page.waitForFunction(() => !document.querySelector('.create-btn').disabled && document.querySelector('.song-zone .file-title'), null, { timeout: 15000 });
    await page.fill('#project-name', 'Cache check');
    const t1 = Date.now();
    await page.click('.create-btn');
    await waitScreen('grid', 60000);
    const lc2 = await t.app(({ app }) => app.lastCreate);
    report.createCached = { wallMs: Date.now() - t1, ...lc2 };
    log(`create again (cache): ${report.createCached.wallMs} ms wall, ${lc2.ms} ms in app, steps ${JSON.stringify(lc2.steps)}`);
    c.eq(lc2.cacheHit, true, 'second create from the same song hits the analysis cache');
    c.ok(lc2.ms < 5000, `cached create is fast (${lc2.ms} ms)`);
    const same = await t.app(({ state }) => state.song.beats.length);
    c.eq(same, after.beats, 'cached song.json has the same grid');
  }

  // ---- export zip, import it back as a second project --------------------------------
  await page.click('#topbar .home-btn');
  await waitScreen('home');
  await page.waitForSelector('.project-row');
  const row = page.locator('.project-row', { has: page.locator('.project-title', { hasText: 'Hyrule remix' }) }).first();
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), row.locator('button', { hasText: 'Export zip' }).click()]);
  // Saved under the suggested name: import names the project after the zip.
  const zipPath = path.join(OUT, download.suggestedFilename());
  await download.saveAs(zipPath);
  const zipSize = fs.statSync(zipPath).size;
  report.zipBytes = zipSize;
  c.eq(download.suggestedFilename(), 'Hyrule remix.zip', 'export file name');
  c.ok(zipSize > 20e6, `zip holds the audio (${zipSize} bytes)`);
  const before = await page.locator('.project-row').count();
  await page.setInputFiles('#import-zip-input', zipPath);
  await page.waitForFunction((n) => document.querySelectorAll('.project-row').length === n + 1, before, { timeout: 30000 });
  const names = await page.locator('.project-title').allTextContents();
  log(`projects after import: ${names.join(' | ')}`);
  c.ok(names.some((n) => n.startsWith('Hyrule remix (2)')), 'import added "Hyrule remix (2)"');
  await snap('shell-home-imported');
  await page.setViewportSize(SMALL);
  await snap('shell-home-1366');
  await page.setViewportSize(BIG);
  await openFromHome('Hyrule remix (2)');
  const imp = await t.app(({ state }) => ({ id: state.folder.id, events: state.project.events, title: state.song.title, clips: state.clips.length, beats: state.song.beats.length }));
  c.eq(imp.events, events2, 'imported project has the same events');
  c.eq([imp.title, imp.clips, imp.beats], [after.title, 1, after.beats], 'imported project has the same song and clip');

  // ---- delete through the confirm dialog ------------------------------------------------
  async function deleteProject(name) {
    await page.click('#topbar .home-btn');
    await waitScreen('home');
    const r = page.locator('.project-row', { has: page.locator('.project-title', { hasText: name }) }).first();
    const n0 = await page.locator('.project-row').count();
    await r.locator('button', { hasText: 'Delete' }).click();
    await page.waitForSelector('.modal');
    await snap('shell-delete-dialog');
    await page.click('.modal .btn.danger');
    await page.waitForFunction((n) => document.querySelectorAll('.project-row').length === n - 1, n0, { timeout: 10000 });
  }
  // Esc cancels the dialog.
  {
    await page.click('#topbar .home-btn');
    await waitScreen('home');
    await page.waitForSelector('.project-row');
    const r = page.locator('.project-row').first();
    await r.locator('button', { hasText: 'Delete' }).click();
    await page.waitForSelector('.modal');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal', { state: 'detached' });
  }
  const n0 = await page.locator('.project-row').count();
  c.eq(n0, QUICK ? 2 : 3, 'Esc on the dialog deletes nothing');
  await deleteProject('Hyrule remix (2)');
  c.eq(await t.app(({ state }) => state.isOpen), false, 'deleting the open project closes it');
  if (!QUICK) await deleteProject('Cache check');
  // No autosave brings a deleted project back.
  await page.waitForTimeout(1500);
  const left = await t.app(({ state }) => state.services.store.list());
  c.eq(left.map((m) => m.name), ['Hyrule remix'], 'only the original project is left');
  await reloadApp();
  c.eq(await page.locator('.project-title').allTextContents(), ['Hyrule remix'], 'still one project after a reload');
  c.ok(await page.locator('#topbar .tab:disabled').count() === 5, 'tabs disabled again with no project open');

  const errors = t.errors();
  c.eq(errors, [], 'no console errors');
  console.log(JSON.stringify({ report }, null, 1));
} catch (e) {
  console.error(e);
  c.ok(false, `exception: ${e.message}`);
  try { await t.shot('shell-failure'); } catch { /* browser gone */ }
} finally {
  await t.close();
}
c.done();
