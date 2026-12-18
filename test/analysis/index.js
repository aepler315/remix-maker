// `node --test test/analysis/` hands Node the directory itself, which recent
// Node versions load as a module (this file) instead of expanding it into
// the test files. Loading every test file from here makes that command run
// the same suite as `node --test "test/analysis/**/*.test.js"`; the
// project's own `npm test` glob never matches this file.
import fs from 'node:fs';

const dir = new URL('./', import.meta.url);
for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort()) {
  await import(new URL(name, dir).href);
}
