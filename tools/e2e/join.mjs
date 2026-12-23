// Words and joints, end to end on the fixture song: tapping places whole
// words, dropping one on another joins them, and the seam, the group and the
// lengths can all be dragged with the mouse.
//   node tools/e2e/join.mjs   (E2E_PORT to change the port)
import { openFixtureProject, checker } from './lib.mjs';

const c = checker('join');
const t = await openFixtureProject({ screen: null, port: Number(process.env.E2E_PORT || 8409), lengthMode: 'natural', snap: 1 / 64, unit: 'word', viewport: { width: 1920, height: 1080 } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const events = () => t.app(({ state }) => state.project.events);
const M = t.page.mouse, K = t.page.keyboard;
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const plan = () => t.app(({ state }) => state.plan.map((e) => ({ pos: e.pos, id: e.syllableId, joined: e.joined, prev: e.joinedPrev, stretch: e.stretch, start: e.audioStart, end: e.anchorTime + e.bodyOut })));
/** Page rectangle of the block of a syllable or word. */
const block = async (sid) => {
  await wait(80);
  return t.app(({ app }, id) => {
    const r = document.querySelector('.ed-timeline canvas').getBoundingClientRect();
    const b = app.current.debug.blocks.find((x) => x.syllable === id);
    return b && { x0: r.left + b.x0, x1: r.left + b.x1, y: r.top + (b.y0 + b.y1) / 2 };
  }, sid);
};
const mid = (b) => (b.x0 + b.x1) / 2;
async function drag(x0, y0, x1, y1, shot = null) {
  await M.move(x0, y0); await M.down();
  await M.move((x0 + x1) / 2, (y0 + y1) / 2, { steps: 4 });
  await M.move(x1, y1, { steps: 4 });
  if (shot) { await wait(80); await t.shot(shot); }
  await M.up(); await wait(60);
}

try {
  await t.page.click('#topbar .tab[data-screen="editor"]');
  await t.page.waitForSelector('.tap-card:not([hidden])');
  c.eq(await t.page.locator('.tap-word').allTextContents(), ['mother', 'fucker', 'son', 'of', 'a', 'bitch'], 'tap in lists words');
  await K.press('Space');
  await t.page.waitForFunction(() => window.__app.app.current.debug.tap.phase === 'rec', null, { polling: 5 });
  for (let i = 0; i < 3; i++) { await K.down('Space'); await wait(70); await K.up('Space'); await wait(900); }
  await K.press('Enter');
  await wait(300);
  c.eq((await events()).map((e) => e.syllable), ['c1s1-2', 'c1s3-4', 'c1s5'], 'three taps place three whole words');
  c.eq(await t.app(({ state }) => state.loop.pointers.c1), 5, 'and the next word is "of"');
  await K.press('Space');
  await K.press('Escape');

  // Known positions, all on screen, with room between them.
  await t.app(({ state, app }) => {
    state.edit('seed', (p) => { p.events = [[20, 'c1s1-2'], [23, 'c1s3-4'], [26, 'c1s5']].map(([pos, syllable]) => ({ type: 'place', voice: 1, pos, syllable })); });
    state.act('setCursor', 19);
    app.current.debug.view.setTimeRange(state.grid.timeAt(18.5), state.grid.timeAt(29));
  });
  await wait(200);
  let a = await block('c1s1-2'), b = await block('c1s3-4');
  await t.shot('join-1-words');
  await drag(mid(b), b.y, a.x1 - 6, a.y, 'join-2-drop');
  let p = await plan();
  c.ok(p[0].joined && p[1].prev && p[0].id === 'c1s1-2' && p[0].pos === 20 && p[1].id === 'c1s3-4', `dropping "fucker" on the end of "mother" joins it after (${JSON.stringify(p.slice(0, 2))})`);
  c.ok(near(p[0].stretch, 1, 0.05) && near(p[0].end, p[1].start, 1e-6), 'no gap, and nothing is stretched to get there');

  let s = await block('c1s5');
  b = await block('c1s3-4');
  await drag(mid(s), s.y, b.x0 + (b.x1 - b.x0) * 0.25, b.y);
  p = await plan();
  c.eq(p.map((x) => x.id), ['c1s1-2', 'c1s5', 'c1s3-4'], 'dropped on its front half, a word goes in between');
  c.ok(p[0].joined && p[1].joined, 'all three are joined');
  await K.press('Control+z'); await wait(60);
  c.eq((await events()).map((e) => [e.syllable, !!e.join]), [['c1s1-2', false], ['c1s3-4', true], ['c1s5', false]], 'one undo takes the join back');

  // The seam: only it moves.
  b = await block('c1s3-4');
  const px = await t.app(({ app }) => { const v = app.current.debug.view; return v.posToX(21) - v.posToX(20); });
  const at = (await plan())[1].pos;
  await drag(b.x0 + 3, b.y, b.x0 + 3 + px * 0.5, b.y, 'join-3-seam');
  p = await plan();
  c.ok(near(p[1].pos, at + 0.5, 1 / 32) && p[0].pos === 20 && p[0].joined, `the seam drags (${at} → ${p[1].pos}) and stays joined`);
  c.ok(p[0].stretch > 1.1 && near(p[1].stretch, 1, 0.02), 'the first word fills up to it, the second keeps its length');
  c.ok(Number.isInteger(p[1].pos * 64), 'the seam snaps');

  // The group moves as one, from either word.
  b = await block('c1s3-4');
  const gap = p[1].pos - p[0].pos;
  await drag(mid(b), b.y, mid(b) - px, b.y);
  p = await plan();
  c.ok(near(p[0].pos, 19, 1 / 32) && near(p[1].pos - p[0].pos, gap, 1e-6) && p[0].joined, 'dragging one word moves both');

  // The last word's right edge changes its length; + moves the seam.
  b = await block('c1s3-4');
  await drag(b.x1 - 3, b.y, b.x1 + px * 0.5, b.y);
  p = await plan();
  c.ok(p[1].stretch > 1.1 && p[0].joined, 'the right edge stretches the last word, still joined');
  a = await block('c1s1-2');
  await M.click(a.x0 + 12, a.y); await wait(60);
  await K.press('+'); await wait(60);
  const q = await plan();
  c.ok(q[1].pos < p[1].pos && q[0].joined && q[0].pos === p[0].pos, `+ on the first word shortens it and the second follows (${p[1].pos} → ${q[1].pos})`);
  await t.shot('join-4-lengths');

  // Shift+drag pulls one out; J joins it back; K splits a word.
  b = await block('c1s3-4');
  await K.down('Shift');
  await drag(mid(b), b.y, mid(b) + px * 1.5, b.y);
  await K.up('Shift');
  p = await plan();
  c.ok(!p[0].joined && p[0].pos === q[0].pos && p[1].pos > q[1].pos + 1, 'Shift+drag pulls one word out of the group');
  await K.press('j'); await wait(60);
  p = await plan();
  c.ok(p[0].joined || p[1].joined, 'J joins it to its nearest neighbour');
  await K.press('j'); await wait(60);
  p = await plan();
  c.ok(p.every((x) => !x.joined), 'J again separates it');
  await K.press('k'); await wait(60);
  p = await plan();
  c.ok(p.some((x) => x.id === 'c1s3' && x.joined) && p.some((x) => x.id === 'c1s4' && x.prev), 'K splits the word into two joined syllables');
  await t.shot('join-5-split');

  await t.page.selectOption('.ed-unit', 'syllable'); await wait(80);
  c.eq(await t.page.locator('.ed-tray .syl').count(), 8, 'Place: Syllables brings the syllables back');
  await t.page.selectOption('.ed-unit', 'word'); await wait(80);
  c.eq(await t.page.locator('.ed-tray .syl').count(), 6, 'Place: Words shows words');
  await t.page.setViewportSize({ width: 1366, height: 768 }); await wait(300);
  b = await block('c1s1-2');
  if (b) await M.click(b.x0 + 12, b.y);
  await wait(100);
  const fit = await t.page.evaluate(() => { const bar = document.querySelector('.ed-bar'), i = document.querySelector('.ed-inspector'); return { bar: bar.scrollWidth - bar.clientWidth, insp: [i.scrollHeight - i.clientHeight, i.scrollWidth - i.clientWidth] }; });
  c.ok(fit.bar <= 1 && fit.insp.every((x) => x <= 1), `1366×768: nothing is cut off (${JSON.stringify(fit)})`);
  await t.shot('join-6-small');
  c.eq(t.errors(), [], 'no console errors');
} catch (e) {
  console.error(e);
  c.ok(false, `script error: ${e.message}`);
} finally {
  await t.close?.();
}
c.done?.();
