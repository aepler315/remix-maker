#!/usr/bin/env node
// e2e for the slice editor (src/ui/screens/clips.js), milestone 2: "the
// example clip becomes 8 labeled, correctly bounded syllables in under a
// minute". Real Chrome, real mouse and keyboard on the shared TimelineView.
//
//   1. Start from the automatic proposal (fixtures/clip_c1_auto.json) and
//      reach the hand cuts (fixtures/clip_c1.json) with clicks, × clicks and a
//      drag; count the actions; every boundary within 30 ms of the hand cuts.
//   2. Undo / redo, Delete on a selected cut, slice audition from the label
//      strip, f0 override by note name and Hz (and clearing it), anchor drag.
//   3. Region slice by drag-select + A, renamed in the table; placements follow
//      a region inserted mid-clip (ids renumber).
//   4. Tap-to-split with scripted key taps at ½× (Replace) and 1× (Merge).
//   5. Transcript relabelling and the mismatch indicator; Re-propose cuts.
//   6. Add clip (vox_full.wav + transcript), phrase markers, Tab between clips.
//   7. Screenshots at 1920×1080 and 1366×768; no console errors.
//
//   node tools/e2e/clips.mjs [--headed]
import fs from 'node:fs';
import path from 'node:path';
import { openFixtureProject, checker, ROOT, OUT } from './lib.mjs';

