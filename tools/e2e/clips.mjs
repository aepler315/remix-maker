#!/usr/bin/env node
// e2e for the Clips screen (src/ui/screens/clips.js). Real Chrome, real mouse
// and keyboard on the shared TimelineView.
//
// Slice editor (milestone 2: "the example clip becomes 8 labeled, correctly
// bounded syllables in under a minute"):
//   1. Start from the automatic proposal (fixtures/clip_c1_auto.json) and
//      reach the hand cuts (fixtures/clip_c1.json) with clicks, × clicks and a
//      drag; count the actions; every boundary within 30 ms of the hand cuts.
//   2. Undo / redo, Delete on a selected cut, slice audition from the label
//      strip, f0 override by note name and Hz (and clearing it), anchor drag.
//   3. Region slice by drag-select + A, renamed in the table; placements follow
//      a region inserted mid-clip (ids renumber).
//   4. Tap-to-split with scripted key taps at ½× (Replace) and 1× (Merge).
// Words first (owner decision 2026-12-18: "Make it just detect words, and have
// an interface for the user to quickly type the word, click to next, type the
// word, click to next"):
//   5. An old clip (no word data): L, Enter on the question, its words found by
//      the envelope (the model is a stub that fails: the fallback is labelled),
//      boxes prefilled from its labelled slices, Enter through them keeps every
//      cut; one Ctrl+Z restores the old clip.
//   6. Add clip (vox_full.wav, no transcript): the labeler opens at word 1,
//      type one word, Skip rest; Tab between clips.
//   words: the real model (models/ mirror, browser cache cleared): add clip1,
//      envelope words at once while the model downloads, the model's replace
//      them, type-Enter through every word (keystrokes and wall time from the
//      clip added to the slices built, cold and warm), boundaries against
//      truth; Back, Replay, Merge, Skip, Tab guess, edge drag, undo from the
//      box; a per-word error shown on that word only; persistence across a
//      page reload, clicking a word reopens the labeler there; Cancel while
//      the model loads leaves the envelope's words.
//   keys: the quick type-Enter loop under real timing, with a stub model
//      held and released by the test: keys typed before the labeler opens,
//      a slow loaded model (the envelope's words after a head start), the
//      model's words carried over word for word or offered (Alt+U / Alt+K,
//      the chip), skips kept, slices inside their words, focus kept by Keep
//      mine and clicks off the words, letters into a blurred box, Alt+R, and
//      a box with a problem making no slices (labeler review 2026-12-19).
//   ticks: semitone ticks per syllable, both histories.
//   layout: 1366×768 with the labeler closed and open; no console errors.
//
//   node tools/e2e/clips.mjs [--headed] [--port=N] [--only=base,keys,words,ticks,layout]
// The fixtures (fixtures/, gitignored) are needed; without them this exits 0.
import fs from 'node:fs';
import path from 'node:path';
import { openFixtureProject, checker, ROOT, OUT } from './lib.mjs';

if (!fs.existsSync(path.join(ROOT, 'fixtures/clip_c1.json')) || !fs.existsSync(path.join(ROOT, 'fixtures/clip_c1_auto.json'))) {
  console.log('clips: skipped (no fixtures/: build them with node tools/build-e2e-fixtures.mjs)');
  process.exit(0);
}

// E2E_PORT or --port=N lets a fixer run this beside the track's own run on 8442.
const PORT = Number(process.argv.find((a) => a.startsWith('--port='))?.slice(7)) || Number(process.env.E2E_PORT) || 8442;
// --only=base,keys,words,ticks,layout runs some sections (default: all). base is
// sections 1-6 (a stub model); words loads the real model from the local
// models/ mirror (gitignored, see tools/eval-align.mjs) and is skipped without it.
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',').filter(Boolean) || null;
const want = (s) => !ONLY || ONLY.includes(s);
const HAND = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/clip_c1.json'), 'utf8'));
const AUTO = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/clip_c1_auto.json'), 'utf8'));
// Acoustic truth for clip1 (.smoke, local); the hand cuts stand in without it.
const TRUTH_FILE = path.join(ROOT, '.smoke/accept/m2-truth/truth.json');
const TRUTH = fs.existsSync(TRUTH_FILE) ? JSON.parse(fs.readFileSync(TRUTH_FILE, 'utf8')).syllables : HAND.syllables;
const HAS_MODEL = fs.existsSync(path.join(ROOT, 'models/Xenova_hubert-large-ls960-ft'));
const HEADED = process.argv.includes('--headed');
const TOL_S = 0.030;
const c = checker('clips');
const report = { port: PORT, truth: fs.existsSync(TRUTH_FILE) ? 'truth.json' : 'hand cuts' };
const HAND_LABELS = HAND.syllables.map((s) => s.label);
const HAND_CUTS = HAND.syllables.slice(1).map((s) => s.start);
const AUTO_CUTS = AUTO.syllables.filter((s) => (s.kind ?? 'word') === 'word').slice(1).map((s) => s.start);
// The truth syllables with the hand fixture's word indices (the same 8 syllables).
const TRUTH_SYL = TRUTH.map((s, i) => ({ label: s.label, start: s.start, end: s.end, word: HAND.syllables[i]?.word ?? i }));

/**
 * The hand edits that turn the automatic proposal into the hand cuts, derived
 * from the two fixtures (they change when proposeCuts or the hand cuts do):
 * an auto cut within TOL_S of a hand cut stays; an unmatched auto cut is
 * dragged to the nearest unmatched hand cut that lies between its auto
 * neighbours, else merged away (its ×); a hand cut left over is clicked in.
 */
function handPlan(auto, hand, tol) {
  const matchedA = new Set(), matchedH = new Set();
  for (let i = 0; i < auto.length; i++) {
    const j = hand.findIndex((h, k) => !matchedH.has(k) && Math.abs(h - auto[i]) <= tol);
    if (j >= 0) { matchedA.add(i); matchedH.add(j); }
  }
  const merges = [], drags = [];
  for (let i = 0; i < auto.length; i++) {
    if (matchedA.has(i)) continue;
    const lo = i ? auto[i - 1] : -Infinity, hi = i + 1 < auto.length ? auto[i + 1] : Infinity;
    let best = -1;
    hand.forEach((h, k) => {
      if (matchedH.has(k) || h <= lo + 0.03 || h >= hi - 0.03 || Math.abs(h - auto[i]) > 0.15) return;
      if (best < 0 || Math.abs(h - auto[i]) < Math.abs(hand[best] - auto[i])) best = k;
    });
    if (best >= 0) { matchedH.add(best); drags.push({ from: auto[i], to: hand[best] }); } else merges.push(auto[i]);
  }
  const adds = hand.filter((_, k) => !matchedH.has(k));
  return { merges, drags, adds };
}

/**
 * What a listener types for each detected word: the truth syllables whose
 * middle lies inside it, a word's syllables joined back into the word
 * ("moth" + "er" = "mother"), words with spaces. A word that holds no
 * syllable (a breath, the tail of the word before) is left empty.
 */
function oracle(segs) {
  return segs.map((s) => {
    const mine = TRUTH_SYL.filter((x) => (x.start + x.end) / 2 >= s.start && (x.start + x.end) / 2 < s.end);
    const toks = [];
    for (let k = 0; k < mine.length;) {
      let e = k + 1;
      while (e < mine.length && mine[e].word === mine[k].word) e++;
      toks.push(mine.slice(k, e).map((x) => x.label).join(''));
      k = e;
    }
    return toks.join(' ');
  });
}
const PLAN = handPlan(AUTO_CUTS, HAND_CUTS, TOL_S);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, tol) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;

