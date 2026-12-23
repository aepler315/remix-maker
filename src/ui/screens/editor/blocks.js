// Placement blocks in the vocal lanes (spec "Layout", UI.md "Look"), drawn
// on the timeline's static layer and hit-tested from the rectangles of the
// last draw.
//
// A place block spans its fitted length, audio start to audio end (or to a
// hard rest's cut), so what the user sees is what plays: the lead-in before
// the anchor is drawn lighter, the anchor (the beat it lands on) gets a tick,
// an Overlap syllable is drawn hollow because it rings over what follows.
// Rests are hatched; hard rests in the warning red. An entry with warnings
// carries an amber dot (the screen shows the list in a DOM tooltip). A
// placement whose fitted render is not ready yet (it plays the instant
// detuned preview) is drawn paler with a dashed bottom edge. A recorded hold
// (H) draws a sustain bar along the block's foot, from the anchor to where
// the syllable goes silent, with a notch at the recorded hold's end. A
// placement past the engine's stretch cap is darkened from where its render
// goes silent (renderer.cappedFor) to the end of its slot. A placement with
// semitone ticks (syllable default + its own, pitch.transposeSt) carries a
// small '+2' / '−1' tag in its top right corner, left of the warning dot.
//
// The hit list lives in typed arrays that grow and are reused, so a redraw
// per keypress allocates nothing per block.

import { labelPlacement, holdBar, tickTag } from './rules.js';

const INIT_CAP = 256;
/** A rest block shows the silence up to the next event in its voice, at most this many beats. */
export const REST_SPAN_BEATS = 1;
const KIND_PLACE = 1, KIND_REST = 2;

export class BlockLayer {
  constructor() {
    this.n = 0;
    this.cap = 0;
    this.refs = [];
    /** Plan entries drawn in the last frame (what renderer.ensure keeps fitted). */
    this.visible = [];
    this.stats = { blocks: 0, rests: 0, pending: 0, holds: 0, capped: 0, ticks: 0, ms: 0 };
    this._tagW = new Map();
    this._labelW = new Map();
    this._hatch = new Map();
    this._grow(INIT_CAP);
  }

  _grow(cap) {
    const copy = (Ctor, old) => { const a = new Ctor(cap); if (old) a.set(old.subarray(0, Math.min(old.length, cap))); return a; };
    this.x0 = copy(Float32Array, this.x0);
    this.x1 = copy(Float32Array, this.x1);
    this.y0 = copy(Float32Array, this.y0);
    this.y1 = copy(Float32Array, this.y1);
    this.kind = copy(Uint8Array, this.kind);
    this.warn = copy(Uint8Array, this.warn);
    this.cap = cap;
  }

  _push(kind, x0, x1, y0, y1, ref, warn) {
    if (this.n >= this.cap) this._grow(this.cap * 2);
    const i = this.n++;
    this.kind[i] = kind;
    // Tiny blocks (whole-song zoom, an "of" at 37 ms) stay clickable: the hit
    // box is at least 6 px wide around the block.
    if (x1 - x0 < 6) { const c = (x0 + x1) / 2; x0 = c - 3; x1 = c + 3; }
    this.x0[i] = x0; this.x1[i] = x1; this.y0[i] = y0; this.y1[i] = y1;
    this.warn[i] = warn ? 1 : 0;
    this.refs[i] = ref;
  }

  /**
   * Topmost block under (x, y), or null.
   * @returns {{ index: number, kind: 'place'|'rest', ref: object, x0: number, x1: number, y0: number, y1: number, warn: boolean }|null}
   */
  hit(x, y) {
    for (let i = this.n - 1; i >= 0; i--) {
      if (x >= this.x0[i] && x < this.x1[i] && y >= this.y0[i] && y < this.y1[i]) return this.at(i);
    }
    return null;
  }

  at(i) {
    if (i < 0 || i >= this.n) return null;
    return {
      index: i, kind: this.kind[i] === KIND_PLACE ? 'place' : 'rest', ref: this.refs[i],
      x0: this.x0[i], x1: this.x1[i], y0: this.y0[i], y1: this.y1[i], warn: this.warn[i] === 1,
    };
  }

