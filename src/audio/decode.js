// File -> AudioBuffer, plus the header reading the project flow needs
// (sample rate, channel count, title tags).
//
// decodeAudioData resamples to its context's rate, so the context is chosen
// per file: the header is sniffed for the native rate and one shared
// OfflineAudioContext per rate does the decoding. A 48 kHz bed decoded at
// 44.1 kHz would be resampled twice (here, and again by the preview's
// AudioContext); decoding at the native rate keeps it once.
//
// The header and tag readers are pure (no DOM, no Web Audio) and run under
// Node too (test/audio/decode.test.js).

const DEFAULT_RATE = 44100;
const contexts = new Map(); // sampleRate -> OfflineAudioContext

function contextFor(rate) {
  let ctx = contexts.get(rate);
  if (!ctx) {
    const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!Ctx) throw new Error('This browser has no Web Audio decoder');
    // Length 1: the context only ever decodes, it never renders.
    ctx = new Ctx(1, 1, rate);
    contexts.set(rate, ctx);
  }
  return ctx;
}

const FORMAT_NAMES = { wav: 'WAV', flac: 'FLAC', mp3: 'MP3', ogg: 'Ogg', opus: 'Opus', m4a: 'M4A/AAC', webm: 'WebM' };

/**
 * Decode an audio file into an AudioBuffer.
 * @param {Blob|ArrayBuffer|ArrayBufferView} input a File/Blob, or its bytes. An
 *   ArrayBuffer passed in is copied first (decodeAudioData detaches its
 *   argument), so the caller's bytes stay usable for hashing or storing.
 * @param {{ sampleRate?: number, name?: string }} [opts] sampleRate: decode at
 *   this rate (default: the file's own rate, from its header; 44.1 kHz if the
 *   header gives none). name: used in the error message.
 * @returns {Promise<AudioBuffer>}
 */
export async function decodeFile(input, { sampleRate = null, name = null } = {}) {
  const label = name || input?.name || 'the file';
  let buf;
  if (typeof Blob !== 'undefined' && input instanceof Blob) buf = await input.arrayBuffer();
  else if (input instanceof ArrayBuffer) buf = input.slice(0);
  else if (ArrayBuffer.isView(input)) buf = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  else throw new TypeError(`decodeFile: expected a Blob or bytes, got ${input === null ? 'null' : typeof input}`);
  if (!buf.byteLength) throw new Error(`Could not decode ${label}: the file is empty`);
  const info = sniffAudio(new Uint8Array(buf));
  const rate = sampleRate > 0 ? sampleRate : (info.sampleRate >= 3000 && info.sampleRate <= 768000 ? info.sampleRate : DEFAULT_RATE);
  const bits = pcmBits(new Uint8Array(buf, 0, Math.min(buf.byteLength, 65536)));
  try {
    const out = await contextFor(rate).decodeAudioData(buf);
    // Only an undecimated decode keeps the integer lattice the check relies on.
    if (bits === 16 && out.sampleRate === info.sampleRate) {
      const ch = [];
      for (let c = 0; c < out.numberOfChannels; c++) ch.push(out.getChannelData(c));
      rescalePcm16(ch);
    }
    return out;
  } catch (e) {
    const what = info.format
      ? `Chrome could not decode this ${FORMAT_NAMES[info.format] || info.format} file (damaged, or an unsupported codec)`
      : 'it is not an audio format Chrome reads';
    const err = new Error(`Could not decode ${label}: ${what}. Supported: WAV, FLAC, MP3, Ogg Vorbis/Opus, M4A/AAC.`);
    err.cause = e;
    throw err;
  }
}

/**
 * Bits per sample of an integer-PCM WAV or a FLAC file (null otherwise).
 * @param {Uint8Array} u8 the file's first bytes
 */
