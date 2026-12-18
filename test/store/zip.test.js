import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

import { crc32, decodeCp437, listZip, readZip, readZipSync, writeZip } from '../../src/store/zip.js';

const PY_ENV = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
const HAVE_PYTHON = spawnSync('python', ['-c', 'import zipfile, zlib'], { stdio: 'ignore', env: PY_ENV }).status === 0;
const HAVE_POWERSHELL = process.platform === 'win32'
  && spawnSync('powershell', ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }).status === 0;

const enc = new TextEncoder();
const DATE = new Date(2026, 11, 17, 13, 45, 30);

function rngBytes(n, seed = 1) {
  const out = new Uint8Array(n);
  let s = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    out[i] = s & 0xff;
  }
  return out;
}
function crcRef(u8) {
  let c = 0xffffffff;
  for (const b of u8) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
function walk(dir) {
  const out = {};
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) Object.assign(out, walk(p));
    else out[p] = readFileSync(p);
  }
  return out;
}
function tree(dir) {
  const files = walk(dir);
  return Object.fromEntries(Object.entries(files).map(([p, b]) => [relative(dir, p).split(sep).join('/'), new Uint8Array(b)]));
}
const sample = () => [
  { name: 'project.json', data: '{"version": 1, "events": []}\n' },
  { name: 'clip_c1.json', data: enc.encode('{"id":"c1"}') },
  { name: 'audio/hyrule_castle.flac', data: rngBytes(300000, 3) },
  { name: 'empty.txt', data: new Uint8Array(0) },
  { name: 'Ünïcödé — 日本語 ♪.json', data: enc.encode('{"ok":true}') },
];

// --- CRC-32 ----------------------------------------------------------------------

test('crc32 matches the standard check values and a bytewise reference', () => {
  assert.equal(crc32(new Uint8Array(0)), 0);
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926);
  assert.equal(crc32(enc.encode('The quick brown fox jumps over the lazy dog')), 0x414fa339);
  for (let n = 0; n < 70; n++) {
    const b = rngBytes(n, n + 1);
    assert.equal(crc32(b), crcRef(b), `length ${n}`);
  }
  const big = rngBytes(100003, 9);
  assert.equal(crc32(big), crcRef(big));
  assert.equal(crc32(big.subarray(5000), crc32(big.subarray(0, 5000))), crc32(big), 'incremental');
  assert.equal(crc32(big.subarray(1, 9)), crcRef(big.subarray(1, 9)), 'unaligned view');
});

// --- writer ----------------------------------------------------------------------

test('an empty archive is a bare 22-byte end record', async () => {
  const z = writeZip([]);
  assert.equal(z.length, 22);
  assert.equal(new DataView(z.buffer).getUint32(0, true), 0x06054b50);
  assert.deepEqual(await readZip(z), []);
});

test('writer layout: local header, central directory and EOCD fields', () => {
  const data = enc.encode('hello');
  const z = writeZip([{ name: 'a/b.txt', data }], { date: DATE });
  const dv = new DataView(z.buffer);
  // Local header
  assert.equal(dv.getUint32(0, true), 0x04034b50);
  assert.equal(dv.getUint16(4, true), 20);
  assert.equal(dv.getUint16(6, true), 0x0800, 'UTF-8 name flag, nothing else');
  assert.equal(dv.getUint16(8, true), 0, 'stored');
  const time = dv.getUint16(10, true);
  const day = dv.getUint16(12, true);
  assert.equal(time, (13 << 11) | (45 << 5) | 15);
  assert.equal(day, ((2026 - 1980) << 9) | (12 << 5) | 17);
  assert.equal(dv.getUint32(14, true), crc32(data));
  assert.equal(dv.getUint32(18, true), 5);
  assert.equal(dv.getUint32(22, true), 5);
  assert.equal(dv.getUint16(26, true), 7);
  assert.equal(dv.getUint16(28, true), 0);
  assert.equal(new TextDecoder().decode(z.subarray(30, 37)), 'a/b.txt');
  assert.equal(new TextDecoder().decode(z.subarray(37, 42)), 'hello');
  // Central directory
  const cd = 42;
  assert.equal(dv.getUint32(cd, true), 0x02014b50);
  assert.equal(dv.getUint16(cd + 8, true), 0x0800);
  assert.equal(dv.getUint32(cd + 16, true), crc32(data));
  assert.equal(dv.getUint32(cd + 42, true), 0, 'local header offset');
  // EOCD
  const eocd = cd + 46 + 7;
  assert.equal(z.length, eocd + 22);
  assert.equal(dv.getUint32(eocd, true), 0x06054b50);
  assert.equal(dv.getUint16(eocd + 8, true), 1);
  assert.equal(dv.getUint16(eocd + 10, true), 1);
  assert.equal(dv.getUint32(eocd + 12, true), 46 + 7);
  assert.equal(dv.getUint32(eocd + 16, true), cd);
});

