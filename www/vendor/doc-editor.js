/* Cover to Cover — Practical Non-PDF Editing & Revision Copy Engine
 * Pure JS, zero external dependencies (uses standard UTF-8 TextEncoder + CRC32 STORE ZIP writer).
 * NEVER overwrites an original document — always exports or saves a revised copy.
 *
 * Supported practical workflows:
 *  - DOC / DOCX / RTF / ODT: rich-text structured editor (bold/italic/underline/headings/lists/tables),
 *    undo/redo, word count, export as real valid .docx OOXML archive or .html/.txt copy.
 *  - TXT / MD: direct text/markdown editor with live preview & revised copy export (.txt / .md).
 *  - XLS / XLSX / CSV / ODS: cell selection, inline editing, formula bar (preserves untouched formulas!),
 *    basic formatting (bold, alignment, fill tint), add row/column, export as real valid .xlsx or .csv copy.
 *  - PPT / PPTX: honest scope — slide notes & slide text editing exported as revised notes/outline copy
 *    (.txt/.md/.json), plus per-slide visual ink/markup annotations overlaid cleanly via CtcStylusEngine
 *    (does NOT pretend to mutate complex OOXML slide themes/charts in-place).
 *  - Images: annotation/markup/highlight/text insertion via CtcStylusEngine + flattened PNG copy export.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtcDocEditor = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ---------- Compact CRC32 + STORE ZIP writer (zero deps, universal) ---------- */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function strToUtf8(s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(s || ''));
    return new Uint8Array(Buffer.from(String(s || ''), 'utf8'));
  }

  /**
   * Build a valid standard ZIP archive from [{ name: string, data: Uint8Array|string }].
   * Uses STORE (method 0) so it requires no compression library and opens cleanly in Word/Excel/LibreOffice.
   */
  function buildZip(entries) {
    const files = entries.map(e => {
      const nameBytes = strToUtf8(e.name);
      const dataBytes = (e.data instanceof Uint8Array) ? e.data : strToUtf8(e.data);
      return { nameBytes, dataBytes, crc: crc32(dataBytes), offset: 0 };
    });

    let totalLocal = 0;
    let totalCentral = 0;
    for (const f of files) {
      f.offset = totalLocal;
      totalLocal += 30 + f.nameBytes.length + f.dataBytes.length;
      totalCentral += 46 + f.nameBytes.length;
    }

    const out = new Uint8Array(totalLocal + totalCentral + 22);
    const dv = new DataView(out.buffer);
    let p = 0;

    // Local file headers + data
    for (const f of files) {
      dv.setUint32(p, 0x04034b50, true); p += 4;
      dv.setUint16(p, 20, true); p += 2; // version needed
      dv.setUint16(p, 0x0800, true); p += 2; // UTF-8 flag
      dv.setUint16(p, 0, true); p += 2; // STORE
      dv.setUint16(p, 0, true); p += 2; // mod time
      dv.setUint16(p, 0x5421, true); p += 2; // mod date
      dv.setUint32(p, f.crc, true); p += 4;
      dv.setUint32(p, f.dataBytes.length, true); p += 4;
      dv.setUint32(p, f.dataBytes.length, true); p += 4;
      dv.setUint16(p, f.nameBytes.length, true); p += 2;
      dv.setUint16(p, 0, true); p += 2; // extra len
      out.set(f.nameBytes, p); p += f.nameBytes.length;
      out.set(f.dataBytes, p); p += f.dataBytes.length;
    }

    // Central directory
    const cdStart = p;
    for (const f of files) {
      dv.setUint32(p, 0x02014b50, true); p += 4;
      dv.setUint16(p, 20, true); p += 2;
      dv.setUint16(p, 20, true); p += 2;
      dv.setUint16(p, 0x0800, true); p += 2;
      dv.setUint16(p, 0, true); p += 2;
      dv.setUint16(p, 0, true); p += 2;
      dv.setUint16(p, 0x5421, true); p += 2;
      dv.setUint32(p, f.crc, true); p += 4;
      dv.setUint32(p, f.dataBytes.length, true); p += 4;
      dv.setUint32(p, f.dataBytes.length, true); p += 4;
      dv.setUint16(p, f.nameBytes.length, true); p += 2;
      dv.setUint16(p, 0, true); p += 2;
      dv.setUint16(p, 0, true); p += 2;
      dv.setUint16(p, 0, true); p += 2;
      dv.setUint16(p, 0, true); p += 2;
      dv.setUint32(p, 0, true); p += 4;
      dv.setUint32(p, f.offset, true); p += 4;
      out.set(f.nameBytes, p); p += f.nameBytes.length;
    }

    // End of central directory
    dv.setUint32(p, 0x06054b50, true); p += 4;
    dv.setUint16(p, 0, true); p += 2;
    dv.setUint16(p, 0, true); p += 2;
    dv.setUint16(p, files.length, true); p += 2;
    dv.setUint16(p, files.length, true); p += 2;
    dv.setUint32(p, totalCentral, true); p += 4;
    dv.setUint32(p, cdStart, true); p += 4;
    dv.setUint16(p, 0, true); p += 2;
    return out;
  }

  function xmlEsc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  }

  function colLetters(idx) {
    let n = idx + 1, s = '';
    while (n > 0) {
      const m = (n - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  /* ---------- HTML -> Real OOXML .docx builder ---------- */
  function runsFromDomNode(node, fmt) {
    const out = [];
    if (!node) return out;
    if (node.nodeType === 3) { // TEXT_NODE
      const txt = node.nodeValue || '';
      if (txt) out.push({ text: txt, bold: !!fmt.bold, italic: !!fmt.italic, underline: !!fmt.underline });
      return out;
    }
    if (node.nodeType !== 1) return out;
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') { out.push({ br: true }); return out; }
    const nextFmt = {
      bold: fmt.bold || tag === 'b' || tag === 'strong' || /^h[1-6]$/.test(tag) || (node.style && /bold|[6-9]00/.test(String(node.style.fontWeight || ''))),
      italic: fmt.italic || tag === 'i' || tag === 'em' || (node.style && node.style.fontStyle === 'italic'),
      underline: fmt.underline || tag === 'u' || (node.style && /underline/.test(String(node.style.textDecoration || '')))
    };
    for (let i = 0; i < node.childNodes.length; i++) {
      out.push(...runsFromDomNode(node.childNodes[i], nextFmt));
    }
    return out;
  }

  function runXml(r) {
    if (r.br) return '<w:r><w:br/></w:r>';
    const rPr = [];
    if (r.bold) rPr.push('<w:b/>');
    if (r.italic) rPr.push('<w:i/>');
    if (r.underline) rPr.push('<w:u w:val="single"/>');
    return `<w:r>${rPr.length ? `<w:rPr>${rPr.join('')}</w:rPr>` : ''}<w:t xml:space="preserve">${xmlEsc(r.text)}</w:t></w:r>`;
  }

  function paragraphXml(runs, opts) {
    opts = opts || {};
    const pPr = [];
    if (opts.style) pPr.push(`<w:pStyle w:val="${xmlEsc(opts.style)}"/>`);
    if (opts.bullet) pPr.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');
    const inner = runs.length ? runs.map(runXml).join('') : '<w:r><w:t></w:t></w:r>';
    return `<w:p>${pPr.length ? `<w:pPr>${pPr.join('')}</w:pPr>` : ''}${inner}</w:p>`;
  }

  /**
   * Convert an array of blocks OR a DOM container element into a valid .docx Uint8Array.
   * Each block: { type: 'p'|'h1'|'h2'|'h3'|'li'|'table', runs?: [...], rows?: string[][] }
   */
  function buildDocxFromBlocks(blocks) {
    const body = [];
    for (const b of (blocks || [])) {
      if (b.type === 'table' && Array.isArray(b.rows) && b.rows.length) {
        let tbl = '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>' +
          '<w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/>' +
          '<w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/>' +
          '<w:insideH w:val="single" w:sz="4" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:color="E2E8F0"/>' +
          '</w:tblBorders></w:tblPr>';
        for (const row of b.rows) {
          tbl += '<w:tr>';
          for (const cell of row) {
            const cText = (typeof cell === 'string') ? cell : String((cell && cell.text) || '');
            tbl += `<w:tc><w:p><w:r><w:t xml:space="preserve">${xmlEsc(cText)}</w:t></w:r></w:p></w:tc>`;
          }
          tbl += '</w:tr>';
        }
        tbl += '</w:tbl>';
        body.push(tbl);
      } else {
        const style = b.type === 'h1' ? 'Heading1' : b.type === 'h2' ? 'Heading2' : b.type === 'h3' ? 'Heading3' : null;
        const runs = Array.isArray(b.runs) ? b.runs : [{ text: String(b.text || ''), bold: !!style }];
        body.push(paragraphXml(runs, { style, bullet: b.type === 'li' }));
      }
    }
    if (!body.length) body.push('<w:p><w:r><w:t></w:t></w:r></w:p>');

    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
</Types>`;

    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

    const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
</Relationships>`;

    const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
</w:styles>`;

    const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="&#x2022;"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>`;

    const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${body.join('')}<w:sectPr/></w:body>
</w:document>`;

    return buildZip([
      { name: '[Content_Types].xml', data: contentTypes },
      { name: '_rels/.rels', data: rootRels },
      { name: 'word/_rels/document.xml.rels', data: docRels },
      { name: 'word/styles.xml', data: styles },
      { name: 'word/numbering.xml', data: numbering },
      { name: 'word/document.xml', data: documentXml }
    ]);
  }

  function extractBlocksFromContainer(container) {
    const blocks = [];
    if (!container) return blocks;
    const walk = (el) => {
      for (let i = 0; i < el.childNodes.length; i++) {
        const n = el.childNodes[i];
        if (n.nodeType === 3) {
          const t = (n.nodeValue || '').trim();
          if (t) blocks.push({ type: 'p', runs: [{ text: t }] });
          continue;
        }
        if (n.nodeType !== 1) continue;
        const tag = n.tagName.toLowerCase();
        if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
          const lvl = tag === 'h1' ? 'h1' : tag === 'h2' ? 'h2' : 'h3';
          blocks.push({ type: lvl, runs: runsFromDomNode(n, { bold: true }) });
        } else if (tag === 'ul' || tag === 'ol') {
          for (const li of n.querySelectorAll(':scope > li')) {
            blocks.push({ type: 'li', runs: runsFromDomNode(li, {}) });
          }
        } else if (tag === 'table') {
          const rows = [];
          for (const tr of n.querySelectorAll('tr')) {
            const cells = [];
            for (const td of tr.querySelectorAll('th,td')) cells.push(td.textContent || '');
            if (cells.length) rows.push(cells);
          }
          if (rows.length) blocks.push({ type: 'table', rows });
        } else if (tag === 'p' || tag === 'div' || tag === 'blockquote') {
          if (n.querySelector('h1,h2,h3,h4,h5,h6,p,ul,ol,table')) walk(n);
          else blocks.push({ type: 'p', runs: runsFromDomNode(n, {}) });
        } else {
          blocks.push({ type: 'p', runs: runsFromDomNode(n, {}) });
        }
      }
    };
    walk(container);
    return blocks;
  }

  function buildDocxFromElement(el) {
    return buildDocxFromBlocks(extractBlocksFromContainer(el));
  }

  /* ---------- Workbook -> Real OOXML .xlsx & .csv builders ---------- */
  function escapeCsvCell(v) {
    const s = String(v == null ? '' : v);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function buildCsvFromSheet(rows) {
    return (rows || []).map(r => (r || []).map(c => {
      const val = (c && typeof c === 'object') ? (c.formula ? c.formula : c.v) : c;
      return escapeCsvCell(val);
    }).join(',')).join('\r\n');
  }

  /**
   * Build a valid OOXML .xlsx Uint8Array preserving multiple sheets, cell values, formulas, and bold/fill styles!
   * sheets: [{ name: string, rows: Array<Array<{ v?: string|number, formula?: string, bold?: boolean, align?: string, fill?: string } | string | number>> }]
   */
  function buildXlsxFromSheets(sheets) {
    const safeSheets = (sheets && sheets.length ? sheets : [{ name: 'Sheet1', rows: [['']] }]).map((sh, i) => ({
      name: String(sh.name || `Sheet${i + 1}`).replace(/[:\\/?*\[\]]/g, '_').slice(0, 31) || `Sheet${i + 1}`,
      rows: Array.isArray(sh.rows) ? sh.rows : []
    }));

    const fills = [];
    const fillMap = new Map();
    const cellXfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>'];
    const xfMap = new Map();

    function getStyleIndex(cell) {
      if (!cell || typeof cell !== 'object') return 0;
      const bold = !!cell.bold;
      const align = (cell.align === 'center' || cell.align === 'right' || cell.align === 'left') ? cell.align : '';
      const fillHex = (cell.fill && /^#?[0-9a-fA-F]{6}$/.test(cell.fill)) ? cell.fill.replace('#', '').toUpperCase() : '';
      if (!bold && !align && !fillHex) return 0;
      const key = `${bold ? 1 : 0}|${align}|${fillHex}`;
      if (xfMap.has(key)) return xfMap.get(key);
      let fillId = 0;
      if (fillHex) {
        if (!fillMap.has(fillHex)) {
          fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="FF${fillHex}"/></patternFill></fill>`);
          fillMap.set(fillHex, fills.length + 1); // 0=none, 1=gray125
        }
        fillId = fillMap.get(fillHex);
      }
      const fontId = bold ? 1 : 0;
      const applyAlign = align ? ` applyAlignment="1"` : '';
      const alignXml = align ? `<alignment horizontal="${align}"/>` : '';
      const idx = cellXfs.length;
      cellXfs.push(`<xf numFmtId="0" fontId="${fontId}" fillId="${fillId}" borderId="0"${applyAlign}>${alignXml}</xf>`);
      xfMap.set(key, idx);
      return idx;
    }

    const entries = [];
    const sheetOverrides = [];
    const sheetRels = [];
    const wbSheets = [];

    for (let si = 0; si < safeSheets.length; si++) {
      const sh = safeSheets[si];
      const sheetNum = si + 1;
      let rowsXml = '';
      for (let ri = 0; ri < sh.rows.length; ri++) {
        const row = sh.rows[ri] || [];
        let cellsXml = '';
        for (let ci = 0; ci < row.length; ci++) {
          const raw = row[ci];
          if (raw == null || raw === '') continue;
          const ref = `${colLetters(ci)}${ri + 1}`;
          const obj = (typeof raw === 'object') ? raw : { v: raw };
          const sIdx = getStyleIndex(obj);
          const sAttr = sIdx ? ` s="${sIdx}"` : '';
          const formula = obj.formula ? String(obj.formula).replace(/^=/, '') : '';
          const val = obj.v != null ? obj.v : '';
          if (formula) {
            const num = (val !== '' && !Number.isNaN(Number(val))) ? `<v>${Number(val)}</v>` : (val !== '' ? `<v>${xmlEsc(val)}</v>` : '');
            cellsXml += `<c r="${ref}"${sAttr}><f>${xmlEsc(formula)}</f>${num}</c>`;
          } else if (typeof val === 'number' && Number.isFinite(val)) {
            cellsXml += `<c r="${ref}"${sAttr}><v>${val}</v></c>`;
          } else if (typeof val === 'string' && val.trim() !== '' && /^-?\d+(\.\d+)?$/.test(val.trim()) && !/^0\d/.test(val.trim())) {
            cellsXml += `<c r="${ref}"${sAttr}><v>${val.trim()}</v></c>`;
          } else {
            cellsXml += `<c r="${ref}" t="inlineStr"${sAttr}><is><t xml:space="preserve">${xmlEsc(val)}</t></is></c>`;
          }
        }
        if (cellsXml) rowsXml += `<row r="${ri + 1}">${cellsXml}</row>`;
      }

      const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${rowsXml}</sheetData>
</worksheet>`;
      entries.push({ name: `xl/worksheets/sheet${sheetNum}.xml`, data: sheetXml });
      sheetOverrides.push(`<Override PartName="/xl/worksheets/sheet${sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
      sheetRels.push(`<Relationship Id="rId${sheetNum}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetNum}.xml"/>`);
      wbSheets.push(`<sheet name="${xmlEsc(sh.name)}" sheetId="${sheetNum}" r:id="rId${sheetNum}"/>`);
    }

    const stylesId = safeSheets.length + 1;
    sheetRels.push(`<Relationship Id="rId${stylesId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`);

    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="${2 + fills.length}">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    ${fills.join('')}
  </fills>
  <borders count="1"><border/></borders>
  <cellXfs count="${cellXfs.length}">${cellXfs.join('')}</cellXfs>
</styleSheet>`;

    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheetOverrides.join('\n  ')}
</Types>`;

    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

    const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheetRels.join('\n  ')}
</Relationships>`;

    const wbXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>${wbSheets.join('')}</sheets>
</workbook>`;

    return buildZip([
      { name: '[Content_Types].xml', data: contentTypes },
      { name: '_rels/.rels', data: rootRels },
      { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
      { name: 'xl/workbook.xml', data: wbXml },
      { name: 'xl/styles.xml', data: stylesXml },
      ...entries
    ]);
  }

  function makeRevisionName(originalName, newExt) {
    const base = String(originalName || 'document').replace(/\.[^.]+$/, '');
    const stamp = new Date().toISOString().slice(0, 10);
    return `${base} (revised ${stamp}).${String(newExt || 'txt').replace(/^\./, '')}`;
  }

  return {
    crc32,
    buildZip,
    colLetters,
    buildDocxFromBlocks,
    buildDocxFromElement,
    extractBlocksFromContainer,
    buildCsvFromSheet,
    buildXlsxFromSheets,
    makeRevisionName
  };
});
