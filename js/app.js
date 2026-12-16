// Vault Notes: app shell, views, search, settings, sync and auto-lock.

import * as V from './vault.js';
import { db, DEVICE } from './db.js';
import { Sync, onSync, setRemote, schedule, run as runSync, fetchFile, forget, evictFiles, pendingCount, idle as syncIdle } from './sync.js';
import { DropboxRemote, beginAuth, finishAuth, loadAuth, clearAuth, redirectUri } from './remote-dropbox.js';
import { MockRemote } from './remote-mock.js';
import { SearchIndex, parseQuery, isEmptyQuery, hasTextQuery, norm } from './search.js';
import { htmlToText, sanitize } from './sanitize.js';
import { Editor } from './editor.js';
import { extractText } from './ocr.js';
import { ZipWriter } from './zip.js';
import { svg, icon, iconBtn, toast, errorToast, menu, dialog, confirmDlg, promptDlg, newPasswordDlg, closeMenu } from './ui.js';
import { $, el, debounce, fmtDate, fmtSize, ago, settings, saveSettings, download, safeFileName, b64 } from './util.js';
import { DROPBOX_APP_KEY } from './config.js';

export const VERSION = '1.1.1';
const MOCK = new URLSearchParams(location.search).get('mock') === '1';
const isImage = t => /^image\/(png|jpe?g|gif|webp|bmp|avif)$/.test(t || '');

const A = {
  view: { kind: 'all' },
  noteId: null,
  q: '',
  tab: 'notes',
  scopeOnly: false,
  limit: 300,
  set: settings(),
};
const index = new SearchIndex();
let editor;

// ---------- index ----------

function docFor(id) {
  const p = V.S.plain.get(id);
  return {
    id, title: p.title, tags: p.tags, body: htmlToText(p.html),
    atts: p.atts.filter(a => !a.detached).map(a => ({ id: a.id, name: a.name, type: a.type, text: a.ocr || '' })),
  };
}
function indexNote(id) {
  if (V.isReadable(id)) index.add(docFor(id)); else index.remove(id);
}
async function rebuildIndex() {
  for (const id of [...index.docs.keys()]) if (!V.isReadable(id)) index.remove(id);
  const ids = [...V.S.plain.keys()];
  for (let i = 0; i < ids.length; i++) {
    index.add(docFor(ids[i]));
    if (i % 150 === 149) await new Promise(r => setTimeout(r, 0));
  }
}

// ---------- rendering ----------

let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderNav(); renderList(); renderTagList(); });
}

function counts() {
  let all = 0, pinned = 0, trash = 0, locked = 0;
  const byNb = new Map();
  for (const r of V.S.notes.values()) {
    if (r.trashed) { trash++; continue; }
    all++;
    if (r.pinned) pinned++;
    if (!V.isReadable(r.id)) locked++;
    byNb.set(r.notebookId, (byNb.get(r.notebookId) || 0) + 1);
  }
  return { all, pinned, trash, locked, byNb };
}

function navItem(kind, id, label, iconName, count, extra = {}) {
  const active = A.view.kind === kind && (A.view.id || null) === (id || null) && !A.q;
  return el('button', {
    class: 'nav-item' + (active ? ' active' : ''), type: 'button',
    onclick: () => setView({ kind, id }),
    oncontextmenu: extra.menu ? e => { e.preventDefault(); extra.menu({ x: e.clientX, y: e.clientY }); } : null,
  }, icon(iconName), el('span', { class: 'nav-label', text: label }), count ? el('span', { class: 'count', text: String(count) }) : null);
}

function collapsed() { try { return new Set(JSON.parse(localStorage.getItem('vn.collapsed') || '[]')); } catch { return new Set(); } }
function toggleCollapsed(id) {
  const c = collapsed();
  if (c.has(id)) c.delete(id); else c.add(id);
  localStorage.setItem('vn.collapsed', JSON.stringify([...c]));
  render();
}

function nbSorted(parentId) {
  return [...V.S.notebooks.values()].filter(n => !n.trashed && (n.parentId || null) === parentId && (parentId === null || V.S.notebooks.has(parentId)))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
}
function rootNotebooks() {
  // Top level, plus any whose parent has gone (deleted on another device)
  return [...V.S.notebooks.values()].filter(n => !n.trashed && (!n.parentId || !V.S.notebooks.has(n.parentId) || V.S.notebooks.get(n.parentId).trashed))
    .sort((a, b) => (a.id === V.INBOX ? -1 : b.id === V.INBOX ? 1 : a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })));
}

function renderNav() {
  const c = counts();
  const col = collapsed();
  const nav = $('#navList');
  const tree = el('div', { class: 'tree' });
  const addRows = (nbs, depth) => {
    for (const nb of nbs) {
      const kids = nbSorted(nb.id);
      const total = [...V.descendants(nb.id)].reduce((s, id) => s + (c.byNb.get(id) || 0), 0);
      const isOpen = !col.has(nb.id);
      const active = A.view.kind === 'notebook' && A.view.id === nb.id && !A.q;
      const lockIcon = nb.lid ? (V.isUnlocked(nb.lid) ? 'unlock' : 'lock') : 'folder';
      const row = el('div', { class: 'nb-row' + (active ? ' active' : ''), style: { paddingLeft: (8 + depth * 14) + 'px' } },
        kids.length ? el('button', { class: 'chev' + (isOpen ? ' open' : ''), type: 'button', 'aria-label': isOpen ? 'Collapse' : 'Expand', html: svg('chev'), onclick: () => toggleCollapsed(nb.id) }) : el('span', { class: 'chev-sp' }),
        el('button', {
          class: 'nb-name', type: 'button', onclick: () => setView({ kind: 'notebook', id: nb.id }),
          oncontextmenu: e => { e.preventDefault(); notebookMenu(nb.id, { x: e.clientX, y: e.clientY }); },
        }, icon(lockIcon, nb.lid ? 'lockc' : ''), el('span', { class: 'nav-label', text: nb.name }), total ? el('span', { class: 'count', text: String(total) }) : null),
        iconBtn('more', 'Notebook options', e => notebookMenu(nb.id, e.currentTarget), 'nb-more'));
      tree.append(row);
      if (kids.length && isOpen) addRows(kids, depth + 1);
    }
  };
  addRows(rootNotebooks(), 0);
  nav.replaceChildren(
    navItem('all', null, 'All notes', 'note', c.all),
    navItem('pinned', null, 'Pinned', 'pin', c.pinned),
    navItem('images', null, 'Images', 'image', 0),
    el('div', { class: 'nav-section' }, el('span', { text: 'Notebooks' }), iconBtn('plus', 'New notebook', () => newNotebook(null))),
    tree,
    el('div', { class: 'nav-section' }, el('span', { text: 'Tags' })),
    el('div', { id: 'tagNav', class: 'tag-nav' }),
    navItem('trash', null, 'Trash', 'trash', c.trash),
  );
  renderTagList();
  $('#btnLockAll').hidden = V.S.keys.size === 0;
}

function renderTagList() {
  const box = $('#tagNav');
  if (!box) return;
  const tags = [...index.allTags()].sort((a, b) => a[0].localeCompare(b[0]));
  box.replaceChildren(...(tags.length ? tags.map(([t, n]) => {
    const active = A.view.kind === 'tag' && A.view.id === t && !A.q;
    return el('button', { class: 'nav-item tag' + (active ? ' active' : ''), type: 'button', onclick: () => setView({ kind: 'tag', id: t }) },
      el('span', { class: 'hash', text: '#' }), el('span', { class: 'nav-label', text: t }), el('span', { class: 'count', text: String(n) }));
  }) : [el('div', { class: 'nav-empty', text: 'Tags you add to notes appear here.' })]));
  const dl = $('#tagList');
  dl.replaceChildren(...tags.map(([t]) => el('option', { value: t })));
}

function viewTitle() {
  const v = A.view;
  if (v.kind === 'notebook') { const nb = V.S.notebooks.get(v.id); return nb ? nb.name : 'Notebook'; }
  if (v.kind === 'tag') return '#' + v.id;
  return { all: 'All notes', pinned: 'Pinned', trash: 'Trash', images: 'Images' }[v.kind] || 'Notes';
}

function viewNotes() {
  const v = A.view;
  let out = [...V.S.notes.values()];
  if (v.kind === 'trash') return out.filter(r => r.trashed);
  out = out.filter(r => !r.trashed);
  if (v.kind === 'pinned') return out.filter(r => r.pinned);
  if (v.kind === 'notebook') { const ids = V.descendants(v.id); return out.filter(r => ids.has(r.notebookId)); }
  if (v.kind === 'tag') return out.filter(r => { const d = index.docs.get(r.id); return d && d.tags.includes(v.id); });
  return out;
}

function sortNotes(list) {
  const s = A.set.sort;
  const by = s === 'created' ? (a, b) => b.created - a.created
    : s === 'title' ? (a, b) => V.noteTitle(a.id).localeCompare(V.noteTitle(b.id), 'en', { sensitivity: 'base' })
      : (a, b) => b.updated - a.updated;
  return list.sort((a, b) => (A.view.kind !== 'trash' && !!b.pinned - !!a.pinned) || by(a, b));
}

function snippetText(id) {
  const d = index.docs.get(id);
  if (!d) return '';
  return d.body.slice(0, 160).replace(/\s+/g, ' ');
}

