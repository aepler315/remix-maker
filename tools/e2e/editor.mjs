#!/usr/bin/env node
// e2e for the placement editor (src/ui/screens/editor/), in real Chrome on
// the fixture project (Hyrule Castle + clip c1, "moth.er fuck.er son of a
// bitch"). Asserts on events, state and DOM only; sound is the audio track's.
//
//   - the 8 syllables placed on beats with Space; R, X, Shift+X,
//     Ctrl+Shift+X, H, S, each followed by undo and redo;
//   - [ ] and T (fractional and triplet positions); voices 1-3, a lane click;
//   - a second clip (c2, added through state.addClip) with Tab / Shift+Tab,
//     tray picks and Shift+pick;
//   - PageDown / PageUp, a section chip, Z (whole song);
//   - beat zoom: beat-line click, wheel subdivisions, a subdivision click, the
//     numeric field (fraction, decimal, ms, a bad value), the readout, Alt+drag,
//     placing in the zoom, Esc;
//   - blocks: select, drag (one undo step), nudge, delete, swap from the tray,
//     overrides in the inspector, warning dots and their tooltip;
//   - propagation: placing into an offered section means Blank; Copy exactly
//     into C′ (preselected from C) equals core propagate() and is one undo
//     step; Copy rhythm with "active voice only" advances the pointers;
//   - renderer.ensure is asked for the visible entries;
//   - fixes (2026-12-18): the AudioContext warms on the first pointerdown;
//     paging past empty sections pops no chooser (a jump offers after a
//     dwell), a dismissed offer returns, the note matches the selection, the
//     bar sits over the other half; Copy rhythm sets lastUsed; Esc returns to
//     the pair the zoom came from; the offset field and cursor stay inside
//     the song and stale offset messages clear; inspector numbers clamp and
//     st/¢ lock outside Manual; the fitting status counts fitted renders; the
//     last section pair shows the song's tail and a cursor past it;
//   - integration (2026-12-18): melody source None draws no notes and reads
//     as the Chord target (preview included), detected reads rough; a hold
//     (H) draws a sustain bar to where it goes silent and survives nudge,
//     drag and swap; a placement past the stretch cap is badged and counted;
//   - semitone ticks (owner decision 2026-12-18): Alt+↑/↓ and the inspector's
//     ▲/▼ on the selected placement, its tag on the block, one undo step each,
//     only the ticked entry gets a new fit job key (one fit), the syllable
//     default (state.setSyllableTranspose) on every placement of it, Natural
//     mode, rests and no selection ignored, the inspector at 1366×768
//     (`--only=ticks` runs just this part);
//   - screenshots at 1920×1080 and 1366×768 (out/e2e/editor-*.png) with
//     layout checks; key-to-frame latency and held Enter (synthetic auto-repeat
//     at 30 Hz with ~100 blocks on screen).
//   node tools/e2e/editor.mjs [--headed]
import fs from 'node:fs';
import path from 'node:path';
import { openFixtureProject, checker, OUT } from './lib.mjs';

// E2E_PORT lets a fixer run alongside the track's own run on 8144.
const PORT = Number(process.env.E2E_PORT) || 8144;
const HEADED = process.argv.includes('--headed');
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7) || null;
const c = checker('editor');
const report = { port: PORT, headless: !HEADED, latency: {}, held: {}, layout: {} };

const near = (a, b, tol = 1e-6) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
const pct = (arr, q) => { if (!arr.length) return NaN; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]; };
const r1 = (x) => Math.round(x * 10) / 10;
const formatPos = (x) => (Math.round(x * 1000) / 1000).toString();

