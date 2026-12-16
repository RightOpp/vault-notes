// Reads text out of attachments so search can find it: OCR for images (Tesseract.js),
// the text layer of PDFs (pdf.js) with OCR for scanned pages, and plain text files.
// Everything runs on the device; nothing is sent anywhere.

const BASE = new URL('../vendor/', import.meta.url).href;
let workerP = null;

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src));
    document.head.append(s);
  });
}

async function tesseract() {
  if (!workerP) {
    workerP = (async () => {
      if (!window.Tesseract) await loadScript(BASE + 'tesseract/tesseract.min.js');
      return window.Tesseract.createWorker('eng', 1, {
        workerPath: BASE + 'tesseract/worker.min.js',
        corePath: BASE + 'tesseract/',
        langPath: BASE + 'tesseract/lang',
        gzip: true, workerBlobURL: false, cacheMethod: 'none',
      });
    })().catch(e => { workerP = null; throw e; });
  }
  return workerP;
}

// Large phone photos are slow to read; 2200 px on the long side is plenty for text.
async function prepare(blob) {
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, 2200 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close && bmp.close();
  return c;
}

const tidy = t => String(t || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

export async function ocrImage(blob) {
  const w = await tesseract();
  const { data } = await w.recognize(await prepare(blob));
  return tidy(data.text);
}

async function pdfText(bytes) {
  const pdfjs = await import(BASE + 'pdfjs/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = BASE + 'pdfjs/pdf.worker.min.mjs';
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, disableFontFace: true }).promise;
  try {
    const pages = Math.min(doc.numPages, 60);
    const parts = [];
    for (let i = 1; i <= pages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      parts.push(tc.items.map(it => (it.str || '') + (it.hasEOL ? '\n' : ' ')).join(''));
    }
    let text = tidy(parts.join('\n'));
    // Scanned PDF: little or no text layer, so OCR the first pages.
    if (text.replace(/\s/g, '').length < 40 * Math.min(pages, 3)) {
      const ocr = [];
      for (let i = 1; i <= Math.min(doc.numPages, 10); i++) {
        const page = await doc.getPage(i);
        const vp = page.getViewport({ scale: 2 });
        const c = document.createElement('canvas');
        c.width = Math.min(vp.width, 2600); c.height = Math.round(vp.height * (c.width / vp.width));
        const g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: g, viewport: page.getViewport({ scale: 2 * (c.width / vp.width) }) }).promise;
        const w = await tesseract();
        const { data } = await w.recognize(c);
        ocr.push(data.text);
      }
      text = tidy(text + '\n' + ocr.join('\n'));
    }
    return text;
  } finally {
    doc.destroy();
  }
}

export async function extractText(att, bytes) {
  const type = att.type || '';
  const name = att.name || '';
  if (/^image\/(png|jpe?g|gif|webp|bmp)$/.test(type)) return ocrImage(new Blob([bytes], { type }));
  if (type === 'application/pdf' || /\.pdf$/i.test(name)) return pdfText(bytes);
  if (type.startsWith('text/') || /\.(txt|md|markdown|csv|tsv|json|log|xml|html?)$/i.test(name)) {
    let t = new TextDecoder().decode(bytes.slice(0, 400000));
    if (/html?$/i.test(type) || /\.html?$/i.test(name)) t = new DOMParser().parseFromString(t, 'text/html').body.textContent || '';
    return tidy(t);
  }
  return '';
}
