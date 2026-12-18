// midio-pixel aa50582: tools/lib/offline-audio.mjs (copied unmodified apart from this line)
// A Node stand-in for the two Web Audio pieces the analysis pipeline uses:
// AudioBuffer and an OfflineAudioContext that renders a source through a
// chain of biquad filters. The filters follow the Web Audio specification's
// lowpass/highpass formulas (Q in decibels), so the seven band renders match
// what a browser hands StemSeparator closely enough to evaluate the
// analysis on. It is an evaluation aid: timings taken through it say nothing
// about a browser or a device.

export class NodeAudioBuffer {
  constructor(channels, sampleRate) {
    this.channels = channels;
    this.sampleRate = sampleRate;
    this.length = channels[0]?.length ?? 0;
    this.numberOfChannels = channels.length;
    this.duration = this.length / sampleRate;
  }
  getChannelData(c) { return this.channels[c]; }
}

function biquad(type, frequency, qDb, sampleRate) {
  const w0 = 2 * Math.PI * Math.min(frequency, sampleRate / 2 - 1) / sampleRate;
  const cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * 10 ** (qDb / 20));
  const a0 = 1 + alpha;
  const b = type === 'lowpass'
    ? [(1 - cos) / 2, 1 - cos, (1 - cos) / 2]
    : [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2];
  return { b0: b[0] / a0, b1: b[1] / a0, b2: b[2] / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0 };
}

function runBiquad(input, k) {
  const out = new Float32Array(input.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x = input[i];
    const y = k.b0 * x + k.b1 * x1 + k.b2 * x2 - k.a1 * y1 - k.a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    out[i] = y;
  }
  return out;
}

export class NodeOfflineAudioContext {
  constructor(numberOfChannels, length, sampleRate) {
    this.length = length;
    this.sampleRate = sampleRate;
    this.destination = { isDestination: true };
    this.source = null;
  }
  createBufferSource() {
    const node = { buffer: null, next: null, connect(n) { node.next = n; return n; }, start() {} };
    this.source = node;
    return node;
  }
  createBiquadFilter() {
    const node = { type: 'lowpass', frequency: { value: 350 }, Q: { value: 1 }, next: null, connect(n) { node.next = n; return n; } };
    return node;
  }
  async startRendering() {
    const src = this.source.buffer;
    const channels = [];
    for (let c = 0; c < src.numberOfChannels; c++) {
      let data = src.getChannelData(c);
      for (let node = this.source.next; node && !node.isDestination; node = node.next) {
        data = runBiquad(data, biquad(node.type, node.frequency.value, node.Q.value, this.sampleRate));
      }
      channels.push(data === src.getChannelData(c) ? Float32Array.from(data) : data);
    }
    return new NodeAudioBuffer(channels, this.sampleRate);
  }
}

/** Install the stand-ins where StemSeparator looks for them. */
export function installOfflineAudio() {
  globalThis.window = globalThis.window || {};
  globalThis.window.OfflineAudioContext = NodeOfflineAudioContext;
}