function noteRow(r, segsTitle, segsBody, extraLine) {
  const readable = V.isReadable(r.id);
  const nb = V.S.notebooks.get(r.notebookId);
  const d = index.docs.get(r.id);
  const nImg = d ? d.atts.filter(a => isImage(a.type)).length : 0;
  const nFile = d ? d.atts.length - nImg : 0;
  const prot = V.protection(r);
  const segs = s => s.map(x => (x.hit ? el('mark', { text: x.text }) : x.text));
  return el('button', {
    class: 'note-row' + (r.id === A.noteId ? ' active' : '') + (readable ? '' : ' locked'), type: 'button', role: 'option',
    'aria-selected': r.id === A.noteId ? 'true' : 'false',
    onclick: () => openNote(r.id, { highlight: A.q ? lastMatched : null }),
    oncontextmenu: e => { e.preventDefault(); noteRowMenu(r.id, { x: e.clientX, y: e.clientY }); },
  },
  el('div', { class: 'nr-title' }, r.pinned && A.view.kind !== 'trash' ? icon('pin', 'pinned') : null, prot ? icon(readable ? 'unlock' : 'lock', 'lockc') : null,
    el('span', {}, segsTitle ? segs(segsTitle) : V.noteTitle(r.id))),
  el('div', { class: 'nr-snip' }, readable ? (segsBody ? segs(segsBody) : snippetText(r.id) || el('em', { text: 'No text' })) : el('em', { text: 'Unlock to read' })),
  extraLine ? el('div', { class: 'nr-extra' }, extraLine) : null,
  el('div', { class: 'nr-meta' },
    el('span', { text: fmtDate(A.set.sort === 'created' ? r.created : r.updated) }),
    A.view.kind !== 'notebook' && nb ? el('span', { class: 'nr-nb', text: nb.name }) : null,
    nImg ? el('span', { class: 'nr-att' }, icon('image'), String(nImg)) : null,
    nFile ? el('span', { class: 'nr-att' }, icon('clip'), String(nFile)) : null,
    ...(d ? d.tags.slice(0, 3).map(t => el('span', { class: 'nr-tag', text: '#' + t })) : [])));
}

let lastMatched = null;
let lastResults = null;

function renderList() {
  $('#listTitle').textContent = A.q ? 'Search' : viewTitle();
  $('#sortSel').value = A.set.sort;
  const box = $('#notes');
  const info = $('#listInfo');
  const tabs = $('#searchTabs');
  const scopeChip = $('#scopeChip');
  const searching = !!A.q.trim();
  const inScope = A.view.kind === 'notebook' || A.view.kind === 'tag';
  scopeChip.hidden = !searching || !inScope;
  if (inScope) { scopeChip.textContent = (A.scopeOnly ? '✓ Only in ' : 'Only in ') + viewTitle(); scopeChip.classList.toggle('on', A.scopeOnly); }
  info.replaceChildren();
  $('#emptyTrash').hidden = !(A.view.kind === 'trash' && !searching && counts().trash);

  if (!searching && A.view.kind === 'images') { tabs.hidden = true; renderGallery(box, allImages()); return; }

  if (!searching) {
    tabs.hidden = true;
    lastMatched = null;
    const list = sortNotes(viewNotes());
    if (A.view.kind === 'notebook') {
      const lid = V.targetLid({ notebookId: A.view.id });
      if (lid && !V.isUnlocked(lid)) {
        info.append(el('div', { class: 'info lockbar' }, icon('lock'), el('span', { text: `${V.lockLabel(lid)} is locked.` }),
          el('button', { class: 'btn small primary', type: 'button', text: 'Unlock', onclick: () => unlockDlg(lid) })));
      }
    }
    const trashNbs = A.view.kind === 'trash' ? [...V.S.notebooks.values()].filter(n => n.trashed && !(n.parentId && V.S.notebooks.get(n.parentId) && V.S.notebooks.get(n.parentId).trashed)) : [];
    const rows = [];
    for (const nb of trashNbs) {
      rows.push(el('div', { class: 'trash-nb' }, icon('folder'), el('span', { text: 'Notebook “' + nb.name + '”' }),
        el('button', { class: 'btn small', text: 'Restore', onclick: () => V.restoreNotebook(nb.id).then(render).catch(errorToast) })));
    }
    for (const r of list.slice(0, A.limit)) rows.push(noteRow(r));
    if (list.length > A.limit) rows.push(el('button', { class: 'btn block', text: `Show ${Math.min(300, list.length - A.limit)} more`, onclick: () => { A.limit += 300; renderList(); } }));
    if (!list.length && !trashNbs.length) rows.push(emptyList());
    box.replaceChildren(...rows);
    return;
  }

  const q = parseQuery(A.q);
  const res = index.search(q, filterFor(q));
  lastMatched = res.matched;
  const hasText = hasTextQuery(q);
  let results = res.results;
  if (hasText) results.sort((a, b) => b.score - a.score || V.S.notes.get(b.id).updated - V.S.notes.get(a.id).updated);
  else results.sort((a, b) => V.S.notes.get(b.id).updated - V.S.notes.get(a.id).updated);
  lastResults = results;

  const imgs = [], files = [];
  for (const r of results) {
    const d = index.docs.get(r.id);
    const atts = hasText ? d.atts.filter(a => r.matchedAtts.includes(a.id)) : d.atts;
    for (const a of atts) (isImage(a.type) ? imgs : files).push({ noteId: r.id, att: a });
  }
  tabs.hidden = false;
  for (const b of tabs.querySelectorAll('button')) {
    const n = { notes: results.length, images: imgs.length, files: files.length }[b.dataset.tab];
    b.querySelector('.count').textContent = String(n);
    b.classList.toggle('on', b.dataset.tab === A.tab);
  }
  const lockedN = [...V.S.notes.values()].filter(r => !r.trashed && !V.isReadable(r.id)).length;
  if (res.partial && results.length) info.append(el('div', { class: 'info' }, 'No note has every word; showing notes with some of them.'));
  if (lockedN) info.append(el('div', { class: 'info' }, icon('lock'), `${lockedN} locked note${lockedN === 1 ? ' is' : 's are'} not searched. Unlock to include ${lockedN === 1 ? 'it' : 'them'}.`));

  if (A.tab === 'images') { renderGallery(box, imgs); return; }
  if (A.tab === 'files') {
    box.replaceChildren(...(files.length ? files.map(f => el('button', { class: 'file-row', type: 'button', onclick: () => openNote(f.noteId, { highlight: lastMatched }) },
      icon(/pdf/.test(f.att.type) ? 'note' : 'clip'),
      el('div', {}, el('div', { class: 'nr-title', text: f.att.name }),
        el('div', { class: 'nr-snip', text: `In “${V.noteTitle(f.noteId)}”` + (f.att.text ? ' · contains searchable text' : '') })))) : [emptyList('No attachments match.')]));
    return;
  }
  const rows = results.slice(0, A.limit).map(r => {
    const d = index.docs.get(r.id);
    const rec = V.S.notes.get(r.id);
    const t = SearchIndex.highlight(d.title || 'Untitled', res.matched);
    const b = SearchIndex.highlight(d.body, res.matched, 170);
    let extra = null;
    if (hasText && !b.found && r.matchedAtts.length) {
      const a = d.atts.find(x => r.matchedAtts.includes(x.id));
      const s = SearchIndex.highlight(a.text || a.name, res.matched, 120);
      extra = [icon(isImage(a.type) ? 'image' : 'clip'), el('span', { class: 'in-att', text: `In ${a.name}: ` }), ...s.segs.map(x => (x.hit ? el('mark', { text: x.text }) : x.text))];
    }
    return noteRow(rec, t.segs, b.found || !extra ? b.segs.length ? b.segs : null : null, extra);
  });
  if (!rows.length) rows.push(emptyList('Nothing found. Try fewer words, or check the spelling.'));
  if (results.length > A.limit) rows.push(el('button', { class: 'btn block', text: 'Show more', onclick: () => { A.limit += 300; renderList(); } }));
  box.replaceChildren(...rows);
}

function emptyList(msg) {
  const k = A.view.kind;
  const text = msg || (k === 'trash' ? 'The Trash is empty.' : k === 'pinned' ? 'Pin a note to keep it at the top.' : 'No notes here yet.');
  return el('div', { class: 'list-empty' }, el('p', { text }),
    !msg && k !== 'trash' && k !== 'pinned' ? el('button', { class: 'btn primary', text: 'New note', onclick: () => newNote() }) : null);
}

function allImages() {
  const out = [];
  for (const r of V.S.notes.values()) {
    if (r.trashed) continue;
    const d = index.docs.get(r.id);
    if (!d) continue;
    const p = V.S.plain.get(r.id);
    for (const a of d.atts) if (isImage(a.type)) out.push({ noteId: r.id, att: a, added: (p.atts.find(x => x.id === a.id) || {}).added || r.updated });
  }
  return out.sort((a, b) => b.added - a.added);
}

