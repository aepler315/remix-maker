#!/usr/bin/env node
// Forced-aligner evaluation in real Chrome (src/speech/align), deterministic
// inputs, one Chrome at a time:
//
//   - clip1 (fixtures/clip1.wav, "mother fucker son of a bitch") against the
//     acoustic reference .smoke/accept/m2-truth/truth.json: every boundary's
//     error (speech start, 7 cuts, speech end); target: all within 30 ms;
//   - vox_full (and the separated stem when present) against the dev-set
//     vowel onsets the speech tests use (test/speech/fixtures.test.js
//     VOX_ONSETS): onsets inside their own syllable's slice, and the anchor
//     (measureSlice, the vowel-onset rule) error on the aligner's slices,
//     with the full transcript and with the owner's (which leaves out the
//     opening "God damn it. Fuck.");
//   - parity with fixtures/vox_align_whisper.json (a torchaudio wav2vec2
//     base 960 h alignment of the stem, phrase by phrase): word starts of
//     the words both transcripts share;
//   - proposeCuts on the same inputs, and the aligner without acoustic
//     refinement (cutsFromAlignment refine: false), for comparison;
//   - per model and backend: download size, load (download + compile) time,
//     model time on clip1 and vox_full (first and repeat run).
//
// Weights come from the local models/ mirror (gitignored; same layout as
// Hugging Face, see models.js modelUrl), or with --hf from Hugging Face into
// a fresh profile's Cache Storage (the real first-load download).
//
//   node tools/eval-align.mjs [--models=hubert-large-q4,base-960h] [--backends=webgpu,wasm]
//                             [--hf] [--headed] [--port=8341] [--out=file.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from './lib/browser.mjs';
import { readWavMono } from '../test/speech/helpers.js';
import { proposeCuts, cutsFromAlignment } from '../src/speech/cuts.js';
import { measureSlice } from '../src/speech/measure.js';
import { MODELS, DEFAULT_MODEL } from '../src/speech/align/models.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const PORT = Number(arg('port', 8341));
const MODEL_IDS = arg('models', DEFAULT_MODEL).split(',');
const BACKENDS = arg('backends', 'webgpu,wasm').split(',');
const HF = process.argv.includes('--hf');
const HEADED = process.argv.includes('--headed');
const OUT = arg('out', path.join(ROOT, '.smoke/feat/aligner/eval.json'));

const TRUTH = JSON.parse(fs.readFileSync(path.join(ROOT, '.smoke/accept/m2-truth/truth.json'), 'utf8')).syllables;
const TRUTH_EDGES = [TRUTH[0].start, ...TRUTH.slice(1).map((s) => s.start), TRUTH[TRUTH.length - 1].end];
const CLIP1_TEXT = 'mother fucker son of a bitch';
const OWNER = "Mother fucker son of a bitch. Get in the fuck in hole. Why won't the nail go through the fuck in floor. You're a nail! You're a nail! Go in the hole! Go in the fuck in hole you stew pid son of a bitch! Fuck!";
const FULL = `God damn it. Fuck. ${OWNER}`;
// Same as VOX_ONSETS in test/speech/fixtures.test.js (dev-set vowel onsets
// per syllable, vox seconds; null where the prior script placed none). The
// syllables match FULL's one for one (MO|THER against moth|er).
const VOX_ONSETS = [
  [['GOD', 0.48], ['DAMN', 1.03], ['IT', 1.42]], [['FUCK', 1.86]],
  [['MO', 3.075], ['THER', 3.41], ['FUCK', 3.83], ['ER', 4.13], ['SON', 4.44], ['OF', null], ['A', null], ['BITCH', 5.15]],
  [['GET', 6.16], ['IN', 6.62], ['THE', 6.92], ['FUCK', 7.21], ['ING', 7.48], ['HOLE', 7.87]],
  [['WHY', 8.80], ['WONT', 9.12], ['THE', 9.38], ['NAIL', 9.53], ['GO', 9.93], ['THROUGH', 10.34], ['THE', 10.60], ['FUCK', 10.725], ['ING', 11.0], ['FLOOR', 11.24]],
  [['YOURE', 12.23], ['A', 12.48], ['NAIL', 12.58]], [['YOURE', 13.61], ['A', 13.87], ['NAIL', 14.01]],
  [['GO', 14.92], ['IN', 15.12], ['THE', 15.33], ['HOLE', 15.53]],
  [['GO', 16.385], ['IN', 16.64], ['THE', 16.93], ['FUCK', 17.39], ['ING', 17.70], ['HOLE', 18.09]],
  [['YOU', 18.64], ['STU', 19.075], ['PID', 19.54], ['SON', 19.97], ['OF', 20.25], ['A', 20.52], ['BITCH', 20.92]],
  [['FUCK', 22.765]],
].flat();
const VOX_PHRASES = [[0.38, 1.80, 3], [1.80, 2.68, 1], [2.60, 6.00, 8], [6.08, 8.64, 6], [8.70, 11.86, 10], [12.07, 13.42, 3], [13.46, 14.74, 3], [14.82, 16.25, 4], [16.32, 18.58, 6], [18.56, 21.62, 7], [22.69, 23.72, 1]];
const WHISPER = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/vox_align_whisper.json'), 'utf8'));
const STEM_REL = '.smoke/feat/aligner/vox_vocals.wav';
const HAVE_STEM = fs.existsSync(path.join(ROOT, STEM_REL));