test('round trip through readZip and readZipSync, with every data type accepted', async () => {
  const files = [
    ...sample(),
    { name: 'buffer.bin', data: rngBytes(1000, 5).buffer },
    { name: 'floats.f32', data: new Float32Array([1, -2, 3.5]) },
  ];
  const z = writeZip(files, { date: DATE });
  const expect = files.map((f) => ({
    name: f.name,
    data: typeof f.data === 'string' ? enc.encode(f.data)
      : f.data instanceof ArrayBuffer ? new Uint8Array(f.data)
        : new Uint8Array(f.data.buffer, f.data.byteOffset, f.data.byteLength),
  }));
  assert.deepEqual(await readZip(z), expect);
  assert.deepEqual(readZipSync(z), expect);
  assert.deepEqual(await readZip(z.buffer), expect, 'ArrayBuffer input');
  const out = await readZip(z);
  assert.notEqual(out[2].data.buffer, z.buffer, 'data is a copy, not a view into the archive');
});

test('names: backslashes become slashes, directories are listed but not returned', async () => {
  const z = writeZip([{ name: 'audio\\clip1.wav', data: Uint8Array.of(1, 2) }, { name: 'stems/', data: new Uint8Array(0) }]);
  const listed = listZip(z);
  assert.deepEqual(listed.map((e) => [e.name, e.dir]), [['audio/clip1.wav', false], ['stems/', true]]);
  assert.deepEqual((await readZip(z)).map((e) => e.name), ['audio/clip1.wav']);
  assert.throws(() => writeZip([{ name: '', data: new Uint8Array(1) }]), /empty entry name/);
  assert.throws(() => writeZip([{ name: 'x', data: 42 }]), /data must be/);
  assert.throws(() => writeZip('nope'), /array/);
});

test('a name ending in "/" is a directory: with data it throws instead of losing the data on read', async () => {
  for (const [name, data] of [['a/', 'x'], ['a/', Uint8Array.of(0)], ['clips\\', 'x'], ['deep/dir/', new ArrayBuffer(3)]]) {
    assert.throws(() => writeZip([{ name, data }, { name: 'b.txt', data: 'y' }]), /ends in "\/".*directory.*bytes? of data/, name);
  }
  // Empty data (any accepted type, or none) is a directory entry, and the round trip loses nothing.
  for (const data of [new Uint8Array(0), '', undefined, null, new ArrayBuffer(0)]) {
    const z = writeZip([{ name: 'a/', data }, { name: 'a/b.txt', data: 'y' }]);
    assert.deepEqual(listZip(z).map((e) => [e.name, e.dir, e.size]), [['a/', true, 0], ['a/b.txt', false, 1]]);
    assert.deepEqual((await readZip(z)).map((e) => e.name), ['a/b.txt']);
    assert.deepEqual(readZipSync(z).map((e) => e.name), ['a/b.txt']);
  }
});

test('readZip returns a Promise of [{ name, data }] (DecompressionStream is async); readZipSync returns the array', async () => {
  const z = writeZip([{ name: 'project.json', data: '{"version":1}' }]);
  const pending = readZip(z);
  assert.ok(pending instanceof Promise);
  const files = await pending;
  assert.ok(Array.isArray(files));
  assert.equal(new TextDecoder().decode(files[0].data), '{"version":1}');
  const sync = readZipSync(z);
  assert.ok(Array.isArray(sync));
  assert.deepEqual(sync, files);
});

