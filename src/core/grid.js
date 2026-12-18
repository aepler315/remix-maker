// The beat grid: the one clock every position in a project is measured on.
//
// A position is a single number in beats (spec "Position storage"): 0 is the
// first beat in song.json's `beats` array, 1.75 is three quarters of the way
// from beat 1 to beat 2. Its time comes from linear interpolation between the
// two surrounding beat timestamps, so fractional placements stay correct
// through tempo drift and through any later grid correction (the beats move,
// the stored positions do not).
//
// Outside the grid, positions extrapolate with the nearest beat interval, so a
// pickup before beat 0 or a tail after the last beat still has a time.

/** Positions closer than this are the same position (unique voice+pos, cursor hits). */
export const POS_EPSILON = 1e-6;

/** Canonical stored form of a position: rounded so float noise from fraction
 *  arithmetic (1/3 + 1/3 + 1/3) cannot make two "equal" positions differ. */
export function canonicalPos(pos) {
  const r = Math.round(pos * 1e9) / 1e9;
  return Object.is(r, -0) ? 0 : r;
}

export function samePos(a, b) {
  return Math.abs(a - b) < POS_EPSILON;
}

export class BeatGrid {
  /** @param {Array<{t: number, downbeat: boolean}>} beats ascending, at least 2 */
  constructor(beats) {
    if (!Array.isArray(beats) || beats.length < 2) throw new Error('BeatGrid needs at least two beats');
    this.beats = beats.map((b) => ({ t: +b.t, downbeat: !!b.downbeat }));
    for (let i = 1; i < this.beats.length; i++) {
      if (!(this.beats[i].t > this.beats[i - 1].t)) throw new Error(`Beat ${i} is not after beat ${i - 1}`);
    }
    this.times = Float64Array.from(this.beats, (b) => b.t);
    this._bars = null;
  }

  get count() { return this.times.length; }
  /** Last valid integer position. */
  get lastPos() { return this.times.length - 1; }

  /** Seconds per beat at a position (the interval containing it). */
  periodAt(pos) {
    const n = this.times.length;
    const i = Math.max(0, Math.min(n - 2, Math.floor(pos)));
    return this.times[i + 1] - this.times[i];
  }

  /** Song time in seconds of a position in beats. */
  timeAt(pos) {
    const n = this.times.length;
    if (pos <= 0) return this.times[0] + pos * (this.times[1] - this.times[0]);
    if (pos >= n - 1) return this.times[n - 1] + (pos - (n - 1)) * (this.times[n - 1] - this.times[n - 2]);
    const i = Math.floor(pos);
    const f = pos - i;
    return this.times[i] + f * (this.times[i + 1] - this.times[i]);
  }

  /** Position in beats of a song time in seconds (inverse of timeAt). */
  posAt(t) {
    const T = this.times, n = T.length;
    if (t <= T[0]) return (t - T[0]) / (T[1] - T[0]);
    if (t >= T[n - 1]) return n - 1 + (t - T[n - 1]) / (T[n - 1] - T[n - 2]);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (T[mid] <= t) lo = mid; else hi = mid;
    }
    return lo + (t - T[lo]) / (T[lo + 1] - T[lo]);
  }

  /** Milliseconds spanned by `beats` beats starting at `pos` (for ms readouts). */
  msBetween(fromPos, toPos) {
    return (this.timeAt(toPos) - this.timeAt(fromPos)) * 1000;
  }

  /**
   * Bars, drawn from the downbeat flags (no global time signature: a 2/4 bar
   * slipped into 4/4 is just a bar with meter 2). Beats before the first
   * downbeat form a pickup bar with number 0.
   * @returns {Array<{index: number, number: number, startPos: number, endPos: number, meter: number, pickup: boolean}>}
   */
  bars() {
    if (this._bars) return this._bars;
    const down = [];
    for (let i = 0; i < this.beats.length; i++) if (this.beats[i].downbeat) down.push(i);
    const bars = [];
    if (!down.length) {
      // No downbeat information: one long bar per four beats, flagged as guessed.
      for (let s = 0; s < this.beats.length - 1; s += 4) {
        bars.push({ index: bars.length, number: bars.length + 1, startPos: s, endPos: Math.min(s + 4, this.lastPos), meter: 4, pickup: false });
      }
      this._bars = bars;
      return bars;
    }
    if (down[0] > 0) bars.push({ index: 0, number: 0, startPos: 0, endPos: down[0], meter: down[0], pickup: true });
    for (let k = 0; k < down.length; k++) {
      const start = down[k];
      const end = k + 1 < down.length ? down[k + 1] : this.lastPos;
      if (end <= start) continue;
      // The final bar may be cut short by the end of the recording; its meter
      // is the previous bar's when it is shorter than that.
      const prevMeter = bars.length ? bars[bars.length - 1].meter : end - start;
      const meter = k + 1 < down.length ? end - start : Math.max(end - start, prevMeter);
      bars.push({ index: bars.length, number: bars.length + (bars[0]?.pickup ? 0 : 1), startPos: start, endPos: end, meter, pickup: false });
    }
    this._bars = bars;
    return bars;
  }

  /** The bar containing a position (clamped to the first/last bar). */
  barAt(pos) {
    const bars = this.bars();
    let lo = 0, hi = bars.length - 1;
    if (pos < bars[0].startPos) return bars[0];
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid].startPos <= pos + POS_EPSILON) lo = mid; else hi = mid - 1;
    }
    return bars[lo];
  }

  /** Nearest multiple of 1/subdivision of a beat. */
  static snap(pos, subdivision = 1) {
    return canonicalPos(Math.round(pos * subdivision) / subdivision);
  }
}

/** The section containing a position, or null. Sections use beat positions
 *  [start_beat, end_beat). */
export function sectionAt(sections, pos) {
  if (!sections?.length) return null;
  for (const s of sections) if (pos >= s.start_beat - POS_EPSILON && pos < s.end_beat - POS_EPSILON) return s;
  const last = sections[sections.length - 1];
  return pos >= last.end_beat - POS_EPSILON ? last : (pos < sections[0].start_beat ? sections[0] : null);
}

/** Index of the section containing a position, or -1. */
export function sectionIndexAt(sections, pos) {
  const s = sectionAt(sections, pos);
  return s ? sections.indexOf(s) : -1;
}
