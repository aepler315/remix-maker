#!/usr/bin/env node
// Runs the vendored midio-pixel analysis benchmark (vendor/midio-pixel/tools/
// bench-analysis.mjs, aa50582) and compares its means with the analysis-v5
// column of midio-pixel's docs/analysis-evaluation.md. The vendored script's
// own entry guard compares import.meta.url with `file://${argv[1]}`, which
// never matches on Windows, so this calls its exported runBench instead.
//
//   node tools/bench-parity.mjs [--only id,id] [--out report.json]
import fs from 'node:fs';

const { runBench } = await import('../vendor/midio-pixel/tools/bench-analysis.mjs');

// midio-pixel docs/analysis-evaluation.md, "analysis-v5" column.
export const PUBLISHED = {
  'Tempo within 4%': 1.00, 'Beats (F, 70 ms)': 0.99, 'Downbeats (F, 70 ms)': 0.99, Metre: 1.00,
  'Song key (MIREX score)': 1.00, 'Key in each true key region': 1.00, 'Chord per bar': 1.00,
  'Chord root per bar': 1.00, 'Melody notes found': 0.91, 'Melody pitch class, of notes found': 0.52,
  'Section boundaries (F, 3 s)': 0.98, 'Section boundaries (F, 0.5 s)': 0.86, 'Section labels (pairwise F)': 0.91,
};

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const report = await runBench({
  ids: flag('--only')?.split(','),
  log: (s, ms) => console.log(`${s.id.padEnd(20)} ${(ms / 1000).toFixed(1)}s  ${Object.entries(s.scores).map(([k, v]) => `${k} ${v.toFixed(2)}`).join('  ')}`),
});
console.log('\nMean over songs');
for (const [k, v] of Object.entries(report.summary)) console.log(`  ${k.padEnd(16)} ${v.toFixed(3)}`);
if (flag('--out')) fs.writeFileSync(flag('--out'), `${JSON.stringify(report, null, 1)}\n`);