test('dates before 1980 or invalid fall back to 1980-01-01 00:00', () => {
  for (const date of [new Date(1975, 0, 1), new Date(NaN)]) {
    const dv = new DataView(writeZip([{ name: 'a', data: new Uint8Array(1) }], { date }).buffer);
    assert.equal(dv.getUint16(10, true), 0);
    assert.equal(dv.getUint16(12, true), (1 << 5) | 1);
  }
  const perEntry = new DataView(writeZip([{ name: 'a', data: new Uint8Array(1), mtime: new Date(2000, 1, 3, 4, 5, 6) }]).buffer);
  assert.equal(perEntry.getUint16(12, true), (20 << 9) | (2 << 5) | 3);
  assert.equal(perEntry.getUint16(10, true), (4 << 11) | (5 << 5) | 3);
});

// --- reader robustness -------------------------------------------------------------

test('reader rejects corruption: CRC mismatch, truncation, non-zip, bad method, encryption', async () => {
  const z = writeZip([{ name: 'a.bin', data: rngBytes(100, 2) }]);
  const bad = z.slice();
  bad[30 + 5 + 10] ^= 0xff;
  await assert.rejects(readZip(bad), /CRC mismatch in a\.bin/);
  assert.throws(() => readZipSync(bad), /CRC mismatch/);
  await assert.rejects(readZip(z.subarray(0, z.length - 5)), /end-of-central-directory/);
  await assert.rejects(readZip(enc.encode('definitely not a zip file at all, no')), /end-of-central-directory/);
  await assert.rejects(readZip(new Uint8Array(3)), /too short/);
  const method = z.slice();
  new DataView(method.buffer).setUint16(30 + 5 + 100 + 10, 12, true); // central method → bzip2
  await assert.rejects(readZip(method), /compression method 12/);
  const crypt = z.slice();
  new DataView(crypt.buffer).setUint16(30 + 5 + 100 + 8, 0x0801, true);
  await assert.rejects(readZip(crypt), /encrypted/);
  const off = z.slice();
  new DataView(off.buffer).setUint32(30 + 5 + 100 + 42, 7, true); // local header offset → garbage
  await assert.rejects(readZip(off), /bad local header/);
});

test('reader finds the directory behind an archive comment that contains a fake EOCD signature', async () => {
  const z = writeZip([{ name: 'x.txt', data: enc.encode('x') }]);
  const comment = cat(enc.encode('note '), Uint8Array.of(0x50, 0x4b, 0x05, 0x06), new Uint8Array(30), enc.encode(' end'));
  const withComment = cat(z, comment);
  new DataView(withComment.buffer).setUint16(z.length - 2, comment.length, true);
  const out = await readZip(withComment);
  assert.deepEqual(out.map((e) => e.name), ['x.txt']);
});

test('legacy names: CP437 without the UTF-8 flag, and the Info-ZIP Unicode path extra field', async () => {
  assert.equal(decodeCp437(Uint8Array.of(0x41, 0x80, 0x81, 0xe1, 0xff)), 'AÇüß\u00a0');
  const raw = Uint8Array.of(0x84, 0x94); // "äö" in CP437
  assert.deepEqual((await readZip(manualZip(raw, enc.encode('1')))).map((e) => e.name), ['äö']);
  // An archiver that wrote a legacy name plus a 0x7075 extra: the extra wins when its CRC matches the raw name.
  const uni = enc.encode('日本.json');
  const extra = cat(Uint8Array.of(0x75, 0x70), u16(5 + uni.length), Uint8Array.of(1), u32(crc32(raw)), uni);
  assert.deepEqual((await readZip(manualZip(raw, enc.encode('1'), extra))).map((e) => e.name), ['日本.json']);
  const stale = cat(Uint8Array.of(0x75, 0x70), u16(5 + uni.length), Uint8Array.of(1), u32(crc32(raw) ^ 1), uni);
  assert.deepEqual((await readZip(manualZip(raw, enc.encode('1'), stale))).map((e) => e.name), ['äö'], 'stale extra ignored');
});