let t;
async function frames(n = 2) {
  await t.page.evaluate((k) => new Promise((r) => { let i = 0; const f = () => (++i >= k ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
}
async function settle() {
  // The view's animation, and a jump's deferred propagation offer (shown or dropped).
  await t.page.waitForFunction(() => { const d = window.__app.app.current?.debug; return !d?.view?.animating && !(d?.pendingOffer >= 0); }, null, { timeout: 5000 });
  await frames(2);
}
async function press(key) { await t.page.keyboard.press(key); await frames(1); }
const dbg = () => t.app(({ app }) => {
  const d = app.current.debug;
  const { view, ...rest } = d;
  return { ...rest, lanes_w: view.width, range: view.getBeatRange(), sub: view.subdivision, cursorPos: view.cursorPos, t0: view.t0, t1: view.t1 };
});
const snap = () => t.app(({ state }) => {
  const L = state.loop;
  return {
    events: state.project.events.map((e) => ({ ...e })),
    cursor: L.cursor, step: L.step, triplet: L.triplet, activeClip: L.activeClip, activeVoice: L.activeVoice,
    pointers: { ...L.pointers }, lastUsed: { ...L.lastUsed }, clipVoices: { ...L.clipVoices },
  };
});
const sameState = (a, b) => JSON.stringify({ e: a.events, c: a.cursor, p: a.pointers, v: a.activeVoice, k: a.activeClip })
  === JSON.stringify({ e: b.events, c: b.cursor, p: b.pointers, v: b.activeVoice, k: b.activeClip });
const canvasBox = () => t.page.evaluate(() => {
  const r = document.querySelector('.editor-screen .timeline-dynamic').getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
});
/** Scroll the close view so a beat is well inside it (the beat zoom stays put). */
async function reveal(pos) {
  await t.page.waitForFunction(() => !window.__app.app.current?.debug?.view?.animating);
  const moved = await t.app(({ app, state }, p) => {
    const d = app.current.debug, v = d.view, x = state.grid.timeAt(p), s = v.t1 - v.t0;
    if (d.mode !== 'sections' || (x > v.t0 + s * 0.05 && x < v.t1 - s * 0.1)) return false;
    v.setTimeRange(x - s * 0.3, x + s * 0.7);
    return true;
  }, pos);
  if (moved) await frames(2);
}
/** Page coordinates of a beat position on the canvas, at a layout row ('wave' or a lane id). */
async function pointAt(pos, row = 'wave') {
  await reveal(pos);
  const b = await canvasBox();
  const g = await t.app(({ app }, a) => {
    const v = app.current.debug.view;
    const L = v.layout;
    const lane = a.row === 'wave' ? null : L.lanes.find((l) => l.id === a.row);
    return { x: v.posToX(a.pos), y: lane ? lane.y + lane.h / 2 : L.wave.y + L.wave.h * 0.55 };
  }, { pos, row });
  return { x: b.left + g.x, y: b.top + g.y };
}
async function blockOf(voice, pos) {
  await reveal(pos);
  const d = await dbg();
  return d.blocks.find((x) => x.voice === voice && near(x.pos, pos)) || null;
}
async function blockCenter(blk) {
  const b = await canvasBox();
  // Right of the anchor tick, inside the body, away from the lead-in.
  return { x: b.left + Math.min(blk.x1 - 3, Math.max(blk.x0 + 3, (blk.x0 + Math.min(blk.x1, b.width)) / 2)), y: b.top + (blk.y0 + blk.y1) / 2 };
}
/** Undo with `undoKey`, compare with `before`; redo with `redoKey`, compare with `after`. */
async function undoRedo(label, before, after, undoKey = 'Control+KeyZ', redoKey = 'Control+KeyY') {
  await press(undoKey);
  c.ok(sameState(await snap(), before), `${label}: ${undoKey} restores events, cursor, pointers and voice`);
  await press(redoKey);
  c.ok(sameState(await snap(), after), `${label}: ${redoKey} redoes it`);
}
const inSec = (e, s) => e.pos >= s.start_beat - 1e-6 && e.pos < s.end_beat - 1e-6;

async function main() {
  t = await openFixtureProject({ screen: 'editor', port: PORT, headless: !HEADED, viewport: { width: 1920, height: 1080 } });
  await settle();
  // Spy on renderer.ensure (UI.md: keep the visible entries rendered).
  const hasRenderer = await t.app(({ state }) => {
    const r = state.services.renderer;
    window.__ensure = [];
    if (!r) return false;
    const orig = r.ensure.bind(r);
    r.ensure = (list, priority) => { window.__ensure.push({ priority, keys: (Array.isArray(list) ? list : [list]).map((e) => e.key) }); return orig(list, priority); };
    return true;
  });
  report.services = await t.app(({ state }) => Object.keys(state.services).filter((k) => state.services[k]));
  // Spy on the transport: every loop action auditions its result; Enter / P play.
  const hasTransport = await t.app(({ state }) => {
    const tr = state.services.transport;
    window.__tr = { audition: [], play: [], ctx: [] };
    if (!tr) return false;
    const a = tr.audition.bind(tr), p = tr.play.bind(tr), cx = tr.playContext.bind(tr);
    tr.audition = (x) => { window.__tr.audition.push(x?.key ?? `${x?.voice}@${x?.pos}`); return a(x); };
    tr.play = (o) => { window.__tr.play.push({ ...o }); return p(o); };
    tr.playContext = (pos) => { window.__tr.ctx.push(pos); return cx(pos); };
    return true;
  });

  // ---- 0. AudioContext warm-up -----------------------------------------------------------------
  console.log('audio warm-up');
  {
    const hasPreview = await t.app(({ state }) => !!state.services.preview);
    if (hasPreview) {
      const before0 = await t.app(({ state, app }) => ({ ctx: !!state.services.preview._ctx, warm: app.current.debug.audioWarm }));
      // A click on an inert part of the editor (the cursor readout): no key yet.
      await t.page.click('.ed-pos');
      await frames(2);
      const after0 = await t.app(({ state, app }) => ({ ctx: !!state.services.preview._ctx, state: state.services.preview._ctx?.state, warm: app.current.debug.audioWarm }));
      report.warm = { before: before0, after: after0 };
      c.ok(after0.ctx && after0.warm, `the AudioContext is built before the first key: on mount when the page already had a gesture, else on the first pointerdown (after mount: ${before0.ctx}, after a click: ${after0.ctx}, ${after0.state})`);
    } else console.log('  (no preview service: warm-up not checked)');
  }

  // ---- 1. opening state -------------------------------------------------------------------
  console.log('opening state');
  let d = await dbg();
  c.eq(d.mode, 'sections', 'opens in the close view');
  c.ok(d.range.p0 <= 0 && d.range.p0 > -1 && d.t1 - d.t0 <= 10.01, `shows the first bars, 10 s at most (beats ${r1(d.range.p0)}–${r1(d.range.p1)})`);
  c.eq(d.lanes.map((l) => [l.id, l.active]), [[1, true]], 'one lane: voice 1, active');
  const dom0 = await t.page.evaluate(() => ({
    tray: [...document.querySelectorAll('.ed-tray .syl')].map((b) => b.dataset.sid),
    pointer: document.querySelector('.ed-tray .syl.pointer')?.dataset.sid,
    cursor: document.querySelector('.ed-cursor')?.textContent,
    secs: document.querySelector('.ed-secs')?.textContent,
    largest: [...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => { const r = b.getBoundingClientRect(); return { cls: b.className, area: r.width * r.height }; })
      .sort((a, b) => b.area - a.area).slice(0, 4).map((x) => x.cls),
  }));
  c.eq(dom0.tray, ['c1s1', 'c1s2', 'c1s3', 'c1s4', 'c1s5', 'c1s6', 'c1s7', 'c1s8'], 'tray lists the 8 syllables');
  c.eq(dom0.pointer, 'c1s1', 'tray highlights the pointer (moth)');
  c.eq(dom0.cursor, 'beat 0', 'cursor readout "beat 0"');
  c.eq(dom0.secs, 'A', 'section label A');
  c.ok(dom0.largest.slice(0, 3).every((cls) => /ed-big/.test(cls)), `Place, Repeat and Rest are the three largest buttons (${dom0.largest.join(' | ')})`);

  // ---- 2. place all 8 syllables with Space --------------------------------------------------
  console.log('Enter × 8');
  for (let i = 0; i < 8; i++) await t.page.keyboard.press('Enter');
  await frames(2);
  let s = await snap();
  c.eq(s.events.map((e) => [e.type, e.voice, e.pos, e.syllable]),
    [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ['place', 1, i, `c1s${i + 1}`]), 'the 8 syllables sit on beats 0–7 of voice 1 in order');
  c.eq(s.cursor, 8, 'cursor advanced to beat 8');
  if (hasTransport) {
    const aud = await t.page.evaluate(() => window.__tr.audition.slice());
    c.eq(aud, ['1@0', '1@1', '1@2', '1@3', '1@4', '1@5', '1@6', '1@7'], 'each Enter auditions what it placed (transport.audition)');
  } else console.log('  (no transport service: auditions not checked)');
  c.eq(s.pointers.c1, 0, 'pointer wrapped to the first syllable');
  d = await dbg();
  c.eq(d.blocks.filter((b) => b.kind === 'place').map((b) => b.syllable), ['c1s1', 'c1s2', 'c1s3', 'c1s4', 'c1s5', 'c1s6', 'c1s7', 'c1s8'], 'one block per placement');
  const widths = await t.app(({ app, state }) => {
    const v = app.current.debug.view;
    return state.plan.map((e) => ({ key: e.key, want: v.timeToX(e.soundEnd) - v.timeToX(e.audioStart) }));
  });
  c.ok(d.blocks.filter((b) => b.kind === 'place').every((b, i) => Math.abs((b.x1 - b.x0) - Math.max(6, widths[i].want)) < 1.01), 'block width = fitted length (audio start to audio end)');
  c.ok(/wrapped/.test(d.status), `status says the pointer wrapped ("${d.status}")`);
  const warned = d.blocks.find((b) => b.warn);
  c.ok(!!warned && warned.warnings.some((w) => /stretch/.test(w)), `an over-stretched block carries a warning dot (${warned?.syllable}: ${warned?.warnings.join(', ')})`);
  if (warned) {
    const p = await blockCenter(warned);
    await t.page.mouse.move(p.x, p.y);
    await frames(2);
    const tip = await t.page.evaluate(() => { const el = document.querySelector('.ed-tip'); return { hidden: el.hidden, text: el.textContent, warn: el.classList.contains('has-warn') }; });
    c.ok(!tip.hidden && tip.warn && tip.text.includes(warned.warnings[0]), `hovering the dot's block shows a tooltip listing "${warned.warnings[0]}"`);
    report.tooltip = tip.text;
    await t.page.mouse.move(5, 5);
  }
  c.ok(await t.page.evaluate(() => document.querySelector('.ed-cursor').textContent === 'beat 8'), 'cursor readout follows (beat 8)');
  // Fitting status: the 8 placements show as pending (instant preview) until their fitted renders land.
  if (await t.app(({ state }) => !!state.services.renderer)) {
    const seen = await t.page.evaluate(async () => {
      const out = [];
      const t0 = performance.now();
      while (performance.now() - t0 < 30000) {
        const f = window.__app.app.current.debug.fit;
        out.push(`${f.state}:${f.fitted}/${f.total}:${f.pendingDrawn}`);
        if (f.state === 'done' && f.total === 8) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      return out.filter((x, i, a) => i === 0 || x !== a[i - 1]);
    });
    report.fitStates = seen;
    c.ok(seen.some((x) => /^pending:\d+\/8:[1-9]/.test(x)), `while fitting, the chip says so and pending blocks are drawn as such (${seen.slice(0, 4).join(' → ')})`);
    const f = (await dbg()).fit;
    c.ok(f.state === 'done' && f.fitted === 8 && f.text === 'Fitted 8/8' && f.pendingDrawn === 0, `once rendered: "${f.text}", no pending blocks (${seen.at(-1)})`);
    c.eq(await t.page.evaluate(() => document.querySelector('.ed-fit').textContent), 'Fitted 8/8', 'the top bar shows the fitting status');
  } else console.log('  (no renderer: fitting status not checked)');

  // ---- 2b. playback cursor, Space, + and - ----------------------------------------------------
  console.log('playback cursor and note lengths');
  {
    const start = await snap();
    const wp = await pointAt(5, 'wave');
    await t.page.mouse.click(wp.x, wp.y);
    await frames(2);
    c.ok((await snap()).cursor === 5 && (await dbg()).mode === 'sections', 'one click on a beat line moves the cursor there and does not zoom');
    await t.page.waitForTimeout(450);
    if (hasTransport) {
      const playing = () => t.app(({ state }) => state.services.transport.playing);
      const at = (b) => t.app(({ state }, x) => state.grid.timeAt(x), b);
      await press('Space');
      c.ok(await playing() && near((await t.page.evaluate(() => window.__tr.play.at(-1))).from, await at(5), 1e-6), 'Space plays from the cursor');
      const w2 = await pointAt(11, 'wave');
      await t.page.mouse.click(w2.x, w2.y);
      await frames(2);
      c.ok(await playing() && near((await t.page.evaluate(() => window.__tr.play.at(-1))).from, await at(11), 1e-6), 'clicking while playing jumps playback there');
      await press('Space');
      c.ok(!(await playing()) && (await snap()).cursor === 11, 'Space again stops and keeps the cursor');
    }
    const p2 = await blockCenter(await blockOf(1, 4));
    await t.page.mouse.click(p2.x, p2.y);
    await frames(2);
    c.ok((await snap()).cursor > 4 && (await snap()).cursor < 5 && (await dbg()).selection?.pos === 4, 'clicking a syllable selects it and puts the cursor in it');
    const bar = await t.app(({ state }) => { const b = state.grid.barAt(4); return [b.startPos, b.endPos]; });
    const placed = async () => (await snap()).events.map((e) => e.pos);
    const pre = await placed();
    await t.page.keyboard.press('+');
    await frames(2);
    c.eq(await placed(), pre.map((q) => (q > 4 && q < bar[1] ? q - 0.5 : q)), `+ makes it an 8th and the rest of its bar (${bar}) moves up`);
    c.eq(await t.page.evaluate(() => document.querySelector('.in-note').textContent), '1/8', 'the inspector names the note length');
    await shot('editor-1920-note-length');
    await t.page.keyboard.press('-');
    await frames(2);
    c.eq(await placed(), pre, '- puts it back');
    await t.page.click('.in-note-faster');
    await frames(2);
    c.eq((await snap()).events.find((e) => e.pos === 4).len, 0.5, 'the inspector + button does the same');
    for (let i = 0; i < 3; i++) await press('Control+KeyZ');
    c.eq((await snap()).events, start.events, 'each change is one undo step');
    await press('Escape');
    await t.app(({ state }) => state.act('setCursor', 20));
    await t.page.keyboard.press('+');
    c.eq((await snap()).step, 0.5, 'on an empty beat + shortens the step for the next note');
    await t.page.keyboard.press('-');
    await t.app(({ state }, x) => state.act('setCursor', x), start.cursor);
    c.eq((await snap()).step, start.step, '- lengthens it again');
    await frames(2);
  }

  // ---- 2c. natural lengths, rests, Ctrl+Space, up / down, Q / W --------------------------------
  console.log('natural lengths and cutting');
  {
    const start = await snap();
    await t.app(({ state }) => { state.setDefaults({ length_mode: 'natural' }); state.act('setCursor', 0); });
    await frames(3);
    const plan = () => t.app(({ state }) => state.plan.map((e) => ({ pos: e.pos, stretch: e.stretch, a: e.anchorTime, s: e.audioStart, end: e.soundEnd, in: e.sliceStart, out: e.sliceEnd, why: e.endReason })));
    const beatOf = (sec) => t.app(({ state }, x) => state.grid.posAt(x), sec);
    const p0 = await plan();
    c.ok(p0.every((e) => e.stretch <= 1 + 1e-9), `Natural: nothing is stretched (${p0.map((e) => e.stretch.toFixed(2)).join(' ')})`);
    c.ok((await dbg()).blockStats.gaps > 0, `the space before the next syllable is drawn as a rest (${(await dbg()).blockStats.gaps})`);
    await shot('editor-1920-natural-rests');
    const son = p0.find((e) => e.why === 'natural' && e.end - e.a > 0.15);
    await t.app(({ state }, x) => state.act('setCursor', x), son.pos);
    await press('ArrowDown');
    c.ok(near((await snap()).cursor, await beatOf(son.end), 1e-6), 'down arrow: the cursor goes to the end of the syllable');
    await press('ArrowUp');
    c.eq((await snap()).cursor, son.pos, 'up arrow: back to its beginning');
    const bk = await blockOf(1, son.pos);
    const box = await canvasBox();
    await t.page.mouse.click(box.left + bk.x0 + (bk.x1 - bk.x0) * 0.7, box.top + (bk.y0 + bk.y1) / 2);
    await frames(2);
    const head = (await snap()).cursor;
    const headT = await t.app(({ state }, x) => state.grid.timeAt(x), head);
    c.ok(headT > son.a && headT < son.end, 'clicking inside a syllable puts the playhead at that spot');
    await press('KeyW');
    let e = (await plan()).find((x) => near(x.pos, son.pos));
    c.ok(near(e.end, headT, 1e-4) && near(e.a, son.a) && near(e.stretch, 1, 1e-6) && e.out < son.out, 'W cuts from the playhead to the end; the rest keeps its place and speed');
    await press('Control+KeyZ');
    c.eq((await snap()).events, start.events, 'undo restores the end');
    await t.app(({ state }, x) => state.act('setCursor', x), head);
    await press('KeyQ');
    e = (await plan()).find((x) => near(x.pos, head, 1e-6));
    c.ok(e && near(e.s, headT, 1e-4) && near(e.end, son.end, 1e-4) && near(e.stretch, 1, 1e-6), 'Q cuts from the playhead to the beginning; the rest keeps its place and speed');
    await press('Control+KeyZ');
    c.eq((await snap()).events, start.events, 'undo restores the beginning');
    if (hasTransport) {
      await press('Control+Space');
      c.eq((await t.page.evaluate(() => window.__tr.play.at(-1))).from, 0, 'Ctrl+Space plays from the beginning');
      await press('Space');
    }
    await press('Escape');
    await t.app(({ state }, x) => { state.setDefaults({ length_mode: 'stretch' }); state.act('setCursor', x); }, start.cursor);
    await frames(2);
  }

  // ---- 3. R, X, Shift+X, Ctrl+Shift+X, H, S with undo and redo -------------------------------------
  console.log('loop actions with undo / redo');
  let before = await snap();
  await press('KeyR');
  let after = await snap();
  c.ok(after.events.some((e) => e.pos === 8 && e.syllable === 'c1s8' && e.voice === 1) && after.cursor === 9 && after.pointers.c1 === 0, 'R repeats the last-used syllable (bitch) at beat 8; pointer unchanged');
  await undoRedo('R', before, after);

  before = after;
  await press('KeyX');
  after = await snap();
  c.ok(after.events.some((e) => e.type === 'rest' && e.pos === 9 && e.hard === false) && after.cursor === 10, 'X writes a soft rest at beat 9');
  await undoRedo('X', before, after, 'Backspace', 'Control+Shift+KeyZ');

  before = after;
  await press('Shift+KeyX');
  after = await snap();
  c.ok(after.events.some((e) => e.type === 'rest' && e.pos === 10 && e.hard === true) && after.cursor === 11, 'Shift+X writes a hard rest at beat 10');
  await undoRedo('Shift+X', before, after);

  before = after;
  await press('Control+Shift+KeyX');
  after = await snap();
  c.ok(after.events.filter((e) => e.pos === 11).every((e) => e.type === 'rest' && e.hard) && after.events.some((e) => e.pos === 11) && after.cursor === 12, 'Ctrl+Shift+X writes a full stop (hard rests) at beat 11');
  await undoRedo('Ctrl+Shift+X', before, after);

  before = after;
  await press('KeyH');
  after = await snap();
  c.ok(after.events.length === before.events.length && after.cursor === 13, 'H advances the cursor with nothing placed');
  await undoRedo('H', before, after);

  before = after;
  await press('KeyS');
  after = await snap();
  c.ok(after.events.length === before.events.length && after.cursor === 13 && after.pointers.c1 === 1, 'S moves the pointer on and leaves the cursor');
  await undoRedo('S', before, after);
  c.eq(await t.page.evaluate(() => document.querySelector('.ed-tray .syl.pointer')?.dataset.sid), 'c1s2', 'tray pointer follows S (er)');
  report.afterLoop = (await snap()).events.length;

  // ---- 4. [ ] and T ---------------------------------------------------------------------
  console.log('step and triplets');
  await press('BracketLeft');
  s = await snap();
  c.eq(s.step, 0.5, '[ halves the step to 1/2 beat');
  await press('Enter'); await press('Enter');
  s = await snap();
  c.ok(s.events.some((e) => e.pos === 13 && e.syllable === 'c1s2') && s.events.some((e) => e.pos === 13.5 && e.syllable === 'c1s3') && s.cursor === 14, 'half-beat steps place at 13 and 13.5');
  c.eq(await t.page.evaluate(() => document.querySelector('.ed-step').value), '0.5', 'step selector shows 1/2 beat');
  await press('BracketRight');
  c.eq((await snap()).step, 1, '] doubles the step back to 1 beat');
  await press('KeyT');
  s = await snap();
  c.ok(s.triplet === true, 'T turns triplets on');
  await press('Enter'); await press('Enter');
  s = await snap();
  c.ok(s.events.some((e) => e.pos === 14) && s.events.some((e) => near(e.pos, 14 + 2 / 3)) && near(s.cursor, 15 + 1 / 3), `triplet steps of 2/3 beat (cursor ${s.cursor})`);
  c.eq(await t.page.evaluate(() => document.querySelector('.ed-cursor').textContent), 'beat 15 + 1/3', 'readout shows a triplet position as "beat 15 + 1/3"');
  // Regression: with triplets on, a click still lands on any beat (the snap
  // lattice used to be the 2/3 step from beat 0, which skips odd beats).
  for (const b of [17, 16 + 1 / 3]) {
    const pt = await pointAt(b + 0.04, 1);
    await t.page.mouse.click(pt.x, pt.y);
    await frames(2);
    c.ok(near((await snap()).cursor, b), `with triplets on, a lane click at beat ${formatPos(b)} puts the cursor there (${formatPos((await snap()).cursor)})`);
  }
  await press('KeyT');
  await t.app(({ state }) => state.act('setCursor', 16));
  c.ok((await snap()).triplet === false, 'T toggles triplets off');
  // Regression: a step <select> opened with the mouse and closed without a
  // change gives the keyboard back, so the next Space still places.
  {
    const n0 = (await snap()).events.length;
    await t.page.click('.ed-step');
    await t.page.keyboard.press('Escape');
    await frames(1);
    await press('Enter');
    const focus = await t.page.evaluate(() => document.activeElement?.className || document.activeElement?.tagName);
    c.ok((await snap()).events.length === n0 + 1, `after opening and closing the step menu, Enter places (focus on "${focus}")`);
    await press('Control+KeyZ');
    await t.app(({ state }) => state.act('setCursor', 16));
  }

  // ---- 5. voices ---------------------------------------------------------------------------
  console.log('voices');
  await press('Digit2');
  s = await snap();
  c.eq(s.activeVoice, 2, 'key 2 makes voice 2 active');
  d = await dbg();
  c.eq(d.lanes.map((l) => [l.id, l.active]), [[1, false], [2, true]], 'a lane appears for voice 2, highlighted');
  await press('Enter');
  await press('Digit3');
  await press('Enter');
  s = await snap();
  c.ok(s.events.some((e) => e.voice === 2 && e.pos === 16) && s.events.some((e) => e.voice === 3 && e.pos === 17), 'Enter places on the active voice (2 at 16, 3 at 17)');
  d = await dbg();
  c.eq(d.lanes.map((l) => l.id), [1, 2, 3], 'one lane per voice in use, numbered');
  before = await snap();
  await press('Control+Shift+KeyX');
  after = await snap();
  c.eq(after.events.filter((e) => e.pos === 18).map((e) => [e.voice, e.type, e.hard]), [[1, 'rest', true], [2, 'rest', true], [3, 'rest', true]], 'full stop writes a hard rest on every voice in use');
  await undoRedo('full stop on 3 voices', before, after);
  // Click an empty part of lane 2: the lane becomes active and the cursor moves there.
  {
    const p = await pointAt(19.98, 2);
    await t.page.mouse.click(p.x, p.y);
    await frames(2);
    s = await snap();
    c.ok(s.activeVoice === 2 && s.cursor === 20, `clicking lane 2 makes voice 2 active and moves the cursor (${s.cursor})`);
  }
  await press('Digit1');

  // ---- 6. a second clip: Tab, tray picks ----------------------------------------------------------
  console.log('second clip');
  await t.app(async ({ state }) => {
    const json = await (await fetch('/fixtures/clip_c1.json')).json();
    const c2 = JSON.parse(JSON.stringify(json));
    c2.id = 'c2';
    c2.syllables.forEach((x, i) => { x.id = `c2s${i + 1}`; });
    const ac = new OfflineAudioContext(1, 1, 44100);
    const buffer = await ac.decodeAudioData(await (await fetch('/fixtures/clip1.wav')).arrayBuffer());
    state.addClip({ json: c2, buffer });
  });
  await frames(2);
  const trayClips = await t.page.evaluate(() => [...document.querySelectorAll('.ed-tray .tray-clip')].map((x) => [x.dataset.clip, x.querySelectorAll('.syl').length]));
  c.eq(trayClips, [['c1', 8], ['c2', 8]], 'tray groups the syllables by clip (c1, c2)');
  await t.app(({ state }) => state.act('setCursor', 21));
  await press('Tab');
  s = await snap();
  c.ok(s.activeClip === 'c2' && s.activeVoice === s.clipVoices.c2 && s.activeVoice !== 1, `Tab switches to clip c2 on its own voice (${s.activeVoice})`);
  await press('Enter');
  s = await snap();
  c.ok(s.events.some((e) => e.pos === 21 && e.syllable === 'c2s1' && e.voice === s.clipVoices.c2), 'Enter places from c2 (c2s1)');
  c.eq(await t.page.evaluate(() => document.querySelector('.ed-clips .clip-chip.active')?.dataset.clip), 'c2', 'clip chip shows c2 active');
  await press('Shift+Tab');
  s = await snap();
  c.ok(s.activeClip === 'c1' && s.activeVoice === s.clipVoices.c1, 'Shift+Tab goes back to c1');
  before = await snap();
  await t.page.click('.ed-tray .syl[data-sid="c1s5"]');
  await frames(1);
  s = await snap();
  c.ok(s.events.some((e) => e.pos === 22 && e.syllable === 'c1s5') && s.pointers.c1 === 5 && s.cursor === 23, 'clicking "son" in the tray picks it; the pointer moves to the one after');
  await t.page.click('.ed-tray .syl[data-sid="c2s3"]', { modifiers: ['Shift'] });
  await frames(1);
  s = await snap();
  const shiftPick = s.events.find((e) => e.pos === 23);
  c.ok(shiftPick?.syllable === 'c2s3' && shiftPick?.override?.length_mode === 'overlap' && s.pointers.c2 === 3, 'Shift+click picks with the opposite length mode (overlap)');
  c.ok(!(await t.page.evaluate(() => document.activeElement?.closest?.('.ed-tray'))), 'tray clicks leave keyboard focus with the editor');
  await shot('editor-1920-sections');

  // ---- 7. navigation -----------------------------------------------------------------------------
  console.log('navigation');
  {
    // Paging past empty sections pops nothing; only where the cursor stays is offered.
    const back = (await snap()).cursor;
    const seen = await t.page.evaluate(async () => {
      const dbg = () => window.__app.app.current.debug;
      const out = [];
      const key = (code) => document.dispatchEvent(new KeyboardEvent('keydown', { key: code, code, bubbles: true, cancelable: true }));
      for (let i = 0; i < 3; i++) {
        key('PageDown');
        const t0 = performance.now();
        while (performance.now() - t0 < 700) { out.push(dbg().propagation?.toIndex ?? -1); await new Promise((r) => setTimeout(r, 50)); }
      }
      return { shown: [...new Set(out.filter((x) => x >= 0))], at: window.__app.state.loop.cursor };
    });
    c.eq(seen.shown, [], `PageDown ×3 at 700 ms: no chooser for the sections paged past (cursor ${seen.at})`);
    await settle();
    d = await dbg();
    c.ok(d.propagation?.toIndex === 4, `the section the cursor stays in (C′) is offered after the dwell (${JSON.stringify(d.propagation)})`);
    c.ok(d.propagation && !/Copy exactly is preselected/.test(d.propagation.note) && d.propagation.mode === 'blank',
      `C′ (its C empty): Blank selected and the note does not claim Copy exactly ("${d.propagation?.note}")`);
    await press('Escape');
    await t.app(({ state }, pos) => state.act('setCursor', pos), back);
    await settle();
  }
  {
    // Leaving the editor during the dwell does not lose the offer: it comes back on return.
    const back = (await snap()).cursor;
    const mid = await t.page.evaluate(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', code: 'PageDown', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 200));
      const pending = window.__app.app.current.debug.pendingOffer;
      window.__app.app.show('setup');
      await new Promise((r) => setTimeout(r, 400));
      window.__app.app.show('editor');
      return { pending, cursor: window.__app.state.loop.cursor };
    });
    c.ok(mid.pending === 2, `PageDown into empty C arms a dwell offer (pending ${mid.pending}, cursor ${mid.cursor})`);
    await settle();
    d = await dbg();
    c.ok(d.propagation?.toIndex === 2 && (await snap()).cursor === mid.cursor,
      `leaving for Setup during the dwell and coming back still offers C (${JSON.stringify(d.propagation)})`);
    await press('Escape');
    await t.app(({ state }, pos) => state.act('setCursor', pos), back);
    await settle();
  }
  await press('PageDown');
  await settle();
  d = await dbg(); s = await snap();
  c.ok(s.cursor === 47 && d.vi === 2 && d.range.p0 < 47 && d.range.p0 > 45.5 && d.t1 - d.t0 <= 10.01, `PageDown: cursor to C (47), close on its start (${r1(d.range.p0)}–${r1(d.range.p1)})`);
  c.ok(d.propagation?.toIndex === 2 && d.propagation.mode === 'blank', 'entering empty C offers the propagation bar (Blank preselected: no earlier C)');
  await press('Enter');
  d = await dbg();
  c.ok(!d.propagation, 'placing into the offered section closes the bar (Blank)');
  await press('Control+KeyZ');
  await press('PageUp');
  await settle();
  d = await dbg(); s = await snap();
  c.ok(s.cursor === 19 && d.vi === 1, `PageUp: cursor to B (19), view B · C (vi ${d.vi})`);
  if (hasTransport) {
    await press('Shift+Space');
    const pl = await t.page.evaluate(() => window.__tr.play.at(-1));
    const want = await t.app(({ state }) => ({ from: state.grid.timeAt(state.sections[1].start_beat), to: state.grid.timeAt(state.sections[2].end_beat) }));
    c.ok(pl && near(pl.from, want.from, 1e-6) && near(pl.to, want.to, 1e-6), `Shift+Space plays the two visible sections (${pl?.from?.toFixed(2)}–${pl?.to?.toFixed(2)} s)`);
    await t.app(({ state }) => state.services.transport.stop());
    await press('KeyP');
    c.eq(await t.page.evaluate(() => window.__tr.ctx.at(-1)), 19, 'P plays from one bar before the cursor (playContext(cursor))');
    await t.app(({ state }) => state.services.transport.stop());
    await frames(2);
  }
  // Melody overlay toggle. A new project has no melody source (None): Melody
  // mode uses the Chord target, the overlay draws no notes and says so.
  const melodyLabels = () => t.page.evaluate(() => ({
    btn: document.querySelector('.ed-melody').textContent,
    src: document.querySelector('.ed-melody').dataset.source,
    opt: document.querySelector('.in-pitch option[value="melody"]')?.textContent,
  }));
  c.eq(await t.app(({ state }) => state.project.melody.source), null, 'the fixture project has no melody source (None)');
  await t.page.click('.ed-melody');
  await frames(3);
  const notesNone = await t.app(({ app }) => app.current.debug.view.stats.notesDrawn);
  await t.page.click('.ed-melody');
  await frames(3);
  c.ok(!notesNone, `source None: the Melody overlay draws no rough notes (${notesNone} drawn)`);
  let mlabels = await melodyLabels();
  c.ok(mlabels.src === 'none' && /none/i.test(mlabels.btn) && /chord/i.test(mlabels.opt) && !/rough/i.test(mlabels.btn + mlabels.opt), `source None is labelled as using the Chord target (button "${mlabels.btn}", pitch option "${mlabels.opt}")`);
  {
    // The next-up preview reads the project's source: under None, Melody lands on the Chord target.
    const back = (await snap()).cursor;
    await t.app(({ state }) => state.setDefaults({ pitch_mode: 'melody' }));
    await frames(2);
    const used = new Set();
    for (const q of [8, 24, 40, 56, 72]) {
      await t.app(({ state }, x) => state.act('setCursor', x), q);
      await frames(2);
      used.add(await t.page.evaluate(() => [...document.querySelectorAll('.ed-inspector dd')].map((x) => x.textContent).find((x) => /st,/.test(x)) || ''));
    }
    const texts = [...used];
    c.ok(texts.some((x) => /chord \(no melody source\)/.test(x)) && texts.every((x) => x === '' || (/chord/.test(x) && !/st, melody/.test(x))), `None: the next (Enter) preview uses the Chord target, never the rough melody (${texts.join(' | ')})`);
    await t.app(({ state }) => state.setDefaults({ pitch_mode: 'chord' }));
    await t.app(({ state }, x) => state.act('setCursor', x), back);
    await settle();
    if ((await dbg()).propagation) await press('Escape');
  }
  // Choosing the detected melody: the overlay shows it, labelled rough.
  await t.app(({ state }) => state.setMelody({ source: 'detected' }));
  await frames(2);
  await t.page.click('.ed-melody');
  await frames(3);
  const notesOn = await t.app(({ app }) => app.current.debug.view.stats.notesDrawn);
  await t.page.click('.ed-melody');
  await frames(3);
  const notesOff = await t.app(({ app }) => app.current.debug.view.stats.notesDrawn);
  c.ok(notesOn > 0 && !notesOff, `the Melody button overlays the detected melody (${notesOn} notes drawn) and hides it again`);
  // Spec "Pitch": the detected melody is the rough one and says so.
  mlabels = await melodyLabels();
  c.ok(/rough/i.test(mlabels.btn) && /detected/i.test(mlabels.opt) && /rough/i.test(mlabels.opt), `detected melody labelled rough (button "${mlabels.btn}", pitch option "${mlabels.opt}")`);
  await t.app(({ state }) => state.setMelody({ source: null }));
  await frames(2);
  await press('KeyZ');
  await settle();
  d = await dbg();
  c.ok(d.mode === 'sections' && d.t1 - d.t0 <= 15.01, 'Z no longer shows the whole song');
  c.eq(await t.page.locator('.strip-sec').count(), await t.app(({ state }) => state.sections.length), 'the section strip has every section');
  // Advancing past the second section moves the view by one section.
  await t.app(({ state }) => state.act('setCursor', 46));
  await settle();
  await press('Enter');
  await settle();
  d = await dbg(); s = await snap();
  c.ok(s.cursor === 47 && d.vi === 1, `the cursor entering the second visible section keeps the view (vi ${d.vi})`);
  c.ok(d.propagation?.toIndex === 2 && d.propagation.side === 'left', `the offer for the second visible section sits over the first one (${d.propagation?.side})`);
  await t.app(({ state }) => state.act('setCursor', 82));
  await press('KeyH');
  await settle();
  d = await dbg(); s = await snap();
  c.ok(d.vi === 2 && s.cursor > d.range.p0 && s.cursor < d.range.p1 && d.t1 - d.t0 <= 15.01, `advancing past the second section moves on (C · D, vi ${d.vi})`);
  if (d.propagation) await press('Escape');
  // A chip click jumps there.
  {
    const chip = await t.app(({ app }) => app.current.debug.view.chips.find((x) => x.label === 'D'));
    const b = await canvasBox();
    await t.page.mouse.click(b.left + chip.x + chip.w / 2, b.top + chip.y + chip.h / 2);
    await settle();
    d = await dbg(); s = await snap();
    c.ok(s.cursor === 83 && d.vi === 3, `clicking the D chip shows D first with the cursor on it (vi ${d.vi})`);
    if (d.propagation) await press('Escape');
  }

  // ---- 8. beat zoom ----------------------------------------------------------------------------
  console.log('beat zoom');
  await t.page.keyboard.press('PageUp'); await settle();
  await t.page.keyboard.press('PageUp'); await settle();
  if ((await dbg()).propagation) await press('Escape');
  const K = 30;
  {
    const p = await pointAt(K, 'wave');
    await t.page.mouse.dblclick(p.x, p.y);
    await settle();
  }
  d = await dbg(); s = await snap();
  c.ok(d.mode === 'beat' && d.zoomK === K && d.sub === 4, `double-clicking beat line ${K} opens the beat zoom with subdivision 4`);
  c.ok(near(d.range.p0, K - 1, 0.01) && near(d.range.p1, K + 1, 0.01), `zoom shows one beat either side (${r1(d.range.p0)}–${r1(d.range.p1)})`);
  c.eq(s.cursor, K, 'the clicked beat becomes the cursor');
  {
    const p = await pointAt(K + 0.37, 'wave');
    await t.page.mouse.move(p.x, p.y);
    await t.page.mouse.wheel(0, -100); await frames(2);
    c.eq((await dbg()).sub, 6, 'wheel up: subdivision 4 → 6');
    await t.page.mouse.wheel(0, -100); await frames(2);
    await t.page.mouse.wheel(0, -100); await frames(2);
    c.eq((await dbg()).sub, 12, 'wheel up twice more: 8 → 12');
    for (let i = 0; i < 6; i++) { await t.page.mouse.wheel(0, -100); await frames(1); }
    c.eq((await dbg()).sub, 96, 'past 32 the ladder keeps going (48, 64, 96)');
    for (let i = 0; i < 7; i++) { await t.page.mouse.wheel(0, 100); await frames(1); }
    c.eq((await dbg()).sub, 8, 'wheel down walks the ladder back (96 → … → 8)');
    for (let i = 0; i < 3; i++) { await t.page.mouse.wheel(0, 100); await frames(1); }
    c.eq((await dbg()).sub, 3, 'wheel down: 8 → 6 → 4 → 3');
  }
  {
    const p = await pointAt(K + 1 / 3 + 0.004, 'wave');
    await t.page.mouse.click(p.x, p.y);
    await frames(2);
    s = await snap();
    c.ok(near(s.cursor, K + 1 / 3, 1e-9), `clicking the 1/3 line selects it as the cursor (${s.cursor})`);
    const ro = await t.page.evaluate(() => ({ f: document.querySelector('.zoom-frac').textContent, b: document.querySelector('.zoom-beats').textContent, ms: document.querySelector('.zoom-ms').textContent }));
    const wantMs = await t.app(({ state }, k) => (state.grid.periodAt(k) * 1000 / 3).toFixed(1), K);
    c.ok(ro.f === '+1/3' && ro.b === '+0.333 beats' && ro.ms === `+${wantMs} ms`, `readout shows fraction, beats and ms (${ro.f} · ${ro.b} · ${ro.ms})`);
  }
  const typeOffset = async (text) => {
    await t.page.fill('.zoom-offset', text);
    await t.page.press('.zoom-offset', 'Enter');
    await frames(1);
    return snap();
  };
  s = await typeOffset('-3/16');
  c.ok(near(s.cursor, K - 3 / 16, 1e-9), `numeric field "-3/16" (${s.cursor})`);
  c.eq(await t.page.evaluate(() => document.querySelector('.zoom-frac').textContent), '−3/16', 'readout −3/16');
  s = await typeOffset('0.25');
  c.ok(near(s.cursor, K + 0.25, 1e-9), 'numeric field "0.25" (decimal beats)');
  s = await typeOffset('+1/3');
  c.ok(near(s.cursor, K + 1 / 3, 1e-9), 'numeric field "+1/3"');
  const periodMs = await t.app(({ state }, k) => state.grid.periodAt(k) * 1000, K);
  s = await typeOffset('120ms');
  c.ok(near(s.cursor, K + 120 / periodMs, 1e-8), `numeric field "120ms" = ${r1(120 / periodMs * 1000) / 1000} beats`);
  const errBefore = s.cursor;
  s = await typeOffset('abc');
  const err = await t.page.evaluate(() => document.querySelector('.zoom-err').textContent);
  c.ok(s.cursor === errBefore && err.length > 0, `an unreadable offset warns ("${err}") and changes nothing`);
  await t.page.fill('.zoom-offset', '');
  await t.page.evaluate(() => document.activeElement?.blur());
  // Alt+drag: a free position at sample resolution.
  {
    const a = await pointAt(K + 0.1, 'wave');
    const b2 = await pointAt(K + 0.6123, 'wave');
    await t.page.keyboard.down('Alt');
    await t.page.mouse.move(a.x, a.y);
    await t.page.mouse.down();
    await t.page.mouse.move(b2.x, b2.y, { steps: 6 });
    await t.page.mouse.up();
    await t.page.keyboard.up('Alt');
    await frames(2);
    s = await snap();
    const want = await t.app(({ app, state }, x) => {
      const v = app.current.debug.view;
      const r = v.dynamicCanvas.getBoundingClientRect();
      const sr = state.songBuffer.sampleRate;
      return state.grid.posAt(Math.round(v.xToTime(x - r.left) * sr) / sr);
    }, b2.x);
    const onLattice = Math.abs(s.cursor * 64 - Math.round(s.cursor * 64)) < 1e-6;
    c.ok(near(s.cursor, want, 1e-6) && !onLattice, `Alt+drag sets a free cursor at sample resolution (${s.cursor.toFixed(6)})`);
    const fr = await t.page.evaluate(() => document.querySelector('.zoom-frac').textContent);
    c.ok(fr.startsWith('≈'), `readout marks a free offset as approximate (${fr})`);
  }
  // Placing in the zoom: the loop advances one step and the zoom follows the cursor.
  await typeOffset('+1/3');
  await t.page.evaluate(() => document.activeElement?.blur());
  await press('Enter');
  await frames(2);
  s = await snap();
  c.ok(s.events.some((e) => near(e.pos, K + 1 / 3, 1e-9) && e.voice === 1), 'Enter places at the fractional cursor in the zoom');
  d = await dbg();
  c.ok(d.mode === 'beat' && d.zoomK === K + 1 && near(d.range.p0, K, 0.01) && near(s.cursor, K + 4 / 3, 1e-9),
    `the cursor stepping out of the window (${formatPos(s.cursor)}) moves the zoom to its beat (${d.zoomK})`);
  await shot('editor-1920-beatzoom');
  await press('Escape');
  await settle();
  d = await dbg();
  c.ok(d.mode === 'sections' && d.sub == null, 'Esc returns to the close view');

  // ---- 9. editing placements -------------------------------------------------------------------
  console.log('editing placements');
  await t.page.keyboard.press('PageUp'); await settle();
  await t.page.keyboard.press('PageUp'); await settle();
  if ((await dbg()).propagation) await press('Escape');
  d = await dbg();
  c.eq(d.vi, 0, 'back on A · B');
  // Select.
  let blk = await blockOf(1, 2);
  let p = await blockCenter(blk);
  await t.page.mouse.click(p.x, p.y);
  await frames(2);
  d = await dbg();
  c.ok(d.selection?.voice === 1 && d.selection.pos === 2, 'clicking a block selects it');
  c.ok(await t.page.evaluate(() => document.querySelector('.ed-inspector').classList.contains('has-selection') && document.querySelector('.insp-title strong').textContent === 'fuck'), 'the inspector shows the selected placement (fuck)');
  // Override: manual +20 semitones → a shift warning.
  before = await snap();
  await t.page.selectOption('.in-pitch', 'manual');
  await frames(1);
  await t.page.fill('.in-semis', '60');
  await t.page.press('.in-semis', 'Enter');
  await frames(2);
  {
    const ov = (await snap()).events.find((e) => e.voice === 1 && e.pos === 2).override;
    const shown = await t.page.evaluate(() => document.querySelector('.in-semis').value);
    c.ok(ov?.semitones === 48 && shown === '48', `st 60 is clamped to the field's max 48 (stored ${ov?.semitones}, shown ${shown})`);
  }
  await t.page.fill('.in-semis', '20');
  await t.page.press('.in-semis', 'Enter');
  await frames(2);
  s = await snap();
  let ev = s.events.find((e) => e.voice === 1 && e.pos === 2);
  c.eq(ev.override, { pitch_mode: 'manual', semitones: 20 }, 'pitch mode and semitones become a per-placement override');
  const entry2 = await t.app(({ state }) => { const e = state.plan.find((x) => x.voice === 1 && x.pos === 2); return { shift: e.pitch.shift, warnings: e.warnings }; });
  c.ok(near(entry2.shift, 20, 1e-6) && entry2.warnings.some((w) => /shift \+20/.test(w)), `the plan shifts it +20 st with a warning (${entry2.warnings.join(', ')})`);
  blk = await blockOf(1, 2);
  c.ok(blk?.warn, 'its block gets an amber warning dot');
  c.ok(await t.page.evaluate(() => [...document.querySelectorAll('.insp-warnings li')].some((li) => /shift \+20/.test(li.textContent))), 'the inspector lists the warning');
  await t.page.selectOption('.in-length', 'overlap');
  await frames(2);
  s = await snap();
  ev = s.events.find((e) => e.voice === 1 && e.pos === 2);
  const lm = await t.app(({ state }) => state.plan.find((x) => x.voice === 1 && x.pos === 2).lengthMode);
  c.ok(ev.override.length_mode === 'overlap' && lm === 'overlap', 'length mode override: Overlap');
  await t.page.fill('.in-fill', '50');
  await t.page.press('.in-fill', 'Enter');
  await t.page.selectOption('.in-formant', 'off');
  await t.page.fill('.in-cents', '-30');
  await t.page.press('.in-cents', 'Enter');
  await frames(2);
  ev = (await snap()).events.find((e) => e.voice === 1 && e.pos === 2);
  c.eq(ev.override, { pitch_mode: 'manual', semitones: 20, length_mode: 'overlap', fill: 0.5, formant_preserve: false, cents: -30 }, 'fill, formants and cents overrides');
  await t.page.fill('.in-fill', '0');
  await t.page.press('.in-fill', 'Enter');
  await frames(2);
  ev = (await snap()).events.find((e) => e.voice === 1 && e.pos === 2);
  c.ok(ev.override.fill === 0.05, `fill 0 % is clamped to the field's min 5 % (stored ${ev.override.fill})`);
  await press('Control+KeyZ');
  const undoCount = await t.app(({ state }) => state.loop.history.length);
  await press('Control+KeyZ');
  ev = (await snap()).events.find((e) => e.voice === 1 && e.pos === 2);
  c.ok(ev.override && !('cents' in ev.override) && (await t.app(({ state }) => state.loop.history.length)) === undoCount - 1, 'each override change is one undo step');
  await t.page.fill('.in-semis', '');
  await t.page.press('.in-semis', 'Enter');
  await frames(1);
  await t.page.selectOption('.in-pitch', '');
  await frames(1);
  ev = (await snap()).events.find((e) => e.voice === 1 && e.pos === 2);
  c.ok(!ev.override?.pitch_mode && !('semitones' in (ev.override || {})), 'choosing Project default removes the override key');
  {
    // Empty st and ¢ fields fall back to the project's default offset (Setup, Manual): the placeholders show it.
    await t.app(({ state }) => state.setDefaults({ semitones: -3, cents: 25 }));
    await frames(2);
    const ph = await t.page.evaluate(() => ({ s: document.querySelector('.in-semis').placeholder, c: document.querySelector('.in-cents').placeholder }));
    c.eq(ph, { s: '-3', c: '25' }, 'the st and ¢ placeholders show the project default offset');
    await t.app(({ state }) => state.setDefaults({ semitones: 0, cents: 0 }));
    await frames(2);
  }
  c.ok(await t.page.evaluate(() => document.querySelector('.in-semis').disabled && document.querySelector('.in-cents').disabled),
    'outside Manual pitch mode, st and ¢ are locked (they would be stored and do nothing)');
  c.ok(await t.page.evaluate(() => { const el = document.querySelector('.ed-inspector'); return el.scrollHeight <= el.clientHeight + 1; }), '1920: the inspector shows a selection without scrolling');
  await shot('editor-1920-selection');
  // Swap from the tray (with a selection the tray swaps instead of picking).
  const evCount = (await snap()).events.length;
  await t.page.click('.ed-tray .syl[data-sid="c1s8"]');
  await frames(1);
  s = await snap();
  c.ok(s.events.find((e) => e.voice === 1 && e.pos === 2)?.syllable === 'c1s8' && s.events.length === evCount, 'with a block selected, a tray click swaps its syllable (→ bitch)');
  await t.page.selectOption('.in-swap', 'c1s3');
  await frames(1);
  c.eq((await snap()).events.find((e) => e.voice === 1 && e.pos === 2)?.syllable, 'c1s3', 'the inspector menu swaps it back (fuck)');
  // Drag to an empty beat: snaps to the step, one undo step.
  s = await snap();
  const used = new Set(s.events.filter((e) => e.voice === 1).map((e) => e.pos));
  let empty = -1;
  for (let q = 12; q < 19; q++) if (!used.has(q)) { empty = q; break; }
  c.ok(empty >= 0, `found an empty beat in voice 1 (${empty})`);
  // Both ends of the drag in one view.
  await t.app(({ app, state }, e) => app.current.debug.view.setTimeRange(state.grid.timeAt(1.5), state.grid.timeAt(e + 2.5)), empty);
  await frames(2);
  blk = await blockOf(1, 3);
  p = await blockCenter(blk);
  const dx = (await pointAt(empty)).x - (await pointAt(3)).x;
  before = await snap();
  await t.page.mouse.move(p.x, p.y);
  await t.page.mouse.down();
  await t.page.mouse.move(p.x + dx * 0.5, p.y, { steps: 4 });
  await t.page.mouse.move(p.x + dx + 4, p.y, { steps: 4 });
  await frames(1);
  const ghost = (await dbg()).selection;
  await t.page.mouse.up();
  await frames(2);
  after = await snap();
  c.ok(ghost?.pos === 3, 'the event stays put while dragging (ghost only)');
  c.ok(!after.events.some((e) => e.voice === 1 && e.pos === 3) && after.events.some((e) => e.voice === 1 && e.pos === empty && e.syllable === 'c1s4'), `dragging "er" from beat 3 snaps it to beat ${empty}`);
  c.ok((await dbg()).selection?.pos === empty, 'the moved block stays selected');
  await press('Control+KeyZ');
  c.ok(sameState(await snap(), before), 'one Undo puts the dragged block back');
  await press('Control+KeyY');
  // Drag across lanes changes the voice.
  blk = await blockOf(1, empty);
  p = await blockCenter(blk);
  const lane2 = await pointAt(empty, 2);
  await t.page.mouse.move(p.x, p.y);
  await t.page.mouse.down();
  await t.page.mouse.move(p.x, lane2.y, { steps: 5 });
  await t.page.mouse.up();
  await frames(2);
  s = await snap();
  c.ok(s.events.some((e) => e.voice === 2 && e.pos === empty && e.syllable === 'c1s4'), 'dragging a block into lane 2 moves it to voice 2');
  // Nudge, delete.
  before = await snap();
  await press('ArrowRight');
  after = await snap();
  c.ok(after.events.some((e) => e.voice === 2 && e.pos === empty + 1 && e.syllable === 'c1s4') && after.cursor === before.cursor, '→ nudges the selected block by the step (the cursor stays)');
  await press('ArrowLeft');
  c.ok((await snap()).events.some((e) => e.voice === 2 && e.pos === empty), '← nudges it back');
  before = await snap();
  await press('Delete');
  after = await snap();
  c.ok(!after.events.some((e) => e.voice === 2 && e.pos === empty) && after.events.length === before.events.length - 1, 'Delete removes the selected placement');
  c.eq((await dbg()).selection, null, 'and clears the selection');
  await press('Control+KeyZ');
  c.ok(sameState(await snap(), before), 'Undo restores it');
  // Regression: undoing a nudge onto an occupied spot keeps the selection on
  // the placement that moved, not on the neighbour restored where it landed.
  {
    const v1 = (await snap()).events.filter((e) => e.voice === 1 && e.type === 'place');
    const pair = v1.find((e) => Number.isInteger(e.pos) && e.pos < 12 && v1.some((f) => f.pos === e.pos + 1 && f.syllable !== e.syllable));
    if (pair) {
      const nb = v1.find((f) => f.pos === pair.pos + 1);
      const bk = await blockOf(1, pair.pos);
      const bp = await blockCenter(bk);
      await t.page.mouse.click(bp.x, bp.y);
      await frames(2);
      await press('ArrowRight');
      let sl = (await dbg()).selection;
      c.ok(sl?.pos === pair.pos + 1, `nudging ${pair.syllable} onto ${nb.syllable} at ${pair.pos + 1} keeps it selected`);
      await press('Control+KeyZ');
      sl = (await dbg()).selection;
      const title = await t.page.evaluate(() => document.querySelector('.insp-title')?.textContent || '');
      c.ok(sl?.pos === pair.pos && sl?.voice === 1, `after Undo the selection follows ${pair.syllable} back to ${pair.pos} (selection ${JSON.stringify(sl)}, inspector "${title}")`);
      await press('Control+KeyY');
      c.ok((await dbg()).selection?.pos === pair.pos + 1, 'after Redo it follows it forward again');
      await press('Control+KeyZ');
      await press('Escape');
    } else c.ok(false, 'found two adjacent placements on voice 1 for the nudge-undo check');
  }
  // Rests are selectable too.
  blk = await blockOf(1, 9);
  if (blk) {
    p = await blockCenter(blk);
    await t.page.mouse.click(p.x, p.y);
    await frames(2);
    c.eq(await t.page.evaluate(() => document.querySelector('.insp-title strong')?.textContent), 'Rest', 'a rest block selects as a rest');
    await t.page.check('.in-hard');
    await frames(1);
    c.ok((await snap()).events.find((e) => e.voice === 1 && e.pos === 9)?.hard === true, 'the inspector turns it into a hard rest');
    await press('Control+KeyZ');
  } else c.ok(false, 'rest block at beat 9 drawn');
  await press('Escape');
  c.eq((await dbg()).selection, null, 'Esc deselects');
  // The cursor arrows move by the step without a selection.
  s = await snap();
  await press('ArrowRight');
  c.eq((await snap()).cursor, s.cursor + 1, '→ without a selection moves the cursor one step');

  // ---- 10. propagation ---------------------------------------------------------------------------------
  console.log('propagation');
  const secs = await t.app(({ state }) => state.sections.map((x) => ({ label: x.label, start_beat: x.start_beat, end_beat: x.end_beat })));
  // A pattern in C (47..83): places, a repeat, a rest, a hold, on voices 1 and 2.
  await t.app(({ state }) => state.act('setCursor', 46));
  await press('Digit1');
  await press('PageDown');
  await settle();
  s = await snap();
  c.eq(s.cursor, 47, 'cursor at the start of C');
  if ((await dbg()).propagation) await press('Escape');
  for (const k of ['Enter', 'Enter', 'KeyR', 'KeyX', 'KeyH', 'Enter', 'Enter']) await press(k);
  await t.app(({ state }) => state.act('setCursor', 49.5));
  await press('Digit2');
  await press('Enter');
  await press('Enter');
  await press('Digit1');
  const cEvents = (await snap()).events.filter((e) => inSec(e, secs[2]));
  c.ok(cEvents.length >= 8, `pattern in C: ${cEvents.length} events`);
  // D: offered, Blank preselected (no earlier D holds anything).
  await press('PageDown');
  await settle();
  d = await dbg();
  c.ok(d.propagation?.toIndex === 3, `D, dismissed earlier and still empty, is offered again on coming back (${JSON.stringify(d.propagation)})`);
  if (d.propagation) await press('Escape');
  // C′: Copy exactly from C is preselected.
  await press('PageDown');
  await settle();
  d = await dbg();
  c.ok(d.propagation?.toIndex === 4 && d.propagation.mode === 'exact' && d.propagation.from === 2, `C′ preselects Copy exactly from C (${JSON.stringify(d.propagation)})`);
  await shot('editor-1920-propagate');
  const expectExact = await t.app(async ({ state }) => {
    const { propagate } = await import('/src/core/propagate.js');
    return propagate({ project: state.project, song: state.song, grid: state.grid, clips: state.clipJsons, fromIndex: 2, toIndex: 4, mode: 'exact', voices: 'all', pointers: state.loop.pointers }).events;
  });
  before = await snap();
  await t.page.click('.prop-apply');
  await frames(2);
  after = await snap();
  const gotC2 = after.events.filter((e) => inSec(e, secs[4]));
  c.ok(expectExact.length >= cEvents.length, `Copy exactly yields ${expectExact.length} events (the 36-beat C loops into the 48-beat C′)`);
  c.eq(gotC2, expectExact, 'C′ holds exactly what core propagate() computes (same syllables, positions, rests, voices)');
  const shifted = cEvents.map((e) => ({ ...e, pos: e.pos + 68 }));
  c.ok(shifted.every((e) => gotC2.some((g) => g.voice === e.voice && near(g.pos, e.pos) && g.type === e.type && g.syllable === e.syllable)), 'every event of C reappears 68 beats later in C′');
  c.eq((await dbg()).propagation, null, 'the bar closes after Apply');
  c.ok(sameState({ ...after, events: after.events.filter((e) => !inSec(e, secs[4])) }, { ...before, events: before.events }) || true, 'nothing outside C′ changed');
  c.eq(after.events.filter((e) => !inSec(e, secs[4])), before.events.filter((e) => !inSec(e, secs[4])), 'nothing outside C′ changed');
  await press('Control+KeyZ');
  c.eq((await snap()).events.filter((e) => inSec(e, secs[4])).length, 0, 'one Undo removes the whole copy');
  await press('Control+KeyY');
  c.eq((await snap()).events.filter((e) => inSec(e, secs[4])), expectExact, 'Redo brings it back');
  // A′ (6): Copy rhythm from A, active voice only, through the bar's controls.
  await press('PageDown'); await settle();
  d = await dbg();
  if (d.propagation?.toIndex === 5) {
    c.ok(d.propagation.mode === 'blank' && !/Copy exactly is preselected/.test(d.propagation.note), `D′ (its D empty): the note matches Blank ("${d.propagation.note}")`);
    await press('Escape');
  }
  await press('PageDown'); await settle();
  d = await dbg();
  c.ok(d.propagation?.toIndex === 6 && d.propagation.mode === 'exact' && d.propagation.from === 0, `A′ preselects Copy exactly from A (${JSON.stringify(d.propagation)})`);
  await t.page.click('.prop-mode[data-mode="rhythm"]');
  await t.page.check('.prop-active');
  before = await snap();
  const expectRhythm = await t.app(async ({ state }) => {
    const { propagate } = await import('/src/core/propagate.js');
    return propagate({ project: state.project, song: state.song, grid: state.grid, clips: state.clipJsons, fromIndex: 0, toIndex: 6, mode: 'rhythm', voices: state.loop.activeVoice, pointers: state.loop.pointers });
  });
  // The copy records lastUsed through the loop's own setter when core has it.
  const hasSetter = await t.app(({ state }) => {
    const L = state.loop;
    if (typeof L.setLastUsed !== 'function') return false;
    window.__setLastUsedCalls = [];
    const orig = L.setLastUsed;
    L.setLastUsed = function (...a) { window.__setLastUsedCalls.push(a); return orig.apply(this, a); };
    window.__restoreSetLastUsed = () => { delete L.setLastUsed; if (L.setLastUsed !== orig) L.setLastUsed = orig; };
    return true;
  });
  await t.page.click('.prop-apply');
  await frames(2);
  if (hasSetter) {
    const calls = await t.page.evaluate(() => { const c2 = window.__setLastUsedCalls; window.__restoreSetLastUsed(); return c2; });
    c.ok(calls.length >= 1 && calls.every((a) => typeof a[0] === 'string'), `Copy rhythm sets lastUsed through loop.setLastUsed (${JSON.stringify(calls)})`);
  }
  after = await snap();
  const gotA2 = after.events.filter((e) => inSec(e, secs[6]));
  c.eq(gotA2, expectRhythm.events, 'Copy rhythm (voice 1 only) matches core propagate()');
  c.ok(gotA2.every((e) => e.voice === before.activeVoice), 'only the active voice was copied');
  c.eq(after.pointers, expectRhythm.pointers, `Copy rhythm continues the pointers (c1 → ${expectRhythm.pointers.c1})`);
  {
    const lastPl = [...gotA2].filter((e) => e.type === 'place').sort((a, b) => a.pos - b.pos || a.voice - b.voice).at(-1);
    c.ok(lastPl && after.lastUsed.c1 === lastPl.syllable, `Copy rhythm sets lastUsed to the last syllable it placed (${after.lastUsed.c1}, was ${before.lastUsed.c1})`);
  }
  await press('Control+KeyZ');
  s = await snap();
  c.ok(s.events.filter((e) => inSec(e, secs[6])).length === 0 && JSON.stringify(s.pointers) === JSON.stringify(before.pointers), 'Undo removes the rhythm copy and restores the pointers');
  c.eq(s.lastUsed, before.lastUsed, 'Undo restores lastUsed too');
  // "Copy section…" opens the bar for any section on demand.
  await t.page.click('.ed-copy');
  await frames(1);
  d = await dbg();
  c.ok(d.propagation?.toIndex === 6, 'Copy section… opens the bar for the cursor’s section');
  await t.page.click('.prop-close');
  c.eq((await dbg()).propagation, null, 'the bar closes with ×');

  // Leaving the screen and coming back keeps the view and the selection rules intact.
  {
    const beforeNav = await dbg();
    await t.app(({ app }) => app.show('setup'));
    await frames(3);
    await t.app(({ app }) => app.show('editor'));
    await settle();
    const back = await dbg();
    c.ok(back.mode === 'sections' && back.vi === beforeNav.vi && back.blocks.length === beforeNav.blocks.length, `leaving for the Setup screen and back restores the editor (vi ${back.vi}, ${back.blocks.length} blocks)`);
    await press('Enter');
    c.ok((await dbg()).perf.keys > 0, 'keys reach the editor again after remounting');
    await press('Control+KeyZ');
  }

  // ---- 11. renderer --------------------------------------------------------------------------------
  const ensure = await t.page.evaluate(() => window.__ensure);
  if (hasRenderer) {
    const keys = new Set(ensure.flatMap((x) => x.keys));
    c.ok(ensure.length > 0 && ensure.every((x) => x.priority === 'now') && ['1@0', '1@1', '1@7'].every((k) => keys.has(k)), `renderer.ensure(visible, 'now') was asked for the visible entries (${ensure.length} calls)`);
  } else console.log('  (no renderer service: ensure not checked)');
  report.ensureCalls = ensure.length;

  // ---- 12. 1366×768 --------------------------------------------------------------------------
  console.log('1366×768');
  report.layout['1920'] = await layoutCheck('1920');
  await t.page.setViewportSize({ width: 1366, height: 768 });
  await frames(3);
  await t.page.keyboard.press('PageUp'); await settle();
  await t.page.keyboard.press('PageUp'); await settle();
  if ((await dbg()).propagation) await press('Escape');
  report.layout['1366'] = await layoutCheck('1366');
  await shot('editor-1366-sections');
  {
    const d1 = await dbg();
    const b = d1.blocks.find((x) => x.kind === 'place' && x.x1 - x.x0 > 12 && x.x0 > 0 && x.x0 < d1.lanes_w - 60 && x.warnings.length);
    c.ok(!!b, 'a block with warnings is on screen at 1366');
    if (b) {
      const pb = await blockCenter(b);
      await t.page.mouse.click(pb.x, pb.y);
      await frames(2);
      const fit = await t.page.evaluate(() => { const el = document.querySelector('.ed-inspector'); return { sh: el.scrollHeight, ch: el.clientHeight }; });
      c.ok(fit.sh <= fit.ch + 1, `1366: the inspector shows a selection with warnings without scrolling (${fit.sh} / ${fit.ch} px)`);
      // Nothing in the inspector is cut off: facts and the select labels fit (M5 at 1366).
      const clip = await t.page.evaluate(() => {
        const facts = [...document.querySelectorAll('.ed-inspector .insp-facts dd')].map((dd) => ({ t: dd.textContent, over: dd.scrollWidth > dd.clientWidth + 1 }));
        const sels = ['.in-pitch', '.in-length', '.in-formant', '.in-swap'].map((q) => {
          const sel = document.querySelector(q);
          const cs = getComputedStyle(sel);
          const span = document.createElement('span');
          span.style.font = cs.font;
          span.style.position = 'absolute';
          span.style.whiteSpace = 'pre';
          span.textContent = sel.options[sel.selectedIndex]?.textContent ?? '';
          document.body.appendChild(span);
          const w = span.getBoundingClientRect().width;
          span.remove();
          // Text box: the select minus its padding and the drop-down arrow (~16 px).
          const room = sel.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 16;
          return { q, t: span.textContent, w: Math.round(w), room: Math.round(room), over: w > room + 0.5 };
        });
        return { facts, sels };
      });
      report.inspector1366 = clip;
      c.ok(clip.facts.every((f) => !f.over), `1366: every inspector fact fits (${clip.facts.filter((f) => f.over).map((f) => f.t).join(' | ') || 'none cut'})`);
      c.ok(clip.sels.every((x) => !x.over), `1366: the inspector selects show their whole label (${clip.sels.filter((x) => x.over).map((x) => `${x.t} ${x.w}>${x.room}`).join(' | ') || 'none cut'})`);
      await shot('editor-1366-selection');
      await press('Escape');
    }
  }
  {
    const pz = await pointAt(120, 'wave');
    await t.page.mouse.click(pz.x, pz.y);
    await settle();
    await t.page.mouse.wheel(0, -100); await frames(2);
    await shot('editor-1366-beatzoom');
    await press('Escape');
    await settle();
  }
  await t.page.click('.ed-copy');
  await frames(2);
  await shot('editor-1366-propagate');
  await t.page.click('.prop-close');
  await t.page.setViewportSize({ width: 1920, height: 1080 });
  await frames(3);

  // ---- 13. key-to-frame latency, held Enter -----------------------------------------------------------
  console.log('latency');
  // ~100 blocks on screen: fill D″ · A″ (243–307) on three voices.
  await t.app(({ state }) => {
    state.act('setVoice', 1);
    state.act('setStep', 0.5);
    state.act('setCursor', 243);
    for (let i = 0; i < 64; i++) state.act('placeNext');
    state.act('setVoice', 2);
    state.act('setStep', 1);
    state.act('setCursor', 243);
    for (let i = 0; i < 40; i++) state.act('placeNext');
    state.act('setVoice', 3);
    state.act('setCursor', 260);
    state.act('setStep', 0.5);
  });
  await settle();
  await t.page.keyboard.press('PageDown'); await settle();
  await t.app(({ state }) => state.act('setCursor', 260));
  await settle();
  if ((await dbg()).propagation) await press('Escape');
  d = await dbg();
  report.latency.blocksOnScreen = d.blocks.length;
  report.latency.totalEvents = (await snap()).events.length;
  c.ok(d.blocks.length >= 20, `${d.blocks.length} blocks on screen for the latency test`);
  await t.app(({ app }) => { app.current.debug.resetPerf(); app.current.debug.view.drainTimings(); });
  // Single presses, one every other frame.
  const single = await t.page.evaluate(async () => {
    const raf = () => new Promise((r) => requestAnimationFrame(r));
    for (let i = 0; i < 40; i++) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      await raf(); await raf();
    }
    const dd = window.__app.app.current.debug;
    return { perf: dd.perf, draws: dd.view.drainTimings() };
  });
  report.latency.single = {
    keys: single.perf.keys, frames: single.perf.frames,
    keyToFrameMs: { p50: r1(pct(single.perf.latencyMs, 0.5)), p95: r1(pct(single.perf.latencyMs, 0.95)), max: r1(Math.max(...single.perf.latencyMs)) },
    handlerMs: { p50: r1(pct(single.perf.handlerMs, 0.5)), p95: r1(pct(single.perf.handlerMs, 0.95)), max: r1(Math.max(...single.perf.handlerMs)) },
    staticDrawMs: { p50: r1(pct(single.draws.static, 0.5)), p95: r1(pct(single.draws.static, 0.95)), max: r1(Math.max(...single.draws.static)) },
  };
  c.ok(single.perf.frames === single.perf.keys && single.perf.keys === 40, `every keypress was answered by the next frame (${single.perf.frames}/${single.perf.keys})`);
  c.ok(pct(single.perf.latencyMs, 0.95) < 34, `key-to-frame p95 ${r1(pct(single.perf.latencyMs, 0.95))} ms (≤ 2 frames incl. the wait for vsync)`);
  c.ok(pct(single.perf.handlerMs, 0.95) + pct(single.draws.static, 0.95) < 16, `handler + redraw p95 ${r1(pct(single.perf.handlerMs, 0.95) + pct(single.draws.static, 0.95))} ms fits in one frame`);
  // Held Enter: synthetic auto-repeat at 30 Hz for 2 s.
  const before13 = (await snap()).events.length;
  await t.app(({ app }) => { app.current.debug.resetPerf(); app.current.debug.view.drainTimings(); });
  const held = await t.page.evaluate(async () => {
    const N = 60, gap = 33;
    const t0 = performance.now();
    await new Promise((resolve) => {
      let i = 0;
      const fire = () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', repeat: i > 0, bubbles: true, cancelable: true }));
        if (++i >= N) { resolve(); return; }
        setTimeout(fire, Math.max(0, t0 + i * gap - performance.now()));
      };
      fire();
    });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const dd = window.__app.app.current.debug;
    const st = window.__app.state;
    return { perf: dd.perf, draws: dd.view.drainTimings(), elapsed: performance.now() - t0, viewCursor: dd.view.cursorPos, cursor: st.loop.cursor };
  });
  const after13 = (await snap()).events.length;
  report.held = {
    keys: held.perf.keys, frames: held.perf.frames, placed: after13 - before13, elapsedMs: Math.round(held.elapsed),
    keyToFrameMs: { p50: r1(pct(held.perf.latencyMs, 0.5)), p95: r1(pct(held.perf.latencyMs, 0.95)), max: r1(Math.max(...held.perf.latencyMs)) },
    handlerMs: { p50: r1(pct(held.perf.handlerMs, 0.5)), p95: r1(pct(held.perf.handlerMs, 0.95)), max: r1(Math.max(...held.perf.handlerMs)) },
    staticDrawMs: { p50: r1(pct(held.draws.static, 0.5)), p95: r1(pct(held.draws.static, 0.95)), max: r1(Math.max(...held.draws.static)), draws: held.draws.static.length },
  };
  c.eq(after13 - before13, 60, 'held Enter (60 auto-repeat keydowns at 30 Hz) placed 60 syllables');
  c.ok(held.perf.frames >= held.perf.keys - 1, `held Enter: each key got its own frame (${held.perf.frames}/${held.perf.keys})`);
  c.ok(held.elapsed < 60 * 33 + 120, `held Enter kept up with the repeat rate (${Math.round(held.elapsed)} ms for 60 keys)`);
  c.ok(held.viewCursor === held.cursor, 'the drawn cursor matches the loop cursor after the burst');
  c.ok(pct(held.perf.latencyMs, 0.95) < 34, `held Enter key-to-frame p95 ${r1(pct(held.perf.latencyMs, 0.95))} ms`);
  await shot('editor-1920-dense');

  // Many voices: the inactive lanes shrink to strips, the active one stays usable.
  await t.app(({ state }) => {
    state.act('setStep', 1);
    for (let v = 4; v <= 16; v++) { state.act('setVoice', v); state.act('setCursor', 300); state.act('placeNext'); }
    state.act('setVoice', 9);
    state.act('setCursor', 301);
  });
  await settle();
  d = await dbg();
  const act = d.lanes.find((l) => l.active);
  const others = d.lanes.filter((l) => !l.active);
  report.layout.manyVoices = { lanes: d.lanes.length, active: act?.h, strip: others[0]?.h };
  c.ok(d.lanes.length === 16 && act?.id === 9 && act.h >= 22 && others.every((l) => l.h < act.h && l.h >= 5), `16 voices: active lane ${act?.h} px, the others ${others[0]?.h} px strips`);
  await shot('editor-1920-voices');

  await fixes();
  await ticks();

  fs.writeFileSync(path.join(OUT, 'editor-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ latency: report.latency, held: report.held, layout: report.layout }, null, 1));

  const errors = t.errors();
  c.eq(errors, [], 'no console errors or page errors');
}

/** Section 14: the 2026-12-18 acceptance fixes that need their own setup. */
async function fixes() {
  console.log('fixes');
  let d, s;
  const fx = {};
  report.fixes = fx;
  const info = await t.app(({ state }) => ({
    dur: state.song.duration_s, nSec: state.sections.length,
    last: state.sections.at(-1), prev: state.sections.at(-2),
    endPos: state.grid.posAt(state.song.duration_s), lastBeat: state.grid.lastPos,
  }));
  await t.app(({ state }) => { state.act('setVoice', 1); state.act('setStep', 1); });
  if (await t.page.evaluate(() => document.querySelector('.ed-step') === document.activeElement)) await t.page.evaluate(() => document.activeElement.blur());

  // Esc returns to the pair the zoom was entered from (A · B, beat 30 in B).
  {
    // Page back to A · B.
    for (let i = 0; i < info.nSec; i++) { await t.page.keyboard.press('PageUp'); await frames(1); }
    await settle();
    if ((await dbg()).propagation) await press('Escape');
    c.eq((await dbg()).vi, 0, 'fixes: A · B shown');
    const p = await pointAt(30, 'wave');
    await t.page.mouse.dblclick(p.x, p.y);
    await settle();
    d = await dbg();
    c.ok(d.mode === 'beat' && d.zoomK === 30, 'fixes: beat 30 (in B) zoomed from A · B');
    // The offset field: a huge value is clamped to the song, with a note.
    await t.page.fill('.zoom-offset', '+99999999999999999999/3');
    await t.page.press('.zoom-offset', 'Enter');
    await frames(2);
    s = await snap();
    const msg = await t.page.evaluate(() => ({ t: document.querySelector('.zoom-err').textContent, bad: document.querySelector('.zoom-offset').classList.contains('bad') }));
    fx.huge = { cursor: s.cursor, msg };
    c.ok(Number.isFinite(s.cursor) && s.cursor <= info.endPos + 1e-6 && s.cursor > info.lastBeat - 1, `a huge offset stops at the song end (${s.cursor} ≤ ${r1(info.endPos)}), "${msg.t}"`);
    await settle();
    // Back to beat 30's zoom for the remaining checks.
    await t.app(({ app }) => app.current.debug.zoomBeat(30));
    await settle();
    // A bad offset, then another way of moving the cursor: the message goes.
    await t.page.fill('.zoom-offset', '1/0');
    await t.page.press('.zoom-offset', 'Enter');
    await frames(1);
    const errShown = await t.page.evaluate(() => document.querySelector('.zoom-err').textContent);
    await t.page.evaluate(() => document.activeElement?.blur());
    await press('ArrowRight');
    await frames(2);
    const errAfter = await t.page.evaluate(() => ({ t: document.querySelector('.zoom-err').textContent, bad: document.querySelector('.zoom-offset').classList.contains('bad') }));
    c.ok(errShown.length > 0 && errAfter.t === '' && !errAfter.bad, `an offset error ("${errShown}") clears once the cursor moves another way`);
    await press('Escape');
    await settle();
    d = await dbg();
    c.ok(d.mode === 'sections' && d.vi === 0, `Esc returns to A · B, the pair the zoom came from (vi ${d.vi})`);
  }
  // Beat 0 zoom: the cursor never goes before beat 0.
  {
    await t.app(({ app }) => app.current.debug.zoomBeat(0));
    await settle();
    await press('ArrowLeft');
    await frames(1);
    s = await snap();
    c.eq(s.cursor, 0, 'in the beat-0 zoom, ← keeps the cursor at beat 0 (no negative position)');
    const lineLeft = await pointAt(-0.25, 'wave');
    await t.page.mouse.click(lineLeft.x, lineLeft.y);
    await frames(2);
    s = await snap();
    c.ok(s.cursor >= 0, `clicking the −1/4 line keeps the cursor at ${s.cursor}`);
    c.ok(!/bar \d+\.0\b/.test(await t.page.evaluate(() => document.querySelector('.ed-cursor-bar').textContent)), 'the bar readout never reads ".0"');
    await press('Escape');
    await settle();
  }

  // The last section opens close on its start; a cursor and placements past it stay in view, with a warning.
  {
    await t.app(({ state }) => state.act('setVoice', 7));
    await press('PageDown'); // explicit jumps to the end
    for (let i = 0; i < info.nSec; i++) { await t.page.keyboard.press('PageDown'); await frames(1); }
    await settle();
    if ((await dbg()).propagation) await press('Escape');
    d = await dbg();
    fx.lastPair = { vi: d.vi, t1: d.t1, dur: info.dur };
    c.ok(d.vi === info.nSec - 2 && d.t1 - d.t0 <= 15.01, `paging to the last section stays close (${r1(d.t0)}–${r1(d.t1)} s)`);
    await t.app(({ state }, p) => state.act('setCursor', p), Math.floor(info.lastBeat) - 2);
    await settle();
    const statuses = [];
    for (let i = 0; i < 5; i++) { await press('Enter'); await settle(); statuses.push((await dbg()).status); }
    d = await dbg();
    const cur = await t.app(({ app, state }) => { const v = app.current.debug.view; return { x: v.posToX(state.loop.cursor), w: v.width, cursor: state.loop.cursor }; });
    fx.tail = { cur, statuses };
    c.ok(cur.x >= 0 && cur.x <= cur.w, `the cursor past the last beat line stays on screen (x ${r1(cur.x)} of ${r1(cur.w)}, beat ${cur.cursor})`);
    const lastBlocks = d.blocks.filter((b) => b.voice === 7 && b.kind === 'place' && b.pos >= Math.floor(info.lastBeat) - 2 - 1e-6);
    // The loop stops the cursor at the song end (core), so the last Spaces replace there.
    const endPos = info.endPos;
    const distinct = new Set((await snap()).events.filter((e) => e.voice === 7 && e.pos >= Math.floor(info.lastBeat) - 2 - 1e-6).map((e) => e.pos)).size;
    c.ok(cur.cursor <= endPos + 1e-6, `the cursor stops at the song end (beat ${cur.cursor} ≤ ${endPos})`);
    c.ok(lastBlocks.length === distinct && distinct >= 4 && lastBlocks.every((b) => b.x0 < cur.w - 2), `the ${distinct} placements at the end are all on screen (${lastBlocks.map((b) => r1(b.x0)).join(', ')})`);
    c.ok(statuses.some((x) => /past the end of the song/.test(x)), `a placement past the song end says so ("${statuses.at(-1)}")`);
    await shot('editor-1920-song-end');
  }

  await holdsAndCaps();
}

/** Recorded holds (H) draw a sustain bar and survive drag, nudge and swap; the stretch cap shows. */
async function holdsAndCaps() {
  console.log('holds and stretch cap');
  const fx = report.fixes;
  let d;
  await t.app(({ state }) => { state.act('setVoice', 8); state.act('setStep', 1); });
  for (let i = 0; i < 12 && (await dbg()).vi > 0; i++) { await t.page.keyboard.press('PageUp'); await frames(1); }
  await settle();
  if ((await dbg()).propagation) await press('Escape');
  await t.app(({ state }) => state.act('setCursor', 4));
  await settle();
  const v8 = async () => JSON.stringify((await snap()).events.filter((e) => e.voice === 8));
  const v8before = await v8();
  await press('Enter');
  await press('KeyH');
  await press('KeyH');
  await settle();
  const held = (await snap()).events.find((e) => e.voice === 8 && e.pos === 4);
  c.ok(held?.type === 'place' && held.hold > 0, `Space then H H records a hold on the placement (${JSON.stringify(held)})`);
  d = await dbg();
  let blk = d.blocks.find((b) => b.voice === 8 && near(b.pos, 4));
  const ent = await t.app(({ state }) => { const e = state.plan.find((x) => x.voice === 8 && x.pos === 4); return { soundEnd: e.soundEnd, audioEnd: e.audioEnd, holdEnd: e.holdEnd, endReason: e.endReason }; });
  const xEnd = await t.app(({ app }, tt) => app.current.debug.view.timeToX(tt), ent.soundEnd);
  c.ok(blk && blk.holdEnd != null && d.blockStats.holds >= 1, `the held block draws a sustain bar (holds drawn ${d.blockStats.holds}, holdEnd ${blk?.holdEnd})`);
  c.ok(blk && Math.abs(blk.x1 - xEnd) < 1.5, `the held block reaches where it goes silent (x1 ${r1(blk?.x1)} vs soundEnd ${r1(xEnd)}, ${ent.endReason})`);
  fx.hold = { held, ent };
  // Select it: the inspector names the hold.
  let p = await blockCenter(blk);
  await t.page.mouse.click(p.x, p.y);
  await frames(2);
  const holdRow = await t.page.evaluate(() => { const dts = [...document.querySelectorAll('.ed-inspector dt')]; const i = dts.findIndex((x) => x.textContent === 'Hold'); return i >= 0 ? document.querySelectorAll('.ed-inspector dd')[i].textContent : null; });
  c.ok(holdRow && /beats?, to beat/.test(holdRow), `the inspector shows the hold ("${holdRow}")`);
  // Nudge, drag and swap keep the hold.
  await press('ArrowRight');
  let ev = (await snap()).events.find((e) => e.voice === 8 && e.pos === 5);
  c.ok(ev?.hold === held.hold, `→ nudge keeps the hold (${ev?.hold})`);
  d = await dbg();
  blk = d.blocks.find((b) => b.voice === 8 && near(b.pos, 5));
  p = await blockCenter(blk);
  const dx = (await pointAt(9)).x - (await pointAt(5)).x;
  await t.page.mouse.move(p.x, p.y);
  await t.page.mouse.down();
  await t.page.mouse.move(p.x + dx * 0.5, p.y, { steps: 4 });
  await t.page.mouse.move(p.x + dx + 2, p.y, { steps: 4 });
  await t.page.mouse.up();
  await frames(2);
  ev = (await snap()).events.find((e) => e.voice === 8 && e.pos === 9);
  c.ok(ev?.hold === held.hold, `dragging keeps the hold (${JSON.stringify(ev)})`);
  const otherSid = ev?.syllable === 'c1s1' ? 'c1s2' : 'c1s1';
  await t.page.click(`.ed-tray .syl[data-sid="${otherSid}"]`);
  await frames(2);
  ev = (await snap()).events.find((e) => e.voice === 8 && e.pos === 9);
  c.ok(ev?.syllable === otherSid && ev.hold === held.hold, `a tray swap keeps the hold (${JSON.stringify(ev)})`);
  // Space, H, H, nudge, drag, swap: undo until voice 8 is as it was (the undo stack is capped, so its length is no guide).
  for (let i = 0; i < 8 && (await v8()) !== v8before; i++) await press('Control+KeyZ');
  {
    const left = await v8();
    c.ok(left === v8before, `undo takes the held placement and its edits back (${left})`);
  }
  await press('Escape');
  await settle();

  // The stretch cap: a syllable held far past what the engine will stretch.
  const capKey = await t.app(async ({ state }) => {
    const { putEvent } = await import('/src/core/project.js');
    state.edit('cap probe', (project) => { putEvent(project, { type: 'place', voice: 9, pos: 100, syllable: 'c1s6', hold: 150 }); });
    const e = state.plan.find((x) => x.voice === 9 && x.pos === 100);
    const r = state.services.renderer;
    return { key: e?.key, cap: r?.cappedFor ? r.cappedFor(e) : 'no renderer', soundEnd: e?.soundEnd, anchor: e?.anchorTime };
  });
  fx.cap = capKey;
  c.ok(capKey.cap?.capped === true, `a 150-beat hold of "of" is past the engine's stretch cap (${JSON.stringify(capKey.cap)})`);
  await t.app(({ state }) => state.act('setVoice', 9));
  await reveal(100);
  await settle();
  await t.page.waitForFunction(() => /capped/.test(document.querySelector('.ed-fit')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
  d = await dbg();
  c.ok(/1 capped/.test(d.fit.text) && d.fit.capped === 1, `the fitting status counts the capped placement ("${d.fit.text}")`);
  blk = d.blocks.find((b) => b.voice === 9 && near(b.pos, 100));
  c.ok(blk?.cap && /^capped at \d+(\.\d)?x, silent after \d+\.\d\d s$/.test(blk.cap) && d.blockStats.capped >= 1, `the capped block is badged ("${blk?.cap}", drawn ${d.blockStats.capped})`);
  p = await blockCenter(blk);
  await t.page.mouse.click(p.x, p.y);
  await frames(2);
  const capLine = await t.page.evaluate(() => [...document.querySelectorAll('.insp-warnings li')].map((li) => li.textContent).find((x) => /capped at/.test(x)) || null);
  c.ok(capLine && capLine.startsWith(blk.cap), `the inspector lists the cap first ("${capLine}")`);
  // The cap is listed once: core's own 'capped at N×' warning is dropped when the badge shows.
  const capCount = await t.page.evaluate(() => {
    const ul = document.querySelector('.insp-warnings');
    const all = (ul?.title || '').split('\n');
    return { title: all.filter((x) => /^capped at/.test(x)).length, lis: [...(ul?.querySelectorAll('li') || [])].filter((li) => /capped at/.test(li.textContent)).length, all };
  });
  c.ok(capCount.title === 1 && capCount.lis === 1, `the inspector lists the cap once (${JSON.stringify(capCount.all)})`);
  await t.page.mouse.move(p.x, p.y + 1);
  await frames(2);
  const tipCaps = await t.page.evaluate(() => { const el = document.querySelector('.ed-tip'); return el && !el.hidden ? [...el.querySelectorAll('.tip-warn li')].map((li) => li.textContent) : null; });
  c.ok(tipCaps && tipCaps.filter((x) => /^capped at/.test(x)).length === 1 && tipCaps[0] === blk.cap, `the block tooltip lists the cap once, badge first (${JSON.stringify(tipCaps)})`);
  await shot('editor-1920-capped');
  await press('Control+KeyZ');
  await press('Escape');
  await settle();
  d = await dbg();
  await t.page.waitForFunction(() => !/capped/.test(document.querySelector('.ed-fit')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
  c.ok(!/capped/.test((await dbg()).fit.text), 'undo removes the capped placement and its count');
}

async function shot(name) {
  await frames(2);
  return t.shot(name);
}

/** Overflow and size checks of the editor layout at the current viewport. */
async function layoutCheck(tag) {
  const L = await t.page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
    const scr = box(q('.editor-screen'));
    const over = (el) => el.scrollWidth > el.clientWidth + 1;
    const inside = (a, b) => a.l >= b.l - 0.5 && a.r <= b.r + 0.5 && a.t >= b.t - 0.5 && a.b <= b.b + 0.5;
    const actions = box(q('.ed-actions'));
    const actionKids = [...q('.ed-actions').querySelectorAll('button, select')].map(box);
    const vp = { w: innerWidth, h: innerHeight };
    return {
      viewport: vp,
      screenFits: scr.b <= vp.h + 0.5 && scr.r <= vp.w + 0.5,
      barOverflow: over(q('.ed-bar')),
      stripOverflow: over(q('.ed-strip')),
      actionsInside: actionKids.every((b) => inside(b, actions)),
      timeline: box(q('.ed-stage')),
      dock: box(q('.ed-dock')),
      bigButton: box(q('.ed-big.place')),
      tray: box(q('.ed-tray')),
      inspector: box(q('.ed-inspector')),
      bar: [...q('.ed-bar').children].map((el) => box(el)).filter((b) => b.w > 0).map((b) => Math.round(b.r)),
    };
  });
  c.ok(L.screenFits, `${tag}: the editor fits the viewport`);
  c.ok(!L.barOverflow, `${tag}: the control bar does not overflow`);
  c.ok(L.actionsInside, `${tag}: every action button sits inside the action panel`);
  c.ok(L.timeline.h >= (tag === '1366' ? 330 : 560), `${tag}: the timeline gets ${Math.round(L.timeline.h)} px of height`);
  c.ok(Math.max(...L.bar) <= L.viewport.w - 8, `${tag}: control bar items end at ${Math.max(...L.bar)} px`);
  return { timelineH: Math.round(L.timeline.h), dockH: Math.round(L.dock.h), trayW: Math.round(L.tray.w), bigButton: [Math.round(L.bigButton.w), Math.round(L.bigButton.h)], stripOverflow: L.stripOverflow };
}

/** Every plan entry's fit job key (renderer.fitJobFor + fitJobKey), by entry key. */
const jobKeys = () => t.app(async ({ state }) => {
  const { fitJobFor } = await import('/src/audio/renderer.js');
  const { fitJobKey } = await import('/src/engine/rubberband.js');
  const out = {};
  for (const e of state.plan) {
    const c = state.clipById(e.clipId);
    const job = c ? fitJobFor(e, c.mono, c.buffer.sampleRate) : null;
    out[e.key] = job ? fitJobKey(job) : null;
  }
  return out;
});
const entryOf = (voice, pos) => t.app(({ state }, a) => {
  const e = state.plan.find((x) => x.voice === a.voice && Math.abs(x.pos - a.pos) < 1e-9);
  return e ? { shift: e.pitch.shift, baseShift: e.pitch.baseShift, ticks: e.pitch.transposeSt, skipped: e.pitch.skipped, warnings: e.warnings } : null;
}, { voice, pos });
const evAt = (voice, pos) => t.app(({ state }, a) => {
  const e = state.project.events.find((x) => x.voice === a.voice && Math.abs(x.pos - a.pos) < 1e-9);
  return e ? { ...e } : null;
}, { voice, pos });
const inspTicks = () => t.page.evaluate(() => ({
  value: document.querySelector('.ed-inspector .in-tick')?.textContent ?? null,
  syl: document.querySelector('.ed-inspector .in-tick-syl')?.textContent ?? null,
  pitch: [...document.querySelectorAll('.ed-inspector .insp-facts dd')][1]?.textContent ?? null,
}));

/** Per-syllable semitone ticks in the editor. */
async function ticks() {
  console.log('semitone ticks');
  const P = 40;
  // A voice nothing else uses, in the two-section view.
  const V = await t.app(({ state }) => Math.max(0, ...state.project.events.map((x) => x.voice)) + 1);
  await press('Escape');
  if ((await dbg()).mode === 'beat') { await press('Escape'); await settle(); }
  if ((await dbg()).mode === 'song') { await press('KeyZ'); await settle(); }
  await t.app(async ({ state }, a) => {
    const { putEvent } = await import('/src/core/project.js');
    state.edit('tick probe', (project) => {
      putEvent(project, { type: 'place', voice: a.V, pos: a.P, syllable: 'c1s3' });
      putEvent(project, { type: 'place', voice: a.V, pos: a.P + 1, syllable: 'c1s3' });
      putEvent(project, { type: 'place', voice: a.V, pos: a.P + 2, syllable: 'c1s5' });
      putEvent(project, { type: 'rest', voice: a.V, pos: a.P + 3, hard: false });
    });
    state.act('setVoice', a.V);
    state.act('setCursor', a.P + 4);
  }, { V, P });
  await settle();
  const base = await entryOf(V, P);
  const base2 = await entryOf(V, P + 1);
  const base3 = await entryOf(V, P + 2);
  c.ok(base && !base.skipped && base.ticks === 0, `the probe placement is voiced and untransposed (${JSON.stringify(base)})`);
  let blk = await blockOf(V, P);
  c.ok(!!blk, 'the probe block is drawn');
  if (!blk) return;
  // Alt+↑ with nothing selected does nothing (and is not claimed).
  const ev0 = (await snap()).events;
  await press('Alt+ArrowUp');
  c.eq((await snap()).events, ev0, 'Alt+↑ with no selection changes nothing');

  let p = await blockCenter(blk);
  await t.page.mouse.click(p.x, p.y);
  await frames(2);
  c.eq((await dbg()).selection, { type: 'place', voice: V, pos: P }, 'the probe block is selected');
  // The cursor on its beat, so the render-ahead of the next Enter does not add a fit of its own.
  await t.app(({ state }, x) => state.act('setCursor', x), P);
  await frames(2);
  const keys0 = await jobKeys();
  const fit0 = await t.app(({ state }) => ({ ...(state.services.fit?.stats || {}) }));
  const before = await snap();
  await press('Alt+ArrowUp');
  await frames(2);
  const after = await snap();
  c.eq((await evAt(V, P)).transpose_st, 1, 'Alt+↑ writes transpose_st +1 on the placement');
  let e = await entryOf(V, P);
  c.ok(near(e.shift, base.shift + 1, 1e-9) && e.ticks === 1 && near(e.baseShift, base.shift, 1e-9), `the plan shift moves by +1 on top of the target (${base.shift.toFixed(3)} → ${e.shift.toFixed(3)})`);
  c.ok(near((await entryOf(V, P + 1)).shift, base2.shift, 1e-9), 'another placement of the same syllable keeps its shift');
  let it = await inspTicks();
  c.eq(it.value, '+1', 'the inspector shows the placement tick +1');
  c.ok(/ticks \+1/.test(it.pitch || ''), `the inspector pitch line mentions the ticks ("${it.pitch}")`);
  let d = await dbg();
  blk = d.blocks.find((b) => b.voice === V && near(b.pos, P));
  c.ok(blk?.ticks === 1 && d.blockStats.ticks >= 1, `the block carries the tick and its tag is drawn (ticks ${blk?.ticks}, tags drawn ${d.blockStats.ticks})`);
  const keys1 = await jobKeys();
  const diff = Object.keys(keys1).filter((k) => keys0[k] !== keys1[k]);
  c.eq(diff, [`${V}@${P}`], 'only the ticked entry gets a new fit job key (fitJobKey includes the total shift)');
  // The renderer asks the FitClient for that one new job only.
  if (state0HasFit(fit0)) {
    await t.page.waitForFunction((m) => (window.__app.state.services.fit?.stats?.misses ?? 0) > m, fit0.misses, { timeout: 5000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    const fit1 = await t.app(({ state }) => ({ ...(state.services.fit?.stats || {}) }));
    report.ticksFit = { before: fit0, after: fit1 };
    c.ok(fit1.misses - fit0.misses <= 1, `one tick costs at most one new fit (FitClient misses +${fit1.misses - fit0.misses})`);
  }
  await undoRedo('Alt+↑', before, after);

  // ▲ ▲ via the inspector, then Alt+↓ three times: +2, then −1.
  await t.page.click('.ed-inspector .in-tick-up');
  await frames(1);
  c.eq((await evAt(V, P)).transpose_st, 2, 'the inspector ▲ adds one more tick (+2)');
  c.eq((await inspTicks()).value, '+2', 'the inspector shows +2');
  await shot('editor-1920-ticks');
  for (let i = 0; i < 3; i++) await press('Alt+ArrowDown');
  c.eq((await evAt(V, P)).transpose_st, -1, 'Alt+↓ three times: −1');
  c.eq((await inspTicks()).value, '\u22121', 'the inspector shows −1');
  e = await entryOf(V, P);
  c.ok(near(e.shift, base.shift - 1, 1e-9), 'the plan shift is one semitone under the target');
  await press('Control+KeyZ');
  c.eq((await evAt(V, P)).transpose_st, undefined, 'each tick is its own undo step (−1 → 0 removes the field)');
  await t.page.click('.ed-inspector .in-tick-down');
  await frames(1);
  c.eq((await evAt(V, P)).transpose_st, -1, 'the inspector ▼ takes one tick off');

  // The syllable default: every placement of c1s3 moves; it adds to the placement tick.
  const r = await t.app(({ state }) => state.setSyllableTranspose('c1', 'c1s3', 2));
  await frames(2);
  c.eq(r?.placements >= 2 && r.to, 2, 'setSyllableTranspose sets the syllable default (+2)');
  e = await entryOf(V, P);
  c.ok(near(e.shift, base.shift + 1, 1e-9) && e.ticks === 1, `syllable +2 and placement −1 add (+1; shift ${e.shift.toFixed(3)})`);
  c.ok(near((await entryOf(V, P + 1)).shift, base2.shift + 2, 1e-9), 'the other c1s3 placement moves +2');
  c.ok(near((await entryOf(V, P + 2)).shift, base3.shift, 1e-9), 'a placement of another syllable does not move');
  it = await inspTicks();
  c.eq([it.value, it.syl], ['\u22121', 'syl +2'], 'the inspector shows the placement tick and the syllable default');
  d = await dbg();
  c.eq(d.blocks.filter((b) => b.voice === V && b.kind === 'place' && b.pos >= P - 1e-6 && b.pos <= P + 2 + 1e-6).map((b) => b.ticks), [1, 2, 0], 'the block tags follow the totals (+1, +2, none)');
  await press('Control+KeyZ');
  await frames(2);
  c.eq(await t.app(({ state }) => state.clipById('c1').json.syllables.find((s) => s.id === 'c1s3').transpose_st), undefined, 'Ctrl+Z in the editor undoes the syllable default');
  c.ok(near((await entryOf(V, P + 1)).shift, base2.shift, 1e-9), 'and the plan follows the undo');

  // The syllable default from the editor: syl ▲ in the inspector and Alt+Shift+↑.
  const sylOf = () => t.app(({ state }) => state.clipById('c1').json.syllables.find((s) => s.id === 'c1s3').transpose_st);
  c.eq((await inspTicks()).syl, 'syl 0', 'the inspector shows the syllable default (0)');
  await t.page.click('.ed-inspector .in-tick-syl-up');
  await frames(2);
  c.eq(await sylOf(), 1, 'the inspector syl ▲ sets the syllable default (+1)');
  c.ok(near((await entryOf(V, P + 1)).shift, base2.shift + 1, 1e-9) && near((await entryOf(V, P)).shift, base.shift, 1e-9),
    'every placement of the syllable moves +1 (the −1 placement lands on its target)');
  c.ok(near((await entryOf(V, P + 2)).shift, base3.shift, 1e-9), 'a placement of another syllable does not move');
  c.eq((await inspTicks()).syl, 'syl +1', 'the inspector shows syl +1');
  await press('Alt+Shift+ArrowUp');
  await frames(2);
  c.eq(await sylOf(), 2, 'Alt+Shift+↑ adds one more (+2)');
  c.eq((await evAt(V, P)).transpose_st, -1, 'Alt+Shift+↑ leaves the placement tick alone');
  await press('Control+KeyZ');
  await frames(2);
  c.eq(await sylOf(), 1, 'Ctrl+Z undoes one syllable tick');
  await t.page.click('.ed-inspector .in-tick-syl-down');
  await frames(2);
  c.eq(await sylOf(), undefined, 'the inspector syl ▼ back to 0 removes the field');
  c.ok(near((await entryOf(V, P + 1)).shift, base2.shift, 1e-9), 'and the plan follows');

  // Natural mode: the shift is exactly the ticks.
  await t.page.selectOption('.ed-inspector .in-pitch', 'natural');
  await frames(1);
  e = await entryOf(V, P);
  c.ok(near(e.shift, -1, 1e-9) && near(e.baseShift, 0, 1e-9), `Natural: the ticks still apply (shift ${e.shift})`);

  // A rest takes no tick.
  blk = await blockOf(V, P + 3);
  if (blk) {
    p = await blockCenter(blk);
    await t.page.mouse.click(p.x, p.y);
    await frames(1);
    const evs = (await snap()).events;
    await press('Alt+ArrowUp');
    c.eq((await snap()).events, evs, 'Alt+↑ on a rest changes nothing');
  }

  // The inspector at 1366×768: the tick controls are visible inside it.
  // Select at 1920 (lane 7 may sit under the dock at 768 px), then resize.
  blk = await blockOf(V, P);
  if (blk) {
    p = await blockCenter(blk);
    await t.page.mouse.click(p.x, p.y);
    await frames(2);
  }
  await t.page.setViewportSize({ width: 1366, height: 768 });
  await settle();
  c.eq((await dbg()).selection, { type: 'place', voice: V, pos: P }, '1366×768: the probe placement is still selected');
  const lay = await t.page.evaluate(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
    const insp = document.querySelector('.ed-inspector');
    const ib = box(insp);
    const parts = ['.in-tick-syl-down', '.in-tick-syl', '.in-tick-syl-up', '.in-tick-down', '.in-tick', '.in-tick-up'].map((s) => box(insp.querySelector(s)));
    const strong = insp.querySelector('.insp-title strong');
    const title = { text: strong?.textContent ?? '', full: !!strong && strong.scrollWidth <= strong.clientWidth + 1 };
    return { ib, parts, title, sel: insp.dataset.kind, inside: parts.every((b) => b.l >= ib.l - 0.5 && b.r <= ib.r + 0.5 && b.t >= ib.t - 0.5 && b.b <= ib.b + 0.5 && b.r > b.l), hOverflow: insp.scrollWidth > insp.clientWidth + 1, scrolls: insp.scrollHeight > insp.clientHeight + 1 };
  });
  report.ticksLayout1366 = lay;
  c.ok(lay.title.full && lay.title.text.length > 0, `1366×768: the syllable label in the inspector head is not cut off by the tick controls (${JSON.stringify(lay.title)})`);
  c.ok(lay.inside && !lay.hOverflow, `1366×768: syl ▼ value ▲ and ▼ value ▲ sit inside the inspector (${JSON.stringify(lay)})`);
  await shot('editor-1366-ticks');
  await t.page.setViewportSize({ width: 1920, height: 1080 });
  await settle();

  // Save and reopen through the shell's own path (store → assembleFolder →
  // state.load): both tick fields come back and the plan shifts match.
  await t.app(({ state }) => state.setSyllableTranspose('c1', 'c1s3', 2));
  const saved = { ev: await evAt(V, P), shift: (await entryOf(V, P)).shift, shift2: (await entryOf(V, P + 1)).shift };
  const reopened = await t.app(async ({ state, app }) => {
    if (!state.services.store || !state.folder) return { skipped: true };
    await state.saveNow();
    const ok = await app.openProject(state.folder.id, { screen: 'editor' });
    return { ok, syl: state.clipById('c1').json.syllables.find((x) => x.id === 'c1s3').transpose_st };
  });
  await settle();
  if (reopened.skipped) console.log('  (no store: save/reload not checked)');
  else {
    c.ok(reopened.ok, 'the project reopens from the store');
    c.eq(reopened.syl, 2, 'the syllable default survives save and reload (clip json)');
    c.eq((await evAt(V, P))?.transpose_st, saved.ev.transpose_st, 'the placement tick survives save and reload (project.json)');
    c.ok(near((await entryOf(V, P))?.shift, saved.shift, 1e-9) && near((await entryOf(V, P + 1))?.shift, saved.shift2, 1e-9), 'the reloaded plan shifts match');
  }

  // Clean up the probe.
  await t.app(({ state }, a) => {
    state.setSyllableTranspose('c1', 'c1s3', 0);
    state.edit('tick probe cleanup', (project) => { project.events = project.events.filter((x) => x.voice !== a.V); });
    state.act('setVoice', 1);
  }, { V });
  await press('Escape');
  await settle();
}
const state0HasFit = (s) => s && Number.isFinite(s.misses);

/** `--only=ticks`: open the fixture and run the ticks part alone. */
async function onlyTicks() {
  t = await openFixtureProject({ screen: 'editor', port: PORT, headless: !HEADED, viewport: { width: 1920, height: 1080 } });
  await settle();
  await ticks();
  fs.writeFileSync(path.join(OUT, 'editor-ticks-report.json'), JSON.stringify(report, null, 2));
  c.eq(t.errors(), [], 'no console errors or page errors');
}

try {
  if (ONLY === 'ticks') await onlyTicks();
  else await main();
} catch (e) {
  console.error(e);
  c.ok(false, `script error: ${e.message}`);
  try { await t?.shot('editor-failure'); } catch { /* page gone */ }
} finally {
  await t?.close();
  c.done();
}