let t;
try {
  t = await openFixtureProject({ screen: null, port: PORT, headless: !HEADED, viewport: { width: 1920, height: 1080 } });
  const { page } = t;
  const frames = (n = 2) => page.evaluate((k) => new Promise((r) => { let i = 0; const f = () => (++i >= k ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
  const clip = (id = 'c1') => t.app(({ state }, cid) => state.clipById(cid)?.json, id);
  const dbg = () => page.evaluate(() => { const d = window.__app.app.current.debug; return { clipId: d.clipId, selection: d.selection, range: d.range, lastAudition: d.lastAudition, undoDepth: d.undoDepth, redoDepth: d.redoDepth, handles: d.handles, tap: d.tap, playing: d.playing }; });
  const geo = () => page.evaluate(() => {
    const v = window.__app.app.current.debug.view;
    const r = v.dynamicCanvas.getBoundingClientRect();
    const L = v.layout;
    return { left: r.left, top: r.top, width: v.width, t0: v.t0, t1: v.t1, waveY: r.top + L.wave.y, waveH: L.wave.h, slicesY: r.top + L.lanes[0].y + L.lanes[0].h / 2, regionsY: r.top + L.lanes[1].y + L.lanes[1].h / 2 };
  });
  const X = (g, sec) => g.left + ((sec - g.t0) / (g.t1 - g.t0)) * g.width;
  const words = (j) => j.syllables.filter((s) => (s.kind ?? 'word') === 'word');
  // What the screen writes must pass the same validator the loaders use.
  const valid = async (what, id = 'c1') => {
    const r = await t.app(async ({ state }, cid) => {
      const { validateClip } = await import('/src/speech/clip.js');
      const v = validateClip(state.clipById(cid).json);
      return { ok: v.ok, errors: v.errors, warnings: v.warnings };
    }, id);
    c.ok(r.ok && !r.errors.length, `validateClip after ${what}: ${r.ok ? 'ok' : r.errors.join('; ')}${r.warnings.length ? ` (warnings: ${r.warnings.join('; ')})` : ''}`);
  };
  const readoutAt = async (x, y) => {
    await page.mouse.move(x, y);
    await frames();
    return page.evaluate(() => { const el = document.querySelector('.clips-hints .readout'); const r = el.getBoundingClientRect(); return { right: Math.round(r.right), w: Math.round(r.width), text: el.textContent }; });
  };
  const cutsOf = (j) => words(j).slice(1).map((s) => s.start);
  const nearestCut = async (sec) => {
    const hs = (await dbg()).handles.filter((x) => x.kind === 'cut');
    return hs.reduce((b, x) => (Math.abs(x.t - sec) < Math.abs(b.t - sec) ? x : b), hs[0]);
  };
  let actions = 0;
  const act = async (label, fn) => { actions++; await fn(); await frames(); if (HEADED) await sleep(250); console.log(`  action ${actions}: ${label}`); };

  const chipState = async () => page.evaluate(() => { const e = document.querySelector('.count-chip'); return { text: e.textContent, cls: e.className, reviewed: Number(e.dataset.reviewed), title: e.title }; });
  const N = HAND_LABELS.length;
  let j, g;
  // Sections 1-6 run without the model: the aligner is a stub whose model
  // never loads, so finding words falls back to the envelope (the fallback
  // checks of sections 5 and 6).
  if (want('base')) {
  await t.app(({ state }) => {
    state.services.aligner = { ready: false, info: null, async load() { throw new Error('model unavailable (e2e stub)'); }, dispose() {} };
  });
  // ---- setup: the automatic proposal ------------------------------------------
  await t.app(async ({ state, app }) => {
    const auto = await (await fetch('/fixtures/clip_c1_auto.json')).json();
    state.setClipJson(auto);
    await app.show('clips');
  });
  await page.waitForFunction(() => window.__app.app.current?.debug?.view?.width > 300, null, { timeout: 15000 });
  await frames(3);
  j = await clip();
  c.eq(words(j).map((s) => s.label), HAND_LABELS, 'auto proposal: 8 word slices labelled from the transcript');
  c.ok(cutsOf(j).every((x, i) => near(x, AUTO.syllables[i + 1].start, 1e-6)), 'the screen opened on the auto cuts');
  {
    // Regression (accept M2 / journey): equal counts are not "slicing done".
    const k = await chipState();
    report.chipOnOpen = k;
    c.ok(k.text === `${N} labels · ${N} slices` && !k.cls.includes('good') && !k.cls.includes('warn') && k.reviewed === 0,
      `count chip on the unedited proposal is neutral, no ✓ ("${k.text}", class "${k.cls}", ${k.reviewed} reviewed)`);
  }
  await t.shot('clips-1920-auto');

  // ---- 1. auto → hand cuts by real input ----------------------------------------
  const t0 = Date.now();
  g = await geo();
  report.handPlan = PLAN;
  for (const sec of PLAN.merges) {
    const h = await nearestCut(sec);
    await act(`× on the cut at ${h.t.toFixed(3)} s (merge)`, () => page.mouse.click(X(g, h.t), g.waveY + 3 + 7));
    if (sec === PLAN.merges[0]) {
      // Review keys are the slice edges: one hand edit marks only the slice it made.
      const k = await chipState();
      c.eq(k.reviewed, 1, `one merge marks one slice as looked at (edges stable through the rebuild): ${k.reviewed}`);
    }
  }
  j = await clip();
  const afterMerges = AUTO_CUTS.length + 1 - PLAN.merges.length;
  c.eq(words(j).length, afterMerges, `${PLAN.merges.length} × clicks merged: ${afterMerges} word slices`);
  if (afterMerges !== N) {
    const k = await chipState();
    c.ok(k.cls.includes('warn'), `count chip warns on a mismatch ("${k.text}")`);
    const left = N - afterMerges;
    if (left > 0) c.ok(k.text.includes(`${left} label${left === 1 ? '' : 's'} left over`), `mismatch text: "${k.text}"`);
  }
  for (const dr of PLAN.drags) {
    const h = await nearestCut(dr.from);
    const y = g.waveY + g.waveH * 0.45;
    await act(`drag the cut at ${h.t.toFixed(3)} s to ${dr.to.toFixed(3)} s`, async () => {
      await page.mouse.move(X(g, h.t), y);
      await page.mouse.down();
      await page.mouse.move(X(g, dr.to), y, { steps: 8 });
      await page.mouse.up();
    });
  }
  for (const sec of PLAN.adds) {
    await act(`click the wave at ${sec.toFixed(3)} s (add cut)`, () => page.mouse.click(X(g, sec), g.waveY + g.waveH * 0.4));
  }
  const handMs = Date.now() - t0;
  j = await clip();
  const ws = words(j);
  c.eq(ws.map((s) => s.label), HAND_LABELS, `${actions} actions: 8 labelled syllables in order`);
  const errs = ws.map((s, i) => Math.max(Math.abs(s.start - HAND.syllables[i].start), Math.abs(s.end - HAND.syllables[i].end)));
  report.handActions = actions;
  report.handMs = handMs;
  report.handMaxErrMs = Math.round(Math.max(...errs) * 1000 * 10) / 10;
  report.handErrMs = errs.map((e) => Math.round(e * 10000) / 10);
  c.ok(errs.every((e) => e <= TOL_S), `every boundary within ${TOL_S * 1000} ms of the hand cuts (max ${report.handMaxErrMs} ms; per slice ${report.handErrMs.join(', ')} ms)`);
  c.ok(actions <= 6, `hand cuts reached in ${actions} actions (${handMs} ms of scripted input)`);
  {
    const k = await chipState();
    c.ok(k.text === `${N} labels · ${N} slices` && !k.cls.includes('good') && k.reviewed < N, `counts match again but not every slice was heard: neutral ("${k.text}", ${k.reviewed}/${N} reviewed)`);
  }
  c.ok(j.syllables.every((s) => s.anchor >= s.start && s.anchor < s.end && s.fade_in_ms >= 3 && s.fade_in_ms <= 5), 'rebuilt clip: anchors inside, 3-5 ms fades');
  const handJson = j;
  await valid('the hand cuts');
  {
    // Hearing every slice is what earns the ✓.
    for (const s of words(handJson)) {
      await page.mouse.click(X(g, (s.start + s.end) / 2), g.slicesY);
      await frames(1);
    }
    await page.keyboard.press('Escape');
    await frames(2);
    const k = await chipState();
    report.chipReviewed = k;
    c.ok(k.text === `${N} labels · ${N} slices ✓` && k.cls.includes('good') && k.reviewed === N, `after auditioning all ${N} slices the chip shows ✓ ("${k.text}", ${k.reviewed} reviewed)`);
    const lvl = await page.evaluate((id) => document.querySelector(`tr[data-id="${id}"] .level-cell`)?.textContent, handJson.syllables[0].id);
    c.eq(lvl, `${handJson.syllables[0].loudness_db.toFixed(1)} dB`, 'the table shows the measured loudness (Level column)');
  }
  await t.shot('clips-1920-hand');

  // ---- 2. undo / redo, Delete, audition, f0, anchor ------------------------------
  await page.keyboard.press('Control+z');
  await frames();
  j = await clip();
  c.eq(words(j).length, 7, 'Ctrl+Z undid the last cut (7 slices)');
  await page.keyboard.press('Control+y');
  await frames();
  j = await clip();
  c.eq(JSON.stringify(j.syllables), JSON.stringify(handJson.syllables), 'Ctrl+Y redid it: identical clip');
  {
    const h = await nearestCut(cutsOf(handJson)[5]);
    await page.mouse.click(X(g, h.t), g.waveY + g.waveH * 0.5);
    await frames();
    const sel = (await dbg()).selection;
    c.ok(sel?.type === 'cut' && near(sel.t, h.t, 0.002), 'clicking a cut line selects it');
    await page.keyboard.press('Delete');
    await frames();
    c.eq(words(await clip()).length, 7, 'Delete merged the selected cut');
    await page.keyboard.press('Control+z');
    await frames();
    c.eq(JSON.stringify((await clip()).syllables), JSON.stringify(handJson.syllables), 'Ctrl+Z restored it');
  }
  {
    const fuck = handJson.syllables[2];
    await page.mouse.click(X(g, (fuck.start + fuck.end) / 2), g.slicesY);
    await frames(3);
    const d = await dbg();
    const pv = await t.app(({ state }) => state.services.preview?.lastAudition || null);
    report.audition = { screen: d.lastAudition, preview: pv };
    c.ok(d.lastAudition?.id === fuck.id, `clicking the label strip auditions that slice (${d.lastAudition?.id} via ${d.lastAudition?.via})`);
    // Auditions play on the screen's own node (stoppable), not preview.audition.
    c.ok(d.lastAudition?.via === 'local' && near(d.lastAudition.duration, fuck.end - fuck.start, 0.002), `audition length ${d.lastAudition?.duration?.toFixed(3)} s = slice ${(fuck.end - fuck.start).toFixed(3)} s`);
    c.ok((await page.getAttribute(`tr[data-id="${fuck.id}"]`, 'class')).includes('selected'), 'the auditioned slice is selected in the table');
    await page.keyboard.press('Escape');
  }
  {
    const a = handJson.syllables[6]; // "a", measured low and low-confidence
    const sel = `tr[data-id="${a.id}"] input.note-input`;
    const setNote = async (text) => {
      await page.click(sel, { clickCount: 3 });
      await page.keyboard.press('Control+a');
      if (text) await page.keyboard.type(text); else await page.keyboard.press('Delete');
      await page.keyboard.press('Enter');
      await frames(2);
      return (await clip()).syllables[6];
    };
    let s = await setNote('A3');
    c.ok(s.f0_manual === true && near(s.f0_hz, 220, 0.01), `typing "A3" sets f0_manual at ${s.f0_hz} Hz`);
    await valid('a typed note on a low-confidence slice');
    c.ok((await page.getAttribute(sel, 'class')).includes('manual'), 'the note field shows it is typed');
    s = await setNote('430 Hz');
    c.ok(s.f0_manual === true && near(s.f0_hz, 430, 0.01), `typing "430 Hz" sets ${s.f0_hz} Hz`);
    s = await setNote('Bb3 +20¢');
    c.ok(near(s.f0_hz, 233.08 * 2 ** (20 / 1200), 0.05), `typing "Bb3 +20¢" sets ${s.f0_hz} Hz`);
    s = await setNote('');
    c.ok(s.f0_manual === false && near(s.f0_hz, a.f0_hz, 0.01), `clearing the field measures again (${s.f0_hz} Hz)`);
    await page.click(sel, { clickCount: 3 });
    await page.keyboard.type('zz9');
    await page.keyboard.press('Escape');
    await frames();
    c.ok((await clip()).syllables[6].f0_manual === false && (await page.inputValue(sel)) !== 'zz9', 'Escape reverts the field without committing');
    const r = await t.app(async () => {
      const m = await import('/src/ui/screens/clips.js');
      return ['a', 'F#4', 'D#4 −26¢', '445', 'nope'].map((x) => m.parseNote(x, 306.6));
    });
    c.ok(near(r[0].hz, 220, 0.01) && near(r[1].hz, 369.99, 0.01) && near(r[2].hz, 306.6, 0.5) && near(r[3].hz, 445, 1e-9) && r[4].error, 'parseNote: bare letter → nearest octave, sharps, cents, Hz, errors');
  }
  {
    const moth = handJson.syllables[0];
    const y = g.waveY + g.waveH - 8;
    const target = Math.min(moth.end - 0.01, moth.anchor + 0.03);
    await page.mouse.move(X(g, moth.anchor), y);
    await page.mouse.down();
    await page.mouse.move(X(g, target), y, { steps: 6 });
    await page.mouse.up();
    await frames(2);
    const s = (await clip()).syllables[0];
    c.ok(s.anchor_manual === true && near(s.anchor, target, 0.003), `dragging the anchor knob sets it by hand (${s.anchor.toFixed(4)} s, aimed ${target.toFixed(4)} s)`);
    await valid('an anchor drag');
    const ro = await readoutAt(X(g, 0.5), g.waveY + g.waveH * 0.5);
    c.ok(ro.text.endsWith(' s') && ro.right <= 1920 && ro.w > 0, `readout visible at 1920 ("${ro.text}", right edge ${ro.right})`);
    await page.click(`tr[data-id="${moth.id}"] .reset-anchor`);
    await frames(2);
    const s2 = (await clip()).syllables[0];
    c.ok(!s2.anchor_manual && near(s2.anchor, moth.anchor, 1e-6), 'reset puts the measured anchor back');
  }

  // ---- 3. regions, and placements following renumbered ids ------------------------
  {
    const y = g.waveY + g.waveH * 0.5;
    // Past the last slice: clear of its outer edge by more than the 6 px grab tolerance.
    const tail = words(handJson).at(-1).end;
    const dur = await t.app(({ state }) => { const cl = state.clipById('c1'); return cl.mono.length / cl.buffer.sampleRate; });
    const r0 = tail + 0.02, r1 = Math.min(dur - 0.005, r0 + 0.085);
    await page.mouse.move(X(g, r0), y);
    await page.mouse.down();
    await page.mouse.move(X(g, r1), y, { steps: 6 });
    await page.mouse.up();
    await frames();
    const d = await dbg();
    c.ok(d.range && near(d.range.t0, r0, 0.004) && near(d.range.t1, r1, 0.004), `dragging empty wave selects a range (${r0.toFixed(3)}-${r1.toFixed(3)} s)`);
    await page.keyboard.press('a');
    await frames(3);
    j = await clip();
    const reg = j.syllables.find((s) => s.kind === 'region');
    c.ok(reg && reg.word === null && reg.label === 'region' && near(reg.start, r0, 0.006), `A adds a region slice (${reg?.id} ${reg?.start}-${reg?.end})`);
    c.eq(words(j).map((s) => s.label), HAND_LABELS, 'the region takes no transcript label');
    c.ok(await page.evaluate(() => document.activeElement?.classList.contains('region-label')), 'the new region\'s label field has focus');
    await page.keyboard.type('breath');
    await page.keyboard.press('Enter');
    await frames(2);
    await page.keyboard.press('Escape');
    await frames();
    c.eq((await clip()).syllables.find((s) => s.kind === 'region')?.label, 'breath', 'region renamed in the table');
    await valid('a region slice');
    await page.mouse.click(X(g, (r0 + r1) / 2), g.regionsY);
    await frames(2);
    c.eq((await dbg()).lastAudition?.id, reg.id, 'clicking a region auditions it');
    await t.shot('clips-1920-region');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await frames(2);
    c.eq((await clip()).syllables.length, 8, 'two undos remove the rename and the region');
  }
  {
    await t.app(async ({ state }) => {
      const { putEvent } = await import('/src/core/project.js');
      state.edit('seed', (p) => {
        putEvent(p, { type: 'place', voice: 1, pos: 0, syllable: 'c1s8' });
        putEvent(p, { type: 'place', voice: 1, pos: 1, syllable: 'c1s7' });
      });
    });
    await frames(2);
    c.ok((await page.textContent('.placed-chip')).startsWith('2 placements'), 'placement chip counts this clip\'s placements');
    const y = g.waveY + g.waveH * 0.5;
    const a = handJson.syllables[6]; // "a"
    const ra = a.start + (a.end - a.start) * 0.3, rb = a.start + (a.end - a.start) * 0.55;
    await page.mouse.move(X(g, ra), y);
    await page.mouse.down();
    await page.mouse.move(X(g, rb), y, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.press('a');
    await frames(3);
    await page.keyboard.press('Escape'); // leave the focused label field
    await frames(2);
    j = await clip();
    const ev = await t.app(({ state }) => state.project.events.map((e) => ({ pos: e.pos, syllable: e.syllable })));
    const at0 = ev.find((e) => e.pos === 0)?.syllable, at1 = ev.find((e) => e.pos === 1)?.syllable;
    c.ok(j.syllables[7].kind === 'region' && at0 === 'c1s9' && j.syllables[8].label === 'bitch' && at1 === 'c1s7',
      `a region inside "a" renumbers bitch to c1s9 and its placement follows (pos 0 → ${at0}, pos 1 → ${at1})`);
    await page.keyboard.press('Control+z');
    await frames(2);
    const ev2 = await t.app(({ state }) => state.project.events.map((e) => e.syllable));
    c.ok((await clip()).syllables.length === 8 && ev2.includes('c1s8'), 'undo removes the region and the placement returns to c1s8');
    await t.app(({ state }) => state.edit('unseed', (p) => { p.events.length = 0; }));
  }
  {
    // Regressions (review): undo of a merge restores placements exactly; a
    // deleted region's placements are removed, never renamed onto a word; a
    // region audition stops on Space.
    const evs = () => t.app(({ state }) => state.project.events.filter((e) => e.type === 'place').map((e) => `${e.pos}:${e.syllable}`).join(' '));
    await t.app(async ({ state }) => {
      const { putEvent } = await import('/src/core/project.js');
      state.edit('seed', (p) => { for (let i = 1; i <= 8; i++) putEvent(p, { type: 'place', voice: 1, pos: i - 1, syllable: `c1s${i}` }); });
    });
    const start = await evs();
    const h = await nearestCut(cutsOf(handJson)[0]);
    await page.mouse.click(X(g, h.t), g.waveY + 3 + 7);
    await frames(2);
    const merged = await evs();
    c.eq(merged, '0:c1s1 1:c1s1 2:c1s2 3:c1s3 4:c1s4 5:c1s5 6:c1s6 7:c1s7', 'merging moth|er: placements follow the renumbering');
    await page.keyboard.press('Control+z');
    await frames(2);
    c.eq(await evs(), start, 'undo of the merge puts every placement back on its own syllable');
    await page.keyboard.press('Control+y');
    await frames(2);
    c.eq(await evs(), merged, 'redo of the merge moves them again');
    await page.keyboard.press('Control+z');
    await frames(2);
    c.eq(await evs(), start, 'and undo again restores them');
    // Region in the leading silence: it becomes c1s1 and moth renumbers.
    const y = g.waveY + g.waveH * 0.5;
    const lead1 = Math.min(0.25, handJson.syllables[0].start - 0.05);
    await page.mouse.move(X(g, 0.03), y);
    await page.mouse.down();
    await page.mouse.move(X(g, lead1), y, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.press('a');
    await frames(2);
    await page.keyboard.press('Escape');
    await frames(2);
    j = await clip();
    c.ok(j.syllables[0].kind === 'region' && j.syllables[0].id === 'c1s1' && j.syllables[1].label === 'moth', 'a leading region takes c1s1');
    c.eq(await evs(), '0:c1s2 1:c1s3 2:c1s4 3:c1s5 4:c1s6 5:c1s7 6:c1s8 7:c1s9', 'word placements follow the leading region');
    // Its audition is stoppable (Space), and Play does not stack on it.
    // The middle of this short region is its anchor knob: a click there
    // without a drag still auditions it.
    const anc = j.syllables[0].anchor;
    await page.mouse.click(X(g, anc), g.regionsY);
    await frames(1);
    let d = await dbg();
    c.ok(d.lastAudition?.id === 'c1s1' && d.playing?.kind === 'slice', `clicking the region's anchor knob auditions it (${d.lastAudition?.via}, playing ${d.playing?.kind})`);
    c.eq((await clip()).syllables[0].anchor, anc, 'and leaves its anchor where it was');
    await page.keyboard.press('Space');
    await frames(1);
    await page.click('tr[data-id="c1s1"] button.play-row');
    await frames(1);
    d = await dbg();
    c.ok(d.lastAudition?.id === 'c1s1' && d.playing?.kind === 'slice', `the row's ▶ auditions it too (${d.lastAudition?.via}, playing ${d.playing?.kind})`);
    await page.keyboard.press('Space');
    await frames(1);
    d = await dbg();
    const pvActive = await t.app(({ state }) => state.services.preview?._auditions?.length ?? 0);
    c.ok(d.playing === null && pvActive === 0, `Space stops the region audition (playing ${JSON.stringify(d.playing)}, preview auditions ${pvActive})`);
    await t.app(async ({ state }) => {
      const { putEvent } = await import('/src/core/project.js');
      state.edit('seed breath', (p) => { putEvent(p, { type: 'place', voice: 1, pos: 20, syllable: 'c1s1' }); });
    });
    await page.click(`tr[data-id="c1s1"] button.del-row`);
    await frames(2);
    j = await clip();
    c.ok(j.syllables.length === 8 && j.syllables[0].label === 'moth', 'the region is deleted');
    c.eq(await evs(), start, 'deleting the region removes its placement instead of renaming it to moth');
    await page.keyboard.press('Control+z');
    await frames(2);
    c.ok((await evs()).endsWith('20:c1s1') && (await clip()).syllables[0].kind === 'region', 'undo brings the region and its placement back');
    await page.keyboard.press('Control+z');
    await frames(2);
    c.eq(await evs(), start, 'undo of the region add restores the word placements');
    await t.app(({ state }) => state.edit('unseed', (p) => { p.events.length = 0; }));
    await frames();
  }
  c.eq(JSON.stringify((await clip()).syllables), JSON.stringify(handJson.syllables), 'back on the hand cuts');

  // ---- 4. tap to split -------------------------------------------------------------
  const tapPass = async (key, times) => {
    await page.keyboard.press('t');
    await page.waitForFunction(() => window.__app.app.current.debug.playing?.kind === 'tap', null, { timeout: 5000 });
    const lag = [];
    for (const target of times) {
      await page.waitForFunction((x) => window.__app.app.current.debug.clock() >= x, target - 0.008, { timeout: 20000, polling: 'raf' });
      await page.keyboard.press(key);
      const d = await dbg();
      lag.push(Math.round((d.tap.taps[d.tap.taps.length - 1] - target) * 1000));
    }
    await page.waitForSelector('.modal', { timeout: 20000 });
    return lag;
  };
  {
    await page.click('.speed-btn[data-rate="0.5"]');
    await page.mouse.click(g.left + 5, g.top + 5); // focus off the button (the ruler claims nothing)
    const before = await clip();
    const taps = [words(handJson)[0].start + 0.05, ...HAND_CUTS];
    const t1 = Date.now();
    const lag = await tapPass('Space', taps);
    const d = await dbg();
    report.tapHalf = { tapped: d.tap.taps.map((x) => Math.round(x * 1000) / 1000), keyLagMs: lag, passMs: Date.now() - t1 };
    c.eq(d.tap.taps.length, taps.length, `½× pass recorded ${taps.length} taps (key lag ${lag.join(', ')} ms of clip time)`);
    await t.shot('clips-1920-tap-modal');
    await page.click('.modal button[data-value="replace"]');
    await frames(2);
    j = await clip();
    const cuts = cutsOf(j);
    const tapErr = cuts.map((x, i) => Math.round(Math.abs(x - HAND_CUTS[i]) * 1000));
    report.tapHalf.cuts = cuts;
    report.tapHalf.errMs = tapErr;
    c.eq(words(j).map((s) => s.label), HAND_LABELS, 'Replace: one slice per tap, 8 labelled syllables');
    c.ok(tapErr.every((e) => e <= 40), `tapped cuts within 40 ms of the hand cuts (${tapErr.join(', ')} ms, snapped to dips)`);
    await valid('a tap Replace');
    await page.keyboard.press('Control+z');
    await frames();
    c.eq(JSON.stringify((await clip()).syllables), JSON.stringify(before.syllables), 'Ctrl+Z restores the cuts before the tap pass');
    await page.keyboard.press('Control+y');
    await frames();
    c.eq(cutsOf(await clip()), cuts, 'Ctrl+Y re-applies the taps');
    await page.keyboard.press('Control+z');
    await frames();
  }
  {
    // A human tapper (review): every tap 60 ms late in clip time with ±10 ms
    // of scripted jitter on top of the key timing's own (about ±8 ms), first
    // tap 0.27 s into "moth" (past FIRST_TAP_S). The lag is estimated from
    // where the taps sit against the envelope's dips and taken out, so the
    // connected-speech cuts (er|son, son|of, of|a), which have no dip to snap
    // to, land too. Same 40 ms bar as the on-time pass above: a cut without a
    // dip can only be as exact as the tapper.
    await page.click('.speed-btn[data-rate="1"]');
    await page.mouse.click(g.left + 5, g.top + 5);
    const JIT = [0.008, -0.01, 0.004, 0.009, -0.006, -0.009, 0.003, 0.007];
    const taps = [words(handJson)[0].start + 0.2, ...HAND_CUTS].map((x, i) => x + 0.06 + JIT[i]);
    const lag = await tapPass('k', taps);
    const tapped = (await dbg()).tap.taps;
    await page.click('.modal button[data-value="replace"]');
    await frames(2);
    j = await clip();
    const cuts = cutsOf(j);
    const err = cuts.map((x, i) => Math.round(Math.abs(x - HAND_CUTS[i]) * 1000));
    const est = await page.evaluate(() => window.__app.app.current.debug.lastTapLag);
    report.tapLate = { tapped: tapped.map((x) => Math.round(x * 1000) / 1000), keyLagMs: lag, estLagMs: Math.round(est * 1000), cuts, errMs: err };
    c.eq(words(j).map((s) => s.label), HAND_LABELS, 'late taps: 8 labelled syllables (first tap marks moth, not a cut)');
    c.ok(err.length === 7 && err.every((e) => e <= 40), `late taps (+60 ms ±10): cuts within 40 ms of the hand cuts (${err.join(', ')} ms; lag estimate ${Math.round(est * 1000)} ms)`);
    await page.keyboard.press('Control+z');
    await frames();
    c.eq(JSON.stringify((await clip()).syllables), JSON.stringify(handJson.syllables), 'undo of the late tap pass');
  }
  {
    // Merge at 1×: from 7 slices ("of a" merged), tap the first syllable, an
    // existing cut and the missing one; only the missing one becomes a cut.
    const ofA = cutsOf(handJson)[5];
    const h = await nearestCut(ofA);
    await page.mouse.click(X(g, h.t), g.waveY + 3 + 7);
    await frames();
    c.eq(words(await clip()).length, 7, 'merged "of a" for the merge pass');
    await page.click('.speed-btn[data-rate="1"]');
    await page.mouse.click(g.left + 5, g.top + 5);
    const lag = await tapPass('j', [words(handJson)[0].start + 0.05, cutsOf(handJson)[1] + 0.012, ofA]);
    await page.click('.modal button[data-value="merge"]');
    await frames(2);
    j = await clip();
    const cuts = cutsOf(j);
    report.tapMerge = { keyLagMs: lag, cuts };
    c.ok(words(j).length === 8 && near(cuts[5], ofA, 0.04) && near(cuts[1], cutsOf(handJson)[1], 1e-6), `Merge: the missing cut added (${cuts[5]?.toFixed(3)} s), the tap near an existing cut ignored`);
    c.eq(words(j).map((s) => s.label), HAND_LABELS, 'Merge: labels in order');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await frames();
    c.eq(JSON.stringify((await clip()).syllables), JSON.stringify(handJson.syllables), 'two undos: back on the hand cuts');
  }

  // ---- 5. an old clip, words first (the envelope: the model stub fails) ------------
  {
    const before = await clip();
    c.ok(!before.word_segments, 'the hand-cut clip has no word data (an old clip)');
    const strip = await page.evaluate(() => ({ mode: document.querySelector('.word-strip').dataset.mode, text: document.querySelector('.word-strip').textContent, detect: document.querySelector('.detect-btn').textContent }));
    c.ok(strip.mode === 'transcript' && strip.text === HAND.transcript && strip.detect === 'Detect words', `an old clip shows its transcript read-only and 'Detect words' (${JSON.stringify(strip)})`);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('l');
    await page.waitForSelector('.modal button[data-value="true"]', { timeout: 5000 });
    c.ok(/Label this clip word by word/.test(await page.textContent('.modal')), 'L on a clip with labelled slices asks first');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => { const d = window.__app.app.current.debug; return d.labeler && !d.alignJob && d.words && !d.words.loading; }, null, { timeout: 30000 });
    await frames(2);
    const d = await page.evaluate(() => { const x = window.__app.app.current.debug; return { labeler: x.labeler, segments: x.segments, words: x.words }; });
    const src = await page.evaluate(() => { const e = document.querySelector('.word-source'); return { text: e.textContent, title: e.title, hidden: e.classList.contains('hidden'), source: e.dataset.source }; });
    report.oldClip = { words: d.segments.map((s) => s.text), source: src.text };
    c.ok(!src.hidden && src.source === 'envelope' && src.text.startsWith('Words: envelope (model unavailable)') && /model unavailable \(e2e stub\)/.test(src.title), `the envelope fallback is labelled: "${src.text}" / "${src.title.slice(0, 120)}"`);
    c.ok(d.segments.length >= 4 && d.words.draft, `${d.segments.length} words found, kept as a draft until confirmed`);
    const typed = d.segments.filter((s) => s.text).map((s) => s.text).join(' ').replace(/\s+/g, '');
    c.eq(typed, HAND.transcript.replace(/[\s.]+/g, ''), 'the boxes are prefilled from the labelled slices, in order');
    c.eq(JSON.stringify((await clip()).syllables), JSON.stringify(before.syllables), 'the clip is untouched until a word is confirmed');
    c.ok(d.labeler.index === 0 && d.labeler.focused && d.labeler.box === d.segments[0].text, `the labeler opens at word 1 with the box focused (${JSON.stringify(d.labeler)})`);
    c.eq(await page.textContent('.lab-progress'), `Word 1 of ${d.segments.length}`, 'progress');
    await t.shot('clips-1920-old-clip-labeler');
    // Keyboard only: Enter through every prefilled word.
    for (let k = 0; k < d.segments.length; k++) {
      await page.keyboard.press('Enter');
      await frames(1);
    }
    await frames(2);
    const after = await clip();
    const ws = words(after);
    c.ok(!(await page.evaluate(() => !!window.__app.app.current.debug.labeler)), 'Enter on the last word closes the labeler');
    c.ok(Array.isArray(after.word_segments) && after.word_segments.length === d.segments.length && after.word_source === 'envelope', `the words are saved in the clip (${after.word_segments?.length}, ${after.word_source})`);
    c.eq(ws.map((s) => s.label), HAND_LABELS, 'confirmed words: the same labels');
    c.ok(ws.every((s, i) => s.start === words(before)[i].start && s.end === words(before)[i].end), 'confirmed words keep every hand cut exactly');
    {
      // Labeler review finding 2: the prefilled words kept the envelope's edges, so hand cuts lay outside their word
      // (and a word retyped later was split over its neighbour's slices).
      const out = ws.filter((x) => !after.word_segments.some((g) => !g.skip && x.start >= g.start - 0.002 && x.end <= g.end + 0.002));
      report.oldClip.segs = after.word_segments.map((g) => [g.start, g.end, g.text]);
      c.ok(out.length === 0, `every hand cut lies inside its word (${out.map((x) => `${x.label} ${x.start}-${x.end}`).join(', ') || 'all inside'})`);
    }
    c.ok(await page.isVisible('.slices-table-wrap') && await page.isHidden('.labeler'), 'the slice table is back');
    await valid('confirming the words');
    await page.keyboard.press('Control+z');
    await frames(2);
    const undone = await clip();
    c.ok(!undone.word_segments && JSON.stringify(undone.syllables) === JSON.stringify(before.syllables) && undone.transcript === before.transcript, 'one Ctrl+Z restores the old clip');
    c.eq(await page.evaluate(() => document.querySelector('.word-strip').dataset.mode), 'transcript', 'and its read-only transcript');
  }

  // ---- 6. add a clip: its words are found, type one, Skip rest ------------------------
  {
    await page.click('.add-clip-btn');
    await page.setInputFiles('#clip-file-input', path.join(ROOT, 'fixtures/vox_full.wav'));
    await frames(2);
    c.ok(await page.isEnabled('.add-go') && await page.evaluate(() => document.activeElement?.classList.contains('add-go')), 'Add clip is enabled and focused once a file is chosen');
    c.eq(await page.locator('.add-transcript').count(), 0, 'the add panel asks for no transcript');
    await t.shot('clips-1920-add-panel');
    const t2 = Date.now();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__app.state.clips.length === 2 && window.__app.app.current.debug.clipId === 'c2' && window.__app.app.current.debug.labeler?.clipId === 'c2', null, { timeout: 30000 });
    report.addClipToLabelerMs = Date.now() - t2;
    await page.waitForFunction(() => !window.__app.app.current.debug.alignJob, null, { timeout: 30000 });
    await frames(3);
    const D = () => page.evaluate(() => ({ labLog: window.__app.app.current.debug.labLog }));
    const d = await page.evaluate(() => { const x = window.__app.app.current.debug; return { labeler: x.labeler, n: x.segments.length, words: x.words }; });
    c.ok(d.n > 10 && d.labeler.index === 0 && d.labeler.focused, `vox_full.wav added as c2: the labeler opens at word 1 of ${d.n} (${report.addClipToLabelerMs} ms)`);
    c.ok(d.words.source === 'envelope' && /e2e stub/.test(d.words.fallbackReason || ''), `no model: the envelope's words (${d.words.fallbackReason})`);
    // A long clip: typing never waits on the build (buildClip measures every
    // slice, so later words are built when the labeler rests or closes).
    const TYPED = 10;
    await page.keyboard.type('son of a');
    await page.keyboard.press('Enter');
    await frames(1);
    const built1 = words(await clip('c2')).length;
    // A clip whose builds are slow (a long one): the words wait in a draft.
    await t.app(({ app }) => app.current._slowBuilds('c2'));
    for (let k = 1; k < TYPED; k++) {
      await page.keyboard.type('son of a');
      await page.keyboard.press('Enter');
    }
    await frames(2);
    {
      const x = await page.evaluate(() => { const d = window.__app.app.current.debug; return { index: d.labeler.index, typed: d.segments.filter((s) => s.text).length, draft: d.words.draft }; });
      const slicesNow = words(await clip('c2')).length;
      c.ok(built1 === 3 && x.index === TYPED && x.typed === TYPED && x.draft && slicesNow === 3, `a slow clip: the first word built at once (${built1} slices), the next ${TYPED - 1} wait in the draft (${slicesNow} slices, ${x.typed} typed, word ${x.index + 1} now)`);
    }
    await page.click('.lab-rest');
    await frames(2);
    const j2 = await clip('c2');
    const log = (await D()).labLog.filter((e) => e.clipId === 'c2');
    const nextMs = log.filter((e) => e.kind === 'next').map((e) => e.ms);
    const sorted = nextMs.slice().sort((a, b) => a - b);
    report.addClip = {
      words: j2.word_segments.length, slices: words(j2).length, transcript: j2.transcript.slice(0, 40),
      enterMs: { p50: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1], all: nextMs },
      builds: log.filter((e) => e.kind === 'build').map((e) => `${e.ms}ms/${e.split}`), staged: log.filter((e) => e.kind === 'staged').length,
    };
    c.ok(words(j2).length === TYPED * 3 && j2.transcript === Array(TYPED).fill('son of a').join(' ') && j2.word_segments.filter((s) => s.skip).length === j2.word_segments.length - TYPED, `Skip rest: ${TYPED} words typed (${TYPED * 3} syllables), the rest not words (${JSON.stringify(report.addClip)})`);
    c.ok(log.filter((e) => e.kind === 'build').every((e) => e.split <= 1 || e === log.filter((x) => x.kind === 'build').at(-1)), 'each build splits only the word that changed (a staged batch: the words since)');
    // Regression: the first build on a long clip measured the whole clip (133 ms) on the first Enter; prewarm does it while word 1 plays.
    c.ok(nextMs[0] < 80, `the first Enter on vox_full takes ${nextMs[0]} ms (the clip was measured while word 1 played)`);
    c.ok(Math.max(...nextMs.slice(1)) < 30 && report.addClip.staged >= TYPED - 1, `staged Enters take at most ${Math.max(...nextMs.slice(1))} ms (${report.addClip.staged} staged); closing builds them`);
    await valid('Add clip', 'c2');
    c.ok(await t.app(({ state }) => state.project.clips.includes('clip_c2.json')), 'the new clip is listed in project.clips');
    c.eq(await page.locator('.clip-tab').count(), 2, 'the picker lists both clips');
    await t.shot('clips-1920-vox');
    await page.keyboard.press('Tab');
    await frames(2);
    c.eq((await dbg()).clipId, 'c1', 'Tab switches to the next clip');
  }

  // ---- 7. a clip added while the model downloads -------------------------------------
  // The model is a stub whose download finishes when the test says so and
  // whose words join the envelope's first two. A clip added behind it gets the
  // envelope's words at once (it is not left waiting for the download); the
  // model's words then come as an offer (the typed word 1 is joined with word
  // 2, so it cannot be carried over word for word), and "Use them" saves them.
  {
    await t.app(({ state }) => {
      window.__e2eRelease = null;
      state.services.aligner = {
        ready: false, model: 'e2e-stub', baseUrl: '/e2e-no-model', info: null,
        load({ onProgress } = {}) {
          onProgress?.({ phase: 'download', loaded: 1, total: 4, cached: false });
          return new Promise((res) => { window.__e2eRelease = () => { this.ready = true; res(); }; });
        },
        async detectWords(mono, sr) {
          const { detectWordsEnvelope } = await import('/src/speech/words.js');
          const segs = detectWordsEnvelope(mono, sr).segments.map((x) => ({ start: x.start, end: x.end, guess: 'la', confidence: 0.9 }));
          segs.splice(0, 2, { start: segs[0].start, end: segs[1].end, guess: 'la', confidence: 0.9 });
          return { segments: segs, model: 'e2e-stub', backend: 'stub' };
        },
        dispose() {},
      };
    });
    const Q = () => page.evaluate(() => { const d = window.__app.app.current.debug; return { clipId: d.clipId, labeler: d.labeler, job: d.alignJob ? { kind: d.alignJob.kind, clipId: d.alignJob.clipId } : null, queue: d.detectQueue, words: d.words, n: d.segments.length }; });
    // c1 starts the download (an old clip: the modal first).
    await page.keyboard.press('l');
    await page.waitForSelector('.modal', { timeout: 5000 });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__app.app.current.debug.alignJob?.kind === 'load' && window.__app.app.current.debug.labeler?.clipId === 'c1', null, { timeout: 10000 });
    // Regression: Escape closed the labeler AND cancelled the background download.
    await page.keyboard.press('Escape');
    await frames(2);
    {
      const q = await Q();
      c.ok(!q.labeler && q.job?.kind === 'load' && q.words.loading, `Escape closes the labeler; the download goes on (${JSON.stringify(q.job)})`);
    }
    // Regression: Escape on the screen cancelled a background download (its Cancel button does that).
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('Escape');
    await frames(2);
    {
      const q = await Q();
      c.ok(q.job?.kind === 'load' && q.words.loading && !(q.words.fallbackReason || '').includes('cancelled'), `Escape on the screen leaves the download running (${JSON.stringify(q.job)})`);
    }
    await page.click('.add-clip-btn');
    await page.setInputFiles('#clip-file-input', path.join(ROOT, 'fixtures/clip1.wav'));
    await frames(2);
    const t3 = Date.now();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__app.state.clips.length === 3 && window.__app.app.current.debug.labeler?.clipId === 'c3', null, { timeout: 10000 });
    report.queuedClipToLabelerMs = Date.now() - t3;
    {
      const q = await Q();
      c.ok(q.n > 0 && q.labeler.index === 0 && q.labeler.focused && q.words.source === 'envelope' && q.words.loading && q.queue.includes('c3') && q.job?.clipId === 'c1',
        `a clip added during the download gets the envelope's words at once: labeler at word 1 of ${q.n} in ${report.queuedClipToLabelerMs} ms, queued for the model (${JSON.stringify(q.queue)})`);
    }
    await page.keyboard.type('get');
    await page.keyboard.press('Enter');
    await frames(2);
    const typed = await clip('c3');
    const typedSlices = words(typed);
    c.ok(typed.word_segments?.[0]?.text === 'get' && typedSlices.length === 1, 'a word typed while the model downloads is built at once');
    await page.evaluate(() => window.__e2eRelease());
    await page.waitForFunction(() => !window.__app.app.current.debug.alignJob && window.__app.app.current.debug.words?.offer, null, { timeout: 15000 });
    await frames(2);
    {
      const q = await Q();
      c.ok(await page.isVisible('.pending-bar') && q.words.offer > 0 && !q.words.loading, `the model's words for the queued clip are offered, not swapped over the typed one (${q.words.offer} words)`);
    }
    await page.click('.pending-apply');
    await frames(2);
    await page.keyboard.press('Escape');
    await frames(2);
    {
      const j3 = await clip('c3');
      const ws = words(j3);
      // Regression: "Use them" put the model's words in a draft only, so the saved clip kept the envelope's.
      c.ok(j3.word_source === 'aligner' && j3.word_segments.every((x) => x.guess === 'la') && j3.word_segments[0].text === 'get', `"Use them" saves the model's words (${j3.word_source}, ${j3.word_segments.length} words)`);
      // Regression (review finding 2): the typed word's slice stayed on the envelope's edges, outside its new word.
      c.ok(ws.length === 1 && ws[0].start <= typedSlices[0].start + 0.003 && near(ws[0].end, j3.word_segments[0].end, 0.003) && ws[0].end > typedSlices[0].end + 0.1, `the typed word joined with the next is split again inside its new word (${ws[0].start}-${ws[0].end}, was ${typedSlices[0].start}-${typedSlices[0].end})`);
      const srcText = await page.evaluate(() => document.querySelector('.word-source')?.textContent || '');
      c.ok(/^Words: model/.test(srcText), `the word-source chip: "${srcText}"`);
    }
    await valid('a clip added during the download', 'c3');
    // Regression: switching clips with the labeler open lost the word in the box.
    await page.keyboard.press('l');
    await page.waitForFunction(() => window.__app.app.current.debug.labeler?.clipId === 'c3', null, { timeout: 5000 });
    await page.keyboard.type('dum');
    await page.click('.clip-tab[data-clip="c1"]');
    await frames(2);
    {
      const q = await Q();
      const j3 = await clip('c3');
      c.ok(q.clipId === 'c1' && !q.labeler && j3.word_segments.some((x) => x.text === 'dum') && words(j3).length === 2, `another clip's tab closes the labeler and keeps the typed word (${j3.transcript})`);
    }
    await t.app(({ state }) => {
      state.services.aligner = { ready: false, info: null, async load() { throw new Error('model unavailable (e2e stub)'); }, dispose() {} };
    });
  }
  } // base

  // ---- helpers for the words, ticks and layout sections ------------------------------------
  const ensureClips = async () => {
    await t.app(async ({ state, app }) => {
      const hand = await (await fetch('/fixtures/clip_c1.json')).json();
      state.setClipJson(hand);
      if (app.currentName !== 'clips') await app.show('clips');
      app.current.selectClip('c1');
    });
    await page.waitForFunction(() => window.__app.app.current?.debug?.view?.width > 300, null, { timeout: 15000 });
    await frames(3);
  };
  const D = () => page.evaluate(() => {
    const d = window.__app.app.current.debug;
    return { clipId: d.clipId, labeler: d.labeler, segments: d.segments, words: d.words, alignJob: d.alignJob, refining: d.refining, undoDepth: d.undoDepth, lastSegmentPlay: d.lastSegmentPlay, lastAudition: d.lastAudition, labLog: d.labLog };
  });
  const useAligner = (baseUrl) => t.app(async ({ state }, base) => {
    const { AlignerClient } = await import('/src/speech/align/index.js');
    state.services.aligner?.dispose?.();
    state.services.aligner = new AlignerClient({ baseUrl: base });
  }, baseUrl);
  const wordSource = () => page.evaluate(() => { const e = document.querySelector('.word-source'); return { text: e.textContent, title: e.title, hidden: e.classList.contains('hidden'), source: e.dataset.source || null }; });
  /** Errors (ms) of speech start, the 7 cuts and speech end against the truth. */
  const truthErrors = (jj) => {
    const ws = words(jj);
    const got = [...ws.map((s) => s.start), ws[ws.length - 1].end];
    const want = [...TRUTH.map((s) => s.start), TRUTH[TRUTH.length - 1].end];
    return got.length === want.length ? got.map((x, i) => Math.round((x - want[i]) * 1000)) : null;
  };
  /** Page clock (performance.now) so times line up with the screen's labLog. */
  const now = () => page.evaluate(() => performance.now());
  /** Re-opens the fixture project after a page reload, with `clipJson` as clip c1 (the saved file). */
  const reloadWith = async (clipJson) => {
    await page.reload();
    await page.waitForFunction(() => window.__app?.state, null, { timeout: 15000 });
    await page.evaluate(async (json) => {
      const { state, app } = window.__app;
      const { createProject } = await import('/src/core/project.js');
      const { decodeFile } = await import('/src/audio/decode.js');
      const get = async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(`${url}: ${r.status}`); return r; };
      const decode = async (url) => decodeFile(await (await get(url)).arrayBuffer(), { name: url });
      const [song, songBuffer, clipBuffer] = await Promise.all([get('/fixtures/hyrule_castle.song.json').then((r) => r.json()), decode('/fixtures/hyrule_castle.flac'), decode('/fixtures/clip1.wav')]);
      const project = createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
      const files = { 'hyrule_castle.flac': await (await get('/fixtures/hyrule_castle.flac')).blob(), 'clip1.wav': await (await get('/fixtures/clip1.wav')).blob() };
      state.load({ folder: { id: 'fixture', name: 'Hyrule fixture' }, files, song, clips: [{ json, buffer: clipBuffer }], project, songBuffer });
      app.resetScreens();
    }, clipJson);
  };

  // ---- keys: the quick type-Enter loop under real timing (labeler review 2026-12-19) ----
  // A stub model whose download or detection ends when the test says so,
  // whose words are the envelope's with the fucker|son edge 74 ms earlier
  // (`shift`, what the real model did on clip1) and/or two words joined
  // (`join`: the words at that index and the next). Regressions:
  //   finding 1: keys typed between Enter on Add clip and the labeler opening
  //     were hotkeys ('t' started tap-to-split, the labeler never opened);
  //   finding 4: with the model loaded the labeler waited for its words;
  //   finding 2/6: the model's words after typing left slices outside their
  //     word, dropped skips and reopened the labeler at word 1;
  //   finding 3: a click outside the labeler took the focus from the box;
  //   finding 5: the offer had no keys; finding 7: its chip read "unavailable";
  //   finding 8: a box with a problem still wrote slices.
  if (want('keys')) {
    await ensureClips();
    const K = () => page.evaluate(() => {
      const d = window.__app.app.current.debug;
      return { clipId: d.clipId, labeler: d.labeler, typeAhead: d.typeAhead, tap: d.tap, playing: d.playing, segments: d.segments, words: d.words, alignJob: d.alignJob, labLog: d.labLog, range: d.range, active: document.activeElement?.className || document.activeElement?.tagName };
    });
    const stub = (o) => t.app(({ state }, opt) => {
      let release;
      const held = new Promise((res) => { release = res; });
      window.__e2eRelease = () => release();
      state.services.aligner = {
        ready: !!opt.ready, model: 'e2e-stub', baseUrl: '/e2e-no-model', info: null,
        load({ onProgress } = {}) { onProgress?.({ phase: 'download', loaded: 1, total: 4, cached: false }); return held.then(() => { this.ready = true; }); },
        async detectWords(mono, sr) {
          if (opt.ready && opt.hold) await held;
          const { detectWordsEnvelope } = await import('/src/speech/words.js');
          const segs = detectWordsEnvelope(mono, sr).segments.map((x) => ({ start: x.start, end: x.end, guess: 'la', confidence: 0.9 }));
          if (opt.shift) { segs[3].end = Math.round((segs[3].end - 0.074) * 1e6) / 1e6; segs[4].start = segs[3].end; }
          if (opt.join != null) segs.splice(opt.join, 2, { start: segs[opt.join].start, end: segs[opt.join + 1].end, guess: 'la', confidence: 0.9 });
          return { segments: segs, model: 'e2e-stub', backend: 'stub' };
        },
        dispose() {},
      };
    }, o);
    const addClip1 = async () => {
      await page.click('.add-clip-btn');
      await page.setInputFiles('#clip-file-input', path.join(ROOT, 'fixtures/clip1.wav'));
      await frames(1);
      return page.evaluate(() => window.__app.state.clips.map((x) => x.json.id));
    };
    const openedOn = (ids) => page.waitForFunction((x) => { const d = window.__app.app.current.debug; return d.labeler && !x.includes(d.labeler.clipId); }, ids, { timeout: 15000, polling: 10 });
    const newId = (ids) => page.evaluate((x) => window.__app.state.clips.map((q) => q.json.id).find((q) => !x.includes(q)), ids);
    const inside = (jj) => {
      const ws = words(jj), segs = jj.word_segments || [];
      return {
        outside: ws.filter((x) => !segs.some((g) => !g.skip && x.start >= g.start - 0.002 && x.end <= g.end + 0.002)).map((x) => [x.label, x.start, x.end]),
        overlaps: ws.slice(1).filter((x, i) => x.start < ws[i].end - 1e-6).map((x) => x.label),
      };
    };
    const warningsOf = (id) => t.app(async ({ state }, cid) => (await import('/src/speech/clip.js')).validateClip(state.clipById(cid).json).warnings, id);
    report.keys = {};

    // K0. A loaded model that answers within MODEL_RACE_MS: its words first, no swap.
    {
      await stub({ ready: true });
      const ids = await addClip1();
      const t0 = await now();
      await page.keyboard.press('Enter');
      await openedOn(ids);
      const tOpen = await now();
      const cid = await newId(ids);
      const d = await K();
      const log = d.labLog.filter((e) => e.clipId === cid);
      report.keys.quickModel = { open: Math.round(tOpen - t0), log: log.map((e) => e.kind) };
      c.ok(d.words.source === 'aligner' && log.some((e) => e.kind === 'detected' && e.source === 'aligner') && !log.some((e) => e.kind === 'swap'), `a quick loaded model: its own words open the labeler (${Math.round(tOpen - t0)} ms), no envelope words first`);
      await page.keyboard.press('Escape');
    }

    // K1. Typed before the labeler opens (finding 1) while a loaded model is slow (finding 4).
    let k1 = null;
    try {
      await stub({ ready: true, hold: true, shift: true });
      await t.app(({ app }) => app.current._raceMs(1500));
      const ids = await addClip1();
      const t0 = await now();
      await page.keyboard.press('Enter');
      // At once, as a fast typist would: Enter to skip the breath before the first word (dropped, every later word
      // would land a box early), then 'l' (label), 't' (tap to split), 'f' (zoom) and 'a' (region), all screen hotkeys.
      await page.keyboard.press('Enter');
      await page.keyboard.type('let');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await page.keyboard.type('fa');
      let d = await K();
      c.ok(!d.labeler && !d.tap && !d.range && JSON.stringify(d.typeAhead?.keys) === JSON.stringify(['Enter', 'l', 'e', 't', 'Enter', 'Enter', 'f', 'a']), `keys typed before the labeler opens wait for it, none is a hotkey (${JSON.stringify(d.typeAhead)}, tap ${JSON.stringify(d.tap)})`);
      await openedOn(ids);
      const tOpen = await now();
      const cid = await newId(ids);
      d = await K();
      let jj = await clip(cid);
      report.keys.typeAhead = { open: Math.round(tOpen - t0), labeler: d.labeler, first: d.segments[0], job: d.alignJob };
      c.ok(d.labeler.index === 3 && d.labeler.box === 'fa' && d.labeler.focused && d.segments[0].skip && d.segments[1].text === 'let' && d.segments[2].skip && words(jj)[0]?.label === 'let', `the labeler types them on opening: word 1 skipped, word 2 "let", word 3 skipped, word 4's box "fa" (${JSON.stringify(d.labeler)}, ${d.segments.map((x) => (x.skip ? '–' : x.text || '_')).join(' ')})`);
      c.ok(d.words.source === 'envelope' && d.words.loading && d.alignJob?.behind && tOpen - t0 >= 1400 && tOpen - t0 < 5000, `a slow loaded model: the envelope's words after the head start (${Math.round(tOpen - t0)} ms), the model still running behind them`);
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Backspace');
      await page.keyboard.type('fucker');
      await page.keyboard.press('Enter');
      await page.keyboard.type('s');
      await page.evaluate(() => window.__e2eRelease());
      await page.waitForFunction((id) => { const x = window.__app.app.current.debug; return x.words?.source === 'aligner' && !x.alignJob && x.clipId === id; }, cid, { timeout: 10000, polling: 20 });
      await frames(2);
      d = await K();
      jj = await clip(cid);
      const swap = [...d.labLog].reverse().find((e) => e.clipId === cid && e.kind === 'swap');
      report.keys.carried = { labeler: d.labeler, swap, segs: jj.word_segments.map((s) => [s.start, s.end, s.text, !!s.skip]) };
      c.ok(swap?.carried && d.words.offer === null && d.labeler?.index === 4 && d.labeler.box === 's' && d.labeler.focused, `the model's words carried over word for word: no offer, still on word 5 with "s" in the box (${JSON.stringify(d.labeler)})`);
      c.ok(jj.word_source === 'aligner' && jj.word_segments[0].skip && jj.word_segments[1].text === 'let' && jj.word_segments[2].skip && jj.word_segments[3].text === 'fucker' && Math.abs(jj.word_segments[3].end - jj.word_segments[4].start) < 1e-6 && near(jj.word_segments[4].start, 1.706, 0.01), `saved on the model's edges (son of a from ${jj.word_segments[4].start})`);
      for (const w of ['on of a', 'bitch']) { await page.keyboard.type(w); await page.keyboard.press('Enter'); }
      await frames(2);
      jj = await clip(cid);
      const g = inside(jj);
      const son = words(jj).find((x) => x.label === 'son');
      report.keys.carriedSlices = { g, son: son && [son.start, son.end] };
      c.ok(!(await K()).labeler && g.outside.length === 0 && g.overlaps.length === 0 && son && near(son.start, jj.word_segments[4].start, 0.006), `every slice inside its word, none overlapping; "son" at the model's edge (${son?.start})`);
      c.ok(!(await warningsOf(cid)).some((w) => /overlap/.test(w)), 'validateClip: no overlap warnings');
      k1 = cid;
    } finally {
      await t.app(({ app }) => app.current._raceMs(250));
    }

    // K2. Started on words the model splits differently: offered, Use them by keyboard (findings 2, 5, 6, 7).
    {
      await stub({ ready: false, shift: true, join: 1 });
      const ids = await addClip1();
      const t0 = await now();
      await page.keyboard.press('Enter');
      await openedOn(ids);
      const cid = await newId(ids);
      let d = await K();
      c.ok(d.words.loading && d.alignJob?.kind === 'load' && (await now()) - t0 < 3000, 'a download: the envelope\'s words at once');
      for (const w of ['', 'moth', 'er', 'fucker', 'son of a', 'bitch']) { if (w) await page.keyboard.type(w); await page.keyboard.press('Enter'); }
      await frames(1);
      await page.evaluate(() => window.__e2eRelease());
      await page.waitForFunction(() => window.__app.app.current.debug.words?.offer, null, { timeout: 10000, polling: 20 });
      await frames(2);
      const src = await wordSource();
      d = await K();
      report.keys.offer = { src, labeler: d.labeler, words: d.words };
      c.ok(await page.isVisible('.pending-bar') && src.text === 'Words: envelope (model words offered)' && !/warn/.test(await page.getAttribute('.word-source', 'class')), `the offer's chip: "${src.text}" (not "model unavailable")`);
      await page.evaluate(() => document.activeElement?.blur?.());
      await page.keyboard.press('Alt+u');
      await frames(2);
      d = await K();
      const jj = await clip(cid);
      const g = inside(jj);
      const son = words(jj).find((x) => x.label === 'son');
      report.keys.useThem = { labeler: d.labeler, segs: jj.word_segments.map((s) => [s.start, s.end, s.text, !!s.skip]), g, son: son && [son.start, son.end] };
      c.ok(jj.word_source === 'aligner' && !d.words.offer && await page.isHidden('.pending-bar'), 'Alt+U takes the offer from the keyboard');
      c.ok(jj.word_segments[0].skip && !d.labeler, `the breath stays "not a word" and the labeler stays closed, every word being typed (${JSON.stringify(jj.word_segments[0])})`);
      c.ok(jj.word_segments.length === 5 && jj.word_segments[1].text === 'moth er' && g.outside.length === 0 && g.overlaps.length === 0, `the joined word holds both boxes; every slice inside its word (${JSON.stringify(g)})`);
      c.ok(son && near(son.start, jj.word_segments[3].start, 0.006) && near(son.start, 1.706, 0.01), `"son" is split inside the model's word, from ${son?.start}`);
      // A retype of that word after it: no overlap (it overlapped the "er" before it).
      await page.click('.word-chip[data-index="3"]');
      await frames(1);
      await page.keyboard.press('Control+a');
      await page.keyboard.type('sun of a');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Escape');
      await frames(2);
      const g2 = inside(await clip(cid));
      c.ok(g2.outside.length === 0 && g2.overlaps.length === 0 && !(await warningsOf(cid)).some((w) => /overlap/.test(w)), `retyping it: no overlap (${JSON.stringify(g2)})`);
    }

    // K3. Keep mine keeps the focus in the box; clicks in a pause or on the regions lane too (finding 3).
    {
      await stub({ ready: false, join: 1 });
      const ids = await addClip1();
      await page.keyboard.press('Enter');
      await openedOn(ids);
      const cid = await newId(ids);
      await page.keyboard.press('Enter');
      await page.keyboard.type('moth');
      await page.keyboard.press('Enter');
      await page.keyboard.type('e');
      await page.evaluate(() => window.__e2eRelease());
      await page.waitForFunction(() => window.__app.app.current.debug.words?.offer, null, { timeout: 10000, polling: 20 });
      await frames(1);
      await page.click('.pending-drop');
      await frames(1);
      let d = await K();
      const kept = await wordSource();
      c.ok(d.labeler?.index === 2 && d.labeler.focused && d.labeler.box === 'e', `Keep mine leaves the focus in the box (${JSON.stringify(d.labeler)})`);
      c.ok(kept.text === 'Words: envelope (kept over the model)', `the chip after Keep mine: "${kept.text}"`);
      await page.keyboard.type('r');
      g = await geo();
      // The pause before word 1, then the regions lane.
      await page.mouse.click(X(g, 0.04), g.waveY + g.waveH / 2);
      await frames(1);
      const afterPause = (await K()).labeler;
      await page.mouse.click(X(g, 2.0), g.regionsY);
      await frames(1);
      const afterLane = (await K()).labeler;
      report.keys.focus = { afterPause, afterLane };
      c.ok(afterPause.focused && afterLane.focused && afterLane.index === 2 && afterLane.box === 'er', `clicks in a pause and on the regions lane keep the focus in the box (${JSON.stringify(afterLane)})`);
      // Focus lost anyway (another window, a toast): letters go into the box, never to the hotkeys.
      await page.evaluate(() => document.activeElement?.blur?.());
      await page.keyboard.press('Control+a');
      await page.keyboard.type('flat');
      d = await K();
      report.keys.blurred = { labeler: d.labeler, tap: d.tap };
      c.ok(d.labeler?.index === 2 && d.labeler.box === 'erflat' && d.labeler.focused && !d.tap, `with the box blurred, "flat" goes into it: no zoom, no label jump, no tap (${JSON.stringify(d.labeler)})`);
      await page.keyboard.press('Control+a');
      await page.keyboard.type('er');
      await page.keyboard.press('Enter');
      // Alt+R: skip the rest (the words after "er" are untyped).
      await page.keyboard.press('Alt+r');
      await frames(2);
      d = await K();
      c.ok(!d.labeler && d.segments.slice(3).every((s) => s.skip) && d.segments[2].text === 'er', `Alt+R skips the rest and closes the labeler (${d.segments.map((s) => (s.skip ? '–' : s.text)).join(' ')})`);
    }

    // K4. A box with a problem makes no slices (finding 8); chip tooltips count syllables (nit).
    {
      await t.app(({ app }, id) => app.current.selectClip(id), k1);
      await frames(2);
      const before = await clip(k1);
      const n0 = words(before).length;
      await page.click('.word-chip[data-index="3"]');
      await frames(1);
      await page.keyboard.press('Control+a');
      await page.keyboard.type('a b c d e f g h i j k l m n o p q r s t');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Escape');
      await frames(2);
      let jj = await clip(k1);
      let d = await K();
      const chip = await page.evaluate(() => [...document.querySelectorAll('.word-chip')].map((x) => ({ s: x.dataset.status, title: x.title })));
      report.keys.problem = { slices: words(jj).length, n0, chip3: chip[3], transcript: jj.transcript };
      c.ok(d.segments[3].status === 'error' && words(jj).length === n0 - 2 && !/\bb c d\b/.test(jj.transcript) && chip[3].s === 'error' && /no slices until it is fixed/.test(chip[3].title), `20 syllables in a ${Math.round((d.segments[3].end - d.segments[3].start) * 1000)} ms word: an error, no slices, out of the transcript (${words(jj).length} slices, "${jj.transcript}")`);
      c.ok(chip.filter((x) => x.s === 'ok').every((x) => /\(\d+ syllables?\)$/.test(x.title)), `ok chips say how many syllables (${chip.find((x) => x.s === 'ok')?.title})`);
      await page.click('.word-chip[data-index="5"]');
      await frames(1);
      await page.keyboard.press('Control+a');
      await page.keyboard.type('2');
      await page.keyboard.press('Enter');
      await frames(2);
      jj = await clip(k1);
      d = await K();
      c.ok(d.segments[5].status === 'error' && !words(jj).some((x) => x.label === '2' || x.label === 'bitch') && (await valid('problem boxes', k1), true), `"2": an error with no slice (${words(jj).map((x) => x.label).join(' ')})`);
      await page.keyboard.press('Control+z');
      await page.keyboard.press('Control+z');
      await frames(2);
      c.eq(words(await clip(k1)).length, n0, 'two Ctrl+Z bring the slices back');
    }
    await t.app(({ state }) => {
      state.services.aligner = { ready: false, info: null, async load() { throw new Error('model unavailable (e2e stub)'); }, dispose() {} };
    });
  }

  // ---- words: the real model, type-Enter through clip1 ----------------------------------------
  if (want('words') && !HAS_MODEL) {
    console.log('  words: skipped (no models/Xenova_hubert-large-ls960-ft mirror)');
    report.words = 'skipped: no models/ mirror';
  }
  if (want('words') && HAS_MODEL) {
    await ensureClips();
    await useAligner('/models');
    await page.evaluate(async () => (await import('/src/speech/align/cache.js')).clearModelCache());
    const cachedNow = () => page.evaluate(async () => {
      const { isModelCached } = await import('/src/speech/align/cache.js');
      const { modelUrl, DEFAULT_MODEL } = await import('/src/speech/align/models.js');
      return isModelCached(modelUrl(DEFAULT_MODEL, '/models'));
    });
    c.eq(await cachedNow(), false, 'the browser cache starts without the model');
    const lastOf = (log, kind, cid) => [...log].reverse().find((e) => e.kind === kind && e.clipId === cid) || null;

    /**
     * Adds clip1 as a new clip with the keyboard (Enter on Add clip), waits
     * as asked, then types every word the oracle hears with Enter after each.
     * waitForModel: true = for the model's words; 'behind' = for them only if
     * the envelope's came first (the model lost the race to the labeler and
     * is still running). Times are from the clip added to: the labeler open,
     * the model's words, the last Enter, and the slices built (the aligner's
     * refinement done).
     */
    const run = async (label, { waitForModel }) => {
      await page.click('.add-clip-btn');
      await page.setInputFiles('#clip-file-input', path.join(ROOT, 'fixtures/clip1.wav'));
      await frames(1);
      const before = await page.evaluate(() => window.__app.state.clips.map((x) => x.json.id));
      const t0 = await now();
      await page.keyboard.press('Enter');
      await page.waitForFunction((ids) => { const d = window.__app.app.current.debug; return d.labeler && !ids.includes(d.labeler.clipId); }, before, { timeout: 60000, polling: 20 });
      const tOpen = await now();
      const cid = (await D()).labeler.clipId;
      const waited = waitForModel === true || (waitForModel === 'behind' && !!(await D()).words?.loading);
      if (waited) await page.waitForFunction((id) => { const d = window.__app.app.current.debug; return d.clipId === id && d.words?.source === 'aligner' && !d.alignJob; }, cid, { timeout: 240000, polling: 50 });
      const tModel = await now();
      // The download progress line of this add (the log keeps earlier runs).
      const progressSeen = (await page.evaluate(() => window.__app.app.current.debug.alignLog)).some((x) => x.at >= t0 - 1 && x.phase === 'download' && x.shown);
      await frames(1);
      let d = await D();
      const segs = d.segments;
      const texts = oracle(segs);
      const placeholder = await page.getAttribute('.lab-input', 'placeholder');
      let keys = 0;
      for (const text of texts) {
        if (text) { await page.keyboard.type(text); keys += text.length; }
        await page.keyboard.press('Enter');
        keys++;
      }
      const tTyped = await now();
      await page.waitForFunction((id) => { const x = window.__app.app.current.debug; return x.clipId === id && !x.labeler && !x.refining && x.words && !x.words.needsRefine; }, cid, { timeout: 60000, polling: 20 });
      const tBuilt = await now();
      d = await D();
      const jj = await clip(cid);
      const errs = truthErrors(jj);
      const r = {
        clip: cid, words: segs.length, typed: texts, keystrokes: keys, keystrokesWithAdd: keys + 1,
        ms: { labelerOpen: Math.round(tOpen - t0), modelWords: waited ? Math.round(tModel - t0) : null, lastEnter: Math.round(tTyped - t0), slicesBuilt: Math.round(tBuilt - t0), typingAndBuild: Math.round(tBuilt - tModel) },
        firstWordsFrom: lastOf(d.labLog, 'detected', cid)?.source, swapped: !!lastOf(d.labLog, 'swap', cid), progressSeen,
        boundaryErrMs: errs, methods: d.words.methods, placeholder,
        buildMs: d.labLog.filter((e) => e.kind === 'build' && e.clipId === cid).map((e) => e.ms),
      };
      report[`words_${label}`] = r;
      console.log(`  ${label}: ${JSON.stringify(r.ms)} · ${keys} keystrokes · errors ${errs?.join(' ')} ms`);
      return { r, cid, jj, segs, texts };
    };

    // Cold: nothing cached. The envelope's words come at once, the model's replace them.
    const cold = await run('cold', { waitForModel: true });
    c.ok(cold.r.firstWordsFrom === 'envelope' && cold.r.swapped && cold.r.progressSeen, `cold: the envelope's words first (labeler at ${cold.r.ms.labelerOpen} ms), the download progress shown, the model's words at ${cold.r.ms.modelWords} ms`);
    c.ok(cold.r.ms.labelerOpen < 3000, `cold: the labeler opens without waiting for the download (${cold.r.ms.labelerOpen} ms)`);
    c.ok(cold.texts.filter(Boolean).join(' ') === 'mother fuck er son of a bitch' || cold.texts.filter(Boolean).join(' ').replace(/\s/g, '') === 'motherfuckersonofabitch', `cold: every truth syllable falls in a detected word (${JSON.stringify(cold.texts)})`);
    c.ok(cold.jj.word_segments.every((s, i) => (cold.texts[i] ? s.text === cold.texts[i] && !s.skip : s.skip && s.text === '')), 'only typed text is saved: guesses are never committed, an empty Enter skips');
    c.ok(cold.segs.some((s) => s.guess) && /\?/.test(cold.r.placeholder || ''), `the model's guess shows faintly in the box (placeholder "${cold.r.placeholder}")`);
    c.eq(words(cold.jj).map((s) => s.label), HAND_LABELS, 'cold: the 8 syllables, labelled');
    {
      const e = cold.r.boundaryErrMs || [];
      const within = e.filter((x) => Math.abs(x) <= 30).length;
      c.ok(e.length === 9 && within >= 7 && e.every((x) => Math.abs(x) <= 50), `cold: boundaries vs truth ${e.join(' ')} ms (${within}/9 within 30 ms, all within 50 ms)`);
    }
    c.ok(Object.values(cold.r.methods).includes('aligner'), `the boxes of several syllables are split by the aligner (${JSON.stringify(cold.r.methods)})`);
    await valid('the typed words (cold)', cold.cid);
    c.eq(await cachedNow(), true, 'the model is in the browser cache afterwards');
    await t.shot('clips-1920-words-cold');

    // Warm: the model is loaded. Its words open the labeler if they come
    // within MODEL_RACE_MS; else the envelope's do and the model's replace
    // them untouched (labeler review 2026-12-19 finding 4: the labeler
    // waited 2.8 s for them on WASM, 24 s for the rant).
    const warm = await run('warm', { waitForModel: 'behind' });
    c.ok((warm.r.firstWordsFrom === 'aligner' && !warm.r.swapped) || (warm.r.firstWordsFrom === 'envelope' && warm.r.swapped), `warm: the model's words, or the envelope's then the model's (${warm.r.firstWordsFrom}${warm.r.swapped ? ' then swapped' : ''}, labeler at ${warm.r.ms.labelerOpen} ms)`);
    c.ok(warm.r.ms.labelerOpen < 1500, `warm: the labeler does not wait for the model (${warm.r.ms.labelerOpen} ms; the race is 250 ms)`);
    {
      const e = warm.r.boundaryErrMs || [];
      const within = e.filter((x) => Math.abs(x) <= 30).length;
      c.ok(e.length === 9 && within >= 7 && e.every((x) => Math.abs(x) <= 50), `warm: boundaries vs truth ${e.join(' ')} ms (${within}/9 within 30 ms)`);
    }
    c.ok(warm.r.ms.slicesBuilt < 5000, `warm: clip added to slices built in ${warm.r.ms.slicesBuilt} ms of machine time (${warm.r.keystrokes} keystrokes)`);
    const cid = warm.cid;
    const segN = warm.segs.length;
    const iSon = warm.texts.indexOf('son of a');
    const iEr = iSon - 1;
    c.ok(iSon > 1 && warm.texts[iEr] === 'er', `"son of a" is word ${iSon + 1}, "er" before it`);

    // Clicking a word chip reopens the labeler at that word, and it plays.
    await page.click(`.word-chip[data-index="${iSon}"]`);
    await frames(2);
    let d = await D();
    c.ok(d.labeler?.index === iSon && d.labeler.box === 'son of a' && d.labeler.focused && d.lastSegmentPlay?.index === iSon, `clicking word ${iSon + 1} opens the labeler there and plays it (${JSON.stringify(d.labeler)})`);
    c.eq(await page.textContent('.lab-progress'), `Word ${iSon + 1} of ${segN}`, 'progress reads "Word k of n"');
    // Back (Shift+Enter) and Replay (↑).
    await page.keyboard.press('Shift+Enter');
    await frames(2);
    d = await D();
    c.ok(d.labeler.index === iEr && d.labeler.box === 'er' && d.lastSegmentPlay.index === iEr, 'Shift+Enter goes back a word and plays it');
    const playedAt = d.lastSegmentPlay.at;
    await page.keyboard.press('ArrowUp');
    await frames(1);
    d = await D();
    c.ok(d.lastSegmentPlay.index === iEr && d.lastSegmentPlay.at > playedAt, '↑ replays the word');
    const undo0 = d.undoDepth;
    // Merge with next (Alt+M), then Ctrl+Z from the box.
    await page.keyboard.press('Alt+m');
    await frames(2);
    d = await D();
    let jj = await clip(cid);
    c.ok(d.segments.length === segN - 1 && d.segments[iEr].text === 'er son of a' && d.labeler.box === 'er son of a', `Alt+M merges "er" with "son of a" (${d.segments.length} words)`);
    c.ok(words(jj).length === 8 && jj.transcript === 'mother fuck er son of a bitch', 'the merged box still makes the same 8 syllables');
    await page.keyboard.press('Control+z');
    await frames(2);
    d = await D();
    c.ok(d.segments.length === segN && d.undoDepth === undo0 && d.labeler.box === 'er', 'Ctrl+Z in the box undoes the merge');
    // Skip (Alt+S): not a word, the labeler moves on.
    await page.keyboard.press('Alt+s');
    await frames(2);
    d = await D();
    jj = await clip(cid);
    c.ok(d.segments[iEr].skip && d.labeler.index === iSon && words(jj).length === 7 && jj.transcript === 'mother fuck son of a bitch', `Alt+S skips "er" and moves on (${jj.transcript})`);
    await page.keyboard.press('Control+z');
    await frames(2);
    d = await D();
    c.ok(!d.segments[iEr].skip && words(await clip(cid)).length === 8, 'Ctrl+Z brings it back');
    // Tab takes the faint guess into an empty box; Ctrl+A and typing put the word back.
    {
      const g0 = d.segments[d.labeler.index].guess;
      await page.keyboard.press('Control+a');
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Tab');
      const box = (await D()).labeler;
      c.ok(g0 ? box.box === g0 && box.focused : box.box === '', `Tab takes the guess "${g0}" into the empty box (focus stays)`);
      await page.keyboard.press('Control+a');
      await page.keyboard.type(d.segments[d.labeler.index].text);
      await frames(1);
    }
    // Drag the current word's start edge 40 ms earlier on the waveform.
    {
      d = await D();
      const i = d.labeler.index;
      const s0 = d.segments[i];
      const shared = Math.abs(d.segments[i - 1].end - s0.start) < 1e-5;
      g = await geo();
      const x0 = X(g, s0.start), y = g.waveY + g.waveH / 2;
      await page.mouse.move(x0, y);
      await page.mouse.down();
      await page.mouse.move(x0 - 8, y, { steps: 2 });
      await page.mouse.move(X(g, s0.start - 0.04), y, { steps: 4 });
      await page.mouse.up();
      await frames(2);
      d = await D();
      jj = await clip(cid);
      const s1 = d.segments[i];
      const son = words(jj).find((w) => w.label === 'son');
      report.edgeDrag = { from: s0.start, to: s1.start, prevEnd: d.segments[i - 1].end, sonStart: son?.start };
      c.ok(Math.abs(s1.start - (s0.start - 0.04)) <= 0.006 && s1.start_manual && d.labeler.index === i && d.labeler.focused, `dragging word ${i + 1}'s start edge moves it (${s0.start.toFixed(3)} → ${s1.start.toFixed(3)}, manual)`);
      c.ok(!shared || (Math.abs(d.segments[i - 1].end - s1.start) < 1e-5 && d.segments[i - 1].end_manual), 'the shared edge moves the word before it too');
      c.ok(son && Math.abs(son.start - s1.start) <= 0.006, `the slice "son" starts at the new edge (${son?.start})`);
    }
    // A per-word error: a digit in one box shows on that word only.
    {
      const last = segN - 1;
      await page.keyboard.press('Escape');
      await frames(1);
      await page.click(`.word-chip[data-index="${last}"]`);
      await frames(1);
      await page.keyboard.press('Control+a');
      await page.keyboard.type('bitch5');
      await page.keyboard.press('Enter');
      await frames(2);
      d = await D();
      const chips = await page.evaluate(() => [...document.querySelectorAll('.word-chip')].map((x) => x.dataset.status));
      const marks = await page.evaluate(() => [...document.querySelectorAll('.slices-table tbody tr.word-row')].map((tr) => !!tr.querySelector('.seg-error')));
      jj = await clip(cid);
      const chipTitle = await page.getAttribute(`.word-chip[data-index="${last}"]`, 'title');
      report.segError = { chips, marks, error: d.segments[last].error, chipTitle, slices: words(jj).map((x) => x.label) };
      c.ok(!d.labeler && d.segments[last].status === 'error' && /numbers as words/.test(d.segments[last].error?.message || ''), `the digit is an error on word ${last + 1}: "${d.segments[last].error?.message}"`);
      c.ok(chips.filter((x) => x === 'error').length === 1 && chips[last] === 'error', `only that word's chip is red (${chips.join(' ')})`);
      // Labeler review finding 8: a box with a problem still wrote its slice ("bitch5", or slivers under MIN_SLICE_S).
      c.ok(!words(jj).some((x) => /bitch/.test(x.label)) && words(jj).length === 7 && marks.every((x) => !x) && /no slices until it is fixed/.test(chipTitle || ''), `that word makes no slice until it is fixed, the others keep theirs (${words(jj).map((x) => x.label).join(' ')}; "${(chipTitle || '').slice(-60)}")`);
      await t.shot('clips-1920-word-error');
      await page.keyboard.press('Control+z');
      await frames(2);
      d = await D();
      c.ok(d.segments[last].text === 'bitch' && d.segments[last].status === 'ok' && words(await clip(cid)).length === 8, 'Ctrl+Z takes the error back, and its slice');
    }
    await valid('labeler edits', cid);

    // Persistence: the clip json the project saves, read back after a reload.
    {
      const saved = await t.app(({ state }, id) => {
        const files = state.textFiles();
        const name = Object.keys(files).find((k) => k.endsWith(`clip_${id}.json`));
        return name ? (typeof files[name] === 'string' ? files[name] : JSON.stringify(files[name])) : null;
      }, cid);
      const sj = saved ? JSON.parse(saved) : null;
      c.ok(sj && Array.isArray(sj.word_segments) && sj.word_segments.length === segN && sj.word_segments.some((s) => s.start_manual) && sj.word_segments.some((s) => s.skip), `clip_${cid}.json holds the words, typed text, skips and hand edges`);
      // As the project's clip c1 (same audio, clip1.wav).
      const asC1 = JSON.parse(JSON.stringify(sj).replaceAll(`"${cid}s`, '"c1s'));
      asC1.id = 'c1';
      asC1.audio = 'clip1.wav';
      await reloadWith(asC1);
      await t.app(async ({ app }) => { await app.show('clips'); });
      await page.waitForFunction(() => window.__app.app.current?.debug?.view?.width > 300, null, { timeout: 15000 });
      await frames(3);
      const back = await clip('c1');
      c.eq(back.word_segments, sj.word_segments, 'after a reload: the same words, text, skips and manual edges');
      c.eq(words(back).map((s) => [s.label, s.start, s.end]), words(sj).map((s) => [s.label, s.start, s.end]), 'after a reload: the same slices');
      const chipTexts = await page.evaluate(() => [...document.querySelectorAll('.word-chip')].map((x) => x.textContent));
      c.eq(chipTexts.length, segN, 'the word chips are back');
      await page.click('.word-chip[data-index="2"]');
      await frames(2);
      d = await D();
      c.ok(d.labeler?.index === 2 && d.labeler.box === (sj.word_segments[2].skip ? '' : sj.word_segments[2].text) && d.labeler.focused, `clicking word 3 reopens the labeler at word 3 (${JSON.stringify(d.labeler)})`);
      c.eq(await page.textContent('.lab-progress'), `Word 3 of ${segN}`, 'progress after the reload');
      await page.keyboard.press('Escape');
      await frames(1);
    }

    // Cancel while the model loads: the envelope's words stay, labelled as such.
    {
      await useAligner('/models');
      await page.evaluate(async () => (await import('/src/speech/align/cache.js')).clearModelCache());
      const before = JSON.stringify(await clip('c1'));
      await page.click('.redetect-btn');
      await page.waitForSelector('.modal button[data-value="true"]', { timeout: 5000 });
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => window.__app.app.current.debug.alignJob?.kind === 'load' && window.__app.app.current.debug.labeler, null, { timeout: 30000, polling: 20 });
      await page.click('.align-cancel');
      await frames(2);
      d = await D();
      const src = await wordSource();
      report.cancel = { src: src.text, words: d.segments?.length };
      c.ok(!d.alignJob && d.words.source === 'envelope' && /cancelled/.test(d.words.fallbackReason || '') && /model cancelled/.test(src.text) && d.segments.length > 0, `Cancel leaves the envelope's words, labelled "${src.text}"`);
      await page.keyboard.press('Escape');
      await frames(1);
      c.eq(JSON.stringify(await clip('c1')), before, 'a detection nobody confirmed leaves the saved clip alone');
    }
  }

  if (want('ticks')) {
    await ensureClips();
    const row = (label) => page.locator(`.slices-table tbody tr.word-row:nth-child(${HAND_LABELS.indexOf(label) + 1})`);
    const tickOf = async (label) => { const jj = await clip(); return words(jj).find((s, i) => i === HAND_LABELS.indexOf(label))?.transpose_st ?? 0; };
    const r3 = row('fuck');
    await r3.locator('.tick-up').click();
    await r3.locator('.tick-up').click();
    await frames(2);
    let d = await D();
    c.ok(await tickOf('fuck') === 2 && (await r3.locator('.tick-val').textContent()) === '+2', `▲▲ ticks "fuck" to +2 (json ${await tickOf('fuck')}, shown "${await r3.locator('.tick-val').textContent()}")`);
    c.ok(d.lastAudition?.transposeSt === 2 && Math.abs(d.lastAudition.rate - 2 ** (2 / 12)) < 1e-9, `the audition plays the transposed pitch (rate ${d.lastAudition?.rate?.toFixed(4)})`);
    await page.keyboard.press('Alt+ArrowDown');
    await frames(2);
    c.eq(await tickOf('fuck'), 1, 'Alt+↓ on the selected slice: +1');
    await page.keyboard.press('Control+z');
    await frames(2);
    c.eq(await tickOf('fuck'), 2, 'Ctrl+Z undoes the tick');
    await page.keyboard.press('Control+y');
    await frames(2);
    c.eq(await tickOf('fuck'), 1, 'Ctrl+Y redoes it');
    await t.app(({ state }) => state.act('undo'));
    await frames(2);
    c.ok(await tickOf('fuck') === 2 && (await r3.locator('.tick-val').textContent()) === '+2', 'the Editor history (state.act undo) undoes it too, and the table follows');
    await t.app(({ state }) => state.act('redo'));
    await frames(2);
    c.eq(await tickOf('fuck'), 1, 'state.act redo');
    // Survives cut edits (a click-cut in "bitch", its undo) and a re-align.
    g = await geo();
    j = await clip();
    const b = words(j)[7];
    await page.mouse.click(X(g, (b.start + b.end) / 2), g.waveY + g.waveH * 0.5);
    await frames(2);
    j = await clip();
    c.ok(words(j).length === N + 1 && (words(j)[2].transpose_st ?? 0) === 1, 'a cut edit keeps the tick (regression: sliceInput dropped transpose_st)');
    await page.keyboard.press('Control+z');
    await frames(2);
    c.eq(await tickOf('fuck'), 1, 'undoing the cut keeps the tick');
    // Merging fuck|er keeps the left slice's tick; the undo gives both back.
    await r3.locator('.tick-up').click(); // fuck +2
    await page.locator('.slices-table tbody tr.word-row:nth-child(4) .tick-down').click(); // second er −1
    await frames(2);
    j = await clip();
    c.eq([words(j)[2].transpose_st, words(j)[3].transpose_st], [2, -1], 'ticks on fuck (+2) and the er after it (−1)');
    g = await geo();
    await page.mouse.click(X(g, words(j)[3].start), g.waveY + 3 + 7);
    await frames(2);
    j = await clip();
    c.ok(words(j).length === N - 1 && words(j)[2].transpose_st === 2, 'merging fuck|er keeps the left slice\'s tick');
    await page.keyboard.press('Control+z');
    await frames(2);
    j = await clip();
    c.eq([words(j).length, words(j)[2].transpose_st, words(j)[3].transpose_st], [N, 2, -1], 'undoing the merge gives each half its own tick');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await frames(2);
    c.eq([await tickOf('fuck'), (words(await clip())[3].transpose_st ?? 0)], [1, 0], 'two more undos take the two ticks back');

    await valid('ticks');
    // Persistence: written to the clip json the project saves, and read back.
    const saved = await t.app(({ state }) => {
      const files = state.textFiles();
      const name = Object.keys(files).find((k) => /clip_c1\.json$/.test(k));
      return name ? files[name] : null;
    });
    const parsed = saved ? JSON.parse(typeof saved === 'string' ? saved : JSON.stringify(saved)) : null;
    c.ok(parsed && words(parsed)[2].transpose_st === 1, 'the tick is written to clip_c1.json');
    await t.app(({ state }, json) => state.setClipJson(json), parsed);
    await frames(3);
    c.ok((await r3.locator('.tick-val').textContent()) === '+1', 'reloaded from the saved json, the table shows +1');
    // The render plan takes it on top of the pitch target.
    const plan = await t.app(({ state }) => {
      const sid = state.clipById('c1').json.syllables.filter((s) => (s.kind ?? 'word') === 'word')[2].id;
      state.edit('e2e place', (p) => { p.events = p.events.filter((e) => !(e.voice === 1 && e.pos === 0)); p.events.push({ type: 'place', voice: 1, pos: 0, syllable: sid }); });
      const e = state.plan.find((x) => x.key === '1@0');
      return e ? { transposeSt: e.pitch?.transposeSt, shift: e.pitch?.shift, baseShift: e.pitch?.baseShift } : null;
    });
    report.tickPlan = plan;
    c.ok(plan && plan.transposeSt === 1 && plan.shift === plan.baseShift + 1, `the render plan shifts the placement by its syllable's tick (${JSON.stringify(plan)})`);
    await t.shot('clips-1920-ticks');
    // Regression (review major 2): Ctrl+Z on a tick in Clips pushed an
    // inverse Editor entry, so the Editor's next undo put the tick back.
    {
      await ensureClips();
      const rs = row('son'), rf = row('fuck');
      await rs.locator('.tick-up').click();
      await rf.locator('.tick-up').click();
      await frames(2);
      c.eq([await tickOf('son'), await tickOf('fuck')], [1, 1], 'ticks on son and fuck');
      await page.keyboard.press('Control+z');
      await frames(2);
      c.eq(await tickOf('fuck'), 0, 'Clips Ctrl+Z undoes the fuck tick');
      await t.app(({ state }) => state.act('undo'));
      await frames(2);
      c.eq([await tickOf('son'), await tickOf('fuck')], [0, 0], 'the Editor undo after it undoes the son tick, not the fuck tick again');
      await t.app(({ state }) => { state.act('redo'); state.act('redo'); });
      await frames(2);
      c.eq([await tickOf('son'), await tickOf('fuck')], [1, 1], 'two Editor redos bring both back');
    }
    {
      await ensureClips();
      const rs = row('son'), rf = row('fuck');
      await rs.locator('.tick-up').click();
      await rf.locator('.tick-up').click();
      await frames(2);
      await t.app(({ state }) => state.act('undo'));
      await frames(2);
      c.eq([await tickOf('son'), await tickOf('fuck')], [1, 0], 'Editor undo first takes the fuck tick back');
      const depth = (await D()).undoDepth;
      await page.keyboard.press('Control+z');
      await frames(2);
      c.ok(await tickOf('fuck') === 0 && await tickOf('son') === 0 && (await D()).undoDepth === depth - 2, 'then Clips Ctrl+Z passes over the already-undone tick and undoes the son tick');
      await page.keyboard.press('Control+y');
      await page.keyboard.press('Control+y');
      await frames(2);
      c.eq([await tickOf('son'), await tickOf('fuck')], [1, 1], 'two Clips Ctrl+Y redo both');
      await t.app(({ state }) => state.act('undo'));
      await frames(2);
      c.eq([await tickOf('son'), await tickOf('fuck')], [1, 0], 'and the Editor history agrees: its undo takes the fuck tick back');
    }
  }

  // ---- 7. 1366×768, timing, errors ------------------------------------------------------
  if (want('layout')) {
    await ensureClips();
    await t.app(({ app }) => app.current.selectClip('c1'));
    await frames(2);
    const timings = await page.evaluate(() => window.__app.app.current.debug.view.drainTimings());
    const st = timings.static.slice(2).sort((a, b) => a - b);
    report.staticDrawMs = { n: st.length, p50: st[Math.floor(st.length / 2)], p95: st[Math.floor(st.length * 0.95)], max: st[st.length - 1] };
    await page.setViewportSize({ width: 1366, height: 768 });
    await frames(4);
    await t.shot('clips-1366-c1');
    const fit = await page.evaluate(() => {
      const s = document.querySelector('.clips-screen');
      const v = window.__app.app.current.debug.view;
      return { scrollH: s.scrollHeight, clientH: s.clientHeight, toolsH: document.querySelector('.clips-tools').getBoundingClientRect().height, waveH: v.layout.wave.h, tableH: document.querySelector('.slices-table-wrap').getBoundingClientRect().height };
    });
    report.at1366 = fit;
    c.ok(fit.scrollH <= fit.clientH + 1, `1366×768: the screen fits without scrolling (${fit.scrollH} ≤ ${fit.clientH})`);
    c.ok(fit.waveH >= 120, `1366×768: waveform ${fit.waveH} px tall`);
    // Regression (accept M2 nit): the whole example clip's table is visible
    // without scrolling, and the Level column does not push it sideways.
    const rows = await page.evaluate(() => {
      const w = document.querySelector('.slices-table-wrap');
      const box = w.getBoundingClientRect();
      const trs = [...w.querySelectorAll('tbody tr')];
      return { rowH: trs.map((tr) => Math.round(tr.getBoundingClientRect().height)), headH: Math.round(w.querySelector('thead').getBoundingClientRect().height), n: trs.length, visible: trs.filter((tr) => { const r = tr.getBoundingClientRect(); return r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5; }).length, scrollW: w.scrollWidth, clientW: w.clientWidth };
    });
    report.at1366.rows = rows;
    c.ok(rows.n === N && rows.visible === N, `1366×768: all ${rows.n} slice rows visible (${rows.visible})`);
    c.ok(rows.scrollW <= rows.clientW + 1, `1366×768: the slice table fits its width (${rows.scrollW} ≤ ${rows.clientW})`);
    const gg = await geo();
    const ro = await readoutAt(gg.left + gg.width * 0.5, gg.waveY + gg.waveH * 0.5);
    report.at1366.readout = ro;
    c.ok(ro.text.endsWith(' s') && ro.right <= 1366 && ro.w > 0, `1366×768: readout visible ("${ro.text}", right edge ${ro.right})`);
    const hintsOf = (sel) => page.evaluate((s) => {
      const list = document.querySelector(s);
      const box = list.getBoundingClientRect();
      // .hint-wide is for 1500 px and wider (the Ticks column and the Detect button name those keys here).
      const cut = [...list.querySelectorAll('.hint:not(.hint-wide)')].filter((x) => { const r = x.getBoundingClientRect(); return r.right > box.right + 0.5 || r.bottom > box.bottom + 0.5 || r.width === 0; }).map((x) => x.textContent);
      return { n: list.querySelectorAll('.hint:not(.hint-wide)').length, cut, scrollW: list.scrollWidth, clientW: list.clientWidth, rows: new Set([...list.querySelectorAll('.hint:not(.hint-wide)')].map((x) => Math.round(x.getBoundingClientRect().top))).size };
    }, sel);
    const hints = await hintsOf('.clips-hints .slice-hints');
    report.at1366.hints = hints;
    c.ok(hints.cut.length === 0 && hints.scrollW <= hints.clientW + 1, `1366×768: all ${hints.n} hints visible on ${hints.rows} row(s)${hints.cut.length ? ` (cut: ${hints.cut.join(', ')})` : ''}`);
    // Regression (accept M2 nit, second review): the hints bar wrapped to 2
    // rows at 1366×768; with the short key names it is one line.
    c.ok(hints.rows === 1, `1366×768: the hints bar is one line (${hints.rows} row(s))`);
    // The words and tick controls fit beside the rest at 1366×768.
    const ctl = await page.evaluate(() => {
      const r = (sel) => { const e = document.querySelector(sel); if (!e || e.closest('.hidden')) return null; const b = e.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), w: Math.round(b.width) }; };
      const ticks = [...document.querySelectorAll('.slices-table tbody tr')].map((tr) => tr.querySelector('.tick-up')?.getBoundingClientRect().right ?? 0);
      const wrap = document.querySelector('.slices-table-wrap').getBoundingClientRect();
      return { detect: r('.detect-btn'), strip: r('.word-strip'), tools: Math.round(document.querySelector('.clips-tools').getBoundingClientRect().height), tickRight: Math.max(...ticks), wrapRight: wrap.right };
    });
    report.at1366.controls = ctl;
    c.ok(ctl.detect && ctl.detect.right <= 1366 && ctl.strip && ctl.strip.w >= 250 && ctl.tickRight > 0 && ctl.tickRight <= ctl.wrapRight, `1366×768: Detect words, the words and every row's ticks are on screen (${JSON.stringify(ctl)})`);

    // The same clip with words, labeler closed then open.
    await t.app(async ({ state }) => {
      const { buildClip } = await import('/src/speech/clip.js');
      const c1 = state.clipById('c1');
      const j = c1.json;
      const w = j.syllables;
      const segs = [[0, 1, 'mother'], [2, 3, 'fucker'], [4, 4, 'son'], [5, 5, 'of'], [6, 6, 'a'], [7, 7, 'bitch']].map(([a, b, text]) => ({ start: w[a].start, end: w[b].end, text, guess: text.slice(0, 3) }));
      const built = buildClip({ id: j.id, audio: j.audio, sampleRate: c1.buffer.sampleRate, transcript: undefined, slices: w.map((s) => ({ start: s.start, end: s.end, kind: 'word' })), mono: c1.mono, wordSegments: segs, wordSource: 'aligner' });
      state.setClipJson({ ...j, ...built });
    });
    await frames(3);
    const withWords = await page.evaluate(() => { const sc = document.querySelector('.clips-screen'); return { scrollH: sc.scrollHeight, clientH: sc.clientHeight, chips: document.querySelectorAll('.word-chip').length, toolsH: Math.round(document.querySelector('.clips-tools').getBoundingClientRect().height), right: Math.round(Math.max(...[...document.querySelector('.clips-tools').children].filter((x) => !x.closest('.hidden')).map((x) => x.getBoundingClientRect().right))) }; });
    report.at1366.withWords = withWords;
    c.ok(withWords.chips === 6 && withWords.scrollH <= withWords.clientH + 1 && withWords.right <= 1366, `1366×768: a clip with words (chips, source chip, Label words) fits (${JSON.stringify(withWords)})`);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('l');
    await page.waitForFunction(() => !!window.__app.app.current.debug.labeler, null, { timeout: 5000 });
    await frames(3);
    await t.shot('clips-1366-labeler');
    const lab = await page.evaluate(() => {
      const sc = document.querySelector('.clips-screen');
      const q = document.querySelector('.labeler');
      const b = q.getBoundingClientRect();
      const kids = [...q.querySelectorAll('button, input, .lab-progress')].map((x) => x.getBoundingClientRect());
      return { scrollH: sc.scrollHeight, clientH: sc.clientHeight, h: Math.round(b.height), rows: new Set(kids.map((r) => Math.round(r.top / 8))).size, right: Math.round(Math.max(...kids.map((r) => r.right))), waveH: window.__app.app.current.debug.view.layout.wave.h, table: !document.querySelector('.slices-table-wrap').classList.contains('hidden') };
    });
    report.at1366.labeler = lab;
    c.ok(lab.scrollH <= lab.clientH + 1 && lab.right <= 1366 && lab.h <= 56 && lab.waveH >= 160 && !lab.table, `1366×768 with the labeler open: one row, everything on screen, the waveform takes the table's room (${JSON.stringify(lab)})`);
    const lh = await hintsOf('.clips-hints .label-hints');
    report.at1366.labelHints = lh;
    c.ok(lh.cut.length === 0 && lh.rows === 1, `1366×768: the labeler's ${lh.n} hints on one row${lh.cut.length ? ` (cut: ${lh.cut.join(', ')})` : ''}`);
    await page.keyboard.press('Escape');
    await frames(2);
    await ensureClips();

    // The transient model UI at its longest: the progress line with the
    // longest word-source chip, then the model's offer. The screen must
    // still fit and keep its 8 rows.
    for (const show of ['progress', 'pending']) {
      const r = await page.evaluate((what) => {
        const q = (sel) => document.querySelector(sel);
        if (what === 'progress') {
          q('.align-status').classList.remove('hidden');
          q('.align-text').textContent = 'Downloading speech model 120.5 MB / 241.5 MB';
          q('.word-source').classList.remove('hidden');
          q('.word-source').textContent = 'Words: envelope (model unavailable) · 12 uncertain';
        } else {
          q('.pending-bar').classList.remove('hidden');
          q('.pending-text').textContent = 'The speech model found 14 words (the envelope found 11 words). Use the model\'s words? The boxes are prefilled again from what you typed.';
        }
        const sc = q('.clips-screen');
        const w = q('.slices-table-wrap').getBoundingClientRect();
        const rows = [...document.querySelectorAll('.slices-table tbody tr')].filter((tr) => { const b = tr.getBoundingClientRect(); return b.top >= w.top - 0.5 && b.bottom <= w.bottom + 0.5; }).length;
        const list = q('.clips-hints .slice-hints');
        const hintRows = new Set([...list.querySelectorAll('.hint:not(.hint-wide)')].map((x) => Math.round(x.getBoundingClientRect().top))).size;
        return { scrollH: sc.scrollHeight, clientH: sc.clientHeight, rows, hintRows, toolsH: Math.round(q('.clips-tools').getBoundingClientRect().height), right: Math.round(Math.max(...[...q('.clips-tools').children, q('.pending-bar')].filter((x) => !x.classList.contains('hidden')).map((x) => x.getBoundingClientRect().right))) };
      }, show);
      await frames(2);
      const waveH = await page.evaluate(() => window.__app.app.current.debug.view.layout.wave.h);
      report.at1366[`with_${show}`] = { ...r, waveH };
      c.ok(r.scrollH <= r.clientH + 1 && r.rows === N && r.hintRows === 1 && r.right <= 1366 && waveH >= 100, `1366×768 with the ${show} UI showing: fits (${JSON.stringify({ ...r, waveH })})`);
      await t.app(({ app }) => app.current.selectClip('c1', { keepView: true }));
      await page.evaluate(() => { for (const sel of ['.align-status', '.pending-bar']) document.querySelector(sel).classList.add('hidden'); });
      await frames(2);
    }
    // The longest word-source chips show whole.
    {
      const r = await page.evaluate(async () => {
        const { wordSourceState } = await import('/src/ui/screens/clips.js');
        const texts = [
          wordSourceState({ source: 'envelope', fallbackReason: 'the speech model is unavailable: no WebGPU or WebAssembly', low: 12 }).text,
          wordSourceState({ source: 'envelope', fallbackReason: 'the speech model is loading', loading: true, low: 3 }).text,
          wordSourceState({ source: 'aligner', model: 'hubert-large-q4', low: 12 }).text,
        ];
        const e = document.querySelector('.word-source');
        const was = { text: e.textContent, hidden: e.classList.contains('hidden') };
        const out = [];
        for (const t of texts) {
          e.classList.remove('hidden');
          e.textContent = t;
          const sc = document.querySelector('.clips-screen');
          out.push({ t, clipped: e.scrollWidth > e.clientWidth + 1, right: Math.round(e.getBoundingClientRect().right), fits: sc.scrollHeight <= sc.clientHeight + 1 });
        }
        e.textContent = was.text;
        e.classList.toggle('hidden', was.hidden);
        return out;
      });
      report.at1366.longChips = r;
      c.ok(r.every((x) => !x.clipped && x.right <= 1366 && x.fits), `1366×768: the longest chips show whole (${r.map((x) => `"${x.t}"${x.clipped ? ' CLIPPED' : ''}`).join(', ')})`);
    }
    if (await page.locator('.clip-tab[data-clip="c2"]').count()) {
      await page.click('.clip-tab[data-clip="c2"]');
      await frames(3);
      await t.shot('clips-1366-vox');
    }
    // The next step of the journey: 'Next: Setup →' in the header (the Song screen has 'Next: Clips →').
    const nb = await page.evaluate(() => {
      const b = document.querySelector('.clips-screen .clips-bar .next-btn');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const bar = document.querySelector('.clips-bar').getBoundingClientRect();
      return { text: b.textContent, right: r.right, top: r.top, w: r.width, h: r.height, barTop: bar.top, barBottom: bar.bottom };
    });
    report.at1366.next = nb;
    c.ok(nb && nb.text === 'Next: Setup →' && nb.w > 0 && nb.right <= 1366 && nb.top >= nb.barTop - 1 && nb.top + nb.h <= nb.barBottom + 1, `1366×768: 'Next: Setup →' sits in the clips header (${JSON.stringify(nb)})`);
    await page.click('.clips-bar .next-btn');
    await page.waitForFunction(() => document.querySelector('.setup-screen, section.screen.setup') && !document.querySelector('.clips-screen')?.offsetParent, null, { timeout: 5000 }).catch(() => {});
    const shown = await page.evaluate(() => ({ tab: document.querySelector('[aria-current="page"], .tab.active, nav .active')?.textContent?.trim() || null, setupShown: !!document.querySelector('.setup-screen')?.offsetParent }));
    c.ok(shown.setupShown, `the Next button opens the Setup screen (${JSON.stringify(shown)})`);
  }

  // onnxruntime-web prints its own warnings through console.error ("[W:onnxruntime ...]").
  const errors = t.errors().filter((l) => !/\[W:onnxruntime/.test(l));
  c.eq(errors, [], 'no console errors');
  fs.writeFileSync(path.join(OUT, 'clips-report.json'), `${JSON.stringify(report, null, 1)}\n`);
  console.log(JSON.stringify(report));
} catch (e) {
  console.error(e);
  c.ok(false, `threw: ${e.message}`);
  if (t) { try { await t.shot('clips-failure'); } catch { /* page gone */ } console.log(t.logs.slice(-20).join('\n')); }
} finally {
  if (t) await t.close();
  c.done();
}