function u16(v) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, true); return b; }
function u32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); return b; }
/** One stored entry, no UTF-8 flag, with an optional central-directory extra field. */
function manualZip(rawName, data, centralExtra = new Uint8Array(0)) {
  const crc = crc32(data);
  const local = cat(u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0x21), u32(crc), u32(data.length), u32(data.length),
    u16(rawName.length), u16(0), rawName, data);
  const central = cat(u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0x21), u32(crc), u32(data.length),
    u32(data.length), u16(rawName.length), u16(centralExtra.length), u16(0), u16(0), u16(0), u32(0), u32(0), rawName, centralExtra);
  const eocd = cat(u32(0x06054b50), u16(0), u16(0), u16(1), u16(1), u32(central.length), u32(local.length), u16(0));
  return cat(local, central, eocd);
}

test('deflate without DecompressionStream fails with a clear message', { skip: !HAVE_PYTHON && 'python not on PATH' }, async () => {
  const z = pythonZip('import zipfile,io,sys\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w",zipfile.ZIP_DEFLATED) as z: z.writestr("a.txt","a"*1000)\nsys.stdout.buffer.write(b.getvalue())');
  const saved = globalThis.DecompressionStream;
  try {
    globalThis.DecompressionStream = undefined;
    await assert.rejects(readZip(z), /no DecompressionStream/);
  } finally {
    globalThis.DecompressionStream = saved;
  }
  assert.throws(() => readZipSync(z), /compressed \(method 8\); use readZip/);
  assert.deepEqual(await readZip(z), [{ name: 'a.txt', data: enc.encode('a'.repeat(1000)) }]);
});

function cat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function pythonZip(script) {
  return new Uint8Array(execFileSync('python', ['-c', script], { env: PY_ENV, maxBuffer: 1 << 28 }));
}

// --- interop -------------------------------------------------------------------------

