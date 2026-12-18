// WAV (RIFF/WAVE) encode and decode, pure JS (browser and Node).
//
// Encode writes 16-bit PCM (TPDF-dithered), 24-bit PCM or 32-bit IEEE float.
// Decode reads PCM 8/16/24/32 (and odd container sizes such as 12 or 20 bit),
// IEEE float 32/64 and WAVE_FORMAT_EXTENSIBLE, walks every chunk (so LIST,
// fact, bext, cue … are skipped and a fmt after data still works), honours
// the pad byte after odd-sized chunks, and clamps a data size that runs past
// the end of the file (streamed writers leave 0xFFFFFFFF there). RF64 files
// under 4 GiB decode through the same clamp.

const FORMAT_PCM = 0x0001;
const FORMAT_FLOAT = 0x0003;
const FORMAT_EXTENSIBLE = 0xfffe;

/** True on every platform a browser realistically runs on; typed-array views are
 *  host-endian, so the fast paths are gated on it and DataView is the fallback. */
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * Encode channels to a WAV file.
 *
 * Integer scaling is ×2^(bits−1) with saturation (never wrap-around), so
 * decodeWav(encodeWav(x)) is exact for values on the integer grid. 16-bit
 * output gets TPDF dither (two uniform ±½ LSB sources) from a seeded
 * xorshift32, so the same input and seed give the same bytes. Channels of
 * unequal length are zero-padded to the longest. NaN encodes as 0.
 *
 * @param {Float32Array[]} channels one array per channel (1–65535)
 * @param {number} sampleRate Hz
 * @param {{ bitDepth?: 16|24|32, dither?: boolean, seed?: number }} [opts]
 *   bitDepth 32 means IEEE float. dither applies to 16-bit only (default true).
 * @returns {Uint8Array}
 */
export function encodeWav(channels, sampleRate, { bitDepth = 16, dither = true, seed = 0x9e3779b9 } = {}) {
  if (!Array.isArray(channels) || channels.length === 0) throw new Error('encodeWav: need at least one channel');
  if (![16, 24, 32].includes(bitDepth)) throw new Error(`encodeWav: bitDepth must be 16, 24 or 32 (got ${bitDepth})`);
  const sr = Math.round(sampleRate);
  if (!(sr > 0)) throw new Error(`encodeWav: bad sample rate ${sampleRate}`);
  const nch = channels.length;
  let frames = 0;
  for (const c of channels) frames = Math.max(frames, c.length);

  const isFloat = bitDepth === 32;
  const bps = bitDepth >> 3;
  const blockAlign = nch * bps;
  const dataBytes = frames * blockAlign;
  // More than two channels needs EXTENSIBLE to be unambiguous; float carries
  // cbSize = 0 and a fact chunk, the layout most readers expect for tag 3.
  const extensible = nch > 2;
  const fmtSize = extensible ? 40 : isFloat ? 18 : 16;
  const factBytes = isFloat ? 12 : 0;
  const headerBytes = 12 + 8 + fmtSize + factBytes + 8;
  const pad = dataBytes & 1;
  const total = headerBytes + dataBytes + pad;
  if (total - 8 > 0xffffffff) throw new Error('encodeWav: output exceeds the 4 GiB RIFF limit');

  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  writeTag(out, 0, 'RIFF');
  dv.setUint32(4, total - 8, true);
  writeTag(out, 8, 'WAVE');
  writeTag(out, 12, 'fmt ');
  dv.setUint32(16, fmtSize, true);
  dv.setUint16(20, extensible ? FORMAT_EXTENSIBLE : isFloat ? FORMAT_FLOAT : FORMAT_PCM, true);
  dv.setUint16(22, nch, true);
  dv.setUint32(24, sr, true);
  dv.setUint32(28, sr * blockAlign, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, bitDepth, true);
  let o = 36;
  if (fmtSize >= 18) { dv.setUint16(o, fmtSize - 18, true); o += 2; }
  if (extensible) {
    dv.setUint16(o, bitDepth, true); // valid bits
    dv.setUint32(o + 2, 0, true); // channel mask: unspecified
    // SubFormat GUID: <format tag>-0000-0010-8000-00AA00389B71
    dv.setUint16(o + 6, isFloat ? FORMAT_FLOAT : FORMAT_PCM, true);
    out.set([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], o + 8);
    o += 22;
  }
  if (isFloat) {
    writeTag(out, o, 'fact');
    dv.setUint32(o + 4, 4, true);
    dv.setUint32(o + 8, Math.min(frames, 0xffffffff), true);
    o += 12;
  }
  writeTag(out, o, 'data');
  dv.setUint32(o + 4, dataBytes, true);
  o += 8;

  if (bitDepth === 16) writePcm16(out, dv, o, channels, frames, dither, seed);
  else if (bitDepth === 24) writePcm24(out, o, channels, frames);
  else writeFloat32(out, dv, o, channels, frames);
  return out;
}

