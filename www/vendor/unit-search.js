/* Cover to Cover — Units offline content-search helpers.
 * Pure JS (browser + Node tests): extracts searchable text from parsed document data,
 * finds matches, and builds bounded snippets without any network or external dependencies.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtcUnitSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_INDEX_BYTES = 64 * 1024 * 1024; // 64 MiB per document for interactive Units search
  const MAX_TEXT_CHARS = 1500000;           // cap cached text per document
  const MAX_HITS = 80;                      // cap rendered content hits per query

  const EXT_KIND = {
    pdf: 'pdf',
    doc: 'doc', docx: 'doc', rtf: 'doc', odt: 'doc',
    xls: 'sheet', xlsx: 'sheet', xlsm: 'sheet', ods: 'sheet', csv: 'sheet', tsv: 'sheet',
    ppt: 'ppt', pptx: 'ppt', odp: 'ppt',
    txt: 'text', md: 'text', markdown: 'text', json: 'text', log: 'text', xml: 'text', tex: 'text', html: 'text', htm: 'text'
  };

  function extOf(name) {
    const m = /\.([a-z0-9]+)$/i.exec(String(name || '').trim());
    return m ? m[1].toLowerCase() : '';
  }

  function classify(name) {
    return EXT_KIND[extOf(name)] || '';
  }

  function decodeEntities(s) {
    return String(s || '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&#(\d+);/g, (_, n) => {
        const cp = Number(n);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ' ';
      })
      .replace(/&#x([a-f0-9]+);/gi, (_, n) => {
        const cp = parseInt(n, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ' ';
      })
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&apos;|&#39;/gi, "'");
  }

  function htmlToText(html) {
    const raw = String(html || '');
    if (!raw) return '';
    let out = raw
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre|section|article)>/gi, '\n')
      .replace(/<\/t[dh]>/gi, '\t')
      .replace(/<[^>]+>/g, ' ');
    out = decodeEntities(out)
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return out;
  }

  /**
   * Convert engine-specific parsed data (CtcDocEngines.openDocument result) to
   * [{ label, text, pageIndex }] where pageIndex maps back to the viewer page/sheet/slide.
   */
  function pagesFromEngineData(data) {
    const out = [];
    if (!data || typeof data !== 'object') return out;
    if (data.kind === 'doc') {
      const pages = Array.isArray(data.pages) ? data.pages : [];
      pages.forEach((p, i) => {
        const text = String((p && (p.text || htmlToText(p.html))) || '').trim();
        out.push({ label: 'Page ' + (i + 1), text, pageIndex: i });
      });
      return out;
    }
    if (data.kind === 'sheet') {
      const sheets = Array.isArray(data.sheets) ? data.sheets : [];
      sheets.forEach((sh, i) => {
        const rows = Array.isArray(sh && sh.rows) ? sh.rows : [];
        const lines = [];
        for (const row of rows) {
          if (!Array.isArray(row)) continue;
          const cells = [];
          for (const cell of row) {
            if (!cell) { cells.push(''); continue; }
            const v = cell.v != null ? cell.v : (cell.f != null ? cell.f : '');
            cells.push(String(v));
          }
          if (cells.some(c => c !== '')) lines.push(cells.join('\t'));
        }
        const label = (sh && sh.name) ? String(sh.name) : ('Sheet ' + (i + 1));
        out.push({ label, text: lines.join('\n'), pageIndex: i });
      });
      return out;
    }
    if (data.kind === 'ppt') {
      const slides = Array.isArray(data.slides) ? data.slides : [];
      slides.forEach((sl, i) => {
        out.push({ label: 'Slide ' + (i + 1), text: String((sl && sl.text) || '').trim(), pageIndex: i });
      });
      return out;
    }
    return out;
  }

  /** Bound total text so huge documents cannot freeze the Units page. */
  function clipPages(pages, maxChars) {
    const limit = Math.max(1000, Number(maxChars) || MAX_TEXT_CHARS);
    const out = [];
    let used = 0;
    let truncated = false;
    for (const p of (pages || [])) {
      if (!p) continue;
      const text = String(p.text || '');
      if (used >= limit) { truncated = true; break; }
      const room = limit - used;
      if (text.length > room) {
        out.push({ label: p.label || '', text: text.slice(0, room), pageIndex: p.pageIndex != null ? p.pageIndex : out.length });
        truncated = true;
        break;
      }
      out.push({ label: p.label || '', text, pageIndex: p.pageIndex != null ? p.pageIndex : out.length });
      used += text.length;
    }
    return { pages: out, truncated };
  }

  function makeSnippet(text, pos, len) {
    const raw = String(text || '');
    const start = Math.max(0, pos - 44);
    const end = Math.min(raw.length, pos + len + 70);
    return {
      before: (start > 0 ? '…' : '') + raw.slice(start, pos).replace(/\s+/g, ' '),
      match: raw.slice(pos, pos + len).replace(/\s+/g, ' '),
      after: raw.slice(pos + len, end).replace(/\s+/g, ' ') + (end < raw.length ? '…' : '')
    };
  }

  /**
   * Find case-insensitive literal matches across extracted pages.
   * Returns up to opts.maxHits bounded matches with ready-to-render snippets.
   */
  function findHits(pages, query, opts) {
    opts = opts || {};
    const q = String(query || '').trim();
    if (!q) return [];
    const qLower = q.toLowerCase();
    const maxHits = Math.max(1, Math.min(MAX_HITS, Number(opts.maxHits) || MAX_HITS));
    const hits = [];
    for (const p of (pages || [])) {
      if (!p) continue;
      const text = String(p.text || '');
      if (!text) continue;
      const low = text.toLowerCase();
      let pos = 0;
      while ((pos = low.indexOf(qLower, pos)) !== -1) {
        const sn = makeSnippet(text, pos, qLower.length);
        hits.push({
          label: p.label || '',
          pageIndex: p.pageIndex != null ? p.pageIndex : 0,
          offset: pos,
          before: sn.before,
          match: sn.match,
          after: sn.after
        });
        if (hits.length >= maxHits) return hits;
        pos += Math.max(1, qLower.length);
      }
    }
    return hits;
  }

  return {
    MAX_INDEX_BYTES,
    MAX_TEXT_CHARS,
    MAX_HITS,
    extOf,
    classify,
    htmlToText,
    pagesFromEngineData,
    clipPages,
    makeSnippet,
    findHits
  };
});
