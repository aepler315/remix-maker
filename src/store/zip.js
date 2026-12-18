// Zip archives for project export/import (pure JS, browser and Node).
//
// The writer uses the store method only: project folders are mostly audio
// that deflate cannot shrink, and stored entries make export a single copy.
// The reader also takes deflate (method 8), the default of every common zip
// tool, through DecompressionStream('deflate-raw') (Chrome 103+, Node 21.2+).
// That API is stream-based, so readZip is async; readZipSync covers the
// store-only archives writeZip produces. Zip64 is read but never written;
// neither side handles encryption or multi-disk archives.

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const VERSION = 20; // 2.0: what Python and .NET write for these features

// --- CRC-32 (IEEE 802.3, reflected 0xEDB88320), slicing-by-8 -------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256 * 8);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  for (let i = 0; i < 256; i++) {
    for (let s = 1; s < 8; s++) {
      const prev = t[(s - 1) * 256 + i];
      t[s * 256 + i] = (prev >>> 8) ^ t[prev & 0xff];
    }
  }
  return t;
})();

/**
 * CRC-32 of bytes, optionally continuing from a previous value.
 * @param {Uint8Array} u8
 * @param {number} [crc=0]
 * @returns {number} unsigned 32-bit
 */
export function crc32(u8, crc = 0) {
  const T = CRC_TABLE;
  let c = ~crc;
  const n = u8.length;
  let i = 0;
  // Eight bytes per step through eight tables: ~4–6× the byte-wise loop,
  // which matters when a project carries a 20–40 MB song file.
  for (const end8 = n - (n & 7); i < end8; i += 8) {
    c ^= u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16) | (u8[i + 3] << 24);
    const hi = u8[i + 4] | (u8[i + 5] << 8) | (u8[i + 6] << 16) | (u8[i + 7] << 24);
    c = T[1792 + (c & 0xff)] ^ T[1536 + ((c >>> 8) & 0xff)] ^ T[1280 + ((c >>> 16) & 0xff)] ^ T[1024 + (c >>> 24)]
      ^ T[768 + (hi & 0xff)] ^ T[512 + ((hi >>> 8) & 0xff)] ^ T[256 + ((hi >>> 16) & 0xff)] ^ T[hi >>> 24];
  }
  for (; i < n; i++) c = T[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

// --- Writer -----------------------------------------------------------------

/**
 * Build a zip archive (store method, CRC-32, UTF-8 names).
 *
 * Names are written as given except that backslashes become `/` (the zip
 * separator). A name ending in `/` is a directory entry and must have no
 * data: every reader (this one, Python's is_dir, Windows Explorer) treats a
 * trailing slash as a directory and drops its bytes, so writing data there
 * would lose it silently on the way back. It throws instead.
 *
 * @param {Array<{ name: string, data: Uint8Array|ArrayBuffer|ArrayBufferView|string, mtime?: Date|number }>} files
 *   A string is written as UTF-8.
 * @param {{ date?: Date|number }} [opts] timestamp for entries without mtime (default: now)
 * @returns {Uint8Array}
 */
export function writeZip(files, { date = new Date() } = {}) {
  if (!Array.isArray(files)) throw new TypeError('writeZip: expected an array of { name, data }');
  if (files.length > 0xffff) throw new Error('writeZip: more than 65535 entries needs zip64, which is not supported');
  const enc = new TextEncoder();
  const prepared = files.map((f) => {
    const name = String(f.name).replace(/\\/g, '/');
    if (!name) throw new Error('writeZip: empty entry name');
    const nameBytes = enc.encode(name);
    if (nameBytes.length > 0xffff) throw new Error(`writeZip: name too long: ${name.slice(0, 40)}…`);
    const data = toBytes(f.data ?? new Uint8Array(0), enc);
    if (data.length >= 0xffffffff) throw new Error(`writeZip: ${name} is 4 GiB or larger (zip64 not supported)`);
    const dir = name.endsWith('/');
    if (dir && data.length) throw new Error(`writeZip: "${name}" ends in "/", which names a directory, but has ${data.length} byte${data.length === 1 ? '' : 's'} of data`);
    const { time, day } = dosDateTime(f.mtime ?? date);
    return { name, nameBytes, data, crc: crc32(data), time, day, dir };
  });

  let localBytes = 0;
  let centralBytes = 0;
  for (const p of prepared) {
    localBytes += 30 + p.nameBytes.length + p.data.length;
    centralBytes += 46 + p.nameBytes.length;
  }
  if (localBytes + centralBytes > 0xffffffff) throw new Error('writeZip: archive exceeds 4 GiB (zip64 not supported)');
  const out = new Uint8Array(localBytes + centralBytes + 22);
  const dv = new DataView(out.buffer);

  let o = 0;
  const offsets = new Array(prepared.length);
  prepared.forEach((p, i) => {
    offsets[i] = o;
    dv.setUint32(o, SIG_LOCAL, true);
    dv.setUint16(o + 4, VERSION, true);
    dv.setUint16(o + 6, FLAG_UTF8, true);
    dv.setUint16(o + 8, METHOD_STORE, true);
    dv.setUint16(o + 10, p.time, true);
    dv.setUint16(o + 12, p.day, true);
    dv.setUint32(o + 14, p.crc, true);
    dv.setUint32(o + 18, p.data.length, true);
    dv.setUint32(o + 22, p.data.length, true);
    dv.setUint16(o + 26, p.nameBytes.length, true);
    dv.setUint16(o + 28, 0, true);
    out.set(p.nameBytes, o + 30);
    o += 30 + p.nameBytes.length;
    out.set(p.data, o);
    o += p.data.length;
  });

  const cdStart = o;
  prepared.forEach((p, i) => {
    dv.setUint32(o, SIG_CENTRAL, true);
    dv.setUint16(o + 4, VERSION, true); // made by: MS-DOS host, 2.0
    dv.setUint16(o + 6, VERSION, true);
    dv.setUint16(o + 8, FLAG_UTF8, true);
    dv.setUint16(o + 10, METHOD_STORE, true);
    dv.setUint16(o + 12, p.time, true);
    dv.setUint16(o + 14, p.day, true);
    dv.setUint32(o + 16, p.crc, true);
    dv.setUint32(o + 20, p.data.length, true);
    dv.setUint32(o + 24, p.data.length, true);
    dv.setUint16(o + 28, p.nameBytes.length, true);
    // extra length, comment length, disk number, internal attributes: 0
    dv.setUint32(o + 38, p.dir ? 0x10 : 0, true); // MS-DOS directory attribute
    dv.setUint32(o + 42, offsets[i], true);
    out.set(p.nameBytes, o + 46);
    o += 46 + p.nameBytes.length;
  });

  dv.setUint32(o, SIG_EOCD, true);
  dv.setUint16(o + 8, prepared.length, true);
  dv.setUint16(o + 10, prepared.length, true);
  dv.setUint32(o + 12, o - cdStart, true);
  dv.setUint32(o + 16, cdStart, true);
  return out;
}

/** MS-DOS local date/time; years outside 1980–2107 are clamped. */
function dosDateTime(d) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return { time: 0, day: (1 << 5) | 1 };
  let y = dt.getFullYear();
  if (y < 1980) return { time: 0, day: (1 << 5) | 1 }; // 1980-01-01 00:00
  if (y > 2107) y = 2107;
  return {
    time: (dt.getHours() << 11) | (dt.getMinutes() << 5) | (dt.getSeconds() >> 1),
    day: ((y - 1980) << 9) | ((dt.getMonth() + 1) << 5) | dt.getDate(),
  };
}