export function pcmBits(u8) {
  if (!u8 || u8.length < 12) return null;
  const magic4 = ascii(u8, 0, 4);
  if ((magic4 === 'RIFF' || magic4 === 'RF64') && ascii(u8, 8, 4) === 'WAVE') {
    for (let i = 12; i + 8 <= u8.length;) {
      const id = ascii(u8, i, 4), size = u32le(u8, i + 4);
      if (id === 'fmt ') {
        if (i + 24 > u8.length) return null;
        const fmt = u16le(u8, i + 8);
        // 1 = PCM, 0xFFFE = WAVE_FORMAT_EXTENSIBLE (PCM subformat in practice).
        return fmt === 1 || fmt === 0xfffe ? u16le(u8, i + 22) : null;
      }
      i += 8 + size + (size & 1);
    }
    return null;
  }
  if (magic4 === 'fLaC' && u8.length >= 8 + 14) {
    const b = 8;
    return (((u8[b + 12] & 1) << 4) | (u8[b + 13] >> 4)) + 1;
  }
  return null;
}

/**
 * Put 16-bit PCM decoded by Chrome on the k / 32768 scale that ffmpeg, the
 * Node tools and wav.js decodeWav use. Chrome's decoder divides positive
 * samples by 32767 and negative ones by 32768, so a browser decode differs
 * from the Node decode by up to 0.6 LSB. That is inaudible, but the beat
 * analysis and Rubber Band are sensitive enough to it that the same song
 * lost a section in Chrome and an export differed from the Node render.
 *
 * The data is checked first: positive samples must sit on the k / 32767
 * lattice and not on the k / 32768 one. A decoder that already scales by
 * 32768 is left alone. Works in place.
 * @param {Float32Array[]} channels
 * @returns {boolean} whether the samples were rescaled
 */
export function rescalePcm16(channels) {
  let on767 = 0, on768 = 0, seen = 0;
  for (const d of channels) {
    for (let i = 0, n = d.length; i < n && seen < 8192; i++) {
      const v = d[i];
      // Near zero the two lattices are too close to tell apart.
      if (!(v >= 64 / 32768)) continue;
      const a = v * 32767, b = v * 32768;
      // k/32768 is exact in float32; k/32767 is rounded, so a is only near-integer.
      if (Math.abs(b - Math.round(b)) < 1e-6) on768++;
      else if (Math.abs(a - Math.round(a)) < 0.01) on767++;
      seen++;
    }
  }
  if (!seen || on767 < 0.95 * seen) return false;
  for (const d of channels) {
    for (let i = 0, n = d.length; i < n; i++) {
      const v = d[i];
      if (v > 0) d[i] = Math.round(v * 32767) / 32768;
    }
  }
  return true;
}

/**
 * Sum decoded stems into one bed buffer (spec "Bed": an instrumental or stem
 * files loaded in the song's place). Mono stems feed both channels; shorter
 * stems end in silence. All buffers must share one sample rate.
 * @param {AudioBuffer[]} buffers
 * @returns {AudioBuffer|null}
 */
export function sumBuffers(buffers) {
  const list = buffers.filter(Boolean);
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  const rate = list[0].sampleRate;
  if (list.some((b) => b.sampleRate !== rate)) throw new Error('Stems must share one sample rate to be summed');
  const channels = sumChannels(list.map((b) => {
    const ch = [];
    for (let c = 0; c < b.numberOfChannels; c++) ch.push(b.getChannelData(c));
    return ch;
  }));
  const out = new AudioBuffer({ numberOfChannels: channels.length, length: channels[0].length, sampleRate: rate });
  channels.forEach((d, c) => out.copyToChannel(d, c));
  return out;
}

/**
 * Pure core of sumBuffers: sums lists of channel arrays. The output has the
 * widest channel count (capped at 2) and the longest length; a mono input is
 * added to every output channel.
 * @param {Float32Array[][]} stems
 * @returns {Float32Array[]}
 */
