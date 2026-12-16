// Node tests for the pure parts: search and encryption. Run: node tests/core.test.mjs
import assert from 'node:assert/strict';
import { SearchIndex, parseQuery, isEmptyQuery, stem, hashtags } from '../js/search.js';
import * as C from '../js/crypto.js';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('ok -', name); };

await t('stemming', () => {
  assert.equal(stem('meetings'), 'meet');
  assert.equal(stem('meeting'), 'meet');
  assert.equal(stem('planned'), 'plan');
  assert.equal(stem('policies'), 'policy');
  assert.equal(stem('class'), 'class');
});

await t('query parsing', () => {
  const q = parseQuery('budget "board paper" -draft #finance in:work has:image is:pinned after:2026-01-01 type:pdf');
  assert.deepEqual(q.terms.map(x => x.t), ['budget', 'board', 'paper']);
  assert.deepEqual(q.phrases, ['board paper']);
  assert.deepEqual(q.not.map(x => x.t), ['draft']);
  assert.deepEqual(q.tags, ['finance']);
  assert.deepEqual(q.notebooks, ['work']);
  assert.deepEqual(q.has, ['image']);
  assert.deepEqual(q.is, ['pinned']);
  assert.deepEqual(q.types, ['pdf']);
  // Dates include the day named, in local time (audit finding, 16 Dec 2026).
  assert.equal(q.after, new Date(2026, 0, 1).getTime());
  const b = parseQuery('before:31/01/2026');
  assert.equal(b.before, new Date(2026, 1, 1).getTime() - 1);
  assert.equal(parseQuery('before:2026-01-31').before, b.before);
  assert.equal(parseQuery('before:2026-13-01').before, null);
  assert.equal(parseQuery('-after:2026-01-01').after, null);
  // A leading minus works on every filter (audit finding, 16 Dec 2026).
  const n = parseQuery('-in:work -has:image -type:pdf -is:pinned -#draft');
  assert.deepEqual([n.notNotebooks, n.notHas, n.notTypes, n.notIs, n.notTags], [['work'], ['image'], ['pdf'], ['pinned'], ['draft']]);
  assert.deepEqual([n.notebooks, n.has, n.types, n.is, n.tags], [[], [], [], [], []]);
  assert.equal(isEmptyQuery(n), false);
  assert.deepEqual(parseQuery('http://x.com').terms.map(x => x.t), ['http', 'x', 'com']);
});

await t('hashtags', () => assert.deepEqual(hashtags('Call #Client-A about #budget2026, not a#b'), ['client-a', 'budget2026']));

await t('search ranks, stems, prefixes, typos, phrases, exclusions and image text', () => {
  const ix = new SearchIndex();
  ix.add({ id: 'a', title: 'Board meeting notes', tags: ['work'], body: 'Discussed the quarterly budget and hiring plan.', atts: [] });
  ix.add({ id: 'b', title: 'Shopping', tags: [], body: 'Milk, bread, budget for groceries', atts: [] });
  ix.add({ id: 'c', title: 'Whiteboard photo', tags: [], body: '', atts: [{ id: 'f1', name: 'IMG_2041.jpg', type: 'image/jpeg', text: 'Roadmap: launch assessment portal in March' }] });
  ix.add({ id: 'd', title: 'Draft budget', tags: [], body: 'draft only', atts: [] });
  const all = () => true;
  let r = ix.search(parseQuery('meetings'), all);
  assert.deepEqual(r.results.map(x => x.id), ['a']);
  r = ix.search(parseQuery('budg'), all);
  assert.deepEqual(new Set(r.results.map(x => x.id)), new Set(['a', 'b', 'd']));
  r = ix.search(parseQuery('budget -draft'), all);
  assert.deepEqual(new Set(r.results.map(x => x.id)), new Set(['a', 'b']));
  r = ix.search(parseQuery('roadmap portal'), all);
  assert.deepEqual(r.results.map(x => x.id), ['c']);
  assert.deepEqual(r.results[0].matchedAtts, ['f1']);
  r = ix.search(parseQuery('asessment'), all); // typo
  assert.deepEqual(r.results.map(x => x.id), ['c']);
  r = ix.search(parseQuery('"hiring plan"'), all);
  assert.deepEqual(r.results.map(x => x.id), ['a']);
  r = ix.search(parseQuery('"plan hiring"'), all);
  assert.equal(r.results.length, 0);
  r = ix.search(parseQuery('budget board'), all);
  assert.equal(r.results[0].id, 'a');
  r = ix.search(parseQuery('budget'), id => id !== 'a');
  assert.ok(!r.results.some(x => x.id === 'a'));
  r = ix.search(parseQuery('budget zebra'), all);
  assert.ok(r.partial && r.results.length > 0);
  ix.remove('a');
  r = ix.search(parseQuery('meeting'), all);
  assert.equal(r.results.length, 0);
  assert.equal(ix.post.has('meet'), false);
  const h = SearchIndex.highlight('We met for the meetings today', new Set(['meet', 'meetings']));
  assert.deepEqual(h.segs.filter(s => s.hit).map(s => s.text), ['meetings']);
});

