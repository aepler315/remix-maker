#!/usr/bin/env node
// e2e for the grid verification screen (src/ui/screens/grid.js) on the
// fixture project (Hyrule Castle, 323 beats, plus clip c1), port 8142
// (E2E_PORT overrides).
//
// Every correction kind runs through the real UI (buttons, keys, mouse
// clicks and drags on the timeline canvas) and is checked against the spec:
//   - index-preserving edits (shift, set downbeat, drag a beat, a tap fix that
//     keeps the count) leave every placement's position alone and move its time;
//   - halve / double and a re-indexed tap region move positions and keep times
//     (the tap region sits past beat 100, which AppState.applyGridEdit's
//     every-position identity probe must still catch; a hold inside it keeps
//     its musical end);
//   - undo restores beats, events, sections, chords, pins and bpm exactly, and
//     redo lands on the same values again, also across chains of remapping
//     edits (halve, double, a re-indexed tap, with pins and nudges between);
//   - the click audition plays with the metronome, loops a region, follows
//     the playhead and restarts after an edit; a real tap pass records taps;
//   - "Grid verified" writes song.grid_verified.
// Screenshots: out/e2e/grid-*.png at 1920×1080 and 1366×768.
//   node tools/e2e/grid.mjs [--headed]
import fs from 'node:fs';
import path from 'node:path';
import { openFixtureProject, checker, OUT } from './lib.mjs';

// E2E_PORT lets a second runner (the fixer pass) use its own port.
const PORT = +process.env.E2E_PORT || 8142;
const HEADED = process.argv.includes('--headed');
const c = checker('grid');
const report = { port: PORT, timings: {} };

