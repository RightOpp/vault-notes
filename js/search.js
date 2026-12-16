// Full-text search: an in-memory inverted index over note titles, tags, text,
// attachment names and the text read from images and PDFs.
// Matching: exact words, word stems (meeting ~ meetings ~ meet), prefixes (as you type)
// and small typos. Query syntax: "exact phrase", -exclude, tag:x or #x, notebook:x / in:x,
// has:image|file|pdf|checklist|text, is:pinned|locked|trash, before:2026-01-31, after:2026-01-01, type:pdf.
// Pure module: no DOM, so it can be tested in Node.

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'it', 'at', 'by', 'be', 'as', 'with', 'this', 'that', 'from']);

export function norm(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
}
export function tokens(s) {
  return norm(s).match(/[\p{L}\p{N}]+/gu) || [];
}
export function stem(w) {
  if (w.length <= 3 || /^\d+$/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (/(xes|ches|shes|zes)$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  const undouble = x => (/([^lsz])\1$/.test(x) ? x.slice(0, -1) : x);
  if (w.endsWith('ing') && w.length > 5) return undouble(w.slice(0, -3));
  if (w.endsWith('ed') && w.length > 4) return undouble(w.slice(0, -2));
  return w;
}
export function hashtags(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(/(?:^|[\s(])#([\p{L}\p{N}_-]{1,50})/gu)) out.add(norm(m[1]));
  return [...out];
}

function lev(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

const FILTER_KEYS = new Set(['tag', 'notebook', 'in', 'has', 'is', 'before', 'after', 'type']);

export function parseQuery(str) {
  const q = { terms: [], phrases: [], not: [], notPhrases: [], tags: [], notTags: [], notebooks: [], notNotebooks: [], has: [], notHas: [], is: [], notIs: [], before: null, after: null, types: [], notTypes: [], raw: str || '' };
  const re = /(-)?(?:([a-z]+):)?(?:"([^"]*)"?|(\S+))/gi;
  let m;
  while ((m = re.exec(str || ''))) {
    if (!m[0]) { re.lastIndex++; continue; }
    const neg = !!m[1];
    let key = (m[2] || '').toLowerCase();
    let val = m[3] !== undefined ? m[3] : (m[4] || '');
    const quoted = m[3] !== undefined;
    if (key && !FILTER_KEYS.has(key)) { val = m[2] + ':' + val; key = ''; }
    if (!key && !quoted && val.startsWith('#') && val.length > 1) { key = 'tag'; val = val.slice(1); }
    if (key) {
      const v = norm(val).trim();
      if (!v) continue;
      if (key === 'tag') (neg ? q.notTags : q.tags).push(v.replace(/^#/, ''));
      else if (key === 'notebook' || key === 'in') (neg ? q.notNotebooks : q.notebooks).push(v);
      else if (key === 'has') (neg ? q.notHas : q.has).push(v);
      else if (key === 'is') (neg ? q.notIs : q.is).push(v);
      else if (key === 'type') (neg ? q.notTypes : q.types).push(v.replace(/^\./, ''));
      else if ((key === 'before' || key === 'after') && !neg) {
        // Both ends include the day named, in this device's time zone.
        const d = parseDay(v);
        if (d) q[key] = key === 'before' ? new Date(d.y, d.m - 1, d.d + 1).getTime() - 1 : new Date(d.y, d.m - 1, d.d).getTime();
      }
      continue;
    }
    if (quoted) {
      const p = tokens(val).join(' ');
      if (p) (neg ? q.notPhrases : q.phrases).push(p);
      if (!neg) for (const t of tokens(val)) q.terms.push({ t, phrase: true });
      continue;
    }
    for (const t of tokens(val)) (neg ? q.not : q.terms).push({ t, phrase: false });
  }
  const content = q.terms.filter(x => !STOP.has(x.t));
  if (content.length) q.terms = q.terms.filter(x => !STOP.has(x.t) || x.phrase);
  return q;
}

// 2026-01-31 or 31/1/2026 (day first, as in Australia).
export function parseDay(v) {
  let m = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(v);
  let y, mo, d;
  if (m) { y = +m[1]; mo = +m[2]; d = m[3] ? +m[3] : 1; }
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v))) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y, m: mo, d };
}

export function isEmptyQuery(q) {
  return !q.terms.length && !q.phrases.length && !q.not.length && !q.notPhrases.length && !q.tags.length && !q.notTags.length &&
    !q.notebooks.length && !q.notNotebooks.length && !q.has.length && !q.notHas.length && !q.is.length && !q.notIs.length &&
    q.before === null && q.after === null && !q.types.length && !q.notTypes.length;
}
export function hasTextQuery(q) { return q.terms.length > 0 || q.phrases.length > 0; }

const W = { title: 4, tags: 4, body: 1, attName: 2, attText: 1 };

export class SearchIndex {
  constructor() {
    this.docs = new Map();   // id -> doc
    this.post = new Map();   // term -> Map(id -> weight)
    this._vocab = null;
  }

  // doc: { id, title, tags:[], body, atts:[{id, name, type, text}] }
  add(input) {
    this.remove(input.id);
    const terms = new Map();
    const bump = (t, w) => terms.set(t, (terms.get(t) || 0) + w);
    const addText = (text, w) => {
      for (const t of tokens(text)) {
        if (t.length > 40 || STOP.has(t)) continue;
        bump(t, w);
        const s = stem(t);
        if (s !== t) bump(s, w * 0.9);
      }
    };
    const tags = [...new Set([...(input.tags || []).map(norm), ...hashtags(input.body)])];
    addText(input.title, W.title);
    addText(tags.join(' '), W.tags);
    addText(input.body, W.body);
    const atts = (input.atts || []).map(a => ({ id: a.id, name: a.name || '', type: a.type || '', text: a.text || '', n: norm((a.name || '') + ' \n ' + (a.text || '')) }));
    for (const a of atts) { addText(a.name, W.attName); addText(a.text, W.attText); }
    const doc = {
      id: input.id, title: input.title || '', body: input.body || '', tags, atts,
      nTitle: tokens(input.title).join(' '), nBody: tokens(input.body).join(' '),
      nAtts: atts.map(a => tokens(a.name + ' ' + a.text).join(' ')),
      terms: [...terms.keys()],
    };
    for (const [t, w] of terms) {
      let m = this.post.get(t);
      if (!m) { m = new Map(); this.post.set(t, m); }
      m.set(input.id, Math.log2(1 + w));
    }
    this.docs.set(input.id, doc);
    this._vocab = null;
  }

  remove(id) {
    const d = this.docs.get(id);
    if (!d) return;
    for (const t of d.terms) {
      const m = this.post.get(t);
      if (!m) continue;
      m.delete(id);
      if (!m.size) this.post.delete(t);
    }
    this.docs.delete(id);
    this._vocab = null;
  }

  has(id) { return this.docs.has(id); }
  get size() { return this.docs.size; }

  vocab() {
    if (!this._vocab) this._vocab = [...this.post.keys()].sort();
    return this._vocab;
  }

  allTags() {
    const c = new Map();
    for (const d of this.docs.values()) for (const t of d.tags) c.set(t, (c.get(t) || 0) + 1);
    return c;
  }

  // Index terms a query word matches, with a quality factor.
  expand(q, isLast) {
    const out = new Map();
    const add = (t, f) => { if (this.post.has(t) && (out.get(t) || 0) < f) out.set(t, f); };
    add(q, 1);
    const s = stem(q);
    add(s, 0.95);
    if (q.length >= 2 && (isLast || q.length >= 3)) {
      const v = this.vocab();
      let lo = 0, hi = v.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (v[mid] < q) lo = mid + 1; else hi = mid; }
      for (let i = lo, n = 0; i < v.length && v[i].startsWith(q) && n < 300; i++, n++) add(v[i], v[i] === q ? 1 : 0.7);
    }
    if (q.length >= 4) {
      let docs = 0;
      for (const t of out.keys()) docs += this.post.get(t).size;
      if (docs < 5) {
        const max = q.length >= 8 ? 2 : 1;
        for (const t of this.vocab()) {
          if (Math.abs(t.length - q.length) > max || out.has(t)) continue;
          if (lev(q, t, max) <= max) add(t, 0.45);
        }
      }
    }
    return out;
  }

  // filter(id) -> bool applies the structural filters (notebook, pinned, trash...), supplied by the app.
  search(q, filter = () => true) {
    const N = Math.max(1, this.docs.size);
    const cand = [];
    for (const id of this.docs.keys()) if (filter(id)) cand.push(id);
    const candSet = new Set(cand);
    const matched = new Set();
    const hits = new Map(); // id -> score
    let partial = false;

    if (q.terms.length) {
      const per = q.terms.map((term, i) => {
        const ex = this.expand(term.t, i === q.terms.length - 1 && !term.phrase);
        const scores = new Map();
        for (const [t, f] of ex) {
          const m = this.post.get(t);
          const idf = Math.log(1 + N / m.size);
          for (const [id, w] of m) {
            if (!candSet.has(id)) continue;
            const sc = w * idf * f;
            if ((scores.get(id) || 0) < sc) scores.set(id, sc);
          }
          matched.add(t);
        }
        return scores;
      });
      // AND across words; fall back to OR when nothing contains every word
      let ids = [...per[0].keys()].filter(id => per.every(s => s.has(id)));
      if (!ids.length && per.length > 1) {
        partial = true;
        ids = [...new Set(per.flatMap(s => [...s.keys()]))];
      }
      for (const id of ids) hits.set(id, per.reduce((a, s) => a + (s.get(id) || 0), 0));
    } else {
      for (const id of cand) hits.set(id, 0);
    }

    for (const ph of q.phrases) {
      for (const id of [...hits.keys()]) {
        const d = this.docs.get(id);
        const inIt = d.nTitle.includes(ph) || d.nBody.includes(ph) || d.nAtts.some(a => a.includes(ph));
        if (!inIt) hits.delete(id); else hits.set(id, hits.get(id) + 2);
      }
    }
    for (const ph of q.notPhrases) {
      for (const id of [...hits.keys()]) {
        const d = this.docs.get(id);
        if (d.nTitle.includes(ph) || d.nBody.includes(ph) || d.nAtts.some(a => a.includes(ph))) hits.delete(id);
      }
    }
    for (const n of q.not) {
      const bad = new Set();
      for (const t of [n.t, stem(n.t)]) { const m = this.post.get(t); if (m) for (const id of m.keys()) bad.add(id); }
      for (const id of bad) hits.delete(id);
    }

    const results = [...hits].map(([id, score]) => ({ id, score, matchedAtts: this.matchedAtts(id, matched) }));
    return { results, matched, partial };
  }

  matchedAtts(id, matched) {
    const d = this.docs.get(id);
    if (!d || !matched.size) return [];
    return d.atts.filter(a => tokens(a.name + ' ' + a.text).some(t => matched.has(t) || matched.has(stem(t)))).map(a => a.id);
  }

  // Segments [{text, hit}] for showing a snippet with highlighted words.
  static highlight(text, matched, maxLen = 0) {
    text = String(text || '');
    const segs = [];
    let first = -1;
    const re = /[\p{L}\p{N}]+/gu;
    let last = 0, m;
    const marks = [];
    while ((m = re.exec(text))) {
      const n = norm(m[0]);
      if (matched.has(n) || matched.has(stem(n))) { marks.push([m.index, m.index + m[0].length]); if (first < 0) first = m.index; }
    }
    let start = 0, end = text.length;
    if (maxLen && text.length > maxLen) {
      start = Math.max(0, (first < 0 ? 0 : first) - Math.floor(maxLen / 3));
      if (start > 0) { const sp = text.indexOf(' ', start); if (sp > -1 && sp - start < 20) start = sp + 1; }
      end = Math.min(text.length, start + maxLen);
    }
    last = start;
    for (const [a, b] of marks) {
      if (b <= start || a >= end) continue;
      if (a > last) segs.push({ text: text.slice(last, a), hit: false });
      segs.push({ text: text.slice(Math.max(a, start), Math.min(b, end)), hit: true });
      last = Math.min(b, end);
    }
    if (last < end) segs.push({ text: text.slice(last, end), hit: false });
    if (start > 0) segs.unshift({ text: '… ', hit: false });
    if (end < text.length) segs.push({ text: ' …', hit: false });
    return { segs, found: first >= 0 };
  }
}
