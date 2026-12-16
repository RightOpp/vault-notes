// The note editor: title, tags, rich text with checklists, images and attachments.

import * as V from './vault.js';
import { sanitize, htmlToText } from './sanitize.js';
import { svg, icon, iconBtn, toast, errorToast, menu, dialog } from './ui.js';
import { el, debounce, fmtDateLong, fmtSize, escapeHtml } from './util.js';
import { norm, stem } from './search.js';

const isImage = t => /^image\/(png|jpe?g|gif|webp|bmp|avif)$/.test(t || '');

export class Editor {
  constructor(root, app) {
    this.root = root;
    this.app = app;
    this.noteId = null;
    this.dirty = false;
    this.savedRange = null;
    this.saveSoon = debounce(() => this.flush(), 700);
    this.build();
  }

  build() {
    const tb = (name, title, fn) => el('button', { type: 'button', class: 'tb', title, 'aria-label': title, html: svg(name), onmousedown: e => e.preventDefault(), onclick: fn });
    const tt = (text, title, fn, cls = '') => el('button', { type: 'button', class: 'tb txt ' + cls, title, 'aria-label': title, text, onmousedown: e => e.preventDefault(), onclick: fn });
    this.crumb = el('button', { class: 'crumb', type: 'button', title: 'Move to another notebook', onclick: () => this.app.moveNoteDlg(this.noteId) });
    this.lockBadge = el('span', { class: 'lock-badge', hidden: true });
    this.pinBtn = iconBtn('pin', 'Pin note', () => this.togglePin());
    this.lockBtn = iconBtn('lock', 'Lock or unlock this note', () => this.app.noteLockMenu(this.noteId, this.lockBtn));
    this.head = el('div', { class: 'ed-head' },
      iconBtn('back', 'Back to list', () => this.app.showPane('list'), 'only-mobile'),
      el('div', { class: 'ed-crumbs' }, icon('folder'), this.crumb, this.lockBadge),
      el('div', { class: 'ed-actions' }, this.pinBtn, this.lockBtn, iconBtn('more', 'More', e => this.moreMenu(e.currentTarget))));
    this.toolbar = el('div', { class: 'ed-toolbar', role: 'toolbar', 'aria-label': 'Formatting' },
      tb('undo', 'Undo (Ctrl+Z)', () => this.exec('undo')), tb('redo', 'Redo (Ctrl+Y)', () => this.exec('redo')), el('span', { class: 'tb-sep' }),
      tt('H1', 'Heading 1', () => this.block('h1')), tt('H2', 'Heading 2', () => this.block('h2')), tt('H3', 'Heading 3', () => this.block('h3')), el('span', { class: 'tb-sep' }),
      tt('B', 'Bold (Ctrl+B)', () => this.exec('bold'), 'b'), tt('I', 'Italic (Ctrl+I)', () => this.exec('italic'), 'i'),
      tt('U', 'Underline (Ctrl+U)', () => this.exec('underline'), 'u'), tt('S', 'Strikethrough', () => this.exec('strikeThrough'), 's'),
      tb('mark', 'Highlight', () => this.highlight()), el('span', { class: 'tb-sep' }),
      tb('ul', 'Bulleted list', () => this.exec('insertUnorderedList')), tb('ol', 'Numbered list', () => this.exec('insertOrderedList')),
      tb('todo', 'Checklist', () => this.checklist()), tb('quote', 'Quote', () => this.block('blockquote')), tb('code', 'Code block', () => this.block('pre')),
      el('span', { class: 'tb-sep' }),
      tb('link', 'Link (Ctrl+K in text)', () => this.link()), tb('table', 'Table', () => this.table()), tb('hr', 'Divider', () => this.exec('insertHorizontalRule')),
      tb('image', 'Insert image or photo', () => this.app.pickFiles('image/*')), tb('clip', 'Attach files', () => this.app.pickFiles('')),
      tb('eraser', 'Clear formatting', () => { this.exec('removeFormat'); this.exec('formatBlock', '<p>'); }));
    this.title = el('textarea', { class: 'ed-title', rows: 1, placeholder: 'Title', 'aria-label': 'Title', spellcheck: 'true' });
    this.tagWrap = el('div', { class: 'ed-tags' });
    this.tagInput = el('input', { class: 'tag-input', placeholder: 'Add tag', 'aria-label': 'Add tag', list: 'tagList', autocomplete: 'off' });
    this.body = el('div', { class: 'ed-body', contenteditable: 'true', spellcheck: 'true', role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Note' });
    this.meta = el('div', { class: 'ed-meta' });
    this.trashBar = el('div', { class: 'banner', hidden: true });
    this.scroll = el('div', { class: 'ed-scroll' }, this.trashBar, this.title, this.tagWrap, this.body, this.meta);
    this.doc = el('div', { class: 'ed-doc' }, this.head, this.toolbar, this.scroll);
    this.lockScreen = el('div', { class: 'ed-locked', hidden: true });
    this.empty = el('div', { class: 'ed-empty' }, el('div', { class: 'empty-art', html: svg('note') }), el('p', { text: 'Select a note, or create one.' }),
      el('button', { class: 'btn primary', text: 'New note', onclick: () => this.app.newNote() }));
    this.root.replaceChildren(this.doc, this.lockScreen, this.empty);
    this.show('empty');

    this.title.addEventListener('input', () => { this.autosize(); this.touch(); });
    this.title.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); this.focusBody(true); } });
    this.body.addEventListener('input', e => { if (e.inputType === 'insertText' && (e.data === ' ' || e.data === ' ')) this.markdownShortcut(); this.touch(); });
    this.body.addEventListener('keydown', e => this.onKey(e));
    this.body.addEventListener('paste', e => this.onPaste(e));
    this.body.addEventListener('drop', e => this.onDrop(e));
    this.body.addEventListener('dragover', e => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
    this.body.addEventListener('click', e => this.onClick(e));
    document.addEventListener('selectionchange', () => {
      const s = getSelection();
      if (s.rangeCount && this.body.contains(s.anchorNode)) this.savedRange = s.getRangeAt(0).cloneRange();
    });
    this.tagInput.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); this.addTag(this.tagInput.value); }
      else if (e.key === 'Backspace' && !this.tagInput.value) { const t = this.tags(); if (t.length) { this.setTags(t.slice(0, -1)); } }
    });
    this.tagInput.addEventListener('change', () => { if (this.tagInput.value.trim()) this.addTag(this.tagInput.value); });
    this.tagInput.addEventListener('blur', () => { if (this.tagInput.value.trim()) this.addTag(this.tagInput.value); });
  }

  show(which) {
    this.doc.hidden = which !== 'doc';
    this.lockScreen.hidden = which !== 'lock';
    this.empty.hidden = which !== 'empty';
  }

  autosize() { this.title.style.height = 'auto'; this.title.style.height = this.title.scrollHeight + 'px'; }
  touch() {
    if (!this.noteId || this.readOnly) return;
    if (!this.body.firstChild) this.body.innerHTML = '<p><br></p>';
    this.dirty = true; this.saveSoon(); this.updateMeta(); this.updateEmpty();
  }

  // ---------- open / render ----------

  async open(id, { focus = false, highlight = null } = {}) {
    await this.flush();
    this.noteId = id;
    this.shown = null;
    this.highlightTerms = highlight;
    if (!id || !V.S.notes.has(id)) { this.noteId = null; this.show('empty'); return; }
    if (!V.isReadable(id)) { this.renderLocked(); return; }
    this.render();
    if (focus) this.focusTitle();
  }

  renderLocked() {
    // Clear the hidden editor too, so no text from the note stays in the page while it is locked.
    this.saveSoon.cancel();
    if (this.dirty) this.keepUnsaved();
    this.dirty = false;
    this.shown = null;
    this.title.value = '';
    this.body.replaceChildren();
    this.tagWrap.replaceChildren();
    this.clearHighlight();
    const rec = V.S.notes.get(this.noteId);
    const lid = V.readLock(rec);
    const lock = V.S.locks.get(lid);
    const pw = el('input', { type: 'password', placeholder: 'Password', autocomplete: 'current-password', 'aria-label': 'Password' });
    const err = el('div', { class: 'dlg-err', role: 'alert' });
    const btn = el('button', { class: 'btn primary', type: 'submit', text: 'Unlock' });
    const form = el('form', { class: 'unlock-form' }, pw, btn);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (!pw.value) return;
      btn.disabled = true; btn.textContent = 'Unlocking…'; err.textContent = '';
      try {
        const ok = await this.app.unlock(lid, pw.value);
        if (!ok) { err.textContent = 'That password is not right.'; pw.select(); }
      } catch (ex) { err.textContent = ex.message; }
      btn.disabled = false; btn.textContent = 'Unlock';
    });
    this.lockScreen.replaceChildren(
      iconBtn('back', 'Back to list', () => this.app.showPane('list'), 'only-mobile lock-back'),
      el('div', { class: 'lock-art', html: svg('lock') }),
      el('h2', { text: `${V.lockLabel(lid)} is locked` }),
      el('p', { class: 'muted', text: 'Enter the password to read and edit. It stays open until you lock it or the app locks itself.' }),
      lock && lock.hint ? el('p', { class: 'hint' }, el('strong', { text: 'Hint: ' }), lock.hint) : null,
      form, err);
    this.show('lock');
    setTimeout(() => pw.focus(), 50);
  }

  render() {
    const id = this.noteId, rec = V.S.notes.get(id), p = V.S.plain.get(id);
    this.readOnly = !!rec.trashed;
    this.title.value = p.title;
    this.title.readOnly = this.readOnly;
    this.body.contentEditable = this.readOnly ? 'false' : 'true';
    this.toolbar.hidden = this.readOnly;
    this.tagInput.disabled = this.readOnly;
    this.body.innerHTML = sanitize(p.html) || '<p><br></p>'; // sanitised: safe to assign
    this.shown = { title: p.title, html: p.html, tags: JSON.stringify(p.tags) };
    this.updateEmpty();
    this.hydrate();
    this.renderTags(p.tags);
    this.renderHead();
    this.trashBar.hidden = !rec.trashed;
    if (rec.trashed) {
      this.trashBar.replaceChildren(el('span', { text: 'This note is in the Trash.' }),
        el('button', { class: 'btn small', text: 'Restore', onclick: () => this.app.restore(id) }),
        el('button', { class: 'btn small danger', text: 'Delete forever', onclick: () => this.app.deleteForever(id) }));
    }
    this.updateMeta();
    this.show('doc');
    requestAnimationFrame(() => this.autosize());
    this.scroll.scrollTop = 0;
    this.applyHighlight();
  }

  renderHead() {
    const rec = V.S.notes.get(this.noteId);
    if (!rec) return;
    const nb = V.S.notebooks.get(rec.notebookId);
    this.crumb.textContent = V.nbChain(rec.notebookId).reverse().map(n => n.name).join(' / ') || (nb ? nb.name : 'Inbox');
    const prot = V.protection(rec);
    this.lockBadge.hidden = !prot;
    if (prot) this.lockBadge.replaceChildren(icon('unlock'), el('span', { text: prot.by === 'note' ? 'Locked note, open' : 'In locked notebook, open' }));
    this.pinBtn.classList.toggle('on', !!rec.pinned);
    this.pinBtn.title = rec.pinned ? 'Unpin note' : 'Pin note';
    this.lockBtn.innerHTML = svg(prot ? 'unlock' : 'lock');
    this.lockBtn.classList.toggle('on', !!prot);
  }

  updateMeta() {
    const rec = this.noteId && V.S.notes.get(this.noteId);
    if (!rec) return;
    const words = (this.body.innerText.match(/\S+/g) || []).length;
    const p = V.S.plain.get(this.noteId);
    const n = p ? p.atts.filter(a => !a.detached).length : 0;
    this.meta.textContent = `Edited ${fmtDateLong(rec.updated)} · Created ${fmtDateLong(rec.created)} · ${words} word${words === 1 ? '' : 's'}` + (n ? ` · ${n} attachment${n === 1 ? '' : 's'}` : '');
  }

  // Put picture sources and attachment labels back in after loading (they are not stored in the HTML).
  hydrate(scope = this.body) {
    const id = this.noteId;
    for (const img of scope.querySelectorAll('img[data-file]')) {
      if (img.getAttribute('src')) continue;
      img.classList.add('loading');
      V.attachmentURL(id, img.dataset.file).then(u => { if (this.noteId === id) { img.src = u; img.classList.remove('loading'); } })
        .catch(() => { img.classList.remove('loading'); img.classList.add('missing'); });
    }
    for (const a of scope.querySelectorAll('a.att[data-file]')) {
      a.contentEditable = 'false';
      const x = V.attachment(id, a.dataset.file);
      if (x) a.textContent = `${x.att.name} · ${fmtSize(x.att.size)}`;
    }
  }

  applyHighlight() {
    if (!window.CSS || !CSS.highlights) return;
    CSS.highlights.delete('search');
    const matched = this.highlightTerms;
    if (!matched || !matched.size) return;
    const ranges = [];
    const walk = (root) => {
      const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = tw.nextNode())) {
        const re = /[\p{L}\p{N}]+/gu;
        let m;
        while ((m = re.exec(n.nodeValue))) {
          const w = norm(m[0]);
          if (matched.has(w) || matched.has(stem(w))) {
            const r = new Range(); r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length); ranges.push(r);
          }
        }
      }
    };
    walk(this.body);
    if (ranges.length) {
      CSS.highlights.set('search', new Highlight(...ranges));
      const first = ranges[0].startContainer.parentElement;
      if (first) first.scrollIntoView({ block: 'center' });
    }
  }
  clearHighlight() { this.highlightTerms = null; if (window.CSS && CSS.highlights) CSS.highlights.delete('search'); }

  // ---------- tags ----------

  tags() { return [...this.tagWrap.querySelectorAll('.tag-chip')].map(c => c.dataset.tag); }
  renderTags(tags) {
    this.tagWrap.replaceChildren(icon('tag'), ...tags.map(t => el('span', { class: 'tag-chip', dataset: { tag: t } },
      el('button', { type: 'button', class: 'tag-name', text: '#' + t, title: 'Show notes with this tag', onclick: () => this.app.showTag(t) }),
      this.readOnly ? null : el('button', { type: 'button', class: 'tag-x', 'aria-label': 'Remove tag ' + t, html: svg('x'), onclick: () => this.setTags(this.tags().filter(x => x !== t)) }))),
    this.readOnly ? '' : this.tagInput);
  }
  setTags(tags) { this.renderTags(tags); this.touch(); this.tagInput.focus(); }
  addTag(v) {
    const t = norm(v).replace(/^#+/, '').replace(/[^\p{L}\p{N}_ -]/gu, '').trim().replace(/\s+/g, '-').slice(0, 50);
    this.tagInput.value = '';
    if (!t || this.tags().includes(t)) return;
    this.setTags([...this.tags(), t]);
  }

  // ---------- saving ----------

  serialize() {
    const c = this.body.cloneNode(true);
    for (const i of c.querySelectorAll('img')) { i.removeAttribute('src'); i.classList.remove('loading', 'missing'); }
    for (const x of c.querySelectorAll('[contenteditable]')) x.removeAttribute('contenteditable');
    return sanitize(c.innerHTML);
  }

  async flush() {
    this.saveSoon.cancel();
    if (!this.dirty || !this.noteId) return;
    this.dirty = false;
    const id = this.noteId;
    try {
      if (!V.isReadable(id)) { this.keepUnsaved(); return; }
      await V.saveNote(id, { title: this.title.value, html: this.serialize(), tags: this.tags() });
      const p = V.S.plain.get(id);
      if (p && this.noteId === id) this.shown = { title: p.title, html: p.html, tags: JSON.stringify(p.tags) };
      if (this.noteId === id) this.renderHead();
    } catch (e) {
      this.dirty = true;
      errorToast(e);
    }
  }

  // The note can no longer be saved (it was locked elsewhere): offer the typing on the clipboard.
  keepUnsaved(msg = 'This note was locked before your last changes could be saved.') {
    const text = [this.title.value, this.body.innerText].filter(Boolean).join('\n\n');
    if (!text.trim()) return;
    toast(msg, { error: true, ms: 60000,
      action: { label: 'Copy them', run: () => navigator.clipboard.writeText(text).then(() => toast('Copied.')).catch(() => {}) } });
  }

  // Is this the same title, text and tags the editor started from? (Then the change from Dropbox
  // was only to pinning, OCR text or similar, and typing can carry on.)
  sameAsShown(p) {
    return !!(p && this.shown && p.title === this.shown.title && p.html === this.shown.html && JSON.stringify(p.tags) === this.shown.tags);
  }

  // Called before Dropbox's version of a note replaces ours. Unsaved typing in that note is kept
  // as a copy, so neither version is lost.
  async beforeRemote(id, d) {
    if (id !== this.noteId || !this.dirty || !V.isReadable(id)) return;
    this.saveSoon.cancel(); // no save may start while we look at Dropbox's version
    if (d && this.sameAsShown(await V.peek(d))) { if (this.dirty) this.saveSoon(); return; }
    if (id !== this.noteId || !this.dirty) return;
    this.dirty = false;
    try {
      const copy = await V.forkNote(id, { title: this.title.value, html: this.serialize(), tags: this.tags() });
      toast('This note was changed on another device. Your unsaved changes are in a copy.', { ms: 10000,
        action: { label: 'Open the copy', run: () => this.app.openNote(copy) } });
    } catch (e) {
      // Never save over the other version: offer the typing on the clipboard instead.
      console.error(e);
      this.keepUnsaved('This note was changed on another device and your unsaved changes could not be kept as a copy.');
    }
  }

  // Called when another device changed the open note.
  remoteChanged() {
    if (!this.noteId) return;
    if (!V.S.notes.has(this.noteId)) { this.open(null); return; }
    if (!V.isReadable(this.noteId)) { this.renderLocked(); return; } // renderLocked offers any unsaved typing
    const p = V.S.plain.get(this.noteId);
    // Only outer details changed: keep the cursor and any typing.
    if (this.sameAsShown(p)) { this.renderHead(); this.updateMeta(); return; }
    if (this.dirty) { // typed in the moment between the copy being made and the change arriving
      const id = this.noteId;
      this.beforeRemote(id, null).then(() => { if (this.noteId === id && !this.dirty && V.isReadable(id)) this.render(); });
      return;
    }
    const top = this.scroll.scrollTop;
    this.render();
    this.scroll.scrollTop = top;
  }

  // Attachments got new file ids after re-encryption.
  renameFiles(map) {
    for (const [o, n] of Object.entries(map)) {
      for (const x of this.body.querySelectorAll(`[data-file="${o}"]`)) x.dataset.file = n;
      if (this.shown) this.shown.html = this.shown.html.split(`data-file="${o}"`).join(`data-file="${n}"`);
    }
  }

  // ---------- formatting ----------

  restoreSel() {
    const s = getSelection();
    if (this.body.contains(s.anchorNode)) return;
    this.body.focus();
    if (this.savedRange) { s.removeAllRanges(); s.addRange(this.savedRange); }
  }
  exec(cmd, val = null) {
    if (this.readOnly) return;
    this.restoreSel();
    document.execCommand(cmd, false, val);
    this.touch();
  }
  block(tag) {
    this.restoreSel();
    const cur = (document.queryCommandValue('formatBlock') || '').toLowerCase();
    this.exec('formatBlock', cur === tag ? '<p>' : `<${tag}>`);
  }
  highlight() {
    this.restoreSel();
    const s = getSelection();
    const node = s.anchorNode && (s.anchorNode.nodeType === 1 ? s.anchorNode : s.anchorNode.parentElement);
    const on = node && node.closest('span[style*="background"]');
    document.execCommand('styleWithCSS', false, true);
    document.execCommand('hiliteColor', false, on ? 'transparent' : '#fff2a8');
    document.execCommand('styleWithCSS', false, false);
    this.touch();
  }
  currentLi() {
    const s = getSelection();
    const n = s.anchorNode && (s.anchorNode.nodeType === 1 ? s.anchorNode : s.anchorNode.parentElement);
    return n && this.body.contains(n) ? n.closest('li') : null;
  }
  checklist() {
    this.restoreSel();
    let li = this.currentLi();
    if (li && li.parentElement.classList.contains('checklist')) {
      li.parentElement.classList.remove('checklist');
      for (const x of li.parentElement.children) x.removeAttribute('data-checked');
      this.exec('insertUnorderedList');
      return;
    }
    if (!li || li.parentElement.tagName !== 'UL') document.execCommand('insertUnorderedList');
    li = this.currentLi();
    if (li) {
      li.parentElement.classList.add('checklist');
      for (const x of li.parentElement.children) if (!x.hasAttribute('data-checked')) x.setAttribute('data-checked', 'false');
    }
    this.touch();
  }
  async link() {
    this.restoreSel();
    const range = this.savedRange && this.savedRange.cloneRange();
    const text = range ? range.toString() : '';
    const v = await dialog({
      title: 'Add link', fields: [{ name: 'url', label: 'Web address', placeholder: 'https://', value: /^https?:/.test(text) ? text : '' },
        ...(text ? [] : [{ name: 'text', label: 'Text to show' }])], ok: 'Add link',
      validate: x => (/^(https?:\/\/|mailto:|tel:)\S+$/i.test(x.url.trim()) || /^[\w-]+(\.[\w-]+)+/.test(x.url.trim()) ? '' : 'Enter a full web address, such as https://example.com'),
    });
    if (!v) return;
    let url = v.url.trim();
    if (!/^(https?:|mailto:|tel:)/i.test(url)) url = 'https://' + url;
    this.body.focus();
    const s = getSelection();
    if (range) { s.removeAllRanges(); s.addRange(range); }
    if (text) document.execCommand('createLink', false, url);
    else document.execCommand('insertHTML', false, `<a href="${escapeHtml(url)}">${escapeHtml(v.text || url)}</a>&nbsp;`);
    this.touch();
  }
  table() {
    const row = n => '<tr>' + '<td><br></td>'.repeat(n) + '</tr>';
    this.exec('insertHTML', `<table><tbody>${row(3)}${row(3)}${row(3)}</tbody></table><p><br></p>`);
  }

  onKey(e) {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); e.stopPropagation(); this.link(); return; }
    if (e.key === 'Tab') {
      const li = this.currentLi();
      if (li) { e.preventDefault(); this.exec(e.shiftKey ? 'outdent' : 'indent'); }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      const li = this.currentLi();
      if (li && li.parentElement.classList.contains('checklist')) {
        setTimeout(() => { const n = this.currentLi(); if (n && n !== li && n.parentElement.classList.contains('checklist')) n.setAttribute('data-checked', 'false'); }, 0);
      }
      return;
    }
  }

  // Typing "# ", "- ", "1. ", "[] " or "> " at the start of a line formats it.
  // Runs after the space is inserted (the input event), because phone keyboards do not send key events.
  markdownShortcut() {
    const s = getSelection();
    if (!s.isCollapsed || !s.anchorNode || s.anchorNode.nodeType !== 3) return;
    const node = s.anchorNode, off = s.anchorOffset;
    const typed = node.nodeValue.slice(0, off);
    if (!/[  ]$/.test(typed)) return;
    const before = typed.slice(0, -1).replace(/ /g, ' ');
    const block = node.parentElement.closest('p,div,h1,h2,h3,li,blockquote');
    if (block && block !== this.body && this.body.contains(block)) {
      if (block.firstChild !== node) return;
    } else if (node.parentElement !== this.body || (node.previousSibling && node.previousSibling.nodeName !== 'BR' && !/^(P|DIV|H\d|UL|OL|BLOCKQUOTE|PRE|TABLE|HR)$/.test(node.previousSibling.nodeName))) return;
    const map = { '#': ['block', 'h1'], '##': ['block', 'h2'], '###': ['block', 'h3'], '-': ['ul'], '*': ['ul'], '1.': ['ol'], '[]': ['todo'], '[ ]': ['todo'], '>': ['block', 'blockquote'] };
    const act = map[before];
    if (!act || (block && block.tagName === 'LI' && act[0] !== 'todo')) return;
    node.nodeValue = node.nodeValue.slice(off);
    if (!node.nodeValue) node.nodeValue = '​';
    const r = document.createRange(); r.setStart(node, node.nodeValue === '​' ? 1 : 0); r.collapse(true); s.removeAllRanges(); s.addRange(r);
    this.savedRange = r.cloneRange();
    // Formatting commands are refused inside the input event, so apply it just after.
    setTimeout(() => {
      if (act[0] === 'block') this.exec('formatBlock', `<${act[1]}>`);
      else if (act[0] === 'ul') this.exec('insertUnorderedList');
      else if (act[0] === 'ol') this.exec('insertOrderedList');
      else this.checklist();
    }, 0);
  }

  updateEmpty() {
    const b = this.body;
    this.body.classList.toggle('empty', !b.textContent.replace(/​/g, '').trim() && !b.querySelector('img,table,hr,ul,ol,a.att'));
  }

  onClick(e) {
    const li = e.target.closest && e.target.closest('ul.checklist > li');
    if (li && !this.readOnly && e.clientX - li.getBoundingClientRect().left < 26) {
      e.preventDefault();
      li.setAttribute('data-checked', li.getAttribute('data-checked') === 'true' ? 'false' : 'true');
      this.touch();
      return;
    }
    const img = e.target.closest && e.target.closest('img[data-file]');
    if (img) { e.preventDefault(); this.attachmentMenu(img.dataset.file, img, true); return; }
    const chip = e.target.closest && e.target.closest('a.att[data-file]');
    if (chip) { e.preventDefault(); this.attachmentMenu(chip.dataset.file, chip, false); return; }
    const a = e.target.closest && e.target.closest('a[href]');
    if (a) {
      e.preventDefault();
      const href = a.getAttribute('href');
      if (href.startsWith('#note:')) { this.app.openNote(href.slice(6)); return; }
      menu(a, [
        { label: 'Open link', icon: 'link', action: () => window.open(href, '_blank', 'noopener,noreferrer') },
        !this.readOnly && { label: 'Remove link', icon: 'x', action: () => { const r = document.createRange(); r.selectNodeContents(a); const s = getSelection(); s.removeAllRanges(); s.addRange(r); document.execCommand('unlink'); this.touch(); } },
      ]);
    }
  }

  attachmentMenu(fid, node, isImg) {
    const x = V.attachment(this.noteId, fid);
    if (!x) { toast('This attachment is missing.', { error: true }); return; }
    const { att } = x;
    const setSize = c => { node.classList.remove('img-small', 'img-medium'); if (c) node.classList.add(c); this.touch(); };
    menu(node, [
      { header: att.name },
      isImg && { label: 'View', icon: 'image', action: () => this.app.lightbox(this.noteId, fid) },
      !isImg && /pdf|text\/plain|^image\//.test(att.type) && { label: 'Open', icon: 'note', action: () => this.app.openAttachment(this.noteId, fid) },
      { label: 'Download', icon: 'download', action: () => this.app.downloadAttachment(this.noteId, fid) },
      att.ocr && { label: 'Show text found in it', icon: 'search', action: () => this.app.showOcr(att) },
      isImg && !this.readOnly && '-', isImg && !this.readOnly && { label: 'Small', action: () => setSize('img-small') },
      isImg && !this.readOnly && { label: 'Medium', action: () => setSize('img-medium') },
      isImg && !this.readOnly && { label: 'Full width', action: () => setSize('') },
      !this.readOnly && '-', !this.readOnly && { label: 'Remove from note', icon: 'trash', danger: true, action: () => { node.remove(); this.touch(); } },
    ]);
  }

  // ---------- inserting files ----------

  async insertFiles(files) {
    if (!this.noteId || this.readOnly) return;
    const id = this.noteId;
    for (const f of files) {
      try {
        const att = await V.addAttachment(id, f);
        if (this.noteId !== id) return;
        const html = isImage(att.type)
          ? `<img data-file="${att.id}" alt="${escapeHtml(att.name)}">`
          : `<a class="att" data-file="${att.id}">${escapeHtml(att.name)}</a>&nbsp;`;
        this.restoreSel();
        document.execCommand('insertHTML', false, isImage(att.type) ? `<p>${html}</p><p><br></p>` : html);
        this.hydrate();
        this.touch();
        if (att.ocrStatus === 'pending') this.app.enqueueOcr(id, att.id);
      } catch (e) { errorToast(e); }
    }
    await this.flush();
  }

  onPaste(e) {
    if (this.readOnly) return;
    const dt = e.clipboardData;
    if (!dt) return;
    const files = [...dt.files];
    if (files.length) { e.preventDefault(); this.insertFiles(files); return; }
    const html = dt.getData('text/html');
    if (html) {
      e.preventDefault();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      // Pictures and files copied from another note: copy them into this note under new ids.
      const foreign = [];
      for (const x of doc.querySelectorAll('[data-file]')) {
        const fid = x.getAttribute('data-file');
        if (V.attachment(this.noteId, fid)) { x.removeAttribute('src'); continue; }
        const found = V.findAttachment(fid);
        if (found && !foreign.some(f => f.att.id === fid)) foreign.push(found);
        x.remove();
      }
      const dataImgs = [...doc.querySelectorAll('img')].filter(i => /^data:image\/(png|jpe?g|gif|webp);base64,/.test(i.getAttribute('src') || ''));
      const remote = doc.querySelectorAll('img:not([data-file])').length - dataImgs.length;
      for (const i of dataImgs) i.replaceWith(doc.createTextNode(''));
      document.execCommand('insertHTML', false, sanitize(doc.body.innerHTML));
      this.hydrate();
      this.touch();
      if (dataImgs.length) {
        const files2 = dataImgs.map((i, n) => {
          const [head, data] = i.getAttribute('src').split(',');
          const type = head.slice(5, head.indexOf(';'));
          const bin = atob(data); const u = new Uint8Array(bin.length);
          for (let k = 0; k < bin.length; k++) u[k] = bin.charCodeAt(k);
          return new File([u], `pasted-${n + 1}.${type.split('/')[1]}`, { type });
        });
        this.insertFiles(files2);
      }
      if (foreign.length) {
        Promise.all(foreign.map(async x => new File([await V.readAttachment(x.noteId, x.att.id)], x.att.name, { type: x.att.type })))
          .then(fs => this.insertFiles(fs)).catch(errorToast);
      }
      if (remote) toast('Pictures from web pages are not copied. Save the picture, then attach it.');
    }
  }

  onDrop(e) {
    const files = e.dataTransfer && [...e.dataTransfer.files];
    if (!files || !files.length || this.readOnly) return;
    e.preventDefault();
    const pos = document.caretRangeFromPoint ? document.caretRangeFromPoint(e.clientX, e.clientY) : null;
    if (pos) { const s = getSelection(); s.removeAllRanges(); s.addRange(pos); this.savedRange = pos; }
    this.insertFiles(files);
  }

  // ---------- note actions ----------

  async togglePin() {
    const rec = V.S.notes.get(this.noteId);
    try { await V.setPinned(this.noteId, !rec.pinned); this.renderHead(); } catch (e) { errorToast(e); }
  }

  moreMenu(anchor) {
    const id = this.noteId, rec = V.S.notes.get(id);
    menu(anchor, [
      { label: rec.pinned ? 'Unpin' : 'Pin to top', icon: 'pin', action: () => this.togglePin() },
      { label: 'Move to notebook…', icon: 'move', action: () => this.app.moveNoteDlg(id) },
      { label: 'Copy link to this note', icon: 'link', action: () => this.app.copyNoteLink(id) },
      '-',
      { label: 'Export as HTML (with pictures)', icon: 'download', action: () => this.app.exportNote(id, 'html') },
      { label: 'Export as Markdown', icon: 'download', action: () => this.app.exportNote(id, 'md') },
      { label: 'Print', icon: 'print', action: () => window.print() },
      '-',
      rec.trashed ? { label: 'Restore', icon: 'restore', action: () => this.app.restore(id) } : { label: 'Move to Trash', icon: 'trash', danger: true, action: () => this.app.trash(id) },
    ]);
  }

  focusTitle() { this.title.focus(); }
  focusBody(start) {
    this.body.focus();
    if (start) { const r = document.createRange(); r.setStart(this.body, 0); r.collapse(true); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
  }
  text() { return htmlToText(this.body.innerHTML); }
}