function writeTag(u8, off, tag) {
  for (let i = 0; i < 4; i++) u8[off + i] = tag.charCodeAt(i);
}

// The writers only touch samples that exist: the output buffer starts zeroed,
// so a short channel's tail is already silence. Each inner loop is a tight
// per-channel pass with every option hoisted out; V8 compiles those several
// times faster than one loop that branches on format and endianness.

const INV_2_32 = 1 / 4294967296;

function writePcm16(out, dv, off, channels, frames, dither, seed) {
  const nch = channels.length;
  // xorshift32 state must be a non-zero 32-bit integer.
  let s = (seed | 0) || 0x6d2b79f5;
  if (LITTLE_ENDIAN && (out.byteOffset + off) % 2 === 0) {
    const view = new Int16Array(out.buffer, out.byteOffset + off, frames * nch);
    for (let c = 0; c < nch; c++) {
      const x = channels[c];
      if (dither) s = quantize16Dither(x, view, c, nch, s);
      else quantize16(x, view, c, nch);
    }
    return;
  }
  for (let c = 0; c < nch; c++) {
    const x = channels[c];
    for (let i = 0; i < x.length; i++) {
      let v = x[i] * 32768;
      if (dither) {
        s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
        const r1 = s >>> 0;
        s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
        v += (r1 + (s >>> 0)) * INV_2_32 - 1;
      }
      v = v > 32767 ? 32767 : v < -32768 ? -32768 : v === v ? v : 0;
      dv.setInt16(off + (i * nch + c) * 2, ((v + 32768.5) | 0) - 32768, true);
    }
  }
}

// Rounding is floor(v + ½) through `| 0` on a clamped, offset value: about
// 2.5× faster than Math.round here, and identical on every value that matters.

function quantize16Dither(x, view, c, nch, s) {
  for (let i = 0, p = c; i < x.length; i++, p += nch) {
    // TPDF: the sum of two uniforms on [0, 1) minus 1 is triangular on (−1, 1) LSB.
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    const r1 = s >>> 0;
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    let v = x[i] * 32768 + (r1 + (s >>> 0)) * INV_2_32 - 1;
    v = v > 32767 ? 32767 : v < -32768 ? -32768 : v === v ? v : 0;
    view[p] = ((v + 32768.5) | 0) - 32768;
  }
  return s;
}

function quantize16(x, view, c, nch) {
  for (let i = 0, p = c; i < x.length; i++, p += nch) {
    let v = x[i] * 32768;
    v = v > 32767 ? 32767 : v < -32768 ? -32768 : v === v ? v : 0;
    view[p] = ((v + 32768.5) | 0) - 32768;
  }
}

function writePcm24(out, off, channels, frames) {
  const nch = channels.length;
  const stride = nch * 3;
  for (let c = 0; c < nch; c++) {
    const x = channels[c];
    const n = Math.min(x.length, frames);
    for (let i = 0, p = off + c * 3; i < n; i++, p += stride) {
      let v = x[i] * 8388608;
      v = v > 8388607 ? 8388607 : v < -8388608 ? -8388608 : v === v ? v : 0;
      const q = ((v + 8388608.5) | 0) - 8388608;
      out[p] = q & 0xff;
      out[p + 1] = (q >> 8) & 0xff;
      out[p + 2] = (q >> 16) & 0xff;
    }
  }
}

