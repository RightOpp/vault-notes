// A small zip writer (files stored without compression: pictures and PDFs are already compressed).
// No Zip64, so a backup must stay under 4 GB in total; add() throws before that limit is reached.

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const LIMIT = 0xffffffff - 64 * 1024 * 1024; // leave room for headers and the directory

function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export class ZipWriter {
  constructor(date = new Date()) {
    this.parts = [];   // Uint8Array pieces of the file, in order
    this.dir = [];     // central directory entries
    this.offset = 0;
    this.names = new Set();
    this.when = dosTime(date);
  }

  // A name not used yet in this zip: "a/b.md" then "a/b (2).md"...
  unique(name) {
    if (!this.names.has(name.toLowerCase())) return name;
    const m = /^(.*?)(\.[^./]{1,8})?$/.exec(name);
    for (let i = 2; ; i++) {
      const n = `${m[1]} (${i})${m[2] || ''}`;
      if (!this.names.has(n.toLowerCase())) return n;
    }
  }

  // Keep a name for a file added later (so other files can link to it first).
  reserve(name) {
    name = this.unique(name);
    this.names.add(name.toLowerCase());
    return name;
  }

  // name: folders separated by "/"; data: Uint8Array or string. Returns the name actually used.
  add(name, data, reserved = false) {
    if (!reserved) name = this.reserve(name);
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const nm = new TextEncoder().encode(name);
    if (this.offset + bytes.length + nm.length * 2 + 200 > LIMIT) throw new Error('This backup would be larger than 4 GB, which the zip format used here cannot hold.');
    const crc = crc32(bytes);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);          // version needed
    h.setUint16(6, 0x0800, true);      // names are UTF-8
    h.setUint16(8, 0, true);           // stored
    h.setUint16(10, this.when.time, true);
    h.setUint16(12, this.when.date, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, bytes.length, true);
    h.setUint32(22, bytes.length, true);
    h.setUint16(26, nm.length, true);
    h.setUint16(28, 0, true);
    // Each file is kept as a Blob, which the browser may hold on disk rather than in memory.
    this.parts.push(new Uint8Array(h.buffer), nm, new Blob([bytes]));
    this.dir.push({ nm, crc, size: bytes.length, offset: this.offset });
    this.offset += 30 + nm.length + bytes.length;
    return name;
  }

  // The finished zip as a list of pieces (Uint8Array or Blob; wrap in a Blob to save it).
  finish() {
    if (this.dir.length > 0xffff) throw new Error('This backup has more than 65,535 files, which the zip format used here cannot hold.');
    const start = this.offset;
    let size = 0;
    for (const e of this.dir) {
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true);
      c.setUint16(4, 20, true);
      c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true);
      c.setUint16(10, 0, true);
      c.setUint16(12, this.when.time, true);
      c.setUint16(14, this.when.date, true);
      c.setUint32(16, e.crc, true);
      c.setUint32(20, e.size, true);
      c.setUint32(24, e.size, true);
      c.setUint16(28, e.nm.length, true);
      c.setUint32(42, e.offset, true);
      this.parts.push(new Uint8Array(c.buffer), e.nm);
      size += 46 + e.nm.length;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, this.dir.length, true);
    end.setUint16(10, this.dir.length, true);
    end.setUint32(12, size, true);
    end.setUint32(16, start, true);
    this.parts.push(new Uint8Array(end.buffer));
    return this.parts;
  }
}
