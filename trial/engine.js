// Engine trial page (Milestone 1, spec "Engines"). Renders fit jobs through
// FitClient's module workers and reports, as window.__trialResult:
//   - the headers the page, worker module and wasm were served with (proof
//     that no COOP/COEP or other special header is involved);
//   - worker readiness: wasm fetch, compile, instantiate and warm-up times;
//   - a cold first render (no warm-up) against warm renders;
//   - the 72-job listening grid with a hash per render, compared bit for bit
//     with the Node renders by tools/engine-trial.mjs;
//   - the speed matrix, timed inside the worker and end to end;
//   - a priority check: 'now' jobs queued behind a burst of 'ahead' jobs, one
//     at a time and two at once;
//   - in-flight de-duplication and per-worker engine statistics.
// The trial settings come from /out/engine/trial-config.json, which
// tools/engine-trial.mjs writes before opening this page. Without it the page
// falls back to the copy of the syllable table below.

import { FitClient, defaultPoolSize } from '../src/engine/fitClient.js';
import { hashSamples, fitJobKey } from '../src/engine/rubberband.js';

/** Fallback copy of CLIP1_SYLLABLES in tools/engine-trial.mjs (seconds). */
const FALLBACK = {
  clip: '/fixtures/clip1.wav',
  syllables: [
    { label: 'moth', start: 0.44, end: 0.795, anchor: 0.476 },
    { label: 'er', start: 0.795, end: 1.16, anchor: 0.813 },
    { label: 'fuck', start: 1.16, end: 1.487, anchor: 1.24 },
    { label: 'er', start: 1.487, end: 1.69, anchor: 1.506 },
    { label: 'son', start: 1.69, end: 2.085, anchor: 1.784 },
    { label: 'of', start: 2.085, end: 2.205, anchor: 2.117 },
    { label: 'a', start: 2.205, end: 2.44, anchor: 2.224 },
    { label: 'bitch', start: 2.44, end: 3.39, anchor: 2.538 },
  ],
  shifts: [-7, 0, 7], stretches: [0.5, 1, 3], reps: 3, matrixShift: 7, matrix: null,
};