function writeFloat32(out, dv, off, channels, frames) {
  const nch = channels.length;
  if (!LITTLE_ENDIAN) {
    for (let c = 0; c < nch; c++) {
      const x = channels[c];
      for (let i = 0; i < x.length; i++) {
        const v = x[i];
        dv.setFloat32(off + (i * nch + c) * 4, v === v ? v : 0, true);
      }
    }
    return;
  }
  // The float header is 58 bytes, so the data is not 4-byte aligned for a
  // Float32Array view. Interleave through a small aligned scratch block and
  // copy its bytes: bounded memory, no per-sample DataView call.
  const BLOCK = 16384;
  const tmp = new Float32Array(BLOCK * nch);
  const tmpBytes = new Uint8Array(tmp.buffer);
  for (let f0 = 0; f0 < frames; f0 += BLOCK) {
    const nf = Math.min(BLOCK, frames - f0);
    for (let c = 0; c < nch; c++) {
      const x = channels[c];
      const n = Math.min(nf, x.length - f0);
      let p = c;
      for (let i = 0; i < n; i++, p += nch) {
        const v = x[f0 + i];
        tmp[p] = v === v ? v : 0;
      }
      for (let i = Math.max(0, n); i < nf; i++, p += nch) tmp[p] = 0;
    }
    out.set(tmpBytes.subarray(0, nf * nch * 4), off + f0 * nch * 4);
  }
}

/**
 * Decode a WAV file to float channels in [−1, 1).
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {{ sampleRate: number, channels: Float32Array[], bitDepth: number,
 *             format: 'pcm'|'float', frames: number }}
 */
