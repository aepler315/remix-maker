#!/usr/bin/env node
// e2e for the Mix screen (src/ui/screens/mix.js) in real Chrome on port 8145.
//   node tools/e2e/mix.mjs
//
// What it checks (spec "Playback, mix and export", "Pitch" Melody sources):
// - fixtures/hyrule_basicpitch.mid loads through the screen's file input; the
//   busiest track is picked and the track options carry note counts and range;
// - each alignment control moves state.melodyNotes exactly as midiMelody
//   defines (track, offset as fraction / nudge / ms, beat scale presets and a
//   typed ratio, chord pick highest / lowest / loudest), bad input is refused
//   with an error and leaves the project alone, and the overlay on the
//   waveform follows every change;
// - the fit report flags a MIDI that runs past the song, or starts before it,
//   and clears once the scale lines it up; one chip per section;
// - the confidence threshold (detected source, Melody pitch mode) previews on
//   drag, commits on release and moves placements to the Chord fallback;
// - levels apply live to the preview engine; ducking stays within 0–12 dB;
// - the bed switches to a loaded file (clip1_raw.wav), back to the song, and
//   to two stems summed into one buffer (a 12 s slice of the song + clip1_raw);
// - transport: play from cursor, solo, metronome, loop section, Space, Esc;
// - vocal-only and mix WAV exports download, decode, peak at or below
//   −1 dBFS, match the peak the screen shows and share one timeline; an
//   export can be cancelled; the project zip holds every folder file;
// - keyboard: Enter on an id-less melody control keeps focus on it (a second
//   Enter nudges again, never starts playback); Enter/Space on a drop zone
//   opens its file picker; a section picked while looping moves the loop;
// - reloading a missing MIDI keeps the saved alignment; a different file
//   starts neutral and offers to restore the previous alignment;
// - screenshots at 1920×1080 and 1366×768, and no console errors.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openFixtureProject, checker, OUT, ROOT } from './lib.mjs';
import { decodeWav } from '../../src/audio/wav.js';
import { listZip, readZipSync } from '../../src/store/zip.js';

// MIX_E2E_PORT lets a second runner (a fixer) use its own port while the track's run uses 8145.
const PORT = +process.env.MIX_E2E_PORT || 8145;
const CEIL = 10 ** (-1 / 20);
const LSB24 = 2 ** -23;
const c = checker('mix e2e');
const fx = (f) => path.join(ROOT, 'fixtures', f);
const near = (a, b, tol = 1e-9) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
const report = {};

fs.mkdirSync(OUT, { recursive: true });
// A stand-in instrumental: the song's first 12 s, so the mix export stays short.
const SLICE = path.join(OUT, 'mix-bed-slice.wav');
execFileSync('ffmpeg', ['-y', '-v', 'error', '-t', '12', '-i', fx('hyrule_castle.flac'), '-c:a', 'pcm_s16le', SLICE]);