test('interop: python zipfile lists, tests and extracts what writeZip produces', { skip: !HAVE_PYTHON && 'python not on PATH' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'rm-zip-'));
  try {
    const files = sample();
    const zipPath = join(dir, 'ours.zip');
    writeFileSync(zipPath, writeZip(files, { date: DATE }));
    const listing = execFileSync('python', ['-m', 'zipfile', '-l', zipPath], { env: PY_ENV }).toString('utf8');
    for (const f of files) assert.ok(listing.includes(f.name), `python -l is missing ${f.name}:\n${listing}`);
    assert.ok(listing.includes('2026-12-17 13:45:30'), 'DOS timestamp read back');
    const testOut = execFileSync('python', ['-m', 'zipfile', '-t', zipPath], { env: PY_ENV }).toString('utf8');
    assert.match(testOut, /Done testing/);
    const outDir = join(dir, 'py');
    execFileSync('python', ['-m', 'zipfile', '-e', zipPath, outDir], { env: PY_ENV });
    const got = tree(outDir);
    for (const f of files) {
      const want = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
      assert.deepEqual(got[f.name], want, f.name);
    }
    assert.equal(Object.keys(got).length, files.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interop: python-made deflate zips read back byte-exact (normal, streamed with data descriptors, zip64 extras)', {
  skip: !HAVE_PYTHON && 'python not on PATH',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rm-zip-'));
  try {
    const src = join(dir, 'src');
    mkdirSync(join(src, 'audio'), { recursive: true });
    const files = {
      'song.json': enc.encode(JSON.stringify({ beats: Array.from({ length: 5000 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 })) })),
      'audio/noise.bin': rngBytes(1 << 20, 11),
      'audio/tone.raw': Uint8Array.from({ length: 1 << 21 }, (_, i) => (Math.sin(i / 7) * 120 + 128) & 0xff),
      'empty.txt': new Uint8Array(0),
      'Ünïcödé — 日本語 ♪.json': enc.encode('{"ok":true}'),
    };
    for (const [name, data] of Object.entries(files)) writeFileSync(join(src, ...name.split('/')), data);
    const script = [
      'import os, sys, zipfile',
      'src, mode = sys.argv[1], sys.argv[2]',
      'names = []',
      'for root, _, fs in os.walk(src):',
      '    for f in fs:',
      '        p = os.path.join(root, f); names.append((p, os.path.relpath(p, src).replace(os.sep, "/")))',
      'class Unseekable:',
      '    def __init__(s, f): s.f = f',
      '    def write(s, b): return s.f.write(b)',
      '    def flush(s): s.f.flush()',
      'out = sys.stdout.buffer if mode == "stream" else open(sys.argv[3], "wb")',
      'target = Unseekable(out) if mode == "stream" else out',
      'with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:',
      '    for p, n in sorted(names):',
      '        if n == "audio/noise.bin":',
      '            z.write(p, n, compress_type=zipfile.ZIP_STORED)',
      '        elif mode == "zip64" and n == "song.json":',
      '            with open(p, "rb") as fh, z.open(n, "w", force_zip64=True) as w: w.write(fh.read())',
      '        else:',
      '            z.write(p, n)',
    ].join('\n');
    const variants = {};
    for (const mode of ['normal', 'zip64']) {
      const zp = join(dir, `${mode}.zip`);
      execFileSync('python', ['-c', script, src, mode, zp], { env: PY_ENV });
      variants[mode] = new Uint8Array(readFileSync(zp));
    }
    variants.stream = new Uint8Array(execFileSync('python', ['-c', script, src, 'stream'], { env: PY_ENV, maxBuffer: 1 << 28 }));

    for (const [mode, z] of Object.entries(variants)) {
      const listed = listZip(z);
      const methods = Object.fromEntries(listed.map((e) => [e.name, e.method]));
      assert.equal(methods['audio/tone.raw'], 8, `${mode}: deflated`);
      assert.equal(methods['audio/noise.bin'], 0, `${mode}: stored`);
      if (mode === 'stream') assert.ok(listed.every((e) => e.flags & 0x08), 'streamed entries carry data descriptors');
      const got = Object.fromEntries((await readZip(z)).map((e) => [e.name, e.data]));
      assert.deepEqual(Object.keys(got).sort(), Object.keys(files).sort(), mode);
      for (const [name, data] of Object.entries(files)) assert.deepEqual(got[name], data, `${mode}: ${name}`);
    }
    // The zip64 variant really has a zip64 extra in a local header.
    const z64 = variants.zip64;
    const song = listZip(z64).find((e) => e.name === 'song.json');
    const localExtraLen = new DataView(z64.buffer, z64.byteOffset).getUint16(song.localOffset + 28, true);
    assert.ok(localExtraLen >= 20, `zip64 extra in the local header (extra length ${localExtraLen})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interop: Windows PowerShell Expand-Archive extracts ours; Compress-Archive output reads back', {
  skip: !HAVE_POWERSHELL && 'Windows PowerShell not available',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rm-zip-'));
  try {
    const files = sample();
    const zipPath = join(dir, 'ours.zip');
    const outDir = join(dir, 'ps');
    writeFileSync(zipPath, writeZip(files, { date: DATE }));
    const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { stdio: 'pipe' });
    ps(`Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${outDir}' -Force`);
    const got = tree(outDir);
    for (const f of files) {
      const want = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
      assert.deepEqual(got[f.name], want, f.name);
    }
    // And the other way: .NET's deflate through our reader.
    const back = join(dir, 'theirs.zip');
    ps(`Compress-Archive -Path '${outDir}\\*' -DestinationPath '${back}' -CompressionLevel Optimal -Force`);
    const theirs = Object.fromEntries((await readZip(new Uint8Array(readFileSync(back)))).map((e) => [e.name.replace(/\\/g, '/'), e.data]));
    for (const f of files) {
      const want = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
      assert.deepEqual(theirs[f.name], want, `Compress-Archive: ${f.name}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('performance: writing and reading a 40 MB project zip', async (t) => {
  const files = [{ name: 'song.flac', data: rngBytes(40 << 20, 4) }, ...sample()];
  const t0 = performance.now();
  const z = writeZip(files);
  const t1 = performance.now();
  const back = await readZip(z);
  const t2 = performance.now();
  const c0 = performance.now();
  crc32(files[0].data);
  const c1 = performance.now();
  t.diagnostic(`writeZip ${(t1 - t0).toFixed(1)} ms, readZip ${(t2 - t1).toFixed(1)} ms, crc32 of 40 MiB ${(c1 - c0).toFixed(1)} ms (${(40 / ((c1 - c0) / 1000)).toFixed(0)} MiB/s)`);
  assert.equal(back[0].data.length, 40 << 20);
  assert.ok(t2 - t0 < 2000);
});
