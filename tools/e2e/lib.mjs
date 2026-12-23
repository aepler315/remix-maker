// Shared e2e harness: real Chrome against tools/serve.mjs and the fixtures.
//
//   const t = await openFixtureProject({ screen: 'editor', port: 8131 });
//   await t.page.keyboard.press('Space');
//   const n = await t.page.evaluate(() => window.__app.state.project.events.length);
//   await t.shot('editor-placed');
//   await t.close();
//
// The fixture project is Hyrule Castle (fixtures/hyrule_castle.song.json,
// from tools/analyze.mjs) plus clip c1 (fixtures/clip_c1.json: hand-checked
// cuts on clip1.wav, "moth.er fuck.er son of a bitch", 8 syllables). Build
// both with `node tools/build-e2e-fixtures.mjs`. Each e2e script should use
// its own port so scripts can run in parallel.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openApp } from '../lib/browser.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const OUT = path.join(ROOT, 'out/e2e');

/** Opens the app with nothing loaded. */
export async function openBlank({ port = 8131, headless = true, viewport = { width: 1600, height: 900 } } = {}) {
  const app = await openApp({ port, headless });
  await app.page.setViewportSize(viewport);
  await app.page.waitForFunction(() => window.__app?.state, null, { timeout: 15000 });
  fs.mkdirSync(OUT, { recursive: true });
  return withHelpers(app);
}

/**
 * Opens the app with the fixture project loaded (no store, no analysis),
 * then shows `screen` (null = stay where the shell is).
 * lengthMode: 'stretch' by default here, because most checks were written against filled slots.
 * events: optional project events to start from.
 */
export async function openFixtureProject({ screen = 'editor', events = null, port = 8131, headless = true, viewport, lengthMode = 'stretch', snap = 'step', unit = 'syllable' } = {}) {
  const t = await openBlank({ port, headless, viewport });
  await t.page.evaluate(async ({ screen, events, lengthMode, snap, unit }) => {
    const { state, app } = window.__app;
    const { createProject } = await import('/src/core/project.js');
    const get = async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(`${url}: ${r.status}`); return r; };
    // The app's own decoder, so fixtures get the same samples a user's files do.
    const { decodeFile } = await import('/src/audio/decode.js');
    const decode = async (url) => decodeFile(await (await get(url)).arrayBuffer(), { name: url });
    const [song, clip, songBuffer, clipBuffer] = await Promise.all([
      get('/fixtures/hyrule_castle.song.json').then((r) => r.json()),
      get('/fixtures/clip_c1.json').then((r) => r.json()),
      decode('/fixtures/hyrule_castle.flac'),
      decode('/fixtures/clip1.wav'),
    ]);
    const project = createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
    project.defaults.length_mode = lengthMode;
    project.defaults.snap = snap;
    project.defaults.unit = unit;
    if (events) project.events = events;
    const files = {
      'hyrule_castle.flac': await (await get('/fixtures/hyrule_castle.flac')).blob(),
      'clip1.wav': await (await get('/fixtures/clip1.wav')).blob(),
    };
    state.load({ folder: { id: 'fixture', name: 'Hyrule fixture' }, files, song, clips: [{ json: clip, buffer: clipBuffer }], project, songBuffer });
    app.resetScreens();
    if (screen) await app.show(screen);
  }, { screen, events, lengthMode, snap, unit });
  return t;
}

function withHelpers(app) {
  const { page, logs } = app;
  return {
    ...app,
    /** Full-page screenshot to out/e2e/<name>.png; returns the path. */
    async shot(name) {
      const file = path.join(OUT, `${name}.png`);
      await page.screenshot({ path: file });
      return file;
    },
    /** Console errors and page errors so far (warnings excluded). */
    errors() {
      return logs.filter((l) => l.startsWith('[error]') || l.startsWith('[pageerror]'));
    },
    /** page.evaluate on the debug handle: fn({ state, app }, arg). */
    app(fn, arg) {
      return page.evaluate(([src, a]) => (0, eval)(`(${src})`)(window.__app, a), [fn.toString(), arg]);
    },
  };
}

/** Tiny assertion helper for e2e scripts: collects failures instead of throwing at the first. */
export function checker(name) {
  const fails = [];
  let passes = 0;
  return {
    ok(cond, msg) { if (cond) passes++; else { fails.push(msg); console.log(`  FAIL ${msg}`); } },
    eq(a, b, msg) { this.ok(JSON.stringify(a) === JSON.stringify(b), `${msg}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); },
    done() {
      console.log(`${name}: ${passes} passed, ${fails.length} failed`);
      if (fails.length) process.exitCode = 1;
      return { passes, fails };
    },
  };
}