export function sumChannels(stems) {
  const nCh = Math.min(2, Math.max(1, ...stems.map((s) => s.length)));
  const len = Math.max(0, ...stems.map((s) => s[0]?.length ?? 0));
  const out = Array.from({ length: nCh }, () => new Float32Array(len));
  for (const s of stems) {
    for (let c = 0; c < nCh; c++) {
      const src = s.length === 1 ? s[0] : s[c] || s[0];
      const dst = out[c];
      for (let i = 0, n = src.length; i < n; i++) dst[i] += src[i];
    }
  }
  return out;
}

// ---- header sniffing ------------------------------------------------------

const ascii = (u8, at, n) => {
  let s = '';
  for (let i = 0; i < n && at + i < u8.length; i++) s += String.fromCharCode(u8[at + i]);
  return s;
};
const u16le = (u8, i) => u8[i] | (u8[i + 1] << 8);
const u32le = (u8, i) => (u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16) | (u8[i + 3] << 24)) >>> 0;
const u32be = (u8, i) => ((u8[i] << 24) | (u8[i + 1] << 16) | (u8[i + 2] << 8) | u8[i + 3]) >>> 0;
const syncsafe = (u8, i) => ((u8[i] & 0x7f) << 21) | ((u8[i + 1] & 0x7f) << 14) | ((u8[i + 2] & 0x7f) << 7) | (u8[i + 3] & 0x7f);

/** Size of a leading ID3v2 tag (0 when there is none). */
function id3v2Size(u8) {
  if (u8.length < 10 || ascii(u8, 0, 3) !== 'ID3') return 0;
  return 10 + syncsafe(u8, 6) + (u8[5] & 0x10 ? 10 : 0);
}

const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function mp3Info(u8, from) {
  // The first frame header within 64 KB of the tag: 11 sync bits, a valid
  // version, layer, bitrate and rate index.
  const end = Math.min(u8.length - 4, from + 65536);
  for (let i = from; i < end; i++) {
    if (u8[i] !== 0xff || (u8[i + 1] & 0xe0) !== 0xe0) continue;
    const ver = (u8[i + 1] >> 3) & 3, layer = (u8[i + 1] >> 1) & 3;
    const br = u8[i + 2] >> 4, sr = (u8[i + 2] >> 2) & 3;
    if (ver === 1 || layer === 0 || br === 0xf || sr === 3) continue;
    const mode = u8[i + 3] >> 6;
    return { format: 'mp3', sampleRate: MP3_RATES[ver][sr], channels: mode === 3 ? 1 : 2 };
  }
  return null;
}

/** Calls fn(type, bodyStart, bodyEnd) for each MP4 box in [from, to); stops when fn returns true. */
function mp4Boxes(u8, from, to, fn) {
  let i = from;
  while (i + 8 <= to) {
    let size = u32be(u8, i);
    const type = ascii(u8, i + 4, 4);
    let head = 8;
    if (size === 1) { size = u32be(u8, i + 8) * 2 ** 32 + u32be(u8, i + 12); head = 16; } else if (size === 0) size = to - i;
    if (size < head || i + size > to) size = to - i; // truncated: read what is there
    if (fn(type, i + head, i + size)) return true;
    i += size;
  }
  return false;
}

function mp4Info(u8) {
  let info = null;
  const walk = (from, to) => mp4Boxes(u8, from, to, (type, a, b) => {
    if (type === 'moov' || type === 'trak' || type === 'mdia' || type === 'minf' || type === 'stbl') return walk(a, b);
    if (type === 'stsd') {
      // Full box (4) + entry count (4), then sample entries.
      return mp4Boxes(u8, a + 8, b, (et, ea) => {
        if (et !== 'mp4a' && et !== 'alac' && et !== 'Opus' && et !== 'fLaC') return false;
        // AudioSampleEntry: 6 reserved + 2 data ref + 8 reserved, then channels, sample size, 4 reserved, rate 16.16.
        info = { format: 'm4a', channels: (u8[ea + 16] << 8) | u8[ea + 17], sampleRate: (u8[ea + 24] << 8) | u8[ea + 25] };
        return true;
      });
    }
    return false;
  });
  walk(0, u8.length);
  return info;
}