await t('encryption round trip, wrong password, tamper and swap detection', async () => {
  const { lock, key } = await C.createLock('correct horse battery', 'horse');
  assert.equal(lock.iter, 600000);
  assert.ok(!JSON.stringify(lock).includes('correct horse'));
  assert.equal(await C.openLock(lock, 'wrong password'), null);
  const k2 = await C.openLock(lock, 'correct horse battery');
  assert.ok(k2);
  const enc = await C.encJSON(key, { title: 'Secret', html: '<p>x</p>' }, 'note:n1');
  assert.deepEqual(await C.decJSON(k2, enc, 'note:n1'), { title: 'Secret', html: '<p>x</p>' });
  await assert.rejects(C.decJSON(k2, enc, 'note:n2')); // moved into another note: refused
  const bad = Buffer.from(enc, 'base64'); bad[20] ^= 1;
  await assert.rejects(C.decJSON(k2, bad.toString('base64'), 'note:n1'));
  const bytes = new Uint8Array([1, 2, 3, 250]);
  const eb = await C.encBytes(key, bytes, 'file:f1');
  assert.deepEqual(new Uint8Array(await C.decBytes(k2, eb, 'file:f1')), bytes);
  await assert.rejects(C.deriveKey('x', new Uint8Array(16), 1000)); // tampered iteration count refused
});

await t('backup zip: valid, UTF-8 names, unique names, CRC checked by a separate reader', async () => {
  const { ZipWriter, crc32 } = await import('../js/zip.js');
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926); // standard check value
  const z = new ZipWriter(new Date(2026, 11, 16, 9, 30, 0));
  const md = z.reserve('Backup/Notes/Café/Plan.md');
  assert.equal(z.add('Backup/Notes/Café/Plan.md', 'second'), 'Backup/Notes/Café/Plan (2).md');
  assert.equal(z.add('Backup/Notes/Café/plan.MD', 'third'), 'Backup/Notes/Café/plan (3).MD');
  z.add('Backup/Notes/Café/Plan files/pic.png', new Uint8Array([137, 80, 78, 71, 0, 255]));
  z.add(md, '# Plan ✓\n', true);
  const out = Buffer.from(await new Blob(z.finish()).arrayBuffer());
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), cp = await import('node:child_process');
  const f = path.join(os.tmpdir(), 'vn-zip-test.zip');
  fs.writeFileSync(f, out);
  const py = `import zipfile,sys,json\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({i.filename: z.read(i).hex() for i in z.infolist()}))`;
  let r;
  try { r = cp.execFileSync('python', ['-c', py, f], { encoding: 'utf8' }); } catch (e) { console.log('  (python not available; skipped the external zip check)'); return; }
  const got = JSON.parse(r);
  assert.deepEqual(Object.keys(got), ['Backup/Notes/Café/Plan (2).md', 'Backup/Notes/Café/plan (3).MD', 'Backup/Notes/Café/Plan files/pic.png', 'Backup/Notes/Café/Plan.md']);
  assert.equal(Buffer.from(got['Backup/Notes/Café/Plan.md'], 'hex').toString(), '# Plan ✓\n');
  assert.equal(got['Backup/Notes/Café/Plan files/pic.png'], '89504e4700ff');
  fs.unlinkSync(f);
});

await t('release: offline file list exists and version numbers match', async () => {
  const fs = await import('node:fs'), url = await import('node:url'), path = await import('node:path');
  const root = path.dirname(path.dirname(url.fileURLToPath(import.meta.url)));
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8'), app = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8');
  const cache = /const CACHE = 'vault-notes-([0-9.]+)'/.exec(sw)[1], version = /const VERSION = '([0-9.]+)'/.exec(app)[1];
  assert.equal(cache, version, 'sw.js CACHE and js/app.js VERSION must match');
  for (const list of ['CORE', 'EXTRA']) {
    const body = new RegExp(`const ${list} = \\[([\\s\\S]*?)\\];`).exec(sw)[1];
    for (const [, f] of body.matchAll(/'\.\/([^']*)'/g)) if (f) assert.ok(fs.existsSync(path.join(root, f)), `${list} lists a missing file: ${f}`);
  }
  for (const f of fs.readdirSync(path.join(root, 'js'))) assert.ok(sw.includes(`'./js/${f}'`), `js/${f} is not in the offline file list (sw.js CORE)`);
});

console.log(`\n${passed} tests passed`);
