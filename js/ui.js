// Icons, dialogs, menus and toasts.

import { el } from './util.js';

const P = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.8-1.3"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  note: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/>',
  tag: '<path d="M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.3"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6"/>',
  pin: '<path d="M12 17v5M9 3h6l-1 7 4 3v2H6v-2l4-3z"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>',
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  back: '<path d="M15 18l-6-6 6-6"/>',
  chev: '<path d="M9 18l6-6-6-6"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>',
  clip: '<path d="M21.4 11.1l-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5"/>',
  sync: '<path d="M21 12a9 9 0 0 1-15.5 6.2M3 12a9 9 0 0 1 15.5-6.2"/><path d="M21 3v6h-6M3 21v-6h6"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  x: '<path d="M18 6L6 18M6 6l12 12"/>',
  ul: '<path d="M9 6h12M9 12h12M9 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
  ol: '<path d="M10 6h11M10 12h11M10 18h11M4 4v4M3 18h3l-3 3h3"/>',
  todo: '<rect x="3" y="4" width="6" height="6" rx="1"/><path d="M4.5 7l1 1 2-2M13 7h8M13 17h8"/><rect x="3" y="14" width="6" height="6" rx="1"/>',
  quote: '<path d="M7 7h4v4c0 3-2 5-4 6M15 7h4v4c0 3-2 5-4 6"/>',
  code: '<path d="M16 18l6-6-6-6M8 6l-6 6 6 6"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  hr: '<path d="M3 12h18"/>',
  mark: '<path d="M9 11l-6 6v3h9l3-3M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9a5 5 0 0 0 0 10h3"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 4v16"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  move: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M10 13h6M13 10l3 3-3 3"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
  restore: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  eraser: '<path d="M20 20H9L4 15l10-10 7 7-6 6M7 12l6 6"/>',
  print: '<path d="M6 9V3h12v6M6 18H4v-7h16v7h-2M6 14h12v7H6z"/>',
};

export function svg(name, cls = '') {
  return `<svg class="i ${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[name] || ''}</svg>`;
}
export function icon(name, cls) { return el('span', { class: 'ic', html: svg(name, cls) }); }

export function iconBtn(name, title, onclick, cls = '') {
  return el('button', { class: 'icon-btn ' + cls, type: 'button', title, 'aria-label': title, onclick, html: svg(name) });
}

// ---------- toast ----------
let toastTimer = null;
export function toast(msg, opts = {}) {
  const t = document.getElementById('toast');
  t.replaceChildren(el('span', { text: msg }));
  if (opts.action) t.append(el('button', { class: 'link', text: opts.action.label, onclick: () => { t.hidden = true; opts.action.run(); } }));
  t.className = 'toast' + (opts.error ? ' error' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, opts.ms || (opts.error ? 6000 : 3000));
}
export function errorToast(e) {
  console.error(e);
  toast(e && e.message ? e.message : String(e), { error: true });
}

// ---------- menu ----------
let openMenu = null;
export function closeMenu() { if (openMenu) { openMenu.remove(); openMenu = null; } }
export function menu(anchor, items) {
  closeMenu();
  const m = el('div', { class: 'menu', role: 'menu' });
  for (const it of items) {
    if (!it) continue;
    if (it === '-') { m.append(el('div', { class: 'menu-sep' })); continue; }
    if (it.header) { m.append(el('div', { class: 'menu-head', text: it.header })); continue; }
    m.append(el('button', {
      class: 'menu-item' + (it.danger ? ' danger' : ''), role: 'menuitem', type: 'button', disabled: !!it.disabled,
      onclick: e => { e.stopPropagation(); closeMenu(); it.action(); },
    }, it.icon ? icon(it.icon) : el('span', { class: 'ic' }), el('span', { text: it.label })));
  }
  document.body.append(m);
  const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const mw = m.offsetWidth, mh = m.offsetHeight;
  let x = r.left, y = r.bottom + 4;
  if (x + mw > innerWidth - 8) x = Math.max(8, r.right - mw);
  if (y + mh > innerHeight - 8) y = Math.max(8, r.top - mh - 4);
  m.style.left = x + 'px'; m.style.top = y + 'px';
  openMenu = m;
  const first = m.querySelector('button:not([disabled])');
  if (first) first.focus({ preventScroll: true });
  m.addEventListener('keydown', e => {
    const btns = [...m.querySelectorAll('button:not([disabled])')];
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1) % btns.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
    if (e.key === 'Escape') closeMenu();
  });
  return m;
}
document.addEventListener('pointerdown', e => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);
addEventListener('resize', closeMenu);

