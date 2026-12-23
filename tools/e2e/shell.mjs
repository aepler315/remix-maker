#!/usr/bin/env node
// e2e for the shell track: the project flow end to end in real Chrome.
//   node tools/e2e/shell.mjs            full run (real song analysis in the browser)
//   node tools/e2e/shell.mjs --quick    seeds the project from the fixture json instead
//                                       of analysing (layout iteration; not the real check)
//
// Creates a project from the fixture files through the real file inputs (the
// song and a clip's audio alone: New project is audio first, owner decision
// 2026-12-18 "Words first", so there is no transcript field), runs the
// analysis, reopens it from IndexedDB with its clip still unlabelled, opens
// Setup, Editor and Mix on that clip (no errors), goes to Clips through the
// Song tab's 'Next: Clips →', closes the labeler once the words are found and
// opens Setup, Editor and Mix again (the clip has word boxes but still no
// syllables), then reopens the labeler with L and types the words,
// checks the setup screen and confirms it, places a few events, reloads and
// reopens the project from IndexedDB (twice, to prove autosave after a
// reload), re-creates it from the same song (analysis cache hit), exports a
// zip, imports it back as a second project, and deletes the extra projects
// through the confirm dialog. Screenshots: out/e2e/shell-*.png.
// The speech model is a stub that fails to load (as in clips.mjs): the words
// come from the loudness envelope and nothing is downloaded.
// Some checks follow what the served screen files do: the first Clips visit
// finding the words (clips.js autoDetect), and Setup, the Editor and Mix
// pointing to labelling in Clips for a clip with no syllables yet. Each is
// asserted exactly as served, both ways, and the run logs which ones it saw.
import path from 'node:path';
import fs from 'node:fs';
import { openBlank, checker, ROOT, OUT } from './lib.mjs';

const PORT = Number(process.env.SHELL_PORT) || 8181;
const QUICK = process.argv.includes('--quick');
const FX = path.join(ROOT, 'fixtures');
const SONG = path.join(FX, 'hyrule_castle.flac');
const CLIP = path.join(FX, 'clip1.wav');
/** What clip1 says, one labeler box per word ("moth.er fuck.er son of a bitch"). */
const WORDS = ['mother', 'fucker', 'son', 'of', 'a', 'bitch'];
const BIG = { width: 1920, height: 1080 };
const SMALL = { width: 1366, height: 768 };

