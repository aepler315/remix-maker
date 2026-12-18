// Vocal lane layout (spec "Layout"): one lane per voice in use plus the
// active voice, stacked and numbered. Lanes share a height budget so the
// waveform keeps most of the timeline; when there are too many voices for
// full-height lanes, the inactive ones shrink to thin strips and the active
// one keeps a usable height.

/**
 * Voices that get a lane: every voice holding an event, plus the active one
 * (so the user sees where the next placement goes), ascending.
 * @param {number[]} inUse sorted voice numbers from voicesInUse()
 * @param {number} active
 * @returns {number[]}
 */
export function laneVoices(inUse, active) {
  if (!Number.isInteger(active) || active < 1 || inUse.includes(active)) return inUse.slice();
  const out = inUse.slice();
  let i = 0;
  while (i < out.length && out[i] < active) i++;
  out.splice(i, 0, active);
  return out;
}

/**
 * Pixel height of each lane.
 * @param {number} count number of lanes
 * @param {number} activeIndex index of the active lane (-1 for none)
 * @param {{ budget: number, full?: number, min?: number, strip?: number }} opts
 *   budget: px available to all lanes; full: preferred lane height; min: the
 *   smallest height that still reads as a lane (block labels fit); strip: the
 *   thinnest inactive strip.
 * @returns {number[]} whole pixels; may exceed the budget only when even
 *   strips do not fit (the caller lets the waveform shrink to its minimum)
 */
export function laneHeights(count, activeIndex, { budget, full = 44, min = 24, strip = 6 } = {}) {
  const out = new Array(count);
  if (!count) return out;
  const b = Math.max(0, budget);
  if (count * full <= b) return out.fill(full);
  if (activeIndex < 0) return out.fill(Math.max(strip, Math.floor(b / count)));
  // Not every lane fits at full height: the active lane (where the loop
  // places) keeps its working height first and the others share the rest,
  // becoming strips below `min`. Splitting evenly instead would leave the
  // active lane as cramped as all the others exactly when there are many.
  let activeH = Math.min(full, Math.max(min, Math.floor(b * 0.35)));
  // When the strips need the room, the active lane gives it up first (down to
  // a strip), so the total only overflows when even all-strips would.
  activeH = Math.max(strip, Math.min(activeH, b - (count - 1) * strip));
  const rest = Math.max(strip, Math.min(full, Math.floor((b - activeH) / (count - 1))));
  for (let i = 0; i < count; i++) out[i] = i === activeIndex ? activeH : rest;
  return out;
}