  /** True when a place block of `voice` from the last draw overlaps x in [xa, xb). Allocates nothing. */
  placeOverlaps(voice, xa, xb) {
    for (let i = 0; i < this.n; i++) {
      if (this.kind[i] === KIND_PLACE && this.refs[i].voice === voice && this.x1[i] > xa && this.x0[i] < xb) return true;
    }
    return false;
  }

  /** Every hit rectangle of the last draw (debug and e2e). */
  list() {
    const out = [];
    for (let i = 0; i < this.n; i++) out.push(this.at(i));
    return out;
  }

  _hatchFor(ctx, color) {
    let p = this._hatch.get(color);
    if (p) return p;
    const c = document.createElement('canvas');
    c.width = c.height = 8;
    const g = c.getContext('2d');
    g.strokeStyle = color;
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(-2, 10); g.lineTo(10, -2);
    g.moveTo(-2, 2); g.lineTo(2, -2);
    g.moveTo(6, 10); g.lineTo(10, 6);
    g.stroke();
    p = ctx.createPattern(c, 'repeat');
    this._hatch.set(color, p);
    return p;
  }

  _textW(ctx, s) {
    let w = this._labelW.get(s);
    if (w === undefined) { w = ctx.measureText(s).width; this._labelW.set(s, w); }
    return w;
  }