let io = null;
function renderGallery(box, items) {
  if (io) io.disconnect();
  io = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const img = e.target; io.unobserve(img);
      V.attachmentURL(img.dataset.note, img.dataset.file).then(u => { img.src = u; }).catch(() => img.classList.add('missing'));
    }
  }, { root: box, rootMargin: '200px' });
  const grid = el('div', { class: 'gallery' }, items.slice(0, 600).map(x => {
    const img = el('img', { alt: x.att.name, dataset: { note: x.noteId, file: x.att.id }, loading: 'lazy' });
    io.observe(img);
    return el('button', { class: 'g-item', type: 'button', title: `${x.att.name}\nIn “${V.noteTitle(x.noteId)}”`, onclick: () => { openNote(x.noteId, { highlight: lastMatched }); lightbox(x.noteId, x.att.id); } },
      img, el('span', { class: 'g-cap', text: V.noteTitle(x.noteId) }));
  }));
  box.replaceChildren(items.length ? grid : emptyList(A.q ? 'No pictures match.' : 'Pictures you add to notes appear here.'));
}

function filterFor(q) {
  const nbSet = name => {
    const s = new Set();
    for (const nb of V.S.notebooks.values()) if (norm(nb.name).includes(name)) for (const id of V.descendants(nb.id)) s.add(id);
    return s;
  };
  const nbSets = q.notebooks.map(nbSet), notNbSets = q.notNotebooks.map(nbSet);
  const scope = A.scopeOnly && A.view.kind === 'notebook' ? V.descendants(A.view.id) : null;
  const scopeTag = A.scopeOnly && A.view.kind === 'tag' ? A.view.id : null;
  // Searching from the Trash searches the Trash; elsewhere is:trash does.
  const wantTrash = q.is.includes('trash') || (A.view.kind === 'trash' && !q.notIs.includes('trash'));
  const hasIt = (h, d, p) => {
    if (h === 'image' || h === 'images' || h === 'picture' || h === 'pictures') return d.atts.some(a => isImage(a.type));
    if (h === 'file' || h === 'files') return d.atts.some(a => !isImage(a.type));
    if (h === 'attachment' || h === 'attachments') return d.atts.length > 0;
    if (h === 'pdf') return d.atts.some(a => /pdf/.test(a.type) || /\.pdf$/i.test(a.name));
    if (h === 'checklist' || h === 'todo') return /class="checklist"/.test(p.html);
    if (h === 'link' || h === 'links') return /href="https?:/.test(p.html);
    if (h === 'text' || h === 'ocr') return d.atts.some(a => a.text);
    return null; // unknown word: ignored either way
  };
  const typeIs = (a, t) => a.name.toLowerCase().endsWith('.' + t) || (a.type || '').includes(t);
  return id => {
    const r = V.S.notes.get(id);
    if (!r) return false;
    if (!!r.trashed !== wantTrash) return false;
    if (q.is.includes('pinned') && !r.pinned) return false;
    if (q.notIs.includes('pinned') && r.pinned) return false;
    if (q.is.includes('locked') && !V.protection(r)) return false;
    if (q.notIs.includes('locked') && V.protection(r)) return false;
    if (scope && !scope.has(r.notebookId)) return false;
    if (nbSets.some(s => !s.has(r.notebookId))) return false;
    if (notNbSets.some(s => s.has(r.notebookId))) return false;
    if (q.before !== null && r.updated > q.before) return false;
    if (q.after !== null && r.updated < q.after) return false;
    const d = index.docs.get(id), p = V.S.plain.get(id);
    if (!d || !p) return false;
    if (scopeTag && !d.tags.includes(scopeTag)) return false;
    if (q.tags.some(t => !d.tags.includes(t))) return false;
    if (q.notTags.some(t => d.tags.includes(t))) return false;
    if (q.has.some(h => hasIt(h, d, p) === false)) return false;
    if (q.notHas.some(h => hasIt(h, d, p) === true)) return false;
    if (q.types.length && !d.atts.some(a => q.types.some(t => typeIs(a, t)))) return false;
    if (q.notTypes.length && d.atts.some(a => q.notTypes.some(t => typeIs(a, t)))) return false;
    return true;
  };
}

// ---------- navigation ----------

function setView(v) {
  A.view = v; A.limit = 300;
  if (A.q) { A.q = ''; $('#q').value = ''; editor.clearHighlight(); }
  A.scopeOnly = false;
  render();
  showPane('list');
}

export function showPane(p) {
  const app = $('#app');
  const order = { nav: 0, list: 1, note: 2 };
  if (order[p] > order[app.dataset.pane || 'list'] && matchMedia('(max-width: 760px)').matches) history.pushState({ pane: p }, '');
  app.dataset.pane = p;
}
addEventListener('popstate', e => { $('#app').dataset.pane = (e.state && e.state.pane) || 'list'; });

async function openNote(id, opts = {}) {
  if (!V.S.notes.has(id)) { toast('That note is no longer here.', { error: true }); return; }
  A.noteId = id;
  await editor.open(id, opts);
  render();
  showPane('note');
  if (A.q) rememberSearch(A.q);
}

async function newNote(init = {}) {
  try {
    await editor.flush();
    const nb = A.view.kind === 'notebook' ? A.view.id : null;
    const tags = A.view.kind === 'tag' ? [A.view.id] : [];
    const id = await V.createNote(nb, { tags, ...init });
    if (A.view.kind === 'trash' || A.view.kind === 'images' || (A.view.kind === 'pinned')) A.view = { kind: 'all' };
    if (A.q) { A.q = ''; $('#q').value = ''; }
    await openNote(id, { focus: true });
    return id;
  } catch (e) {
    if (e.locked) { if (await unlockDlg(e.lid)) return newNote(init); return null; }
    errorToast(e);
    return null;
  }
}

// ---------- note actions ----------

async function trash(id) {
  try {
    await editor.flush();
    await V.trashNote(id);
    if (A.noteId === id) { A.noteId = null; editor.open(null); showPane('list'); }
    toast('Moved to Trash.', { action: { label: 'Undo', run: () => V.restoreNote(id).catch(errorToast) } });
  } catch (e) { errorToast(e); }
}
async function restore(id) {
  try { await V.restoreNote(id); if (A.noteId === id) editor.open(id); toast('Restored.'); } catch (e) { errorToast(e); }
}
async function deleteForever(id) {
  if (!await confirmDlg('Delete forever?', `“${V.noteTitle(id)}” and its attachments will be deleted from every device. This cannot be undone here (Dropbox keeps deleted files for a while).`, 'Delete forever', true)) return;
  try { await V.deleteNoteForever(id); if (A.noteId === id) { A.noteId = null; editor.open(null); } } catch (e) { errorToast(e); }
}
async function emptyTrash() {
  if (!await confirmDlg('Empty the Trash?', 'Every note in the Trash, with its attachments, will be deleted from every device.', 'Empty Trash', true)) return;
  try { await V.emptyTrash(); if (A.noteId && !V.S.notes.has(A.noteId)) { A.noteId = null; editor.open(null); } render(); } catch (e) { errorToast(e); }
}

function noteRowMenu(id, anchor) {
  const r = V.S.notes.get(id);
  menu(anchor, r.trashed ? [
    { label: 'Restore', icon: 'restore', action: () => restore(id) },
    { label: 'Delete forever', icon: 'trash', danger: true, action: () => deleteForever(id) },
  ] : [
    { label: 'Open', icon: 'note', action: () => openNote(id) },
    { label: r.pinned ? 'Unpin' : 'Pin to top', icon: 'pin', action: () => V.setPinned(id, !r.pinned).then(() => { if (A.noteId === id) editor.renderHead(); }).catch(errorToast) },
    { label: 'Move to notebook…', icon: 'move', action: () => moveNoteDlg(id) },
    '-',
    { label: 'Move to Trash', icon: 'trash', danger: true, action: () => trash(id) },
  ]);
}

function notebookOptions(excludeTree) {
  const out = [];
  const walk = (nbs, depth) => {
    for (const nb of nbs) {
      if (excludeTree && excludeTree.has(nb.id)) continue;
      out.push({ value: nb.id, label: '  '.repeat(depth) + nb.name + (nb.lid ? ' (locked)' : '') });
      walk(nbSorted(nb.id), depth + 1);
    }
  };
  walk(rootNotebooks(), 0);
  return out;
}

async function moveNoteDlg(id) {
  await editor.flush();
  const r = V.S.notes.get(id);
  if (!V.S.notebooks.size) await V.ensureInbox();
  const v = await dialog({ title: 'Move note', fields: [{ name: 'nb', label: 'Notebook', type: 'select', value: r.notebookId, options: notebookOptions() }], ok: 'Move' });
  if (!v) return;
  try {
    await V.moveNote(id, v.nb);
  } catch (e) {
    if (e.locked && await unlockDlg(e.lid)) { try { await V.moveNote(id, v.nb); } catch (e2) { errorToast(e2); return; } }
    else { errorToast(e); return; }
  }
  if (A.noteId === id) editor.open(id);
  render();
  toast('Moved to ' + V.S.notebooks.get(v.nb).name + '.');
}

async function copyNoteLink(id) {
  const title = V.noteTitle(id);
  const html = `<a href="#note:${id}">${title.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))}</a>`;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([title], { type: 'text/plain' }) })]);
    toast('Link copied. Paste it into another note.');
  } catch { toast('Could not copy the link on this device.', { error: true }); }
}

// ---------- notebooks ----------

