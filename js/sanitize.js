// Allow-list HTML sanitiser. Every piece of note HTML passes through here before it is
// shown or saved, including HTML that arrives from Dropbox or the clipboard.

const ALLOWED = {
  P: [], DIV: [], BR: [], SPAN: ['style'], B: [], STRONG: [], I: [], EM: [], U: [], S: [], STRIKE: [], DEL: [],
  MARK: [], SUB: [], SUP: [], H1: [], H2: [], H3: [], H4: [], UL: ['class'], OL: ['start'], LI: ['data-checked'],
  BLOCKQUOTE: [], PRE: [], CODE: [], A: ['href', 'data-file', 'class', 'title'], IMG: ['data-file', 'alt', 'class'],
  HR: [], TABLE: [], THEAD: [], TBODY: [], TR: [], TH: ['colspan', 'rowspan'], TD: ['colspan', 'rowspan'],
};
const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'FRAME', 'FRAMESET', 'OBJECT', 'EMBED', 'TEMPLATE', 'NOSCRIPT', 'SVG', 'MATH',
  'HEAD', 'TITLE', 'META', 'LINK', 'BASE', 'FORM', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'VIDEO', 'AUDIO', 'SOURCE',
  'TRACK', 'CANVAS', 'APPLET', 'PORTAL', 'DIALOG']);
const CLASSES = new Set(['att', 'checklist', 'img-small', 'img-medium']);
const ID = /^[a-z0-9_-]{1,64}$/;
const COLOUR = /^(#[0-9a-f]{3,8}|rgba?\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*(,\s*[\d.]+\s*)?\)|[a-z]{3,20})$/i;

function cleanAttr(tag, name, value) {
  switch (name) {
    case 'href': {
      const v = value.trim();
      if (/^(https?:|mailto:|tel:)/i.test(v) || /^#note:[a-z0-9_-]{1,64}$/.test(v)) return v;
      return null;
    }
    case 'data-file': return ID.test(value) ? value : null;
    case 'data-checked': return value === 'true' ? 'true' : 'false';
    case 'class': {
      const c = value.split(/\s+/).filter(x => CLASSES.has(x));
      return c.length ? c.join(' ') : null;
    }
    case 'colspan': case 'rowspan': case 'start': {
      const n = parseInt(value, 10);
      return n >= 1 && n <= 1000 ? String(n) : null;
    }
    case 'style': {
      const out = [];
      for (const decl of value.split(';')) {
        const [p, ...rest] = decl.split(':');
        const prop = (p || '').trim().toLowerCase();
        const val = rest.join(':').trim();
        if ((prop === 'background-color' || prop === 'color') && COLOUR.test(val)) out.push(`${prop}: ${val}`);
      }
      return out.length ? out.join('; ') : null;
    }
    case 'alt': case 'title': return value.slice(0, 300);
    default: return null;
  }
}

function clean(node) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === 3) continue; // text
    if (child.nodeType !== 1) { child.remove(); continue; } // comments, processing instructions
    const tag = child.nodeName.toUpperCase();
    if (DROP.has(tag)) { child.remove(); continue; }
    const allowed = ALLOWED[tag];
    if (!allowed) {
      clean(child);
      child.replaceWith(...child.childNodes);
      continue;
    }
    for (const a of [...child.attributes]) {
      const name = a.name.toLowerCase();
      const v = allowed.includes(name) ? cleanAttr(tag, name, a.value) : null;
      if (v === null) child.removeAttribute(a.name);
      else if (v !== a.value) child.setAttribute(name, v);
    }
    if (tag === 'IMG' && !child.hasAttribute('data-file')) { child.remove(); continue; }
    if (tag === 'A' && child.hasAttribute('href')) { child.setAttribute('rel', 'noopener noreferrer'); }
    clean(child);
  }
}

export function sanitize(html) {
  const doc = new DOMParser().parseFromString('<!doctype html><html><body>' + String(html || '') + '</body></html>', 'text/html');
  clean(doc.body);
  // rel is added for safety but is not in the allow-list, so strip it from the stored copy
  for (const a of doc.body.querySelectorAll('a[rel]')) a.removeAttribute('rel');
  return doc.body.innerHTML;
}

const BLOCK = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'LI', 'BLOCKQUOTE', 'PRE', 'TR', 'TABLE', 'UL', 'OL', 'HR', 'BR']);

// Plain text of note HTML, with line breaks between blocks; used for search and word counts.
export function htmlToText(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString('<!doctype html><body>' + html, 'text/html');
  const out = [];
  const walk = n => {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) out.push(c.nodeValue);
      else if (c.nodeType === 1) {
        const t = c.nodeName;
        if (t === 'IMG') { out.push(' ' + (c.getAttribute('alt') || '') + ' '); continue; }
        if (t === 'TD' || t === 'TH') out.push(' ');
        if (BLOCK.has(t)) out.push('\n');
        walk(c);
        if (BLOCK.has(t)) out.push('\n');
      }
    }
  };
  walk(doc.body);
  return out.join('').replace(/[ \t ]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}
