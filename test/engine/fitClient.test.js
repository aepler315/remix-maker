// Unit tests for src/engine/fitClient.js: the byte-capped LRU cache and the
// worker pool's scheduling, with fake workers driven by hand (no real Worker).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LruByteCache, FitClient, defaultPoolSize, DEFAULT_CACHE_BYTES } from '../../src/engine/fitClient.js';
import { fitJobKey, loadRubberBand, renderFit } from '../../src/engine/rubberband.js';

const f32 = (n, v = 0) => new Float32Array(n).fill(v);

test('LruByteCache counts bytes, evicts least recently used first, and get() refreshes recency', () => {
  const c = new LruByteCache(100);
  assert.ok(c.set('a', new Uint8Array(40)));
  assert.ok(c.set('b', new Uint8Array(40)));
  assert.equal(c.bytes, 80);
  assert.equal(c.size, 2);
  assert.ok(c.get('a'), 'touch a: b is now the oldest');
  assert.ok(c.set('c', new Uint8Array(30)));
  assert.deepEqual([...c.keys()], ['a', 'c']);
  assert.equal(c.bytes, 70);
  assert.equal(c.evictions, 1);
  assert.equal(c.get('b'), undefined);
  // Evicts as many as needed.
  assert.ok(c.set('d', new Uint8Array(100)));
  assert.deepEqual([...c.keys()], ['d']);
  assert.equal(c.bytes, 100);
  assert.equal(c.evictions, 3);
});

test('LruByteCache replaces a key in place, refuses values over the cap, deletes and clears', () => {
  const c = new LruByteCache(64);
  c.set('a', new Uint8Array(10));
  c.set('b', new Uint8Array(10));
  c.set('a', new Uint8Array(30));
  assert.equal(c.bytes, 40);
  assert.deepEqual([...c.keys()], ['b', 'a'], 'replacement counts as most recent');
  assert.equal(c.set('huge', new Uint8Array(65)), false);
  assert.equal(c.has('huge'), false);
  assert.equal(c.bytes, 40, 'an oversize value evicts nothing');
  assert.equal(c.delete('b'), true);
  assert.equal(c.delete('b'), false);
  assert.equal(c.bytes, 30);
  c.clear();
  assert.equal(c.size, 0);
  assert.equal(c.bytes, 0);
  // A custom sizeOf.
  const s = new LruByteCache(10, (v) => v.length);
  s.set('x', 'abcdef');
  s.set('y', 'ghijk');
  assert.deepEqual([...s.keys()], ['y']);
});

test('LruByteCache treats a detached (transferred) array as a miss', () => {
  const c = new LruByteCache(1024);
  const v = f32(16, 1);
  c.set('k', v);
  assert.ok(c.has('k'));
  structuredClone(v.buffer, { transfer: [v.buffer] }); // detaches v
  assert.equal(v.length, 0);
  assert.equal(c.has('k'), false);
  assert.equal(c.get('k'), undefined);
  assert.equal(c.bytes, 0, 'the dead entry is dropped');
});

test('defaultPoolSize is hardwareConcurrency - 1, between 1 and 3; the cache defaults to 256 MiB', () => {
  const n = defaultPoolSize();
  assert.ok(n >= 1 && n <= 3);
  assert.equal(DEFAULT_CACHE_BYTES, 256 * 1024 * 1024);
});

/** A Worker stand-in: records posted jobs; the test answers them with reply()/fail(). */
class FakeWorker {
  constructor(index, opts, { readyError = null, readyDelay = 0 } = {}) {
    this.index = index;
    this.opts = opts;
    this.posted = [];
    this.terminated = false;
    setTimeout(() => this._emit(readyError ? { type: 'ready', error: readyError } : { type: 'ready', info: { index, warmup: opts.warmup } }), readyDelay);
  }
  postMessage(msg, transfer) {
    this.posted.push({ msg, transfer });
    if (msg.type === 'stats') setTimeout(() => this._emit({ id: msg.id, stats: { counters: { renders: this.posted.length }, engineLogCount: 0 } }), 0);
  }
  get jobs() { return this.posted.filter((p) => p.msg.job).map((p) => p.msg); }
  get busy() { return this.jobs.length > this.answered; }
  reply(samples = f32(8, this.index)) {
    const msg = this.jobs[this.answered++];
    this._emit({ id: msg.id, samples, ms: 1.5, fresh: false });
    return msg;
  }
  fail(error = 'boom') {
    const msg = this.jobs[this.answered++];
    this._emit({ id: msg.id, error });
    return msg;
  }
  crash(message = 'worker died') { this.onerror?.({ message, preventDefault() {} }); }
  terminate() { this.terminated = true; }
  _emit(data) { this.onmessage?.({ data }); }
}
FakeWorker.prototype.answered = 0;