function toBytes(data, enc) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return enc.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError('writeZip: data must be a Uint8Array, ArrayBuffer, typed array or string');
}

// --- Reader -----------------------------------------------------------------

/**
 * List the entries of a zip from its central directory, without
 * decompressing anything.
 *
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {Array<{ name: string, method: number, size: number, compressedSize: number, crc: number,
 *                   localOffset: number, dataOffset: number, dir: boolean, flags: number }>}
 */
export function listZip(bytes) {
  const u8 = toU8(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const { count, cdOff } = findDirectory(u8, dv);
  const entries = [];
  const utf8 = new TextDecoder('utf-8');
  let o = cdOff;
  for (let n = 0; n < count; n++) {
    if (o + 46 > u8.length || dv.getUint32(o, true) !== SIG_CENTRAL) throw new Error(`readZip: bad central directory entry ${n}`);
    const flags = dv.getUint16(o + 8, true);
    const method = dv.getUint16(o + 10, true);
    const crc = dv.getUint32(o + 16, true);
    let compressedSize = dv.getUint32(o + 20, true);
    let size = dv.getUint32(o + 24, true);
    const nameLen = dv.getUint16(o + 28, true);
    const extraLen = dv.getUint16(o + 30, true);
    const commentLen = dv.getUint16(o + 32, true);
    const extAttr = dv.getUint32(o + 38, true);
    let localOff = dv.getUint32(o + 42, true);
    const nameStart = o + 46;
    const extraStart = nameStart + nameLen;
    const next = extraStart + extraLen + commentLen;
    if (next > u8.length) throw new Error(`readZip: central directory entry ${n} runs past the end of the file`);
    const rawName = u8.subarray(nameStart, extraStart);
    let name = flags & FLAG_UTF8 ? utf8.decode(rawName) : decodeCp437(rawName);

    // Extra fields: zip64 sizes/offset, and Info-ZIP's Unicode path for
    // archivers that wrote a legacy-codepage name.
    for (let e = extraStart; e + 4 <= extraStart + extraLen;) {
      const id = dv.getUint16(e, true);
      const len = dv.getUint16(e + 2, true);
      const body = e + 4;
      if (body + len > extraStart + extraLen) break;
      if (id === 0x0001) {
        let p = body;
        if (size === 0xffffffff && p + 8 <= body + len) { size = readU64(dv, p); p += 8; }
        if (compressedSize === 0xffffffff && p + 8 <= body + len) { compressedSize = readU64(dv, p); p += 8; }
        if (localOff === 0xffffffff && p + 8 <= body + len) { localOff = readU64(dv, p); p += 8; }
      } else if (id === 0x7075 && len >= 5 && u8[body] === 1 && !(flags & FLAG_UTF8)) {
        if (dv.getUint32(body + 1, true) === crc32(rawName)) name = utf8.decode(u8.subarray(body + 5, body + len));
      }
      e = body + len;
    }

    if (localOff + 30 > u8.length || dv.getUint32(localOff, true) !== SIG_LOCAL) {
      throw new Error(`readZip: bad local header for ${name}`);
    }
    // The local extra field often differs from the central one (timestamps,
    // alignment padding), so the data offset must come from the local header.
    const dataOffset = localOff + 30 + dv.getUint16(localOff + 26, true) + dv.getUint16(localOff + 28, true);
    if (dataOffset + compressedSize > u8.length) throw new Error(`readZip: data for ${name} runs past the end of the file`);
    const dir = name.endsWith('/') || ((extAttr & 0x10) !== 0 && size === 0);
    entries.push({ name, method, size, compressedSize, crc, localOffset: localOff, dataOffset, dir, flags });
    o = next;
  }
  return entries;
}

/**
 * Read every file in a zip. Directory entries are skipped. Each `data` is a
 * fresh copy (safe to transfer or keep without pinning the archive), and its
 * CRC-32 is verified.
 *
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {Promise<Array<{ name: string, data: Uint8Array }>>}
 */
export async function readZip(bytes) {
  const u8 = toU8(bytes);
  const entries = listZip(u8).filter((e) => !e.dir);
  return Promise.all(entries.map(async (e) => {
    const raw = u8.subarray(e.dataOffset, e.dataOffset + e.compressedSize);
    let data;
    if (e.method === METHOD_STORE) {
      checkStored(e);
      data = raw.slice();
    } else if (e.method === METHOD_DEFLATE) {
      checkEncryption(e);
      data = await inflateRaw(raw, e.size, e.name);
    } else {
      throw new Error(`readZip: ${e.name} uses compression method ${e.method}; only store (0) and deflate (8) are supported`);
    }
    verifyCrc(e, data);
    return { name: e.name, data };
  }));
}

/**
 * Synchronous reader for store-only archives (what writeZip produces).
 * Throws on a deflated entry; use readZip for those.
 *
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {Array<{ name: string, data: Uint8Array }>}
 */
export function readZipSync(bytes) {
  const u8 = toU8(bytes);
  return listZip(u8).filter((e) => !e.dir).map((e) => {
    if (e.method !== METHOD_STORE) throw new Error(`readZipSync: ${e.name} is compressed (method ${e.method}); use readZip`);
    checkStored(e);
    const data = u8.slice(e.dataOffset, e.dataOffset + e.compressedSize);
    verifyCrc(e, data);
    return { name: e.name, data };
  });
}

function checkEncryption(e) {
  if (e.flags & FLAG_ENCRYPTED) throw new Error(`readZip: ${e.name} is encrypted, which is not supported`);
}

function checkStored(e) {
  checkEncryption(e);
  if (e.size !== e.compressedSize) throw new Error(`readZip: stored entry ${e.name} has mismatched sizes`);
}

function verifyCrc(e, data) {
  const c = crc32(data);
  if (c !== e.crc) {
    throw new Error(`readZip: CRC mismatch in ${e.name} (stored ${hex(e.crc)}, computed ${hex(c)})`);
  }
}

async function inflateRaw(src, size, name) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error(`readZip: ${name} is deflated and this runtime has no DecompressionStream`);
  }
  if (src.length === 0) {
    if (size === 0) return new Uint8Array(0);
    throw new Error(`readZip: ${name} has no compressed data`);
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  // Not awaited: the readable side must drain concurrently or a large entry
  // deadlocks on backpressure. Errors surface through the reader.
  writer.write(src).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  const out = new Uint8Array(size);
  let off = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (off + value.length > size) {
      reader.cancel().catch(() => {});
      throw new Error(`readZip: ${name} inflates past its declared size ${size}`);
    }
    out.set(value, off);
    off += value.length;
  }
  if (off !== size) throw new Error(`readZip: ${name} inflated to ${off} bytes, expected ${size}`);
  return out;
}