const audio = {
  clip1: readWavMono(path.join(ROOT, 'fixtures/clip1.wav')),
  vox_full: readWavMono(path.join(ROOT, 'fixtures/vox_full.wav')),
  ...(HAVE_STEM ? { vox_vocals: readWavMono(path.join(ROOT, STEM_REL)) } : {}),
};
// Served to the page through page.route as octet-stream: in this sandbox
// Chrome's requests for .wav files come back 204 No Content.
const FILES = { clip1: 'fixtures/clip1.wav', vox_full: 'fixtures/vox_full.wav', vox_vocals: STEM_REL };
const URLS = Object.fromEntries(Object.keys(FILES).map((k) => [k, `/eval-audio/${k}.bin`]));

// ------------------------------------------------------------- scoring

const ms = (x) => Math.round(x * 1000);
const med = (x) => { const s = [...x].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };

function scoreClip1(r) {
  const edges = [r.speech.start, ...r.cuts, r.speech.end];
  const err = edges.map((t, i) => ms(t - TRUTH_EDGES[i]));
  return {
    errMs: err, labels: ['start', ...TRUTH.slice(1).map((s) => s.label), 'end'],
    within30: err.filter((e) => Math.abs(e) <= 30).length, of: err.length,
    medianAbsMs: med(err.map(Math.abs)), maxAbsMs: Math.max(...err.map(Math.abs)),
  };
}

/** Dev onsets in their own slice and the anchor errors, for slices aligned to FULL (offset 0) or OWNER (offset 4). */
function scoreVox(au, r, offset = 0) {
  const edges = [r.speech.start, ...r.cuts, r.speech.end];
  let own = 0, n = 0;
  const anc = [];
  VOX_ONSETS.forEach(([, t], i) => {
    const j = i - offset;
    if (t == null || j < 0) return;
    n++;
    const s = { start: edges[j], end: edges[j + 1] };
    if (t >= s.start && t < s.end) own++;
    if (s.end > s.start) anc.push(Math.abs(measureSlice(au.mono, au.sampleRate, s).anchor - t) * 1000);
  });
  return { ownSlice: own, of: n, anchorMedianMs: +med(anc).toFixed(1), anchorWithin50: anc.filter((e) => e <= 50).length };
}

