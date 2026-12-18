// Node-only audio helpers for the command-line runner and tests: ffmpeg
// decode to planar Float32Arrays, an AudioBuffer stand-in, file hashing and a
// minimal 16-bit WAV writer (src/audio/wav.js belongs to the app; this one
// exists so tools do not depend on it).
import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

/** Stream facts for the first audio stream, from ffprobe. A cover-art video
 *  stream (FLAC and MP3 often carry one) is ignored. */
export function probeAudio(path) {
  const out = execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'a:0',
    '-show_entries', 'stream=sample_rate,channels,duration', '-of', 'json', path,
  ], { encoding: 'utf8' });
  const s = JSON.parse(out).streams?.[0];
  if (!s) throw new Error(`No audio stream in ${path}`);
  return { sampleRate: +s.sample_rate, channels: +s.channels, duration: s.duration ? +s.duration : null };
}

/**
 * Decode any file ffmpeg reads to 32-bit float, keeping the native rate and
 * channel count. Output is streamed (a 4-minute stereo song is ~88 MB of
 * f32le, far past execFileSync's buffer) and deinterleaved per channel.
 * @returns {Promise<{sampleRate: number, channels: Float32Array[]}>}
 */
export async function decodeFile(path) {
  const { sampleRate, channels: nch } = probeAudio(path);
  const chunks = [];
  let total = 0;
  await new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:a:0', '-f', 'f32le', '-acodec', 'pcm_f32le', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    ff.stdout.on('data', (b) => { chunks.push(b); total += b.length; });
    ff.stderr.on('data', (b) => { err += b; });
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err.trim()}`))));
  });
  const bytes = Buffer.concat(chunks, total);
  const frames = Math.floor(bytes.length / (4 * nch));
  // A Float32Array view needs 4-byte alignment; Buffer.concat's pool slice
  // usually has it, but copy when it does not.
  const interleaved = bytes.byteOffset % 4 === 0
    ? new Float32Array(bytes.buffer, bytes.byteOffset, frames * nch)
    : new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + frames * nch * 4));
  const channels = Array.from({ length: nch }, () => new Float32Array(frames));
  if (nch === 1) channels[0].set(interleaved);
  else {
    for (let c = 0; c < nch; c++) {
      const ch = channels[c];
      for (let i = 0, j = c; i < frames; i++, j += nch) ch[i] = interleaved[j];
    }
  }
  return { sampleRate, channels };
}

/** The AudioBuffer surface the analysis reads: sampleRate, length,
 *  numberOfChannels, duration, getChannelData(c). */
export function toAudioBufferLike({ sampleRate, channels }) {
  const length = channels[0]?.length ?? 0;
  return {
    sampleRate,
    length,
    numberOfChannels: channels.length,
    duration: length / sampleRate,
    channels,
    getChannelData(c) { return channels[c]; },
  };
}

/** Lower-case hex SHA-256 of a file's bytes. */
export function sha256File(path) {
  return createHash('sha256').update(fs.readFileSync(path)).digest('hex');
}

/** Lower-case hex SHA-256 of bytes. */
export function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 16-bit PCM WAV bytes from planar float channels (clipped to [-1, 1]). */
export function encodeWav16(channels, sampleRate) {
  const nch = channels.length, frames = channels[0]?.length ?? 0;
  const dataBytes = frames * nch * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(nch, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * nch * 2, 28);
  buf.writeUInt16LE(nch * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  const pcm = new Int16Array(buf.buffer, buf.byteOffset + 44, frames * nch);
  for (let c = 0; c < nch; c++) {
    const ch = channels[c];
    for (let i = 0, j = c; i < frames; i++, j += nch) {
      const x = ch[i] > 1 ? 1 : ch[i] < -1 ? -1 : ch[i];
      pcm[j] = x < 0 ? Math.round(x * 32768) : Math.round(x * 32767);
    }
  }
  return buf;
}

/** Write a 16-bit PCM WAV file. */
export function writeWav16(path, channels, sampleRate) {
  fs.writeFileSync(path, encodeWav16(channels, sampleRate));
}

/** Whether a command-line tool can be run (ffmpeg/ffprobe for tests that
 *  need them). */
export function hasTool(name) {
  try { execFileSync(name, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
}