async function newNotebook(parentId) {
  const name = await promptDlg(parentId ? 'New notebook inside “' + V.S.notebooks.get(parentId).name + '”' : 'New notebook', 'Name', '', 'Create');
  if (!name) return;
  try {
    if (parentId) {
      const t = V.targetLid({ notebookId: parentId });
      if (t && !V.isUnlocked(t) && !await unlockDlg(t)) return;
    }
    const nb = await V.createNotebook(name, parentId);
    if (parentId) { const c = collapsed(); if (c.has(parentId)) toggleCollapsed(parentId); }
    setView({ kind: 'notebook', id: nb.id });
  } catch (e) { errorToast(e); }
}

function notebookMenu(id, anchor) {
  const nb = V.S.notebooks.get(id);
  const open = nb.lid && V.isUnlocked(nb.lid);
  menu(anchor, [
    { header: nb.name },
    { label: 'New note here', icon: 'plus', action: () => { A.view = { kind: 'notebook', id }; newNote(); } },
    { label: 'New notebook inside', icon: 'folder', action: () => newNotebook(id) },
    { label: 'Rename…', icon: 'note', action: async () => { const n = await promptDlg('Rename notebook', 'Name', nb.name); if (n) V.renameNotebook(id, n).then(render).catch(errorToast); } },
    { label: 'Move to…', icon: 'move', action: () => moveNotebookDlg(id) },
    '-',
    !nb.lid && { label: 'Lock with a password…', icon: 'lock', action: () => lockNotebookDlg(id) },
    nb.lid && !open && { label: 'Unlock…', icon: 'unlock', action: () => unlockDlg(nb.lid) },
    open && { label: 'Lock now', icon: 'lock', action: () => lockNow(nb.lid) },
    open && { label: 'Change password…', icon: 'lock', action: () => lockNotebookDlg(id, true) },
    open && { label: 'Remove password…', icon: 'unlock', action: () => removeNotebookLock(id) },
    '-',
    { label: 'Delete notebook', icon: 'trash', danger: true, action: () => deleteNotebook(id) },
  ]);
}

async function moveNotebookDlg(id) {
  const opts = [{ value: '', label: '(Top level)' }, ...notebookOptions(V.descendants(id))];
  const nb = V.S.notebooks.get(id);
  const v = await dialog({ title: 'Move “' + nb.name + '”', fields: [{ name: 'p', label: 'Put it inside', type: 'select', value: nb.parentId || '', options: opts }], ok: 'Move' });
  if (!v) return;
  await editor.flush();
  try { await V.moveNotebook(id, v.p || null); }
  catch (e) {
    if (e.locked && await unlockDlg(e.lid)) { try { await V.moveNotebook(id, v.p || null); } catch (e2) { errorToast(e2); return; } }
    else { errorToast(e); return; }
  }
  if (A.noteId) editor.open(A.noteId);
  render();
}

async function deleteNotebook(id) {
  const nb = V.S.notebooks.get(id);
  const ids = V.descendants(id);
  const n = [...V.S.notes.values()].filter(r => !r.trashed && ids.has(r.notebookId)).length;
  if (!await confirmDlg('Delete notebook?', `“${nb.name}”${ids.size > 1 ? ', the notebooks inside it,' : ''} and ${n} note${n === 1 ? '' : 's'} will move to the Trash. You can restore them from there.`, 'Move to Trash', true)) return;
  await editor.flush();
  try {
    await V.trashNotebook(id);
    if (A.view.kind === 'notebook' && ids.has(A.view.id)) setView({ kind: 'all' });
    if (A.noteId && V.S.notes.get(A.noteId) && V.S.notes.get(A.noteId).trashed) editor.open(A.noteId);
    render();
  } catch (e) { errorToast(e); }
}

// ---------- locks ----------

async function lockNotebookDlg(id, change = false) {
  const nb = V.S.notebooks.get(id);
  const pw = await newPasswordDlg(change ? 'Change password' : 'Lock notebook', `Every note in “${nb.name}” and the notebooks inside it, with their pictures and attachments,`);
  if (!pw) return;
  await editor.flush();
  try {
    toast('Encrypting…', { ms: 20000 });
    await V.setNotebookLock(id, pw.password, pw.hint);
    toast(change ? 'Password changed.' : `“${nb.name}” is now locked. It stays open until you lock it or the app locks itself.`, { ms: 5000 });
  } catch (e) {
    if (e.locked) toast('Unlock the notebooks inside first, then try again.', { error: true }); else errorToast(e);
  }
  if (A.noteId) editor.open(A.noteId);
  render();
}

async function removeNotebookLock(id) {
  const nb = V.S.notebooks.get(id);
  if (!await confirmDlg('Remove password?', `Notes in “${nb.name}” will no longer be encrypted. Anyone with access to the Dropbox folder could read them.`, 'Remove password', true)) return;
  await editor.flush();
  try { await V.setNotebookLock(id, null); toast('Password removed.'); } catch (e) { errorToast(e); }
  if (A.noteId) editor.open(A.noteId);
  render();
}

function noteLockMenu(id, anchor) {
  const r = V.S.notes.get(id);
  const prot = V.protection(r);
  const items = [];
  if (prot && prot.by === 'notebook') {
    items.push({ header: `Protected by notebook “${prot.name}”` }, { label: 'Lock the notebook now', icon: 'lock', action: () => lockNow(prot.lid) });
  } else if (r.ownLid) {
    items.push({ header: 'This note has its own password' },
      { label: 'Lock now', icon: 'lock', action: () => lockNow(r.ownLid) },
      { label: 'Change password…', icon: 'lock', action: () => lockNoteDlg(id, true) },
      { label: 'Remove password…', icon: 'unlock', action: () => removeNoteLock(id) });
  } else {
    items.push({ label: 'Lock this note with a password…', icon: 'lock', action: () => lockNoteDlg(id) });
  }
  menu(anchor, items);
}

async function lockNoteDlg(id, change = false) {
  const pw = await newPasswordDlg(change ? 'Change password' : 'Lock note', 'This note, with its pictures and attachments,');
  if (!pw) return;
  await editor.flush();
  try { await V.setNoteLock(id, pw.password, pw.hint); toast(change ? 'Password changed.' : 'Note locked. It stays open until you lock it or the app locks itself.', { ms: 5000 }); }
  catch (e) { errorToast(e); }
  if (A.noteId === id) editor.open(id);
  render();
}

async function removeNoteLock(id) {
  if (!await confirmDlg('Remove password?', 'This note will no longer be encrypted.', 'Remove password', true)) return;
  await editor.flush();
  try { await V.setNoteLock(id, null); toast('Password removed.'); } catch (e) { errorToast(e); }
  if (A.noteId === id) editor.open(id);
  render();
}

async function unlock(lid, password) {
  const ok = await V.unlock(lid, password);
  if (!ok) return false;
  await afterUnlock();
  return true;
}
async function afterUnlock() {
  await rebuildIndex();
  if (A.noteId) await editor.open(A.noteId, { highlight: A.q ? lastMatched : null });
  render();
  scanOcr();
}

async function unlockDlg(lid) {
  const lock = V.S.locks.get(lid);
  const v = await dialog({
    title: 'Unlock', intro: `${V.lockLabel(lid)} is locked.` + (lock && lock.hint ? ` Hint: ${lock.hint}` : ''),
    fields: [{ name: 'pw', label: 'Password', type: 'password', autocomplete: 'current-password' }], ok: 'Unlock',
    validate: async x => (x.pw && await V.unlock(lid, x.pw) ? '' : 'That password is not right.'),
  });
  if (v) await afterUnlock();
  return !!v;
}

// Close menus, dialogs and picture viewers, which may show text from a note being locked.
function closeOverlays() {
  closeMenu();
  for (const d of document.querySelectorAll('dialog')) {
    if (d.classList.contains('lb')) { d.close(); d.remove(); } else d.dispatchEvent(new Event('cancel', { cancelable: true }));
  }
}
async function lockNow(lid) {
  await editor.flush();
  closeOverlays();
  V.lock(lid);
}
async function lockAllNow(reason) {
  if (!V.S.keys.size) return;
  await editor.flush();
  closeOverlays();
  V.lockAll();
  if (reason) toast(reason);
}

// ---------- attachments ----------

async function openAttachment(noteId, fid) {
  try {
    const u = await V.attachmentURL(noteId, fid);
    const x = V.attachment(noteId, fid);
    if (V.viewableType(x.att.type) === 'application/octet-stream') return downloadAttachment(noteId, fid);
    window.open(u, '_blank', 'noopener');
  } catch (e) { errorToast(e); }
}
async function downloadAttachment(noteId, fid) {
  try {
    const x = V.attachment(noteId, fid);
    const buf = await V.readAttachment(noteId, fid);
    download(x.att.name, new Blob([buf], { type: 'application/octet-stream' }));
  } catch (e) { errorToast(e); }
}
function showOcr(att) {
  const ta = el('textarea', { class: 'ocr-text', readonly: true, rows: 12 });
  ta.value = att.ocr || '';
  const copy = el('button', { type: 'button', class: 'btn small', text: 'Copy text',
    onclick: () => navigator.clipboard.writeText(att.ocr || '').then(() => toast('Copied.')).catch(() => {}) });
  dialog({ title: 'Text found in ' + att.name, intro: 'Read on this device so search can find it. It may contain mistakes.',
    body: el('div', {}, ta, copy), ok: 'Close', cancel: null, wide: true });
}