/** proposeCuts per phrase crop with the count known (the dev-set test's 'auto' case). */
function proposeCutsPerPhrase(au) {
  const slices = [];
  for (const [a, b, n] of VOX_PHRASES) {
    const crop = au.mono.slice(Math.round(a * au.sampleRate), Math.round(b * au.sampleRate));
    slices.push(...proposeCuts(crop, au.sampleRate, { expected: n }).slices.map((s) => ({ start: s.start + a, end: s.end + a })));
  }
  // Two scores: onset i inside slice i (comparable with the aligner's
  // ownSlice), and each onset against whichever slice holds it (the dev-set
  // test's looser check, which the anchor figures use).
  let own = 0, inSlice = 0, k = 0;
  const anc = [];
  VOX_ONSETS.forEach(([, t], i) => {
    if (t == null) return;
    k++;
    if (slices[i] && t >= slices[i].start && t < slices[i].end) own++;
    const s = slices.find((q) => t >= q.start && t < q.end);
    if (s) { inSlice++; anc.push(Math.abs(measureSlice(au.mono, au.sampleRate, s).anchor - t) * 1000); }
  });
  return { ownSlice: own, onsetInSomeSlice: inSlice, of: k, anchorMedianMs: +med(anc).toFixed(1), anchorWithin50: anc.filter((e) => e <= 50).length };
}

const normWord = (w) => w.toUpperCase().replace(/[^A-Z']/g, '');
/** Word starts against the reference alignment, for words both transcripts share, in order (LCS). */
function parity(words) {
  const ref = WHISPER.flatMap((p) => p.w.map((w) => ({ w: normWord(w.w), s: w.s })));
  const got = words.map((w) => ({ w: normWord(w.text), s: w.start }));
  const n = ref.length, m = got.length;
  const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = ref[i].w === got[j].w ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const pairs = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    if (ref[i].w === got[j].w) { pairs.push([ref[i], got[j]]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
  }
  const d = pairs.filter(([, g]) => g.s != null).map(([r, g]) => Math.abs(g.s - r.s) * 1000);
  return { shared: pairs.length, refWords: n, medianAbsMs: +med(d).toFixed(0), within50: d.filter((x) => x <= 50).length, within100: d.filter((x) => x <= 100).length };
}

// ------------------------------------------------------------- browser

async function inPage(page, fn, a) { return page.evaluate(fn, a); }

/** Runs in the page: decode a WAV (16-bit / float, any channels) to mono. */
const PAGE_HELPERS = () => {
  window.__wav = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    const b = await res.arrayBuffer();
    const dv = new DataView(b);
    let off = 12, fmt = null, data = null;
    while (off + 8 <= b.byteLength) {
      const id = String.fromCharCode(...new Uint8Array(b, off, 4)), size = dv.getUint32(off + 4, true);
      if (id === 'fmt ') fmt = { tag: dv.getUint16(off + 8, true), ch: dv.getUint16(off + 10, true), sr: dv.getUint32(off + 12, true), bits: dv.getUint16(off + 22, true) };
      else if (id === 'data') data = { off: off + 8, size: Math.min(size, b.byteLength - off - 8) };
      off += 8 + size + (size & 1);
    }
    const bytes = fmt.bits / 8, frame = bytes * fmt.ch, n = Math.floor(data.size / frame);
    const mono = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let acc = 0;
      for (let c = 0; c < fmt.ch; c++) {
        const o = data.off + i * frame + c * bytes;
        acc += fmt.tag === 3 ? dv.getFloat32(o, true) : bytes === 2 ? dv.getInt16(o, true) / 32768 : ((dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getInt8(o + 2) << 16)) / 8388608);
      }
      mono[i] = acc / fmt.ch;
    }
    return { mono, sampleRate: fmt.sr };
  };
};