const $ = (id) => document.getElementById(id);
const logEl = $('log');
function log(line) { logEl.textContent += `${line}\n`; logEl.scrollTop = logEl.scrollHeight; }
function status(text) { $('status').textContent = text; }
const round = (v, d = 2) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);
const median = (a) => { const s = [...a].sort((x, y) => x - y); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
const quantile = (a, q) => { const s = [...a].sort((x, y) => x - y); if (!s.length) return NaN; const p = (s.length - 1) * q; const i = Math.floor(p); return s[i] + (s[Math.min(i + 1, s.length - 1)] - s[i]) * (p - i); };
const tick = () => new Promise((r) => setTimeout(r, 0));

/** Minimal WAV reader: 16-bit PCM or 32-bit float, first channel (matches tools/engine-trial.mjs readWav). */
function parseWav(buffer) {
  const dv = new DataView(buffer);
  const tag = (o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
  let fmt = null;
  for (let off = 12; off + 8 <= dv.byteLength;) {
    const id = tag(off), size = dv.getUint32(off + 4, true), body = off + 8;
    if (id === 'fmt ') {
      let format = dv.getUint16(body, true);
      if (format === 0xfffe && size >= 26) format = dv.getUint16(body + 24, true);
      fmt = { format, channels: dv.getUint16(body + 2, true), sampleRate: dv.getUint32(body + 4, true), bits: dv.getUint16(body + 14, true) };
    } else if (id === 'data' && fmt) {
      const bps = fmt.bits / 8;
      const frames = Math.floor(Math.min(size, dv.byteLength - body) / (bps * fmt.channels));
      const x = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        const p = body + i * fmt.channels * bps;
        if (fmt.format === 1 && fmt.bits === 16) x[i] = dv.getInt16(p, true) / 32768;
        else if (fmt.format === 3 && fmt.bits === 32) x[i] = dv.getFloat32(p, true);
        else throw new Error(`unsupported WAV format ${fmt.format}/${fmt.bits}`);
      }
      return { sampleRate: fmt.sampleRate, samples: x };
    }
    off = body + size + (size & 1);
  }
  throw new Error('no data chunk');
}

/** Same rounding as sliceSyllables in tools/engine-trial.mjs. */
function sliceSyllables(mono, sr, syllables) {
  return syllables.map((s, i) => {
    const a = Math.round(s.start * sr), e = Math.round(s.end * sr);
    const samples = mono.slice(a, e);
    const leadIn = Math.round((s.anchor - s.start) * sr);
    return { index: i + 1, ...s, samples, leadIn, bodyIn: samples.length - leadIn };
  });
}

async function headersOf(url) {
  const res = await fetch(url, { cache: 'no-store' });
  const out = { status: res.status };
  for (const k of ['content-type', 'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'access-control-allow-origin']) out[k] = res.headers.get(k);
  await res.arrayBuffer();
  return out;
}

function gridJob(s, sr, st, r, extra = {}) {
  return { samples: s.samples, sampleRate: sr, leadIn: s.leadIn, bodyOut: Math.round(s.bodyIn * r), semitones: st, formantPreserve: true, quality: 'export', ...extra };
}

/** A FitClient whose onRender reports land in `infos` by job key. */
function makeClient(opts) {
  const infos = new Map();
  const client = new FitClient({ ...opts, onRender: (info) => infos.set(info.key, info) });
  return { client, infos };
}

let state = null;

async function loadClip(config) {
  const t0 = performance.now();
  const res = await fetch(config.clip);
  if (!res.ok) throw new Error(`${config.clip}: HTTP ${res.status} (run npm run fixtures)`);
  const wav = parseWav(await res.arrayBuffer());
  return { ...wav, slices: sliceSyllables(wav.samples, wav.sampleRate, config.syllables), loadMs: performance.now() - t0 };
}

async function runTrial(config) {
  const result = {
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
    defaultPoolSize: defaultPoolSize(),
    page: { crossOriginIsolated: self.crossOriginIsolated, sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined' },
  };
  status('checking headers...');
  result.headers = {
    page: await headersOf(location.pathname),
    workerModule: await headersOf('../src/engine/fitWorker.js'),
    wasm: await headersOf('../vendor/rubberband-wasm/rubberband.wasm'),
  };
  log(`headers: ${JSON.stringify(result.headers)}`);
  const { sampleRate: sr, slices } = state.clip;

  // 1. Cold start: workers without warm-up, the first render pays V8's tier-up.
  status('cold start...');
  {
    const { client, infos } = makeClient({ poolSize: 2, warmup: false });
    const t0 = performance.now();
    const ready = await client.ready;
    const readyMs = performance.now() - t0;
    const job = gridJob(slices[0], sr, 7, 1);
    const key = fitJobKey(job);
    const times = [];
    for (let k = 0; k < 6; k++) {
      client.clear();
      const t1 = performance.now();
      await client.render(job);
      times.push({ roundTripMs: round(performance.now() - t1), workerMs: round(infos.get(key).ms), worker: infos.get(key).worker });
    }
    result.cold = { readyMs: round(readyMs, 1), ready, renders: times };
    client.dispose();
    log(`cold client ready in ${round(readyMs, 1)} ms; first renders (worker ms): ${times.map((t) => t.workerMs).join(', ')}`);
  }

  // 2. The trial client: default pool, warm-up on.
  status('starting workers...');
  const { client, infos } = makeClient({});
  const t0 = performance.now();
  result.ready = await client.ready;
  result.readyMs = round(performance.now() - t0, 1);
  result.poolSize = client.poolSize;
  result.aheadLimit = client.aheadLimit;
  log(`client: ${client.poolSize} workers ready in ${result.readyMs} ms: ${JSON.stringify(result.ready.map((r) => r.info ? { fetchMs: round(r.info.fetchMs, 1), compileMs: round(r.info.compileMs, 1), instantiateMs: round(r.info.instantiateMs, 1), warmupMs: round(r.info.warmupMs, 1), crossOriginIsolated: r.info.crossOriginIsolated, contentType: r.info.contentType } : r))}`);
  if (result.ready.some((r) => r.error)) throw new Error(`a worker failed: ${JSON.stringify(result.ready)}`);

  // 3. The listening grid, all 72 jobs submitted at once ('now'), hashed for parity with Node.
  status('rendering the 72-job grid...');
  {
    const jobs = [];
    for (const s of slices) for (const st of config.shifts) for (const r of config.stretches) jobs.push({ s, st, r, job: gridJob(s, sr, st, r) });
    const g0 = performance.now();
    const outs = await Promise.all(jobs.map((j) => client.render(j.job)));
    const wallMs = performance.now() - g0;
    let outputMs = 0;
    result.grid = jobs.map((j, i) => {
      const y = outs[i];
      const info = infos.get(fitJobKey(j.job));
      outputMs += (1000 * y.length) / sr;
      return { syllable: j.s.index, label: j.s.label, shift: j.st, stretch: j.r, outLen: y.length, expectedLen: j.job.leadIn + j.job.bodyOut, lengthExact: y.length === j.job.leadIn + j.job.bodyOut, hash: hashSamples(y), workerMs: round(info.ms), waitMs: round(info.waitMs), worker: info.worker };
    });
    result.gridSummary = {
      jobs: jobs.length, lengthsExact: result.grid.filter((r) => r.lengthExact).length,
      wallMs: round(wallMs, 1), outputSeconds: round(outputMs / 1000, 2), wallOverOutput: round(wallMs / outputMs, 3),
      workerMsMedian: round(median(result.grid.map((r) => r.workerMs))), workerMsMax: round(Math.max(...result.grid.map((r) => r.workerMs))),
      perWorker: [...new Set(result.grid.map((r) => r.worker))].map((w) => ({ worker: w, renders: result.grid.filter((r) => r.worker === w).length })),
    };
    log(`grid: ${result.gridSummary.lengthsExact}/${jobs.length} exact lengths, ${result.gridSummary.wallMs} ms wall for ${result.gridSummary.outputSeconds} s of output on ${client.poolSize} workers`);
    // Cache hit: the same job again resolves without a worker.
    const h0 = performance.now();
    await client.render(jobs[0].job);
    result.cacheHitMs = round(performance.now() - h0, 3);
    result.cacheHitIsHit = client.stats.hits > 0;
  }

  // 4. De-duplication: the same job requested three times while in flight renders once.
  {
    client.clear();
    const before = { ...client.stats };
    const job = gridJob(slices[4], sr, 3, 1.7);
    const [a, b, c] = await Promise.all([client.render(job, { priority: 'ahead' }), client.render(job), client.render(job)]);
    result.dedup = { sameObject: a === b && b === c, renders: client.stats.renders - before.renders, shared: client.stats.shared - before.shared, promoted: client.stats.promoted - before.promoted };
    log(`dedup: ${JSON.stringify(result.dedup)}`);
  }

  // 5. Priority: a burst of 'ahead' jobs, then 'now' jobs; 'now' must not wait for the burst.
  status('priority check...');
  {
    client.clear();
    const ahead = [];
    for (let k = 0; k < 24; k++) {
      const s = slices[k % slices.length];
      ahead.push(client.prefetch(gridJob(s, sr, -5 + 0.37 * k, 2.5)));
    }
    await tick();
    const nowJobs = [gridJob(slices[2], sr, 4.25, 1.25), gridJob(slices[6], sr, -2.5, 0.8), gridJob(slices[0], sr, 1.5, 1.1)];
    const nowResults = [];
    for (const job of nowJobs) {
      const q0 = performance.now();
      const queuedAhead = client._aheadQ.length;
      await client.render(job);
      const info = infos.get(fitJobKey(job));
      nowResults.push({ roundTripMs: round(performance.now() - q0), waitMs: round(info.waitMs), workerMs: round(info.ms), aheadQueuedAtSubmit: queuedAhead });
    }
    await Promise.allSettled(ahead);
    const aheadInfos = [];
    for (let k = 0; k < 24; k++) {
      const s = slices[k % slices.length];
      const info = infos.get(fitJobKey(gridJob(s, sr, -5 + 0.37 * k, 2.5)));
      if (info) aheadInfos.push(info);
    }
    result.priority = {
      aheadJobs: 24, aheadLimit: client.aheadLimit, poolSize: client.poolSize, now: nowResults,
      nowWaitMsMax: Math.max(...nowResults.map((r) => r.waitMs)),
      aheadWorkerMsMedian: round(median(aheadInfos.map((i) => i.ms))),
      aheadWaitMsMax: round(Math.max(...aheadInfos.map((i) => i.waitMs))),
    };
    log(`priority: 'now' waits ${nowResults.map((r) => r.waitMs).join(', ')} ms behind ${nowResults.map((r) => r.aheadQueuedAtSubmit).join('/')} queued 'ahead' jobs (ahead jobs take ~${result.priority.aheadWorkerMsMedian} ms each, waited up to ${result.priority.aheadWaitMsMax} ms)`);

    // The jobs above go one at a time. A placement changes two entries (the new
    // one and the one whose slot it closes), so two 'now' jobs arrive together:
    // with 3 workers both must start at once while 'ahead' work is running.
    const burst = [];
    for (let k = 0; k < 12; k++) burst.push(client.prefetch(gridJob(slices[k % slices.length], sr, 2 + 0.41 * k, 2.2)));
    await tick();
    const pair = [gridJob(slices[3], sr, -3.25, 1.6), gridJob(slices[5], sr, 5.5, 2.4)];
    const aheadRunning = client._aheadRunning;
    await Promise.all(pair.map((j) => client.render(j)));
    result.priority.concurrentNow = { aheadRunningAtSubmit: aheadRunning, waitMs: pair.map((j) => round(infos.get(fitJobKey(j)).waitMs)) };
    await Promise.allSettled(burst);
    log(`priority: two 'now' jobs at once wait ${result.priority.concurrentNow.waitMs.join(', ')} ms with ${aheadRunning} 'ahead' render(s) running (pool ${client.poolSize}, aheadLimit ${client.aheadLimit})`);
  }

  const engineLogCount = async () => (await client.workerStats()).reduce((a, w) => a + (w.engineLogCount || 0), 0);
  result.engineLogBeforeMatrix = await engineLogCount();

  // 6. Speed matrix, one job at a time (always lands on worker 0), cache cleared before each render.
  // A reuse config the Node trial found broken (R2) is timed with reuse forced; its output is invalid.
  if (config.matrix) {
    const shift = config.matrixShift ?? 7;
    const reps = config.reps ?? 3;
    const cfgFor = (c) => (c.invalid ? { ...c.cfg, reuse: 'always' } : c.cfg);
    const jobFor = (s, r, cfg) => gridJob(s, sr, shift, r, { engineConfig: cfg });
    const tryRender = async (job) => { try { return await client.render(job); } catch { return null; } };
    status('speed matrix warm-up...');
    for (let k = 0; k < 2; k++) for (const c of config.matrix) for (const r of config.stretches) { client.clear(); await tryRender(jobFor(slices[0], r, cfgFor(c))); }
    const configs = [];
    for (const c of config.matrix) {
      status(`speed matrix: ${c.name}`);
      const logBefore = await engineLogCount();
      const perStretch = {};
      let threw = 0;
      for (const r of config.stretches) {
        const times = [], ratios = [], trips = [];
        for (let rep = 0; rep < reps; rep++) {
          for (const s of slices) {
            const job = jobFor(s, r, cfgFor(c));
            client.clear();
            const q0 = performance.now();
            const y = await tryRender(job);
            if (!y) { threw++; continue; }
            trips.push(performance.now() - q0);
            const ms = infos.get(fitJobKey(job)).ms;
            times.push(ms);
            ratios.push(ms / ((1000 * (job.leadIn + job.bodyOut)) / sr));
          }
        }
        perStretch[r] = {
          medianMs: round(median(times)), p90Ms: round(quantile(times, 0.9)), maxMs: round(Math.max(...times)),
          medianRatio: round(median(ratios), 3), p90Ratio: round(quantile(ratios, 0.9), 3), maxRatio: round(Math.max(...ratios), 3),
          roundTripMedianMs: round(median(trips)), roundTripP90Ms: round(quantile(trips, 0.9)),
        };
      }
      const logLines = (await engineLogCount()) - logBefore;
      configs.push({ name: c.name, cfg: c.cfg, extra: !!c.extra, perStretch, engineLogLines: logLines, ...(c.invalid ? { invalid: c.invalid, threw } : {}) });
      log(`  ${c.name.padEnd(34)} ${config.stretches.map((r) => `${r}x ${perStretch[r].medianMs} ms (${perStretch[r].medianRatio}, trip ${perStretch[r].roundTripMedianMs})`).join('  ')}`);
    }
    result.matrix = { shift, reps, configs };
  }

  result.workerStats = await client.workerStats();
  result.engineLogCount = result.workerStats.reduce((a, w) => a + (w.engineLogCount || 0), 0);
  result.clientStats = { ...client.stats, cacheBytes: client.cache.bytes, cacheEntries: client.cache.size, cacheEvictions: client.cache.evictions };
  log(`worker stats: ${JSON.stringify(result.workerStats.map((w) => ({ worker: w.index, renders: w.counters && w.counters.renders, created: w.counters && w.counters.created, reused: w.counters && w.counters.reused, memoryMB: round((w.memoryBytes || 0) / 1048576, 1), engineLogCount: w.engineLogCount })))}`);
  client.dispose();
  return result;
}

async function play(samples, sr) {
  state.ctx ||= new AudioContext();
  const buf = state.ctx.createBuffer(1, samples.length, sr);
  buf.copyToChannel(samples, 0);
  const src = state.ctx.createBufferSource();
  src.buffer = buf;
  src.connect(state.ctx.destination);
  src.start();
}

async function main() {
  const params = new URLSearchParams(location.search);
  const auto = params.get('auto') === '1';
  let config = FALLBACK;
  try {
    const res = await fetch('/out/engine/trial-config.json', { cache: 'no-store' });
    if (res.ok) config = { ...FALLBACK, ...(await res.json()) };
  } catch { /* fallback */ }
  try {
    state = { config, clip: await loadClip(config) };
  } catch (err) {
    status(`cannot load the clip: ${err.message}`);
    window.__trialResult = { error: err.message };
    window.__trialDone = true;
    return;
  }
  const sel = $('syl');
  state.clip.slices.forEach((s, i) => sel.add(new Option(`${s.index} ${s.label} (${Math.round((1000 * s.samples.length) / state.clip.sampleRate)} ms)`, String(i))));
  for (const id of ['play', 'playSrc', 'run']) $(id).disabled = false;
  $('playSrc').onclick = () => play(state.clip.slices[Number(sel.value)].samples, state.clip.sampleRate);
  $('play').onclick = async () => {
    const s = state.clip.slices[Number(sel.value)];
    const t = performance.now();
    state.player ||= new FitClient({ poolSize: 2 }); // created on first use so it does not compete with an auto run
    const y = await state.player.render(gridJob(s, state.clip.sampleRate, Number($('shift').value), Number($('stretch').value)));
    log(`rendered ${s.label} ${$('shift').value} st x${$('stretch').value} in ${round(performance.now() - t, 1)} ms`);
    play(y, state.clip.sampleRate);
  };
  const go = async () => {
    $('run').disabled = true;
    try {
      const result = await runTrial(config);
      window.__trialResult = result;
      status('done');
    } catch (err) {
      window.__trialResult = { error: String(err && err.stack || err) };
      status(`failed: ${err.message}`);
      log(String(err && err.stack || err));
    }
    window.__trialDone = true;
    $('run').disabled = false;
  };
  $('run').onclick = go;
  status(auto ? 'running...' : 'ready');
  if (auto) await go();
}

main();
