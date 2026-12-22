/* Cover to Cover — Offline Multi-Format Document Engines (Zero CDN) */
(function (global) {
  'use strict';

  const utf8Dec = new TextDecoder('utf-8', { fatal: false });
  const utf16Dec = new TextDecoder('utf-16le', { fatal: false });
  const CP1252_EXTRA = [
    0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
    0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
    0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
    0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178
  ];

  function decodeUtf8(u8) {
    return utf8Dec.decode(u8);
  }
  function decodeUtf16LE(u8) {
    const even = u8.length & ~1;
    return utf16Dec.decode(even === u8.length ? u8 : u8.subarray(0, even));
  }
  function decodeCp1252(u8) {
    let out = '';
    const chunk = 8192;
    for (let i = 0; i < u8.length; i += chunk) {
      const end = Math.min(u8.length, i + chunk);
      let s = '';
      for (let j = i; j < end; j++) {
        const b = u8[j];
        if (b >= 0x80 && b <= 0x9F) s += String.fromCharCode(CP1252_EXTRA[b - 0x80]);
        else s += String.fromCharCode(b);
      }
      out += s;
    }
    return out;
  }

  function escHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function safeHref(url) {
    const u = String(url || '').trim();
    if (/^(https?:|mailto:)/i.test(u)) return u;
    return '';
  }
  function mimeForExt(name) {
    const e = String(name || '').split('.').pop().toLowerCase();
    if (e === 'png') return 'image/png';
    if (e === 'jpg' || e === 'jpeg') return 'image/jpeg';
    if (e === 'webp') return 'image/webp';
    if (e === 'gif') return 'image/gif';
    if (e === 'svg') return 'image/svg+xml';
    if (e === 'bmp') return 'image/bmp';
    if (e === 'emf') return 'image/x-emf';
    if (e === 'wmf') return 'image/x-wmf';
    return 'application/octet-stream';
  }
  function normZipPath(p) {
    const parts = String(p || '').replace(/\\/g, '/').split('/');
    const out = [];
    for (const seg of parts) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { if (out.length) out.pop(); continue; }
      out.push(seg);
    }
    return out.join('/').toLowerCase();
  }
  function resolveRelTarget(baseFile, target) {
    const t = String(target || '').replace(/\\/g, '/');
    if (!t) return '';
    if (t.startsWith('/')) return normZipPath(t.slice(1));
    const dir = baseFile.includes('/') ? baseFile.slice(0, baseFile.lastIndexOf('/') + 1) : '';
    return normZipPath(dir + t);
  }
  function parseXml(xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) return null;
    return doc;
  }
  function lname(el) {
    return el ? (el.localName || el.nodeName.split(':').pop()) : '';
  }
  function attr(el, name) {
    if (!el || !el.attributes) return '';
    for (let i = 0; i < el.attributes.length; i++) {
      const a = el.attributes[i];
      const an = a.localName || a.name.split(':').pop();
      if (an === name || a.name === name) return a.value;
    }
    return '';
  }
  function directChild(el, name) {
    if (!el) return null;
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (lname(c) === name) return c;
    }
    return null;
  }
  function directChildren(el, name) {
    const out = [];
    if (!el) return out;
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (!name || lname(c) === name) out.push(c);
    }
    return out;
  }
  function findFirst(el, name) {
    if (!el) return null;
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (lname(c) === name) return c;
      const d = findFirst(c, name);
      if (d) return d;
    }
    return null;
  }
  function findAll(el, name, out = []) {
    if (!el) return out;
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (lname(c) === name) out.push(c);
      findAll(c, name, out);
    }
    return out;
  }

  /* ---------- ZIP Reader ---------- */
  async function inflateRawBytes(comp) {
    if (global.pako && typeof global.pako.inflateRaw === 'function') {
      return global.pako.inflateRaw(comp);
    }
    if (typeof DecompressionStream === 'function') {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(comp);
      writer.close();
      const buf = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(buf);
    }
    throw new Error('ZIP decompression is unavailable.');
  }

  class ZipReader {
    constructor(u8) {
      if (!u8 || u8.length < 22) throw new Error('Invalid or empty archive.');
      this.u8 = u8;
      this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      this.entries = new Map();
      this._parseCentralDirectory();
    }
    _parseCentralDirectory() {
      const u8 = this.u8, dv = this.dv;
      const minOff = Math.max(0, u8.length - 65557);
      let eocd = -1;
      for (let i = u8.length - 22; i >= minOff; i--) {
        if (u8[i] === 0x50 && u8[i + 1] === 0x4B && u8[i + 2] === 0x05 && u8[i + 3] === 0x06) {
          eocd = i; break;
        }
      }
      if (eocd < 0) throw new Error('Corrupted ZIP archive (missing directory).');
      const totalEntries = dv.getUint16(eocd + 10, true);
      const cdSize = dv.getUint32(eocd + 12, true);
      let pos = dv.getUint32(eocd + 16, true);
      const cdEnd = Math.min(u8.length, pos + cdSize);
      for (let i = 0; i < totalEntries && pos + 46 <= cdEnd; i++) {
        if (dv.getUint32(pos, true) !== 0x02014B50) break;
        const flags = dv.getUint16(pos + 8, true);
        const method = dv.getUint16(pos + 10, true);
        const compSize = dv.getUint32(pos + 20, true);
        const uncompSize = dv.getUint32(pos + 24, true);
        const fnLen = dv.getUint16(pos + 28, true);
        const exLen = dv.getUint16(pos + 30, true);
        const cmLen = dv.getUint16(pos + 32, true);
        const localOffset = dv.getUint32(pos + 42, true);
        const nameBytes = u8.subarray(pos + 46, pos + 46 + fnLen);
        const name = (flags & 0x800) ? decodeUtf8(nameBytes) : decodeCp1252(nameBytes);
        const key = normZipPath(name);
        if (key && !key.endsWith('/')) {
          this.entries.set(key, { name, key, method, compSize, uncompSize, localOffset });
        }
        pos += 46 + fnLen + exLen + cmLen;
      }
      if (!this.entries.size) throw new Error('ZIP archive contains no readable files.');
    }
    has(path) {
      return this.entries.has(normZipPath(path));
    }
    list(prefix) {
      const p = normZipPath(prefix);
      const out = [];
      for (const k of this.entries.keys()) {
        if (!p || k.startsWith(p)) out.push(k);
      }
      return out;
    }
    async getBytes(path) {
      const e = this.entries.get(normZipPath(path));
      if (!e) return null;
      const off = e.localOffset;
      if (off + 30 > this.u8.length || this.dv.getUint32(off, true) !== 0x04034B50) {
        throw new Error('Corrupted ZIP entry: ' + e.name);
      }
      const fnLen = this.dv.getUint16(off + 26, true);
      const exLen = this.dv.getUint16(off + 28, true);
      const start = off + 30 + fnLen + exLen;
      const end = Math.min(this.u8.length, start + e.compSize);
      const comp = this.u8.subarray(start, end);
      if (e.method === 0) return comp;
      if (e.method === 8) return await inflateRawBytes(comp);
      throw new Error('Unsupported ZIP compression method: ' + e.method);
    }
    async getText(path) {
      const b = await this.getBytes(path);
      if (!b) return null;
      return decodeUtf8(b);
    }
    async getXml(path) {
      const t = await this.getText(path);
      return t ? parseXml(t) : null;
    }
  }

  /* ---------- OLE2 Compound Document (CFBF) Reader ---------- */
  class Ole2Reader {
    constructor(u8) {
      if (!u8 || u8.length < 512) throw new Error('File is too small for OLE2 format.');
      const sig = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
      for (let i = 0; i < 8; i++) {
        if (u8[i] !== sig[i]) throw new Error('Invalid OLE2 file signature.');
      }
      this.u8 = u8;
      this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      const sectorShift = this.dv.getUint16(30, true);
      const miniShift = this.dv.getUint16(32, true);
      this.sectorSize = 1 << (sectorShift >= 9 && sectorShift <= 14 ? sectorShift : 9);
      this.miniSectorSize = 1 << (miniShift >= 5 && miniShift <= 10 ? miniShift : 6);
      this.firstDirSector = this.dv.getInt32(48, true);
      this.miniCutoff = this.dv.getUint32(56, true) || 4096;
      this.firstMiniFatSector = this.dv.getInt32(60, true);
      this.firstDifatSector = this.dv.getInt32(68, true);
      this.numDifatSectors = this.dv.getUint32(72, true);
      this._buildFat();
      this._buildDirs();
      this._buildMini();
    }
    _secOffset(sec) {
      return (sec + 1) * this.sectorSize;
    }
    _readChain(startSec, table, unitSize, maxLen) {
      const chunks = [];
      let sec = startSec;
      const maxSteps = Math.min(Math.ceil(this.u8.length / unitSize) + 16, 250000);
      const seen = new Set();
      let total = 0;
      for (let step = 0; sec >= 0 && step < maxSteps; step++) {
        if (seen.has(sec)) break;
        seen.add(sec);
        const off = unitSize === this.sectorSize ? this._secOffset(sec) : sec * unitSize;
        const src = unitSize === this.sectorSize ? this.u8 : this.miniStream;
        if (!src || off < 0 || off >= src.length) break;
        const slice = src.subarray(off, Math.min(src.length, off + unitSize));
        chunks.push(slice);
        total += slice.length;
        if (maxLen && total >= maxLen) break;
        sec = sec < table.length ? table[sec] : -2;
      }
      const out = new Uint8Array(maxLen ? Math.min(total, maxLen) : total);
      let pos = 0;
      for (const c of chunks) {
        const take = Math.min(c.length, out.length - pos);
        if (take <= 0) break;
        out.set(c.subarray(0, take), pos);
        pos += take;
      }
      return out;
    }
    _buildFat() {
      const fatSecs = [];
      for (let i = 0; i < 109; i++) {
        const s = this.dv.getInt32(76 + i * 4, true);
        if (s >= 0) fatSecs.push(s);
      }
      let difat = this.firstDifatSector;
      const perSec = (this.sectorSize >> 2) - 1;
      for (let d = 0; d < this.numDifatSectors && difat >= 0 && d < 1024; d++) {
        const off = this._secOffset(difat);
        if (off + this.sectorSize > this.u8.length) break;
        for (let i = 0; i < perSec; i++) {
          const s = this.dv.getInt32(off + i * 4, true);
          if (s >= 0) fatSecs.push(s);
        }
        difat = this.dv.getInt32(off + perSec * 4, true);
      }
      const perFat = this.sectorSize >> 2;
      this.fat = new Int32Array(fatSecs.length * perFat);
      this.fat.fill(-1);
      for (let f = 0; f < fatSecs.length; f++) {
        const off = this._secOffset(fatSecs[f]);
        if (off < 0 || off + this.sectorSize > this.u8.length) continue;
        for (let i = 0; i < perFat; i++) {
          this.fat[f * perFat + i] = this.dv.getInt32(off + i * 4, true);
        }
      }
    }
    _buildDirs() {
      const dirBytes = this._readChain(this.firstDirSector, this.fat, this.sectorSize, 0);
      const dv = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
      this.streams = new Map();
      this.rootEntry = null;
      for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
        const type = dirBytes[off + 66];
        if (type === 0) continue;
        const nameLen = Math.min(64, dv.getUint16(off + 64, true));
        const name = nameLen >= 2 ? decodeUtf16LE(dirBytes.subarray(off, off + nameLen - 2)) : '';
        const startSector = dv.getInt32(off + 116, true);
        const sizeLow = dv.getUint32(off + 120, true);
        const entry = { name, key: name.toLowerCase(), type, startSector, size: sizeLow };
        if (type === 5) this.rootEntry = entry;
        else if (type === 2 && name) this.streams.set(entry.key, entry);
      }
    }
    _buildMini() {
      this.miniStream = new Uint8Array(0);
      this.miniFat = new Int32Array(0);
      if (this.rootEntry && this.rootEntry.startSector >= 0 && this.rootEntry.size > 0) {
        this.miniStream = this._readChain(this.rootEntry.startSector, this.fat, this.sectorSize, this.rootEntry.size);
      }
      if (this.firstMiniFatSector >= 0) {
        const mfBytes = this._readChain(this.firstMiniFatSector, this.fat, this.sectorSize, 0);
        const dv = new DataView(mfBytes.buffer, mfBytes.byteOffset, mfBytes.byteLength);
        this.miniFat = new Int32Array(mfBytes.length >> 2);
        for (let i = 0; i < this.miniFat.length; i++) this.miniFat[i] = dv.getInt32(i * 4, true);
      }
    }
    getStream(name) {
      const e = this.streams.get(String(name || '').toLowerCase());
      if (!e || e.size === 0 || e.startSector < 0) return null;
      if (e.size < this.miniCutoff && this.miniStream.length && this.miniFat.length) {
        return this._readChain(e.startSector, this.miniFat, this.miniSectorSize, e.size);
      }
      return this._readChain(e.startSector, this.fat, this.sectorSize, e.size);
    }
  }

  /* ---------- Relationships & Media Helpers ---------- */
  async function readRels(zip, relsPath) {
    const doc = await zip.getXml(relsPath);
    const map = new Map();
    if (!doc) return map;
    for (const rel of findAll(doc.documentElement, 'Relationship')) {
      const id = attr(rel, 'Id');
      const target = attr(rel, 'Target');
      const mode = attr(rel, 'TargetMode');
      if (id && target) map.set(id, { target, external: mode === 'External' });
    }
    return map;
  }

  /* ---------- DOCX Parser ---------- */
  async function parseDocx(bytes) {
    const zip = new ZipReader(bytes);
    const docXml = await zip.getXml('word/document.xml');
    if (!docXml) throw new Error('Invalid DOCX: missing word/document.xml.');
    const rels = await readRels(zip, 'word/_rels/document.xml.rels');
    const stylesXml = await zip.getXml('word/styles.xml');
    const numXml = await zip.getXml('word/numbering.xml');
    const blobUrls = [];
    const mediaCache = new Map();

    async function imageUrlForRel(rId) {
      const rel = rels.get(rId);
      if (!rel || rel.external) return '';
      const path = resolveRelTarget('word/document.xml', rel.target);
      if (mediaCache.has(path)) return mediaCache.get(path);
      const imgBytes = await zip.getBytes(path);
      if (!imgBytes) return '';
      const url = URL.createObjectURL(new Blob([imgBytes], { type: mimeForExt(path) }));
      blobUrls.push(url);
      mediaCache.set(path, url);
      return url;
    }

    const styles = new Map();
    if (stylesXml) {
      for (const st of findAll(stylesXml.documentElement, 'style')) {
        const id = attr(st, 'styleId');
        const nameEl = directChild(st, 'name');
        const name = nameEl ? attr(nameEl, 'val') : '';
        const pPr = directChild(st, 'pPr');
        const outLvlEl = pPr ? directChild(pPr, 'outlineLvl') : null;
        const outLvl = outLvlEl ? parseInt(attr(outLvlEl, 'val'), 10) : NaN;
        const rPr = directChild(st, 'rPr');
        const bold = !!(rPr && directChild(rPr, 'b'));
        const szEl = rPr ? directChild(rPr, 'sz') : null;
        const sz = szEl ? parseInt(attr(szEl, 'val'), 10) / 2 : 0;
        let heading = 0;
        const hm = (name + ' ' + id).match(/(?:heading|title)\s*([1-6])?/i);
        if (hm) heading = hm[1] ? Number(hm[1]) : (/subtitle/i.test(name + id) ? 2 : 1);
        else if (!Number.isNaN(outLvl) && outLvl >= 0 && outLvl <= 5) heading = outLvl + 1;
        styles.set(id, { name, heading, bold, sz });
      }
    }

    const numFormats = new Map();
    if (numXml) {
      const absMap = new Map();
      for (const abs of directChildren(numXml.documentElement, 'abstractNum')) {
        const aid = attr(abs, 'abstractNumId');
        const lvl = directChild(abs, 'lvl');
        const nf = lvl ? directChild(lvl, 'numFmt') : null;
        absMap.set(aid, nf ? attr(nf, 'val') : 'bullet');
      }
      for (const num of directChildren(numXml.documentElement, 'num')) {
        const nid = attr(num, 'numId');
        const aidEl = directChild(num, 'abstractNumId');
        const aid = aidEl ? attr(aidEl, 'val') : '';
        numFormats.set(nid, absMap.get(aid) || 'bullet');
      }
    }

    async function renderRun(rEl) {
      let html = '', text = '';
      const rPr = directChild(rEl, 'rPr');
      let bold = false, italic = false, under = false, strike = false, sup = false, sub = false, color = '', bg = '', sz = 0;
      if (rPr) {
        const bEl = directChild(rPr, 'b'); bold = !!(bEl && attr(bEl, 'val') !== '0' && attr(bEl, 'val') !== 'false');
        const iEl = directChild(rPr, 'i'); italic = !!(iEl && attr(iEl, 'val') !== '0' && attr(iEl, 'val') !== 'false');
        const uEl = directChild(rPr, 'u'); under = !!(uEl && attr(uEl, 'val') !== 'none');
        const sEl = directChild(rPr, 'strike') || directChild(rPr, 'dstrike');
        strike = !!(sEl && attr(sEl, 'val') !== '0');
        const va = directChild(rPr, 'vertAlign');
        if (va) { const v = attr(va, 'val'); sup = v === 'superscript'; sub = v === 'subscript'; }
        const cEl = directChild(rPr, 'color');
        if (cEl) {
          const cv = attr(cEl, 'val');
          if (/^[0-9a-f]{6}$/i.test(cv) && cv.toLowerCase() !== 'auto') color = '#' + cv;
        }
        const hEl = directChild(rPr, 'highlight');
        if (hEl) {
          const hv = attr(hEl, 'val');
          const HL = { yellow: '#fef08a', green: '#bbf7d0', cyan: '#bae6fd', magenta: '#fbcfe8', blue: '#bfdbfe', red: '#fecaca' };
          if (HL[hv]) bg = HL[hv];
        }
        const szEl = directChild(rPr, 'sz');
        if (szEl) { const sv = parseInt(attr(szEl, 'val'), 10); if (sv > 0) sz = sv / 2; }
      }
      let pageBreak = false;
      for (let c = rEl.firstElementChild; c; c = c.nextElementSibling) {
        const tag = lname(c);
        if (tag === 't' || tag === 'delText') {
          const t = c.textContent || '';
          text += t;
          html += escHtml(t);
        } else if (tag === 'tab') {
          text += ' ';
          html += '&emsp;';
        } else if (tag === 'br') {
          if (attr(c, 'type') === 'page') pageBreak = true;
          else { text += '\n'; html += '<br>'; }
        } else if (tag === 'drawing' || tag === 'pict') {
          const blips = findAll(c, 'blip');
          for (const bl of blips) {
            const rId = attr(bl, 'embed') || attr(bl, 'link');
            const src = rId ? await imageUrlForRel(rId) : '';
            if (src) html += `<img class="doc-img" src="${src}" alt="">`;
          }
          const imds = findAll(c, 'imagedata');
          for (const im of imds) {
            const rId = attr(im, 'id') || attr(im, 'relid');
            const src = rId ? await imageUrlForRel(rId) : '';
            if (src) html += `<img class="doc-img" src="${src}" alt="">`;
          }
        }
      }
      if (!html && !pageBreak) return { html: '', text: '', pageBreak: false };
      let style = '';
      if (color) style += `color:${color};`;
      if (bg) style += `background:${bg};color:#111;padding:0 2px;border-radius:2px;`;
      if (sz >= 8 && sz <= 72) style += `font-size:${(sz / 11).toFixed(2)}em;`;
      let wrapped = html;
      if (bold) wrapped = `<strong>${wrapped}</strong>`;
      if (italic) wrapped = `<em>${wrapped}</em>`;
      if (under) wrapped = `<u>${wrapped}</u>`;
      if (strike) wrapped = `<s>${wrapped}</s>`;
      if (sup) wrapped = `<sup>${wrapped}</sup>`;
      if (sub) wrapped = `<sub>${wrapped}</sub>`;
      if (style) wrapped = `<span style="${style}">${wrapped}</span>`;
      return { html: wrapped, text, pageBreak };
    }

    async function renderParagraph(pEl) {
      const pPr = directChild(pEl, 'pPr');
      const pStyleEl = pPr ? directChild(pPr, 'pStyle') : null;
      const stInfo = pStyleEl ? styles.get(attr(pStyleEl, 'val')) : null;
      const jcEl = pPr ? directChild(pPr, 'jc') : null;
      const jc = jcEl ? attr(jcEl, 'val') : '';
      const align = (jc === 'center' || jc === 'right' || jc === 'both') ? (jc === 'both' ? 'justify' : jc) : '';
      const numPr = pPr ? directChild(pPr, 'numPr') : null;
      const ilvlEl = numPr ? directChild(numPr, 'ilvl') : null;
      const numIdEl = numPr ? directChild(numPr, 'numId') : null;
      const ilvl = ilvlEl ? Math.min(4, Math.max(0, parseInt(attr(ilvlEl, 'val'), 10) || 0)) : 0;
      const numFmt = numIdEl ? (numFormats.get(attr(numIdEl, 'val')) || 'bullet') : '';
      let pageBreakBefore = !!(pPr && directChild(pPr, 'pageBreakBefore'));

      let inner = '', pText = '';
      const preBreaks = [];
      for (let c = pEl.firstElementChild; c; c = c.nextElementSibling) {
        const tag = lname(c);
        if (tag === 'r') {
          const rr = await renderRun(c);
          if (rr.pageBreak) preBreaks.push(true);
          inner += rr.html; pText += rr.text;
        } else if (tag === 'hyperlink') {
          const rId = attr(c, 'id');
          const rel = rId ? rels.get(rId) : null;
          const href = rel ? safeHref(rel.target) : '';
          let linkHtml = '', linkText = '';
          for (const lr of directChildren(c, 'r')) {
            const rr = await renderRun(lr);
            linkHtml += rr.html; linkText += rr.text;
          }
          pText += linkText;
          inner += href ? `<a href="${escHtml(href)}" target="_blank" rel="noopener">${linkHtml}</a>` : linkHtml;
        }
      }
      let inferredHeading = stInfo && stInfo.heading ? stInfo.heading : 0;
      if (!inferredHeading && pStyleEl) {
        const sv = attr(pStyleEl, 'val') || '';
        const hm = sv.match(/(?:heading|title)\s*([1-6])?/i);
        if (hm) inferredHeading = hm[1] ? Number(hm[1]) : (/subtitle/i.test(sv) ? 2 : 1);
      }
      if (!inferredHeading && pPr) {
        const ol = directChild(pPr, 'outlineLvl');
        const olVal = ol ? parseInt(attr(ol, 'val'), 10) : NaN;
        if (!Number.isNaN(olVal) && olVal >= 0 && olVal <= 5) inferredHeading = olVal + 1;
      }
      const hLvl = inferredHeading ? Math.min(6, Math.max(1, inferredHeading)) : 0;
      const styleAttr = align ? ` style="text-align:${align}"` : '';
      let blockHtml = '';
      if (numPr && numFmt) {
        const cls = numFmt === 'bullet' ? 'doc-li bullet' : 'doc-li num';
        blockHtml = `<div class="${cls}" style="margin-left:${ilvl * 22}px${align ? ';text-align:' + align : ''}">${inner || '&nbsp;'}</div>`;
      } else if (hLvl) {
        blockHtml = `<h${hLvl}${styleAttr}>${inner || '&nbsp;'}</h${hLvl}>`;
      } else {
        blockHtml = `<p${styleAttr}>${inner || '&nbsp;'}</p>`;
      }
      return { html: blockHtml, text: pText, pageBreak: pageBreakBefore || preBreaks.length > 0 };
    }

    async function renderTable(tblEl) {
      const trs = directChildren(tblEl, 'tr');
      let html = '<div class="doc-tbl-wrap"><table class="doc-tbl">';
      const textParts = [];
      const activeVert = new Map();
      for (let rIdx = 0; rIdx < trs.length; rIdx++) {
        const tr = trs[rIdx];
        const tcs = directChildren(tr, 'tc');
        html += '<tr>';
        let colIdx = 0;
        const rowTxt = [];
        for (const tc of tcs) {
          const tcPr = directChild(tc, 'tcPr');
          const gsEl = tcPr ? directChild(tcPr, 'gridSpan') : null;
          const colspan = gsEl ? Math.max(1, parseInt(attr(gsEl, 'val'), 10) || 1) : 1;
          const vmEl = tcPr ? directChild(tcPr, 'vMerge') : null;
          const vmVal = vmEl ? (attr(vmEl, 'val') || 'continue') : '';
          const shdEl = tcPr ? directChild(tcPr, 'shd') : null;
          const fill = shdEl ? attr(shdEl, 'fill') : '';
          const bgStyle = /^[0-9a-f]{6}$/i.test(fill) && fill.toLowerCase() !== 'ffffff' && fill.toLowerCase() !== 'auto'
            ? ` style="background:#${fill};color:#111"` : '';
          if (vmEl && vmVal !== 'restart') {
            colIdx += colspan;
            continue;
          }
          let cellHtml = '', cellTxt = [];
          for (let ch = tc.firstElementChild; ch; ch = ch.nextElementSibling) {
            if (lname(ch) === 'p') {
              const pr = await renderParagraph(ch);
              cellHtml += pr.html;
              if (pr.text.trim()) cellTxt.push(pr.text.trim());
            } else if (lname(ch) === 'tbl') {
              const sub = await renderTable(ch);
              cellHtml += sub.html;
              if (sub.text) cellTxt.push(sub.text);
            }
          }
          rowTxt.push(cellTxt.join(' '));
          const csAttr = colspan > 1 ? ` colspan="${colspan}"` : '';
          const tag = rIdx === 0 ? 'th' : 'td';
          html += `<${tag}${csAttr}${bgStyle}>${cellHtml || '&nbsp;'}</${tag}>`;
          colIdx += colspan;
        }
        html += '</tr>';
        textParts.push(rowTxt.join(' | '));
      }
      html += '</table></div>';
      return { html, text: textParts.join('\n') };
    }

    const body = directChild(docXml.documentElement, 'body');
    if (!body) throw new Error('Invalid DOCX: missing document body.');
    const blocks = [];
    const collectBlocks = async (parent) => {
      for (let c = parent.firstElementChild; c; c = c.nextElementSibling) {
        const tag = lname(c);
        if (tag === 'p') blocks.push(await renderParagraph(c));
        else if (tag === 'tbl') blocks.push(await renderTable(c));
        else if (tag === 'sdt') {
          const sdtContent = directChild(c, 'sdtContent');
          if (sdtContent) await collectBlocks(sdtContent);
        }
      }
    };
    await collectBlocks(body);

    const pages = [];
    let curHtml = [], curText = [], blockCount = 0;
    const flushPage = () => {
      if (!curHtml.length) return;
      pages.push({ html: curHtml.join(''), text: curText.join('\n') });
      curHtml = []; curText = []; blockCount = 0;
    };
    for (const b of blocks) {
      if (b.pageBreak && curHtml.length) flushPage();
      curHtml.push(b.html);
      if (b.text) curText.push(b.text);
      blockCount++;
      if (blockCount >= 38) flushPage();
    }
    flushPage();
    if (!pages.length) pages.push({ html: '<p class="note">Empty document.</p>', text: '' });

    return {
      kind: 'doc',
      format: 'DOCX',
      pages,
      warnings: [],
      blobUrls,
      dispose: () => blobUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} })
    };
  }

  /* ---------- RTF Parser ---------- */
  function parseRtf(bytes) {
    const src = decodeCp1252(bytes);
    if (!src.trimStart().startsWith('{\\rtf')) throw new Error('Invalid RTF file.');
    const stack = [{ bold: false, italic: false, under: false, skip: false }];
    let cur = stack[0];
    let i = 0;
    let outHtml = [], outText = [];
    let paraHtml = '', paraText = '';
    const SKIP_DEST = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'headerl', 'headerr', 'headerf', 'footerl', 'footerr', 'footerf', 'footnote', 'xe', 'tc', 'rxe', 'bkmkstart', 'bkmkend', 'listtable', 'listoverridetable', 'revtbl']);
    const pages = [];
    const flushPara = () => {
      const trimmed = paraText.trim();
      outHtml.push(`<p>${paraHtml || '&nbsp;'}</p>`);
      if (trimmed) outText.push(trimmed);
      paraHtml = ''; paraText = '';
    };
    const flushPage = () => {
      if (paraHtml || paraText) flushPara();
      if (outHtml.length) {
        pages.push({ html: outHtml.join(''), text: outText.join('\n') });
        outHtml = []; outText = [];
      }
    };
    const emitText = (ch) => {
      if (cur.skip || !ch) return;
      paraText += ch;
      let h = escHtml(ch);
      if (cur.bold) h = `<strong>${h}</strong>`;
      if (cur.italic) h = `<em>${h}</em>`;
      if (cur.under) h = `<u>${h}</u>`;
      paraHtml += h;
    };
    while (i < src.length) {
      const ch = src[i++];
      if (ch === '{') {
        cur = { ...cur };
        stack.push(cur);
        if (src[i] === '\\' && src[i + 1] === '*') { cur.skip = true; i += 2; }
      } else if (ch === '}') {
        if (stack.length > 1) stack.pop();
        cur = stack[stack.length - 1];
      } else if (ch === '\\') {
        if (i >= src.length) break;
        const next = src[i++];
        if (next === '\\' || next === '{' || next === '}') emitText(next);
        else if (next === '\r' || next === '\n') { if (!cur.skip) flushPara(); }
        else if (next === '~') emitText('\u00A0');
        else if (next === '-') emitText('-');
        else if (next === '_') emitText('\u2011');
        else if (next === "'") {
          const hex = src.slice(i, i + 2);
          i += 2;
          const b = parseInt(hex, 16);
          if (!Number.isNaN(b)) emitText(decodeCp1252(new Uint8Array([b])));
        } else if (/[a-zA-Z]/.test(next)) {
          let word = next;
          while (i < src.length && /[a-zA-Z]/.test(src[i])) word += src[i++];
          let param = '';
          if (src[i] === '-' || /[0-9]/.test(src[i])) {
            if (src[i] === '-') param += src[i++];
            while (i < src.length && /[0-9]/.test(src[i])) param += src[i++];
          }
          if (src[i] === ' ') i++;
          const num = param ? parseInt(param, 10) : 1;
          if (SKIP_DEST.has(word)) cur.skip = true;
          else if (!cur.skip) {
            if (word === 'par' || word === 'line' || word === 'row') flushPara();
            else if (word === 'page') flushPage();
            else if (word === 'tab' || word === 'cell') emitText(' ');
            else if (word === 'b') cur.bold = num !== 0;
            else if (word === 'i') cur.italic = num !== 0;
            else if (word === 'ul') cur.under = num !== 0;
            else if (word === 'ulnone') cur.under = false;
            else if (word === 'plain') { cur.bold = false; cur.italic = false; cur.under = false; }
            else if (word === 'u' && param) {
              const cp = num < 0 ? num + 65536 : num;
              emitText(String.fromCharCode(cp));
              if (src[i] === '?') i++;
            }
          }
        }
      } else if (ch !== '\r' && ch !== '\n') {
        emitText(ch);
      }
    }
    flushPage();
    if (!pages.length) pages.push({ html: '<p class="note">Empty RTF document.</p>', text: '' });
    return { kind: 'doc', format: 'RTF', pages, warnings: [], blobUrls: [], dispose: () => {} };
  }

  /* ---------- DOC (Word Binary OLE2 + fallback) ---------- */
  function extractDocPieces(ole) {
    const wd = ole.getStream('WordDocument');
    if (!wd || wd.length < 512) throw new Error('Missing WordDocument stream.');
    const wv = new DataView(wd.buffer, wd.byteOffset, wd.byteLength);
    const flags = wv.getUint16(10, true);
    const tblName = (flags & 0x0200) ? '1Table' : '0Table';
    const tbl = ole.getStream(tblName) || ole.getStream('1Table') || ole.getStream('0Table');
    const ccpText = wv.getUint32(0x004C, true);
    const fcClx = wv.getUint32(0x01A2, true);
    const lcbClx = wv.getUint32(0x01A6, true);
    let rawText = '';

    if (tbl && lcbClx > 0 && fcClx + lcbClx <= tbl.length) {
      let pos = fcClx;
      const clxEnd = fcClx + lcbClx;
      while (pos < clxEnd && tbl[pos] === 0x01) {
        if (pos + 3 > clxEnd) break;
        const cbGrpprl = tbl[pos + 1] | (tbl[pos + 2] << 8);
        pos += 3 + cbGrpprl;
      }
      if (pos + 5 <= clxEnd && tbl[pos] === 0x02) {
        const tv = new DataView(tbl.buffer, tbl.byteOffset, tbl.byteLength);
        const lcbPcdt = tv.getUint32(pos + 1, true);
        const pcdtStart = pos + 5;
        const pcdtEnd = Math.min(clxEnd, pcdtStart + lcbPcdt);
        const n = Math.floor((pcdtEnd - pcdtStart - 4) / 12);
        if (n > 0) {
          const pieces = [];
          for (let i = 0; i < n; i++) {
            const cp0 = tv.getUint32(pcdtStart + i * 4, true);
            const cp1 = tv.getUint32(pcdtStart + (i + 1) * 4, true);
            const pcdOff = pcdtStart + (n + 1) * 4 + i * 8;
            const fc = tv.getUint32(pcdOff + 2, true);
            const charCount = Math.max(0, cp1 - cp0);
            const compressed = !!(fc & 0x40000000);
            const byteOff = compressed ? ((fc & 0xBFFFFFFF) >>> 1) : fc;
            const byteLen = compressed ? charCount : charCount * 2;
            if (byteOff >= 0 && byteOff < wd.length) {
              const slice = wd.subarray(byteOff, Math.min(wd.length, byteOff + byteLen));
              pieces.push(compressed ? decodeCp1252(slice) : decodeUtf16LE(slice));
            }
          }
          rawText = pieces.join('');
          if (ccpText > 0 && ccpText < rawText.length) rawText = rawText.slice(0, ccpText);
        }
      }
    }
    if (!rawText) {
      // Fallback for Word 6/95 or damaged FIB: read main text run between fcMin and fcMac
      const fcMin = wv.getUint32(0x0018, true);
      const fcMac = wv.getUint32(0x001C, true);
      if (fcMac > fcMin && fcMac <= wd.length) {
        rawText = decodeCp1252(wd.subarray(fcMin, fcMac)).replace(/[^\x07\x09\x0A\x0C\x0D\x20-\x7E\xA0-\xFF]/g, '');
      }
    }
    return rawText;
  }

  function cleanWordFieldCodes(text) {
    let out = '', depth = 0, showResult = false;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c === 0x13) { depth++; showResult = false; }
      else if (c === 0x14) { if (depth > 0) showResult = true; }
      else if (c === 0x15) { if (depth > 0) depth--; showResult = false; }
      else if (depth === 0 || showResult) out += text[i];
    }
    return out;
  }

  async function parseDoc(bytes) {
    // Check mislabeled DOCX, RTF, or HTML saved with .doc extension
    if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4B) return await parseDocx(bytes);
    const head = decodeCp1252(bytes.subarray(0, Math.min(256, bytes.length))).trimStart().toLowerCase();
    if (head.startsWith('{\\rtf')) return parseRtf(bytes);
    if (head.startsWith('<!doctype') || head.startsWith('<html')) {
      return parseHtmlDocument(decodeUtf8(bytes), 'DOC (HTML)');
    }

    const ole = new Ole2Reader(bytes);
    const raw = cleanWordFieldCodes(extractDocPieces(ole));
    const blocks = [];
    const lines = raw.split('\r');
    let tblRows = [];
    const flushTbl = () => {
      if (!tblRows.length) return;
      let h = '<div class="doc-tbl-wrap"><table class="doc-tbl">';
      const t = [];
      for (let r = 0; r < tblRows.length; r++) {
        const cells = tblRows[r];
        const tag = r === 0 ? 'th' : 'td';
        h += '<tr>' + cells.map(c => `<${tag}>${escHtml(c) || '&nbsp;'}</${tag}>`).join('') + '</tr>';
        t.push(cells.join(' | '));
      }
      h += '</table></div>';
      blocks.push({ html: h, text: t.join('\n'), pageBreak: false });
      tblRows = [];
    };

    for (let idx = 0; idx < lines.length; idx++) {
      let ln = lines[idx];
      const hasPageBreak = ln.includes('\x0C');
      if (hasPageBreak) ln = ln.replace(/\x0C/g, '');
      if (ln.includes('\x07')) {
        const parts = ln.split('\x07').map(s => s.replace(/[\x00-\x08\x0B\x0E-\x1F]/g, '').trim());
        while (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
        if (parts.length) tblRows.push(parts);
        continue;
      }
      flushTbl();
      const clean = ln.replace(/[\x00-\x08\x0B\x0E-\x1F]/g, '').replace(/\x0B/g, '\n').trimEnd();
      if (!clean.trim()) {
        if (hasPageBreak && blocks.length) blocks[blocks.length - 1].pageBreak = true;
        continue;
      }
      const trimmed = clean.trim();
      const looksLikeHeading = trimmed.length <= 72 && !/[.;,!?]$/.test(trimmed) && (idx === 0 || !lines[idx - 1].trim());
      const html = looksLikeHeading
        ? `<h2>${escHtml(trimmed)}</h2>`
        : `<p>${escHtml(trimmed).replace(/\n/g, '<br>')}</p>`;
      blocks.push({ html, text: trimmed, pageBreak: hasPageBreak });
    }
    flushTbl();

    const pages = [];
    let curHtml = [], curText = [], count = 0;
    const flushPage = () => {
      if (!curHtml.length) return;
      pages.push({ html: curHtml.join(''), text: curText.join('\n') });
      curHtml = []; curText = []; count = 0;
    };
    for (const b of blocks) {
      if (b.pageBreak && curHtml.length) flushPage();
      curHtml.push(b.html); curText.push(b.text); count++;
      if (count >= 38) flushPage();
    }
    flushPage();
    if (!pages.length) pages.push({ html: '<p class="note">No readable text found in this .doc file.</p>', text: '' });

    return {
      kind: 'doc',
      format: 'DOC',
      pages,
      warnings: ['Legacy binary .doc rendered offline (text, paragraphs, tables; embedded drawings may not appear).'],
      blobUrls: [],
      dispose: () => {}
    };
  }

  function parseHtmlDocument(htmlText, fmtLabel) {
    const doc = new DOMParser().parseFromString(htmlText, 'text/html');
    doc.querySelectorAll('script,style,iframe,object,embed,link,base,meta,noscript,template,svg,math').forEach(n => n.remove());
    doc.querySelectorAll('*').forEach(el => {
      for (const a of [...el.attributes]) {
        const nm = a.name.toLowerCase();
        if (nm.startsWith('on') || nm === 'srcdoc' || nm === 'formaction' || nm === 'action' || nm === 'xlink:href') el.removeAttribute(a.name);
        if ((nm === 'href' || nm === 'src') && !safeHref(a.value)) el.removeAttribute(a.name);
        if (nm === 'style') el.removeAttribute(a.name);
      }
    });
    const html = doc.body ? doc.body.innerHTML : escHtml(htmlText);
    const text = doc.body ? (doc.body.textContent || '') : htmlText;
    return { kind: 'doc', format: fmtLabel || 'HTML', pages: [{ html, text }], warnings: [], blobUrls: [], dispose: () => {} };
  }

  /* ---------- ODT Parser ---------- */
  async function parseOdt(bytes) {
    const zip = new ZipReader(bytes);
    const content = await zip.getXml('content.xml');
    if (!content) throw new Error('Invalid ODT: missing content.xml.');
    const blobUrls = [];
    const mediaCache = new Map();
    async function imgUrl(href) {
      const p = normZipPath(href);
      if (mediaCache.has(p)) return mediaCache.get(p);
      const b = await zip.getBytes(p);
      if (!b) return '';
      const u = URL.createObjectURL(new Blob([b], { type: mimeForExt(p) }));
      blobUrls.push(u); mediaCache.set(p, u);
      return u;
    }
    const body = findFirst(content.documentElement, 'text');
    const htmlParts = [], textParts = [];
    async function walkOdt(node) {
      for (let c = node.firstElementChild; c; c = c.nextElementSibling) {
        const tag = lname(c);
        if (tag === 'h') {
          const lvl = Math.min(6, Math.max(1, parseInt(attr(c, 'outline-level'), 10) || 2));
          const t = c.textContent || '';
          htmlParts.push(`<h${lvl}>${escHtml(t)}</h${lvl}>`);
          if (t.trim()) textParts.push(t.trim());
        } else if (tag === 'p') {
          const imgs = findAll(c, 'image');
          let imgHtml = '';
          for (const im of imgs) {
            const href = attr(im, 'href');
            const src = href ? await imgUrl(href) : '';
            if (src) imgHtml += `<img class="doc-img" src="${src}" alt="">`;
          }
          const t = c.textContent || '';
          htmlParts.push(`<p>${escHtml(t)}${imgHtml}</p>`);
          if (t.trim()) textParts.push(t.trim());
        } else if (tag === 'list') {
          htmlParts.push('<ul>');
          for (const li of directChildren(c, 'list-item')) {
            const t = li.textContent || '';
            htmlParts.push(`<li>${escHtml(t)}</li>`);
            if (t.trim()) textParts.push(t.trim());
          }
          htmlParts.push('</ul>');
        } else if (tag === 'table') {
          htmlParts.push('<div class="doc-tbl-wrap"><table class="doc-tbl">');
          for (const tr of directChildren(c, 'table-row')) {
            htmlParts.push('<tr>');
            const rt = [];
            for (const tc of directChildren(tr, 'table-cell')) {
              const t = tc.textContent || '';
              htmlParts.push(`<td>${escHtml(t) || '&nbsp;'}</td>`);
              rt.push(t.trim());
            }
            htmlParts.push('</tr>');
            textParts.push(rt.join(' | '));
          }
          htmlParts.push('</table></div>');
        } else {
          await walkOdt(c);
        }
      }
    }
    if (body) await walkOdt(body);
    return {
      kind: 'doc', format: 'ODT',
      pages: [{ html: htmlParts.join('') || '<p class="note">Empty document.</p>', text: textParts.join('\n') }],
      warnings: [], blobUrls,
      dispose: () => blobUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} })
    };
  }

  /* ---------- Spreadsheet Helpers (Date/Num formatting & Col names) ---------- */
  function colIndexFromRef(ref) {
    let col = 0;
    for (let i = 0; i < ref.length; i++) {
      const code = ref.charCodeAt(i);
      if (code >= 65 && code <= 90) col = col * 26 + (code - 64);
      else if (code >= 97 && code <= 122) col = col * 26 + (code - 96);
      else break;
    }
    return col - 1;
  }
  function colNameFromIdx(idx) {
    let n = idx + 1, s = '';
    while (n > 0) {
      const r = (n - 1) % 26;
      s = String.fromCharCode(65 + r) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }
  function parseCellRef(ref) {
    const m = /^([A-Z]+)(\d+)$/i.exec(String(ref || ''));
    if (!m) return { r: 0, c: 0 };
    return { r: parseInt(m[2], 10) - 1, c: colIndexFromRef(m[1]) };
  }
  function isExcelDateFmt(numFmtId, fmtStr) {
    if ((numFmtId >= 14 && numFmtId <= 22) || (numFmtId >= 45 && numFmtId <= 47)) return true;
    if (!fmtStr) return false;
    const stripped = fmtStr.replace(/\[[^\]]*\]/g, '').replace(/"[^"]*"/g, '');
    return /[ymdhs]/i.test(stripped) && !/General|0\.0/i.test(stripped);
  }
  function formatExcelSerialDate(serial) {
    if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) return String(serial);
    const utcDays = Math.floor(serial - 25569);
    const d = new Date(utcDays * 86400000);
    if (Number.isNaN(d.getTime())) return String(serial);
    const y = d.getUTCFullYear(), m = String(d.getUTCMonth() + 1).padStart(2, '0'), day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  function formatExcelNumber(val, numFmtId, fmtStr) {
    if (!Number.isFinite(val)) return String(val);
    if (isExcelDateFmt(numFmtId, fmtStr)) return formatExcelSerialDate(val);
    if ((numFmtId === 9 || numFmtId === 10) || (fmtStr && fmtStr.includes('%'))) {
      const dec = (numFmtId === 10 || (fmtStr && fmtStr.includes('.'))) ? 2 : 0;
      return (val * 100).toFixed(dec) + '%';
    }
    if (Math.abs(val - Math.round(val)) < 1e-10) return String(Math.round(val));
    return Number(val.toPrecision(12)).toString();
  }

  /* ---------- XLSX Parser ---------- */
  async function parseXlsx(bytes) {
    const zip = new ZipReader(bytes);
    const wbXml = await zip.getXml('xl/workbook.xml');
    if (!wbXml) throw new Error('Invalid XLSX: missing xl/workbook.xml.');
    const rels = await readRels(zip, 'xl/_rels/workbook.xml.rels');

    const sharedStrings = [];
    const ssXml = await zip.getXml('xl/sharedStrings.xml');
    if (ssXml) {
      for (const si of directChildren(ssXml.documentElement, 'si')) {
        const ts = findAll(si, 't');
        sharedStrings.push(ts.map(t => t.textContent || '').join(''));
      }
    }

    const numFmts = new Map();
    const xfs = [];
    const fonts = [];
    const fills = [];
    const stylesXml = await zip.getXml('xl/styles.xml');
    if (stylesXml) {
      const root = stylesXml.documentElement;
      const nfmts = directChild(root, 'numFmts');
      if (nfmts) {
        for (const nf of directChildren(nfmts, 'numFmt')) {
          numFmts.set(Number(attr(nf, 'numFmtId')), attr(nf, 'formatCode'));
        }
      }
      const fnts = directChild(root, 'fonts');
      if (fnts) {
        for (const fn of directChildren(fnts, 'font')) {
          const bold = !!directChild(fn, 'b');
          const italic = !!directChild(fn, 'i');
          const cEl = directChild(fn, 'color');
          const rgb = cEl ? attr(cEl, 'rgb') : '';
          fonts.push({ bold, italic, color: /^[0-9a-f]{8}$/i.test(rgb) ? '#' + rgb.slice(2) : '' });
        }
      }
      const fls = directChild(root, 'fills');
      if (fls) {
        for (const fl of directChildren(fls, 'fill')) {
          const pf = directChild(fl, 'patternFill');
          const fg = pf ? directChild(pf, 'fgColor') : null;
          const rgb = fg ? attr(fg, 'rgb') : '';
          fills.push(/^[0-9a-f]{8}$/i.test(rgb) && attr(pf, 'patternType') === 'solid' ? '#' + rgb.slice(2) : '');
        }
      }
      const cxfs = directChild(root, 'cellXfs');
      if (cxfs) {
        for (const xf of directChildren(cxfs, 'xf')) {
          const numFmtId = Number(attr(xf, 'numFmtId')) || 0;
          const fontId = Number(attr(xf, 'fontId')) || 0;
          const fillId = Number(attr(xf, 'fillId')) || 0;
          const al = directChild(xf, 'alignment');
          xfs.push({
            numFmtId,
            fmtStr: numFmts.get(numFmtId) || '',
            font: fonts[fontId] || {},
            bg: fills[fillId] || '',
            align: al ? attr(al, 'horizontal') : ''
          });
        }
      }
    }

    const sheets = [];
    const sheetEls = findAll(wbXml.documentElement, 'sheet');
    for (let sIdx = 0; sIdx < sheetEls.length; sIdx++) {
      const sh = sheetEls[sIdx];
      const name = attr(sh, 'name') || `Sheet ${sIdx + 1}`;
      const rId = attr(sh, 'id');
      const rel = rels.get(rId);
      const path = rel ? resolveRelTarget('xl/workbook.xml', rel.target) : `xl/worksheets/sheet${sIdx + 1}.xml`;
      const shXml = await zip.getXml(path);
      if (!shXml) continue;

      const colWidths = [];
      const colsEl = directChild(shXml.documentElement, 'cols');
      if (colsEl) {
        for (const colEl of directChildren(colsEl, 'col')) {
          const min = Math.max(1, parseInt(attr(colEl, 'min'), 10) || 1);
          const max = Math.min(200, parseInt(attr(colEl, 'max'), 10) || min);
          const w = parseFloat(attr(colEl, 'width')) || 10;
          const px = Math.max(54, Math.min(320, Math.round(w * 7.5 + 12)));
          for (let c = min - 1; c < max; c++) colWidths[c] = px;
        }
      }

      const merges = [];
      const mcEl = directChild(shXml.documentElement, 'mergeCells');
      if (mcEl) {
        for (const m of directChildren(mcEl, 'mergeCell')) {
          const ref = attr(m, 'ref');
          const [a, b] = ref.split(':');
          if (a && b) merges.push({ s: parseCellRef(a), e: parseCellRef(b) });
        }
      }

      const rows = [];
      let maxCol = 0;
      const sheetData = directChild(shXml.documentElement, 'sheetData');
      if (sheetData) {
        for (const rowEl of directChildren(sheetData, 'row')) {
          const rAttr = parseInt(attr(rowEl, 'r'), 10);
          const rIdx = Number.isFinite(rAttr) && rAttr > 0 ? rAttr - 1 : rows.length;
          if (rIdx > 25000) break;
          while (rows.length <= rIdx) rows.push([]);
          const rowArr = rows[rIdx];
          for (const cEl of directChildren(rowEl, 'c')) {
            const ref = attr(cEl, 'r');
            const cIdx = ref ? parseCellRef(ref).c : rowArr.length;
            if (cIdx > 250) continue;
            maxCol = Math.max(maxCol, cIdx + 1);
            const t = attr(cEl, 't');
            const sStyleIdx = parseInt(attr(cEl, 's'), 10);
            const xf = Number.isFinite(sStyleIdx) ? xfs[sStyleIdx] : null;
            const vEl = directChild(cEl, 'v');
            const isEl = directChild(cEl, 'is');
            let display = '';
            let align = (xf && xf.align) || '';
            if (t === 's') {
              const idx = vEl ? parseInt(vEl.textContent, 10) : -1;
              display = (idx >= 0 && idx < sharedStrings.length) ? sharedStrings[idx] : '';
            } else if (t === 'inlineStr' && isEl) {
              display = findAll(isEl, 't').map(x => x.textContent || '').join('');
            } else if (t === 'b') {
              display = vEl && vEl.textContent === '1' ? 'TRUE' : 'FALSE';
            } else if (t === 'str' || t === 'e') {
              display = vEl ? (vEl.textContent || '') : '';
            } else if (vEl && vEl.textContent !== '') {
              const num = Number(vEl.textContent);
              if (Number.isFinite(num)) {
                display = xf ? formatExcelNumber(num, xf.numFmtId, xf.fmtStr) : String(num);
                if (!align) align = 'right';
              } else {
                display = vEl.textContent;
              }
            }
            if (display !== '' || (xf && xf.bg)) {
              rowArr[cIdx] = {
                v: display,
                bold: !!(xf && xf.font && xf.font.bold),
                italic: !!(xf && xf.font && xf.font.italic),
                color: (xf && xf.font && xf.font.color) || '',
                bg: (xf && xf.bg) || '',
                align
              };
            }
          }
        }
      }
      // Trim trailing empty rows
      while (rows.length && (!rows[rows.length - 1] || !rows[rows.length - 1].some(Boolean))) rows.pop();
      sheets.push({ name, rows, maxCol: Math.max(1, maxCol), merges, colWidths });
    }
    if (!sheets.length) throw new Error('No readable worksheets found in XLSX.');
    return { kind: 'sheet', format: 'XLSX', sheets, warnings: [], dispose: () => {} };
  }

  /* ---------- XLS (BIFF8 OLE2 + HTML/CSV/XLSX fallback) ---------- */
  function decodeRk(rk) {
    const isDiv100 = !!(rk & 1);
    const isInt = !!(rk & 2);
    let val;
    if (isInt) {
      val = rk >> 2;
    } else {
      const buf = new ArrayBuffer(8);
      const dv = new DataView(buf);
      dv.setUint32(0, 0, true);
      dv.setUint32(4, rk & 0xFFFFFFFC, true);
      val = dv.getFloat64(0, true);
    }
    return isDiv100 ? val / 100 : val;
  }

  function parseBiffString(bytes, offset, has16Len) {
    if (offset >= bytes.length) return { str: '', next: offset };
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let len = has16Len ? dv.getUint16(offset, true) : bytes[offset];
    let p = offset + (has16Len ? 2 : 1);
    const flags = bytes[p++];
    const highByte = !!(flags & 0x01);
    const hasExt = !!(flags & 0x04);
    const hasRich = !!(flags & 0x08);
    let cRun = 0, cbExt = 0;
    if (hasRich) { cRun = dv.getUint16(p, true); p += 2; }
    if (hasExt) { cbExt = dv.getUint32(p, true); p += 4; }
    const byteLen = highByte ? len * 2 : len;
    const end = Math.min(bytes.length, p + byteLen);
    const slice = bytes.subarray(p, end);
    const str = highByte ? decodeUtf16LE(slice) : decodeCp1252(slice);
    p = end + cRun * 4 + cbExt;
    return { str, next: p };
  }

  async function parseXls(bytes) {
    if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4B) return await parseXlsx(bytes);
    const head = decodeCp1252(bytes.subarray(0, Math.min(512, bytes.length))).trimStart().toLowerCase();
    if (head.startsWith('<html') || head.startsWith('<!doctype') || head.includes('<table')) {
      const doc = new DOMParser().parseFromString(decodeUtf8(bytes), 'text/html');
      const tables = [...doc.querySelectorAll('table')];
      if (tables.length) {
        const sheets = tables.map((tbl, idx) => {
          const rows = [...tbl.querySelectorAll('tr')].map(tr =>
            [...tr.querySelectorAll('th,td')].map(td => ({ v: (td.textContent || '').trim(), bold: td.tagName === 'TH' }))
          );
          const maxCol = rows.reduce((m, r) => Math.max(m, r.length), 1);
          return { name: `Sheet ${idx + 1}`, rows, maxCol, merges: [], colWidths: [] };
        });
        return { kind: 'sheet', format: 'XLS (HTML)', sheets, warnings: [], dispose: () => {} };
      }
    }

    const ole = new Ole2Reader(bytes);
    const wb = ole.getStream('Workbook') || ole.getStream('Book');
    if (!wb || wb.length < 16) throw new Error('Invalid XLS: missing Workbook stream.');
    const dv = new DataView(wb.buffer, wb.byteOffset, wb.byteLength);

    // Flatten BIFF records (merging CONTINUE 0x003C into SST or large records when reading)
    const records = [];
    for (let pos = 0; pos + 4 <= wb.length;) {
      const id = dv.getUint16(pos, true);
      const len = dv.getUint16(pos + 2, true);
      const dataStart = pos + 4;
      const dataEnd = Math.min(wb.length, dataStart + len);
      records.push({ id, off: pos, data: wb.subarray(dataStart, dataEnd) });
      pos = dataEnd;
    }

    const sst = [];
    const boundSheets = [];
    const formats = new Map();
    const xfs = [];

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (rec.id === 0x0085 && rec.data.length >= 8) {
        const rdv = new DataView(rec.data.buffer, rec.data.byteOffset, rec.data.byteLength);
        const lbPlyPos = rdv.getUint32(0, true);
        const st = parseBiffString(rec.data, 6, false);
        boundSheets.push({ name: st.str || `Sheet ${boundSheets.length + 1}`, offset: lbPlyPos });
      } else if (rec.id === 0x041E && rec.data.length >= 5) {
        const rdv = new DataView(rec.data.buffer, rec.data.byteOffset, rec.data.byteLength);
        const fmtId = rdv.getUint16(0, true);
        const st = parseBiffString(rec.data, 2, true);
        formats.set(fmtId, st.str);
      } else if (rec.id === 0x00E0 && rec.data.length >= 6) {
        const rdv = new DataView(rec.data.buffer, rec.data.byteOffset, rec.data.byteLength);
        const fmtId = rdv.getUint16(2, true);
        xfs.push({ numFmtId: fmtId, fmtStr: formats.get(fmtId) || '' });
      } else if (rec.id === 0x00FC && rec.data.length >= 8) {
        // Parse SST across CONTINUE (0x003C) boundaries
        const segs = [rec.data];
        while (i + 1 < records.length && records[i + 1].id === 0x003C) {
          segs.push(records[++i].data);
        }
        let segIdx = 0, p = 8;
        const rdv0 = new DataView(segs[0].buffer, segs[0].byteOffset, segs[0].byteLength);
        const totalUnique = rdv0.getUint32(4, true);
        const readByte = () => {
          while (segIdx < segs.length && p >= segs[segIdx].length) { segIdx++; p = 0; }
          if (segIdx >= segs.length) return -1;
          return segs[segIdx][p++];
        };
        const readU16 = () => {
          const b0 = readByte(), b1 = readByte();
          return (b0 < 0 || b1 < 0) ? 0 : (b0 | (b1 << 8));
        };
        const readU32 = () => {
          const b0 = readByte(), b1 = readByte(), b2 = readByte(), b3 = readByte();
          return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
        };
        for (let s = 0; s < totalUnique && segIdx < segs.length; s++) {
          const len = readU16();
          let flags = readByte();
          if (flags < 0) break;
          let highByte = !!(flags & 0x01);
          const hasExt = !!(flags & 0x04), hasRich = !!(flags & 0x08);
          const cRun = hasRich ? readU16() : 0;
          const cbExt = hasExt ? readU32() : 0;
          let str = '', rem = len;
          while (rem > 0 && segIdx < segs.length) {
            if (p >= segs[segIdx].length) {
              segIdx++; p = 0;
              if (segIdx < segs.length) {
                const contFlag = segs[segIdx][p++];
                highByte = !!(contFlag & 0x01);
              }
              continue;
            }
            const avail = segs[segIdx].length - p;
            const takeChars = Math.min(rem, highByte ? Math.floor(avail / 2) : avail);
            if (takeChars <= 0) { segIdx++; p = 0; continue; }
            const slice = segs[segIdx].subarray(p, p + (highByte ? takeChars * 2 : takeChars));
            str += highByte ? decodeUtf16LE(slice) : decodeCp1252(slice);
            p += slice.length;
            rem -= takeChars;
          }
          let skip = cRun * 4 + cbExt;
          while (skip > 0 && segIdx < segs.length) {
            const avail = segs[segIdx].length - p;
            if (avail <= skip) { skip -= avail; segIdx++; p = 0; }
            else { p += skip; skip = 0; }
          }
          sst.push(str);
        }
      }
    }

    const sheets = [];
    for (let sIdx = 0; sIdx < boundSheets.length; sIdx++) {
      const bs = boundSheets[sIdx];
      let recIdx = records.findIndex(r => r.off === bs.offset);
      if (recIdx < 0) continue;
      const rows = [], merges = [], colWidths = [];
      let maxCol = 0, lastFormulaCell = null;
      const setCell = (r, c, cellObj) => {
        if (r < 0 || r > 25000 || c < 0 || c > 250) return;
        while (rows.length <= r) rows.push([]);
        rows[r][c] = cellObj;
        maxCol = Math.max(maxCol, c + 1);
      };
      for (let j = recIdx + 1; j < records.length; j++) {
        const rec = records[j];
        if (rec.id === 0x000A) break; // EOF
        const d = rec.data;
        const rdv = new DataView(d.buffer, d.byteOffset, d.byteLength);
        if (rec.id === 0x00FD && d.length >= 10) { // LABELSST
          const r = rdv.getUint16(0, true), c = rdv.getUint16(2, true), idx = rdv.getUint32(6, true);
          setCell(r, c, { v: sst[idx] !== undefined ? sst[idx] : '' });
        } else if (rec.id === 0x0203 && d.length >= 14) { // NUMBER
          const r = rdv.getUint16(0, true), c = rdv.getUint16(2, true), xfIdx = rdv.getUint16(4, true);
          const num = rdv.getFloat64(6, true);
          const xf = xfs[xfIdx];
          setCell(r, c, { v: xf ? formatExcelNumber(num, xf.numFmtId, xf.fmtStr) : String(num), align: 'right' });
        } else if (rec.id === 0x027E && d.length >= 10) { // RK
          const r = rdv.getUint16(0, true), c = rdv.getUint16(2, true), xfIdx = rdv.getUint16(4, true);
          const num = decodeRk(rdv.getInt32(6, true));
          const xf = xfs[xfIdx];
          setCell(r, c, { v: xf ? formatExcelNumber(num, xf.numFmtId, xf.fmtStr) : String(num), align: 'right' });
        } else if (rec.id === 0x00BD && d.length >= 6) { // MULRK
          const r = rdv.getUint16(0, true), cFirst = rdv.getUint16(2, true);
          const count = Math.floor((d.length - 6) / 6);
          for (let k = 0; k < count; k++) {
            const xfIdx = rdv.getUint16(4 + k * 6, true);
            const num = decodeRk(rdv.getInt32(6 + k * 6, true));
            const xf = xfs[xfIdx];
            setCell(r, cFirst + k, { v: xf ? formatExcelNumber(num, xf.numFmtId, xf.fmtStr) : String(num), align: 'right' });
          }
        } else if (rec.id === 0x0205 && d.length >= 8) { // BOOLERR
          const r = rdv.getUint16(0, true), c = rdv.getUint16(2, true), val = d[6], isErr = d[7];
          setCell(r, c, { v: isErr ? '#ERR' : (val ? 'TRUE' : 'FALSE') });
        } else if ((rec.id === 0x0204 || rec.id === 0x00D6) && d.length >= 9) { // LABEL / RSTRING
          const r = rdv.getUint16(0, true), c = rdv.getUint16(2, true);
          const st = parseBiffString(d, 6, true);
          setCell(r, c, { v: st.str });
        } else if (rec.id === 0x0006 && d.length >= 20) { // FORMULA
          const r = rdv.getUint16(0, true), c = rdv.getUint16(2, true), xfIdx = rdv.getUint16(4, true);
          lastFormulaCell = { r, c };
          if (rdv.getUint16(12, true) !== 0xFFFF) {
            const num = rdv.getFloat64(6, true);
            const xf = xfs[xfIdx];
            setCell(r, c, { v: xf ? formatExcelNumber(num, xf.numFmtId, xf.fmtStr) : String(num), align: 'right' });
          } else if (d[6] === 1) {
            setCell(r, c, { v: d[8] ? 'TRUE' : 'FALSE' });
          }
        } else if (rec.id === 0x0207 && lastFormulaCell && d.length >= 3) { // STRING (formula string result)
          const st = parseBiffString(d, 0, true);
          setCell(lastFormulaCell.r, lastFormulaCell.c, { v: st.str });
          lastFormulaCell = null;
        } else if (rec.id === 0x00E5 && d.length >= 2) { // MERGEDCELLS
          const cnt = rdv.getUint16(0, true);
          for (let m = 0; m < cnt && 2 + (m + 1) * 8 <= d.length; m++) {
            const o = 2 + m * 8;
            merges.push({
              s: { r: rdv.getUint16(o, true), c: rdv.getUint16(o + 4, true) },
              e: { r: rdv.getUint16(o + 2, true), c: rdv.getUint16(o + 6, true) }
            });
          }
        } else if (rec.id === 0x007D && d.length >= 6) { // COLINFO
          const c1 = rdv.getUint16(0, true), c2 = Math.min(250, rdv.getUint16(2, true));
          const w256 = rdv.getUint16(4, true);
          const px = Math.max(54, Math.min(320, Math.round((w256 / 256) * 7.5 + 12)));
          for (let c = c1; c <= c2; c++) colWidths[c] = px;
        }
      }
      while (rows.length && (!rows[rows.length - 1] || !rows[rows.length - 1].some(Boolean))) rows.pop();
      sheets.push({ name: bs.name, rows, maxCol: Math.max(1, maxCol), merges, colWidths });
    }
    if (!sheets.length) throw new Error('No worksheets could be decoded from this .xls file.');
    return { kind: 'sheet', format: 'XLS', sheets, warnings: [], dispose: () => {} };
  }

  /* ---------- CSV / ODS Parsers ---------- */
  function parseCsv(bytes) {
    const text = decodeUtf8(bytes).replace(/^\uFEFF/, '');
    const firstLine = text.split(/\r?\n/, 1)[0] || '';
    const counts = { ',': (firstLine.match(/,/g) || []).length, ';': (firstLine.match(/;/g) || []).length, '\t': (firstLine.match(/\t/g) || []).length };
    const delim = counts['\t'] > counts[','] && counts['\t'] >= counts[';'] ? '\t' : (counts[';'] > counts[','] ? ';' : ',');
    const rows = [];
    let row = [], cell = '', inQuotes = false, maxCol = 1;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') inQuotes = false;
        else cell += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === delim) { row.push({ v: cell }); cell = ''; }
        else if (ch === '\r' || ch === '\n') {
          if (ch === '\r' && text[i + 1] === '\n') i++;
          row.push({ v: cell });
          maxCol = Math.max(maxCol, row.length);
          rows.push(row); row = []; cell = '';
          if (rows.length >= 25000) break;
        } else cell += ch;
      }
    }
    if (cell.length || row.length) {
      row.push({ v: cell });
      maxCol = Math.max(maxCol, row.length);
      rows.push(row);
    }
    return { kind: 'sheet', format: 'CSV', sheets: [{ name: 'Data', rows, maxCol, merges: [], colWidths: [] }], warnings: [], dispose: () => {} };
  }

  async function parseOds(bytes) {
    const zip = new ZipReader(bytes);
    const content = await zip.getXml('content.xml');
    if (!content) throw new Error('Invalid ODS: missing content.xml.');
    const sheets = [];
    for (const tbl of findAll(content.documentElement, 'table')) {
      const name = attr(tbl, 'name') || `Sheet ${sheets.length + 1}`;
      const rows = [];
      let maxCol = 1;
      for (const tr of directChildren(tbl, 'table-row')) {
        if (rows.length >= 25000) break;
        const row = [];
        for (const tc of directChildren(tr, 'table-cell')) {
          const rep = Math.min(200, Math.max(1, parseInt(attr(tc, 'number-columns-repeated'), 10) || 1));
          const txt = (tc.textContent || '').trim();
          if (txt === '' && row.length + rep > 200) break;
          for (let r = 0; r < rep && row.length < 250; r++) {
            row.push(txt ? { v: txt } : null);
          }
        }
        while (row.length && !row[row.length - 1]) row.pop();
        if (row.length) maxCol = Math.max(maxCol, row.length);
        rows.push(row);
      }
      while (rows.length && !rows[rows.length - 1].length) rows.pop();
      sheets.push({ name, rows, maxCol, merges: [], colWidths: [] });
    }
    if (!sheets.length) throw new Error('No sheets found in ODS.');
    return { kind: 'sheet', format: 'ODS', sheets, warnings: [], dispose: () => {} };
  }

  /* ---------- PPTX Parser ---------- */
  async function parsePptx(bytes) {
    const zip = new ZipReader(bytes);
    const presXml = await zip.getXml('ppt/presentation.xml');
    if (!presXml) throw new Error('Invalid PPTX: missing ppt/presentation.xml.');
    const presRels = await readRels(zip, 'ppt/_rels/presentation.xml.rels');

    const sldSz = directChild(presXml.documentElement, 'sldSz');
    const slideW = sldSz ? (parseInt(attr(sldSz, 'cx'), 10) || 9144000) : 9144000;
    const slideH = sldSz ? (parseInt(attr(sldSz, 'cy'), 10) || 6858000) : 6858000;

    // Parse theme scheme colors
    const themeColors = {
      dk1: '#111827', lt1: '#ffffff', dk2: '#1f2937', lt2: '#f3f4f6',
      tx1: '#111827', bg1: '#ffffff', tx2: '#374151', bg2: '#f3f4f6',
      accent1: '#2563eb', accent2: '#dc2626', accent3: '#16a34a',
      accent4: '#7c3aed', accent5: '#0891b2', accent6: '#ea580c'
    };
    const themeDoc = await zip.getXml('ppt/theme/theme1.xml');
    if (themeDoc) {
      const cs = findFirst(themeDoc.documentElement, 'clrScheme');
      if (cs) {
        for (let c = cs.firstElementChild; c; c = c.nextElementSibling) {
          const srgb = findFirst(c, 'srgbClr');
          const sys = findFirst(c, 'sysClr');
          const val = srgb ? attr(srgb, 'val') : (sys ? attr(sys, 'lastClr') : '');
          if (/^[0-9a-f]{6}$/i.test(val)) themeColors[lname(c)] = '#' + val;
        }
        themeColors.tx1 = themeColors.dk1; themeColors.bg1 = themeColors.lt1;
        themeColors.tx2 = themeColors.dk2; themeColors.bg2 = themeColors.lt2;
      }
    }

    function resolveColor(parent) {
      if (!parent) return '';
      const solid = directChild(parent, 'solidFill') || parent;
      const srgb = directChild(solid, 'srgbClr');
      if (srgb) { const v = attr(srgb, 'val'); if (/^[0-9a-f]{6}$/i.test(v)) return '#' + v; }
      const scheme = directChild(solid, 'schemeClr');
      if (scheme) { const v = attr(scheme, 'val'); if (themeColors[v]) return themeColors[v]; }
      return '';
    }

    const blobUrls = [];
    const mediaCache = new Map();
    async function imgUrlForPath(p) {
      if (!p) return '';
      if (mediaCache.has(p)) return mediaCache.get(p);
      const b = await zip.getBytes(p);
      if (!b) return '';
      const u = URL.createObjectURL(new Blob([b], { type: mimeForExt(p) }));
      blobUrls.push(u); mediaCache.set(p, u);
      return u;
    }

    function readXfrm(el, grpCtx) {
      const xfrm = findFirst(el, 'xfrm');
      if (!xfrm) return null;
      const off = directChild(xfrm, 'off'), ext = directChild(xfrm, 'ext');
      if (!off || !ext) return null;
      const x = parseInt(attr(off, 'x'), 10) || 0;
      const y = parseInt(attr(off, 'y'), 10) || 0;
      const cx = parseInt(attr(ext, 'cx'), 10) || 0;
      const cy = parseInt(attr(ext, 'cy'), 10) || 0;
      if (grpCtx) {
        const sx = grpCtx.wPct / Math.max(1, grpCtx.chCx);
        const sy = grpCtx.hPct / Math.max(1, grpCtx.chCy);
        return {
          x: grpCtx.xPct + (x - grpCtx.chX) * sx,
          y: grpCtx.yPct + (y - grpCtx.chY) * sy,
          w: Math.max(2, cx * sx),
          h: Math.max(2, cy * sy)
        };
      }
      return {
        x: (x / slideW) * 100,
        y: (y / slideH) * 100,
        w: Math.max(2, (cx / slideW) * 100),
        h: Math.max(2, (cy / slideH) * 100)
      };
    }

    function readGroupCtx(grpEl, parentCtx) {
      const grpPr = directChild(grpEl, 'grpSpPr');
      const xfrm = grpPr ? directChild(grpPr, 'xfrm') : null;
      if (!xfrm) return parentCtx;
      const box = readXfrm(grpPr, parentCtx);
      const chOff = directChild(xfrm, 'chOff'), chExt = directChild(xfrm, 'chExt');
      if (!box || !chOff || !chExt) return parentCtx;
      return {
        xPct: box.x,
        yPct: box.y,
        wPct: box.w,
        hPct: box.h,
        chX: parseInt(attr(chOff, 'x'), 10) || 0,
        chY: parseInt(attr(chOff, 'y'), 10) || 0,
        chCx: parseInt(attr(chExt, 'cx'), 10) || slideW,
        chCy: parseInt(attr(chExt, 'cy'), 10) || slideH
      };
    }

    function extractParagraphs(txBody, isTitle) {
      const paras = [];
      for (const pEl of directChildren(txBody, 'p')) {
        const pPr = directChild(pEl, 'pPr');
        const algn = pPr ? attr(pPr, 'algn') : '';
        const align = algn === 'ctr' ? 'center' : algn === 'r' ? 'right' : algn === 'just' ? 'justify' : 'left';
        const lvl = pPr ? (parseInt(attr(pPr, 'lvl'), 10) || 0) : 0;
        const hasBullet = !!(pPr && (directChild(pPr, 'buChar') || directChild(pPr, 'buAutoNum')) && !directChild(pPr, 'buNone'));
        const runs = [];
        for (let c = pEl.firstElementChild; c; c = c.nextElementSibling) {
          const tag = lname(c);
          if (tag === 'r' || tag === 'fld') {
            const tEl = directChild(c, 't');
            const text = tEl ? (tEl.textContent || '') : '';
            if (!text) continue;
            const rPr = directChild(c, 'rPr');
            const bold = rPr ? (attr(rPr, 'b') === '1' || isTitle) : isTitle;
            const italic = rPr ? attr(rPr, 'i') === '1' : false;
            const under = rPr ? (attr(rPr, 'u') && attr(rPr, 'u') !== 'none') : false;
            const szRaw = rPr ? parseInt(attr(rPr, 'sz'), 10) : NaN;
            const sizePt = !Number.isNaN(szRaw) ? szRaw / 100 : (isTitle ? 28 : 16);
            const color = rPr ? resolveColor(rPr) : '';
            runs.push({ text, bold, italic, under, sizePt, color });
          } else if (tag === 'br') {
            runs.push({ text: '\n', bold: false, italic: false, under: false, sizePt: 14, color: '' });
          }
        }
        if (runs.length) paras.push({ align, lvl, hasBullet, runs });
      }
      return paras;
    }

    // Collect ordered slide paths
    const sldIds = findAll(presXml.documentElement, 'sldId');
    const slidePaths = [];
    for (const sid of sldIds) {
      const rId = attr(sid, 'id');
      const rel = presRels.get(rId);
      if (rel && !rel.external) slidePaths.push(resolveRelTarget('ppt/presentation.xml', rel.target));
    }
    if (!slidePaths.length) {
      slidePaths.push(...zip.list('ppt/slides/slide').filter(p => /^ppt\/slides\/slide\d+\.xml$/.test(p))
        .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10)));
    }

    const slides = [];
    for (let idx = 0; idx < slidePaths.length; idx++) {
      const sPath = slidePaths[idx];
      const sDoc = await zip.getXml(sPath);
      if (!sDoc) continue;
      const relPath = sPath.replace(/([^/]+)$/, '_rels/$1.rels');
      const sRels = await readRels(zip, relPath);

      // Load layout placeholder boxes as fallback when slide omits xfrm
      const phLayoutBoxes = new Map();
      let layoutBg = '';
      for (const rel of sRels.values()) {
        if (!rel.external && rel.target.includes('slideLayout')) {
          const lPath = resolveRelTarget(sPath, rel.target);
          const lDoc = await zip.getXml(lPath);
          if (lDoc) {
            const bgEl = findFirst(lDoc.documentElement, 'bg');
            if (bgEl) layoutBg = resolveColor(findFirst(bgEl, 'bgPr') || bgEl);
            for (const sp of findAll(lDoc.documentElement, 'sp')) {
              const ph = findFirst(sp, 'ph');
              const box = readXfrm(sp);
              if (ph && box) phLayoutBoxes.set(attr(ph, 'type') || attr(ph, 'idx') || 'body', box);
            }
          }
        }
      }

      const bgEl = findFirst(sDoc.documentElement, 'bg');
      const bg = (bgEl && resolveColor(findFirst(bgEl, 'bgPr') || bgEl)) || layoutBg || '#ffffff';
      const spTree = findFirst(sDoc.documentElement, 'spTree');
      const elements = [];
      const textParts = [];

      async function walkSpTree(tree, grpCtx = null) {
        if (!tree) return;
        for (let c = tree.firstElementChild; c; c = c.nextElementSibling) {
          const tag = lname(c);
          if (tag === 'grpSp') {
            await walkSpTree(c, readGroupCtx(c, grpCtx));
          } else if (tag === 'sp') {
            const ph = findFirst(c, 'ph');
            const phType = ph ? (attr(ph, 'type') || attr(ph, 'idx') || 'body') : '';
            const isTitle = phType === 'title' || phType === 'ctrTitle';
            let box = readXfrm(c, grpCtx) || (phType ? phLayoutBoxes.get(phType) : null);
            if (!box) box = isTitle ? { x: 6, y: 6, w: 88, h: 16 } : { x: 6, y: 24, w: 88, h: 66 };
            const spPr = directChild(c, 'spPr');
            const fill = spPr ? resolveColor(spPr) : '';
            const ln = spPr ? directChild(spPr, 'ln') : null;
            const border = ln ? resolveColor(ln) : '';
            const txBody = directChild(c, 'txBody');
            const paragraphs = txBody ? extractParagraphs(txBody, isTitle) : [];
            if (paragraphs.length || fill || border) {
              elements.push({ type: 'shape', ...box, bg: fill, border, paragraphs });
              for (const p of paragraphs) textParts.push(p.runs.map(r => r.text).join(''));
            }
          } else if (tag === 'pic') {
            const box = readXfrm(c, grpCtx);
            const blip = findFirst(c, 'blip');
            const rId = blip ? (attr(blip, 'embed') || attr(blip, 'link')) : '';
            const rel = rId ? sRels.get(rId) : null;
            const src = rel && !rel.external ? await imgUrlForPath(resolveRelTarget(sPath, rel.target)) : '';
            if (box && src) elements.push({ type: 'image', ...box, src });
          } else if (tag === 'graphicFrame') {
            const box = readXfrm(c, grpCtx);
            const tbl = findFirst(c, 'tbl');
            if (box && tbl) {
              const rows = [];
              for (const tr of directChildren(tbl, 'tr')) {
                const row = [];
                for (const tc of directChildren(tr, 'tc')) {
                  const txBody = directChild(tc, 'txBody');
                  const txt = txBody ? findAll(txBody, 't').map(x => x.textContent || '').join(' ') : '';
                  const tcPr = directChild(tc, 'tcPr');
                  const bgCell = tcPr ? resolveColor(tcPr) : '';
                  const colspan = parseInt(attr(tc, 'gridSpan'), 10) || 1;
                  const rowspan = parseInt(attr(tc, 'rowSpan'), 10) || 1;
                  if (attr(tc, 'hMerge') === '1' || attr(tc, 'vMerge') === '1') continue;
                  row.push({ text: txt, bg: bgCell, colspan, rowspan });
                  if (txt) textParts.push(txt);
                }
                rows.push(row);
              }
              elements.push({ type: 'table', ...box, rows });
            }
          }
        }
      }
      await walkSpTree(spTree);

      // Speaker notes
      let notes = '';
      for (const rel of sRels.values()) {
        if (!rel.external && rel.target.includes('notesSlide')) {
          const nDoc = await zip.getXml(resolveRelTarget(sPath, rel.target));
          if (nDoc) {
            const nt = findAll(nDoc.documentElement, 't').map(x => x.textContent || '').join(' ').trim();
            if (nt) { notes = nt; textParts.push(nt); }
          }
        }
      }

      slides.push({
        index: slides.length + 1,
        bg,
        elements,
        notes,
        text: textParts.join('\n')
      });
    }
    if (!slides.length) throw new Error('No readable slides found in PPTX.');
    return {
      kind: 'slides',
      format: 'PPTX',
      aspect: slideW / Math.max(1, slideH),
      slides,
      warnings: [],
      blobUrls,
      dispose: () => blobUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} })
    };
  }

  /* ---------- PPT (Binary OLE2 PowerPoint Document) ---------- */
  async function parsePpt(bytes) {
    if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4B) return await parsePptx(bytes);
    const ole = new Ole2Reader(bytes);
    const docStream = ole.getStream('PowerPoint Document');
    if (!docStream || docStream.length < 16) throw new Error('Invalid PPT: missing PowerPoint Document stream.');
    const dv = new DataView(docStream.buffer, docStream.byteOffset, docStream.byteLength);

    const slides = [];
    let currentSlide = null;
    let lastTextType = 1; // 0=title, 1=body, 2=notes
    const ensureSlide = () => {
      if (!currentSlide) {
        currentSlide = { index: slides.length + 1, title: '', bullets: [], notes: [] };
        slides.push(currentSlide);
      }
      return currentSlide;
    };

    function walkRecords(start, end, inSlideListWithText) {
      let pos = start;
      while (pos + 8 <= end) {
        const verInst = dv.getUint16(pos, true);
        const recVer = verInst & 0x0F;
        const recType = dv.getUint16(pos + 2, true);
        const recLen = dv.getUint32(pos + 4, true);
        const bodyStart = pos + 8;
        const bodyEnd = Math.min(end, bodyStart + recLen);
        if (recVer === 0x0F) {
          // Container record
          const isSlwt = recType === 0x0FF0; // SlideListWithText
          const isSlideCont = recType === 0x03EE; // Slide
          if (isSlideCont && !inSlideListWithText) {
            currentSlide = { index: slides.length + 1, title: '', bullets: [], notes: [] };
            slides.push(currentSlide);
          }
          walkRecords(bodyStart, bodyEnd, inSlideListWithText || isSlwt);
        } else {
          if (recType === 0x03F3 && inSlideListWithText) { // SlidePersistAtom
            currentSlide = { index: slides.length + 1, title: '', bullets: [], notes: [] };
            slides.push(currentSlide);
          } else if (recType === 0x0F9F && bodyStart + 4 <= bodyEnd) { // TextHeaderAtom
            lastTextType = dv.getUint32(bodyStart, true);
          } else if (recType === 0x0FA0 || recType === 0x0FA8) { // TextCharsAtom (UTF-16LE) / TextBytesAtom (CP1252)
            const raw = recType === 0x0FA0
              ? decodeUtf16LE(docStream.subarray(bodyStart, bodyEnd))
              : decodeCp1252(docStream.subarray(bodyStart, bodyEnd));
            const cleaned = raw.replace(/\r/g, '\n').replace(/[\x00-\x08\x0B-\x1F]/g, '').trim();
            if (cleaned) {
              const s = ensureSlide();
              if (lastTextType === 0 && !s.title) s.title = cleaned;
              else if (lastTextType === 2) s.notes.push(cleaned);
              else s.bullets.push(cleaned);
            }
          }
        }
        pos = bodyEnd;
      }
    }
    walkRecords(0, docStream.length, false);

    // Filter out completely empty slides & convert into unified slide model
    const nonEmpty = slides.filter(s => s.title || s.bullets.length || s.notes.length);
    const outSlides = (nonEmpty.length ? nonEmpty : [{ index: 1, title: 'Presentation', bullets: ['No text blocks found in this .ppt file.'], notes: [] }])
      .map((s, idx) => {
        const elements = [];
        const textParts = [];
        if (s.title) {
          textParts.push(s.title);
          elements.push({
            type: 'shape', x: 6, y: 7, w: 88, h: 16, bg: '', border: '',
            paragraphs: [{ align: 'left', lvl: 0, hasBullet: false, runs: [{ text: s.title, bold: true, italic: false, under: false, sizePt: 26, color: '#0f172a' }] }]
          });
        }
        if (s.bullets.length) {
          const paras = [];
          for (const block of s.bullets) {
            for (const line of block.split('\n')) {
              const t = line.trim();
              if (!t) continue;
              textParts.push(t);
              paras.push({ align: 'left', lvl: 0, hasBullet: true, runs: [{ text: t, bold: false, italic: false, under: false, sizePt: 16, color: '#1e293b' }] });
            }
          }
          elements.push({
            type: 'shape', x: 6, y: s.title ? 26 : 8, w: 88, h: s.title ? 66 : 84, bg: '', border: '',
            paragraphs: paras
          });
        }
        const notes = s.notes.join('\n');
        if (notes) textParts.push(notes);
        return { index: idx + 1, bg: '#ffffff', elements, notes, text: textParts.join('\n') };
      });

    return {
      kind: 'slides',
      format: 'PPT',
      aspect: 16 / 9,
      slides: outSlides,
      warnings: ['Legacy binary .ppt rendered offline (slides, titles, text & notes extracted; complex vector art may differ).'],
      blobUrls: [],
      dispose: () => {}
    };
  }

  /* ---------- ODP Parser ---------- */
  async function parseOdp(bytes) {
    const zip = new ZipReader(bytes);
    const content = await zip.getXml('content.xml');
    if (!content) throw new Error('Invalid ODP: missing content.xml.');
    const blobUrls = [];
    const mediaCache = new Map();
    async function imgUrl(href) {
      const p = normZipPath(href);
      if (mediaCache.has(p)) return mediaCache.get(p);
      const b = await zip.getBytes(p);
      if (!b) return '';
      const u = URL.createObjectURL(new Blob([b], { type: mimeForExt(p) }));
      blobUrls.push(u); mediaCache.set(p, u);
      return u;
    }
    const pages = findAll(content.documentElement, 'page');
    const slides = [];
    for (let i = 0; i < pages.length; i++) {
      const pg = pages[i];
      const elements = [], textParts = [];
      let yCur = 8;
      for (const frame of directChildren(pg, 'frame')) {
        const x = parseFloat(attr(frame, 'x')) || 1.5;
        const y = parseFloat(attr(frame, 'y')) || yCur;
        const w = parseFloat(attr(frame, 'width')) || 22;
        const h = parseFloat(attr(frame, 'height')) || 5;
        const box = { x: Math.min(85, Math.max(4, x * 3.2)), y: Math.min(85, Math.max(4, y * 4.5)), w: Math.min(92, Math.max(15, w * 3.2)), h: Math.min(88, Math.max(10, h * 4.5)) };
        yCur += 14;
        const tb = directChild(frame, 'text-box');
        if (tb) {
          const paras = [];
          for (const p of findAll(tb, 'p')) {
            const t = (p.textContent || '').trim();
            if (!t) continue;
            textParts.push(t);
            paras.push({ align: 'left', lvl: 0, hasBullet: false, runs: [{ text: t, bold: paras.length === 0 && elements.length === 0, italic: false, under: false, sizePt: elements.length === 0 ? 24 : 16, color: '#111827' }] });
          }
          if (paras.length) elements.push({ type: 'shape', ...box, bg: '', border: '', paragraphs: paras });
        }
        const im = directChild(frame, 'image');
        if (im) {
          const src = await imgUrl(attr(im, 'href'));
          if (src) elements.push({ type: 'image', ...box, src });
        }
      }
      slides.push({ index: i + 1, bg: '#ffffff', elements, notes: '', text: textParts.join('\n') });
    }
    if (!slides.length) throw new Error('No slides found in ODP.');
    return {
      kind: 'slides', format: 'ODP', aspect: 16 / 9, slides, warnings: [], blobUrls,
      dispose: () => blobUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} })
    };
  }

  /* ---------- Markdown Renderer ---------- */
  function parseMarkdown(mdText) {
    const lines = String(mdText || '').replace(/\r\n/g, '\n').split('\n');
    const inline = (s) => {
      let h = escHtml(s);
      h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
      h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      h = h.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      h = h.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, lbl, href) => {
        const safe = safeHref(href);
        return safe ? `<a href="${escHtml(safe)}" target="_blank" rel="noopener">${lbl}</a>` : lbl;
      });
      return h;
    };
    const out = [];
    let inCode = false, codeBuf = [], inList = false;
    const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
    for (const ln of lines) {
      if (ln.trim().startsWith('```')) {
        closeList();
        if (inCode) { out.push(`<pre class="md-code"><code>${escHtml(codeBuf.join('\n'))}</code></pre>`); codeBuf = []; inCode = false; }
        else inCode = true;
        continue;
      }
      if (inCode) { codeBuf.push(ln); continue; }
      const hm = /^(#{1,6})\s+(.+)$/.exec(ln);
      if (hm) { closeList(); const lvl = hm[1].length; out.push(`<h${lvl}>${inline(hm[2])}</h${lvl}>`); continue; }
      if (/^[-*+]\s+/.test(ln.trim())) {
        if (!inList) { out.push('<ul>'); inList = true; }
        out.push(`<li>${inline(ln.trim().replace(/^[-*+]\s+/, ''))}</li>`);
        continue;
      }
      closeList();
      if (/^>\s?/.test(ln.trim())) { out.push(`<blockquote>${inline(ln.trim().replace(/^>\s?/, ''))}</blockquote>`); continue; }
      if (/^---+$/.test(ln.trim())) { out.push('<hr>'); continue; }
      if (!ln.trim()) continue;
      out.push(`<p>${inline(ln)}</p>`);
    }
    closeList();
    if (inCode) out.push(`<pre class="md-code"><code>${escHtml(codeBuf.join('\n'))}</code></pre>`);
    return out.join('') || '<p class="note">Empty Markdown file.</p>';
  }

  /* ---------- Unified Dispatcher ---------- */
  async function openDocument(file, fallbackName) {
    const name = (file && file.name) || fallbackName || '';
    const ext = name.split('.').pop().toLowerCase();
    const u8 = new Uint8Array(await file.arrayBuffer());
    if (ext === 'docx') return await parseDocx(u8);
    if (ext === 'doc') return await parseDoc(u8);
    if (ext === 'rtf') return parseRtf(u8);
    if (ext === 'odt') return await parseOdt(u8);
    if (ext === 'xlsx' || ext === 'xlsm') return await parseXlsx(u8);
    if (ext === 'xls') return await parseXls(u8);
    if (ext === 'csv' || ext === 'tsv') return parseCsv(u8);
    if (ext === 'ods') return await parseOds(u8);
    if (ext === 'pptx') return await parsePptx(u8);
    if (ext === 'ppt') return await parsePpt(u8);
    if (ext === 'odp') return await parseOdp(u8);
    throw new Error('Unsupported document format: ' + ext);
  }

  global.CtcDocEngines = {
    openDocument,
    parseDocx,
    parseDoc,
    parseRtf,
    parseOdt,
    parseXlsx,
    parseXls,
    parseCsv,
    parseOds,
    parsePptx,
    parsePpt,
    parseOdp,
    parseMarkdown,
    colNameFromIdx,
    escHtml
  };
})(window);