async function evalConfig(page, model, backend) {
  return inPage(page, async ({ model, backend, baseUrl, urls, texts }) => {
    const { AlignerClient } = await import('/src/speech/align/client.js');
    const progress = [];
    const a = new AlignerClient({ model, backend, baseUrl });
    const t0 = performance.now();
    let info;
    try {
      info = await a.load({ onProgress: (p) => { if (p.phase !== 'download' || progress.length < 3 || p.loaded === p.total) progress.push({ phase: p.phase, loaded: p.loaded, total: p.total, cached: p.cached }); } });
    } catch (e) { a.dispose(); return { error: `load: ${e.message}` }; }
    const loadMs = performance.now() - t0;
    const out = { info, loadMs, progressSample: progress.slice(0, 6), runs: {} };
    const keep = (r) => ({ cuts: r.cuts, speech: r.speech, slices: r.slices, labels: r.labels, confidence: r.confidence, aligned: r.aligned, onsets: r.onsets, ms: r.ms, backend: r.backend, words: r.alignment.words.map((w) => ({ text: w.text, start: w.start, end: w.end })), syllables: r.alignment.syllables });
    try {
      for (const [name, url] of Object.entries(urls)) {
        const au = await window.__wav(url);
        for (const [tname, text] of Object.entries(texts[name])) {
          const first = await a.align(au.mono, au.sampleRate, text, { clipKey: null });
          const again = await a.align(au.mono, au.sampleRate, text, { clipKey: null });
          out.runs[`${name}:${tname}`] = { ...keep(first), repeatModelMs: again.ms.model, deterministic: JSON.stringify(first.cuts) === JSON.stringify(again.cuts) };
        }
      }
      // A transcript edit on the same clip reuses the model output.
      const au = await window.__wav(urls.clip1);
      await a.align(au.mono, au.sampleRate, texts.clip1.owner, { clipKey: 'k' });
      const edit = await a.align(au.mono, au.sampleRate, 'moth.er fuck.er son of a bitch', { clipKey: 'k' });
      out.editMs = edit.ms;
      out.editReused = edit.emissionsReused;
      // Requests sent together (an edit while the clip's first model run is
      // still going, and a second clip): the worker runs them one at a time;
      // overlapped WebGPU runs used to hang the worker for good.
      {
        const vx0 = await window.__wav(urls.vox_full);
        const t0 = performance.now();
        const [p, q, r] = await Promise.all([
          a.align(vx0.mono, vx0.sampleRate, texts.vox_full.owner, { clipKey: 'cc' }),
          a.align(vx0.mono, vx0.sampleRate, texts.vox_full.owner + ' fuck', { clipKey: 'cc' }),
          a.align(au.mono, au.sampleRate, texts.clip1.owner, { clipKey: 'cc2' }),
        ]);
        out.concurrent = { wallMs: Math.round(performance.now() - t0), editReused: q.emissionsReused, firstReused: p.emissionsReused, clip1Reused: r.emissionsReused, clip1Same: JSON.stringify(r.cuts) === JSON.stringify(out.runs['clip1:owner']?.cuts) };
      }
      const sug = await a.suggest(au.mono, au.sampleRate, { clipKey: 'k' });
      out.suggestClip1 = sug.text;
      const vx = await window.__wav(urls.vox_full);
      out.suggestVox = (await a.suggest(vx.mono, vx.sampleRate)).text;
      try { await a.align(au.mono, au.sampleRate, 'mother Жfucker'); } catch (e) { out.badTokenError = { name: e.name, token: e.token, message: e.message }; }
    } catch (e) { out.error = `align: ${e.message}`; out.stack = e.stack; }
    a.dispose();
    // A second load in the same profile reads Cache Storage (offline after the first load).
    const b = new AlignerClient({ model, backend, baseUrl });
    const t1 = performance.now();
    try { const i2 = await b.load(); out.reload = { cached: i2.cached, ms: Math.round(performance.now() - t1), downloadMs: Math.round(i2.ms.download) }; } catch (e) { out.reload = { error: e.message }; }
    b.dispose();
    return out;
  }, {
    model, backend, baseUrl: HF ? null : '/models',
    urls: Object.fromEntries(Object.keys(audio).map((k) => [k, URLS[k]])),
    texts: { clip1: { owner: CLIP1_TEXT }, vox_full: { full: FULL, owner: OWNER }, vox_vocals: { full: FULL, owner: OWNER } },
  });
}

// ------------------------------------------------------------- main

const report = { date: new Date().toISOString(), port: PORT, hf: HF, models: {}, baseline: {} };

// Baselines (Node, deterministic): proposeCuts on the same inputs.
{
  const c = audio.clip1;
  report.baseline.clip1_proposeCuts = scoreClip1(proposeCuts(c.mono, c.sampleRate, { expected: 8 }));
  for (const k of ['vox_full', 'vox_vocals']) {
    if (!audio[k]) continue;
    const au = audio[k];
    report.baseline[`${k}_proposeCuts_whole_expected52`] = scoreVox(au, proposeCuts(au.mono, au.sampleRate, { expected: 52 }));
    report.baseline[`${k}_proposeCuts_perPhrase`] = proposeCutsPerPhrase(au);
  }
}