  /**
   * Draw every block of the visible range.
   * @param {CanvasRenderingContext2D} ctx CSS px, DPR applied
   * @param {import('../../canvas/timeline.js').TimelineView} v
   * @param {{ plan: object[], events: object[], grid: object, lanes: Map<number, {y: number, h: number}>,
   *   colorOf: (clipId: string) => string, labelOf: (sid: string) => string, colors: object,
   *   selected: {voice: number, pos: number}|null, dimKeys: Set<string>|null,
   *   isFitted?: (entry: object) => boolean, cappedOf?: (entry: object) => object|null }} o
   *   isFitted: false draws the block as still fitting; cappedOf: renderer.cappedFor's answer
   */
  draw(ctx, v, o) {
    const t = performance.now();
    this.n = 0;
    this.visible.length = 0;
    const { plan, events, grid, lanes, colors } = o;
    const W = v.width;
    const t0 = v.t0, t1 = v.t1;
    const inset = v.laneLabelInset;
    const sel = o.selected;
    let selRect = null;
    let rests = 0;
    let pendingN = 0, holdsN = 0, cappedN = 0, ticksN = 0;
    const fontFull = `600 11px ${colors.font}`, fontSmall = `600 9px ${colors.font}`;
    ctx.textBaseline = 'middle';
    ctx.font = fontFull;

    // Rests first: a placement drawn after them stays on top. Walk backward
    // from just past the view so the next event in each voice is known.
    if (events.length) {
      const p0 = grid.posAt(t0) - REST_SPAN_BEATS - 1, p1 = grid.posAt(t1) + REST_SPAN_BEATS + 1;
      let hi = upper(events, p1);
      const nextByVoice = this._nextByVoice || (this._nextByVoice = new Map());
      nextByVoice.clear();
      for (let i = hi - 1; i >= 0; i--) {
        const e = events[i];
        if (e.pos < p0) break;
        const next = nextByVoice.get(e.voice);
        nextByVoice.set(e.voice, e.pos);
        if (e.type !== 'rest') continue;
        const lane = lanes.get(e.voice);
        if (!lane || lane.h < 2) continue;
        const end = Math.min(next ?? Infinity, e.pos + REST_SPAN_BEATS);
        const ta = grid.timeAt(e.pos), tb = grid.timeAt(end);
        if (tb < t0 || ta > t1) continue;
        let x0 = v.timeToX(ta), x1 = Math.max(x0 + 8, v.timeToX(tb));
        const pad = lane.h >= 14 ? 3 : 1;
        const y = lane.y + pad, hh = lane.h - 2 * pad;
        const color = e.hard ? colors.bad : colors.muted;
        ctx.fillStyle = 'rgba(15, 17, 22, 0.55)';
        ctx.fillRect(x0, y, x1 - x0, hh);
        ctx.fillStyle = this._hatchFor(ctx, e.hard ? 'rgba(255, 107, 107, 0.55)' : 'rgba(138, 147, 166, 0.45)');
        ctx.fillRect(x0, y, x1 - x0, hh);
        ctx.fillStyle = color;
        ctx.fillRect(x0, y, e.hard ? 3 : 2, hh);
        if (hh >= 12 && x1 - x0 > 34) {
          const s = e.hard ? 'hard' : 'rest';
          ctx.fillStyle = color;
          ctx.fillText(s, Math.max(x0 + 6, inset + 2), y + hh / 2 + 0.5);
        }
        if (sel && sel.voice === e.voice && Math.abs(sel.pos - e.pos) < 1e-6) selRect = [x0, y, x1 - x0, hh];
        this._push(KIND_REST, x0, x1, y, y + hh, e, false);
        rests++;
      }
    }

    // Silence between a syllable and the next event in its voice, drawn as a
    // rest. It is not an event: nothing to select, and a click moves the cursor.
    let gaps = 0;
    {
      const ends = this._endByVoice || (this._endByVoice = new Map());
      ends.clear();
      let pi = 0;
      for (let i = 0; i < events.length; i++) {
        const e = events[i];
        const entry = pi < plan.length && plan[pi].eventIndex === i ? plan[pi++] : null;
        if (e.type === 'place' && !entry) continue;
        const from = ends.get(e.voice);
        const to = entry ? (entry.missing ? entry.anchorTime : entry.audioStart) : from !== undefined ? grid.timeAt(e.pos) : 0;
        if (from !== undefined && to > from && from <= t1 && to >= t0) {
          const lane = lanes.get(e.voice);
          const x0 = v.timeToX(from), x1 = v.timeToX(to);
          if (lane && lane.h >= 2 && x1 - x0 >= 3) {
            const pad = lane.h >= 14 ? 3 : 1;
            const y = lane.y + pad, hh = lane.h - 2 * pad;
            ctx.fillStyle = this._hatchFor(ctx, 'rgba(138, 147, 166, 0.22)');
            ctx.fillRect(x0 + 1, y, x1 - x0 - 2, hh);
            const lx = Math.max(x0 + 6, inset + 2);
            if (hh >= 12 && x1 - lx > 30) { ctx.fillStyle = colors.muted; ctx.fillText('rest', lx, y + hh / 2 + 0.5); }
            gaps++;
          }
        }
        if (entry && !entry.missing) ends.set(e.voice, Math.max(ends.get(e.voice) ?? -Infinity, entry.soundEnd ?? entry.audioEnd));
        else ends.delete(e.voice);
      }
    }
    this.stats.gaps = gaps;

    // Placements, in event order (sorted by position).
    for (let i = 0; i < plan.length; i++) {
      const e = plan[i];
      const lane = lanes.get(e.voice);
      if (!lane || lane.h < 2) continue;
      const ta = e.missing ? grid.timeAt(e.pos) : e.audioStart;
      const tb = e.missing ? ta : (e.soundEnd ?? e.audioEnd);
      if (tb < t0 || ta > t1) continue;
      this.visible.push(e);
      const pad = lane.h >= 14 ? 3 : 1;
      const y = lane.y + pad, hh = lane.h - 2 * pad;
      const xa = v.timeToX(e.missing ? ta : e.anchorTime);
      let x0 = v.timeToX(ta), x1 = v.timeToX(tb);
      if (e.missing) {
        x0 = xa - 6; x1 = xa + 6;
        ctx.strokeStyle = colors.bad;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x0 + 0.75, y + 0.75, 10.5, hh - 1.5);
        if (hh >= 12) { ctx.fillStyle = colors.bad; ctx.fillText('?', x0 + 3, y + hh / 2 + 0.5); }
        this._push(KIND_PLACE, x0, x1, y, y + hh, e, true);
        continue;
      }
      if (x1 - x0 < 1) x1 = x0 + 1;
      const color = o.colorOf(e.clipId);
      const dim = !!o.dimKeys?.has(e.key);
      ctx.globalAlpha = dim ? 0.35 : 1;
      // Lead-in, lighter: it plays before the beat.
      if (xa > x0) {
        ctx.fillStyle = color;
        ctx.globalAlpha = dim ? 0.12 : 0.32;
        ctx.fillRect(x0, y, xa - x0, hh);
        ctx.globalAlpha = dim ? 0.35 : 1;
      }
      const overlap = e.lengthMode === 'overlap';
      if (overlap) {
        ctx.fillStyle = color;
        ctx.globalAlpha = dim ? 0.12 : 0.22;
        ctx.fillRect(xa, y, x1 - xa, hh);
        ctx.globalAlpha = dim ? 0.35 : 1;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(xa + 0.5, y + 0.5, Math.max(0, x1 - xa - 1), hh - 1);
        ctx.setLineDash([]);
      }
      const pending = o.isFitted ? !o.isFitted(e) : false;
      if (pending) pendingN++;
      if (!overlap) {
        ctx.fillStyle = color;
        ctx.globalAlpha = dim ? 0.3 : pending ? 0.5 : 0.82;
        ctx.fillRect(xa, y, x1 - xa, hh);
        ctx.globalAlpha = dim ? 0.35 : 1;
      }
      if (pending && x1 - xa > 4) {
        // Still the instant preview: a dashed bottom edge until the fitted render lands.
        ctx.strokeStyle = colors.text;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(xa + 2, y + hh - 1.25);
        ctx.lineTo(x1 - 1, y + hh - 1.25);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      // Past the stretch cap the render is silent: darken that end of the block.
      const cap = o.cappedOf ? o.cappedOf(e) : null;
      if (cap?.capped && Number.isFinite(cap.audibleSec)) {
        const xs = Math.max(x0, v.timeToX(e.audioStart + cap.audibleSec));
        if (x1 > xs) {
          ctx.globalAlpha = 1;
          ctx.fillStyle = 'rgba(11, 13, 18, 0.62)';
          ctx.fillRect(xs, y, x1 - xs, hh);
          ctx.fillStyle = colors.bad;
          ctx.fillRect(Math.round(xs) - 1, y, 2, hh);
          ctx.globalAlpha = dim ? 0.35 : 1;
        }
        cappedN++;
      }
      // A recorded hold: a sustain bar along the foot to where it goes silent.
      const hb = holdBar(e, grid);
      if (hb) {
        const hx0 = Math.max(x0, v.timeToX(hb.tStart)), hx1 = Math.min(x1, v.timeToX(hb.tEnd));
        const bh = hh >= 14 ? 3 : 2;
        ctx.globalAlpha = dim ? 0.35 : 1;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
        if (hx1 > hx0) ctx.fillRect(hx0, y + hh - bh, hx1 - hx0, bh);
        ctx.fillRect(Math.max(hx0, hx1 - 2), y + hh - bh - 3, 2, bh + 3);
        const xh = v.timeToX(hb.tHold);
        if (xh > hx0 + 2 && xh < hx1 - 2) { ctx.fillStyle = '#0b0d12'; ctx.fillRect(Math.round(xh) - 1, y + hh - bh, 2, bh); }
        holdsN++;
      }
      // Anchor tick: where the syllable lands on the grid.
      ctx.fillStyle = overlap ? color : 'rgba(255, 255, 255, 0.9)';
      ctx.fillRect(Math.round(xa) - 1, y, 2, hh);
      if (hh >= 12) {
        const label = o.labelOf(e.syllableId);
        if (label) {
          const w = this._textW(ctx, label);
          const chipBottom = lane.y + 2 + Math.min(18, lane.h - 4);
          const lp = labelPlacement({ xa, x1, inset, y, hh, w, chipBottom });
          if (lp.fit !== 'none') {
            ctx.fillStyle = overlap ? colors.text : '#0b0d12';
            if (lp.fit === 'small') { ctx.font = fontSmall; ctx.fillText(label, lp.x, lp.y); ctx.font = fontFull; }
            else ctx.fillText(lp.fit === 'full' ? label : label[0], lp.x, lp.y);
          }
        }
      }
      if (e.joinedPrev && hh >= 8) {
        // The seam to the one before: a line with a handle.
        ctx.fillStyle = '#0b0d12';
        ctx.fillRect(Math.round(x0) - 2, y, 4, hh);
        ctx.fillStyle = colors.cursor;
        ctx.fillRect(Math.round(x0) - 1, y, 2, hh);
        ctx.beginPath();
        ctx.arc(Math.round(x0), y + hh - 5, 4, 0, Math.PI * 2);
        ctx.fill();
      }
      const warn = e.warnings && e.warnings.length > 0;
      // Semitone ticks: a small tag at the top right, left of the warning dot.
      const tag = tickTag(e.pitch?.transposeSt);
      if (tag && hh >= 10) {
        ctx.font = fontSmall;
        let tw = this._tagW.get(tag);
        if (tw === undefined) { tw = ctx.measureText(tag).width; this._tagW.set(tag, tw); }
        const right = Math.min(x1, W) - (warn ? 11 : 2);
        const tx = right - tw - 2;
        if (tx >= Math.max(x0, xa) + 2) {
          const th = Math.min(11, hh - 2);
          ctx.globalAlpha = 1;
          ctx.fillStyle = 'rgba(11, 13, 18, 0.78)';
          ctx.fillRect(tx - 1, y + 1, tw + 4, th);
          ctx.fillStyle = colors.text;
          ctx.fillText(tag, tx + 1, y + 1 + th / 2 + 0.5);
          ctx.globalAlpha = dim ? 0.35 : 1;
          ticksN++;
        }
        ctx.font = fontFull;
      }
      if (warn) {
        const cx = Math.min(x1, W) - 5 < x0 + 4 ? (x0 + x1) / 2 : Math.min(x1, W) - 5;
        const cy = y + Math.min(5, hh / 2);
        ctx.beginPath();
        ctx.arc(cx, cy, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = '#0b0d12';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(cx, cy, 2.7, 0, Math.PI * 2);
        ctx.fillStyle = colors.warn;
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      if (sel && sel.voice === e.voice && Math.abs(sel.pos - e.pos) < 1e-6) selRect = [x0, y, x1 - x0, hh];
      this._push(KIND_PLACE, x0, x1, y, y + hh, e, warn);
    }

    if (selRect) {
      ctx.strokeStyle = colors.text;
      ctx.lineWidth = 2;
      ctx.strokeRect(selRect[0] - 1, selRect[1] - 1, selRect[2] + 2, selRect[3] + 2);
    }
    this.stats.blocks = this.visible.length;
    this.stats.rests = rests;
    this.stats.pending = pendingN;
    this.stats.holds = holdsN;
    this.stats.capped = cappedN;
    this.stats.ticks = ticksN;
    this.stats.ms = performance.now() - t;
  }
}

/** Index of the first event with pos > p (events sorted by pos). */
function upper(events, p) {
  let lo = 0, hi = events.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (events[m].pos <= p) lo = m + 1; else hi = m; }
  return lo;
}

/**
 * Outline of a block being dragged, on the dynamic layer.
 * @param {{ t0: number, t1: number, tAnchor: number, lane: {y: number, h: number}, color: string, text: string }} g
 */
export function drawGhost(ctx, v, g) {
  if (!g.lane) return;
  const pad = g.lane.h >= 14 ? 3 : 1;
  const y = g.lane.y + pad, hh = g.lane.h - 2 * pad;
  const x0 = v.timeToX(g.t0), x1 = Math.max(x0 + 6, v.timeToX(g.t1)), xa = v.timeToX(g.tAnchor);
  ctx.fillStyle = g.color;
  ctx.globalAlpha = 0.25;
  ctx.fillRect(x0, y, x1 - x0, hh);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = g.color;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([5, 3]);
  ctx.strokeRect(x0 + 0.75, y + 0.75, x1 - x0 - 1.5, hh - 1.5);
  ctx.setLineDash([]);
  ctx.fillRect(Math.round(xa) - 1, y - 2, 2, hh + 4);
  if (g.text) {
    ctx.font = `600 11px ${v.colors.mono}`;
    ctx.textBaseline = 'bottom';
    const w = ctx.measureText(g.text).width + 10;
    const tx = Math.min(v.width - w - 2, Math.max(2, xa - w / 2));
    const ty = Math.max(v.layout.wave.y + 2, y - 4);
    ctx.fillStyle = 'rgba(15, 17, 22, 0.9)';
    ctx.fillRect(tx, ty - 16, w, 16);
    ctx.fillStyle = v.colors.text;
    ctx.fillText(g.text, tx + 5, ty - 2);
  }
}