function lightbox(noteId, fid) {
  const p = V.S.plain.get(noteId);
  if (!p) return;
  const imgs = p.atts.filter(a => isImage(a.type) && !a.detached);
  let i = Math.max(0, imgs.findIndex(a => a.id === fid));
  const img = el('img', { alt: '' });
  const cap = el('div', { class: 'lb-cap' });
  const d = el('dialog', { class: 'lb' });
  const show = () => {
    const a = imgs[i];
    img.removeAttribute('src'); img.alt = a.name;
    cap.replaceChildren(el('span', { text: a.name + ' · ' + fmtSize(a.size) }));
    if (a.ocr) cap.append(el('button', { class: 'btn small', text: 'Text in picture', onclick: () => showOcr(a) }));
    cap.append(el('button', { class: 'btn small', text: 'Download', onclick: () => downloadAttachment(noteId, a.id) }));
    V.attachmentURL(noteId, a.id).then(u => { img.src = u; }).catch(errorToast);
  };
  const close = () => { d.close(); d.remove(); };
  d.append(img, cap, iconBtn('x', 'Close', close, 'lb-close'));
  if (imgs.length > 1) d.append(iconBtn('back', 'Previous', () => { i = (i - 1 + imgs.length) % imgs.length; show(); }, 'lb-prev'), iconBtn('chev', 'Next', () => { i = (i + 1) % imgs.length; show(); }, 'lb-next'));
  d.addEventListener('click', e => { if (e.target === d) close(); });
  d.addEventListener('keydown', e => {
    if (e.key === 'ArrowLeft' && imgs.length > 1) { i = (i - 1 + imgs.length) % imgs.length; show(); }
    if (e.key === 'ArrowRight' && imgs.length > 1) { i = (i + 1) % imgs.length; show(); }
  });
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
  show();
}

async function pickFiles(accept) {
  const inp = $('#filePick');
  inp.accept = accept || '';
  inp.value = '';
  inp.onchange = async () => {
    const files = [...inp.files];
    if (!files.length) return;
    if (!A.noteId || !V.isReadable(A.noteId) || V.S.notes.get(A.noteId).trashed) { if (!await newNote()) return; }
    editor.insertFiles(files);
  };
  inp.click();
}

// ---------- OCR queue ----------

const ocrQ = [];
let ocrBusy = false;
function enqueueOcr(noteId, attId) {
  if (!A.set.ocr) return;
  if (ocrQ.some(j => j.attId === attId)) return;
  ocrQ.push({ noteId, attId });
  updateStatus();
  pumpOcr();
}
async function pumpOcr() {
  if (ocrBusy) return;
  ocrBusy = true;
  while (ocrQ.length) {
    const job = ocrQ[0];
    try {
      const x = V.attachment(job.noteId, job.attId);
      if (x && x.att.ocrStatus === 'pending' && !x.att.detached) {
        const bytes = await V.readAttachment(job.noteId, job.attId);
        const text = await extractText(x.att, bytes);
        await V.setAttachmentText(job.noteId, job.attId, text, 'done');
      }
    } catch (e) {
      if (!e.locked) {
        console.warn('Text reading failed', e);
        const x = V.attachment(job.noteId, job.attId);
        if (x && /not on this device/.test(e.message)) { /* try later */ } else if (x) await V.setAttachmentText(job.noteId, job.attId, '', 'failed').catch(() => {});
      }
    }
    ocrQ.shift();
    // If the result was set aside because the note changed on another device meanwhile, read again.
    const again = V.attachment(job.noteId, job.attId);
    if (again && again.att.ocrStatus === 'pending' && !again.att.detached && A.set.ocr && !job.retried) ocrQ.push({ ...job, retried: true });
    updateStatus();
    await new Promise(r => setTimeout(r, 50));
  }
  ocrBusy = false;
  updateStatus();
}
function scanOcr(all = false) {
  for (const [id, p] of V.S.plain) {
    for (const a of p.atts) {
      if (a.detached) continue;
      if (all && V.ocrEligible(a.type, a.name) && a.ocrStatus !== 'pending') { a.ocrStatus = 'pending'; }
      if (a.ocrStatus === 'pending') enqueueOcr(id, a.id);
    }
  }
}

// ---------- export ----------

const mdText = s => String(s).replace(/[\\[\]]/g, '\\$&');

