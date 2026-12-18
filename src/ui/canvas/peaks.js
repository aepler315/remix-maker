// Waveform peaks: a min/max pyramid so any zoom level draws in O(pixels).
//
// Level 0 holds min/max per BLOCK samples; each next level halves the
// resolution. Drawing a span of N samples across W pixels picks the coarsest
// level whose bin is still narrower than one pixel, so a 4-minute song at
// full view and a 20 ms beat-zoom both draw a few thousand bins.

const BLOCK = 64;

export class Peaks {
  /** @param {Float32Array[]} channels  @param {number} sampleRate */
  constructor(channels, sampleRate) {
    this.sampleRate = sampleRate;
    this.length = channels[0]?.length ?? 0;
    this.channels = channels;
    const n = Math.ceil(this.length / BLOCK);
    const min = new Float32Array(n), max = new Float32Array(n);
    for (let b = 0; b < n; b++) {
      let lo = Infinity, hi = -Infinity;
      const from = b * BLOCK, to = Math.min(this.length, from + BLOCK);
      for (const ch of channels) {
        for (let i = from; i < to; i++) { const v = ch[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
      }
      min[b] = lo === Infinity ? 0 : lo; max[b] = hi === -Infinity ? 0 : hi;
    }
    this.levels = [{ bin: BLOCK, min, max }];
    while (this.levels[this.levels.length - 1].min.length > 512) {
      const prev = this.levels[this.levels.length - 1];
      const m = Math.ceil(prev.min.length / 2);
      const lmin = new Float32Array(m), lmax = new Float32Array(m);
      for (let i = 0; i < m; i++) {
        const a = 2 * i, b = Math.min(prev.min.length - 1, a + 1);
        lmin[i] = Math.min(prev.min[a], prev.min[b]);
        lmax[i] = Math.max(prev.max[a], prev.max[b]);
      }
      this.levels.push({ bin: prev.bin * 2, min: lmin, max: lmax });
    }
  }

  /** Mono float data for one channel-mixed sample range (fine zoom). */
  sampleAt(i) {
    let s = 0;
    for (const ch of this.channels) s += ch[i] || 0;
    return s / this.channels.length;
  }

  /**
   * Draw the span [t0, t1) seconds into a rect. `color` fills the envelope.
   * At sample-level zoom it draws the line itself.
   */
  draw(ctx, { x = 0, y, w, h, t0, t1, color = '#7a8bb0', gain = 1 }) {
    const sr = this.sampleRate;
    const s0 = t0 * sr, s1 = t1 * sr;
    const spp = (s1 - s0) / w; // samples per pixel
    const mid = y + h / 2;
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    if (spp < 2) {
      ctx.beginPath();
      for (let px = 0; px <= w; px++) {
        const i = Math.round(s0 + px * spp);
        const v = i >= 0 && i < this.length ? this.sampleAt(i) : 0;
        const py = mid - Math.max(-1, Math.min(1, v * gain)) * (h / 2);
        if (px === 0) ctx.moveTo(x + px, py); else ctx.lineTo(x + px, py);
      }
      ctx.lineWidth = 1;
      ctx.stroke();
      return;
    }
    if (spp < BLOCK) {
      for (let px = 0; px < w; px++) {
        const a = Math.max(0, Math.floor(s0 + px * spp)), b = Math.min(this.length, Math.floor(s0 + (px + 1) * spp));
        if (b <= a) continue;
        let lo = Infinity, hi = -Infinity;
        for (let i = a; i < b; i++) { const v = this.sampleAt(i); if (v < lo) lo = v; if (v > hi) hi = v; }
        const top = mid - Math.min(1, hi * gain) * (h / 2), bot = mid - Math.max(-1, lo * gain) * (h / 2);
        ctx.fillRect(x + px, top, 1, Math.max(1, bot - top));
      }
      return;
    }
    let level = this.levels[0];
    for (const l of this.levels) { if (l.bin <= spp) level = l; else break; }
    for (let px = 0; px < w; px++) {
      const a = Math.max(0, Math.floor((s0 + px * spp) / level.bin));
      const b = Math.min(level.min.length, Math.ceil((s0 + (px + 1) * spp) / level.bin));
      if (b <= a) continue;
      let lo = Infinity, hi = -Infinity;
      for (let i = a; i < b; i++) { if (level.min[i] < lo) lo = level.min[i]; if (level.max[i] > hi) hi = level.max[i]; }
      const top = mid - Math.min(1, hi * gain) * (h / 2), bot = mid - Math.max(-1, lo * gain) * (h / 2);
      ctx.fillRect(x + px, top, 1, Math.max(1, bot - top));
    }
  }
}

/** Peaks for an AudioBuffer (all channels). */
export function peaksOf(audioBuffer) {
  const ch = [];
  for (let c = 0; c < audioBuffer.numberOfChannels; c++) ch.push(audioBuffer.getChannelData(c));
  return new Peaks(ch, audioBuffer.sampleRate);
}