const EVENTS = [
  { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' },
  { type: 'place', voice: 1, pos: 1, syllable: 'c1s2' },
  { type: 'place', voice: 1, pos: 2.5, syllable: 'c1s3' },
  { type: 'rest', voice: 1, pos: 4, hard: false },
  { type: 'place', voice: 2, pos: 5.75, syllable: 'c1s5' },
  { type: 'place', voice: 1, pos: 101, syllable: 'c1s4' },
  { type: 'place', voice: 1, pos: 157, syllable: 'c1s6' },
  { type: 'place', voice: 1, pos: 172.5, syllable: 'c1s7' },
  { type: 'place', voice: 1, pos: 200.25, syllable: 'c1s8' },
  { type: 'place', voice: 2, pos: 300, syllable: 'c1s1' },
];

/** Everything a grid edit may touch, read in the page. */
const SNAP = ({ state }) => ({
  beats: state.song.beats.map((b) => [b.t, !!b.downbeat]),
  events: state.project.events.map((e) => ({ type: e.type, voice: e.voice, pos: e.pos, syllable: e.syllable ?? null })),
  times: state.project.events.map((e) => state.grid.timeAt(e.pos)),
  sections: state.song.sections.map((s) => [s.start_beat, s.end_beat]),
  chords: state.song.chords.map((s) => [s.start_beat, s.end_beat]),
  melody: state.song.melody.map((s) => [s.start_beat, s.end_beat]),
  pins: state.song.grid_pins ?? [],
  bpm: state.song.bpm,
  cursor: state.project.session.cursor,
});

const near = (a, b, tol) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
const maxAbs = (a, b) => a.reduce((m, x, i) => Math.max(m, Math.abs(x - b[i])), 0);

let t;
try {
  t = await openFixtureProject({ screen: 'grid', events: EVENTS, port: PORT, headless: !HEADED, viewport: { width: 1920, height: 1080 } });
  const { page } = t;
  const snap = () => t.app(SNAP);
  const dbg = (fn, arg) => t.app(fn, arg);
  const frames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const settle = async () => {
    await page.waitForFunction(() => !window.__app.app.current.debug.view.animating, null, { timeout: 5000 });
    await frames();
  };
  // Panels re-render on the next frame (rafThrottle), so DOM reads wait for it.
  const ui = async (fn, arg) => { await frames(); return page.evaluate(fn, arg); };
  const shot = async (name) => {
    await page.evaluate(() => document.querySelectorAll('#toasts .toast').forEach((x) => x.remove()));
    await frames();
    await t.shot(name);
  };
  const zoomBeats = async (a, b) => { await dbg(({ app }, [p0, p1]) => app.current.debug.view.setBeatRange(p0, p1), [a, b]); await settle(); };
  const xyAt = (pos, dy = 60) => dbg(({ app }, [p, d]) => {
    const v = app.current.debug.view;
    const r = v.dynamicCanvas.getBoundingClientRect();
    return { x: r.left + v.posToX(p), y: r.top + v.layout.wave.y + d };
  }, [pos, dy]);
  const undoDepth = () => dbg(({ app }) => app.current.debug.undo.length);
  const undoAll = async () => {
    for (let k = 0; k < 40 && (await undoDepth()) > 0; k++) await page.click('.undo-btn');
  };

  await page.waitForFunction(() => window.__app.app.currentName === 'grid' && document.querySelector('.grid-screen') && window.__app.app.current.debug.view.width > 1000, null, { timeout: 20000 });
  await settle();
  const orig = await snap();
  c.eq(orig.beats.length, 323, 'fixture grid has 323 beats');

  // ---- facts -------------------------------------------------------------------------------
  {
    const f = await page.evaluate(() => ({
      bpm: document.querySelector('.fact-bpm .v')?.textContent,
      meter: document.querySelector('.fact-meter .v')?.textContent,
      beats: document.querySelector('.fact-beats .v')?.textContent,
      bars: document.querySelector('.fact-bars .v')?.textContent,
      refine: document.querySelector('.refine-text')?.textContent,
      chips: [...document.querySelectorAll('.grid-conf .chip')].map((x) => [x.textContent, x.classList.contains('warn')]),
      verified: document.querySelector('.verify-toggle input')?.checked,
      title: document.querySelector('#topbar .tab.active')?.textContent,
    }));
    report.facts = f;
    c.ok(near(parseFloat(f.bpm), 77.89, 0.05), `BPM shown from the grid (${f.bpm})`);
    c.eq(f.meter, '4/4', 'meter shown');
    c.eq(f.beats, '323', 'beat count shown');
    c.eq(f.bars, '80', 'bar count shown');
    c.ok(/\d+ of 323 beats moved to an onset \(median [\d.]+ ms\)/.test(f.refine || ''), `refinement confidence shown (${f.refine})`);
    c.ok(f.chips.some(([x, w]) => /tempo 26%/.test(x) && w), 'low tempo confidence is a warn chip');
    c.ok(f.chips.some(([x, w]) => /meter 52%/.test(x) && !w), 'meter confidence chip');
    c.ok(f.chips.some(([x]) => /grid regular/.test(x)), 'no irregular spots on the fixture grid');
    c.eq(f.verified, false, 'grid starts unverified');
    // The only source of "where the grid is uncertain": synthetic grids, since
    // the fixture is regular (screen modules need the DOM, so this runs here).
    const sp = await page.evaluate(async () => {
      const m = await import('/src/ui/screens/grid.js');
      const { BeatGrid } = await import('/src/core/grid.js');
      const reg = (n, mark) => Array.from({ length: n }, (_, i) => ({ t: 1 + i * 0.5, downbeat: mark(i) }));
      const even = reg(40, (i) => i % 4 === 0);
      const moved = even.map((b) => ({ ...b }));
      moved[10].t += 0.15;
      const odd = reg(40, (i) => (i < 11 ? i % 4 === 0 : (i - 11) % 4 === 0));
      const per = [0.5, 0.5, 0.6, 0.5];
      const uneven = [{ t: 0 }];
      for (let i = 0; i < 4; i++) uneven.push({ t: uneven[i].t + per[i] });
      return {
        med: m.medianPeriod(even), medUneven: m.medianPeriod(uneven), medOne: m.medianPeriod([{ t: 1 }]),
        regular: m.checkSpots(new BeatGrid(even), 4),
        moved: m.checkSpots(new BeatGrid(moved), 4),
        odd: m.checkSpots(new BeatGrid(odd), 4),
      };
    });
    c.ok(near(sp.med, 0.5, 1e-12) && near(sp.medUneven, 0.5, 1e-12) && Number.isNaN(sp.medOne), `medianPeriod (${sp.med}, ${sp.medUneven}, ${sp.medOne})`);
    c.eq(sp.regular, [], 'checkSpots: a regular grid has no spots');
    c.ok(sp.moved.length === 1 && sp.moved[0].kind === 'interval' && sp.moved[0].from === 9 && sp.moved[0].to === 11, `checkSpots: one misplaced beat is one merged interval spot (${JSON.stringify(sp.moved)})`);
    c.ok(sp.odd.length === 1 && sp.odd[0].kind === 'bar' && sp.odd[0].from === 8 && sp.odd[0].to === 11 && /3 beats/.test(sp.odd[0].note), `checkSpots: a 3-beat bar is reported (${JSON.stringify(sp.odd)})`);
    c.eq(f.title, 'Song', 'top-bar tab is Song');
    const st = await dbg(({ app }) => ({ ...app.current.debug.view.stats }));
    c.ok(st.beatLines + st.downbeatLines > 40 && st.waveMode !== 'none', `timeline draws the waveform and beat lines (${st.beatLines}+${st.downbeatLines})`);
  }
  await shot('grid-1920');

  // ---- shift ---------------------------------------------------------------------------------
  {
    await page.click('.nudge[data-ms="10"]');
    let s = await snap();
    c.ok(maxAbs(s.beats.map((b) => b[0]), orig.beats.map((b) => b[0]).map((x) => x + 0.010)) < 1e-9, 'shift +10 ms moves every beat by 10 ms');
    c.eq(s.events.map((e) => e.pos), orig.events.map((e) => e.pos), 'shift: placements keep their beat positions');
    c.ok(maxAbs(s.times, orig.times.map((x) => x + 0.010)) < 1e-9, 'shift: placement times move by 10 ms');
    await page.fill('.ms-input', '-25');
    await page.press('.ms-input', 'Enter');
    await page.keyboard.press('Escape'); // the shell blurs the field
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Shift+ArrowLeft');
    s = await snap();
    c.ok(maxAbs(s.beats.map((b) => b[0]), orig.beats.map((b) => b[0] - 0.024)) < 1e-9, 'field −25 ms, → +1 ms, Shift+← −10 ms: net −24 ms');
    c.eq(s.events.map((e) => e.pos), orig.events.map((e) => e.pos), 'shifts never move positions');
    const labels = await dbg(({ app }) => app.current.debug.undo);
    c.ok(labels.length >= 1 && labels.length <= 4 && labels.every((l) => /^shift /.test(l)), `shift steps on the undo stack, nudges merged (${labels.join(' | ')})`);
    await undoAll();
    s = await snap();
    c.eq(s.beats, orig.beats, 'undo restores the beats exactly');
    c.eq(s.times, orig.times, 'undo restores placement times exactly');
    for (let k = 0; k < labels.length; k++) await page.keyboard.press('Control+y');
    s = await snap();
    c.ok(maxAbs(s.beats.map((b) => b[0]), orig.beats.map((b) => b[0] - 0.024)) < 1e-9, 'redo re-applies the shifts (Ctrl+Y)');
    await undoAll();
    c.eq((await snap()).beats, orig.beats, 'undo again restores the beats');
  }

  // ---- double / halve ------------------------------------------------------------------------
  {
    const t0 = Date.now();
    await page.click('.double-btn');
    report.timings.doubleClickMs = Date.now() - t0;
    const s = await snap();
    c.eq(s.beats.length, 645, 'double tempo: 645 beats');
    c.eq(s.events.map((e) => e.pos), orig.events.map((e) => e.pos * 2), 'double: positions ×2');
    c.ok(maxAbs(s.times, orig.times) < 1e-9, `double: placement times unchanged (max ${maxAbs(s.times, orig.times)})`);
    c.eq(s.sections, orig.sections.map(([a, b]) => [a * 2, b * 2]), 'double: sections follow');
    c.ok(near(s.bpm, 2 * orig.bpm, 0.02), `double: song.json bpm follows (${s.bpm})`);
    const bpmText = await ui(() => document.querySelector('.fact-bpm .v').textContent);
    // The fact is a median of the new half-intervals; song.json bpm is a fit. They agree to 0.1%.
    c.ok(near(parseFloat(bpmText), s.bpm, s.bpm * 0.001), `double: BPM fact follows (${bpmText} vs ${s.bpm})`);
    // A placement made after the grid edit (as from the editor) must survive
    // the grid undo on its own musical moment (the inverse map's fallback).
    const added = await dbg(({ state }) => {
      state.edit('test place', (p) => { p.events.push({ type: 'place', voice: 3, pos: 60.5, syllable: 'c1s2' }); });
      return state.grid.timeAt(60.5);
    });
    await page.keyboard.press('Control+z');
    const u = await snap();
    c.eq(u.beats, orig.beats, 'undo double: beats restored');
    const kept = u.events.filter((e) => e.voice !== 3);
    c.eq(kept, orig.events, 'undo double: placements restored exactly');
    const extra = await dbg(({ state }) => { const e = state.project.events.find((x) => x.voice === 3); return e ? { pos: e.pos, t: state.grid.timeAt(e.pos) } : null; });
    c.ok(extra && near(extra.pos, 30.25, 1e-9) && near(extra.t, added, 1e-6), `a placement added after the edit keeps its moment through the undo (${JSON.stringify(extra)})`);
    await dbg(({ state }) => state.edit('test unplace', (p) => { p.events = p.events.filter((x) => x.voice !== 3); }));
    c.eq(u.sections, orig.sections, 'undo double: sections restored');
    c.eq(u.chords, orig.chords, 'undo double: chords restored');
    c.eq(u.melody, orig.melody, 'undo double: melody restored');
    c.eq(u.bpm, orig.bpm, 'undo double: bpm restored');

    await page.keyboard.press('BracketLeft');
    const hv = await snap();
    c.eq(hv.beats.length, 161, 'halve tempo: 161 beats (phase from the first downbeat at beat 3)');
    c.eq(hv.events.map((e) => e.pos), orig.events.map((e) => (e.pos - 1) / 2), 'halve: positions map (p − 1)/2');
    const onKept = orig.events.map((e, i) => (Number.isInteger(e.pos) && e.pos % 2 === 1 ? i : -1)).filter((i) => i >= 0);
    c.ok(onKept.length >= 2 && onKept.every((i) => near(hv.times[i], orig.times[i], 1e-9)), 'halve: placements on kept beats keep their exact time');
    c.ok(maxAbs(hv.times, orig.times) < 0.02, `halve: every placement time within 20 ms (max ${(maxAbs(hv.times, orig.times) * 1000).toFixed(2)} ms)`);
    c.ok(hv.beats.every((b, j) => b[0] === orig.beats[2 * j + 1][0]), 'halve: kept beats are every other beat from the downbeat phase');
    await page.keyboard.press('Control+z');
    const u2 = await snap();
    c.eq(u2.beats, orig.beats, 'undo halve: beats restored');
    c.eq(u2.events, orig.events, 'undo halve: placements restored');
    c.eq(u2.sections, orig.sections, 'undo halve: sections restored');
    await page.keyboard.press('Control+Shift+z');
    c.eq((await snap()).beats.length, 161, 'redo halve (Ctrl+Shift+Z)');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).events, orig.events, 'undo halve again');
  }

  // ---- chained remapping edits: undo/redo across several maps --------------------------------
  // Regression: after two remapping edits in a row, the second undo used to
  // say "The grid was changed elsewhere" and clear the history (the entry
  // left on the other stack still held the pre-remap span arrays).
  {
    const staleToasts = () => page.evaluate(() => [...document.querySelectorAll('#toasts .toast')].filter((n) => /changed elsewhere/.test(n.textContent)).length);
    const clearToasts = () => page.evaluate(() => document.querySelectorAll('#toasts .toast').forEach((x) => x.remove()));
    const hist = () => dbg(({ app }) => ({ undo: app.current.debug.undo.length, redo: app.current.debug.redo.length }));
    const key = (k) => page.keyboard.press(k);
    const run = async (name, steps) => {
      await clearToasts();
      await page.evaluate(() => document.activeElement?.blur());
      const seen = [await snap()];
      for (const st of steps) { await st(); seen.push(await snap()); }
      const n = steps.length;
      for (let k = n - 1; k >= 0; k--) {
        await key('Control+z');
        c.eq(await snap(), seen[k], `${name}: undo ${n - k} of ${n} restores the state before step ${k + 1}`);
      }
      c.eq(await hist(), { undo: 0, redo: n }, `${name}: every step is on the redo stack`);
      for (let k = 1; k <= n; k++) {
        await key('Control+y');
        c.eq(await snap(), seen[k], `${name}: redo ${k} of ${n} lands on the state after step ${k}`);
      }
      c.eq(await hist(), { undo: n, redo: 0 }, `${name}: every step is back on the undo stack`);
      for (let k = n - 1; k >= 0; k--) await key('Control+z');
      c.eq(await snap(), seen[0], `${name}: undone again to the start`);
      c.eq(await staleToasts(), 0, `${name}: no "changed elsewhere" warning`);
    };
    const halveStep = () => key('BracketLeft');
    const doubleStep = () => key('BracketRight');
    const pinStep = async () => { await dbg(({ app }) => app.current.debug.selectBeat(6)); await key('KeyP'); };
    const tapStep = async () => {
      await dbg(({ app, state }) => {
        app.current.debug.setRegion(state.grid.timeAt(149.5), state.grid.timeAt(170.5));
        const B = state.song.beats, per = ((B[170].t - B[150].t) / 20) * 0.88;
        app.current.debug.setTaps(Array.from({ length: 24 }, (_, k) => B[150].t + k * per));
      });
      await frames();
      await page.click('.apply-tap-btn');
    };
    await run('halve, double', [halveStep, doubleStep]);
    await run('double, halve', [doubleStep, halveStep]);
    await run('halve, pin, double', [halveStep, pinStep, doubleStep]);
    await run('double, pin, nudge, halve', [doubleStep, pinStep, () => key('Period'), halveStep]);
    await run('tap re-index, halve, double', [tapStep, halveStep, doubleStep]);
    c.eq(await snap(), orig, 'chained edits: the grid is back where it started');

    // Identity still decides staleness: sections replaced elsewhere between
    // two grid edits make the older edit's undo stale, even after the newer
    // one is undone cleanly.
    const raw = await dbg(({ state }) => JSON.parse(JSON.stringify({ song: state.song, events: state.project.events, cursor: state.project.session?.cursor ?? 0 })));
    await clearToasts();
    await halveStep();
    await dbg(({ state }) => state.setSongField('sections', state.song.sections.map((o) => ({ ...o }))));
    await doubleStep();
    await key('Control+z');
    c.eq([await hist(), await staleToasts()], [{ undo: 1, redo: 1 }, 0], 'stale guard: the newer edit still undoes cleanly');
    const mid = await snap();
    await key('Control+z');
    c.eq(await snap(), mid, 'stale guard: the older edit is not undone over a later outside change');
    c.eq(await hist(), { undo: 0, redo: 0 }, 'stale guard: the history is cleared');
    c.ok(await staleToasts() >= 1, 'stale guard: and the grid says so');
    await dbg(({ state }, r) => {
      for (const k of Object.keys(state.song)) if (!(k in r.song)) delete state.song[k];
      for (const [k, v] of Object.entries(r.song)) state.song[k] = v;
      state.project.events = r.events;
      if (state.project.session) state.project.session.cursor = r.cursor;
      state.applyGridEdit({ beats: r.song.beats, mapPos: null }, 'test:restore');
    }, raw);
    c.eq(await snap(), orig, 'stale guard: song restored for the rest of the run');
  }

  // ---- set downbeat (real click on a beat line) ---------------------------------------------
  {
    await zoomBeats(-0.5, 12.5);
    const p = await xyAt(5);
    await page.mouse.click(p.x, p.y);
    c.eq(await dbg(({ app }) => app.current.debug.selected), 5, 'clicking beat line 5 selects it');
    c.eq((await snap()).beats, orig.beats, 'a click on a beat line changes nothing');
    await page.keyboard.press('d');
    const s = await snap();
    c.ok(s.beats.every((b, i) => b[1] === ((((i - 5) % 4) + 4) % 4 === 0)), 'make downbeat: beat 5 and every 4th beat from it are downbeats');
    c.eq(s.beats.map((b) => b[0]), orig.beats.map((b) => b[0]), 'make downbeat: beat times unchanged');
    c.eq(s.events, orig.events, 'make downbeat: placements unchanged');
    await shot('grid-downbeat');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).beats, orig.beats, 'undo downbeat');
  }

  // ---- pin and drag a beat (real mouse drag) -------------------------------------------------
  {
    const p8 = await xyAt(8);
    await page.mouse.click(p8.x, p8.y);
    await page.keyboard.press('p');
    c.eq(await dbg(({ app }) => app.current.debug.pins), [8], 'P pins the selected beat');
    c.eq((await snap()).pins, [8], 'pins are stored as song.grid_pins');
    const a = await xyAt(10);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    for (let k = 1; k <= 6; k++) await page.mouse.move(a.x + 5 * k, a.y);
    const mid = await snap();
    c.eq(mid.beats, orig.beats, 'a drag in progress is only a preview (state unchanged)');
    await shot('grid-drag');
    await page.mouse.up();
    const s = await snap();
    const exp = await dbg(async ({ state }, base) => {
      const { dragBeat } = await import('/src/core/gridEdit.js');
      const B = base.map(([tt, d]) => ({ t: tt, downbeat: d }));
      const r = dragBeat(B, 10, state.song.beats[10].t, new Set([8]));
      return { beats: r.beats.map((b) => [b.t, b.downbeat]), pins: [...r.pinned].sort((x, y) => x - y) };
    }, orig.beats);
    const dt = s.beats[10][0] - orig.beats[10][0];
    report.dragMs = dt * 1000;
    c.ok(dt > 0.05 && dt < 0.4, `beat 10 moved later by the drag (${(dt * 1000).toFixed(1)} ms)`);
    c.eq(s.beats, exp.beats, 'drag: beats equal dragBeat(…, pins {8}) (neighbours re-interpolate from the pin)');
    c.ok(s.beats.slice(0, 9).every((b, i) => b[0] === orig.beats[i][0]), 'drag: beats up to the pin are untouched');
    c.eq(s.pins, [8, 10], 'drag: the dragged beat becomes pinned');
    c.eq(s.events.map((e) => e.pos), orig.events.map((e) => e.pos), 'drag: placements keep their positions');
    const moved = orig.events.map((e, i) => [e.pos, Math.abs(s.times[i] - orig.times[i])]);
    c.ok(moved.filter(([pp]) => pp <= 8).every(([, d]) => d === 0) && moved.filter(([pp]) => pp > 10 && pp < 322).every(([, d]) => d > 0), 'drag: placements past the dragged beat move in time, those before the pin do not');
    await page.keyboard.press('Control+z');
    let u = await snap();
    c.eq(u.beats, orig.beats, 'undo drag: beats restored');
    c.eq(u.pins, [8], 'undo drag: pins restored');
    await page.keyboard.press('Control+z');
    u = await snap();
    c.eq(u.pins, [], 'undo pin: no pins');
    const p6 = await xyAt(6);
    await page.keyboard.down('Control');
    await page.mouse.click(p6.x, p6.y);
    await page.keyboard.up('Control');
    c.eq((await snap()).pins, [6], 'Ctrl+click on a beat line pins it');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).pins, [], 'undo Ctrl+click pin');
    // Keys during a beat drag: a grid edit would be overwritten on release,
    // so they wait; Escape cancels the drag.
    {
      const u0 = await dbg(({ app }) => app.current.debug.undo);
      const b4 = await xyAt(4);
      await page.mouse.move(b4.x, b4.y);
      await page.mouse.down();
      for (let k = 1; k <= 6; k++) await page.mouse.move(b4.x + 8 * k, b4.y);
      await page.keyboard.press(']');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Control+z');
      const mid = await snap();
      c.eq(mid.beats, orig.beats, 'grid-editing keys are ignored while a beat is dragged');
      c.eq(await dbg(({ app }) => app.current.debug.undo), u0, 'no undo step from keys pressed mid-drag');
      await page.keyboard.press('Escape');
      const pv = await dbg(({ app, state }) => ({ view: app.current.debug.view.grid.times[4], st: state.grid.times[4] }));
      c.eq(pv.view, pv.st, 'Escape drops the drag preview');
      await page.mouse.up();
      c.eq((await snap()).beats, orig.beats, 'Escape cancels a beat drag: the release commits nothing');
      c.eq(await dbg(({ app }) => app.current.debug.undo), u0, 'a cancelled drag adds no undo step');
      c.eq((await snap()).pins, [], 'a cancelled drag pins nothing');
      // The steps below work on beat 6, selected by the Ctrl+click above.
      const p6b = await xyAt(6);
      await page.mouse.click(p6b.x, p6b.y);
    }
    // Pin the neighbours, then nudge the selected beat: only it moves.
    await page.keyboard.press('n');
    c.eq((await snap()).pins, [5, 7], 'N pins the neighbours of the selected beat');
    await page.keyboard.press('Period');
    await page.keyboard.press('Period');
    await page.keyboard.press('Shift+Period');
    const n = await snap();
    c.ok(near(n.beats[6][0] - orig.beats[6][0], 0.012, 1e-9), `. . Shift+. nudge the selected beat 12 ms later (${((n.beats[6][0] - orig.beats[6][0]) * 1000).toFixed(3)} ms)`);
    c.ok(n.beats.every((b, i) => i === 6 || b[0] === orig.beats[i][0]), 'between pinned neighbours only the nudged beat moves');
    const ul = await dbg(({ app }) => app.current.debug.undo);
    c.eq(ul.slice(-2), ['pin around beat 6', 'nudge beat 6'], 'repeated nudges of one beat are one undo step');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).beats, orig.beats, 'undo nudge');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).pins, [], 'undo pin neighbours');
  }

  // ---- fixer pass (defects routed to the grid track) -------------------------------------------
  {
    // M1: a nudge with no pins moves the selected beat only (owner's decision
    // 2026-12-18); it used to re-time the whole song.
    await zoomBeats(-0.5, 12.5);
    const p9 = await xyAt(9);
    await page.mouse.click(p9.x, p9.y);
    c.eq(await dbg(({ app }) => app.current.debug.pins), [], 'no pins before the bare nudge');
    await page.keyboard.press('Period');
    let s = await snap();
    const movedIdx = s.beats.map((b, i) => (b[0] !== orig.beats[i][0] ? i : -1)).filter((i) => i >= 0);
    c.eq(movedIdx, [9], `a 1 ms nudge with no pins moves beat 9 only (moved: ${movedIdx.length} beats)`);
    c.ok(near(s.beats[9][0] - orig.beats[9][0], 0.001, 1e-9), 'the nudged beat moved 1 ms');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).beats, orig.beats, 'undo the bare nudge');
    c.eq((await snap()).pins, [], 'undo the bare nudge: pins restored');

    // M4: a drag keeps every other beat's own offset (a smooth taper to the
    // grid ends); Alt+drag is the old straight-line re-spacing.
    const dragOnce = async (alt) => {
      const a = await xyAt(10);
      if (alt) await page.keyboard.down('Alt');
      await page.mouse.move(a.x, a.y);
      await page.mouse.down();
      for (let k = 1; k <= 6; k++) await page.mouse.move(a.x - 4 * k, a.y);
      await page.mouse.up();
      if (alt) await page.keyboard.up('Alt');
      return snap();
    };
    const expFor = (mode) => dbg(async ({ state }, [base, m]) => {
      const { dragBeat } = await import('/src/core/gridEdit.js');
      const B = base.map(([tt, d]) => ({ t: tt, downbeat: d }));
      return dragBeat(B, 10, state.song.beats[10].t, new Set(), m ? { mode: m } : undefined).beats.map((b) => [b.t, b.downbeat]);
    }, [orig.beats, mode]);
    s = await dragOnce(false);
    const d10 = s.beats[10][0] - orig.beats[10][0];
    c.ok(d10 < -0.01, `beat 10 dragged earlier (${(d10 * 1000).toFixed(1)} ms)`);
    c.eq(s.beats, await expFor(null), 'drag: beats equal the default (taper) dragBeat');
    const mv = s.beats.map((b, i) => b[0] - orig.beats[i][0]);
    c.ok(mv.every((x) => x <= 1e-12 && x >= d10 - 1e-12), 'taper drag: no beat moves further than the dragged beat, nor the other way');
    c.ok(mv[0] === 0 && mv[322] === 0, 'taper drag: the grid ends stay');
    const lin = await expFor('linear');
    c.ok(maxAbs(s.beats.map((b) => b[0]), lin.map((b) => b[0])) > 1e-4, 'the default drag is not the straight-line re-spacing');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).beats, orig.beats, 'undo taper drag');
    s = await dragOnce(true);
    c.eq(s.beats, await expFor('linear'), 'Alt+drag: beats equal dragBeat(…, { mode: "linear" })');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).beats, orig.beats, 'undo Alt+drag');
    c.eq((await snap()).pins, [], 'undo Alt+drag: pins restored');
    const help = await page.textContent('.beat-help');
    c.ok(/taper/.test(help) && /Alt\+drag/.test(help) && /one beat only/.test(help), `the Beat tool explains drag, Alt+drag and nudge (${help})`);
    c.eq(await page.textContent('.scope-select option[value="local"]'), 'up to odd bars', 'the local downbeat scope says how far it reaches');

    // M1: Enter in the ms field applies the shift and gives the keys back to the grid.
    await page.fill('.ms-input', '-25');
    await page.press('.ms-input', 'Enter');
    c.ok(await page.evaluate(() => !document.activeElement?.classList.contains('ms-input')), 'Enter leaves the ms field');
    c.ok(near((await snap()).beats[0][0] - orig.beats[0][0], -0.025, 1e-9), 'Enter shifted the grid −25 ms');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).beats, orig.beats, 'Ctrl+Z right after Enter undoes the field shift');
    c.eq(await undoDepth(), 0, 'nothing left on the grid undo stack');

    // M1: a shift right after ticking Grid verified is its own undo step.
    await page.keyboard.press('ArrowLeft');
    await page.click('.verify-toggle');
    await page.keyboard.press('ArrowLeft');
    c.eq(await undoDepth(), 2, 'the verify tick seals the shift before it (two undo steps)');
    await page.keyboard.press('Control+z');
    s = await snap();
    c.ok(near(s.beats[0][0] - orig.beats[0][0], -0.001, 1e-9), 'one Ctrl+Z after verify+shift leaves the grid at −1 ms');
    c.eq(await dbg(({ state }) => state.song.grid_verified), true, 'and the verified tick is back');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).beats, orig.beats, 'a second Ctrl+Z undoes the first shift');
    c.eq(await dbg(({ state }) => !!state.song.grid_verified), false, 'and the grid is unverified as at the start');

    // M1: chord names are drawn on the grid, and a click on one plays it.
    await zoomBeats(-0.5, 24.5);
    const cl = await dbg(({ app }) => app.current.debug.chordLabels);
    const songChords = await dbg(({ state }) => state.song.chords.filter((x) => x.start_beat < 24).map((x) => `${x.root}${x.quality === 'min' ? 'm' : ''}`));
    report.chordLabels = cl;
    c.ok(cl.length >= 3 && cl.every((x) => songChords.includes(x.name)), `chord names are drawn in the Chords lane (${cl.map((x) => x.name).join(' ')})`);
    const lane = await dbg(({ app }) => { const v = app.current.debug.view; const l = v.layout.lanes.find((x) => x.id === 'chords'); const r = v.dynamicCanvas.getBoundingClientRect(); return { y: r.top + l.y + l.h / 2, left: r.left }; });
    const cx = await dbg(({ app }) => app.current.debug.view.posToX(8.5));
    const chord85 = await dbg(({ state }) => { const x = state.song.chords.find((q) => 8.5 >= q.start_beat && 8.5 < q.end_beat); return `${x.root}${x.quality === 'min' ? 'm' : ''}`; });
    await page.mouse.click(lane.left + cx, lane.y);
    const aud = await dbg(({ app }) => app.current.debug.lastChordAudition);
    c.ok(aud && aud.name === chord85 && aud.midi.length >= 3, `a click on a chord plays it (${JSON.stringify(aud)})`);
    // The chord sounds through the preview's master bus (the master limiter), not nodes of the screen's own.
    const pvChord = await dbg(({ state }) => { const p = state.services.transport.preview.lastChordAudition; return p && { midi: p.midi, stop: typeof p.stop }; });
    report.previewChord = pvChord;
    c.ok(pvChord && pvChord.stop === 'function' && JSON.stringify(pvChord.midi) === JSON.stringify(aud.midi), `the chord plays through preview.auditionChord (${JSON.stringify(pvChord)})`);
    c.eq((await snap()).beats, orig.beats, 'a chord click changes nothing');

    // M4: halving drops pins that sit on removed beats, and says so.
    await zoomBeats(160, 180);
    const p171 = await xyAt(171);
    await page.mouse.click(p171.x, p171.y);
    await page.keyboard.press('n');
    c.eq((await snap()).pins, [170, 172], 'N pins 170 and 172');
    await page.evaluate(() => document.querySelectorAll('#toasts .toast').forEach((x) => x.remove()));
    await page.keyboard.press('BracketLeft');
    const toasts = await page.evaluate(() => [...document.querySelectorAll('#toasts .toast')].map((x) => x.textContent));
    c.ok(toasts.some((x) => /2 pins .*dropped/.test(x)), `halving warns that two pins were dropped (${toasts.join(' | ')})`);
    c.ok(toasts.some((x) => /1 placement now sits before beat 0/.test(x)), 'halving warns that the placement on beat 0 now sits before the first section');
    c.ok(await dbg(({ state }) => state.plan.some((e) => e.pos === -0.5)), 'that placement still plays (it is in the render plan)');
    // M4: halving (phase 1) keeps the sections on whole beats from beat 0.
    s = await snap();
    c.eq(s.sections[0][0], 0, `halve: section A still starts at beat 0 (${s.sections[0][0]})`);
    c.ok(s.sections.every(([a, b]) => Number.isInteger(a) && Number.isInteger(b)) && s.sections.every(([a], k) => !k || a === s.sections[k - 1][1]), `halve: sections tile on whole beats (${JSON.stringify(s.sections)})`);
    c.ok(s.chords.every(([a, b]) => Number.isInteger(a) && Number.isInteger(b) && a >= 0), 'halve: chords on whole beats');
    c.eq(s.sections[s.sections.length - 1][1], s.beats.length - 1, 'halve: sections end on the last beat');
    await page.keyboard.press('Control+z');
    s = await snap();
    c.eq([s.beats, s.sections, s.chords, s.events], [orig.beats, orig.sections, orig.chords, orig.events], 'undo halve restores beats, sections, chords and placements exactly');
    await page.keyboard.press('Control+y');
    c.eq((await snap()).sections[0][0], 0, 'redo halve: sections on whole beats again');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).pins, [], 'pins undone');
    c.eq((await snap()).beats, orig.beats, 'grid back after the halve checks');

    // journey: a next-step button.
    c.eq((await page.textContent('.next-btn'))?.trim(), 'Next: Clips →', 'the Song screen has a next-step button');
    await page.click('.next-btn');
    await page.waitForFunction(() => window.__app.app.currentName === 'clips', null, { timeout: 10000 });
    c.ok(true, 'Next goes to the Clips step');
    await page.click('#topbar .tab[data-screen="grid"]');
    await page.waitForFunction(() => window.__app.app.currentName === 'grid', null, { timeout: 10000 });
    await settle();
  }

  // ---- tap along: a re-indexed region past beat 100 ------------------------------------------
  {
    await zoomBeats(144, 178);
    const a = await xyAt(149.5), b = await xyAt(170.5);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    for (let k = 1; k <= 8; k++) await page.mouse.move(a.x + ((b.x - a.x) * k) / 8, a.y);
    await page.mouse.up();
    const reg = await dbg(({ app, state }) => ({ r: app.current.debug.region, a: state.grid.timeAt(149.5), b: state.grid.timeAt(170.5) }));
    c.ok(reg.r && near(reg.r.t0, reg.a, 0.03) && near(reg.r.t1, reg.b, 0.03), `drag across empty waveform selects a region (${JSON.stringify(reg.r)})`);
    const regionText = await ui(() => document.querySelector('.region-info').textContent);
    c.ok(/beats 150–170 \(21 beats/.test(regionText), `region readout (${regionText})`);
    // Taps 12% faster than the grid from beat 150 (one per beat, by hand).
    const taps = await dbg(({ state }) => {
      const B = state.song.beats;
      const per = ((B[170].t - B[150].t) / 20) * 0.88;
      return Array.from({ length: 24 }, (_, k) => B[150].t + k * per + (k % 2 ? 0.006 : -0.006));
    });
    const prev = await dbg(({ app }, tt) => { app.current.debug.setTaps(tt); return app.current.debug.tap; }, taps);
    c.eq(prev.mode, 'reindex', 'taps 12% fast re-index the region');
    c.eq(prev.beats, 326, 'the fitted region holds 3 more beats');
    await frames();
    const info = await page.textContent('.tap-info');
    c.ok(/Re-indexes the region \(\+3 beats\)/.test(info) && /BPM/.test(info) && /24 of 24 taps used/.test(info), `fit preview readout (${info})`);
    c.ok(/BeatAnchor: confidence \d+% · level [\d.½]+×/.test(info), `the tap readout shows BeatAnchor's confidence and level (${info})`);
    c.eq((await snap()).beats, orig.beats, 'the fitted result is only a preview until applied');
    await shot('grid-tap-preview');
    // A held placement inside the re-indexed region: its hold keeps its
    // musical end (remapEvent), so it grows with the extra beats.
    const held = () => dbg(({ state }) => { const e = state.project.events.find((x) => x.syllable === 'c1s6'); return { pos: e.pos, hold: e.hold ?? null, t1: state.grid.timeAt(e.pos + (e.hold ?? 0)) }; });
    await dbg(({ state }) => state.edit('test hold', (p) => { p.events.find((x) => x.syllable === 'c1s6').hold = 6; }));
    const h0 = await held();
    await page.click('.apply-tap-btn');
    const h1 = await held();
    c.ok(h1.hold > 6 && near(h1.t1, h0.t1, 1e-6), `apply: a hold inside the region keeps its end time and gains beats (${JSON.stringify([h0, h1])})`);
    const s = await snap();
    c.eq(s.beats.length, 326, 'apply: the region was replaced (326 beats)');
    const before = orig.events.map((e, i) => i).filter((i) => orig.events[i].pos <= 149);
    c.ok(before.every((i) => s.events[i].pos === orig.events[i].pos && near(s.times[i], orig.times[i], 1e-9)), 'apply: placements before the region keep position and time');
    const after = orig.events.map((e, i) => i).filter((i) => orig.events[i].pos >= 171);
    c.ok(after.length === 3 && after.every((i) => s.events[i].pos === orig.events[i].pos + 3), `apply: placements after the region move +3 beats (${after.map((i) => s.events[i].pos).join(', ')})`);
    c.ok(after.every((i) => near(s.times[i], orig.times[i], 1e-9)), 'apply: placements after the region keep their times');
    const inside = orig.events.findIndex((e) => e.pos === 157);
    c.ok(near(s.times[inside], orig.times[inside], 1e-6) && s.events[inside].pos !== 157, `apply: a placement inside the region keeps its time (pos ${s.events[inside].pos})`);
    c.ok(s.sections.every(([x], k) => (orig.sections[k][0] >= 171 ? x === orig.sections[k][0] + 3 : orig.sections[k][0] <= 149 ? x === orig.sections[k][0] : true)), 'apply: sections after the region shift by +3 beats');
    c.ok(near(s.cursor, orig.cursor, 1e-9), 'apply: the editor cursor stays');
    c.ok(s.sections.every(([x, y]) => Number.isInteger(x) && Number.isInteger(y)) && s.sections.every(([x], k) => !k || x === s.sections[k - 1][1]), `apply: sections stay on whole beats and tile (${JSON.stringify(s.sections)})`);
    c.ok(s.chords.every(([x, y]) => Number.isInteger(x) && Number.isInteger(y) && y > x), 'apply: chords stay on whole beats');
    c.ok(await dbg(({ state }) => (state.song.key_regions || []).every((k) => Number.isInteger(k.start_beat) && Number.isInteger(k.end_beat))), 'apply: key regions stay on whole beats');
    await page.keyboard.press('Control+z');
    const u = await snap();
    c.eq(await held(), h0, 'undo tap: the hold is restored exactly');
    c.eq(u.beats, orig.beats, 'undo tap: beats restored');
    c.eq(u.events, orig.events, 'undo tap: placements restored exactly');
    c.eq(u.sections, orig.sections, 'undo tap: sections restored');
    c.eq(u.chords, orig.chords, 'undo tap: chords restored');
    c.eq(u.melody, orig.melody, 'undo tap: melody restored');
    await page.keyboard.press('Control+y');
    const r2 = await snap();
    c.eq([r2.beats, r2.events, r2.sections], [s.beats, s.events, s.sections], 'redo tap lands on the same grid and positions');
    c.eq(await held(), h1, 'redo tap: the hold lands on the same length again');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).events, orig.events, 'undo tap again');
    await dbg(({ state }) => state.edit('test unhold', (p) => { delete p.events.find((x) => x.syllable === 'c1s6').hold; }));
  }

  // ---- tap along: a phase fix that keeps the count (identity map) ----------------------------
  {
    await zoomBeats(16, 34);
    await dbg(({ app, state }) => app.current.debug.setRegion(state.grid.timeAt(19.5), state.grid.timeAt(30.5)));
    const taps = await dbg(({ state }) => state.song.beats.slice(20, 31).map((b) => b.t + 0.02));
    const prev = await dbg(({ app }, tt) => { app.current.debug.setTaps(tt); return app.current.debug.tap; }, taps);
    c.eq(prev.mode, 'keep', 'taps 20 ms late at the same tempo keep the beat count');
    await page.keyboard.press('a');
    const s = await snap();
    c.eq(s.beats.length, 323, 'keep: beat count unchanged');
    c.eq(s.events.map((e) => e.pos), orig.events.map((e) => e.pos), 'keep: placements keep their positions');
    const d = s.beats.slice(20, 31).map((b, k) => b[0] - orig.beats[20 + k][0]);
    // Keep mode fits a smooth line through the taps, so on a grid with some
    // per-beat wobble each beat moves 20 ms only on average.
    c.ok(near(d.reduce((a, x) => a + x, 0) / d.length, 0.02, 0.003) && d.every((x) => near(x, 0.02, 0.008)), `keep: the region's beats moved ~20 ms (${d.map((x) => (x * 1000).toFixed(1)).join(', ')})`);
    c.ok(s.beats.slice(0, 20).every((b, i) => b[0] === orig.beats[i][0]) && s.beats.slice(31).every((b, i) => b[0] === orig.beats[31 + i][0]), 'keep: beats outside the region untouched');
    await page.keyboard.press('Control+z');
    c.eq((await snap()).beats, orig.beats, 'undo keep-mode tap');

    // Taps with a 10-beat gap: the pause is reported before anything is applied.
    await dbg(({ app, state }) => app.current.debug.setRegion(state.grid.timeAt(19.5), state.grid.timeAt(36.5)));
    const gapTaps = await dbg(({ state }) => [20, 21, 22, 23, 33, 34, 35, 36].map((i) => state.song.beats[i].t + 0.01));
    const lp = await dbg(({ app }, tt) => { app.current.debug.setTaps(tt); return app.current.debug.tap; }, gapTaps);
    const lpText = await ui(() => ({ info: document.querySelector('.tap-info').textContent, warn: document.querySelector('.tap-warn').textContent }));
    c.ok(lp.fit && lp.fit.longestPauseBeats === 10, `fitTaps reports the 10-beat pause (${lp.fit?.longestPauseBeats})`);
    c.ok(/2 runs, longest pause 10 beats/.test(lpText.info), `the fit readout shows the runs and the pause (${lpText.info})`);
    c.ok(/pause for 10 beats/.test(lpText.warn), `the pause is a warning before applying (${lpText.warn})`);
    c.eq((await snap()).beats, orig.beats, 'reporting a pause changes nothing');
    await page.click('.discard-tap-btn');
  }

  // ---- MIDI alignment follows a tempo change ---------------------------------------------------
  {
    await dbg(({ state }) => state.setMelody({ source: 'midi', offset_beats: 0.5, beat_scale: 1 }));
    const mel = () => dbg(({ state }) => ({ offset: state.project.melody.offset_beats, scale: state.project.melody.beat_scale }));
    await page.click('.double-btn');
    c.eq(await mel(), { offset: 1, scale: 2 }, 'double: the MIDI offset and beat scale follow (song = offset + MIDI beat × scale)');
    await page.keyboard.press('Control+z');
    c.eq(await mel(), { offset: 0.5, scale: 1 }, 'undo double: MIDI alignment restored');
    await page.click('.halve-btn');
    c.eq(await mel(), { offset: -0.25, scale: 0.5 }, 'halve (phase 1): MIDI alignment maps through (p − 1)/2');
    await page.keyboard.press('Control+z');
    c.eq(await mel(), { offset: 0.5, scale: 1 }, 'undo halve: MIDI alignment restored');
    c.eq((await snap()).beats, orig.beats, 'grid restored after the MIDI checks');
    await dbg(({ state }) => state.setMelody({ source: null, offset_beats: 0, beat_scale: 1 }));
  }

  // ---- click audition: metronome, follow, edit while playing, loop ---------------------------
  const hasTransport = await dbg(({ state }) => !!state.services.transport);
  c.ok(hasTransport, 'transport service is wired');
  if (hasTransport) {
    await dbg(({ app }) => app.current.debug.setRegion(null));
    await zoomBeats(10, 15);
    const range0 = await dbg(({ app }) => app.current.debug.view.t0);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.__app.state.services.transport.playing, null, { timeout: 5000 });
    await frames();
    const o = await dbg(({ state, app }) => ({ opts: state.services.transport._opts, mine: app.current.debug.playOpts, btn: document.querySelector('.play-btn').textContent }));
    c.ok(o.opts?.metronome === true && o.opts.loop === false, `Space plays with the click (${JSON.stringify(o.opts)})`);
    c.eq(o.opts?.solo, 'song', 'the click audition plays the song without the placed vocals');
    c.ok(near(o.mine.from, range0, 1e-6), 'playback starts at the visible range');
    c.eq(o.btn, '■ Stop', 'play button turns into Stop');
    await page.waitForTimeout(400);
    const ph = await dbg(({ app }) => app.current.debug.view.playhead);
    c.ok(Number.isFinite(ph) && ph > range0, `the playhead runs (${ph})`);
    // Edit while playing: the click grid restarts with the new beats.
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(400);
    const g = await dbg(({ state }) => ({ heard: state.services.preview._session?.beats?.times?.[0], now: state.grid.times[0], playing: state.services.transport.playing }));
    c.ok(g.playing && g.heard === g.now, `an edit while playing restarts the click on the new grid (${g.heard} vs ${g.now})`);
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(3600);
    const range1 = await dbg(({ app }) => ({ t0: app.current.debug.view.t0, ph: app.current.debug.view.playhead }));
    c.ok(range1.t0 > range0 + 1, `the view follows the playhead (t0 ${range0.toFixed(2)} → ${range1.t0.toFixed(2)})`);
    await page.keyboard.press('Space');
    c.eq(await dbg(({ state }) => state.services.transport.playing), false, 'Space stops');
    // Loop the selected region.
    await dbg(({ app, state }) => app.current.debug.setRegion(state.grid.timeAt(40), state.grid.timeAt(44)));
    await page.keyboard.press('l');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__app.state.services.transport.playing, null, { timeout: 5000 });
    const lo = await dbg(({ state, app }) => ({ o: state.services.transport._opts, r: app.current.debug.region, loopOn: document.querySelector('.grid-bar .check:nth-of-type(2) input').checked, sess: !!state.services.preview._session?.clock?.loop }));
    c.ok(lo.o.loop === true && near(lo.o.to, lo.r.t1, 1e-9) && lo.sess, `L + Enter loops the selected region (${JSON.stringify(lo.o)})`);
    await page.keyboard.press('Enter');
    await page.keyboard.press('l');

    // A real tap pass: T starts the region with a count-in, T taps.
    await dbg(({ app, state }) => app.current.debug.setRegion(state.grid.timeAt(40) - 0.1, state.grid.timeAt(45) + 0.1));
    await page.keyboard.press('t');
    await page.waitForFunction(() => window.__app.state.services.transport.playing, null, { timeout: 5000 });
    const tp = await dbg(({ state, app }) => ({ o: state.services.transport._opts, running: app.current.debug.tap.running, start: state.grid.timeAt(36) }));
    c.ok(tp.running && tp.o.metronome === false && near(tp.o.from, tp.start, 0.12), `T starts a one-bar count-in without the click (${JSON.stringify(tp.o)})`);
    c.eq(tp.o.solo, 'song', 'the tap pass plays the song without the placed vocals');
    // Aim each press at the next beat not yet tapped (by index, so a press
    // that lands a little early never makes the next one hit the same beat).
    let pressed = 0, last = 39;
    for (let guard = 0; guard < 40 && pressed < 6; guard++) {
      const w = await dbg(({ state }, after) => {
        const pos = state.services.transport.position();
        const i = state.song.beats.findIndex((b, k) => k > after && k <= 45 && b.t > pos + 0.06);
        return i >= 0 ? { i, ms: (state.song.beats[i].t - pos) * 1000 } : null;
      }, last);
      if (!w) break;
      await page.waitForTimeout(Math.max(0, w.ms - 8));
      await page.keyboard.press('t');
      last = w.i;
      pressed++;
    }
    const tr = await dbg(({ app, state }) => ({ tap: app.current.debug.tap, per: state.grid.periodAt(42), region: app.current.debug.region }));
    report.realTaps = tr.tap;
    c.ok(tr.tap.times.length >= 5, `real key taps are recorded on the audio clock (${tr.tap.times.length} of ${pressed})`);
    c.ok(tr.tap.fit && near(tr.tap.fit.period, tr.per, 0.15 * tr.per), `real taps fit the song tempo (${tr.tap.fit && (tr.tap.fit.period * 1000).toFixed(1)} ms vs ${(tr.per * 1000).toFixed(1)} ms, residual ${tr.tap.fit?.residualMs?.toFixed(1)} ms)`);
    await page.keyboard.press('Escape');
    c.eq(await dbg(({ state }) => state.services.transport.playing), false, 'Esc stops the tap pass');
    // A tap that lands after the pass ended keeps the fitted result.
    const before = await dbg(({ app }) => app.current.debug.tap);
    await page.keyboard.press('t');
    await page.locator('.tap-pad').dispatchEvent('pointerdown');
    const after = await dbg(({ app, state }) => ({ tap: app.current.debug.tap, playing: state.services.transport.playing }));
    c.ok(before.mode && after.tap.mode === before.mode && after.tap.times.length === before.times.length && !after.tap.running && !after.playing, `T after the pass ends keeps the fitted result (${before.times.length} taps, ${after.tap.mode}, playing ${after.playing})`);
    await page.click('.discard-tap-btn');
    c.eq((await snap()).beats, orig.beats, 'a discarded tap pass changes nothing');

    // M4: a tap pass at the song start still gets a one-bar count-in (before
    // 0 s, with its own clicks there).
    await dbg(({ app, state }) => app.current.debug.setRegion(0.02, state.grid.timeAt(12)));
    await page.keyboard.press('t');
    await page.waitForFunction(() => window.__app.state.services.transport.playing, null, { timeout: 5000 });
    const ci = await dbg(({ state, app }) => { const g = state.grid, p0 = g.posAt(0.02); return { o: app.current.debug.playOpts, clicks: app.current.debug.countIn, bar: g.timeAt(p0 - (g.barAt(Math.max(0, p0))?.meter || 4)) }; });
    c.ok(ci.o.from < 0 && near(ci.o.from, ci.bar, 1e-6), `a tap pass at the song start starts a bar early (from ${ci.o.from.toFixed(3)} s)`);
    c.ok(ci.clicks.length >= 3 && ci.clicks.every((x) => x < 0), `count-in clicks on the beats before the song (${ci.clicks.map((x) => x.toFixed(2)).join(', ')})`);
    // The count-in goes through preview.scheduleClicks: on the play session's click bus, at the session clock's times.
    const cs = await dbg(({ state, app }) => {
      const pv = state.services.transport.preview, s = pv._session, h = app.current.debug.countInScheduled;
      if (!s || !h) return { h, playing: !!s };
      const p0 = s.clock.pass(0);
      // Which click sound each count-in beat got, against the grid's bar
      // pattern carried back before beat 0 (worked out here, independently).
      const g = state.grid, bars = g.bars();
      const ref = bars.find((b) => !b.pickup) || bars[0];
      const m = Math.max(1, Math.round(ref.meter));
      const got = h.downbeats.map((d) => (d ? 'down' : 'beat'));
      const srcs = [...s.clicks];
      const bufs = { down: srcs.filter((x) => x.buffer === pv._clicks.down).length, beat: srcs.filter((x) => x.buffer === pv._clicks.beat).length };
      const want = h.times.map((t) => { const k = Math.round(g.posAt(t)); return ((((k - ref.startPos) % m) + m) % m) === 0 ? 'down' : 'beat'; });
      return { h, onClock: h.times.every((t, i) => Math.abs(p0.ctxStart + (t - p0.songStart) - h.when[i]) < 1e-9), inSession: s.clicks.size, got, want, bufs };
    });
    report.countInScheduled = cs;
    c.ok(cs.h && cs.h.times.length >= 1 && cs.onClock, `count-in clicks are scheduled on the preview session's clock (${JSON.stringify(cs)})`);
    // The downbeat sound goes on the grid's bar lines (carried back before the song), not on the first click.
    c.ok(cs.got && cs.got.join() === cs.want.join() && cs.bufs.down === cs.got.filter((x) => x === 'down').length,
      `count-in accents follow the bar pattern (got ${cs.got}, want ${cs.want}, buffers ${JSON.stringify(cs.bufs)})`);
    await page.keyboard.press('Escape');
    await page.click('.discard-tap-btn');
  }

  // ---- grid verified ---------------------------------------------------------------------------
  {
    await page.click('.verify-toggle');
    c.eq(await dbg(({ state }) => state.song.grid_verified), true, 'the Grid verified toggle writes song.grid_verified');
    c.ok(await ui(() => document.querySelector('.verify-toggle').classList.contains('on')), 'the toggle shows verified');
    // A grid changed after it was auditioned is no longer verified; undo brings the mark back.
    await page.click('.nudge[data-ms="1"]');
    c.eq(await dbg(({ state }) => state.song.grid_verified), false, 'a correction clears Grid verified');
    c.ok(await ui(() => !document.querySelector('.verify-toggle input').checked), 'the toggle shows unverified after a correction');
    await page.keyboard.press('Control+z');
    c.eq(await dbg(({ state }) => state.song.grid_verified), true, 'undo restores Grid verified');
    c.eq((await snap()).beats, orig.beats, 'undo restores the beats');
    await page.keyboard.press('Control+y');
    c.eq(await dbg(({ state }) => state.song.grid_verified), false, 'redo clears it again');
    await page.keyboard.press('Control+z');
    // Pin changes alone leave the beats, so they keep the mark.
  }

  // ---- stale history guard ------------------------------------------------------------------------
  {
    await page.click('.nudge[data-ms="1"]');
    await dbg(({ state }) => state.applyGridEdit({ beats: state.song.beats.map((b) => ({ ...b, t: b.t + 0.5 })), mapPos: null }, 'elsewhere'));
    const before = await snap();
    await page.click('.undo-btn').catch(() => {});
    await page.keyboard.press('Control+z');
    c.eq((await snap()).beats, before.beats, 'a grid changed by another screen is never overwritten by a stale undo');
    c.eq(await undoDepth(), 0, 'its undo history is cleared');
    await dbg(({ state }, b) => state.applyGridEdit({ beats: b.map(([tt, d]) => ({ t: tt, downbeat: d })), mapPos: null }, 'restore'), orig.beats);
    // A grid changed elsewhere during a drag: the stale preview is dropped on release.
    await zoomBeats(-0.5, 12.5);
    const b4 = await xyAt(4);
    await page.mouse.move(b4.x, b4.y);
    await page.mouse.down();
    for (let k = 1; k <= 6; k++) await page.mouse.move(b4.x + 8 * k, b4.y);
    await dbg(({ state }) => state.applyGridEdit({ beats: state.song.beats.map((b) => ({ ...b, t: b.t + 0.25 })), mapPos: null }, 'elsewhere'));
    const other = await snap();
    await page.mouse.up();
    const after = await snap();
    c.eq(after.beats, other.beats, 'a beat drag never overwrites a grid changed while the mouse was held');
    c.eq(await dbg(({ app }) => app.current.debug.undo.length), 0, 'the stale drag adds no undo step');
    c.eq(await dbg(({ app, state }) => app.current.debug.view.grid.times[4] === state.grid.times[4]), true, 'the view shows the current grid after a stale drag');
    await dbg(({ state }, b) => state.applyGridEdit({ beats: b.map(([tt, d]) => ({ t: tt, downbeat: d })), mapPos: null }, 'restore'), orig.beats);
    // The nudge above cleared the mark; the original grid is back, so mark it again.
    if (!(await dbg(({ state }) => state.song.grid_verified))) await page.click('.verify-toggle');
    c.eq(await dbg(({ state }) => state.song.grid_verified), true, 'Grid verified can be set again');
  }

  // ---- edit timing --------------------------------------------------------------------------------
  report.timings.edit = await dbg(({ app }) => {
    const key = (code) => new KeyboardEvent('keydown', { code, key: code });
    const out = {};
    for (const [name, code] of [['double', 'BracketRight'], ['undoDouble', null], ['shift', 'ArrowRight'], ['undoShift', null]]) {
      const t0 = performance.now();
      if (code) app.current.onKey(key(code)); else app.current.onKey(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true }));
      out[name] = Math.round((performance.now() - t0) * 100) / 100;
    }
    const v = app.current.debug.view;
    return { syncMs: out, staticDrawMs: Math.round(v.stats.staticMs * 100) / 100 };
  });
  c.eq((await snap()).beats, orig.beats, 'timed edits undone');

  // ---- 1366 × 768 ----------------------------------------------------------------------------------
  {
    await page.setViewportSize({ width: 1366, height: 768 });
    await dbg(({ app }) => app.current.debug.view.showSections(0, 2));
    await settle();
    await page.waitForTimeout(150);
    const lay = await page.evaluate(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      const tools = [...document.querySelectorAll('.grid-tool')].map((x) => x.getBoundingClientRect());
      return {
        view: r('.grid-view').height, toolsBottom: Math.max(...tools.map((x) => x.bottom)), helpBottom: r('.grid-help').bottom,
        sameRow: tools.every((x) => Math.abs(x.top - tools[0].top) < 1), headRight: Math.max(r('.verify-toggle').right, r('.next-btn').right),
        overflowX: document.querySelector('#screen').scrollWidth > document.querySelector('#screen').clientWidth,
        overflowY: document.querySelector('#screen').scrollHeight > document.querySelector('#screen').clientHeight,
      };
    });
    report.layout1366 = lay;
    c.ok(lay.view >= 200, `1366: the timeline keeps ${lay.view.toFixed(0)} px`);
    c.ok(lay.sameRow && lay.toolsBottom <= 768 && lay.helpBottom <= 768 && !lay.overflowX && !lay.overflowY, `1366: everything fits without scrolling (${JSON.stringify(lay)})`);
    c.ok(lay.headRight <= 1366, 'the verified toggle is on screen');
    const hp = await page.evaluate(() => { const e = document.querySelector('.grid-help'); const n = document.querySelector('.next-btn').getBoundingClientRect(); return { sw: e.scrollWidth, cw: e.clientWidth, nextRight: n.right }; });
    c.ok(hp.sw <= hp.cw, `1366: the key help line is not clipped (${hp.sw} ≤ ${hp.cw})`);
    c.ok(hp.nextRight <= 1366, `1366: the Next button is on screen (${hp.nextRight})`);
    await shot('grid-1366');
    await zoomBeats(148, 176);
    await dbg(({ app, state }) => {
      app.current.debug.setRegion(state.grid.timeAt(149.5), state.grid.timeAt(170.5));
      const B = state.song.beats, per = ((B[170].t - B[150].t) / 20) * 0.88;
      app.current.debug.setTaps(Array.from({ length: 24 }, (_, k) => B[150].t + k * per));
      app.current.debug.selectBeat(160);
    });
    await frames();
    await shot('grid-1366-tap');
    await page.click('.discard-tap-btn');
    await page.setViewportSize({ width: 1920, height: 1080 });
    await settle();
  }

  // ---- leaving the screen stops the click ----------------------------------------------------------
  if (hasTransport) {
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.__app.state.services.transport.playing, null, { timeout: 5000 });
    await page.click('#topbar .tab[data-screen="setup"]');
    await page.waitForFunction(() => window.__app.app.currentName === 'setup', null, { timeout: 10000 });
    c.eq(await dbg(({ state }) => state.services.transport.playing), false, 'leaving the grid screen stops the click');
    await page.click('#topbar .tab[data-screen="grid"]');
    await page.waitForFunction(() => window.__app.app.currentName === 'grid', null, { timeout: 10000 });
    c.eq(await page.evaluate(() => document.querySelector('.verify-toggle input').checked), true, 'coming back keeps the verified state');
  }

  await frames();
  const errs = t.errors();
  report.errors = errs;
  c.eq(errs, [], 'no console errors');
} catch (e) {
  console.error(e);
  c.ok(false, `exception: ${e.message}`);
} finally {
  if (t) {
    report.logs = t.logs.filter((l) => !l.startsWith('[debug]')).slice(-40);
    await t.close();
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'grid-report.json'), JSON.stringify(report, null, 1));
}
c.done();
