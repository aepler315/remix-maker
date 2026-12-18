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

// E2E_PORT or --port=N lets a fixer run this beside the track's own run on 8143.
const PORT = Number(process.argv.find((a) => a.startsWith('--port='))?.slice(7)) || Number(process.env.E2E_PORT) || 8143;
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

  // ---- setup: the automatic proposal ------------------------------------------
  await t.app(async ({ state, app }) => {
    const auto = await (await fetch('/fixtures/clip_c1_auto.json')).json();
    state.setClipJson(auto);
    await app.show('clips');
  });
  await page.waitForFunction(() => window.__app.app.current?.debug?.view?.width > 300, null, { timeout: 15000 });
  await frames(3);
  let j = await clip();
  c.eq(words(j).map((s) => s.label), HAND_LABELS, 'auto proposal: 8 word slices labelled from the transcript');
  c.ok(cutsOf(j).every((x, i) => near(x, AUTO.syllables[i + 1].start, 1e-6)), 'the screen opened on the auto cuts');
  const chipState = async () => page.evaluate(() => { const e = document.querySelector('.count-chip'); return { text: e.textContent, cls: e.className, reviewed: Number(e.dataset.reviewed), title: e.title }; });
  const N = HAND_LABELS.length;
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
  let g = await geo();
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
    await page.click('.repropose-btn');
    await frames(2);
    const rc = cutsOf(await clip());
    report.reproposed = rc;
    c.ok(rc.length === 7 && rc.every((x, i) => near(x, AUTO.syllables[i + 1].start, 0.005)), `Re-propose cuts gives the automatic proposal again (${rc.map((x) => x.toFixed(3)).join(' ')})`);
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

  // ---- 7. 1366×768, timing, errors ------------------------------------------------------
  {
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
      const cut = [...list.querySelectorAll('.hint')].filter((x) => { const r = x.getBoundingClientRect(); return r.right > box.right + 0.5 || r.bottom > box.bottom + 0.5 || r.width === 0; }).map((x) => x.textContent);
      return { n: list.querySelectorAll('.hint').length, cut, scrollW: list.scrollWidth, clientW: list.clientWidth, rows: new Set([...list.querySelectorAll('.hint')].map((x) => Math.round(x.getBoundingClientRect().top))).size };
    });
    report.at1366.hints = hints;
    c.ok(hints.cut.length === 0 && hints.scrollW <= hints.clientW + 1, `1366×768: all ${hints.n} hints visible on ${hints.rows} row(s)${hints.cut.length ? ` (cut: ${hints.cut.join(', ')})` : ''}`);
    // Regression (accept M2 nit, second review): the hints bar wrapped to 2
    // rows at 1366×768; with the short key names it is one line.
    c.ok(hints.rows === 1, `1366×768: the hints bar is one line (${hints.rows} row(s))`);
    await page.click('.clip-tab[data-clip="c2"]');
    await frames(3);
    await t.shot('clips-1366-vox');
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

  const errors = t.errors();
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