function findDirectory(u8, dv) {
  const n = u8.length;
  if (n < 22) throw new Error('readZip: not a zip file (too short)');
  // A real end record's comment runs exactly to the end of the file; a
  // signature inside a comment (or inside stored data) almost never does.
  // Trailing junk after the archive is tolerated on a second, lenient pass.
  return scanEocd(u8, dv, true) || scanEocd(u8, dv, false)
    || fail('readZip: no end-of-central-directory record (not a zip, or truncated)');
}

function scanEocd(u8, dv, exact) {
  const n = u8.length;
  const stop = Math.max(0, n - 22 - 0xffff);
  for (let i = n - 22; i >= stop; i--) {
    if (u8[i] !== 0x50 || dv.getUint32(i, true) !== SIG_EOCD) continue;
    const commentLen = dv.getUint16(i + 20, true);
    if (exact ? i + 22 + commentLen !== n : i + 22 + commentLen > n) continue;
    let count = dv.getUint16(i + 10, true);
    let cdSize = dv.getUint32(i + 12, true);
    let cdOff = dv.getUint32(i + 16, true);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
      const loc = i - 20;
      if (loc >= 0 && dv.getUint32(loc, true) === SIG_ZIP64_LOCATOR) {
        const rec = readU64(dv, loc + 8);
        if (rec + 56 <= n && dv.getUint32(rec, true) === SIG_ZIP64_EOCD) {
          count = readU64(dv, rec + 32);
          cdSize = readU64(dv, rec + 40);
          cdOff = readU64(dv, rec + 48);
        }
      }
    }
    // The directory it points to must exist and start with a central header.
    if (count > 0 && (cdOff + cdSize > i || cdOff + 4 > n || dv.getUint32(cdOff, true) !== SIG_CENTRAL)) continue;
    return { count, cdOff, cdSize };
  }
  return null;
}

function fail(message) {
  throw new Error(message);
}

function readU64(dv, off) {
  return dv.getUint32(off, true) + dv.getUint32(off + 4, true) * 4294967296;
}

// IBM PC code page 437, the zip default for names without the UTF-8 flag.
const CP437_HIGH = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

/** @param {Uint8Array} b */
export function decodeCp437(b) {
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i] < 0x80 ? String.fromCharCode(b[i]) : CP437_HIGH[b[i] - 0x80];
  return s;
}

function hex(v) {
  return `0x${(v >>> 0).toString(16).padStart(8, '0')}`;
}

function toU8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError('readZip: expected a Uint8Array or ArrayBuffer');
}
