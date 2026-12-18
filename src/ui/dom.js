// Minimal DOM helpers. No framework: screens build their DOM once with h()
// and update the few nodes that change; canvases redraw on demand.

/**
 * h('button.primary', { onclick, title: 'Place' }, 'Place next')
 * The tag may carry .classes and a #id. Props starting with "on" become
 * listeners; `style` may be an object; `dataset` an object; everything else
 * is set as a property when it exists on the element, otherwise as an attribute.
 */
export function h(tag, props = null, ...children) {
  const m = /^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i.exec(tag);
  const el = document.createElement(m?.[1] || 'div');
  for (const part of (m?.[2] || '').match(/[.#][\w-]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1)); else el.id = part.slice(1);
  }
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'class') el.className = v;
      else if (k in el && typeof el[k] !== 'function') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

/** addEventListener that returns its own remover. */
export function on(target, type, fn, opts) {
  target.addEventListener(type, fn, opts);
  return () => target.removeEventListener(type, fn, opts);
}

/** Collects removers so a screen can undo everything it set up in unmount(). */
export class Disposer {
  constructor() { this.fns = []; }
  add(fn) { if (typeof fn === 'function') this.fns.push(fn); return fn; }
  on(target, type, fn, opts) { return this.add(on(target, type, fn, opts)); }
  dispose() { for (const fn of this.fns.splice(0).reverse()) { try { fn(); } catch (e) { console.error(e); } } }
}

/** A canvas that tracks its CSS size and devicePixelRatio. onResize(ctx, w, h)
 *  receives CSS pixels; the context is pre-scaled. */
export function autoCanvas(canvas, onResize) {
  const ctx = canvas.getContext('2d');
  let w = 0, hgt = 0;
  const fit = () => {
    const r = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    w = Math.max(1, Math.round(r.width)); hgt = Math.max(1, Math.round(r.height));
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(hgt * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    onResize?.(ctx, w, hgt);
  };
  const ro = new ResizeObserver(fit);
  ro.observe(canvas);
  fit();
  return { ctx, get width() { return w; }, get height() { return hgt; }, refit: fit, dispose: () => ro.disconnect() };
}

/** Coalesces many redraw requests into one per animation frame. */
export function rafThrottle(fn) {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; fn(); });
  };
}

/** Short status toast in the corner. kind: 'info' | 'warn' | 'error'. */
export function toast(message, kind = 'info', ms = 2600) {
  let host = document.getElementById('toasts');
  if (!host) { host = h('div#toasts'); document.body.append(host); }
  const t = h(`div.toast.${kind}`, null, message);
  host.append(t);
  setTimeout(() => t.classList.add('out'), ms);
  setTimeout(() => t.remove(), ms + 400);
}

export function fmtTime(sec) {
  if (!Number.isFinite(sec)) return '–';
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(2).padStart(5, '0')}`;
}

const loadedCss = new Set();
/** Adds a stylesheet <link> once (screens load their own CSS: loadCss(new URL('./x.css', import.meta.url))). */
export function loadCss(href) {
  const url = String(href);
  if (loadedCss.has(url)) return;
  loadedCss.add(url);
  document.head.append(h('link', { rel: 'stylesheet', href: url }));
}