/** Payload of the first `count` Ogg packets of the first logical stream (up to `limit` bytes each). */
function oggPackets(u8, count = 3, limit = 1 << 20) {
  const packets = [];
  let cur = [];
  let curLen = 0;
  let i = 0;
  while (i + 27 <= u8.length && packets.length < count) {
    if (ascii(u8, i, 4) !== 'OggS') break;
    const nSeg = u8[i + 26];
    let p = i + 27 + nSeg;
    for (let s = 0; s < nSeg && packets.length < count; s++) {
      const len = u8[i + 27 + s];
      if (curLen < limit) { cur.push(u8.subarray(p, Math.min(p + len, u8.length))); curLen += len; }
      p += len;
      if (len < 255) {
        const out = new Uint8Array(Math.min(curLen, limit));
        let o = 0;
        for (const part of cur) { const take = Math.min(part.length, out.length - o); out.set(part.subarray(0, take), o); o += take; }
        packets.push(out);
        cur = []; curLen = 0;
      }
    }
    i = p;
  }
  return packets;
}

/**
 * Format, native sample rate and channel count from a file's first bytes.
 * Unknown fields are null.
 * @param {Uint8Array} u8
 * @returns {{ format: string|null, sampleRate: number|null, channels: number|null }}
 */
export function sniffAudio(u8) {
  const none = { format: null, sampleRate: null, channels: null };
  if (!u8 || u8.length < 12) return none;
  const magic4 = ascii(u8, 0, 4);
  if ((magic4 === 'RIFF' || magic4 === 'RF64') && ascii(u8, 8, 4) === 'WAVE') {
    for (let i = 12; i + 8 <= u8.length;) {
      const id = ascii(u8, i, 4), size = u32le(u8, i + 4);
      if (id === 'fmt ') return { format: 'wav', channels: u16le(u8, i + 10), sampleRate: u32le(u8, i + 12) };
      i += 8 + size + (size & 1);
    }
    return { ...none, format: 'wav' };
  }
  if (magic4 === 'fLaC') {
    // STREAMINFO is always the first block: rate is 20 bits at byte 10 of its body.
    const b = 8;
    if (u8.length < b + 14) return { ...none, format: 'flac' };
    return { format: 'flac', sampleRate: (u8[b + 10] << 12) | (u8[b + 11] << 4) | (u8[b + 12] >> 4), channels: ((u8[b + 12] >> 1) & 7) + 1 };
  }
  if (magic4 === 'OggS') {
    const [first] = oggPackets(u8, 1, 64);
    if (first && first[0] === 1 && ascii(first, 1, 6) === 'vorbis') return { format: 'ogg', channels: first[11], sampleRate: u32le(first, 12) };
    // Opus always decodes at 48 kHz, whatever input rate the header records.
    if (first && ascii(first, 0, 8) === 'OpusHead') return { format: 'opus', channels: first[9], sampleRate: 48000 };
    if (first && ascii(first, 0, 5) === '\x7fFLAC') return { format: 'ogg', ...flacStreamInfo(first, 13) };
    return { ...none, format: 'ogg' };
  }
  if (ascii(u8, 4, 4) === 'ftyp') return mp4Info(u8) || { ...none, format: 'm4a' };
  if (u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) return { ...none, format: 'webm' };
  const tag = id3v2Size(u8);
  if (tag && ascii(u8, tag, 4) === 'fLaC') return sniffAudio(u8.subarray(tag));
  return mp3Info(u8, tag) || none;
}

function flacStreamInfo(u8, at) {
  // at: start of the 'fLaC' + STREAMINFO header inside an Ogg FLAC packet.
  const b = at + 8;
  if (u8.length < b + 14) return { sampleRate: null, channels: null };
  return { sampleRate: (u8[b + 10] << 12) | (u8[b + 11] << 4) | (u8[b + 12] >> 4), channels: ((u8[b + 12] >> 1) & 7) + 1 };
}