// E2E_PORT or --port=N lets a fixer run this beside the track's own run on 8344.
const PORT = Number(process.argv.find((a) => a.startsWith('--port='))?.slice(7)) || Number(process.env.E2E_PORT) || 8344;
// --only=base,align,fallback,suggest,ticks,layout runs some sections (default: all).
// base is sections 1-6 (no model); align/fallback/suggest load the real aligner
// model from the local models/ mirror (gitignored, see tools/eval-align.mjs).
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',').filter(Boolean) || null;
const want = (s) => !ONLY || ONLY.includes(s);
const TRUTH = JSON.parse(fs.readFileSync(path.join(ROOT, '.smoke/accept/m2-truth/truth.json'), 'utf8')).syllables;
const HEADED = process.argv.includes('--headed');
const TOL_S = 0.030;
const c = checker('clips');
const report = { port: PORT };
const HAND = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/clip_c1.json'), 'utf8'));
const AUTO = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/clip_c1_auto.json'), 'utf8'));
const WHISPER = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/vox_align_whisper.json'), 'utf8'));
const HAND_LABELS = HAND.syllables.map((s) => s.label);
const HAND_CUTS = HAND.syllables.slice(1).map((s) => s.start);
const AUTO_CUTS = AUTO.syllables.filter((s) => (s.kind ?? 'word') === 'word').slice(1).map((s) => s.start);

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
const PLAN = handPlan(AUTO_CUTS, HAND_CUTS, TOL_S);
const HAND_START = HAND.syllables[0].start;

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
  // Sections 1-6 run the aligner-free flow: the aligner is a stub whose model
  // never loads, so Propose falls back to the envelope (that is the fallback
  // check of section 5) and adding vox_full in 6 does not start a model run.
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

  // ---- 5. transcript, Re-propose -----------------------------------------------------
  {
    await page.click('input.transcript', { clickCount: 3 });
    await page.keyboard.press('Control+a');
    await page.keyboard.type('moth.er fuck.er son of bitch');
    await frames(2);
    j = await clip();
    const chip = await page.textContent('.count-chip');
    c.ok(words(j)[6].label === 'bitch' && words(j)[7].label === '' && chip.includes('1 unlabeled'), `typing re-labels in order; "${chip}"`);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+z');
    await frames(2);
    j = await clip();
    c.ok(j.transcript === HAND.transcript && JSON.stringify(j.syllables) === JSON.stringify(handJson.syllables), 'one Ctrl+Z undoes the whole typing burst');
    // The hand cuts of section 1 make Propose ask whether to keep them.
    const handBefore = (await page.evaluate(() => window.__app.app.current.debug.hand)).length;
    await page.click('.repropose-btn');
    // With hand cuts it asks keep-or-all; without, the fixture's saved cuts
    // (no proposal of this session) make it ask before replacing them.
    await page.waitForSelector('.modal button[data-value="all"]', { timeout: 5000 });
    const askText = await page.textContent('.modal');
    c.ok(handBefore ? /Keep my/.test(askText) : /Replace the saved cuts/.test(askText), `Propose asks first (${handBefore} hand cut(s)): "${askText.slice(0, 60)}…"`);
    await page.click('.modal button[data-value="all"]');
    await page.waitForFunction(() => window.__app.app.current.debug.align?.source && !window.__app.app.current.debug.alignJob, null, { timeout: 15000 });
    await frames(2);
    const rc = cutsOf(await clip());
    report.reproposed = rc;
    c.ok(rc.length === 7 && rc.every((x, i) => near(x, AUTO.syllables[i + 1].start, 0.005)), `Propose with no model falls back to the envelope proposal (${rc.map((x) => x.toFixed(3)).join(' ')})`);
    const src = await page.evaluate(() => { const e = document.querySelector('.cut-source'); return { text: e.textContent, title: e.title, hidden: e.classList.contains('hidden'), source: e.dataset.source }; });
    report.fallbackChip = src;
    c.ok(!src.hidden && src.source === 'envelope' && /envelope \(aligner unavailable\)/.test(src.text) && /model unavailable \(e2e stub\)/.test(src.title), `fallback is labelled: "${src.text}" / "${src.title}"`);
    const k = await chipState();
    c.ok(!k.text.includes('✓') && !k.cls.includes('good') && k.reviewed < N, `a fresh proposal is not reviewed: no ✓ ("${k.text}", ${k.reviewed}/${N})`);
    await page.keyboard.press('Control+z');
    await frames();
  }

  // ---- 6. add a clip -----------------------------------------------------------------
  {
    await page.click('.add-clip-btn');
    await page.setInputFiles('#clip-file-input', path.join(ROOT, 'fixtures/vox_full.wav'));
    const text = WHISPER.map((p) => p.t.toLowerCase()).join(' ');
    await page.fill('.add-transcript', text);
    await frames(2);
    c.ok(await page.isEnabled('.add-go'), 'Add clip is enabled once a file is chosen');
    await t.shot('clips-1920-add-panel');
    const t2 = Date.now();
    await page.click('.add-go');
    await page.waitForFunction(() => window.__app.state.clips.length === 2 && window.__app.app.current.debug.clipId === 'c2', null, { timeout: 30000 });
    report.addClipMs = Date.now() - t2;
    await frames(3);
    const j2 = await clip('c2');
    const phrases = new Set(j2.syllables.map((s) => s.phrase)).size;
    report.addClip = { slices: j2.syllables.length, labels: j2.transcript.split(/\s+/).length, phrases };
    c.ok(j2.syllables.length > 20 && phrases > 3, `vox_full.wav added as c2: ${j2.syllables.length} slices, ${phrases} phrases`);
    await valid('Add clip', 'c2');
    c.ok(await t.app(({ state }) => state.project.clips.includes('clip_c2.json')), 'the new clip is listed in project.clips');
    c.eq(await page.locator('.clip-tab').count(), 2, 'the picker lists both clips');
    await t.shot('clips-1920-vox');
    await page.keyboard.press('Tab');
    await frames(2);
    c.eq((await dbg()).clipId, 'c1', 'Tab switches to the next clip');
  }
  } // base

  // ---- aligner sections (owner decision 2026-12-18) ------------------------------------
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
  const D = () => page.evaluate(() => { const d = window.__app.app.current.debug; return { align: d.align, alignJob: d.alignJob, hand: d.hand, handAdded: d.handAdded, pending: d.pending, suggestion: d.suggestion, lastAudition: d.lastAudition, undoDepth: d.undoDepth, selection: d.selection }; });
  const chip = () => page.evaluate(() => { const e = document.querySelector('.cut-source'); return { text: e.textContent, title: e.title, hidden: e.classList.contains('hidden'), source: e.dataset.source || null, stale: e.dataset.stale, low: Number(e.dataset.low) }; });
  const idle = (ms = 240000) => page.waitForFunction(() => !window.__app.app.current.debug.alignJob, null, { timeout: ms, polling: 100 });
  /** Click Propose / Re-align; answer the keep-or-all question when it comes. */
  // A clip whose cuts no proposal of this session made asks 'Replace the
  // saved cuts?' (only 'all'); with hand cuts it asks keep-or-all.
  const propose = async (choice = 'keep') => {
    const hand = (await D()).hand.length;
    const saved = !(await D()).align && (await clip()).syllables.filter((s) => (s.kind ?? 'word') === 'word').length >= 2;
    await page.click('.repropose-btn');
    if (!hand && !saved) return false;
    const pick = hand ? choice : 'all';
    await page.waitForSelector(`.modal button[data-value="${pick}"]`, { timeout: 5000 });
    await page.click(`.modal button[data-value="${pick}"]`);
    return !!hand;
  };
  const useAligner = (baseUrl) => t.app(async ({ state }, base) => {
    const { AlignerClient } = await import('/src/speech/align/index.js');
    window.__realAligner ??= null;
    state.services.aligner?.dispose?.();
    state.services.aligner = new AlignerClient({ baseUrl: base });
    if (base === '/models') window.__realAligner = state.services.aligner;
  }, baseUrl);
  /** Errors (ms) of speech start, the 7 cuts and speech end against truth.json. */
  const truthErrors = (jj) => {
    const ws = words(jj);
    const got = [...ws.map((s) => s.start), ws[ws.length - 1].end];
    const want = [...TRUTH.map((s) => s.start), TRUTH[TRUTH.length - 1].end];
    return got.length === want.length ? got.map((x, i) => Math.round((x - want[i]) * 1000)) : null;
  };

  if (want('align') || want('fallback') || want('suggest') || want('ticks')) await ensureClips();

  if (want('align')) {
    await useAligner('/models');
    const cached = () => page.evaluate(async () => {
      const { isModelCached } = await import('/src/speech/align/cache.js');
      const { modelUrl, DEFAULT_MODEL } = await import('/src/speech/align/models.js');
      return isModelCached(modelUrl(DEFAULT_MODEL, '/models'));
    });
    await page.evaluate(async () => (await import('/src/speech/align/cache.js')).clearModelCache());
    c.eq(await cached(), false, 'the browser cache starts without the model');
    // Cancel: the status shows at once (phase 'start'); Cancel, clicked in the
    // same task as Propose, lands long before the 241 MB download ends.
    const before = JSON.stringify((await clip()).syllables);
    if ((await D()).hand.length) throw new Error('the align section expects no hand cuts on the fixture clip');
    // The fixture's cuts were saved, not proposed here: Propose asks first
    // (review finding: a reload forgot the hand cuts and Propose replaced them).
    await page.click('.repropose-btn');
    await page.waitForSelector('.modal button[data-value="all"]', { timeout: 5000 });
    c.ok(/Replace the saved cuts/.test(await page.textContent('.modal')) && !(await page.$('.modal button[data-value="keep"]')), 'saved cuts of unknown origin: Propose asks before replacing them');
    await page.click('.modal button[data-value="null"]');
    await frames(2);
    c.ok(JSON.stringify((await clip()).syllables) === before && !(await D()).alignJob, 'Cancel there leaves the saved cuts alone');
    await page.evaluate(() => new Promise((resolve) => {
      document.querySelector('.repropose-btn').click();
      const iv0 = setInterval(() => {
        const b = document.querySelector('.modal button[data-value="all"]');
        if (b) { clearInterval(iv0); b.click(); }
      }, 2);
      const iv = setInterval(() => {
        if (document.querySelector('.align-status:not(.hidden)')) { clearInterval(iv); document.querySelector('.align-cancel').click(); resolve(); }
      }, 2);
    }));
    await frames(2);
    await sleep(1500); // a terminated worker writes nothing more
    let d = await D();
    c.ok(!d.alignJob && JSON.stringify((await clip()).syllables) === before && await page.isHidden('.align-status'), 'Cancel stops the aligner load; the cuts are unchanged');
    c.eq(await cached(), false, 'a cancelled download is not cached');
    // Cold load: a fresh browser profile has nothing in Cache Storage.
    const tCold = Date.now();
    await propose('all');
    await page.waitForSelector('.align-status:not(.hidden) progress.align-bar', { timeout: 5000 });
    const shot = await t.shot('clips-1920-align-loading');
    await idle();
    report.alignColdMs = Date.now() - tCold;
    const all = await page.evaluate(() => window.__app.app.current.debug.alignLog);
    const log = all.filter((x) => x.job === all[all.length - 1].job);
    const dl = log.filter((x) => x.phase === 'download');
    if (process.env.E2E_DUMP_LOG) fs.writeFileSync(path.join(OUT, 'clips-align-log.json'), JSON.stringify(log, null, 1));
    report.alignProgress = { events: log.length, downloads: dl.length, first: dl[0] || null, last: dl[dl.length - 1] || null, phases: [...new Set(log.map((x) => x.phase))], shot };
    c.ok(dl.length >= 2 && dl.some((x) => x.loaded > 0 && x.loaded < x.total) && dl.every((x) => x.shown && x.cached === false) && /MB \/ 241\.5 MB/.test(dl[dl.length - 1].text) && log.filter((x) => x.phase === 'start').length === 1,
      `cold model load shows download progress with the size (${dl.length} updates, last "${dl[dl.length - 1]?.text}")`);
    c.ok(report.alignProgress.phases.includes('compile') && report.alignProgress.phases.includes('align'), `progress goes download → compile → align (${report.alignProgress.phases.join(', ')})`);
    c.eq(await cached(), true, 'the downloaded model is in the browser cache');
    d = await D();
    j = await clip();
    const err = truthErrors(j);
    report.alignClip1 = { errMs: err, backend: d.align?.backend, model: d.align?.model, ms: d.align?.ms, conf: d.align?.conf, coldMs: report.alignColdMs };
    c.ok(d.align?.source === 'aligner', `the cuts come from the aligner (${d.align?.source}, ${d.align?.backend})`);
    const w30 = err ? err.filter((e) => Math.abs(e) <= 30).length : 0;
    c.ok(err && w30 >= 7 && err.every((e) => Math.abs(e) <= 50), `clip1 aligned within the aligner track's tolerance: ${w30}/9 within 30 ms, max ${err ? Math.max(...err.map(Math.abs)) : '–'} ms (${err?.join(' ')})`);
    c.eq(words(j).map((s) => s.label), HAND_LABELS, 'aligned slices carry the transcript labels');
    await valid('Align cuts');
    const ch = await chip();
    report.alignChip = ch;
    const badges = await page.$$eval('.slices-table .conf', (els) => els.map((e) => ({ text: e.textContent, low: e.classList.contains('low') })));
    report.alignBadges = badges;
    c.ok(!ch.hidden && ch.source === 'aligner' && /^Cuts: aligner/.test(ch.text) && /HuBERT/.test(ch.title), `the chip says which method made the cuts ("${ch.text}")`);
    c.ok(badges.length === N && badges.filter((b) => b.low).length === ch.low, `per-syllable confidence on every row, ${ch.low} flagged low (${badges.map((b) => b.text).join(' ')})`);
    await t.shot('clips-1920-aligned');
    // A transcript edit marks the alignment stale and never re-aligns by itself.
    const aligned = JSON.stringify(words(j).map((s) => [s.start, s.end]));
    await page.click('input.transcript', { clickCount: 3 });
    await page.keyboard.type('mother fucker son of a bitch');
    await frames(3);
    await sleep(400);
    const st = await chip();
    j = await clip();
    c.ok(st.stale === 'true' && /transcript changed/.test(st.text) && JSON.stringify(words(j).map((s) => [s.start, s.end])) === aligned && !(await D()).alignJob,
      `a transcript edit only flags the cuts ("${st.text}"); nothing re-aligns until asked`);
    c.eq(await page.textContent('.repropose-btn'), 'Re-align', 'the button offers Re-align');
    // Re-align on the user's word: "mother" splits by the syllabifier; the same 8 syllables.
    await page.keyboard.press('Escape');
    await propose('all');
    await idle(60000);
    d = await D();
    j = await clip();
    report.realignTyped = { errMs: truthErrors(j), emissionsMs: d.align?.ms };
    c.ok(d.align?.source === 'aligner' && words(j).length === N && (await chip()).stale === 'false', `Re-align with "mother fucker" (syllabifier split) gives ${words(j).length} slices: ${words(j).map((s) => s.label).join(' ')}`);
    // A hand-moved cut survives a re-align unless the user re-aligns all.
    g = await geo();
    const third = cutsOf(j)[2];
    await page.mouse.click(X(g, third), g.waveY + g.waveH * 0.5);
    await frames();
    for (let k = 0; k < 6; k++) await page.keyboard.press('ArrowRight');
    await frames(2);
    const moved = cutsOf(await clip())[2];
    d = await D();
    c.ok(Math.abs(moved - third - 0.03) < 0.003 && d.hand.some((x) => Math.abs(x - moved) < 0.002), `nudged cut ${third.toFixed(3)} → ${moved.toFixed(3)} s is a hand cut`);
    const askedKeep = await propose('keep');
    await idle(60000);
    const keptCuts = cutsOf(await clip());
    c.ok(askedKeep && keptCuts.some((x) => Math.abs(x - moved) < 0.002) && keptCuts.length === 7, `Re-align (keep) asks, and keeps the hand cut at ${moved.toFixed(3)} s`);
    c.ok((await chip()).title.includes('1 cut you placed or moved by hand kept'), 'the chip says a hand cut was kept');
    await propose('all');
    await idle(60000);
    const allCuts = cutsOf(await clip());
    c.ok(!allCuts.some((x) => Math.abs(x - moved) < 0.002) && Math.abs(allCuts[2] - third) < 0.003 && (await D()).hand.length === 0, `Re-align all puts it back (${allCuts[2].toFixed(3)} s) and forgets the hand cuts`);
    // Regression (review major 1): a cut clicked INTO the last slice, then
    // Re-align (keep), replaced the proposed speech end and cut ~300 ms of
    // "bitch" off while the chip said the hand cut was kept.
    {
      let jj = await clip();
      const ws = words(jj), last = ws[ws.length - 1];
      const endBefore = last.end, abCut = last.start;
      g = await geo();
      const tCut = last.start + (last.end - last.start) * 0.62;
      await page.mouse.click(X(g, tCut), g.waveY + g.waveH * 0.5);
      await frames(2);
      const added = cutsOf(await clip()).find((x) => Math.abs(x - tCut) < 0.01);
      d = await D();
      c.ok(added !== undefined && d.handAdded?.some((x) => Math.abs(x - added) < 0.002), `a cut clicked into "${last.label}" at ${added?.toFixed(3)} s is an added hand cut`);
      const asked = await propose('keep');
      await idle(60000);
      jj = await clip();
      const ws2 = words(jj), cuts2 = cutsOf(jj);
      const ch = await chip();
      report.keepAdded = { endBefore, endAfter: ws2[ws2.length - 1].end, slices: ws2.length, added, chip: ch.text };
      c.ok(asked && Math.abs(ws2[ws2.length - 1].end - endBefore) < 0.003 && Math.abs(ws2[0].start - ws[0].start) < 0.003, `Keep never moves the speech span (end ${endBefore.toFixed(3)} → ${ws2[ws2.length - 1].end.toFixed(3)} s)`);
      c.ok(ws2.length === N + 1 && cuts2.some((x) => Math.abs(x - added) < 0.002) && cuts2.some((x) => Math.abs(x - abCut) < 0.003), `the added cut is an extra slice and the proposed a|bitch cut stays (${ws2.length} slices)`);
      c.ok(/1 cut you placed or moved by hand kept/.test(ch.title) && !/dropped/.test(ch.text), `the chip's kept count is true ("${ch.text}")`);
      await propose('all');
      await idle(60000);
      c.eq(words(await clip()).length, N, 'Re-align all drops the extra cut again');
    }
  }

  if (want('fallback')) {
    if (!want('align')) await useAligner('/models');
    // A word the model cannot spell: the envelope, the token named and selected.
    await page.click('input.transcript', { clickCount: 3 });
    await page.keyboard.type('moth.er fuck.er son of a 2');
    await page.keyboard.press('Escape');
    await frames(2);
    await propose('all');
    await idle();
    let d = await D();
    const ch = await chip();
    const sel = await page.evaluate(() => { const i = document.querySelector('input.transcript'); return i.value.slice(i.selectionStart, i.selectionEnd); });
    report.fallbackToken = { chip: ch, selected: sel, reason: d.align?.fallbackReason };
    c.ok(d.align?.source === 'envelope' && d.align?.token === '2' && /cannot spell "2"/.test(ch.text) && sel === '2', `a digit falls back to the envelope and names the token ("${ch.text}", selected "${sel}")`);
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await frames(2);
    // Regression (review minor): a transcript longer than the clip can hold
    // said "aligner unavailable" though the model had loaded.
    await page.fill('input.transcript', Array(12).fill('mother fucker son of a bitch').join(' '));
    await page.keyboard.press('Escape');
    await frames(2);
    await propose('all');
    await idle();
    const chLong = await chip();
    d = await D();
    report.fallbackTooLong = { chip: chLong.text, reason: d.align?.fallbackReason };
    c.ok(d.align?.source === 'envelope' && /transcript too long/.test(chLong.text) && !/unavailable/.test(chLong.text), `a transcript too long for the clip is named as such ("${chLong.text}": ${d.align?.fallbackReason})`);
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await frames(2);
    // Regression (review minor): punctuation only = no syllables; the chip
    // must not call the cuts stale right after proposing.
    await page.fill('input.transcript', '!!! ???');
    await page.keyboard.press('Escape');
    await frames(2);
    await propose('all');
    await idle();
    await frames(2);
    const chPunct = await chip();
    report.fallbackPunct = chPunct.text;
    c.ok(/no transcript/.test(chPunct.text) && chPunct.stale === 'false' && (await page.textContent('.repropose-btn')) !== 'Re-align', `punctuation only: "${chPunct.text}", not stale`);
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await frames(2);
    // A model that cannot load: the envelope, with the reason.
    const keepReal = await page.evaluate(() => !!window.__realAligner);
    await useAligner('/no-such-models');
    await propose('all');
    await idle(60000);
    d = await D();
    const ch2 = await chip();
    report.fallbackMissing = { chip: ch2, reason: d.align?.fallbackReason };
    j = await clip();
    c.ok(d.align?.source === 'envelope' && /aligner unavailable/.test(ch2.text) && words(j).length >= 1, `a model that cannot load falls back to the envelope ("${ch2.text}": ${d.align?.fallbackReason})`);
    await page.keyboard.press('Control+z');
    await frames(2);
    await useAligner('/models');
    if (keepReal) report.fallbackRestored = true;
  }

  if (want('suggest')) {
    if (!want('align') && !want('fallback')) await useAligner('/models');
    await page.click('input.transcript', { clickCount: 3 });
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Escape');
    await frames(3);
    c.ok(await page.isVisible('.suggest-btn'), 'with no transcript, Suggest transcript is offered');
    await page.click('.suggest-btn');
    await idle();
    await frames(2);
    const sug = await page.inputValue('.suggest-input').catch(() => '');
    report.suggestion = sug;
    c.ok(await page.isVisible('.suggest-bar') && sug.length > 3, `the model's suggestion is offered for editing: "${sug}"`);
    c.eq((await clip()).transcript, '', 'the suggestion is not written into the transcript by itself');
    await page.fill('.suggest-input', 'moth.er fuck.er son of a bitch');
    const savedAsk = !(await D()).align;
    await page.click('.suggest-use');
    // Use and align goes through Propose: saved cuts of unknown origin ask first.
    if (savedAsk) {
      await page.waitForSelector('.modal button[data-value="all"]', { timeout: 5000 });
      c.ok(/Replace the saved cuts/.test(await page.textContent('.modal')), 'Use and align on saved cuts asks before replacing them');
      await page.click('.modal button[data-value="all"]');
    }
    await idle();
    await frames(2);
    j = await clip();
    c.ok(j.transcript === 'moth.er fuck.er son of a bitch' && (await D()).align?.source === 'aligner' && words(j).length === N, `Use and align: the edited suggestion becomes the transcript and is aligned (${words(j).length} slices)`);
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

    if (await page.evaluate(() => !!window.__realAligner)) {
      await propose('all');
      await idle();
      c.eq(await tickOf('fuck'), 1, 're-align keeps the tick on its syllable');
    }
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
    if (!want('base') && !want('align') && !want('fallback') && !want('suggest') && !want('ticks')) await ensureClips();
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
    const hints = await page.evaluate(() => {
      const list = document.querySelector('.clips-hints .hint-list');
      const box = list.getBoundingClientRect();
      // .hint-wide (Alt+↑/↓) is for 1500 px and wider; the Ticks column names the key here.
      const cut = [...list.querySelectorAll('.hint:not(.hint-wide)')].filter((x) => { const r = x.getBoundingClientRect(); return r.right > box.right + 0.5 || r.bottom > box.bottom + 0.5 || r.width === 0; }).map((x) => x.textContent);
      return { n: list.querySelectorAll('.hint:not(.hint-wide)').length, cut, scrollW: list.scrollWidth, clientW: list.clientWidth, rows: new Set([...list.querySelectorAll('.hint:not(.hint-wide)')].map((x) => Math.round(x.getBoundingClientRect().top))).size };
    });
    report.at1366.hints = hints;
    c.ok(hints.cut.length === 0 && hints.scrollW <= hints.clientW + 1, `1366×768: all ${hints.n} hints visible on ${hints.rows} row(s)${hints.cut.length ? ` (cut: ${hints.cut.join(', ')})` : ''}`);
    // Regression (accept M2 nit, second review): the hints bar wrapped to 2
    // rows at 1366×768; with the short key names it is one line.
    c.ok(hints.rows === 1, `1366×768: the hints bar is one line (${hints.rows} row(s))`);
    // The aligner and tick controls fit beside the rest at 1366×768.
    const ctl = await page.evaluate(() => {
      const r = (sel) => { const e = document.querySelector(sel); if (!e || e.closest('.hidden')) return null; const b = e.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), w: Math.round(b.width) }; };
      const ticks = [...document.querySelectorAll('.slices-table tbody tr')].map((tr) => tr.querySelector('.tick-up')?.getBoundingClientRect().right ?? 0);
      const wrap = document.querySelector('.slices-table-wrap').getBoundingClientRect();
      return { chip: r('.cut-source'), propose: r('.repropose-btn'), tools: Math.round(document.querySelector('.clips-tools').getBoundingClientRect().height), tickRight: Math.max(...ticks), wrapRight: wrap.right };
    });
    report.at1366.controls = ctl;
    c.ok(ctl.propose && ctl.propose.right <= 1366 && (!ctl.chip || ctl.chip.right <= 1366) && ctl.tickRight > 0 && ctl.tickRight <= ctl.wrapRight, `1366×768: Propose, the cut-source chip and every row's ticks are on screen (${JSON.stringify(ctl)})`);
    // The transient aligner UI at its longest: the progress line with the
    // longest chip, then the suggestion bar, then the held-result bar (each
    // appears alone in use). The screen must still fit and keep its 8 rows.
    for (const show of ['progress', 'suggest', 'pending']) {
      const r = await page.evaluate((what) => {
        const q = (sel) => document.querySelector(sel);
        if (what === 'progress') {
          q('.align-status').classList.remove('hidden');
          q('.align-text').textContent = 'Downloading aligner model 120.5 MB / 241.5 MB';
          q('.cut-source').classList.remove('hidden');
          q('.cut-source').textContent = 'Cuts: aligner · 2 low · transcript changed';
        } else if (what === 'suggest') {
          q('.suggest-bar').classList.remove('hidden');
          q('.suggest-input').value = 'mother fucker son of a bitch get in the fucking hole';
        } else q('.pending-bar').classList.remove('hidden');
        const sc = q('.clips-screen');
        const w = q('.slices-table-wrap').getBoundingClientRect();
        const rows = [...document.querySelectorAll('.slices-table tbody tr')].filter((tr) => { const b = tr.getBoundingClientRect(); return b.top >= w.top - 0.5 && b.bottom <= w.bottom + 0.5; }).length;
        const list = q('.clips-hints .hint-list');
        const hintRows = new Set([...list.querySelectorAll('.hint:not(.hint-wide)')].map((x) => Math.round(x.getBoundingClientRect().top))).size;
        const out = { scrollH: sc.scrollHeight, clientH: sc.clientHeight, rows, hintRows, toolsH: Math.round(q('.clips-tools').getBoundingClientRect().height), waveH: window.__app.app.current.debug.view.layout.wave.h, right: Math.round(Math.max(...[...q('.clips-tools').children].map((x) => x.getBoundingClientRect().right))) };
        return out;
      }, show);
      await frames(2);
      const waveH = await page.evaluate(() => window.__app.app.current.debug.view.layout.wave.h);
      report.at1366[`with_${show}`] = { ...r, waveH };
      c.ok(r.scrollH <= r.clientH + 1 && r.rows === N && r.hintRows === 1 && r.right <= 1366 && waveH >= 100, `1366×768 with the ${show} UI showing: fits (${JSON.stringify({ ...r, waveH })})`);
      await t.app(({ app }) => app.current.selectClip('c1', { keepView: true }));
      await page.evaluate(() => { for (const sel of ['.align-status', '.suggest-bar', '.pending-bar']) document.querySelector(sel).classList.add('hidden'); });
      await frames(2);
    }
    // Regression (review nit): a long unspellable word clipped the chip at
    // 1366 px and hid '· transcript changed'. The longest chips must show whole.
    {
      const r = await page.evaluate(async () => {
        const { cutSourceState } = await import('/src/ui/screens/clips.js');
        const texts = [
          cutSourceState({ source: 'envelope', fallbackReason: 'x', token: 'supercalifragilisticexpialidocious2000', transcript: 'a' }, 'b').text,
          cutSourceState({ source: 'envelope', fallbackReason: '169 frames cannot hold 347 tokens', transcript: 'a' }, 'b').text,
          cutSourceState({ source: 'aligner', transcript: 'a', low: 12, dropped: 3 }, 'b').text,
        ];
        const e = document.querySelector('.cut-source');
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
    const now = await page.evaluate(() => ({ tab: document.querySelector('[aria-current="page"], .tab.active, nav .active')?.textContent?.trim() || null, setupShown: !!document.querySelector('.setup-screen')?.offsetParent }));
    c.ok(now.setupShown, `the Next button opens the Setup screen (${JSON.stringify(now)})`);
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
