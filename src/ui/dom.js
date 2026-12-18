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
      else if (k === 'style' && typeof v === 'object') {
        // Object.assign on a CSSStyleDeclaration silently drops custom
        // properties ('--clip-color'); only setProperty sets those.
        for (const p in v) {
          if (v[p] == null) continue;
          if (p.startsWith('--')) el.style.setProperty(p, String(v[p])); else el.style[p] = v[p];
        }
      }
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

/** Replace an element's children, with h()'s rules: null/false skipped,
 *  arrays flattened, strings as text (native append would print "null"). */
export function fill(el, ...children) {
  clear(el);
  append(el, children);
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
const pendingCss = new Set();
/** Adds a stylesheet <link> once (screens load their own CSS: loadCss(new URL('./x.css', import.meta.url))). */
export function loadCss(href) {
  const url = String(href);
  if (loadedCss.has(url)) return;
  loadedCss.add(url);
  const link = h('link', { rel: 'stylesheet', href: url });
  const p = new Promise((resolve) => { link.onload = resolve; link.onerror = resolve; });
  pendingCss.add(p);
  p.then(() => pendingCss.delete(p));
  document.head.append(link);
}

/** Resolves once every stylesheet loadCss has added so far is loaded (or
 *  failed). The shell waits on it before mounting a screen, so a screen never
 *  lays out (or sizes its canvases) without its CSS. */
export function cssReady() {
  return pendingCss.size ? Promise.all([...pendingCss]) : Promise.resolve();
}

/**
 * A modal dialog. actions: [{ label, value, kind: 'primary'|'danger'|'' }].
 * Resolves the chosen action's value, or null on Esc / backdrop click.
 * Focus starts on the last action (the confirming one) unless it is 'danger',
 * so Enter never deletes by accident.
 */
export function modal({ title, body = null, actions = [{ label: 'OK', value: true, kind: 'primary' }] }) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const buttons = actions.map((a) => h(`button.btn${a.kind ? `.${a.kind}` : ''}`, { onclick: () => close(a.value), dataset: { value: String(a.value) } }, a.label));
    const box = h('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('h2', null, title), body, h('div.row.modal-actions', null, h('span.spacer'), buttons));
    const back = h('div.modal-backdrop', { onmousedown: (e) => { if (e.target === back) close(null); } }, box);
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); }
      if (e.key === 'Tab') { // keep focus inside the dialog
        const f = buttons;
        const i = f.indexOf(document.activeElement);
        e.preventDefault();
        f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
      }
    };
    function close(v) {
      document.removeEventListener('keydown', onKey, true);
      back.remove();
      prevFocus?.focus?.();
      resolve(v);
    }
    document.addEventListener('keydown', onKey, true);
    document.body.append(back);
    const safe = actions.findIndex((a) => a.kind !== 'danger' && a.value === null);
    const focusIdx = actions[actions.length - 1]?.kind === 'danger' ? (safe >= 0 ? safe : 0) : actions.length - 1;
    buttons[focusIdx]?.focus();
  });
}

/** Yes/no confirmation. Resolves true only for the confirming button. */
export async function confirmDialog({ title, message, okLabel = 'OK', cancelLabel = 'Cancel', danger = false }) {
  const v = await modal({
    title,
    body: typeof message === 'string' ? h('p.muted', null, message) : message,
    actions: [{ label: cancelLabel, value: null }, { label: okLabel, value: true, kind: danger ? 'danger' : 'primary' }],
  });
  return v === true;
}

/** Save a Blob as a download. */
export function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: fileName, style: { display: 'none' } });
  document.body.append(a);
  a.click();
  a.remove();
  // Revoking at once can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/**
 * Turn an element into a file drop target with a real <input type=file>
 * inside (clicking the element opens the picker; tests can set files on the
 * input). onFiles(File[]) gets the picked or dropped files that match accept.
 * @returns {{ input: HTMLInputElement, dispose(): void }}
 */
export function fileDrop(el, { accept = '', multiple = false, onFiles, id = null }) {
  const input = h('input.file-input', { type: 'file', accept, multiple, tabIndex: -1 });
  if (id) input.id = id;
  el.append(input);
  el.classList.add('dropzone');
  if (!el.hasAttribute('tabindex')) el.tabIndex = 0;
  const exts = accept.split(',').map((s) => s.trim().toLowerCase()).filter((s) => s.startsWith('.'));
  const mimes = accept.split(',').map((s) => s.trim().toLowerCase()).filter((s) => s.includes('/'));
  const ok = (f) => !accept || exts.some((x) => f.name.toLowerCase().endsWith(x))
    || mimes.some((m) => (m.endsWith('/*') ? f.type.startsWith(m.slice(0, -1)) : f.type === m));
  const give = (list) => {
    const files = [...list].filter(ok);
    if (list.length && !files.length) { toast(`Not a supported file (${accept})`, 'warn'); return; }
    if (files.length) onFiles(multiple ? files : files.slice(0, 1));
  };
  const d = new Disposer();
  d.on(el, 'click', (e) => { if (e.target === input || e.target.closest('button, a, input, textarea, select')) return; input.click(); });
  d.on(el, 'keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === el) { e.preventDefault(); input.click(); } });
  d.on(input, 'change', () => { give(input.files); input.value = ''; });
  let depth = 0;
  d.on(el, 'dragenter', (e) => { e.preventDefault(); depth++; el.classList.add('over'); });
  d.on(el, 'dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  d.on(el, 'dragleave', () => { if (--depth <= 0) { depth = 0; el.classList.remove('over'); } });
  d.on(el, 'drop', (e) => { e.preventDefault(); depth = 0; el.classList.remove('over'); give(e.dataTransfer.files); });
  return { input, dispose: () => d.dispose() };
}

/** 20878058 -> "20.9 MB". */
export function fmtBytes(n) {
  if (!(n >= 0)) return '–';
  if (n < 1000) return `${n} B`;
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)} KB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)} MB`;
  return `${(n / 1e9).toFixed(2)} GB`;
}

/** A past time as "just now", "5 min ago", "yesterday 14:05", or a date. */
export function fmtAgo(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return '–';
  const s = Math.max(0, (now - ms) / 1000);
  const d = new Date(ms);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  if (ms >= today.getTime()) return `today ${hm}`;
  if (ms >= today.getTime() - 86400000) return `yesterday ${hm}`;
  return d.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
}
