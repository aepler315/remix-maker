// Tap in, end to end on the fixture song: the spot, the count, real key
// presses against the running song, the take, fixing it by hand, the next spot.
//   node tools/e2e/tap.mjs   (E2E_PORT to change the port)
import { openFixtureProject, checker } from './lib.mjs';

const c = checker('tap');
const t = await openFixtureProject({ screen: null, port: Number(process.env.E2E_PORT || 8408), lengthMode: 'natural', snap: 1 / 64, viewport: { width: 1920, height: 1080 } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const dbg = () => t.app(({ app }) => { const d = app.current.debug; return { tap: d.tap, t0: d.view.t0, t1: d.view.t1, selection: d.selection, status: d.status, blocks: d.blocks }; });
const events = () => t.app(({ state }) => state.project.events);
const cursor = () => t.app(({ state }) => state.loop.cursor);
const pos = () => t.app(({ state }) => state.grid.posAt(state.services.transport.position()));
const until = (fn, ms = 15000) => t.page.waitForFunction(fn, null, { timeout: ms, polling: 5 });
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const K = t.page.keyboard;
/** Resolves when the song being heard reaches a beat. */
const atBeat = (b) => t.page.evaluate((x) => new Promise((r) => { const f = () => { const { state } = window.__app; if (state.grid.posAt(state.services.transport.position()) >= x) r(); else setTimeout(f, 2); }; f(); }), b);

try {
  await t.page.click('#topbar .tab[data-screen="editor"]');
  await t.page.waitForSelector('.tap-card:not([hidden])');
  await wait(400);
  let d = await dbg();
  c.eq(d.tap.phase, 'ready', 'an empty project opens Place in tap in');
  c.eq(await cursor(), 19, 'the playhead is on section B, past the intro');
  c.ok(d.t1 - d.t0 <= 6.01, `the view is close (${(d.t1 - d.t0).toFixed(1)} s)`);
  await t.shot('tap-1-ready');

  await K.press('Space');
  await until(() => document.querySelector('.tap-count').textContent === '2');
  await t.shot('tap-2-count');
  await until(() => window.__app.app.current.debug.tap.phase === 'rec');
  const want = [19.5, 20, 21, 21.5, 22, 22.5, 23, 24];
  const holds = [80, 80, 80, 80, 80, 80, 80, 1200];
  const seen = [];
  for (let i = 0; i < want.length; i++) {
    await atBeat(want[i]);
    seen.push(await pos());
    await K.down(i % 2 ? 'KeyJ' : 'Space');
    await wait(holds[i]);
    if (i === 3) await t.shot('tap-3-recording');
    d = await dbg();
    const mid = await t.app(({ app, state }) => { const v = app.current.debug.view; return (state.services.transport.position() - v.t0) / (v.t1 - v.t0); });
    if (i === 3) c.ok(near(mid, 0.5, 0.03), `the song runs under a playhead that stays put (${mid.toFixed(2)})`);
    await K.up(i % 2 ? 'KeyJ' : 'Space');
  }
  await until(() => window.__app.app.current.debug.tap.phase === 'review', 4000);
  c.ok(true, 'the take ends by itself after the last syllable');
  let ev = await events();
  c.eq(ev.map((e) => e.syllable), ['c1s1', 'c1s2', 'c1s3', 'c1s4', 'c1s5', 'c1s6', 'c1s7', 'c1s8'], 'every tap placed the next syllable');
  const off = ev.map((e, i) => e.pos - seen[i]);
  c.ok(off.every((x) => x > -0.03 && x < 0.08), `each lands where it was tapped (${off.map((x) => x.toFixed(3)).join(' ')} beats)`);
  c.ok(ev.every((e) => Number.isInteger(e.pos * 64)), 'on the 1/64 beat grid');
  const beatS = await t.app(({ state }) => state.grid.periodAt(24));
  c.ok(ev.slice(0, 7).every((e) => e.len === undefined) && near(ev[7].len * beatS, 1.2, 0.08), `a held key sustains the syllable (${(ev[7].len * beatS).toFixed(2)} s), quick taps stay natural`);
  await until(() => window.__app.state.services.transport.playing);
  c.ok(true, 'the take plays back');
  await wait(900);
  await t.shot('tap-4-review');
  await K.press('Space');

  // Fix by hand: drag the right edge, then a whole block.
  await t.app(({ app, state }) => { const v = app.current.debug.view; v.setTimeRange(state.grid.timeAt(18.5), state.grid.timeAt(26.5)); });
  await wait(150);
  const box = await t.page.evaluate(() => { const r = document.querySelector('.timeline-dynamic').getBoundingClientRect(); return { x: r.left, y: r.top }; });
  const last = async () => (await dbg()).blocks.filter((b) => b.kind === 'place').at(-1);
  let b = await last();
  await t.page.mouse.move(box.x + b.x1 - 3, box.y + (b.y0 + b.y1) / 2);
  await t.page.mouse.down();
  await t.page.mouse.move(box.x + b.x1 - 103, box.y + (b.y0 + b.y1) / 2, { steps: 4 });
  await t.page.mouse.up();
  await wait(100);
  const ev2 = await events();
  c.ok(ev2[7].len < ev[7].len - 0.2 && ev2[7].pos === ev[7].pos, `dragging the right edge shortens it (${ev[7].len} to ${ev2[7].len} beats)`);
  b = await last();
  await t.page.mouse.move(box.x + b.x0 + 40, box.y + (b.y0 + b.y1) / 2);
  await t.page.mouse.down();
  await t.page.mouse.move(box.x + b.x0 + 100, box.y + (b.y0 + b.y1) / 2, { steps: 4 });
  await t.page.mouse.up();
  await wait(100);
  const ev3 = await events();
  c.ok(ev3[7].pos > ev2[7].pos && Number.isInteger(ev3[7].pos * 64) && !Number.isInteger(ev3[7].pos), `dragging a block moves it by fine steps (${ev2[7].pos} to ${ev3[7].pos})`);
  await t.shot('tap-5-fix');
  await K.press('Period');
  c.ok(near((await events())[0].pos, ev3[0].pos + 1 / 64, 1e-6), '. moves the whole take 1/64 beat later');
  await K.press('KeyC');
  await wait(150);
  ev = await events();
  c.ok(ev.length === 16 && ev.slice(8).every((e) => e.pos >= 227), 'C copies it to the section that repeats this one');
  await K.press('Enter');
  await wait(400);
  c.eq([(await dbg()).tap.phase, await cursor()], ['ready', 47], 'Enter goes on to the next empty spot (section C)');

  // Again, cancel, and the way out.
  await K.press('Space');
  await until(() => window.__app.app.current.debug.tap.phase === 'rec');
  await K.press('Space');
  await K.press('Escape');
  c.eq([(await dbg()).tap.phase, (await events()).length], ['ready', 16], 'Esc cancels a take');
  await K.press('Space');
  await until(() => window.__app.app.current.debug.tap.phase === 'rec');
  await t.page.mouse.move(900, 400);
  await t.page.mouse.down(); await wait(60); await t.page.mouse.up();
  await K.press('Enter');
  c.eq([(await dbg()).tap.phase, (await events()).length], ['review', 17], 'a mouse press taps too, and Enter ends a take early');
  await K.press('Backspace');
  c.eq([(await dbg()).tap.phase, (await events()).length], ['count', 16], 'Backspace throws it away and counts in again');
  await K.press('Escape');
  await K.press('Escape');
  await wait(300);
  d = await dbg();
  c.ok(await t.page.locator('.tap-card').isHidden(), 'and puts the ready card away');
  c.eq(await t.app(({ state }) => state.loop.pointers.c1), 0, 'a discarded take gives its syllables back');
  c.ok(d.tap.phase === null && d.t1 - d.t0 <= 10.01, `Esc opens the editing tools, still close (${(d.t1 - d.t0).toFixed(1)} s)`);
  await t.page.mouse.move(900, 400);
  for (let i = 0; i < 25; i++) await t.page.mouse.wheel(0, 400);
  await wait(500);
  d = await dbg();
  c.ok(d.t1 - d.t0 <= 15.01 && d.t1 - d.t0 > 14, `zooming out stops at 15 s (${(d.t1 - d.t0).toFixed(1)} s)`);
  await t.shot('tap-6-editor');
  await t.page.setViewportSize({ width: 1366, height: 768 });
  await K.press('KeyA');
  await wait(400);
  const fit = await t.page.evaluate(() => { const r = (s) => document.querySelector(s).getBoundingClientRect(); const p = r('.tap-card'), st = r('.ed-stage'); return p.top >= st.top && p.bottom <= st.bottom && document.documentElement.scrollWidth <= innerWidth; });
  c.ok(fit, 'the ready card fits at 1366×768');
  await t.shot('tap-7-small');
  c.eq(t.errors(), [], 'no console errors');
} catch (e) {
  c.ok(false, `stopped: ${e.message}`);
  await t.shot('tap-error').catch(() => {});
} finally {
  c.done();
  await t.close();
}