function fakeClient(opts = {}, workerOpts = () => ({})) {
  const workers = [];
  const client = new FitClient({
    poolSize: 2,
    ...opts,
    workerFactory: (i, o) => { const w = new FakeWorker(i, o, workerOpts(i)); workers.push(w); return w; },
  });
  return { client, workers };
}

const job = (tag, n = 64) => ({ samples: f32(n, tag), sampleRate: 44100, leadIn: 8, bodyOut: 40, semitones: tag, quality: 'preview' });
const flush = () => new Promise((r) => setTimeout(r, 0));

test('FitClient: ready reports every worker; at least two workers so one is kept for now', async () => {
  const { client, workers } = fakeClient({ poolSize: 1, warmup: false });
  assert.equal(client.poolSize, 2);
  assert.equal(client.aheadLimit, 1);
  const ready = await client.ready;
  assert.deepEqual(ready.map((r) => r.index), [0, 1]);
  assert.equal(workers[0].opts.warmup, false);
  client.dispose();
  assert.ok(workers.every((w) => w.terminated));
});

test("FitClient: 'now' jobs start before queued 'ahead' jobs, and 'ahead' keeps two of three workers free", async () => {
  const { client, workers } = fakeClient({ poolSize: 3 });
  await client.ready;
  assert.equal(client.aheadLimit, 1);
  const order = [];
  const aheads = [1, 2, 3, 4].map((t) => client.prefetch(job(t)).then(() => order.push(`a${t}`)));
  await flush();
  // aheadLimit 1: one ahead job runs, two workers stay free.
  assert.equal(workers.filter((w) => w.busy).length, 1);
  assert.equal(client.queued, 3);
  const now1 = client.render(job(10)).then(() => order.push('n10'));
  await flush();
  const idle = workers.find((w) => w.jobs.length === 1 && w.jobs[0].job.semitones === 10);
  assert.ok(idle, "the 'now' job started at once on a free worker");
  const now2 = client.render(job(11)).then(() => order.push('n11'));
  await flush();
  assert.ok(workers.some((w) => w.jobs.some((m) => m.job.semitones === 11)), "the second 'now' job also started at once");
  assert.equal(client.queued, 3, 'the three remaining ahead jobs wait');
  // A third 'now' job while all three workers are busy queues ahead of the 'ahead' jobs.
  const now3 = client.render(job(12)).then(() => order.push('n12'));
  const aheadWorker = workers.find((w) => w.jobs[0]?.job.semitones === 1);
  aheadWorker.reply();
  await flush();
  assert.equal(aheadWorker.jobs.at(-1).job.semitones, 12, 'the freed worker took the queued now job');
  for (let k = 0; k < 8; k++) {
    for (const w of workers) if (w.busy) w.reply();
    await flush();
  }
  await Promise.all([...aheads, now1, now2, now3]);
  for (const n of ['n10', 'n11', 'n12']) assert.ok(order.indexOf(n) < order.indexOf('a2'), `${n} before a2`);
  client.dispose();
});

test("FitClient: two concurrent 'now' jobs never wait behind 'ahead' work, and 'ahead' waits for running 'now' jobs", async () => {
  // Review repro (p9 case B): pool 3, background 'ahead' jobs queued, then the
  // two 'now' jobs a placement produces, requested together.
  const { client, workers } = fakeClient({ poolSize: 3 });
  await client.ready;
  for (const t of [1, 2, 3]) client.prefetch(job(t));
  await flush();
  assert.equal(workers.filter((w) => w.busy).length, 1, 'one ahead render running');
  const n1 = client.render(job(10));
  const n2 = client.render(job(11));
  await flush();
  const started = (st) => workers.some((w) => w.jobs.some((m) => m.job.semitones === st));
  assert.ok(started(10) && started(11), 'both now jobs started at once');
  assert.equal(client.queued, 2);
  // The ahead render finishes while the now jobs still run: no new ahead job starts yet.
  workers.find((w) => w.jobs[0]?.job.semitones === 1).reply();
  await flush();
  assert.equal(workers.filter((w) => w.busy).length, 2, 'only the two now jobs run');
  assert.equal(client.queued, 2);
  for (const w of workers) if (w.busy) w.reply();
  await Promise.all([n1, n2]);
  await flush();
  assert.equal(workers.filter((w) => w.busy).length, 1, 'ahead work resumes once the now jobs are done');
  client.dispose();
});

