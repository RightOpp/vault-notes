// Offline support: the app shell is cached so the app opens with no connection.
// Only this site's own files are cached; Dropbox traffic is never touched.
const CACHE = 'vault-notes-1.1.1';
const CORE = [
  './', './index.html', './manifest.webmanifest', './css/app.css', './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png',
  './js/app.js', './js/config.js', './js/crypto.js', './js/db.js', './js/editor.js', './js/ocr.js', './js/remote-dropbox.js',
  './js/remote-mock.js', './js/sanitize.js', './js/search.js', './js/sync.js', './js/ui.js', './js/util.js', './js/vault.js', './js/zip.js',
];
const EXTRA = [
  './vendor/tesseract/tesseract.min.js', './vendor/tesseract/worker.min.js', './vendor/tesseract/tesseract-core-simd-lstm.wasm.js',
  './vendor/tesseract/tesseract-core-lstm.wasm.js', './vendor/tesseract/lang/eng.traineddata.gz', './vendor/pdfjs/pdf.min.mjs', './vendor/pdfjs/pdf.worker.min.mjs',
];

// GitHub Pages lets browsers keep files for 10 minutes, so every fetch here skips the browser's own
// cache: otherwise a new version could be installed with the old version's files.
const fresh = u => new Request(u, { cache: 'reload' });

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE.map(fresh))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
    // The text-reading libraries are large; fetch them in the background so OCR works offline later.
    const c = await caches.open(CACHE);
    for (const u of EXTRA) { if (!(await c.match(u))) await c.add(fresh(u)).catch(() => {}); }
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const key = req.mode === 'navigate' ? './index.html' : req;
    const hit = await c.match(key, { ignoreSearch: true });
    const net = fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(r => { if (r.ok && r.type === 'basic' && !r.redirected) c.put(key, r.clone()); return r; }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    return (await net) || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
  })());
});