let t;
try {
  t = await openFixtureProject({ screen: 'mix', port: PORT, viewport: { width: 1920, height: 1080 } });
  const { page } = t;
  const frames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const melody = () => t.app(({ state }) => ({ ...state.project.melody }));
  const notes = () => t.app(({ state }) => (state.melodyNotes || []).map((n) => [n.start_beat, n.end_beat, n.midi]));
  const overlay = () => t.app(({ app }) => {
    const v = app.instances.get('mix').view;
    return { count: v._notes?.count ?? 0, first: v._notes ? v._notes.start[0] : null, drawn: v.stats.notesDrawn };
  });
  const waitMelody = (key, value) => page.waitForFunction(([k, v]) => {
    const m = window.__app.state.project.melody[k];
    return typeof v === 'number' ? Math.abs(m - v) < 1e-9 : m === v;
  }, [key, value], { timeout: 5000 });
  const has = async (sel) => !!(await page.$(sel));
  const sameShape = (a, b, f) => a.length === b.length && a.every((x, i) => near(x[0], f(b[i][0]), 1e-9) && near(x[1], f(b[i][1]), 1e-9) && x[2] === b[i][2]);

  // ---- the screen ------------------------------------------------------------
  const up = await t.app(({ state, app }) => ({
    screen: app.currentName,
    view: !!app.instances.get('mix')?.view,
    canvases: document.querySelectorAll('#mix-timeline canvas').length,
    transport: !!state.services.transport, fit: !!state.services.fit, preview: !!state.services.preview,
  }));
  c.eq(up.screen, 'mix', 'mix screen is shown');
  c.ok(up.view && up.canvases === 2, `timeline view with two canvases: ${JSON.stringify(up)}`);
  report.services = up;

  // ---- MIDI through the file input ---------------------------------------------
  await page.setInputFiles('#mix-midi-input', fx('hyrule_basicpitch.mid'));
  await page.waitForFunction(() => window.__app.state.midi?.parsed && window.__app.state.project.melody.source === 'midi', null, { timeout: 5000 });
  await frames();
  const loaded = await t.app(({ state }) => ({
    tracks: state.midi.parsed.tracks.length, name: state.midi.name, inFiles: !!state.files[state.midi.name],
    melody: { ...state.project.melody }, n: state.melodyNotes.length,
  }));
  c.eq(loaded.tracks, 2, 'parsed MIDI has 2 tracks');
  c.eq(loaded.melody.track, 1, 'the track with notes (index 1) is picked, not the empty conductor track');
  c.eq(loaded.melody.file, 'hyrule_basicpitch.mid', 'melody.file names the MIDI');
  c.ok(loaded.inFiles, 'the MIDI joins the project folder files');
  c.eq(loaded.n, 862, 'melodyNotes after load');
  const trackOpts = await page.$$eval('#mix-track option', (os) => os.map((o) => ({ v: o.value, text: o.textContent, disabled: o.disabled })));
  c.ok(trackOpts.length === 2 && /1605 notes/.test(trackOpts[1].text) && /D2–A6/.test(trackOpts[1].text) && /no notes/.test(trackOpts[0].text) && !trackOpts[0].disabled,
    `track options show note counts and range: ${JSON.stringify(trackOpts)}`);
  let ov = await overlay();
  c.ok(ov.count === 862 && ov.drawn > 0, `notes drawn over the waveform: ${JSON.stringify(ov)}`);
  const base = await notes(); // track 1, offset 0, scale 1, highest
  report.base = { notes: base.length, first: base[0], last: base[base.length - 1] };

  // ---- track -------------------------------------------------------------------
  await page.selectOption('#mix-track', '0');
  await waitMelody('track', 0);
  await frames();
  c.eq((await notes()).length, 0, 'track 0 (conductor) gives no notes');
  c.ok(await has('#mix-fit [data-flag="no-notes"]'), 'no-notes flag shown for the empty track');
  c.eq((await overlay()).count, 0, 'overlay empty on the empty track');
  await page.selectOption('#mix-track', '1');
  await waitMelody('track', 1);
  c.eq((await notes()).length, 862, 'back to track 1');

  // ---- length flags at 1x ------------------------------------------------------
  c.ok(await has('#mix-fit [data-flag="ends-late"]'), 'ends-late flag at 1x (MIDI ends near beat 494, song at 322)');
  const chipCount = await page.$$eval('#mix-fit .mix-sec-chip', (cs) => cs.length);
  c.eq(chipCount, 11, 'one fit chip per section');

  // ---- offset ------------------------------------------------------------------
  await page.fill('#mix-offset', '+1/2');
  await page.press('#mix-offset', 'Enter');
  await waitMelody('offset_beats', 0.5);
  await frames();
  c.ok(sameShape(await notes(), base, (x) => x + 0.5), 'offset +1/2 moves every note by exactly 0.5 beat');
  ov = await overlay();
  c.ok(near(ov.first, base[0][0] + 0.5), `overlay follows the offset: ${ov.first}`);
  c.eq(await page.$eval('#mix-offset', (e) => e.value), '+1/2', 'offset field shows the fraction');
  await page.click('[data-nudge="1"]');
  await waitMelody('offset_beats', 1.5);
  c.ok(sameShape(await notes(), base, (x) => x + 1.5), 'nudge +1 gives offset 1.5');
  await page.click('[data-nudge="-0.25"]');
  await waitMelody('offset_beats', 1.25);
  c.ok(sameShape(await notes(), base, (x) => x + 1.25), 'nudge −1/4 gives offset 1.25');
  // ±bar inside Hyrule's 3-beat pickup moves a whole 4/4 bar, and says so (M6).
  {
    const bars = await page.$$eval('#mix-melody .mix-nudge', (bs) => bs.filter((b) => /bar/.test(b.textContent)).map((b) => ({ label: b.textContent, nudge: +b.dataset.nudge, title: b.title })));
    c.ok(bars.length === 2 && bars[0].nudge === -4 && bars[1].nudge === 4 && bars.every((b) => /\(4 beats\)/.test(b.title)),
      `±bar in the pickup is a 4-beat bar: ${JSON.stringify(bars)}`);
    await page.click('#mix-melody [data-nudge="4"]');
    await waitMelody('offset_beats', 5.25);
    await page.click('#mix-melody [data-nudge="-4"]');
    await waitMelody('offset_beats', 1.25);
    c.ok(sameShape(await notes(), base, (x) => x + 1.25), '+bar then −bar returns to 1.25');
  }
  await page.fill('#mix-offset', '-1');
  await page.press('#mix-offset', 'Enter');
  await waitMelody('offset_beats', -1);
  c.ok(sameShape(await notes(), base, (x) => x - 1), 'offset −1');
  c.ok(await has('#mix-fit [data-flag="starts-before-song"]'), 'starts-before-song flag at offset −1');
  const periodMs = await t.app(({ state }) => state.grid.periodAt(0) * 1000);
  await page.fill('#mix-offset', '120ms');
  await page.press('#mix-offset', 'Enter');
  await waitMelody('offset_beats', 120 / periodMs);
  c.ok(sameShape(await notes(), base, (x) => x + 120 / periodMs), `offset 120ms = ${(120 / periodMs).toFixed(4)} beats`);
  const before = await melody();
  await page.fill('#mix-offset', 'abc');
  await page.press('#mix-offset', 'Enter');
  await frames();
  const err = await page.$eval('.mix-offset-err', (e) => e.textContent);
  c.ok(err.length > 0, `bad offset shows an error: "${err}"`);
  c.eq((await melody()).offset_beats, before.offset_beats, 'bad offset leaves the project alone');
  await page.fill('#mix-offset', '0');
  await page.press('#mix-offset', 'Enter');
  await waitMelody('offset_beats', 0);
  c.ok(sameShape(await notes(), base, (x) => x), 'offset back to 0');

  // ---- beat scale ----------------------------------------------------------------
  await page.click('#mix-scale [data-scale="2"]');
  await waitMelody('beat_scale', 2);
  c.ok(sameShape(await notes(), base, (x) => x * 2), 'scale 2x doubles every position');
  await page.click('#mix-scale [data-scale="0.5"]');
  await waitMelody('beat_scale', 0.5);
  c.ok(sameShape(await notes(), base, (x) => x * 0.5), 'scale 0.5x halves every position');
  await page.fill('#mix-ratio', '0.649');
  await page.press('#mix-ratio', 'Enter');
  await waitMelody('beat_scale', 0.649);
  await frames();
  c.ok(sameShape(await notes(), base, (x) => x * 0.649), 'typed ratio 0.649');
  c.ok(!(await has('#mix-fit [data-flag="ends-late"]')) && (await has('#mix-fit [data-flag="ok"]')), 'ends-late clears at 0.649 (494.2 x 0.649 = 320.8 of 322)');
  ov = await overlay();
  c.ok(near(ov.first, base[0][0] * 0.649), 'overlay follows the scale');
  await page.fill('#mix-ratio', 'abc');
  await page.press('#mix-ratio', 'Enter');
  await frames();
  c.eq((await melody()).beat_scale, 0.649, 'bad ratio leaves the project alone');
  await page.fill('#mix-ratio', '3/4');
  await page.press('#mix-ratio', 'Enter');
  await waitMelody('beat_scale', 0.75);
  c.ok(sameShape(await notes(), base, (x) => x * 0.75), 'typed fraction 3/4');
  const tempoRatio = await t.app(({ state }) => state.song.bpm / 120);
  c.ok(await has('#mix-tempo-apply'), 'tempo hint offered (MIDI 120 BPM vs song)');
  await page.click('#mix-tempo-apply');
  await waitMelody('beat_scale', tempoRatio);
  c.ok(sameShape(await notes(), base, (x) => x * tempoRatio), `tempo hint applies song/MIDI tempo ${tempoRatio.toFixed(4)}`);
  c.ok(!(await has('#mix-tempo-apply')), 'the hint goes once applied');

  // ---- chord pick ------------------------------------------------------------------
  const mean = (ns) => ns.reduce((s, n) => s + n[2], 0) / ns.length;
  const highest = await notes();
  await page.click('#mix-chord-pick [data-pick="lowest"]');
  await waitMelody('chord_pick', 'lowest');
  const lowest = await notes();
  await page.click('#mix-chord-pick [data-pick="loudest"]');
  await waitMelody('chord_pick', 'loudest');
  const loudest = await notes();
  report.chordPick = { highest: [highest.length, +mean(highest).toFixed(2)], lowest: [lowest.length, +mean(lowest).toFixed(2)], loudest: [loudest.length, +mean(loudest).toFixed(2)] };
  c.ok(mean(lowest) < mean(highest) - 1, `lowest pick sits lower: ${JSON.stringify(report.chordPick)}`);
  c.ok(JSON.stringify(loudest) !== JSON.stringify(highest) && JSON.stringify(loudest) !== JSON.stringify(lowest), 'loudest pick differs from both');
  await page.click('#mix-chord-pick [data-pick="highest"]');
  await waitMelody('chord_pick', 'highest');
  c.eq(await notes(), highest, 'highest again');

  // ---- keyboard on the rebuilt melody panel (review: focus fell to <body>) -----------
  {
    const playing = () => t.app(({ state }) => !!state.services.transport?.playing);
    const focused = () => page.evaluate(() => { const a = document.activeElement; return { tag: a?.tagName, nudge: a?.dataset?.nudge ?? null, pick: a?.dataset?.pick ?? null }; });
    const off0 = (await melody()).offset_beats || 0;
    await page.focus('#mix-melody [data-nudge="1"]');
    await page.keyboard.press('Enter');
    await waitMelody('offset_beats', off0 + 1);
    const f1 = await focused();
    c.ok(f1.nudge === '1', `focus stays on the +1 nudge after Enter: ${JSON.stringify(f1)}`);
    await page.keyboard.press('Enter');
    await waitMelody('offset_beats', off0 + 2);
    c.ok(!(await playing()), 'a second Enter on +1 nudges again instead of starting playback');
    await page.focus('#mix-melody [data-nudge="-1"]');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await waitMelody('offset_beats', off0);
    c.eq((await focused()).nudge, '-1', 'focus stays on −1');
    await page.click('#mix-chord-pick [data-pick="lowest"]');
    await waitMelody('chord_pick', 'lowest');
    c.eq((await focused()).pick, 'lowest', 'a clicked chord pick keeps focus');
    await page.keyboard.press('Tab');
    c.eq((await focused()).pick, 'loudest', 'Tab moves on to the next chord pick, not back to None');
    await page.click('#mix-chord-pick [data-pick="highest"]');
    await waitMelody('chord_pick', 'highest');
    await page.evaluate(() => document.activeElement?.blur());
  }

  // ---- a missing MIDI loaded again keeps its alignment (review finding 1) -------------
  {
    const m0 = await melody();
    const custom = { offset_beats: -2, beat_scale: 0.6490833, chord_pick: 'loudest' };
    await t.app(({ state }, p) => { state.setMelody(p); state.setMidi(null); }, custom);
    await frames();
    const warn = await page.$eval('#mix-melody .warn-text', (e) => e.textContent).catch(() => '');
    c.ok(/is missing/.test(warn), `the panel says the MIDI is missing: ${warn}`);
    await page.setInputFiles('#mix-midi-input', fx('hyrule_basicpitch.mid'));
    await page.waitForFunction(() => window.__app.state.midi?.parsed, null, { timeout: 5000 });
    const m1 = await melody();
    c.ok(m1.track === m0.track && m1.offset_beats === -2 && m1.beat_scale === 0.6490833 && m1.chord_pick === 'loudest' && m1.file === m0.file && m1.source === 'midi',
      `reloading the same MIDI keeps track, offset, scale and chord pick: ${JSON.stringify(m1)}`);
    await t.app(({ state }, p) => state.setMelody(p), { offset_beats: m0.offset_beats, beat_scale: m0.beat_scale, chord_pick: m0.chord_pick });
    await frames();
    c.eq(await notes(), highest, 'alignment back to where it was');
  }
  report.fit = await t.app(({ app }) => app.instances.get('mix').fitVerdicts.map((v) => `${v.label}:${v.status}:${v.coverage}:${Number.isFinite(v.match) ? v.match.toFixed(2) : '-'}`));
  const flaggedAligned = report.fit.filter((x) => !x.includes(':ok:')).length;
  c.ok(flaggedAligned <= 1, `aligned MIDI flags at most one section: ${report.fit.join(' ')}`);
  await frames();
  await t.shot('mix-1920-midi');

  // ---- threshold (detected notes, Melody mode) ---------------------------------------
  await t.app(({ state }) => {
    state.act('setCursor', 47);
    for (let i = 0; i < 16; i++) state.act('placeNext');
  });
  await page.click('#mix-use-melody');
  await page.waitForFunction(() => window.__app.state.project.defaults.pitch_mode === 'melody');
  await page.click('#mix-source [data-source="detected"]');
  await waitMelody('source', 'detected');
  const setThr = (v, commit) => page.$eval('#mix-threshold', (el, [x, cm]) => {
    el.value = String(x);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    if (cm) el.dispatchEvent(new Event('change', { bubbles: true }));
  }, [v, commit]);
  const usage = () => t.app(({ state }) => {
    let melodyN = 0, fallback = 0;
    for (const e of state.plan) { const u = e.pitch?.usedMode; if (u === 'melody') melodyN++; else if (u === 'chord-fallback') fallback++; }
    const box = document.querySelector('#mix-usage');
    return { melody: melodyN, fallback, dom: [+box.dataset.melody, +box.dataset.fallback], thr: state.project.melody.confidence_threshold };
  });
  await setThr(0, true);
  await waitMelody('confidence_threshold', 0);
  await frames(); await frames();
  const u0 = await usage();
  const ov0 = await overlay();
  await setThr(0.6, false); // a drag: preview only
  await frames();
  const ovDrag = await overlay();
  c.eq((await melody()).confidence_threshold, 0, 'dragging the threshold does not commit');
  c.ok(ovDrag.count < ov0.count, `drag previews on the overlay: ${ov0.count} -> ${ovDrag.count}`);
  await setThr(0.95, true);
  await waitMelody('confidence_threshold', 0.95);
  await frames(); await frames();
  const u95 = await usage();
  report.threshold = { at0: u0, at95: u95, overlay0: ov0.count, overlayDrag: ovDrag.count };
  c.ok(u95.fallback > u0.fallback, `a high threshold sends placements to the Chord fallback: ${u0.fallback} -> ${u95.fallback}`);
  c.ok(u0.dom[0] === u0.melody && u0.dom[1] === u0.fallback && u95.dom[1] === u95.fallback, 'the usage line shows the plan counts');
  await setThr(0.35, true);
  await waitMelody('confidence_threshold', 0.35);
  await page.click('#mix-source [data-source="midi"]');
  await waitMelody('source', 'midi');
  c.eq((await notes()).length, 862, 'MIDI source again');

  // ---- levels --------------------------------------------------------------------
  const setRange = (sel, v) => page.$eval(sel, (el, x) => { el.value = String(x); el.dispatchEvent(new Event('input', { bubbles: true })); }, v);
  const gains = () => t.app(({ state }) => ({ mix: { ...state.project.mix }, preview: state.services.preview ? { ...state.services.preview._gains } : null }));
  await setRange('#mix-song-gain-db', -6);
  await page.fill('#mix-levels .mix-level:nth-of-type(2) .mix-level-num', '4.5');
  await page.press('#mix-levels .mix-level:nth-of-type(2) .mix-level-num', 'Enter');
  await setRange('#mix-duck-db', 9);
  let g = await gains();
  c.ok(g.mix.song_gain_db === -6 && g.mix.vocal_gain_db === 4.5 && g.mix.duck_db === 9, `levels in the project: ${JSON.stringify(g.mix)}`);
  if (g.preview) c.ok(g.preview.songDb === -6 && g.preview.vocalDb === 4.5 && g.preview.duckDb === 9, `levels live in the preview engine: ${JSON.stringify(g.preview)}`);
  await page.fill('#mix-levels .mix-level:nth-of-type(3) .mix-level-num', '20');
  await page.press('#mix-levels .mix-level:nth-of-type(3) .mix-level-num', 'Enter');
  g = await gains();
  c.eq(g.mix.duck_db, 12, 'ducking clamps to 12 dB');
  await setRange('#mix-song-gain-db', 0);
  await setRange('#mix-vocal-gain-db', 0);
  await setRange('#mix-duck-db', 6);

  // ---- bed -----------------------------------------------------------------------
  await page.setInputFiles('#mix-bed-input', fx('clip1_raw.wav'));
  await page.waitForFunction(() => window.__app.state.project.mix.bed === 'file', null, { timeout: 10000 });
  await frames();
  const bed1 = await t.app(({ state, app }) => {
    const v = app.instances.get('mix').view;
    return {
      mix: { bed: state.project.mix.bed, bed_file: state.project.mix.bed_file, bed_files: state.project.mix.bed_files },
      usesBed: state.bedOrSong === state.bedBuffer, preview: state.services.preview ? state.services.preview.bed === state.bedBuffer : null,
      radio: document.querySelector('[data-bed="file"] input').checked, active: document.querySelector('#mix-bed-active').dataset.active,
      peaksLen: v.peaks?.length, bedLen: state.bedBuffer.length, warn: !!document.querySelector('.mix-bed-warn'),
      label: document.querySelector('.mix-wave-label').textContent,
    };
  });
  c.ok(bed1.mix.bed === 'file' && bed1.mix.bed_file === 'clip1_raw.wav' && bed1.usesBed, `bed is the loaded file: ${JSON.stringify(bed1.mix)}`);
  if (bed1.preview !== null) c.ok(bed1.preview, 'the preview engine plays the loaded bed');
  c.ok(bed1.radio && bed1.active === 'file', 'the bed panel shows the loaded file as active');
  c.ok(bed1.peaksLen === bed1.bedLen && /bed/.test(bed1.label), `the waveform shows the bed: ${bed1.label}`);
  c.ok(bed1.warn, 'a bed much shorter than the song is flagged');
  await page.click('[data-bed="song"] input');
  await page.waitForFunction(() => window.__app.state.project.mix.bed === 'song');
  const bed2 = await t.app(({ state }) => ({ song: state.bedOrSong === state.songBuffer, kept: !!state.bedBuffer, preview: state.services.preview ? state.services.preview.bed === state.songBuffer : null }));
  c.ok(bed2.song && bed2.kept, 'switching to the song keeps the loaded bed for later');
  if (bed2.preview !== null) c.ok(bed2.preview, 'the preview engine plays the song again');
  await page.setInputFiles('#mix-bed-input', [SLICE, fx('clip1_raw.wav')]);
  await page.waitForFunction(() => (window.__app.state.project.mix.bed_files || []).length === 2, null, { timeout: 10000 });
  const bed3 = await t.app(({ state }) => ({
    files: state.project.mix.bed_files, bed: state.project.mix.bed, ch: state.bedBuffer.numberOfChannels,
    len: state.bedBuffer.length, rate: state.bedBuffer.sampleRate, inFolder: state.project.mix.bed_files.every((f) => !!state.files[f]),
    stems: document.querySelector('.mix-bed-stems')?.textContent || '',
  }));
  c.ok(bed3.bed === 'file' && bed3.files.join() === 'mix-bed-slice.wav,clip1_raw.wav' && bed3.inFolder, `two stems summed into one bed: ${JSON.stringify(bed3)}`);
  c.ok(bed3.ch === 2 && bed3.rate === 44100 && Math.abs(bed3.len - 12 * 44100) < 64, 'the summed bed is stereo and as long as the longest stem');

  // ---- transport -------------------------------------------------------------------
  if (up.transport) {
    const tr = () => t.app(({ state, app }) => {
      const p = state.services.preview, s = p._session;
      return { playing: state.services.transport.playing, pos: state.services.transport.position(), solo: s?.solo ?? null, metronome: !!s?.beats, loop: s?.clock.loop ? [s.clock.loop.a, s.clock.loop.b] : null, playhead: app.instances.get('mix').view.playhead };
    });
    await t.app(({ state }) => state.act('setCursor', 47));
    await page.click('#mix-play-cursor');
    await page.waitForTimeout(450);
    const p1 = await tr();
    const cursorT = await t.app(({ state }) => state.grid.timeAt(47));
    c.ok(p1.playing && p1.pos > cursorT - 1 && p1.pos < cursorT + 2 && Number.isFinite(p1.playhead), `plays from the cursor with a playhead: ${JSON.stringify(p1)} (cursor at ${cursorT.toFixed(2)} s)`);
    await page.click('#mix-solo-vocal');
    await page.click('#mix-metronome');
    await page.waitForTimeout(150);
    const p2 = await tr();
    c.ok(p2.playing && p2.solo === 'vocal' && p2.metronome && p2.pos >= p1.pos - 0.3, `solo and metronome restart in place: ${JSON.stringify(p2)}`);
    await page.click('#mix-stop');
    await page.waitForTimeout(60);
    c.ok(!(await tr()).playing, 'stop');
    await page.selectOption('#mix-section', '2');
    await page.click('#mix-loop');
    await page.waitForTimeout(200);
    const sec = await t.app(({ state }) => [state.grid.timeAt(state.sections[2].start_beat), state.grid.timeAt(state.sections[2].end_beat)]);
    const p3 = await tr();
    c.ok(p3.playing && p3.loop && near(p3.loop[0], sec[0], 1e-6) && near(p3.loop[1], sec[1], 1e-6), `loop section 3: ${JSON.stringify(p3.loop)} vs ${JSON.stringify(sec)}`);
    // Picking another section while looping moves the loop with it (review finding 4).
    await page.selectOption('#mix-section', '3');
    await page.waitForTimeout(150);
    const sec4 = await t.app(({ state }) => [state.grid.timeAt(state.sections[3].start_beat), state.grid.timeAt(state.sections[3].end_beat)]);
    const p3b = await tr();
    c.ok(p3b.playing && p3b.loop && near(p3b.loop[0], sec4[0], 1e-6) && near(p3b.loop[1], sec4[1], 1e-6), `the loop follows a new section pick: ${JSON.stringify(p3b.loop)} vs ${JSON.stringify(sec4)}`);
    await page.selectOption('#mix-section', '2');
    await page.waitForTimeout(150);
    const p3c = await tr();
    c.ok(p3c.loop && near(p3c.loop[0], sec[0], 1e-6), `and back to section 3: ${JSON.stringify(p3c.loop)}`);
    // A waveform click inside the looping section moves the cursor but does not restart the loop.
    await page.waitForTimeout(400);
    const before = await tr();
    const g2 = await t.app(({ state, app }) => {
      const v = app.instances.get('mix').view;
      const s = state.sections[2];
      const r = v.dynamicCanvas.getBoundingClientRect();
      // The view follows the playhead closely: click a beat ahead of it.
      const pos = Math.min(s.end_beat - 1, Math.max(s.start_beat + 1, state.grid.posAt(state.services.transport.position()) + 1));
      const x = v.posToX(pos);
      return x > 0 && x < r.width ? { x: r.left + x, y: r.top + v.layout.wave.y + v.layout.wave.h / 2 } : null;
    });
    if (g2) {
      await page.mouse.click(g2.x, g2.y);
      await page.waitForTimeout(80);
      const after = await tr();
      c.ok(after.playing && near(after.loop?.[0], sec[0], 1e-6) && after.pos >= before.pos - 0.05,
        `a click inside the looping section keeps the loop running in place: ${before.pos.toFixed(2)} -> ${after.pos.toFixed(2)}`);
    } else c.ok(false, 'section 3 is on screen for the in-section click');
    // Back to the cursor the Space check below expects (past the 12 s stem bed and the last vocal the preview ends on its own).
    await t.app(({ state }) => state.act('setCursor', 47));
    await page.click('#mix-solo-vocal');
    await page.click('#mix-metronome');
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Escape');
    await page.waitForTimeout(60);
    c.ok(!(await tr()).playing, 'Esc stops');
    await page.keyboard.press('Space');
    await page.waitForTimeout(200);
    const p4 = await tr();
    c.ok(p4.playing && p4.solo === null && !p4.metronome && !p4.loop, `Space plays from the cursor: ${JSON.stringify(p4)}`);
    // One Stop while playing: the play button is a pressed toggle, not a second "■ Stop".
    const stops = await page.getByRole('button', { name: /Stop/ }).count();
    c.eq(stops, 1, 'exactly one Stop button while playing from the cursor');
    c.eq(await page.$eval('#mix-play-cursor', (e) => e.getAttribute('aria-pressed')), 'true', 'the cursor play button shows pressed while it plays');
    await page.keyboard.press('Space');
    await page.waitForTimeout(60);
    c.ok(!(await tr()).playing, 'Space again stops');
    await page.click('#mix-solo-song');
    await page.click('#mix-play-section');
    await page.waitForTimeout(200);
    const p5 = await tr();
    // The transport starts early enough for the first syllable's lead-in (transport.js), so allow it.
    c.ok(p5.playing && p5.solo === 'song' && !p5.loop && p5.pos >= sec[0] - 1 && p5.pos < sec[1], `Play section with the song soloed: ${JSON.stringify(p5)} in ${JSON.stringify(sec)}`);
    c.ok(await page.$eval('#mix-play-section', (e) => e.getAttribute('aria-pressed') === 'true' && e.classList.contains('active') && e.textContent === '▶ Section'),
      'the section button shows pressed (not a second Stop) while it plays');
    c.eq(await page.getByRole('button', { name: /Stop/ }).count(), 1, 'exactly one Stop button while a section plays');
    await page.click('#mix-play-section');
    await page.waitForTimeout(60);
    c.ok(!(await tr()).playing, 'the section button stops it');
    await page.click('#mix-solo-song');

    // Enter / Space on a focused drop zone opens its picker, never playback (review finding 3).
    for (const [sel, key] of [['.mix-midi-drop', 'Enter'], ['.mix-midi-drop', 'Space'], ['.mix-bed-drop', 'Enter']]) {
      await page.focus(sel);
      const chooser = page.waitForEvent('filechooser', { timeout: 2000 }).then(() => true, () => false);
      await page.keyboard.press(key);
      const opened = await chooser;
      const pl = (await tr()).playing;
      const foc = opened ? '' : await page.evaluate((s) => { const a = document.activeElement; return `; focus on ${a?.tagName}.${a?.className}, drop is focused: ${a === document.querySelector(s)}, connected: ${!!document.querySelector(s)?.isConnected}`; }, sel);
      c.ok(opened && !pl, `${key} on ${sel} opens the file picker (${opened}) without playing (${pl})${foc}`);
      if (pl) await page.click('#mix-stop');
      // Chrome drops a picker request that comes while the previous one is still settling.
      await page.waitForTimeout(150);
    }
    await page.evaluate(() => document.activeElement?.blur());
  }

  // ---- timeline clicks: the cursor, and a section chip ---------------------------------
  const geo = await t.app(({ app }) => {
    const v = app.instances.get('mix').view;
    v.showAll();
    v.drawNow({ force: true });
    const r = v.dynamicCanvas.getBoundingClientRect();
    const chip = v.chips.find((ch) => ch.index === 5);
    return { left: r.left, top: r.top, x100: v.posToX(100.3), waveY: v.layout.wave.y + v.layout.wave.h / 2, chip: chip && { x: chip.x + chip.w / 2, y: chip.y + chip.h / 2 } };
  });
  await page.mouse.click(geo.left + geo.x100, geo.top + geo.waveY);
  await frames();
  const clicked = await t.app(({ state }) => ({ cursor: state.loop.cursor, sel: document.querySelector('#mix-section').value, read: document.querySelector('.mix-cursor-read')?.textContent }));
  c.ok(clicked.cursor === 100 && clicked.sel === '3', `a click on the waveform puts the cursor on the nearest beat and picks its section: ${JSON.stringify(clicked)}`);
  if (geo.chip) {
    await page.mouse.click(geo.left + geo.chip.x, geo.top + geo.chip.y);
    await page.waitForFunction(() => !window.__app.app.instances.get('mix').view.animating, null, { timeout: 3000 });
    const z = await t.app(({ state, app }) => ({ sel: document.querySelector('#mix-section').value, range: app.instances.get('mix').view.getBeatRange(), sec: state.sections[5] }));
    c.ok(z.sel === '5' && Math.abs(z.range.p0 - z.sec.start_beat) < 1 && Math.abs(z.range.p1 - z.sec.end_beat) < 1, `a section chip selects and zooms to it: ${JSON.stringify(z)}`);
  } else c.ok(false, 'section chip 5 is laid out');
  await page.click('#mix-whole');

  // ---- export ----------------------------------------------------------------------
  const exp = await t.app(async ({ state }) => {
    await state.services.fit?.ready;
    return { fit: !!state.services.fit, module: !document.querySelector('#mix-export-zip').disabled, entries: state.plan.length };
  });
  report.export = { entries: exp.entries };
  c.ok(exp.module, 'exporter loaded');
  let downloads = 0;
  page.on('download', () => { downloads++; });
  const download = async (sel, file) => {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click(sel)]);
    const target = path.join(OUT, file);
    await dl.saveAs(target);
    return { target, name: dl.suggestedFilename() };
  };
  const wavStats = (file) => {
    const w = decodeWav(new Uint8Array(fs.readFileSync(file)));
    let peak = 0;
    for (const ch of w.channels) for (let i = 0; i < ch.length; i++) { const a = Math.abs(ch[i]); if (a > peak) peak = a; }
    const rms = (ch, a, b) => { let s = 0; for (let i = a; i < b; i++) s += ch[i] * ch[i]; return Math.sqrt(s / Math.max(1, b - a)); };
    return { w, peak, rms };
  };
  if (exp.fit) {
    const shown = () => page.$eval('#mix-export-result .mix-peak', (e) => ({ peak: +e.dataset.peak, text: e.textContent }));
    const t0 = Date.now();
    const vocal = await download('#mix-export-vocal', 'mix-export-vocal.wav');
    const vocalMs = Date.now() - t0;
    const vs = wavStats(vocal.target);
    const vShown = await shown();
    const t1 = Date.now();
    const mix = await download('#mix-export-mix', 'mix-export-mix.wav');
    const mixMs = Date.now() - t1;
    const ms = wavStats(mix.target);
    const mShown = await shown();
    const firstT = await t.app(({ state }) => ({ anchor: state.plan[0].anchorTime, start: state.plan[0].audioStart }));
    const sr = vs.w.sampleRate;
    const at = (sec) => Math.round(sec * sr); // offsetSec is 0 here: the first syllable sits at beat 47
    report.export = {
      ...report.export, vocalMs, mixMs,
      vocal: { name: vocal.name, frames: vs.w.channels[0].length, peakDb: +(20 * Math.log10(vs.peak)).toFixed(2), shown: vShown.text },
      mix: { name: mix.name, frames: ms.w.channels[0].length, peakDb: +(20 * Math.log10(ms.peak)).toFixed(2), shown: mShown.text },
    };
    c.ok(/ - vocal\.wav$/.test(vocal.name) && / - mix\.wav$/.test(mix.name), `download names: ${vocal.name}, ${mix.name}`);
    c.ok(vs.w.sampleRate === 44100 && vs.w.channels.length === 2 && ms.w.sampleRate === 44100 && ms.w.channels.length === 2, 'both WAVs are 44.1 kHz stereo');
    c.eq(vs.w.channels[0].length, ms.w.channels[0].length, 'vocal-only and mix share one timeline (same length)');
    c.ok(vs.peak <= CEIL + LSB24 && ms.peak <= CEIL + LSB24, `peaks at or below -1 dBFS: vocal ${report.export.vocal.peakDb}, mix ${report.export.mix.peakDb} dBFS`);
    c.ok(near(vShown.peak, vs.peak, 2 * LSB24) && near(mShown.peak, ms.peak, 2 * LSB24), `the screen shows the file's peak: ${vShown.peak} vs ${vs.peak}, ${mShown.peak} vs ${ms.peak}`);
    const a = at(firstT.anchor);
    const vocRms = vs.rms(vs.w.channels[0], a, a + at(0.15));
    const bedOnly = [ms.rms(ms.w.channels[0], at(1), at(3)), vs.rms(vs.w.channels[0], at(1), at(3))];
    c.ok(vocRms > 1e-3, `the vocal line sounds at the first placement (rms ${vocRms.toExponential(2)})`);
    c.ok(bedOnly[0] > 1e-3 && bedOnly[1] < 1e-6, `the mix carries the stem bed where the vocal export is silent: ${bedOnly.map((x) => x.toExponential(2)).join(' / ')}`);
    const link = await page.$eval('#mix-download', (e) => ({ download: e.getAttribute('download'), href: e.href }));
    c.ok(link.download === mix.name && link.href.startsWith('blob:'), `a "Download again" <a download> link: ${link.download}`);
    // Both WAVs stay downloadable, newest first (journey: the card used to keep only the last one).
    const cards = () => page.$$eval('#mix-export-result .mix-export-done', (es) => es.map((e) => ({ kind: e.dataset.kind, href: e.querySelector('a.mix-download')?.href || '', download: e.querySelector('a.mix-download')?.getAttribute('download') })));
    const c2 = await cards();
    c.ok(c2.length === 2 && c2[0].kind === 'mix' && c2[1].kind === 'vocal' && c2[1].download === vocal.name && c2.every((x) => x.href.startsWith('blob:')),
      `mix and vocal cards both keep a download link: ${JSON.stringify(c2)}`);
    // The card says which levels were mixed and what the master limiter did (M7).
    const mixInfo = await page.$eval('#mix-export-result .mix-export-done[data-kind=mix]', (e) => ({
      levels: e.querySelector('.mix-levels-used')?.dataset ? { ...e.querySelector('.mix-levels-used').dataset } : null,
      master: e.querySelector('.mix-master') ? { ...e.querySelector('.mix-master').dataset, text: e.querySelector('.mix-master').textContent } : null,
    }));
    const blobInfo = await t.app(({ app }) => { const b = app.instances.get('mix').lastExport.blob; return { levels: b.levels, master: b.master, warnings: b.warnings }; });
    const proj = await t.app(({ state }) => ({ ...state.project.mix }));
    c.ok(mixInfo.levels && +mixInfo.levels.duck === proj.duck_db && +mixInfo.levels.song === (proj.song_gain_db || 0) && blobInfo.levels.duck_db === proj.duck_db,
      `levels used are on the card and the blob: ${JSON.stringify(mixInfo.levels)} ${JSON.stringify(blobInfo.levels)}`);
    c.ok(mixInfo.master && Number.isFinite(+mixInfo.master.gainReductionDb) && near(+mixInfo.master.gainReductionDb, blobInfo.master.gainReductionDb, 1e-9),
      `master limiter gain reduction on the card: ${JSON.stringify(mixInfo.master)}`);
    report.export.master = blobInfo.master;

    // A level change during the export does not reach the file (M7): the levels are read at the click.
    {
      const before = await t.app(({ state }) => ({ ...state.project.mix }));
      const seq0 = await t.app(({ app }) => app.instances.get('mix').lastExport.seq);
      const dl0 = downloads;
      // Click and change the levels in one task, so the change always lands while the export renders.
      const clickedWhile = await t.app(({ state }) => {
        document.querySelector('#mix-export-mix').click();
        const busy = document.querySelector('#mix-export-mix').disabled;
        state.setMix({ duck_db: 12, song_gain_db: -6 });
        return busy;
      });
      c.ok(clickedWhile, 'the export was running when the levels changed');
      await page.waitForFunction((n) => (window.__app.app.instances.get('mix').lastExport?.seq || 0) > n, seq0, { timeout: 120000 });
      // Its download event arrives a little later; let it land before the cancel check counts downloads.
      for (let i = 0; i < 100 && downloads === dl0; i++) await page.waitForTimeout(50);
      const raced = await t.app(({ app }) => app.instances.get('mix').lastExport.blob.levels);
      c.ok(raced.duck_db === before.duck_db && raced.song_gain_db === (before.song_gain_db || 0),
        `a mid-export level change is not in the file: mixed ${JSON.stringify(raced)}, set before ${JSON.stringify(before)}`);
      await t.app(({ state }, b) => state.setMix({ duck_db: b.duck_db, song_gain_db: b.song_gain_db || 0 }), before);
    }

    // Cancel: abort before the first render returns.
    const n0 = downloads;
    await page.evaluate(() => { document.querySelector('#mix-export-mix').click(); document.querySelector('#mix-export-cancel').click(); });
    await page.waitForSelector('.mix-export-cancelled', { timeout: 30000 });
    await page.waitForTimeout(300);
    c.eq(downloads, n0, 'a cancelled export downloads nothing');
    c.ok(!(await page.$eval('#mix-export-mix', (e) => e.disabled)), 'export buttons come back after a cancel');
    fs.rmSync(vocal.target, { force: true });
    fs.rmSync(mix.target, { force: true });
  } else {
    c.ok(await page.$eval('#mix-export-mix', (e) => e.disabled), 'without the fit engine WAV export is disabled');
  }
  const zip = await download('#mix-export-zip', 'mix-export.zip');
  const bytes = new Uint8Array(fs.readFileSync(zip.target));
  const names = listZip(bytes).map((e) => e.name);
  const want = ['project.json', 'song.json', 'clip_c1.json', 'hyrule_castle.flac', 'clip1.wav', 'hyrule_basicpitch.mid', 'mix-bed-slice.wav', 'clip1_raw.wav'];
  c.ok(want.every((n) => names.includes(n)), `zip holds every folder file: ${names.join(', ')}`);
  const pj = JSON.parse(new TextDecoder().decode(readZipSync(bytes).find((e) => e.name === 'project.json').data));
  c.ok(pj.melody.source === 'midi' && pj.melody.file === 'hyrule_basicpitch.mid' && pj.melody.track === 1 && near(pj.melody.beat_scale, tempoRatio, 1e-12),
    `project.json keeps the alignment: ${JSON.stringify(pj.melody)}`);
  c.ok(pj.mix.bed === 'file' && pj.mix.bed_files?.length === 2 && pj.mix.duck_db === 6, `project.json keeps the mix: ${JSON.stringify(pj.mix)}`);
  report.zip = { name: zip.name, bytes: bytes.length, files: names.length };
  if (exp.fit) {
    const kinds = await page.$$eval('#mix-export-result .mix-export-done', (es) => es.map((e) => e.dataset.kind + (e.querySelector('a.mix-download') ? '+link' : '')));
    const newest = await page.$eval('#mix-download', (e) => e.dataset.kind);
    c.ok(kinds.join(',') === 'zip+link,mix+link,vocal+link' && newest === 'zip', `after the zip every export is still on the card, newest first: ${kinds}`);
  }
  fs.rmSync(zip.target, { force: true });

  // ---- a different MIDI starts neutral, with the old alignment one click away ----------
  {
    const m0 = await melody();
    const OTHER = path.join(OUT, 'other_song.mid');
    fs.copyFileSync(fx('hyrule_basicpitch.mid'), OTHER);
    await page.setInputFiles('#mix-midi-input', OTHER);
    await page.waitForFunction(() => window.__app.state.project.melody.file === 'other_song.mid', null, { timeout: 5000 });
    const m1 = await melody();
    c.ok(m1.offset_beats === 0 && m1.beat_scale === 1 && m1.chord_pick === 'highest', `a different file starts from neutral alignment: ${JSON.stringify(m1)}`);
    // Contract gap (state.setMidi, shell track): the replaced MIDI stays in state.files. Recorded, not asserted.
    report.orphanMidi = await t.app(({ state }) => Object.keys(state.files).filter((n) => /\.mid$/.test(n)));
    await t.shot('mix-1920-restore-toast');
    await page.click('.mix-restore-align', { timeout: 3000 });
    await waitMelody('beat_scale', m0.beat_scale);
    const m2 = await melody();
    c.ok(m2.file === 'other_song.mid' && m2.track === m0.track && m2.offset_beats === m0.offset_beats && m2.chord_pick === m0.chord_pick,
      `"restore previous alignment" brings the old one back on the new file: ${JSON.stringify(m2)}`);
    fs.rmSync(OTHER, { force: true });
  }

  // ---- tab switch and back: the view survives re-attachment ---------------------------
  await t.app(async ({ app }) => { await app.show('setup'); await app.show('mix'); });
  await frames();
  const back = await t.app(({ app }) => { const v = app.instances.get('mix').view; return { w: v.width, h: v.height, notes: v._notes?.count ?? 0 }; });
  c.ok(back.w > 1000 && back.h > 100 && back.notes === 862, `view back at full size after a tab switch: ${JSON.stringify(back)}`);

  // ---- screenshots ---------------------------------------------------------------------
  await frames();
  await t.shot('mix-1920');
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.waitForTimeout(300);
  await frames();
  const fits = await t.app(() => {
    const host = document.getElementById('screen');
    const r = document.querySelector('.mix-panels').getBoundingClientRect();
    return { scroll: host.scrollHeight - host.clientHeight, panelsBottom: Math.round(r.bottom), vh: innerHeight };
  });
  report.layout1366 = fits;
  c.ok(fits.scroll <= 0, `everything fits at 1366x768 without scrolling: ${JSON.stringify(fits)}`);
  // Older exports' compact cards keep their whole brief (peak and warning count) visible at
  // 1366: nothing clipped, and the warning count shown whenever the export had warnings.
  const compact = await t.app(({ app }) => {
    const byKind = new Map((app.instances.get('mix').exports || []).map((x) => [x.kind, x.blob.warnings?.length || 0]));
    return [...document.querySelectorAll('#mix-export-result .mix-export-done.compact')].map((e) => {
      const els = [e, ...e.querySelectorAll('*')];
      const clipped = els.filter((x) => x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).overflowX !== 'visible').map((x) => x.className);
      const brief = e.querySelector('.mix-export-brief');
      const br = brief?.getBoundingClientRect(), cr = e.getBoundingClientRect();
      return { kind: e.dataset.kind, text: brief?.textContent || '', warnings: byKind.get(e.dataset.kind) ?? -1,
        shown: e.querySelector('.mix-export-brief-warn')?.dataset.warnings || '', clipped, inside: !!br && br.right <= cr.right + 0.5 && br.width > 0 };
    });
  });
  report.compact1366 = compact;
  if (exp.fit) {
    c.ok(compact.length === 2 && compact.every((x) => x.clipped.length === 0 && x.inside && x.text.includes('peak') && x.text.includes('dBFS')),
      `compact export cards show their whole brief at 1366x768: ${JSON.stringify(compact)}`);
    c.ok(compact.every((x) => x.warnings >= 0 && (x.warnings === 0 ? x.shown === '' : x.shown === String(x.warnings) && x.text.includes(`${x.warnings} warning`))),
      `compact export cards show the warning count: ${JSON.stringify(compact.map((x) => [x.kind, x.warnings, x.shown]))}`);
  }
  await t.shot('mix-1366');
  // A misaligned MIDI at 1366: flags on the strip and the chips.
  await page.click('#mix-scale [data-scale="1"]');
  await waitMelody('beat_scale', 1);
  await frames();
  await t.shot('mix-1366-flagged');

  const errs = t.errors();
  c.ok(errs.length === 0, `no console errors: ${JSON.stringify(errs.slice(0, 5))}`);
} catch (e) {
  console.error(e);
  c.ok(false, `threw: ${e.message}`);
} finally {
  await t?.close();
  fs.rmSync(SLICE, { force: true });
  fs.writeFileSync(path.join(OUT, 'mix-report.json'), JSON.stringify(report, null, 1));
}
c.done();