test("FitClient: in-flight de-duplication and promotion of a queued 'ahead' job to 'now'", async () => {
  const { client, workers } = fakeClient({ poolSize: 2 });
  await client.ready;
  // Fill the single ahead slot, then queue a second ahead job.
  const a1 = client.prefetch(job(1));
  const a2 = client.prefetch(job(2));
  await flush();
  assert.equal(client._aheadQ.length, 1);
  // Asking for job 2 'now' promotes it: it starts on the free worker, no new task.
  const n2 = client.render(job(2));
  const n2b = client.render(job(2));
  await flush();
  assert.equal(client.stats.promoted, 1);
  assert.equal(client.stats.shared, 2);
  assert.equal(client._aheadQ.length, 0);
  const totalPosted = workers.reduce((a, w) => a + w.jobs.length, 0);
  assert.equal(totalPosted, 2, 'two distinct jobs, two renders');
  for (const w of workers) w.reply();
  const [r1, r2, r2b, r2c] = await Promise.all([a1, a2, n2, n2b]);
  assert.equal(r2, r2b);
  assert.equal(r2, r2c);
  assert.notEqual(r1, r2);
  client.dispose();
});

test('FitClient: cache hits resolve without a worker; has() and clear() follow the cache', async () => {
  const { client, workers } = fakeClient();
  await client.ready;
  const j = job(5);
  assert.equal(client.has(j), false);
  const p = client.render(j);
  await flush();
  const w = workers.find((x) => x.busy);
  w.reply(f32(48, 0.25));
  const first = await p;
  assert.equal(first.length, 48);
  assert.ok(client.has(j));
  assert.ok(client.has({ ...j, samples: j.samples.slice() }), 'keyed by content, not identity');
  const again = await client.render(j);
  assert.equal(again, first);
  assert.equal(client.stats.hits, 1);
  assert.equal(workers.reduce((a, x) => a + x.jobs.length, 0), 1);
  client.clear();
  assert.equal(client.has(j), false);
  client.dispose();
});

test('FitClient: job samples are copied to the worker, never transferred; only wire fields are sent', async () => {
  const { client, workers } = fakeClient();
  await client.ready;
  const j = { ...job(3), onDone: () => {}, id: 'syllable-7' };
  const p = client.render(j);
  await flush();
  const w = workers.find((x) => x.busy);
  const posted = w.posted.find((x) => x.msg.job);
  assert.equal(posted.transfer, undefined);
  assert.deepEqual(Object.keys(posted.msg.job).sort(), ['bodyOut', 'engineConfig', 'formantPreserve', 'leadIn', 'quality', 'sampleRate', 'samples', 'semitones']);
  w.reply();
  await p;
  assert.equal(j.samples.length, 64, 'caller still owns its samples');
  client.dispose();
});

test('FitClient: a worker error rejects that job only; the pool keeps going', async () => {
  const { client, workers } = fakeClient();
  await client.ready;
  const bad = client.render(job(1));
  const good = client.render(job(2));
  await flush();
  workers[0].fail('renderFit: bad sampleRate 0');
  workers[1].reply();
  await assert.rejects(bad, /bad sampleRate/);
  assert.equal((await good).length, 8);
  assert.equal(client.stats.errors, 1);
  // A failed job is not cached and can be retried.
  const retry = client.render(job(1));
  await flush();
  workers.find((w) => w.busy).reply();
  assert.equal((await retry).length, 8);
  client.dispose();
});

test('FitClient: a crashed worker rejects its job and the rest of the pool takes over; no workers left rejects everything', async () => {
  const { client, workers } = fakeClient({ poolSize: 3 });
  await client.ready;
  const a = client.render(job(1));
  const b = client.render(job(2));
  const c = client.render(job(3));
  const d = client.render(job(4));
  await flush();
  workers[0].crash('out of memory');
  await assert.rejects(a, /out of memory/);
  assert.equal(client.aheadLimit, 1, 'two workers left, one kept free for now');
  workers[1].reply();
  await flush();
  assert.equal((await b).length, 8);
  assert.equal(workers[1].jobs.at(-1).job.semitones, 4, 'the queued job moved to a surviving worker');
  const e = client.render(job(5)); // queued: both survivors are busy
  workers[1].crash();
  workers[2].crash();
  await assert.rejects(c, /worker died/);
  await assert.rejects(d, /worker died/);
  await assert.rejects(e, /no fit worker/, 'queued work fails once no worker is left');
  await assert.rejects(client.render(job(9)), /no fit worker/);
});

test('FitClient: a worker that fails to load reports it through ready and the others still render', async () => {
  const { client, workers } = fakeClient({ poolSize: 2 }, (i) => (i === 0 ? { readyError: 'wasm compile failed' } : {}));
  const ready = await client.ready;
  assert.equal(ready[0].error, 'wasm compile failed');
  assert.ok(ready[1].info);
  const p = client.render(job(1));
  await flush();
  assert.equal(workers[0].jobs.length, 0);
  workers[1].reply();
  assert.equal((await p).length, 8);
  client.dispose();
});