const server = await startServer(PORT);
let browser = null;
try {
  browser = await chromium.launch({
    channel: 'chrome', headless: !HEADED,
    args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist'],
  });
  for (const model of MODEL_IDS) {
    for (const backend of BACKENDS) {
      // A fresh context per config: empty Cache Storage unless --hf wants the real download.
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const logs = [];
      page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`[${m.type()}] ${m.text()}`); });
      page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
      await page.route('**/eval-audio/*.bin', (route) => {
        const k = path.basename(new URL(route.request().url()).pathname, '.bin');
        route.fulfill({ status: 200, contentType: 'application/octet-stream', body: fs.readFileSync(path.join(ROOT, FILES[k])) });
      });
      await page.goto(`${server.url}/package.json`);
      await page.evaluate(PAGE_HELPERS);
      const adapter = await page.evaluate(async () => {
        const ad = await navigator.gpu?.requestAdapter?.();
        return ad ? { vendor: ad.info?.vendor, architecture: ad.info?.architecture, description: ad.info?.description } : null;
      });
      process.stdout.write(`${model} ${backend} (adapter ${adapter ? adapter.vendor || 'yes' : 'none'}) ... `);
      const t0 = Date.now();
      const r = await evalConfig(page, model, backend);
      process.stdout.write(`${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
      await ctx.close();
      const entry = { adapter, wallS: (Date.now() - t0) / 1000, logs: logs.slice(0, 20), ...r };
      if (r.error) console.log(r.error, r.stack || '');
    if (!r.error && r.runs) {
        const scored = {};
        for (const [key, run] of Object.entries(r.runs)) {
          const [name, tname] = key.split(':');
          const au = audio[name];
          const raw = cutsFromAlignment(au.mono, au.sampleRate, { syllables: run.syllables }, { refine: false });
          if (name === 'clip1') scored[key] = { refined: scoreClip1(run), unrefined: scoreClip1(raw) };
          else {
            const off = tname === 'owner' ? 4 : 0;
            scored[key] = { refined: scoreVox(au, run, off), unrefined: scoreVox(au, raw, off), parity: parity(run.words) };
          }
          scored[key].modelMs = Math.round(run.ms.model);
          scored[key].repeatModelMs = Math.round(run.repeatModelMs);
          scored[key].alignMs = Math.round(run.ms.align);
          scored[key].deterministic = run.deterministic;
          scored[key].minConfidence = Math.min(...run.confidence.filter((x) => x != null)).toFixed(2);
        }
        entry.scored = scored;
      }
      report.models[`${model}@${backend}`] = entry;
      fs.mkdirSync(path.dirname(OUT), { recursive: true });
      fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
    }
  }
} finally {
  await browser?.close().catch(() => {});
  server.close();
}

// ------------------------------------------------------------- summary
const line = (k, v) => console.log(`${k.padEnd(44)} ${v}`);
const b = report.baseline;
line('proposeCuts clip1 (expected 8)', `errs ${b.clip1_proposeCuts.errMs.join(' ')} | within 30: ${b.clip1_proposeCuts.within30}/9`);
for (const k of Object.keys(b)) if (k.startsWith('vox')) line(k, JSON.stringify(b[k]));
for (const [k, e] of Object.entries(report.models)) {
  if (e.error || !e.scored) { line(k, `ERROR ${e.error}`); continue; }
  line(k, `backend ${e.info.backend}${e.info.fallbackReason ? ` (fallback: ${e.info.fallbackReason.slice(0, 80)})` : ''}, ${(e.info.bytes / 1e6).toFixed(0)} MB, load ${Math.round(e.loadMs)} ms (download ${Math.round(e.info.ms.download)}, compile ${Math.round(e.info.ms.compile)}${e.info.cached ? ', cached' : ''})`);
  for (const [rk, s] of Object.entries(e.scored)) {
    const head = `  ${rk} model ${s.modelMs}/${s.repeatModelMs} ms, viterbi+cuts ${s.alignMs} ms${s.deterministic ? '' : ' NONDETERMINISTIC'}`;
    if (rk.startsWith('clip1')) line(head, `errs ${s.refined.errMs.join(' ')} | within 30: ${s.refined.within30}/9, max ${s.refined.maxAbsMs} | unrefined ${s.unrefined.errMs.join(' ')} (${s.unrefined.within30}/9)`);
    else line(head, `own ${s.refined.ownSlice}/${s.refined.of}, anchor med ${s.refined.anchorMedianMs} w50 ${s.refined.anchorWithin50} | unrefined own ${s.unrefined.ownSlice}, anchor ${s.unrefined.anchorMedianMs}/${s.unrefined.anchorWithin50} | parity ${s.parity.shared} words, med ${s.parity.medianAbsMs} ms, w100 ${s.parity.within100}`);
  }
  line('  suggest clip1 / vox', `"${e.suggestClip1}" / "${(e.suggestVox || '').slice(0, 120)}"`);
  line('  edit re-align (model reused)', JSON.stringify({ reused: e.editReused, ms: e.editMs }));
  line('  concurrent requests', JSON.stringify(e.concurrent));
  line('  bad token', JSON.stringify(e.badTokenError));
  line('  reload (Cache Storage)', JSON.stringify(e.reload));
}
console.log(`report: ${path.relative(ROOT, OUT)}`);

// ------------------------------------------------------------- gates
// Only the default model is gated (the others are candidates kept for
// comparison). Exit 1 on any failure so this works as the aligner e2e check.
const failures = [];
for (const [k, e] of Object.entries(report.models)) {
  if (!k.startsWith(`${DEFAULT_MODEL}@`)) continue;
  const fail = (msg) => failures.push(`${k}: ${msg}`);
  if (e.error || !e.scored) { fail(`error ${e.error}`); continue; }
  const c = e.scored['clip1:owner'];
  if (!c || c.refined.within30 < 7) fail(`clip1 ${c?.refined.within30}/9 boundaries within 30 ms (want >= 7)`);
  for (const [rk, s] of Object.entries(e.scored)) if (!s.deterministic) fail(`${rk} not deterministic`);
  if (e.reload?.cached !== true) fail(`second load not from Cache Storage: ${JSON.stringify(e.reload)}`);
  if (e.badTokenError?.token !== 'Жfucker') fail(`bad token error ${JSON.stringify(e.badTokenError)}`);
  // The worker says whether it reused the clip's model output (ms.model was
  // timer jitter on WebGPU: 0.1 ms on a reuse failed the old `=== 0` gate).
  if (e.editReused !== true) fail(`re-align after a transcript edit re-ran the model (${JSON.stringify({ reused: e.editReused, ms: e.editMs })})`);
  const cc = e.concurrent;
  if (!cc || cc.editReused !== true || cc.firstReused !== false || cc.clip1Same !== true) fail(`concurrent requests: ${JSON.stringify(cc)}`);
  // A silent CPU run under a WebGPU label: WASM takes ~23 s on the rant, WebGPU 0.7 s.
  const voxMs = e.runs?.['vox_full:full']?.ms?.model;
  if (k.endsWith('@webgpu') && e.info.backend === 'webgpu' && !(voxMs < 5000)) fail(`labelled WebGPU but vox_full took ${Math.round(voxMs)} ms in the model (CPU speed)`);
  const pageErrors = (e.logs || []).filter((l) => l.startsWith('[pageerror]'));
  if (pageErrors.length) fail(`page errors: ${pageErrors.join(' | ')}`);
  if (BACKENDS.includes('webgpu') && k.endsWith('@webgpu') && e.adapter && e.info.backend !== 'webgpu') fail(`WebGPU adapter present but ran on ${e.info.backend}`);
}
if (!Object.keys(report.models).some((k) => k.startsWith(`${DEFAULT_MODEL}@`))) console.log(`gates: ${DEFAULT_MODEL} not evaluated, nothing gated`);
else if (failures.length) { console.log(`GATES FAILED\n  ${failures.join('\n  ')}`); process.exitCode = 1; }
else console.log('gates: pass');