if (!fs.existsSync(SONG) || !fs.existsSync(CLIP)) {
  console.log('shell: skipped (fixtures/ missing: run npm run fixtures)');
  process.exit(0);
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

/** Whether the served file `url` matches `re` (the code the page runs, page.route copies included). */
const served = (url, re) => page.evaluate(async ([u, src]) => new RegExp(src).test(await (await fetch(u)).text()), [url, re.source]);

try {
  // What the served screens do with a clip that has no syllables yet.
  const landed = {
    autoDetect: await served('/src/ui/screens/clips.js', /\bautoDetect\(/),
    setupHint: await served('/src/ui/screens/setup.js', /label-hint/),
    trayHint: await served('/src/ui/screens/editor/tray.js', /label this clip in the Map voice tab/),
    inspectorHint: await served('/src/ui/screens/editor/inspector.js', /no words yet: label it in Clips/),
    statusHint: await served('/src/ui/screens/editor/index.js', /has no words yet: label it in the Map voice tab/),
    mixHint: await served('/src/ui/screens/mix.js', /then place syllables in the Editor/),
  };
  report.landed = landed;
  log(`served: ${JSON.stringify(landed)}`);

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
    // Audio first: a clip row is its audio alone, and the note says where the words are typed.
    const form0 = await page.evaluate(() => ({
      fields: document.querySelectorAll('.clip-row input:not([type=file]), .clip-row textarea').length,
      preview: document.querySelectorAll('.syl-preview, .syl-count').length,
      asks: /What is said|Transcript/i.test(document.querySelector('.clips-panel')?.textContent || ''),
      note: document.querySelector('.clips-panel .clips-note')?.textContent || '',
    }));
    c.eq([form0.fields, form0.preview, form0.asks], [0, 0, false], 'no transcript field or syllable preview on a clip');
    c.ok(/Map voice tab/.test(form0.note) && /finds the words/.test(form0.note), `the clips note says the words are typed in the Map voice tab once found ("${form0.note}")`);
    await page.setInputFiles('#song-input', SONG);
    await page.setInputFiles('.clip-row .file-input', CLIP);
    await page.waitForFunction(() => document.querySelector('#project-name')?.placeholder === 'Hyrule Castle', null, { timeout: 10000 });
    await page.waitForFunction(() => !document.querySelector('.create-btn').disabled && document.querySelector('.song-zone .file-title')
      && / s · /.test(document.querySelector('.clip-row .file-text .num')?.textContent || ''), null, { timeout: 15000 });
    c.eq(await page.textContent('.song-zone .file-title'), 'Hyrule Castle', 'song card shows the tag title');
    c.eq(await page.textContent('.clip-row .file-title'), 'clip1.wav', 'clip card shows the clip file');
    const hint0 = await page.textContent('.create-hint');
    c.ok(!/transcript/i.test(hint0) && !/Note:/.test(hint0), `a clip with nothing typed is not a problem ("${hint0}")`);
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
    c.eq([await page.textContent('.song-zone .file-title'), await page.textContent('.clip-row .file-title'), await page.inputValue('#project-name')], ['Hyrule Castle', 'clip1.wav', 'Hyrule remix'], 'cancel keeps the form');
    c.eq(await t.app(({ state }) => state.isOpen), false, 'cancel opens nothing');

    // Map voice opens next and would start on the words: hold its model back so the clip stays as created.
    await t.app(({ state }) => { state.services.aligner = { ready: false, info: null, load: () => new Promise(() => {}), dispose() {} }; });
    const t0 = Date.now();
    await page.click('.create-btn');
    await page.waitForFunction(() => window.__app.app.current?.running, null, { timeout: 5000 });
    await page.waitForTimeout(1500);
    await snap('shell-new-progress');
    await waitScreen('clips', 300000);
    createMs = Date.now() - t0;
    const lc = await t.app(({ app }) => app.lastCreate);
    report.create = { wallMs: createMs, ...lc };
    log(`create (real analysis): ${createMs} ms wall, ${lc.ms} ms in app, steps ${JSON.stringify(lc.steps)}, analysis ${JSON.stringify(lc.analysis)}`);
    c.eq(lc.cacheHit, false, 'first create runs the analysis');
  } else {
    // Seed the same project from the fixture json (no analysis), its clip
    // built as New project builds it: the audio alone, no words yet.
    await t.app(async ({ state, app }) => {
      const { createProject } = await import('/src/core/project.js');
      const { newClipJson } = await import('/src/ui/screens/newProject.js');
      const { monoOf } = await import('/src/ui/state.js');
      const get = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u); return r; };
      const { decodeFile } = await import('/src/audio/decode.js');
      const song = await (await get('/fixtures/hyrule_castle.song.json')).json();
      song.title = 'Hyrule Castle';
      const songBlob = await (await get('/fixtures/hyrule_castle.flac')).blob();
      const clipBlob = await (await get('/fixtures/clip1.wav')).blob();
      const clipBuffer = await decodeFile(clipBlob);
      const clip = await newClipJson({ id: 'c1', audio: 'clip1.wav', sampleRate: clipBuffer.sampleRate, mono: monoOf(clipBuffer) });
      const project = createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
      state.load({ folder: { id: 'seeded', name: 'Hyrule remix' }, files: { 'hyrule_castle.flac': songBlob, 'clip1.wav': clipBlob }, song, clips: [{ json: clip, buffer: clipBuffer }], project, songBuffer: await decodeFile(songBlob) });
      await state.saveNow();
      app.resetScreens();
      await app.show('grid');
    });
  }

  const after = await t.app(({ state }) => ({
    title: state.song.title, audio: state.song.audio, beats: state.song.beats.length, sections: state.song.sections.length,
    clips: state.clips.map((x) => ({ id: x.json.id, n: x.json.syllables.length, transcript: x.json.transcript, segs: x.json.word_segments ?? null, audio: x.json.audio })),
    folder: state.folder, files: Object.keys(state.files).sort(), dirty: state.dirty,
  }));
  report.song = { beats: after.beats, sections: after.sections, clips: after.clips };
  c.eq(after.title, 'Hyrule Castle', 'song title from the FLAC tag');
  c.eq(after.audio, 'hyrule_castle.flac', 'song.json audio names the stored file');
  c.ok(after.beats > 250, `song has a beat grid (${after.beats} beats)`);
  c.ok(after.sections >= 2, `song has sections (${after.sections})`);
  c.eq(after.clips.length, 1, 'one clip');
  // Audio first: the clip is created with no slices and no words; Clips finds them.
  c.eq([after.clips[0].n, after.clips[0].transcript], [0, ''], 'clip c1 is created with no slices and no transcript');
  c.eq(after.files, ['clip1.wav', 'hyrule_castle.flac'], 'folder audio files');
  c.eq(after.folder.name, 'Hyrule remix', 'project name');
  const stored = await t.app(({ state }) => state.services.store.list());
  c.eq(stored.length, 1, 'project stored after create');
  c.eq(stored[0]?.songTitle, 'Hyrule Castle', 'stored meta song title');
  c.eq(stored[0]?.files.sort(), ['clip1.wav', 'clip_c1.json', 'hyrule_castle.flac', 'project.json', 'song.json'], 'stored folder files');
  c.ok(await page.locator('#topbar .tab:not(:disabled)').count() === 5, 'tabs enabled with a project open');
  c.eq(await page.textContent('#topbar .project-name'), 'Hyrule remix', 'top bar shows the project name');

  // ---- the new clip, unlabelled: reopened from the store, on every screen --------------
  /** The speech model: a stub that fails to load, so the envelope finds the words (no download). */
  const stubModel = () => t.app(({ state }) => {
    state.services.aligner = { ready: false, info: null, async load() { throw new Error('model unavailable (e2e stub)'); }, dispose() {} };
  });
  await reloadApp();
  await openFromHome('Hyrule remix');
  await stubModel();
  const reopened = await t.app(({ state }) => { const j = state.clips[0]?.json; return j ? { n: j.syllables.length, transcript: j.transcript } : null; });
  c.eq(reopened, { n: 0, transcript: '' }, 'the unlabelled clip reopens from IndexedDB as it was created');
  report.unlabelled = {};
  /**
   * Setup, Editor and Mix on the clip while it has no syllables: no errors,
   * Space places nothing, and each screen says so as its served file does.
   * `when` is 'new' (as created) or 'found' (its words found in Clips, none
   * typed). The 'found' walk is the review's case: a Setup hint keyed on
   * word_segments vanished there while the Editor still said "no words yet".
   */
  async function walkUnlabelled(when) {
    const seen = {};
    for (const scr of ['setup', 'editor', 'mix']) {
      await page.click(`#topbar .tab[data-screen="${scr}"]`);
      await waitScreen(scr);
      await page.waitForTimeout(300);
      if (scr === 'setup') {
        const card = await page.evaluate(() => {
          const el = document.querySelector('.setup-screen .clip-card');
          return {
            text: el?.innerText.replace(/\s+/g, ' ').trim() ?? '',
            total: el?.querySelector('.syl-total')?.textContent ?? null,
            btn: el?.querySelector('.edit-slices')?.textContent ?? null,
            hint: el?.querySelector('.label-hint')?.textContent ?? null,
            line: el?.querySelector('.transcript-line')?.textContent ?? null,
          };
        });
        seen.setup = card.text;
        c.eq(card.total, '0 syllables', `${when}: Setup's clip card shows 0 syllables`);
        if (landed.setupHint) c.ok(card.btn === 'Label words' && /Map voice tab/.test(card.hint || ''), `${when}: Setup's clip card points to labelling in Clips (${card.text})`);
        else c.eq([card.btn, card.line], ['Edit slices', 'No transcript'], `${when}: Setup's clip card, as setup.js has no label hint yet`);
      }
      if (scr === 'editor') {
        // Nothing placed yet, so it opens in tap in, which has nothing to tap.
        c.ok(await page.locator('.tap-map').isVisible() && !(await page.locator('.tap-card').isVisible()), `${when}: tap in sends an unlabelled clip to Map voice`);
        await page.keyboard.press('Escape');
        // The status line is drawn on the next frame: blank it, press Enter, wait for this press's text.
        await page.evaluate(() => { document.activeElement?.blur(); document.querySelector('.ed-status').textContent = ''; });
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('.ed-status')?.textContent, null, { timeout: 3000 }).catch(() => {});
        c.eq(await t.app(({ state }) => state.project.events.length), 0, `${when}: Enter on an unlabelled clip places nothing`);
        const ed = await page.evaluate(() => ({
          tray: document.querySelector('.tray-clip .tray-phrases')?.textContent.trim() ?? null,
          status: document.querySelector('.ed-status')?.textContent ?? '',
          clip: [...document.querySelectorAll('.insp-facts dt')].find((d) => d.textContent === 'Clip')?.nextElementSibling?.textContent ?? null,
        }));
        seen.editor = ed;
        if (landed.trayHint) c.eq(ed.tray, 'No words yet: label this clip in the Map voice tab', `${when}: the Editor tray points to labelling in Clips`);
        else c.ok(/^No syllables yet/.test(ed.tray || ''), `${when}: the Editor tray says the clip has no syllables (${ed.tray})`);
        if (landed.statusHint) c.eq(ed.status, 'c1 has no words yet: label it in the Map voice tab', `${when}: Enter says to label the clip in Clips`);
        else c.ok(/No syllables/.test(ed.status), `${when}: Space says why nothing was placed (${ed.status})`);
        if (landed.inspectorHint) c.eq(ed.clip, 'c1 · no words yet: label it in Clips', `${when}: the inspector points to labelling in Clips`);
      }
      if (scr === 'mix') {
        // The exporter module loads on the first visit; until then the note says it is not available.
        await page.waitForFunction(() => !/not available/.test(document.querySelector('.mix-export-note')?.textContent ?? 'not available'), null, { timeout: 5000 }).catch(() => {});
        const note = (await page.textContent('.mix-export-note')) || '';
        seen.mix = note;
        if (landed.mixHint) c.ok(/c1 has no words yet: label it in the Map voice tab, then place syllables in the Editor/.test(note), `${when}: the Mix export note points to labelling in Clips (${note})`);
        else c.ok(/vocal line is silent/.test(note), `${when}: the Mix export note says the vocal line is silent (${note})`);
      }
      await snap(`shell-unlabelled-${when}-${scr}`);
    }
    report.unlabelled[when] = seen;
    log(`unlabelled clip (${when}): ${JSON.stringify(seen)}`);
    c.eq(t.errors(), [], `${when}: Setup, Editor and Mix open on an unlabelled clip with no console errors`);
  }
  await walkUnlabelled('new');

  // ---- Clips: the new clip reaches the labeler; type its words ------------------------
  await page.click('#topbar .tab[data-screen="grid"]');
  await waitScreen('grid');
  await page.click('.grid-screen .next-btn');
  await waitScreen('clips');
  // Whether clips.js finds a new clip's words on its first visit (autoDetect) or
  // waits for L: the check below asserts exactly the behaviour it has.
  const labelerNow = () => t.app(({ app }) => app.current?.debug?.labeler ?? null);
  if (landed.autoDetect) {
    await page.waitForFunction(() => window.__app.app.current?.debug?.labeler, null, { timeout: 15000 });
    report.labelerOpenedBy = 'first visit (clips.js autoDetect)';
  } else {
    await page.waitForTimeout(1500);
    c.eq(await labelerNow(), null, 'clips.js has no first-visit detect yet: the labeler waits for L');
    c.eq(await page.textContent('.clips-screen .count-chip'), '0 slices · no words', 'the chip says the new clip has no words yet');
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('l');
    await page.waitForFunction(() => window.__app.app.current?.debug?.labeler || document.querySelector('.modal'), null, { timeout: 15000 });
    c.eq(await page.locator('.modal').count(), 0, 'L on a new clip asks nothing (it is not an old clip with slices)');
    report.labelerOpenedBy = 'L (clips.js has no first-visit autoDetect yet)';
  }
  log(`labeler opened by: ${report.labelerOpenedBy}`);
  await page.waitForFunction(() => window.__app.app.current?.debug?.labeler?.focused, null, { timeout: 5000 }).catch(() => {});
  const lab0 = await t.app(({ app }) => { const d = app.current.debug; return { labeler: d.labeler, words: d.segments?.length ?? 0, source: d.words?.source ?? null }; });
  report.labeler = lab0;
  c.ok(lab0.labeler?.clipId === 'c1' && lab0.labeler.index === 0 && lab0.labeler.focused, `the new clip's labeler is open on word 1 with the box focused (${JSON.stringify(lab0.labeler)})`);
  c.ok(lab0.words >= 1, `its words were found (${lab0.words}, ${lab0.source})`);
  await snap('shell-clips-labeler');
  // Found, nothing typed: Esc keeps the words as empty boxes and the clip still
  // has no syllables, so every screen must still point to labelling in Clips.
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !window.__app.app.current?.debug?.labeler, null, { timeout: 5000 });
  const found = await t.app(({ state }) => { const j = state.clips[0].json; return { n: j.syllables.length, segs: j.word_segments?.length ?? null, typed: (j.word_segments || []).filter((s) => s.text).length }; });
  c.eq(found, { n: 0, segs: lab0.words, typed: 0 }, 'Esc keeps the found words as empty boxes, and the clip still has no syllables');
  await walkUnlabelled('found');
  await page.click('#topbar .tab[data-screen="clips"]');
  await waitScreen('clips');
  await page.waitForTimeout(500);
  if (!(await labelerNow())) { await page.evaluate(() => document.activeElement?.blur()); await page.keyboard.press('l'); }
  await page.waitForFunction(() => window.__app.app.current?.debug?.labeler?.focused || document.querySelector('.modal'), null, { timeout: 10000 });
  c.eq(await page.locator('.modal').count(), 0, 'L reopens the found words with no question');
  const lab1 = await t.app(({ app }) => { const d = app.current.debug; return { labeler: d.labeler, words: d.segments?.length ?? 0 }; });
  c.ok(lab1.labeler?.clipId === 'c1' && lab1.labeler.index === 0 && lab1.labeler.focused && lab1.words === lab0.words, `L reopens the labeler on word 1 of the same ${lab0.words} words (${JSON.stringify(lab1)})`);
  const typed = [];
  for (let i = 0; i < lab1.words; i++) {
    const w = WORDS[i % WORDS.length];
    typed.push(w);
    await page.keyboard.type(w);
    await page.keyboard.press('Enter');
  }
  await page.waitForFunction(() => !window.__app.app.current?.debug?.labeler, null, { timeout: 15000 });
  const labelled = await t.app(({ state }) => { const j = state.clips[0].json; return { n: j.syllables.length, transcript: j.transcript, segs: j.word_segments?.length ?? 0, labels: j.syllables.map((s) => s.label) }; });
  report.labelled = labelled;
  log(`labelled: ${labelled.n} slices (${labelled.labels.join(' · ')}), "${labelled.transcript}"`);
  c.eq(labelled.transcript, typed.join(' '), 'the transcript is the typed words');
  c.eq(labelled.segs, lab0.words, 'every found word is saved');
  c.ok(labelled.n >= lab0.words, `the clip has slices now (${labelled.n})`);
  if (landed.mixHint) {
    await page.click('#topbar .tab[data-screen="mix"]');
    await waitScreen('mix');
    const note = (await page.textContent('.mix-export-note')) || '';
    c.ok(/vocal line is silent/.test(note) && !/no words yet/.test(note), `once labelled, the Mix export note no longer asks for labelling (${note})`);
  }

  // ---- setup ----------------------------------------------------------------------
  await page.click('#topbar .tab[data-screen="setup"]');
  await waitScreen('setup');
  await page.waitForSelector('.setup-screen .sections-table tbody tr');
  await page.waitForFunction(() => document.querySelector('.slice-strip')?.height === Math.round(62 * devicePixelRatio), null, { timeout: 5000 }).catch(() => {});
  const setup = await page.evaluate(() => ({
    title: document.querySelector('.song-title').value,
    bpm: document.querySelector('.fact-bpm .v').textContent,
    meter: document.querySelector('.fact-meter .v').textContent,
    key: document.querySelector('.fact-key .v').dataset.key,
    keyNote: document.querySelector('.fact-key .note').textContent,
    sectionRows: document.querySelectorAll('.sections-table tbody tr').length,
    clipCards: document.querySelectorAll('.clip-card').length,
    transcript: document.querySelector('.clip-card .transcript-line').textContent,
    editBtn: document.querySelector('.clip-card .edit-slices')?.textContent ?? null,
    labelHint: !!document.querySelector('.clip-card .label-hint'),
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
  c.ok(/confidence|tie/.test(setup.keyNote), `setup shows the key confidence (${setup.keyNote})`);
  // A 0%-confidence key is a major/minor tie: the tile says so and points to the key regions.
  if ((song.key.confidence ?? 1) < 0.05) c.ok(/a tie with/.test(setup.keyNote) && /key regions/i.test(setup.keyNote), `a 0% key reads as a tie and points to the key regions (${setup.keyNote})`);
  c.eq(setup.sectionRows, song.sections, 'one row per section');
  c.eq(setup.clipCards, 1, 'one clip card');
  c.eq(setup.transcript, `“${labelled.transcript}”`, 'clip transcript (the words typed in Clips)');
  c.eq([setup.editBtn, setup.labelHint], ['Edit slices', false], 'once labelled, the clip card offers Edit slices and no label hint');
  c.ok(setup.strip && setup.strip[0] > 300 && setup.strip[1] > 40, `slice strip canvas drawn (${setup.strip})`);
  c.eq(setup.clickDisabled, !setup.hasTransport, 'click audition enabled exactly when a transport exists');
  if (!setup.hasTransport) c.ok(setup.clickHint, 'disabled click audition explains why');
  c.eq([setup.pitch, setup.length, setup.step, setup.bedSong], ['chord', 'natural', '1', true], 'project defaults: Chord, Natural, 1 beat, song bed');
  // Grid click audition through the real transport: plays the song from the
  // top with the metronome on, toggles off, and stops when setup is left.
  if (setup.hasTransport) {
    const playing = () => t.app(({ state }) => { const tr = state.services.transport; return { playing: tr.playing, metronome: !!tr._opts?.metronome, from: tr._opts?.from ?? null, solo: tr._opts?.solo ?? null }; });
    await page.click('.click-btn');
    await page.waitForFunction(() => window.__app.state.services.transport.playing, null, { timeout: 5000 });
    const on = await playing();
    c.ok(on.playing && on.metronome, `click audition plays with the metronome (${JSON.stringify(on)})`);
    c.eq(on.solo, 'song', 'click audition is soloed to the song (no placed vocals over the click)');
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
  // Everything on Setup stays editable: the key, the key regions, section
  // labels and starts (written through setSongField, with undo), and the
  // project defaults Manual offset, Fill and Formants.
  {
    const songNow = () => t.app(({ state }) => ({ key: state.song.key, regions: state.song.key_regions, sections: state.song.sections.map((x) => [x.label, x.start_beat, x.end_beat]) }));
    const before = await songNow();
    const otherScale = before.key.scale === 'minor' ? 'major' : 'minor';
    await page.selectOption('#song-key-scale', otherScale);
    let now = await songNow();
    c.eq([now.key.tonic, now.key.scale, now.key.edited], [before.key.tonic, otherScale, true], 'Setup edits the song key');
    c.ok(/set by you/.test(await page.textContent('.fact-key .note')), 'an edited key says it was set by you');
    c.ok(/Undo key/.test(await page.textContent('.setup-undo')), 'the undo button names the key edit');
    await page.click('.setup-undo');
    now = await songNow();
    c.eq(now.key, before.key, 'undo restores the analysed key');
    if (before.regions?.length) {
      const r0 = before.regions[0];
      const flip = r0.scale === 'minor' ? 'major' : 'minor';
      await page.selectOption('#region-0-scale', flip);
      now = await songNow();
      c.eq(now.regions[0].scale, flip, 'Setup edits a key region');
      c.eq(now.regions.slice(1), before.regions.slice(1), 'other key regions untouched');
      await page.click('.setup-undo');
      c.eq((await songNow()).regions, before.regions, 'undo restores the key regions');
    }
    const label = page.locator('.sections-table tr[data-section="1"] .section-label');
    await label.fill('Bridge');
    await label.press('Enter');
    await page.click('.setup-head h1');
    now = await songNow();
    c.eq(now.sections[1][0], 'Bridge', 'Setup relabels a section');
    c.eq(await page.inputValue('.sections-table tr[data-section="1"] .section-label'), 'Bridge', 'the table shows the new label');
    await page.keyboard.press('Control+z');
    now = await songNow();
    c.eq(now.sections, before.sections, 'Ctrl+Z undoes the relabel');
    // An undo snapshot goes stale when the song changes elsewhere while
    // Setup is not shown (a grid edit remaps sections): undo then refuses.
    await label.fill('Bridge');
    await label.press('Enter');
    await page.click('.setup-head h1');
    await page.click('#topbar .tab[data-screen="grid"]');
    await waitScreen('grid');
    await t.app(({ state }) => state.setSongField('sections', state.song.sections.map((x) => ({ ...x }))));
    await page.click('#topbar .tab[data-screen="setup"]');
    await waitScreen('setup');
    await page.click('.setup-undo', { timeout: 2000 }).catch(() => {});
    await page.keyboard.press('Control+z');
    now = await songNow();
    c.eq(now.sections[1][0], 'Bridge', 'a stale undo (song remapped while Setup was hidden) is refused');
    await t.app(({ state }, label) => state.setSongField('sections', state.song.sections.map((x, j) => (j === 1 ? { ...x, label } : x))), before.sections[1][0]);
    c.eq((await songNow()).sections, before.sections, 'label put back for the rest of the run');
    await label.fill('   ');
    await label.press('Enter');
    c.eq((await songNow()).sections, before.sections, 'an empty label is refused');
    if (before.sections.length > 1) {
      const bar = page.locator('.sections-table tr[data-section="1"] .section-bar');
      const was = Number(await bar.inputValue());
      await bar.fill(String(was + 1));
      await bar.press('Enter');
      await page.click('.setup-head h1');
      now = await songNow();
      c.ok(now.sections[1][1] > before.sections[1][1] && now.sections[0][2] === now.sections[1][1], `moving section 2 to bar ${was + 1} moves its start and section 1's end (${JSON.stringify(now.sections.slice(0, 2))})`);
      await page.click('.setup-undo');
      c.eq((await songNow()).sections, before.sections, 'undo restores the section start');
    }
    // A grid undo must never silently revert a Setup edit made after that
    // grid edit: the grid's undo restores its snapshot of sections and key
    // regions, so Setup's edit makes the grid history stale (cleared with a
    // warning) instead.
    {
      const keys = ['beats', 'sections', 'chords', 'melody', 'key_regions', 'grid_pins', 'bpm', 'grid_verified'];
      const snapSong = await t.app(({ state }, ks) => ({ song: Object.fromEntries(ks.map((k) => [k, state.song[k] === undefined ? null : JSON.parse(JSON.stringify(state.song[k]))])), events: JSON.parse(JSON.stringify(state.project.events)), cursor: state.project.session?.cursor ?? 0 }), keys);
      await page.click('#topbar .tab[data-screen="grid"]');
      await waitScreen('grid');
      await t.app(({ app }) => app.current.debug.selectBeat(20));
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press(']');
      await page.waitForFunction(() => window.__app.app.current.debug.undo.length > 0, null, { timeout: 5000 });
      await page.click('#topbar .tab[data-screen="setup"]');
      await waitScreen('setup');
      const lab = page.locator('.sections-table tr[data-section="1"] .section-label');
      await lab.fill('MyVerse');
      await lab.press('Tab');
      c.eq(await t.app(({ state }) => state.song.sections[1].label), 'MyVerse', 'relabelled after a grid edit');
      let regionTonic = null;
      if (before.regions?.length) {
        const r0 = before.regions[0].tonic === 'G' ? 'A' : 'G';
        await page.selectOption('#region-0-tonic', r0);
        regionTonic = r0;
      }
      await page.click('#topbar .tab[data-screen="grid"]');
      await waitScreen('grid');
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(400);
      const after = await t.app(({ state, app }) => ({ label: state.song.sections[1].label, tonic: state.song.key_regions?.[0]?.tonic ?? null, gridUndo: app.current.debug.undo }));
      c.eq(after.label, 'MyVerse', 'a grid undo of an older grid edit keeps the later Setup relabel');
      if (regionTonic) c.eq(after.tonic, regionTonic, 'and keeps the later Setup key-region edit');
      c.eq(after.gridUndo, [], 'the stale grid history is cleared instead');
      // Put the song back exactly for the rest of the run.
      await t.app(({ state }, sn) => {
        for (const [k, v] of Object.entries(sn.song)) { if (v === null) delete state.song[k]; else state.song[k] = v; }
        state.project.events = sn.events;
        if (state.project.session) state.project.session.cursor = sn.cursor;
        state.applyGridEdit({ beats: sn.song.beats }, 'test:restore');
      }, snapSong);
      await page.click('#topbar .tab[data-screen="setup"]');
      await waitScreen('setup');
      c.eq((await songNow()).sections, before.sections, 'song restored after the grid-undo check');
    }
    // Project defaults.
    const defs = () => t.app(({ state }) => ({ ...state.project.defaults }));
    c.eq(await page.locator('#default-semis').count(), 0, 'no Manual offset field unless Manual is chosen');
    await page.selectOption('#default-pitch', 'manual');
    // The default offset fields appear only when renders read them
    // (core effectiveSettings honours defaults.semitones/cents); otherwise
    // Setup says where the offset is set instead of offering a dead field.
    const honoured = await t.app(async () => {
      const { effectiveSettings } = await import('/src/core/project.js');
      const s = effectiveSettings({ defaults: { pitch_mode: 'manual', semitones: 1, cents: 1 } }, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
      return s.semitones === 1 && s.cents === 1;
    });
    let dv;
    if (honoured) {
      await page.waitForSelector('#default-semis');
      await page.fill('#default-semis', '5');
      await page.press('#default-semis', 'Enter');
      await page.fill('#default-cents', '-20');
      await page.press('#default-cents', 'Enter');
      dv = await defs();
      c.eq([dv.pitch_mode, dv.semitones, dv.cents], ['manual', 5, -20], 'Manual default offset is set in Setup');
      const eff = await t.app(async ({ state }) => {
        const { effectiveSettings } = await import('/src/core/project.js');
        const s = effectiveSettings(state.project, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
        return [s.semitones, s.cents];
      });
      c.eq(eff, [5, -20], 'the Manual default offset reaches the render settings');
    } else {
      await page.waitForSelector('#default-offset-note');
      c.eq(await page.locator('#default-semis, #default-cents').count(), 0, 'no default offset field while renders ignore defaults.semitones/cents');
      c.ok(/per placement in the Editor/.test(await page.textContent('#default-offset-note')), 'Manual says the offset is set per placement in the Editor');
      dv = await defs();
      c.eq(dv.pitch_mode, 'manual', 'Manual chosen as the default');
    }
    await page.fill('#default-fill', '50');
    await page.press('#default-fill', 'Enter');
    await page.selectOption('#default-formant', 'off');
    dv = await defs();
    c.eq([dv.fill, dv.formant_preserve], [0.5, false], 'Fill and Formants defaults are set in Setup');
    await page.setViewportSize(SMALL);
    await snap('shell-setup-edits-1366');
    await page.setViewportSize(BIG);
    // Back to the defaults the rest of the run expects.
    await page.selectOption('#default-pitch', 'chord');
    await page.fill('#default-fill', '100');
    await page.press('#default-fill', 'Enter');
    await page.selectOption('#default-formant', 'on');
    await t.app(({ state }) => state.setDefaults({ semitones: 0, cents: 0 }));
    dv = await defs();
    c.eq([dv.pitch_mode, dv.fill, dv.formant_preserve], ['chord', 1, true], 'defaults restored');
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
  c.eq([conf.pointers.c1, await page.locator('.tap-card').isVisible(), conf.cursor > 0], [0, true, true], 'confirm with nothing placed: tap in, on the first spot, from the first syllable');
  await page.keyboard.press('Escape');
  await t.app(({ state }) => state.act('setCursor', 0));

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
  const re1 = await t.app(({ state }) => ({ events: state.project.events, cursor: state.loop.cursor, title: state.song.title, beats: state.song.beats.length, clip: state.clips[0].json.syllables.length, transcript: state.clips[0].json.transcript, segs: state.clips[0].json.word_segments?.length ?? 0, songLen: state.songBuffer.length, rate: state.songBuffer.sampleRate, dirty: state.dirty }));
  c.eq(re1.events, events1, 'events intact after reload');
  c.eq(re1.cursor, 4, 'cursor restored from the session');
  c.eq([re1.title, re1.beats, re1.clip, re1.transcript, re1.segs], [after.title, after.beats, labelled.n, labelled.transcript, labelled.segs], 'song and labelled clip json intact after reload');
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

  // Confirm opens a fresh editor on sections 1-2 even after paging away.
  await page.click('#topbar .tab[data-screen="editor"]');
  await waitScreen('editor');
  await page.evaluate(() => document.activeElement?.blur());
  for (let i = 0; i < 3; i++) await page.keyboard.press('PageDown');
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
  c.eq([fresh.mode, fresh.section, fresh.cursor, fresh.replaced, fresh.destroyed], ['sections', 0, 0, true, true], `confirm after paging: fresh editor in sections mode (${JSON.stringify(fresh)})`);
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
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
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
    await page.waitForFunction(() => !document.querySelector('.create-btn').disabled && document.querySelector('.song-zone .file-title'), null, { timeout: 15000 });
    await page.fill('#project-name', 'Cache check');
    const t1 = Date.now();
    await page.click('.create-btn');
    await waitScreen('clips', 60000);
    const lc2 = await t.app(({ app }) => app.lastCreate);
    report.createCached = { wallMs: Date.now() - t1, ...lc2 };
    log(`create again (cache): ${report.createCached.wallMs} ms wall, ${lc2.ms} ms in app, steps ${JSON.stringify(lc2.steps)}`);
    c.eq(lc2.cacheHit, true, 'second create from the same song hits the analysis cache');
    c.ok(lc2.ms < 5000, `cached create is fast (${lc2.ms} ms)`);
    const same = await t.app(({ state }) => ({ beats: state.song.beats.length, clip: state.clips.map((x) => [x.json.syllables.length, x.json.transcript, x.json.word_segments ?? null]) }));
    c.eq(same.beats, after.beats, 'cached song.json has the same grid');
    c.eq(same.clip.map((x) => x.slice(0, 2)), [[0, '']], 'the cached create adds its clip with no words yet too');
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

  // ---- core-state integration (on the imported copy, deleted below) -------------------
  // Grid undo/redo: a clean halve → undo → redo → undo keeps the history; a
  // sections array replaced elsewhere (Setup) makes the next undo stale.
  {
    await page.click('#topbar .tab[data-screen="grid"]');
    await waitScreen('grid');
    await page.waitForSelector('.halve-btn');
    const dbg = () => t.app(({ app }) => ({ undo: app.current.debug.undo, redo: app.current.debug.redo }));
    const staleToasts = () => page.evaluate(() => [...document.querySelectorAll('#toasts .toast')].filter((n) => /changed elsewhere/.test(n.textContent)).length);
    const beats0 = await t.app(({ state }) => state.song.beats.length);
    await page.click('.halve-btn');
    const halved = await t.app(({ state }) => ({
      n: state.song.beats.length,
      whole: ['sections', 'chords', 'key_regions'].every((k) => (state.song[k] || []).every((o) => Number.isInteger(o.start_beat) && Number.isInteger(o.end_beat))),
      curve: state.song.tempo_curve?.length ?? 0,
    }));
    c.ok(halved.n < beats0 && halved.whole, `halve leaves every span on whole beats (${JSON.stringify(halved)})`);
    c.ok(halved.curve > 0, `halve recomputes the tempo curve (${halved.curve} bars)`);
    await page.click('.undo-btn');
    await page.click('.redo-btn');
    await page.click('.undo-btn');
    const clean = await dbg();
    c.eq([clean.undo.length, clean.redo.length, await staleToasts()], [0, 1, 0], 'grid halve → undo → redo → undo keeps the history');
    c.eq(await t.app(({ state }) => state.song.beats.length), beats0, 'the undo restored the beats');
    await page.click('.redo-btn');
    await t.app(({ state }) => state.setSongField('sections', state.song.sections.map((o) => ({ ...o }))));
    await page.click('.undo-btn');
    const stale = await dbg();
    c.eq([stale.undo.length, stale.redo.length], [0, 0], 'sections replaced elsewhere: the grid history is cleared, not replayed');
    c.ok(await staleToasts() >= 1, 'and the grid says its undo history was cleared');
  }

  // Toasts at 1366x768: at most two in full, top right under the top bar.
  {
    await page.setViewportSize(SMALL);
    await page.click('#topbar .tab[data-screen="editor"]');
    await waitScreen('editor');
    const box = await page.evaluate(async () => {
      const { toast } = await import('/src/ui/dom.js');
      for (let i = 1; i <= 5; i++) toast(`stack test ${i}`, 'info', 8000);
      await new Promise((r) => setTimeout(r, 50));
      const all = [...document.querySelectorAll('#toasts .toast')];
      const full = all.filter((n) => n.getBoundingClientRect().height > 12);
      const rects = all.map((n) => n.getBoundingClientRect()).filter((r) => r.height > 0);
      return {
        full: full.map((n) => n.textContent),
        top: Math.min(...rects.map((r) => r.top)),
        bottom: Math.max(...rects.map((r) => r.bottom)),
        right: Math.max(...rects.map((r) => r.right)),
      };
    });
    await snap('shell-toasts-1366');
    c.ok(box.full.length <= 2 && box.full.at(-1) === 'stack test 5', `at most two toasts shown in full, the newest last (${JSON.stringify(box.full)})`);
    c.ok(box.top >= 44 && box.bottom < 768 / 2 && box.right > 1366 - 40, `the toast stack sits top right under the top bar (${JSON.stringify(box)})`);
    await page.evaluate(() => document.querySelectorAll('#toasts .toast').forEach((n) => n.remove()));
    await page.setViewportSize(BIG);
  }

  // A hand-edited mix level is repaired on open and the user is told.
  {
    const id = imp.id;
    // Closed first: home alone keeps the project open (and autosaving).
    await t.app(({ app }) => app.closeProject());
    await waitScreen('home');
    await t.app(async ({ state }, pid) => {
      const store = state.services.store;
      const f = await store.load(pid);
      const pj = JSON.parse(f.files['project.json']);
      pj.mix.song_gain_db = null;
      await store.save({ id: pid, name: f.name, files: { ...f.files, 'project.json': JSON.stringify(pj) } }, { touch: false });
    }, id);
    await page.evaluate(() => document.querySelectorAll('#toasts .toast').forEach((n) => n.remove()));
    await openFromHome('Hyrule remix (2)');
    await page.waitForFunction(() => [...document.querySelectorAll('#toasts .toast')].some((n) => /mix\.song_gain_db/.test(n.textContent)), null, { timeout: 5000 }).catch(() => {});
    const seen = await page.evaluate(() => [...document.querySelectorAll('#toasts .toast')].map((n) => n.textContent));
    c.ok(seen.some((x) => /mix\.song_gain_db null is not a number of dB/.test(x)), `opening warns about the repaired mix level (${JSON.stringify(seen)})`);
    c.eq(await t.app(({ state }) => state.project.mix.song_gain_db), 0, 'the repaired level is the default');
  }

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