test('FitClient: a job posted to a worker that then fails to load is re-queued on a healthy worker, not rejected', async () => {
  // Review repro (p9 case A): app.js renders without awaiting client.ready.
  const { client, workers } = fakeClient({ poolSize: 2 }, (i) => (i === 0 ? { readyError: 'wasm compile failed', readyDelay: 20 } : { readyDelay: 5 }));
  const p = client.render(job(1));
  const q = client.render(job(2));
  await flush();
  assert.equal(workers[0].jobs.length, 1, 'job 1 went to worker 0 before it was ready');
  await new Promise((r) => setTimeout(r, 10));
  workers[1].reply();
  assert.equal((await q).length, 8);
  await new Promise((r) => setTimeout(r, 20)); // worker 0 reports its load error
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[1].jobs.at(-1).job.semitones, 1, 'job 1 moved to worker 1');
  workers[1].reply();
  assert.equal((await p).length, 8);
  assert.equal(client.stats.requeued, 1);
  assert.equal(client.stats.errors, 0);
  const ready = await client.ready;
  assert.equal(ready[0].error, 'wasm compile failed');
  client.dispose();
});

test('FitClient: a re-queued job is rejected once no worker is left', async () => {
  const { client, workers } = fakeClient({ poolSize: 2 }, () => ({ readyError: 'wasm compile failed', readyDelay: 5 }));
  const p = client.render(job(1));
  await flush();
  assert.equal(workers.reduce((a, w) => a + w.jobs.length, 0), 1);
  await assert.rejects(p, /no fit worker could start: wasm compile failed/);
  await assert.rejects(client.render(job(2)), /no fit worker/);
  client.dispose();
});

test('FitClient: the cache is byte-capped (LRU across renders)', async () => {
  const { client, workers } = fakeClient({ maxCacheBytes: 3 * 8 * 4 });
  await client.ready;
  for (let t = 1; t <= 4; t++) {
    const p = client.render(job(t));
    await flush();
    workers.find((w) => w.busy).reply(f32(8, t));
    await p;
  }
  assert.equal(client.cache.size, 3);
  assert.equal(client.has(job(1)), false);
  assert.ok(client.has(job(4)));
  assert.equal(client.cache.evictions, 1);
  client.dispose();
});

test('FitClient: workerStats goes around the job queue; onRender reports timing', async () => {
  const seen = [];
  const { client, workers } = fakeClient({ onRender: (info) => seen.push(info) });
  await client.ready;
  const p = client.render(job(1));
  const stats = await client.workerStats();
  assert.equal(stats.length, 2);
  assert.ok(stats.every((s) => s.counters));
  await flush();
  workers.find((w) => w.busy).reply();
  await p;
  assert.equal(seen.length, 1);
  assert.equal(seen[0].key, fitJobKey(job(1)));
  assert.equal(seen[0].ms, 1.5);
  assert.equal(seen[0].priority, 'now');
  assert.ok(seen[0].totalMs >= seen[0].waitMs);
  client.dispose();
});

test('FitClient end to end with in-process workers running renderFit', async () => {
  const wasm = fs.readFileSync(fileURLToPath(new URL('../../vendor/rubberband-wasm/rubberband.wasm', import.meta.url)));
  const rb = await loadRubberBand(wasm);
  const silent = console.log;
  console.log = () => {};
  try {
    const client = new FitClient({
      poolSize: 2,
      workerFactory: () => {
        const w = {
          postMessage(msg) {
            setTimeout(() => {
              try {
                const samples = renderFit(rb, msg.job);
                w.onmessage({ data: { id: msg.id, samples, ms: 0 } });
              } catch (err) {
                w.onmessage({ data: { id: msg.id, error: err.message } });
              }
            }, 0);
          },
          terminate() {},
        };
        setTimeout(() => w.onmessage({ data: { type: 'ready', info: {} } }), 0);
        return w;
      },
    });
    await client.ready;
    const sr = 44100;
    const x = new Float32Array(sr * 0.2);
    for (let i = 0; i < x.length; i++) x[i] = 0.2 * Math.sin((2 * Math.PI * 220 * i) / sr);
    const jobs = [-5, 0, 4].map((st) => ({ samples: x, sampleRate: sr, leadIn: 1000, bodyOut: 12000 + st, semitones: st, quality: 'export' }));
    const outs = await Promise.all(jobs.map((j, i) => client.render(j, { priority: i === 1 ? 'ahead' : 'now' })));
    outs.forEach((y, i) => assert.equal(y.length, 1000 + jobs[i].bodyOut));
    await assert.rejects(client.render({ ...jobs[0], sampleRate: 0 }), /bad sampleRate/);
    client.dispose();
  } finally {
    console.log = silent;
    rb.dispose();
  }
});