function toMarkdown(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const inl = n => [...n.childNodes].map(c => {
    if (c.nodeType === 3) return c.nodeValue.replace(/([*_`\\[\]])/g, '\\$1');
    if (c.nodeType !== 1) return '';
    const t = c.nodeName;
    const inner = inl(c);
    if (t === 'B' || t === 'STRONG') return `**${inner}**`;
    if (t === 'I' || t === 'EM') return `*${inner}*`;
    if (t === 'S' || t === 'DEL' || t === 'STRIKE') return `~~${inner}~~`;
    if (t === 'CODE') return '`' + c.textContent + '`';
    if (t === 'BR') return '  \n';
    // data-bk: where a backup saved this attachment, relative to the note's file.
    if (t === 'A') return c.classList.contains('att') ? (c.dataset.bk ? `[${mdText(c.textContent)}](${c.dataset.bk})` : `[${mdText(c.textContent)}]`) : `[${inner}](${c.getAttribute('href') || ''})`;
    if (t === 'IMG') return c.dataset.bk ? `![${mdText(c.getAttribute('alt') || 'picture')}](${c.dataset.bk})` : `![${c.getAttribute('alt') || 'image'}](${c.getAttribute('alt') || 'image'})`;
    return inner;
  }).join('');
  const blk = (n, indent = '') => [...n.childNodes].map(c => {
    if (c.nodeType === 3) return c.nodeValue.trim() ? c.nodeValue.trim() + '\n\n' : '';
    if (c.nodeType !== 1) return '';
    const t = c.nodeName;
    if (/^H[1-4]$/.test(t)) return '#'.repeat(+t[1]) + ' ' + inl(c) + '\n\n';
    if (t === 'P' || t === 'DIV') return inl(c).trim() ? inl(c) + '\n\n' : '';
    if (t === 'BLOCKQUOTE') return inl(c).split('\n').map(l => '> ' + l).join('\n') + '\n\n';
    if (t === 'PRE') return '```\n' + c.textContent + '\n```\n\n';
    if (t === 'HR') return '---\n\n';
    if (t === 'UL' || t === 'OL') {
      const isTodo = c.classList.contains('checklist');
      return [...c.children].map((li, i) => {
        const mark = isTodo ? (li.getAttribute('data-checked') === 'true' ? '- [x] ' : '- [ ] ') : t === 'OL' ? `${i + 1}. ` : '- ';
        const sub = [...li.children].filter(x => x.nodeName === 'UL' || x.nodeName === 'OL');
        const clone = li.cloneNode(true);
        for (const s of clone.querySelectorAll(':scope > ul, :scope > ol')) s.remove();
        return indent + mark + inl(clone).trim() + '\n' + sub.map(s => blk({ childNodes: [s] }, indent + '  ')).join('');
      }).join('') + (indent ? '' : '\n');
    }
    if (t === 'TABLE') {
      const rows = [...c.querySelectorAll('tr')].map(tr => '| ' + [...tr.children].map(td => inl(td).trim() || ' ').join(' | ') + ' |');
      if (!rows.length) return '';
      const n2 = (rows[0].match(/\|/g) || []).length - 1;
      return rows[0] + '\n|' + ' --- |'.repeat(n2) + '\n' + rows.slice(1).join('\n') + '\n\n';
    }
    return inl(c) + '\n\n';
  }).join('');
  return blk(doc.body).replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

async function exportNote(id, fmt) {
  await editor.flush();
  const p = V.S.plain.get(id);
  if (!p) return;
  const name = safeFileName(p.title);
  if (fmt === 'md') {
    const tags = p.tags.length ? '\n' + p.tags.map(t => '#' + t).join(' ') + '\n' : '';
    download(name + '.md', new Blob([`# ${p.title || 'Untitled'}\n${tags}\n` + toMarkdown(p.html)], { type: 'text/markdown' }));
    return;
  }
  const doc = new DOMParser().parseFromString('<body>' + sanitize(p.html) + '</body>', 'text/html');
  for (const img of doc.querySelectorAll('img[data-file]')) {
    try {
      const x = V.attachment(id, img.dataset.file);
      const buf = new Uint8Array(await V.readAttachment(id, img.dataset.file));
      img.setAttribute('src', `data:${V.viewableType(x.att.type)};base64,${b64.enc(buf)}`);
    } catch { img.setAttribute('alt', '[picture not available]'); }
    img.removeAttribute('data-file');
  }
  for (const a of doc.querySelectorAll('a.att')) { const x = V.attachment(id, a.dataset.file); a.replaceWith(doc.createTextNode('[Attachment: ' + (x ? x.att.name : 'file') + ']')); }
  const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const out = `<!DOCTYPE html><html lang="en-AU"><head><meta charset="utf-8"><title>${esc(p.title || 'Untitled')}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;color:#1d2430}img{max-width:100%}ul.checklist{list-style:none;padding-left:4px}ul.checklist li::before{content:"☐ "}ul.checklist li[data-checked=true]::before{content:"☑ "}ul.checklist li[data-checked=true]{text-decoration:line-through;color:#777}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px}pre{background:#f4f5f7;padding:12px;overflow:auto}blockquote{border-left:3px solid #ccc;margin-left:0;padding-left:14px;color:#555}.img-small{max-width:240px}.img-medium{max-width:480px}</style></head>
<body><h1>${esc(p.title || 'Untitled')}</h1>${p.tags.length ? '<p>' + p.tags.map(t => '#' + esc(t)).join(' ') + '</p>' : ''}${doc.body.innerHTML}</body></html>`;
  download(name + '.html', new Blob([out], { type: 'text/html' }));
}

// ---------- backup ----------

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Short, Windows-safe file and folder names (Explorer cannot extract paths over 260 characters,
// names ending in a dot or space, or names such as CON and NUL).
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;
function bkName(s, max) {
  let x = [...safeFileName(s).replace(/\s+/g, ' ')].slice(0, max).join('').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!x) x = 'Untitled';
  return RESERVED.test(x) ? '_' + x : x;
}
function bkFileName(s) {
  const n = safeFileName(s || 'file');
  const m = /^(.*?)(\.[A-Za-z0-9]{1,8})?$/.exec(n);
  return bkName(m[1] || 'file', 32) + (m[2] || '');
}
// A link Markdown readers follow: each folder or file name percent-encoded, brackets included.
const bkHref = rel => rel.split('/').map(x => encodeURIComponent(x).replace(/[()]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');

let backingUp = false; // auto-lock waits while a backup runs, so it is not half readable, half encrypted
let backupAsked = false; // the confirm box is open (a second press is refused; auto-lock still runs)

// Every note and attachment in one zip: readable notes as Markdown files in their notebook folders,
// with their attachments beside them; notes that are locked here are copied still encrypted.
async function backupAll() {
  if (backingUp || backupAsked) { toast('A backup is already running.'); return; }
  backupAsked = true;
  try { await backupRun(); } finally {
    backupAsked = false;
    if (backingUp) {
      backingUp = false;
      // Catch up on any lock that waited for the backup.
      if (V.S.keys.size && A.set.lockOnHide && document.hidden) lockAllNow('Locked while the app was in the background.');
      else if (V.S.keys.size && A.set.autoLockMin && Date.now() - lastActive > A.set.autoLockMin * 60000) lockAllNow('Locked after inactivity.');
    }
  }
}

async function backupRun() {
  const notes = [...V.S.notes.values()];
  let est = 0, entries = 2;
  for (const rec of notes) {
    const p = V.S.plain.get(rec.id);
    entries += 1 + (rec.files || []).length;
    for (const a of p ? p.atts : []) if (!a.detached) est += a.size || 0;
    if (!p) for (const f of rec.files || []) { const r = await db.get('files', V.path.file(f.id)); est += (r && r.size) || 0; }
  }
  entries += V.S.locks.size + V.S.notebooks.size;
  if (entries > 65000) { toast('There are too many attachments to fit in one backup file.', { error: true, ms: 10000 }); return; }
  const open = V.S.keys.size > 0;
  const ok = await confirmDlg('Back up everything?',
    `This saves every note and attachment (about ${fmtSize(est)}) into one zip file on this device. Attachments not on this device yet are downloaded from Dropbox first. Keep the app open until it finishes.`
      + (est > 300 * 1024 * 1024 ? ' This is a large backup: it is best made on a computer rather than a phone.' : '')
      + (open ? ' Notes you have unlocked are saved readable, without their password: keep the file somewhere safe, or lock everything first to keep them encrypted.' : ' Locked notes stay encrypted in the backup.'),
    'Back up');
  if (!ok) return;
  backingUp = true;
  await editor.flush();
  const zip = new ZipWriter();
  const root = `Vault Notes backup ${localDay()}`;
  const missing = [], locked = [], fetched = [];
  let readable = 0, files = 0, held = 0;
  // Attachment bytes; a file downloaded only for the backup is removed from this device again after.
  const local = async fid => { const r = await db.get('files', V.path.file(fid)); return !!(r && r.blob); };
  const progress = i => toast(`Backing up ${i} of ${notes.length} notes… Keep the app open.`, { ms: 600000 });
  progress(0);
  try {
    for (const [i, snap] of notes.entries()) {
      progress(i + 1);
      const rec = V.S.notes.get(snap.id);
      if (!rec) continue; // deleted on another device meanwhile
      const p = V.S.plain.get(rec.id);
      if (!p) { locked.push(rec); continue; }
      const tl = V.targetLid(rec);
      if (tl && !V.S.keys.has(tl)) held++;
      let folders = V.nbChain(rec.notebookId).reverse().map(n => bkName(n.name, 30));
      if (!folders.length) folders = ['No notebook'];
      if (folders.join('/').length > 90) folders = folders.map(f => bkName(f, 12));
      const base = [root, rec.trashed ? 'Trash' : 'Notes', ...folders].join('/');
      const title = (p.title || 'Untitled').replace(/\s+/g, ' ').trim() || 'Untitled';
      const md = zip.reserve(`${base}/${bkName(title, 40)}.md`);
      const dir = md.replace(/\.md$/, '') + ' files';
      const saved = new Map();
      for (const a of p.atts) {
        if (a.detached) continue;
        const was = await local(a.id);
        if (!was) fetched.push(a.id);
        try {
          const name = zip.add(`${dir}/${bkFileName(a.name)}`, new Uint8Array(await V.readAttachment(rec.id, a.id)));
          saved.set(a.id, name.slice(base.length + 1));
          files++;
        } catch (e) { missing.push(`${title}: ${a.name || 'attachment'} (${e.message})`); }
      }
      const doc = new DOMParser().parseFromString('<body>' + sanitize(p.html) + '</body>', 'text/html');
      for (const n of doc.querySelectorAll('img[data-file], a.att[data-file]')) {
        const rel = saved.get(n.dataset.file);
        if (rel) n.dataset.bk = bkHref(rel);
        else if (n.nodeName === 'IMG') n.replaceWith(doc.createTextNode('(picture missing from this backup)'));
      }
      const iso = v => (v ? new Date(v).toISOString() : '');
      const head = ['---', `title: ${JSON.stringify(title)}`, `tags: ${JSON.stringify(p.tags)}`,
        `created: ${iso(rec.created)}`, `updated: ${iso(rec.updated)}`, `pinned: ${!!rec.pinned}`, '---', ''].join('\n');
      zip.add(md, head + `# ${title}\n\n` + toMarkdown(doc.body.innerHTML), true);
      readable++;
    }
    if (locked.length) {
      const enc = `${root}/Locked notes (encrypted)`;
      for (const rec of locked) {
        const row = await db.get('items', V.path.note(rec.id));
        if (!row || !row.data || !row.data.enc) { missing.push(`Locked note ${rec.id} (being changed or deleted; not stored encrypted yet)`); continue; }
        zip.add(`${enc}/notes/${rec.id}.json`, JSON.stringify(row.data));
        for (const f of rec.files || []) {
          if (!(await local(f.id))) fetched.push(f.id);
          try {
            zip.add(`${enc}/files/${f.id}`, new Uint8Array(await V.readRawFile(f.id)));
            files++;
          } catch (e) { missing.push(`Locked note ${rec.id}: attachment ${f.id} (${e.message})`); }
        }
      }
      for (const l of V.S.locks.values()) zip.add(`${enc}/locks/${l.id}.json`, JSON.stringify(l));
      for (const nb of V.S.notebooks.values()) zip.add(`${enc}/notebooks/${nb.id}.json`, JSON.stringify(nb));
    }
    zip.add(`${root}/README.txt`, [
      `Vault Notes backup, made ${new Date().toLocaleString('en-AU')} (app version ${VERSION}).`,
      '',
      `Notes: ${readable} readable note${readable === 1 ? '' : 's'}, in folders named after their notebooks. Each note is a Markdown (.md) file;`,
      'its pictures and attachments are in the folder of the same name ending in " files". Notes in the Trash are in the Trash folder.',
      'Long names are shortened so the backup can be unzipped on Windows.',
      '',
      ...(locked.length ? [
        `Locked notes (encrypted): ${locked.length} note${locked.length === 1 ? '' : 's'} locked on this device, copied as stored on this device and still encrypted.`,
        'Only Vault Notes can read them, with their passwords. For the record, the format is: AES-256-GCM (12-byte IV first),',
        'with the key made from the password by PBKDF2-SHA256 using the salt and rounds in locks/; each note is bound to "note:<aadId>" (or "note:<id>" if it has none)',
        'and each attachment to "file:<id>".',
      ] : ['Every note was readable when this backup was made.']),
      ...(open ? ['Warning: notes that were unlocked when this backup was made are saved readable here, without their password.'] : []),
      ...(held ? [`${held} note${held === 1 ? ' was' : 's were'} in a notebook locked on another device but not yet encrypted on this device, so ${held === 1 ? 'it is' : 'they are'} saved readable.`] : []),
      '',
      missing.length ? `Not included (${missing.length}):\n` + missing.map(m => ' - ' + m).join('\n') : 'Every attachment was included.',
      '',
    ].join('\n'));
    const parts = zip.finish();
    download(`${root}.zip`, new Blob(parts, { type: 'application/zip' }));
    toast(`Backup saved: ${readable} notes and ${files} attachments` + (locked.length ? `, plus ${locked.length} locked note${locked.length === 1 ? '' : 's'} still encrypted` : '') + '.'
      + (missing.length ? ` ${missing.length} item${missing.length === 1 ? ' was' : 's were'} not available; see README.txt in the backup.` : ''), { ms: 12000, error: missing.length > 0 });
  } catch (e) {
    errorToast(e);
  } finally {
    // Free the space taken by attachments downloaded only for this backup.
    for (const fid of fetched) await db.update('files', V.path.file(fid), c => (c && c.blob && c.rev && !c.dirty ? { ...c, blob: null } : undefined)).catch(() => {});
  }
}

// ---------- search box ----------

function recentSearches() { try { return JSON.parse(localStorage.getItem('vn.recent') || '[]'); } catch { return []; } }
function rememberSearch(q) {
  q = q.trim();
  // Searches made while something is unlocked are not kept: they may contain words from locked notes.
  if (!q || V.S.keys.size) return;
  const r = [q, ...recentSearches().filter(x => x !== q)].slice(0, 8);
  localStorage.setItem('vn.recent', JSON.stringify(r));
}

const runSearch = debounce(() => { A.limit = 300; render(); }, 120);

function searchHelp(anchor) {
  const add = s => { const q = $('#q'); q.value = (q.value.trim() + ' ' + s).trimStart(); A.q = q.value; q.focus(); runSearch(); };
  const recent = recentSearches();
  menu(anchor, [
    ...(recent.length ? [{ header: 'Recent searches' }, ...recent.map(r => ({ label: r, icon: 'search', action: () => { $('#q').value = r; A.q = r; runSearch(); } })), '-'] : []),
    { header: 'Search tips (click to add)' },
    { label: '"exact phrase"', action: () => add('""') },
    { label: '-word  leaves out notes with the word', action: () => add('-') },
    { label: '#tag  or  tag:name', action: () => add('#') },
    { label: 'in:notebook name', action: () => add('in:') },
    { label: 'has:image   has:file   has:pdf', action: () => add('has:image') },
    { label: 'has:checklist   has:link', action: () => add('has:checklist') },
    { label: 'is:pinned   is:locked   is:trash', action: () => add('is:pinned') },
    { label: 'after:2026-01-01   before:2026-12-31', action: () => add('after:') },
    { label: 'type:docx  (attachment file type)', action: () => add('type:') },
  ]);
}

// ---------- settings ----------

function appKey() { return DROPBOX_APP_KEY || localStorage.getItem('vn.appkey') || ''; }

async function settingsDlg() {
  const s = A.set;
  const sec = (title, ...kids) => el('section', { class: 'set-sec' }, el('h3', { text: title }), ...kids);
  const status = el('p', { class: 'muted' });
  const acct = el('p', { class: 'acct' });
  const pending = await pendingCount();
  const syncBody = el('div');
  const refreshSync = () => {
    status.textContent = Sync.remote
      ? `${Sync.remote.label}: ${statusText()}. Last synced ${ago(Sync.lastSync)}.` + (pending ? ` ${pending} change${pending === 1 ? '' : 's'} waiting to upload.` : '')
      : 'Not connected. Notes are kept on this device only.';
  };
  refreshSync();
  if (Sync.remote) {
    Sync.remote.account().then(a => { acct.textContent = a.name ? `Signed in as ${a.name}${a.email ? ' (' + a.email + ')' : ''}` : ''; }).catch(() => {});
    syncBody.append(acct, el('div', { class: 'row' },
      el('button', { class: 'btn', type: 'button', text: 'Sync now', onclick: () => runSync().then(refreshSync) }),
      el('button', { class: 'btn danger', type: 'button', text: 'Disconnect…', onclick: () => disconnect() })));
  } else {
    const keyIn = el('input', { type: 'text', placeholder: 'Dropbox app key', value: appKey(), spellcheck: 'false', autocomplete: 'off' });
    syncBody.append(
      el('p', { class: 'muted', text: 'Connect once on each device. Notes go to the app\'s own folder in Dropbox (Apps › Vault Notes); the app cannot see the rest of your Dropbox. Locked notes are encrypted before they leave this device.' }),
      DROPBOX_APP_KEY ? null : el('label', { class: 'field' }, el('span', { text: 'Dropbox app key (see the setup guide)' }), keyIn),
      el('p', { class: 'field-hint', text: 'Redirect address to register in the Dropbox app console: ' + redirectUri() }),
      el('div', { class: 'row' }, el('button', {
        class: 'btn primary', type: 'button', text: 'Connect Dropbox', onclick: () => {
          const k = (DROPBOX_APP_KEY || keyIn.value).trim();
          if (!/^[a-z0-9]{8,32}$/i.test(k)) { toast('Enter the app key from the Dropbox app console first.', { error: true }); return; }
          localStorage.setItem('vn.appkey', k);
          beginAuth(k);
        },
      })),
      MOCK ? el('p', { class: 'muted', text: 'Test mode: using a simulated Dropbox.' }) : null);
  }
  const sel = (name, val, opts, onchange) => {
    const x = el('select', { name, onchange: e => onchange(e.target.value) }, opts.map(([v, l]) => el('option', { value: String(v), text: l, selected: String(v) === String(val) })));
    return x;
  };
  const chk = (label, val, onchange) => el('label', { class: 'field check' }, el('input', { type: 'checkbox', checked: !!val, onchange: e => onchange(e.target.checked) }), el('span', { text: label }));
  const ocrInfo = el('p', { class: 'muted', text: ocrQ.length ? `Reading text from ${ocrQ.length} attachment${ocrQ.length === 1 ? '' : 's'}…` : 'Text in pictures and PDFs is read on this device and added to search.' });
  let est = '';
  try { const e = await navigator.storage.estimate(); est = `This device holds about ${fmtSize(e.usage || 0)} for this app.`; } catch { /* not supported */ }

  const body = el('div', { class: 'settings' },
    sec('Sync with Dropbox', status, syncBody),
    sec('Security',
      el('label', { class: 'field' }, el('span', { text: 'Lock open notebooks and notes after inactivity' }),
        sel('al', s.autoLockMin, [[1, '1 minute'], [5, '5 minutes'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [0, 'Never']], v => { A.set = saveSettings({ autoLockMin: +v }); })),
      chk('Also lock when the app has been in the background for over a minute', s.lockOnHide, v => { A.set = saveSettings({ lockOnHide: v }); }),
      el('p', { class: 'muted', text: 'Locked items use AES-256 encryption with your password (PBKDF2, 600,000 rounds). Forgotten passwords cannot be recovered.' })),
    sec('Search',
      chk('Read text in pictures and PDFs (OCR)', s.ocr, v => { A.set = saveSettings({ ocr: v }); if (v) scanOcr(); }),
      ocrInfo,
      el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', text: 'Re-read all attachments', onclick: () => { scanOcr(true); toast('Reading attachments in the background.'); } }))),
    sec('Appearance',
      el('label', { class: 'field' }, el('span', { text: 'Theme' }), sel('th', s.theme, [['system', 'Match device'], ['light', 'Light'], ['dark', 'Dark']], v => { A.set = saveSettings({ theme: v }); applyTheme(); }))),
    sec('Storage on this device',
      el('p', { class: 'muted', text: est || 'Notes are stored in this browser.' }),
      Sync.remote ? el('div', { class: 'row' }, el('button', {
        class: 'btn', type: 'button', text: 'Free up space', onclick: async () => {
          const r = await evictFiles();
          toast(`Removed ${r.n} downloaded attachment${r.n === 1 ? '' : 's'} (${fmtSize(r.bytes)}). They download again when opened.`);
        },
      })) : null),
    sec('Backup',
      el('p', { class: 'muted', text: 'Save every note and attachment into one zip file on this device, readable without this app. Locked notes stay encrypted unless you unlock them first.' }),
      el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', text: 'Back up everything…', onclick: () => backupAll() }))),
    sec('About', el('p', { class: 'muted', text: `Vault Notes ${VERSION}${DEVICE ? ' · device profile ' + DEVICE : ''}. Open-source parts: Tesseract.js and pdf.js (Apache-2.0).` })),
  );
  await dialog({ title: 'Settings', body, ok: 'Done', cancel: null, wide: true });
}

async function disconnect() {
  const pending = await pendingCount();
  const v = await dialog({
    title: 'Disconnect Dropbox?',
    intro: pending ? `${pending} change${pending === 1 ? ' has' : 's have'} not reached Dropbox yet. Sync first if you want to keep ${pending === 1 ? 'it' : 'them'} on your other devices.` : 'Your notes stay in Dropbox and on your other devices.',
    fields: [{ name: 'erase', label: 'Also remove all notes from this device (for a shared or lost device)', type: 'checkbox', value: false }],
    ok: 'Disconnect', danger: true,
  });
  if (!v) return;
  const remote = Sync.remote;
  await editor.flush();
  setRemote(null);
  await syncIdle();
  V.lockAll();
  const revoked = remote && remote.revoke ? await remote.revoke() : true;
  const auth = loadAuth();
  if (auth && auth.account) localStorage.setItem('vn.prevAccount', auth.account);
  clearAuth();
  await forget();
  if (v.erase) {
    await db.destroy();
    for (const k of Object.keys(localStorage)) if (k.startsWith('vn.')) localStorage.removeItem(k);
    location.replace(location.pathname);
    return;
  }
  // Revisions and pending deletions are kept, so reconnecting to the same Dropbox loses nothing.
  // Connecting to a different account later uploads everything (see init).
  setRemote(null);
  toast(revoked ? 'Disconnected. Notes stay on this device.'
    : 'Disconnected here, but Dropbox could not be told (offline?). To withdraw access fully, remove Vault Notes under Connected apps in your Dropbox settings.', { ms: revoked ? 3000 : 12000 });
}

// ---------- sync status ----------

function statusText() {
  switch (Sync.status) {
    case 'syncing': return Sync.progress && Sync.progress.total > 20 ? `Syncing ${Sync.progress.done}/${Sync.progress.total}` : 'Syncing…';
    case 'ok': return 'Up to date';
    case 'pending': return 'Changes waiting';
    case 'offline': return 'Offline, saved here';
    case 'auth': return 'Sign in again';
    case 'error': return 'Sync problem';
    case 'idle': return 'Connected';
    default: return 'This device only';
  }
}
function updateStatus() {
  const b = $('#btnSync');
  b.dataset.state = Sync.status;
  $('#syncText').textContent = statusText() + (ocrQ.length ? ` · reading ${ocrQ.length}` : '');
  const held = Sync.held ? ` ${Sync.held} note${Sync.held === 1 ? '' : 's'}${Sync.heldFiles ? ` and ${Sync.heldFiles} attachment${Sync.heldFiles === 1 ? '' : 's'}` : ''} will upload once the locked notebook is unlocked here.` : '';
  b.title = (Sync.error ? Sync.error.message : (Sync.lastSync ? 'Last synced ' + ago(Sync.lastSync) + '.' : '')) + held;
}

const deferredWarning = debounce(() => toast('Some attachments are not on this device yet, so they could not be encrypted. ' +
  'They stay unencrypted in Dropbox until this device is online and syncs; leave the app open until it shows “Up to date”.', { error: true, ms: 10000 }), 300);

// ---------- auto-lock ----------

let lastActive = Date.now(), hiddenAt = 0;
for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(ev, () => { lastActive = Date.now(); }, { passive: true, capture: true });
setInterval(() => {
  if (!backingUp && V.S.keys.size && A.set.autoLockMin && Date.now() - lastActive > A.set.autoLockMin * 60000) lockAllNow('Locked after inactivity.');
}, 15000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); editor.flush(); return; }
  if (!backingUp && A.set.lockOnHide && V.S.keys.size && hiddenAt && Date.now() - hiddenAt > 60000) lockAllNow('Locked while the app was in the background.');
  if (!backingUp && A.set.autoLockMin && V.S.keys.size && Date.now() - lastActive > A.set.autoLockMin * 60000) lockAllNow('Locked after inactivity.');
  schedule(500);
});
addEventListener('pagehide', () => { editor.flush(); });

// ---------- wiring ----------

function applyTheme() {
  const t = A.set.theme;
  if (t === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
}

function wire() {
  $('#btnNewNote').addEventListener('click', () => newNote());
  $('#btnNewNote2').addEventListener('click', () => newNote());
  $('#btnSettings').addEventListener('click', settingsDlg);
  $('#btnSync').addEventListener('click', () => { if (Sync.remote) { runSync(); if (Sync.status === 'auth' || Sync.status === 'error') settingsDlg(); } else settingsDlg(); });
  $('#btnLockAll').addEventListener('click', () => lockAllNow('Everything is locked.'));
  $('#btnBackNav').addEventListener('click', () => showPane('nav'));
  $('#btnSearchHelp').addEventListener('click', e => searchHelp(e.currentTarget));
  $('#emptyTrash').addEventListener('click', emptyTrash);
  $('#scopeChip').addEventListener('click', () => { A.scopeOnly = !A.scopeOnly; render(); });
  $('#sortSel').addEventListener('change', e => { A.set = saveSettings({ sort: e.target.value }); render(); });
  const q = $('#q');
  q.addEventListener('input', () => { A.q = q.value; if (!A.q) editor.clearHighlight(); runSearch(); });
  q.addEventListener('keydown', e => {
    if (e.key === 'Escape') { q.value = ''; A.q = ''; editor.clearHighlight(); render(); }
    if (e.key === 'Enter' && lastResults && lastResults.length && A.tab === 'notes') { rememberSearch(q.value); openNote(lastResults[0].id, { highlight: lastMatched }); }
  });
  for (const b of $('#searchTabs').querySelectorAll('button')) b.addEventListener('click', () => { A.tab = b.dataset.tab; render(); });
  document.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); showPane('list'); q.focus(); q.select(); }
    else if (e.altKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newNote(); }
    else if (mod && e.shiftKey && e.key.toLowerCase() === 'l') { e.preventDefault(); lockAllNow('Everything is locked.'); }
  });
  addEventListener('online', () => schedule(300));
  setInterval(() => { if (!document.hidden && navigator.onLine !== false) schedule(0); }, 60000);
  setInterval(updateStatus, 30000);

  V.on(ev => {
    if (ev.type === 'reset') { rebuildIndex().then(render); return; }
    if (ev.type === 'ids') { if (ev.id === A.noteId) editor.renameFiles(ev.map); return; }
    if (ev.type === 'deferred') { deferredWarning(); return; }
    if (ev.type === 'error') { toast(ev.message, { error: true, ms: 10000 }); return; }
    if (ev.type === 'clash') {
      toast('This note changed on another device while saving. Your version is kept as a conflict copy.', { ms: 10000,
        action: { label: 'Open the copy', run: () => openNote(ev.copy) } });
      return;
    }
    if (ev.type === 'note' || (ev.type === 'remote' && ev.kind === 'note')) {
      indexNote(ev.id);
      if (ev.type === 'remote' && ev.id === A.noteId) editor.remoteChanged();
      if (ev.type === 'remote') { const p = V.S.plain.get(ev.id); if (p) for (const a of p.atts) if (a.ocrStatus === 'pending') enqueueOcr(ev.id, a.id); }
      render();
      return;
    }
    if (ev.type === 'removed') {
      if (ev.kind === 'note') { index.remove(ev.id); if (ev.id === A.noteId) { A.noteId = null; editor.open(null); } }
      render();
      return;
    }
    if (ev.type === 'notebook' || ev.type === 'remote') { render(); if (A.noteId) editor.renderHead(); return; }
    if (ev.type === 'locked') {
      for (const id of [...index.docs.keys()]) if (!V.isReadable(id)) index.remove(id);
      if (A.noteId && !V.isReadable(A.noteId)) editor.renderLocked();
      else if (A.noteId) editor.renderHead();
      render();
    }
  });
  onSync(() => { updateStatus(); });
}

const app = {
  showPane, newNote, openNote, moveNoteDlg, noteLockMenu, unlock, pickFiles, enqueueOcr, lightbox, showOcr,
  openAttachment, downloadAttachment, exportNote, backupAll, copyNoteLink, restore, deleteForever, trash,
  showTag: t => setView({ kind: 'tag', id: t }),
};

async function init() {
  applyTheme();
  document.execCommand('defaultParagraphSeparator', false, 'p');
  editor = new Editor($('#editorPane'), app);
  wire();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && (location.hostname !== 'localhost' || new URLSearchParams(location.search).get('sw') === '1')) {
    // A new version takes over in the background; a banner (which other messages cannot cover)
    // offers to switch to it now.
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || document.getElementById('updateBar')) return; // first install: nothing to switch from
      const bar = el('div', { id: 'updateBar', class: 'update-bar', role: 'status' },
        el('span', { text: 'A new version of Vault Notes is ready.' }),
        el('button', { class: 'btn primary', type: 'button', text: 'Reload', onclick: async () => {
          try { await editor.flush(); location.reload(); } catch (e) { errorToast(e); }
        } }));
      document.body.append(bar);
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
      reg.update().catch(() => {});
      // Phones often resume the app without restarting it: check again when it comes back into view.
      let checked = Date.now();
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && Date.now() - checked > 5 * 60000) { checked = Date.now(); reg.update().catch(() => {}); }
      });
    }).catch(e => console.warn('Service worker', e));
  }
  V.hooks.fetchFile = fetchFile;
  V.hooks.beforeRemote = (id, d) => editor.beforeRemote(id, d);
  V.hooks.changed = () => schedule(1500);
  let justConnected = false;
  try { justConnected = await finishAuth(); } catch (e) { errorToast(e); }
  await V.load();
  if (MOCK) setRemote(new MockRemote(Number(new URLSearchParams(location.search).get('mockpage')) || 2000));
  else {
    const auth = loadAuth();
    if (auth && justConnected) {
      // A different Dropbox account than last time (or unknown): upload everything there.
      const prev = localStorage.getItem('vn.prevAccount');
      localStorage.removeItem('vn.prevAccount');
      if (!prev || prev !== auth.account) {
        for (const r of await db.all('items')) if (r.rev && !r.deleted) await db.put('items', { ...r, dirty: true });
      }
    }
    if (auth) setRemote(new DropboxRemote(auth));
  }
  updateStatus();
  if (justConnected) toast('Connected to Dropbox. Syncing your notes…', { ms: 5000 });
  const hash = location.hash.match(/^#note:([a-z0-9_-]+)$/);
  if (hash && V.S.notes.has(hash[1])) openNote(hash[1]);
  scanOcr();
  window.__vn = { V, index, A, Sync, editor }; // for debugging in the console
}

init().catch(e => { console.error(e); document.body.prepend(el('div', { class: 'fatal', text: 'Vault Notes could not start: ' + e.message })); });
