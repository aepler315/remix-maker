// Launches the locally installed Google Chrome through playwright-core (no
// browser download). Used by e2e checks and the engine trial.
//   const app = await openApp({ urlPath: '/trial/engine.html' }); ...; await app.close();
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Starts tools/serve.mjs on `port` and resolves once it is listening. */
export function startServer(port = 8121) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'tools/serve.mjs'), String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.on('data', (d) => { if (String(d).includes('dev server')) resolve({ url: `http://127.0.0.1:${port}`, close: () => child.kill() }); });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
}

export async function launchChrome({ headless = true } = {}) {
  return chromium.launch({ channel: 'chrome', headless, args: ['--autoplay-policy=no-user-gesture-required'] });
}

/** Server + Chrome + one page at `urlPath`. Call close() when done. */
export async function openApp({ urlPath = '/', port = 8121, headless = true } = {}) {
  const server = await startServer(port);
  const browser = await launchChrome({ headless });
  const page = await browser.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
  await page.goto(server.url + urlPath);
  return { browser, page, server, logs, close: async () => { await browser.close(); server.close(); } };
}