// ---------- dialogs ----------
// fields: [{name, label, type, value, placeholder, autocomplete, options:[{value,label}], hint}]
// validate(values) may be async and returns an error message, or nothing when all is well.
export function dialog({ title, intro, body, fields = [], ok = 'OK', cancel = 'Cancel', danger = false, validate, wide = false }) {
  return new Promise(resolve => {
    const d = el('dialog', { class: 'dlg' + (wide ? ' wide' : '') });
    const err = el('div', { class: 'dlg-err', role: 'alert' });
    const inputs = {};
    const form = el('form', { class: 'dlg-form', novalidate: true });
    form.append(el('h2', { text: title }));
    if (intro) form.append(typeof intro === 'string' ? el('p', { class: 'dlg-intro', text: intro }) : intro);
    for (const f of fields) {
      let input;
      if (f.type === 'select') {
        input = el('select', { name: f.name }, f.options.map(o => el('option', { value: o.value, text: o.label, selected: o.value === f.value })));
      } else if (f.type === 'checkbox') {
        input = el('input', { type: 'checkbox', name: f.name, checked: !!f.value });
      } else {
        input = el('input', { type: f.type || 'text', name: f.name, placeholder: f.placeholder || '', autocomplete: f.autocomplete || 'off', spellcheck: 'false' });
        input.value = f.value || '';
      }
      inputs[f.name] = input;
      const lab = el('label', { class: 'field' + (f.type === 'checkbox' ? ' check' : '') },
        f.type === 'checkbox' ? [input, el('span', { text: f.label })] : [el('span', { text: f.label }), input]);
      form.append(lab);
      if (f.hint) form.append(el('p', { class: 'field-hint', text: f.hint }));
    }
    if (body) form.append(body);
    form.append(err);
    const okBtn = el('button', { type: 'submit', class: 'btn ' + (danger ? 'danger' : 'primary'), text: ok });
    const actions = el('div', { class: 'dlg-actions' });
    if (cancel) actions.append(el('button', { type: 'button', class: 'btn', text: cancel, onclick: () => finish(null) }));
    if (ok) actions.append(okBtn);
    form.append(actions);
    d.append(form);
    document.body.append(d);
    let done = false;
    function finish(v) { if (done) return; done = true; d.close(); d.remove(); resolve(v); }
    d.addEventListener('cancel', e => { e.preventDefault(); finish(null); });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const values = {};
      for (const [k, i] of Object.entries(inputs)) values[k] = i.type === 'checkbox' ? i.checked : i.value;
      if (validate) {
        okBtn.disabled = true; const label = okBtn.textContent; okBtn.textContent = 'Please wait…';
        let msg;
        try { msg = await validate(values); } catch (ex) { msg = ex.message || String(ex); }
        okBtn.disabled = false; okBtn.textContent = label;
        if (msg) { err.textContent = msg; return; }
      }
      finish(values);
    });
    d.showModal();
    const first = form.querySelector('input,select');
    if (first) { first.focus(); if (first.select) first.select(); }
  });
}

export async function confirmDlg(title, message, ok = 'OK', danger = false) {
  return !!(await dialog({ title, intro: message, ok, danger }));
}

export async function promptDlg(title, label, value = '', ok = 'Save') {
  const v = await dialog({ title, fields: [{ name: 'v', label, value }], ok, validate: x => (x.v.trim() ? '' : 'Please enter a name.') });
  return v ? v.v.trim() : null;
}

export async function newPasswordDlg(title, what) {
  const warn = el('div', { class: 'warn' },
    el('strong', { text: 'Keep this password safe. ' }),
    'If it is forgotten, these notes cannot be opened again: not by this app, not by Dropbox, not by anyone. The password is never stored.');
  const v = await dialog({
    title,
    intro: `${what} will be encrypted on this device before it is saved or synced.`,
    body: warn,
    fields: [
      { name: 'pw', label: 'Password', type: 'password', autocomplete: 'new-password' },
      { name: 'pw2', label: 'Repeat password', type: 'password', autocomplete: 'new-password' },
      { name: 'hint', label: 'Hint (optional, not secret: it is stored in clear)', placeholder: 'Something only you would understand' },
    ],
    ok: 'Lock',
    validate: x => {
      if (x.pw.length < 8) return 'Use at least 8 characters. A short phrase is easiest to remember.';
      if (x.pw !== x.pw2) return 'The two passwords do not match.';
      if (x.hint && x.hint.toLowerCase().includes(x.pw.toLowerCase())) return 'The hint must not contain the password.';
      return '';
    },
  });
  return v ? { password: v.pw, hint: v.hint.trim() } : null;
}
