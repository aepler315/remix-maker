import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sniffAudio, readAudioTags, sumChannels, titleFromFileName } from '../../src/audio/decode.js';

const FX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures');
const enc = new TextEncoder();

function cat(...parts) {
  const len = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const u32le = (n) => Uint8Array.of(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
const u32be = (n) => Uint8Array.of((n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);
const u16le = (n) => Uint8Array.of(n & 0xff, (n >> 8) & 0xff);
const str = (s) => enc.encode(s);
const latin = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function vorbisComment(fields) {
  const items = fields.map((f) => { const b = str(f); return cat(u32le(b.length), b); });
  return cat(u32le(6), str('vendor'), u32le(fields.length), ...items);
}

function flac({ rate = 48000, channels = 2, comments = ['TITLE=Song Title', 'ARTIST=Someone'] } = {}) {
  const si = new Uint8Array(34);
  si[10] = (rate >> 12) & 0xff; si[11] = (rate >> 4) & 0xff; si[12] = ((rate & 0xf) << 4) | ((channels - 1) << 1);
  const pic = new Uint8Array(3000); // a PICTURE block before the comments, as taggers write
  const vc = vorbisComment(comments);
  const block = (type, body, last = false) => cat(Uint8Array.of((last ? 0x80 : 0) | type, (body.length >> 16) & 0xff, (body.length >> 8) & 0xff, body.length & 0xff), body);
  return cat(str('fLaC'), block(0, si), block(6, pic), block(4, vc, true), new Uint8Array(100));
}

function syncsafe(n) { return Uint8Array.of((n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f); }

function mp3({ title = 'Mp3 Ünïcode' } = {}) {
  // ID3v2.3 with a UTF-16 TIT2 and a Latin-1 TPE1, then an MPEG-1 Layer III
  // frame header: 128 kbps, 44.1 kHz, joint stereo.
  const t = cat(Uint8Array.of(1, 0xff, 0xfe), Uint8Array.from([...title].flatMap((c) => [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8])));
  const a = cat(Uint8Array.of(0), latin('Artist A'));
  const frame = (id, body) => cat(str(id), u32be(body.length), Uint8Array.of(0, 0), body);
  const frames = cat(frame('TIT2', t), frame('TPE1', a), new Uint8Array(20));
  const tag = cat(str('ID3'), Uint8Array.of(3, 0, 0), syncsafe(frames.length), frames);
  return cat(tag, Uint8Array.of(0xff, 0xfb, 0x90, 0x44), new Uint8Array(400));
}

function wav({ rate = 22050, channels = 1, title = 'Wav Title' } = {}) {
  const fmt = cat(u16le(1), u16le(channels), u32le(rate), u32le(rate * 2 * channels), u16le(2 * channels), u16le(16));
  const inam = cat(str('INAM'), u32le(title.length + 1), latin(title), Uint8Array.of(0));
  const pad = (title.length + 1) & 1 ? Uint8Array.of(0) : new Uint8Array(0);
  const info = cat(str('INFO'), inam, pad);
  const data = new Uint8Array(200);
  const body = cat(str('WAVE'), str('fmt '), u32le(fmt.length), fmt, str('LIST'), u32le(info.length), info, str('data'), u32le(data.length), data);
  return cat(str('RIFF'), u32le(body.length), body);
}

function oggPage(packets, seq) {
  const segs = [];
  for (const p of packets) {
    let n = p.length;
    while (n >= 255) { segs.push(255); n -= 255; }
    segs.push(n);
  }
  const head = cat(str('OggS'), Uint8Array.of(0, seq === 0 ? 2 : 0), new Uint8Array(8), u32le(1), u32le(seq), u32le(0), Uint8Array.of(segs.length), Uint8Array.from(segs));
  return cat(head, ...packets);
}

function oggVorbis({ rate = 32000, channels = 2 } = {}) {
  const idp = cat(Uint8Array.of(1), str('vorbis'), u32le(0), Uint8Array.of(channels), u32le(rate), new Uint8Array(13));
  // The comment packet spans a page boundary in real files; 300 bytes force a 255 + 45 lacing.
  const cp = cat(Uint8Array.of(3), str('vorbis'), vorbisComment(['title=Ogg Title', `COMMENT=${'x'.repeat(260)}`]), Uint8Array.of(1));
  return cat(oggPage([idp], 0), oggPage([cp], 1));
}

function box(type, ...children) {
  const body = cat(...children);
  return cat(u32be(body.length + 8), latin(type), body);
}

function m4a({ rate = 44100, channels = 2 } = {}) {
  const mp4a = box('mp4a', new Uint8Array(6), Uint8Array.of(0, 1), new Uint8Array(8), Uint8Array.of(0, channels, 0, 16), new Uint8Array(4), Uint8Array.of(rate >> 8, rate & 0xff, 0, 0), box('esds', new Uint8Array(20)));
  const stsd = box('stsd', new Uint8Array(4), u32be(1), mp4a);
  const trak = box('trak', box('mdia', box('minf', box('stbl', stsd))));
  const nam = box('\u00a9nam', box('data', u32be(1), u32be(0), str('M4a Title')));
  const art = box('\u00a9ART', box('data', u32be(1), u32be(0), str('M4a Artist')));
  const udta = box('udta', box('meta', new Uint8Array(4), box('hdlr', new Uint8Array(25)), box('ilst', nam, art)));
  return cat(box('ftyp', str('M4A '), u32be(0)), box('moov', trak, udta), box('mdat', new Uint8Array(50)));
}

test('sniffAudio reads format, native rate and channels from each container', () => {
  assert.deepEqual(sniffAudio(flac({ rate: 48000, channels: 2 })), { format: 'flac', sampleRate: 48000, channels: 2 });
  assert.deepEqual(sniffAudio(flac({ rate: 96000, channels: 1 })), { format: 'flac', sampleRate: 96000, channels: 1 });
  assert.deepEqual(sniffAudio(mp3()), { format: 'mp3', sampleRate: 44100, channels: 2 });
  assert.deepEqual(sniffAudio(wav({ rate: 22050, channels: 1 })), { format: 'wav', sampleRate: 22050, channels: 1 });
  assert.deepEqual(sniffAudio(oggVorbis({ rate: 32000, channels: 2 })), { format: 'ogg', sampleRate: 32000, channels: 2 });
  assert.deepEqual(sniffAudio(m4a({ rate: 44100, channels: 2 })), { format: 'm4a', sampleRate: 44100, channels: 2 });
  assert.deepEqual(sniffAudio(str('hello world, not audio at all')), { format: null, sampleRate: null, channels: null });
  assert.deepEqual(sniffAudio(new Uint8Array(3)), { format: null, sampleRate: null, channels: null });
});

test('readAudioTags reads titles from FLAC (after a picture), ID3v2, WAV INFO, Ogg and MP4', () => {
  assert.deepEqual(readAudioTags(flac()), { title: 'Song Title', artist: 'Someone', album: null });
  assert.deepEqual(readAudioTags(mp3()), { title: 'Mp3 Ünïcode', artist: 'Artist A', album: null });
  assert.equal(readAudioTags(wav()).title, 'Wav Title');
  assert.equal(readAudioTags(oggVorbis()).title, 'Ogg Title');
  assert.deepEqual(readAudioTags(m4a()), { title: 'M4a Title', artist: 'M4a Artist', album: null });
  // ID3v1 at the end of a file without ID3v2.
  const v1 = new Uint8Array(128);
  v1.set(latin('TAG'), 0); v1.set(latin('Old Title'), 3); v1.set(latin('Old Artist'), 33);
  assert.deepEqual(readAudioTags(cat(Uint8Array.of(0xff, 0xfb, 0x90, 0x44), new Uint8Array(300), v1)), { title: 'Old Title', artist: 'Old Artist', album: null });
  // Damaged input never throws.
  const broken = flac();
  assert.doesNotThrow(() => readAudioTags(broken.subarray(0, 60)));
  assert.deepEqual(readAudioTags(new Uint8Array(0)), { title: null, artist: null, album: null });
});

test('fixture files', { skip: !fs.existsSync(path.join(FX, 'hyrule_castle.flac')) && 'fixtures/ missing (npm run fixtures)' }, () => {
  const song = new Uint8Array(fs.readFileSync(path.join(FX, 'hyrule_castle.flac')));
  assert.deepEqual(sniffAudio(song), { format: 'flac', sampleRate: 44100, channels: 2 });
  assert.equal(readAudioTags(song).title, 'Hyrule Castle');
  const clip = new Uint8Array(fs.readFileSync(path.join(FX, 'clip1.wav')));
  assert.deepEqual(sniffAudio(clip), { format: 'wav', sampleRate: 44100, channels: 1 });
  assert.equal(readAudioTags(clip).title, null);
});

test('sumChannels sums stems of different widths and lengths', () => {
  const a = [Float32Array.of(1, 1, 1, 1), Float32Array.of(2, 2, 2, 2)];
  const b = [Float32Array.of(0.5, 0.5)];
  const out = sumChannels([a, b]);
  assert.equal(out.length, 2);
  assert.deepEqual([...out[0]], [1.5, 1.5, 1, 1]);
  assert.deepEqual([...out[1]], [2.5, 2.5, 2, 2]);
  const mono = sumChannels([[Float32Array.of(1, 2)], [Float32Array.of(3, 4, 5)]]);
  assert.equal(mono.length, 1);
  assert.deepEqual([...mono[0]], [4, 6, 5]);
});

test('titleFromFileName', () => {
  assert.equal(titleFromFileName('hyrule_castle.flac'), 'Hyrule Castle');
  assert.equal(titleFromFileName('C:\\music\\the-song.final.mp3'), 'The Song Final');
  assert.equal(titleFromFileName('ÉCOLE de musique.wav'), 'ÉCOLE De Musique');
  assert.equal(titleFromFileName(''), 'Untitled');
});