// ---- tags -------------------------------------------------------------------

const utf8 = new TextDecoder('utf-8');
const latin1 = new TextDecoder('latin1');
const utf16le = new TextDecoder('utf-16le');
const utf16be = new TextDecoder('utf-16be');

const clean = (s) => (s || '').replace(/\0+$/g, '').replace(/\0/g, ' ').trim() || null;

/** Vorbis comment block (FLAC, Ogg Vorbis, Opus): fields at `at`. */
function vorbisComments(u8, at, out) {
  if (at + 8 > u8.length) return;
  const vendor = u32le(u8, at);
  let i = at + 4 + vendor;
  if (i + 4 > u8.length) return;
  const n = u32le(u8, i); i += 4;
  for (let k = 0; k < n && i + 4 <= u8.length; k++) {
    const len = u32le(u8, i); i += 4;
    if (i + len > u8.length) break;
    const s = utf8.decode(u8.subarray(i, i + len)); i += len;
    const eq = s.indexOf('=');
    if (eq < 0) continue;
    const key = s.slice(0, eq).toUpperCase(), val = clean(s.slice(eq + 1));
    if (!val) continue;
    if (key === 'TITLE' && !out.title) out.title = val;
    else if (key === 'ARTIST' && !out.artist) out.artist = val;
    else if (key === 'ALBUM' && !out.album) out.album = val;
  }
}

function id3Text(body) {
  if (!body.length) return null;
  const enc = body[0], b = body.subarray(1);
  if (enc === 0) return clean(latin1.decode(b));
  if (enc === 3) return clean(utf8.decode(b));
  if (enc === 1) {
    if (b[0] === 0xfe && b[1] === 0xff) return clean(utf16be.decode(b.subarray(2)));
    return clean(utf16le.decode(b[0] === 0xff && b[1] === 0xfe ? b.subarray(2) : b));
  }
  if (enc === 2) return clean(utf16be.decode(b));
  return null;
}

function id3v2Tags(u8, out) {
  const ver = u8[3];
  const end = Math.min(u8.length, 10 + syncsafe(u8, 6));
  let i = 10;
  if (u8[5] & 0x40 && ver >= 3) i += ver === 4 ? syncsafe(u8, 10) : 4 + u32be(u8, 10); // extended header
  const idLen = ver === 2 ? 3 : 4, headLen = ver === 2 ? 6 : 10;
  const names = ver === 2 ? { TT2: 'title', TP1: 'artist', TAL: 'album' } : { TIT2: 'title', TPE1: 'artist', TALB: 'album' };
  while (i + headLen <= end) {
    const id = ascii(u8, i, idLen);
    if (!/^[A-Z0-9]+$/.test(id)) break; // padding
    const size = ver === 2 ? (u8[i + 3] << 16) | (u8[i + 4] << 8) | u8[i + 5] : ver === 4 ? syncsafe(u8, i + 4) : u32be(u8, i + 4);
    const body = u8.subarray(i + headLen, Math.min(end, i + headLen + size));
    const key = names[id];
    if (key && !out[key]) out[key] = id3Text(body);
    i += headLen + size;
  }
}

function mp4Tags(u8, out) {
  const keys = { '©nam': 'title', '©ART': 'artist', '©alb': 'album' };
  const walk = (from, to) => mp4Boxes(u8, from, to, (type, a, b) => {
    if (type === 'moov' || type === 'udta' || type === 'ilst') return walk(a, b);
    // MP4 'meta' is a full box (4 bytes of version and flags); QuickTime's is not.
    if (type === 'meta') return walk(ascii(u8, a + 4, 4) === 'hdlr' ? a : a + 4, b);
    const key = keys[type];
    if (key) {
      mp4Boxes(u8, a, b, (dt, da, db) => {
        if (dt === 'data' && !out[key]) out[key] = clean(utf8.decode(u8.subarray(da + 8, db)));
        return true;
      });
    }
    return false;
  });
  walk(0, u8.length);
}