export function decodeWav(bytes) {
  const u8 = toU8(bytes);
  if (u8.length < 12) throw new Error('decodeWav: file too short');
  const riff = tagAt(u8, 0);
  if ((riff !== 'RIFF' && riff !== 'RF64') || tagAt(u8, 8) !== 'WAVE') {
    throw new Error(riff === 'RIFX' ? 'decodeWav: big-endian RIFX is not supported' : 'decodeWav: not a RIFF/WAVE file');
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  let fmt = null;
  let dataOff = -1;
  let dataLen = 0;
  for (let off = 12; off + 8 <= u8.length;) {
    const id = tagAt(u8, off);
    const declared = dv.getUint32(off + 4, true);
    const body = off + 8;
    const avail = u8.length - body;
    const size = declared > avail ? avail : declared;
    if (id === 'fmt ') {
      if (size < 16) throw new Error('decodeWav: fmt chunk too short');
      fmt = readFmt(dv, body, size);
    } else if (id === 'data' && dataOff < 0) {
      dataOff = body;
      dataLen = size;
    }
    off = body + size + (size & 1);
  }
  if (!fmt) throw new Error('decodeWav: no fmt chunk');
  if (dataOff < 0) throw new Error('decodeWav: no data chunk');

  const { format, channels: nch, sampleRate, bits } = fmt;
  if (nch < 1) throw new Error('decodeWav: zero channels');
  const bps = Math.ceil(bits / 8);
  if (format === FORMAT_PCM) {
    if (bps < 1 || bps > 4) throw new Error(`decodeWav: unsupported PCM bit depth ${bits}`);
  } else if (format === FORMAT_FLOAT) {
    if (bits !== 32 && bits !== 64) throw new Error(`decodeWav: unsupported float bit depth ${bits}`);
  } else {
    throw new Error(`decodeWav: unsupported format tag 0x${format.toString(16)}`);
  }
  // Trust blockAlign only when it can hold a frame; some writers leave it wrong.
  const blockAlign = fmt.blockAlign >= nch * bps ? fmt.blockAlign : nch * bps;
  const frames = Math.floor(dataLen / blockAlign);
  const channels = [];
  for (let c = 0; c < nch; c++) channels.push(new Float32Array(frames));

  const abs = u8.byteOffset + dataOff;
  const tight = blockAlign === nch * bps;
  if (format === FORMAT_FLOAT && bits === 32) {
    if (LITTLE_ENDIAN && tight && abs % 4 === 0) {
      deinterleave(new Float32Array(u8.buffer, abs, frames * nch), channels, frames, 1);
    } else {
      for (let c = 0; c < nch; c++) {
        const ch = channels[c];
        for (let i = 0, p = dataOff + c * 4; i < frames; i++, p += blockAlign) ch[i] = dv.getFloat32(p, true);
      }
    }
  } else if (format === FORMAT_FLOAT) {
    for (let c = 0; c < nch; c++) {
      const ch = channels[c];
      for (let i = 0, p = dataOff + c * 8; i < frames; i++, p += blockAlign) ch[i] = dv.getFloat64(p, true);
    }
  } else if (bps === 2) {
    if (LITTLE_ENDIAN && tight && abs % 2 === 0) {
      deinterleave(new Int16Array(u8.buffer, abs, frames * nch), channels, frames, 1 / 32768);
    } else {
      for (let c = 0; c < nch; c++) {
        const ch = channels[c];
        for (let i = 0, p = dataOff + c * 2; i < frames; i++, p += blockAlign) ch[i] = dv.getInt16(p, true) / 32768;
      }
    }
  } else if (bps === 3) {
    // Smaller valid-bit counts are left-justified in the container, so the
    // container's full scale is the right divisor whatever `bits` says.
    const k = 1 / 8388608;
    for (let c = 0; c < nch; c++) {
      const ch = channels[c];
      for (let i = 0, p = dataOff + c * 3; i < frames; i++, p += blockAlign) {
        ch[i] = (((u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16)) << 8) >> 8) * k;
      }
    }
  } else if (bps === 4) {
    if (LITTLE_ENDIAN && tight && abs % 4 === 0) {
      deinterleave(new Int32Array(u8.buffer, abs, frames * nch), channels, frames, 1 / 2147483648);
    } else {
      for (let c = 0; c < nch; c++) {
        const ch = channels[c];
        for (let i = 0, p = dataOff + c * 4; i < frames; i++, p += blockAlign) ch[i] = dv.getInt32(p, true) / 2147483648;
      }
    }
  } else {
    // 8-bit WAV is unsigned with 128 as zero.
    for (let c = 0; c < nch; c++) {
      const ch = channels[c];
      for (let i = 0, p = dataOff + c; i < frames; i++, p += blockAlign) ch[i] = (u8[p] - 128) / 128;
    }
  }
  return {
    sampleRate,
    channels,
    bitDepth: bits,
    format: format === FORMAT_FLOAT ? 'float' : 'pcm',
    frames,
  };
}

function readFmt(dv, off, size) {
  let format = dv.getUint16(off, true);
  const channels = dv.getUint16(off + 2, true);
  const sampleRate = dv.getUint32(off + 4, true);
  const blockAlign = dv.getUint16(off + 12, true);
  const bits = dv.getUint16(off + 14, true);
  if (format === FORMAT_EXTENSIBLE) {
    // cbSize(2) validBits(2) channelMask(4) then the SubFormat GUID, whose
    // first two bytes are the real format tag.
    if (size < 26) throw new Error('decodeWav: WAVE_FORMAT_EXTENSIBLE fmt chunk too short');
    format = dv.getUint16(off + 24, true);
  }
  return { format, channels, sampleRate, blockAlign, bits };
}

function deinterleave(src, channels, frames, scale) {
  const nch = channels.length;
  if (nch === 1) {
    const ch = channels[0];
    for (let i = 0; i < frames; i++) ch[i] = src[i] * scale;
    return;
  }
  if (nch === 2) {
    const l = channels[0];
    const r = channels[1];
    for (let i = 0, p = 0; i < frames; i++, p += 2) {
      l[i] = src[p] * scale;
      r[i] = src[p + 1] * scale;
    }
    return;
  }
  for (let c = 0; c < nch; c++) {
    const ch = channels[c];
    for (let i = 0, p = c; i < frames; i++, p += nch) ch[i] = src[p] * scale;
  }
}

function tagAt(u8, off) {
  return String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
}

function toU8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError('decodeWav: expected Uint8Array or ArrayBuffer');
}