/**
 * Title, artist and album from a file's tags: FLAC and Ogg Vorbis comments,
 * Opus tags, ID3v2.2-2.4 and ID3v1, MP4 ilst atoms, WAV LIST/INFO. Missing
 * fields are null. Never throws on damaged input.
 * @param {Uint8Array} u8 the whole file (tags can sit after cover art, or at the end)
 * @returns {{ title: string|null, artist: string|null, album: string|null }}
 */
export function readAudioTags(u8) {
  const out = { title: null, artist: null, album: null };
  try {
    if (!u8 || u8.length < 12) return out;
    let base = u8;
    if (ascii(u8, 0, 3) === 'ID3') {
      id3v2Tags(u8, out);
      base = u8.subarray(id3v2Size(u8));
    }
    const magic4 = ascii(base, 0, 4);
    if (magic4 === 'fLaC') {
      for (let i = 4; i + 4 <= base.length;) {
        const type = base[i] & 0x7f, last = base[i] & 0x80, len = (base[i + 1] << 16) | (base[i + 2] << 8) | base[i + 3];
        if (type === 4) { vorbisComments(base, i + 4, out); break; }
        if (last) break;
        i += 4 + len;
      }
    } else if (magic4 === 'OggS') {
      const pk = oggPackets(base, 2);
      const p = pk[1];
      if (p && p[0] === 3 && ascii(p, 1, 6) === 'vorbis') vorbisComments(p, 7, out);
      else if (p && ascii(p, 0, 8) === 'OpusTags') vorbisComments(p, 8, out);
    } else if (ascii(base, 4, 4) === 'ftyp') {
      mp4Tags(base, out);
    } else if ((magic4 === 'RIFF' || magic4 === 'RF64') && ascii(base, 8, 4) === 'WAVE') {
      for (let i = 12; i + 8 <= base.length;) {
        const id = ascii(base, i, 4), size = u32le(base, i + 4);
        if (id === 'LIST' && ascii(base, i + 8, 4) === 'INFO') {
          for (let j = i + 12; j + 8 <= Math.min(base.length, i + 8 + size);) {
            const sid = ascii(base, j, 4), sz = u32le(base, j + 4);
            const v = clean(latin1.decode(base.subarray(j + 8, Math.min(base.length, j + 8 + sz))));
            if (sid === 'INAM' && !out.title) out.title = v;
            else if (sid === 'IART' && !out.artist) out.artist = v;
            else if (sid === 'IPRD' && !out.album) out.album = v;
            j += 8 + sz + (sz & 1);
          }
        } else if ((id === 'id3 ' || id === 'ID3 ') && ascii(base, i + 8, 3) === 'ID3') {
          id3v2Tags(base.subarray(i + 8, i + 8 + size), out);
        }
        i += 8 + size + (size & 1);
      }
    }
    if ((!out.title || !out.artist) && u8.length >= 128 && ascii(u8, u8.length - 128, 3) === 'TAG') {
      const t = u8.length - 128;
      out.title = out.title || clean(latin1.decode(u8.subarray(t + 3, t + 33)));
      out.artist = out.artist || clean(latin1.decode(u8.subarray(t + 33, t + 63)));
      out.album = out.album || clean(latin1.decode(u8.subarray(t + 63, t + 93)));
    }
  } catch { /* damaged tags never stop a project from being made */ }
  return out;
}

/** "hyrule_castle-final.flac" -> "Hyrule Castle Final": a title from a file name. */
export function titleFromFileName(name) {
  const base = String(name || '').replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]{1,5}$/i, '');
  const words = base.replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!words) return 'Untitled';
  return words.replace(/(^|\s)(\p{Ll})/gu, (m, s, c) => s + c.toUpperCase());
}
