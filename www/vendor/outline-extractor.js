/* Cover to Cover — Offline Intelligent Lecture Outline Extractor & Safe Merger */
(function (global) {
  'use strict';

  const NOISE_HEADER_RE = /^(?:table of contents|contents|toc|grading(?:\s+policy|\s+system)?|assessment(?:\s+methods?|\s+criteria)?|evaluation|references|bibliography|recommended\s+(?:reading|textbooks?|books?)|core\s+textbooks?|further\s+reading|reading\s+list|course\s+policies|attendance(?:\s+policy)?|academic\s+integrity|plagiarism|office\s+hours|instructor|lecturer|professor|facilitator|email|prerequisites?|co-?requisites?|teaching\s+(?:methods?|methodology)|mode\s+of\s+delivery|instructional\s+methods?|learning\s+outcomes?|expected\s+learning\s+outcomes?|intended\s+learning\s+outcomes?|course\s+(?:aims?|objectives?|description|synopsis|overview)|objectives|aims|rationale|summary|conclusion)\s*:?$/i;

  const CONTENT_SECTION_HEADER_RE = /^(?:course\s+content|course\s+outline|lecture\s+outline|lecture\s+schedule|weekly\s+schedule|course\s+schedule|topics?\s+covered|detailed\s+(?:course\s+)?(?:content|outline|syllabus)|list\s+of\s+topics|syllabus|topics)\s*:?$/i;

  const DOC_TITLE_OR_INSTITUTION_RE = /^(?:(?:the\s+)?(?:university|college|institute|school|faculty|department|division)\s+of\b|(?:course\s+outline|lecture\s+outline|lecture\s+schedule|teaching\s+schedule|study\s+guide|course\s+handbook|module\s+handbook|program(?:me)?\s+outline|academic\s+(?:year|calendar))(?:\s*[-–—:|].*)?$|(?:bachelor|master|doctor|diploma|certificate|mbchb|mbbs|b\.?sc|m\.?sc|bpharm|bds|bnurs)\b.*$|(?:prepared|compiled|approved|revised|updated|taught|delivered)\s+by\b|(?:venue|room|lecture\s+hall|time|credit\s+hours?|contact\s+hours?|course\s+code|module\s+code|year\s+of\s+study)\s*:)/i;

  const PROSE_START_RE = /^(?:this\s+(?:course|unit|module|subject)\b|the\s+(?:course|unit|module|subject)\s+(?:aims|covers|introduces|focuses|is\s+designed)|students\s+(?:will|are\s+expected|should)\b|upon\s+completion\b|by\s+the\s+end\s+of\b|at\s+the\s+end\s+of\b|in\s+this\s+(?:course|unit|module)\b|welcome\s+to\b|please\s+note\b|note\s+that\b|nb\s*:)/i;

  const PAGE_NUM_RE = /^(?:[-–—=*]+\s*)?(?:page\s*)?[-–—[\]()]*\s*(\d{1,4})\s*(?:of\s+\d{1,4})?\s*[-–—[\]()]*$/i;
  const PAGE_MARKER_RE = /^[-–—=*.\s]*page\s+\d+(?:\s+of\s+\d+)?[-–—=*.\s]*$/i;
  const ROMAN_RE = /^[ivxlcdm]{1,6}$/i;
  const SEMESTER_RE = /^(?:(?:year\s+\d+[,;\s-]*)?(?:semester|sem\.?|term|trimester)\s*(?:\d+|[ivx]+)(?:\s*[-–—:|]\s*.+)?|(?:fall|spring|summer|winter)\s+(?:semester\s+)?20\d{2}(?:\s*[-–—:|]\s*.+)?|20\d{2}\s*\/\s*20\d{2}\s+(?:semester|sem\.?|term)\s*(?:\d+|[ivx]+).*)$/i;
  const UNIT_MARKER_RE = /^(?:course(?:\s+unit|\s+title|\s+name)?|unit|subject|module(?:\s+title)?)\s*(?:\d+(?:\.\d+)?|[ivxlc]+|[A-Z]{2,5}\s*\d{2,4})?\s*[-–—:.]\s*(.+)$/i;
  const UNIT_BARE_RE = /^(?:unit|module|course|subject)\s+(?:\d+(?:\.\d+)?|[ivxlc]+)\s*$/i;
  const COURSE_CODE_RE = /^([A-Z]{2,6}\s*-?\s*\d{2,4}[A-Z]?)\s*[-–—:]\s*(.+)$/;
  const TOPIC_MARKER_RE = /^(?:week|wk|lecture|lec|session|class|topic|lesson|ch(?:apter)?)\s*(?:\d+(?:\.\d+)*|[ivxlc]+)\s*[-–—:.]?\s*(.*)$/i;
  const TOPIC_PREFIX_RE = /^(?:(?:week|wk|lecture|lec|session|class|topic|lesson|ch(?:apter)?)\s*(?:\d+(?:\.\d+)*|[ivxlc]+)\s*[-–—:.]\s*|(?:\d+\.)+\s*|\d+\)\s*|[a-zA-Z]\)\s*|[•●◦▪▫▸▹\-*+]\s+)/i;

  function normKey(s) {
    return String(s || '')
      .toLowerCase()
      .replace(TOPIC_PREFIX_RE, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function stripTopicPrefix(s) {
    let out = String(s || '').replace(/\s+/g, ' ').trim();
    const mBullet = /^[•●◦▪▫▸▹\-*+]\s+(.+)$/.exec(out);
    if (mBullet) out = mBullet[1].trim();
    const mNamed = /^(?:(?:week|wk|lecture|lec|session|class|topic|lesson|ch(?:apter)?)\s*(?:\d+(?:\.\d+)*|[ivxlc]+)\s*[-–—:.]\s*)(.+)$/i.exec(out);
    if (mNamed) out = mNamed[1].trim();
    const mNum = /^(?:\d+\.\d+(?:\.\d+)*\.?\s+|\d+(?:\.\d+)*[.)]\s+|\([a-zA-Z0-9]+\)\s+|[a-zA-Z]\)\s+|[ivxlcdm]+[.)]\s+)(.+)$/i.exec(out);
    if (mNum) out = mNum[1].trim();
    return out.replace(/[:;,\s]+$/, '').trim();
  }

  function isNoiseLine(txt) {
    const t = String(txt || '').replace(/\s+/g, ' ').trim();
    if (!t || t.length < 2) return true;
    if (/^[-–—=_*~.·•\s]{2,}$/.test(t)) return true;
    if (PAGE_NUM_RE.test(t) || PAGE_MARKER_RE.test(t)) return true;
    if (/^\d{1,4}\s*\/\s*\d{1,4}$/.test(t)) return true;
    if (/^\d+(?:\.\d+)?\s*(?:hrs?|hours?|mins?|minutes?|cr(?:edits?)?|ects)$/i.test(t)) return true;
    if (/^(?:\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{2,4})?)$/i.test(t)) return true;
    if (/^(?:https?:\/\/|www\.)\S+$/i.test(t)) return true;
    if (/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(t)) return true;
    return false;
  }

  function classifyNumbering(txt) {
    const t = String(txt || '').trim();
    // Multi-level decimal: 1.1, 1.1.2, 2.3 Title
    if (/^\d+\.\d+(?:\.\d+)*\.?\s+/.test(t)) {
      return { kind: 'sub', level: 2, hasMarker: true };
    }
    // Lowercase letter or roman sub-items: a) ..., (a) ..., i) ..., ii. ...
    if (/^(?:[a-z]\)|\([a-z]\)|[ivxlcdm]{1,5}\)|\([ivxlcdm]{1,5}\))\s+/i.test(t)) {
      return { kind: 'sub', level: 2, hasMarker: true };
    }
    // Sub-bullet symbols
    if (/^[◦▪▫▸▹o]\s+/.test(t)) {
      return { kind: 'sub', level: 2, hasMarker: true };
    }
    // Primary topic markers: Week 1:, Lecture 2:, Topic 3:, 1., 1)
    if (/^(?:week|wk|lecture|lec|session|class|topic|lesson|ch(?:apter)?)\s+(?:\d+|[ivxlc]+)/i.test(t)) {
      return { kind: 'topic', level: 1, hasMarker: true, explicitTopic: true };
    }
    if (/^\d+[.)]\s+/.test(t)) {
      return { kind: 'topic', level: 1, hasMarker: true };
    }
    if (/^[•●\-*+]\s+/.test(t)) {
      return { kind: 'bullet', level: 1, hasMarker: true };
    }
    return { kind: 'plain', level: 0, hasMarker: false };
  }

  function lineArrayToRawFromPdfItems(items) {
    const rows = [];
    for (const it of items) {
      const s = String(it.str || '').replace(/\s+/g, ' ').trim();
      if (!s) continue;
      const tr = it.transform || [1, 0, 0, 1, 0, 0];
      const h = Math.round(Math.hypot(tr[0], tr[1]) * 2) / 2 || 12;
      const x = tr[4] || 0;
      const w = it.width || (s.length * h * 0.48);
      const y = tr[5] || 0;
      let row = rows.find(r => Math.abs(r.y - y) <= Math.max(3, h * 0.38));
      if (!row) { row = { y, parts: [] }; rows.push(row); }
      row.parts.push({ x, x1: x + w, y, h, str: s, fontName: it.fontName || '' });
    }
    rows.sort((a, b) => b.y - a.y);
    return rows;
  }

  async function extractPdfLines(file, pdfjsLib, onProgress) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const task = pdfjsLib.getDocument({ data: bytes, cMapUrl: 'vendor/cmaps/', cMapPacked: true, isEvalSupported: false });
    const pdfDoc = await task.promise;
    const warnings = [];
    let outlineHint = [];
    try {
      const ol = await pdfDoc.getOutline();
      if (ol && ol.length) {
        outlineHint = ol.map(o => String(o.title || '').trim()).filter(Boolean);
      }
    } catch (e) {}

    const maxPages = Math.min(pdfDoc.numPages, 250);
    if (pdfDoc.numPages > maxPages) warnings.push(`Analyzed first ${maxPages} of ${pdfDoc.numPages} pages.`);

    const pageData = [];
    const edgeCounts = new Map();
    const fontHist = new Map();
    let totalChars = 0;

    for (let p = 1; p <= maxPages; p++) {
      if (onProgress && p % 10 === 1) onProgress(`Reading PDF page ${p} of ${maxPages}...`);
      const pg = await pdfDoc.getPage(p);
      const vp = pg.getViewport({ scale: 1.0 });
      const tc = await pg.getTextContent();
      const styles = tc.styles || {};
      const rows = lineArrayToRawFromPdfItems(tc.items);
      const midX = vp.width * 0.5;

      // Detect genuine 2-column page layout (skipping top-spanning title rows)
      let leftOnly = 0, rightOnly = 0, spanning = 0;
      const rowRects = rows.map(r => {
        r.parts.sort((a, b) => a.x - b.x);
        const minX = r.parts[0].x;
        const maxX = r.parts[r.parts.length - 1].x1;
        let splitIdx = -1;
        for (let k = 1; k < r.parts.length; k++) {
          if (r.parts[k].x - r.parts[k - 1].x1 > vp.width * 0.08 &&
              r.parts[k - 1].x1 <= midX + 20 && r.parts[k].x >= midX - 20) {
            splitIdx = k;
            break;
          }
        }
        return { r, minX, maxX, splitIdx };
      });
      for (const rr of rowRects) {
        if (rr.splitIdx >= 0) { leftOnly++; rightOnly++; }
        else if (rr.maxX < midX + 8) leftOnly++;
        else if (rr.minX > midX - 8) rightOnly++;
        else spanning++;
      }
      const isTwoCol = leftOnly >= 4 && rightOnly >= 4 && spanning <= Math.max(3, (leftOnly + rightOnly) * 0.28);

      const orderedChunks = [];
      if (isTwoCol) {
        const topSpan = [], leftCol = [], rightCol = [];
        for (const rr of rowRects) {
          if (rr.splitIdx >= 0) {
            leftCol.push({ y: rr.r.y, parts: rr.r.parts.slice(0, rr.splitIdx) });
            rightCol.push({ y: rr.r.y, parts: rr.r.parts.slice(rr.splitIdx) });
          } else if (rr.maxX < midX + 12) {
            leftCol.push(rr.r);
          } else if (rr.minX > midX - 12) {
            rightCol.push(rr.r);
          } else {
            topSpan.push(rr.r);
          }
        }
        const leftBase = leftCol.length ? Math.min(...leftCol.map(c => c.parts[0].x)) : 0;
        const rightBase = rightCol.length ? Math.min(...rightCol.map(c => c.parts[0].x)) : 0;
        leftCol.forEach(c => { c._colBase = leftBase; });
        rightCol.forEach(c => { c._colBase = rightBase; });
        topSpan.forEach(c => { c._colBase = c.parts[0].x; });
        for (const r of [...topSpan, ...leftCol, ...rightCol]) orderedChunks.push(r);
      } else {
        for (const r of rows) orderedChunks.push(r);
      }

      const pLines = [];
      for (const r of orderedChunks) {
        const parts = r.parts;
        if (!parts.length) continue;
        parts.sort((a, b) => a.x - b.x);
        const text = parts.map(pt => pt.str).join(' ').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        let maxH = 0, wSum = 0, boldChars = 0;
        for (const pt of parts) {
          if (pt.h > maxH) maxH = pt.h;
          wSum += pt.str.length;
          const st = styles[pt.fontName];
          const fFam = ((st && st.fontFamily) || pt.fontName || '').toLowerCase();
          if (/bold|black|heavy|semibold|demi/.test(fFam)) boldChars += pt.str.length;
        }
        totalChars += text.length;
        fontHist.set(Math.round(maxH), (fontHist.get(Math.round(maxH)) || 0) + wSum);
        const isEdge = r.y > vp.height * 0.89 || r.y < vp.height * 0.11;
        if (isEdge) {
          const nk = text.toLowerCase().replace(/\d+/g, '#').trim();
          edgeCounts.set(nk, (edgeCounts.get(nk) || 0) + 1);
        }
        pLines.push({
          text,
          fontH: maxH,
          isBold: boldChars > text.length * 0.65,
          indentX: r._colBase !== undefined ? Math.max(0, Math.round(parts[0].x - r._colBase)) : Math.round(parts[0].x),
          isEdge,
          isRomanEdge: isEdge && ROMAN_RE.test(text),
          hLevel: 0,
          pageNum: p
        });
      }
      pageData.push(pLines);
      if (p % 15 === 0) await new Promise(r => setTimeout(r, 0));
    }

    if (totalChars < Math.max(25, maxPages * 4) && global.CtcOfflineOcr) {
      warnings.push('Scanned PDF detected (minimal embedded text). Extracting via offline OCR — verify all names carefully.');
      const ocrLines = [];
      const ocrLim = Math.min(maxPages, 8);
      for (let p = 1; p <= ocrLim; p++) {
        if (onProgress) onProgress(`Running offline OCR on page ${p} of ${ocrLim}...`);
        const pg = await pdfDoc.getPage(p);
        const vp = pg.getViewport({ scale: 1.6 });
        const cv = document.createElement('canvas');
        cv.width = Math.max(1, Math.round(vp.width));
        cv.height = Math.max(1, Math.round(vp.height));
        const ctx = cv.getContext('2d');
        await pg.render({ canvasContext: ctx, viewport: vp }).promise;
        const ocr = await global.CtcOfflineOcr.ocrCanvas(cv);
        cv.width = 0; cv.height = 0;
        for (const ln of String((ocr && ocr.text) || '').split(/\r?\n/)) {
          const t = ln.trim();
          if (t) ocrLines.push({ text: t, fontH: 12, isBold: false, indentX: 0, hLevel: 0, ocr: true });
        }
      }
      try { pdfDoc.destroy(); } catch (e) {}
      return { lines: ocrLines, bodyFont: 12, minIndent: 0, warnings, uncertain: true, outlineHint };
    }

    let bodyFont = 12, bestW = 0;
    for (const [fh, w] of fontHist) { if (w > bestW) { bestW = w; bodyFont = fh; } }

    const minRepeatHdr = maxPages === 2 ? 2 : Math.max(3, Math.ceil(maxPages * 0.35));
    const lines = [];
    for (const pLines of pageData) {
      for (const ln of pLines) {
        if (ln.isRomanEdge) continue;
        if (ln.isEdge && maxPages >= 2) {
          const nk = ln.text.toLowerCase().replace(/\d+/g, '#').trim();
          if ((edgeCounts.get(nk) || 0) >= minRepeatHdr) continue;
          if (PAGE_MARKER_RE.test(ln.text)) continue;
        }
        lines.push(ln);
      }
    }
    const indents = lines.map(l => l.indentX).filter(x => Number.isFinite(x) && x >= 0);
    const minIndent = indents.length ? Math.min(...indents) : 0;
    try { pdfDoc.destroy(); } catch (e) {}
    return { lines, bodyFont, minIndent, warnings, uncertain: false, outlineHint };
  }

  function extractDomLines(pages) {
    const lines = [];
    const doc = new DOMParser().parseFromString('<div>' + pages.map(p => p.html || '').join('\n') + '</div>', 'text/html');
    const root = doc.body.firstElementChild;
    if (!root) return { lines, bodyFont: 12, minIndent: 0, warnings: [] };

    const walk = (el, listDepth = 0) => {
      for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
        const tag = c.tagName.toLowerCase();
        if (/^h([1-6])$/.test(tag)) {
          const lvl = Number(RegExp.$1);
          const text = (c.textContent || '').replace(/\s+/g, ' ').trim();
          if (text) lines.push({ text, fontH: 22 - lvl * 2, isBold: true, indentX: 0, hLevel: lvl });
        } else if (tag === 'ul' || tag === 'ol') {
          walk(c, listDepth + 1);
        } else if (tag === 'p' || tag === 'li' || tag === 'blockquote' || c.classList.contains('doc-li')) {
          const text = (c.textContent || '').replace(/\s+/g, ' ').trim();
          if (!text) continue;
          const ml = parseInt((c.style && c.style.marginLeft) || '0', 10) || 0;
          const hasOnlyBold = c.children.length === 1 && /^(strong|b)$/i.test(c.children[0].tagName);
          const baseIndent = tag === 'li' ? Math.max(18, listDepth * 22) : ml;
          lines.push({
            text,
            fontH: 12,
            isBold: hasOnlyBold || (c.querySelectorAll('strong,b').length > 0 && c.textContent.trim().length <= 70 && !c.querySelector('a')),
            indentX: baseIndent,
            isList: tag === 'li' || c.classList.contains('doc-li'),
            hLevel: 0
          });
        } else if (tag === 'div' && c.classList.contains('doc-tbl-wrap')) {
          const tbl = c.querySelector('table');
          if (tbl) extractTableSyllabusLines(tbl, lines);
        } else if (tag === 'table') {
          extractTableSyllabusLines(c, lines);
        } else {
          walk(c, listDepth);
        }
      }
    };
    walk(root, 0);
    return { lines, bodyFont: 12, minIndent: 0, warnings: [] };
  }

  function extractTableSyllabusLines(tbl, outLines) {
    const trs = [...tbl.querySelectorAll('tr')];
    if (!trs.length) return;
    const grid = trs.map(tr => [...tr.querySelectorAll('th,td')].map(td => (td.textContent || '').replace(/\s+/g, ' ').trim()));
    const header = grid[0] || [];
    let unitCol = -1, topicCol = -1, subCol = -1, skipHeader = false;
    header.forEach((h, i) => {
      const low = h.toLowerCase();
      if (/^(?:courses?|units?|subjects?|modules?)\b/.test(low)) { unitCol = i; skipHeader = true; }
      else if (/\b(?:topics?|lectures?|contents?|titles?|outlines?|sessions?)\b/.test(low)) { topicCol = i; skipHeader = true; }
      else if (/\b(?:subtopics?|sub-topics?|details?|objectives?|notes?|descriptions?)\b/.test(low)) { subCol = i; skipHeader = true; }
      else if (/^(?:week|wk|no\.?|#|date|hours?|hrs?|credits?)$/.test(low)) { skipHeader = true; }
    });
    const startR = skipHeader ? 1 : 0;
    let lastUnit = '';
    for (let r = startR; r < grid.length; r++) {
      const row = grid[r];
      if (!row || row.every(v => !v)) continue;
      if (topicCol >= 0) {
        const uVal = unitCol >= 0 ? row[unitCol] : '';
        const tVal = row[topicCol] || '';
        const sVal = subCol >= 0 ? row[subCol] : '';
        if (uVal && !isNoiseLine(uVal) && normKey(uVal) !== normKey(lastUnit)) {
          lastUnit = uVal;
          outLines.push({ text: uVal, fontH: 18, isBold: true, indentX: 0, hLevel: 1 });
        }
        if (tVal && !isNoiseLine(tVal)) {
          outLines.push({ text: tVal, fontH: 12, isBold: false, indentX: 16, hLevel: 2 });
        }
        if (sVal && !isNoiseLine(sVal)) {
          for (const part of sVal.split(/[;\n•]+/).map(x => x.trim()).filter(Boolean)) {
            if (!isNoiseLine(part)) outLines.push({ text: part, fontH: 11, isBold: false, indentX: 36, hLevel: 3, isList: true });
          }
        }
      } else {
        const useful = row.filter(v => v && !isNoiseLine(v) && !/^(?:week|wk|lec|lecture)\s*\d+$/i.test(v));
        if (useful.length === 1 && row.length >= 2 && /^(?:unit|module|course)/i.test(useful[0])) {
          outLines.push({ text: useful[0], fontH: 18, isBold: true, indentX: 0, hLevel: 1 });
        } else if (useful.length >= 1) {
          outLines.push({ text: useful[0], fontH: 12, isBold: false, indentX: 16, hLevel: 2 });
          if (useful[1]) {
            for (const sub of useful[1].split(/[;\n•]+/).map(x => x.trim()).filter(Boolean)) {
              if (!isNoiseLine(sub)) outLines.push({ text: sub, fontH: 11, isBold: false, indentX: 36, isList: true });
            }
          }
        }
      }
    }
  }

  function extractSheetLines(sheets) {
    const lines = [];
    const warnings = [];
    const genericSheetRe = /^sheet\s*\d+$/i;
    const namedSheets = sheets.filter(s => s.name && !genericSheetRe.test(s.name.trim()));

    for (const sh of sheets) {
      const rows = sh.rows || [];
      if (!rows.length) continue;
      if (namedSheets.length > 1 || (sh.name && !genericSheetRe.test(sh.name.trim()))) {
        lines.push({ text: sh.name.trim(), fontH: 18, isBold: true, indentX: 0, hLevel: 1 });
      }
      let hdrRow = -1, semCol = -1, unitCol = -1, topicCol = -1, subCol = -1;
      for (let r = 0; r < Math.min(5, rows.length); r++) {
        const rw = rows[r] || [];
        let foundHdr = false;
        rw.forEach((cell, c) => {
          const v = String((cell && cell.v) || '').trim().toLowerCase();
          if (!v) return;
          if (/\b(?:semesters?|terms?)\b/.test(v)) { semCol = c; foundHdr = true; }
          else if (/^(?:courses?|units?|subjects?|modules?)\b/.test(v)) { unitCol = c; foundHdr = true; }
          else if (/\b(?:topics?|lectures?|titles?|lessons?|contents?|chapters?)\b/.test(v)) { topicCol = c; foundHdr = true; }
          else if (/\b(?:subtopics?|sub-topics?|details?|objectives?|contents?|breakdowns?)\b/.test(v)) { subCol = c; foundHdr = true; }
        });
        if (foundHdr && (topicCol >= 0 || unitCol >= 0)) { hdrRow = r; break; }
      }

      let lastUnit = '';
      const startR = hdrRow >= 0 ? hdrRow + 1 : 0;
      for (let r = startR; r < rows.length; r++) {
        const rw = rows[r] || [];
        if (semCol >= 0 && rw[semCol] && rw[semCol].v) {
          const sv = String(rw[semCol].v).trim();
          if (sv && !isNoiseLine(sv)) lines.push({ text: sv, fontH: 22, isBold: true, indentX: 0, isSemester: true });
        }
        if (hdrRow >= 0 && (unitCol >= 0 || topicCol >= 0)) {
          const uVal = unitCol >= 0 && rw[unitCol] ? String(rw[unitCol].v || '').trim() : '';
          const tVal = topicCol >= 0 && rw[topicCol] ? String(rw[topicCol].v || '').trim() : '';
          const sVal = subCol >= 0 && rw[subCol] ? String(rw[subCol].v || '').trim() : '';
          if (uVal && !isNoiseLine(uVal) && normKey(uVal) !== normKey(lastUnit)) {
            lastUnit = uVal;
            lines.push({ text: uVal, fontH: 18, isBold: true, indentX: 0, hLevel: 1 });
          }
          if (tVal && !isNoiseLine(tVal)) {
            lines.push({ text: tVal, fontH: 12, isBold: false, indentX: 16, hLevel: 2 });
          }
          if (sVal && !isNoiseLine(sVal)) {
            for (const sub of sVal.split(/[;\n•]+/).map(x => x.trim()).filter(Boolean)) {
              if (!isNoiseLine(sub)) lines.push({ text: sub, fontH: 11, isBold: false, indentX: 36, hLevel: 3, isList: true });
            }
          }
        } else {
          const nonEmpty = [];
          for (let c = 0; c < rw.length; c++) {
            const cell = rw[c];
            const v = cell && cell.v !== undefined ? String(cell.v).trim() : '';
            if (!v || isNoiseLine(v) || /^(?:week|wk|lec|day)\s*\d+$/i.test(v)) continue;
            nonEmpty.push({ c, v, bold: !!(cell && cell.bold) });
          }
          if (!nonEmpty.length) continue;
          const first = nonEmpty[0];
          if (SEMESTER_RE.test(first.v)) {
            lines.push({ text: first.v, fontH: 22, isBold: true, indentX: 0, isSemester: true });
            continue;
          }
          if (nonEmpty.length === 1 && (first.bold || UNIT_MARKER_RE.test(first.v) || COURSE_CODE_RE.test(first.v))) {
            lines.push({ text: first.v, fontH: 18, isBold: true, indentX: 0, hLevel: 1 });
          } else if (first.c === 0 && nonEmpty.length >= 2 && first.v.length <= 60) {
            if (normKey(first.v) !== normKey(lastUnit)) {
              lastUnit = first.v;
              lines.push({ text: first.v, fontH: 18, isBold: true, indentX: 0, hLevel: 1 });
            }
            lines.push({ text: nonEmpty[1].v, fontH: 12, isBold: false, indentX: 16, hLevel: 2 });
            if (nonEmpty[2]) {
              for (const sub of nonEmpty[2].v.split(/[;\n•]+/).map(x => x.trim()).filter(Boolean)) {
                if (!isNoiseLine(sub)) lines.push({ text: sub, fontH: 11, isBold: false, indentX: 36, hLevel: 3, isList: true });
              }
            }
          } else {
            lines.push({ text: first.v, fontH: 12, isBold: false, indentX: first.c * 20 + 12, hLevel: 2 });
          }
        }
      }
    }
    return { lines, bodyFont: 12, minIndent: 0, warnings };
  }

  function extractSlideLines(slides) {
    const lines = [];
    for (const sl of slides) {
      const raw = String(sl.text || '').split(/\r?\n/);
      raw.forEach((line, idx) => {
        const t = line.trim();
        if (!t || isNoiseLine(t)) return;
        const mIndent = /^(\s+)/.exec(line);
        lines.push({
          text: t,
          fontH: idx === 0 ? 18 : 12,
          isBold: idx === 0,
          indentX: idx === 0 ? 0 : (mIndent ? mIndent[1].length * 8 + 16 : 16),
          hLevel: idx === 0 ? 1 : 2
        });
      });
    }
    return { lines, bodyFont: 12, minIndent: 0, warnings: [] };
  }

  function extractTextLines(rawText, ext) {
    const rawLines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
    const lines = [];
    if (ext === 'html' || ext === 'htm') {
      const doc = new DOMParser().parseFromString(rawText, 'text/html');
      return extractDomLines([{ html: doc.body ? doc.body.innerHTML : '' }]);
    }
    for (let i = 0; i < rawLines.length; i++) {
      const raw = rawLines[i];
      const t = raw.trim();
      if (!t || isNoiseLine(t)) continue;
      const next = (rawLines[i + 1] || '').trim();
      if (/^={3,}$/.test(next)) {
        lines.push({ text: t, fontH: 20, isBold: true, indentX: 0, hLevel: 1 });
        i++;
        continue;
      }
      if (/^-{3,}$/.test(next)) {
        lines.push({ text: t, fontH: 16, isBold: true, indentX: 0, hLevel: 2 });
        i++;
        continue;
      }
      const hm = /^(#{1,6})\s+(.+)$/.exec(t);
      if (hm) {
        const lvl = hm[1].length;
        lines.push({ text: hm[2].trim(), fontH: 22 - lvl * 2, isBold: true, indentX: 0, hLevel: lvl });
        continue;
      }
      const lm = /^\\(part|chapter|section|subsection|subsubsection)\*?\{([^}]+)\}/.exec(t);
      if (lm) {
        const lvl = lm[1] === 'part' || lm[1] === 'chapter' || lm[1] === 'section' ? 1 : 2;
        lines.push({ text: lm[2].trim(), fontH: 22 - lvl * 2, isBold: true, indentX: 0, hLevel: lvl });
        continue;
      }
      const leadWs = /^([ \t]*)/.exec(raw)[1].replace(/\t/g, '  ').length;
      lines.push({
        text: t,
        fontH: 12,
        isBold: false,
        indentX: leadWs * 8,
        isList: /^([•●◦▪▫▸▹\-*+]|\d+[.)]|[a-z]\))\s+/i.test(t),
        hLevel: 0
      });
    }
    return { lines, bodyFont: 12, minIndent: 0, warnings: [] };
  }

  function looksLikeProseParagraph(t, ln, numInfo) {
    if (numInfo.hasMarker || ln.hLevel > 0) return false;
    if (PROSE_START_RE.test(t)) return true;
    if (t.length > 120) return true;
    const words = t.split(/\s+/);
    if (words.length > 13 && /[.!?]$/.test(t)) return true;
    if (words.length >= 9 && /\b(?:will be able to|students will|is designed to|provides an overview|covers the following)\b/i.test(t)) return true;
    return false;
  }

  function isLikelyDocHeadline(t, idx, totalLines) {
    if (DOC_TITLE_OR_INSTITUTION_RE.test(t)) return true;
    if (CONTENT_SECTION_HEADER_RE.test(t)) return true;
    // Early cover block: ALL CAPS short institution/degree banners like "FACULTY OF HEALTH SCIENCES" or "YEAR 2"
    if (idx < 8 && totalLines > 5 && /^year\s+\d+(?:\s*[-–—|].*)?$/i.test(t)) return true;
    return false;
  }

  function buildStructuredOutline(extracted, fileName) {
    const rawLines = (extracted && extracted.lines) || [];
    const bodyFont = (extracted && extracted.bodyFont) || 12;
    const minIndent = (extracted && extracted.minIndent) || 0;
    const warnings = [...((extracted && extracted.warnings) || [])];
    let uncertain = !!(extracted && extracted.uncertain);

    // Filter out non-content noise
    const cleaned = [];
    for (const ln of rawLines) {
      const t = String(ln.text || '').replace(/\s+/g, ' ').trim();
      if (!t || isNoiseLine(t)) continue;
      cleaned.push({ ...ln, text: t });
    }

    // Pre-scan structural signals across the document so unit vs topic heuristics are context-aware
    let explicitUnitCount = 0;
    let courseCodeCount = 0;
    let colonHeaderCount = 0;
    let h1Count = 0;
    let h2Count = 0;
    let explicitTopicMarkerCount = 0;

    for (let i = 0; i < cleaned.length; i++) {
      const ln = cleaned[i];
      const t = ln.text;
      if (NOISE_HEADER_RE.test(t) || CONTENT_SECTION_HEADER_RE.test(t) || DOC_TITLE_OR_INSTITUTION_RE.test(t)) continue;
      if (UNIT_MARKER_RE.test(t) || UNIT_BARE_RE.test(t)) explicitUnitCount++;
      if (COURSE_CODE_RE.test(t)) courseCodeCount++;
      if (/^[^:]{2,64}:$/.test(t) && !/^(?:week|wk|lecture|lec|topic|note|nb|date|time|venue|room)\b/i.test(t)) colonHeaderCount++;
      if (ln.hLevel === 1) h1Count++;
      if (ln.hLevel === 2) h2Count++;
      if (TOPIC_MARKER_RE.test(t)) explicitTopicMarkerCount++;
    }

    const bigFonts = [...new Set(cleaned.filter(l => l.fontH >= bodyFont * 1.18).map(l => Math.round(l.fontH)))].sort((a, b) => b - a);
    const hasTwoBigTiers = bigFonts.length >= 2;
    const hasHeadingTags = cleaned.some(l => l.hLevel >= 1);
    const hasMultipleExplicitUnits = explicitUnitCount >= 2 || courseCodeCount >= 2 || colonHeaderCount >= 2;

    let semester = '';
    let docTitle = '';
    const units = [];
    const unitByKey = new Map();
    let curUnit = null;
    let curTopic = null;
    let curTopicIndent = minIndent;
    let skipSection = null; // { level, fontH } when inside Objectives/Grading/References/etc.

    const getOrAddUnit = (name, isUncertainUnit, reason) => {
      const cleanName = name.replace(/[:;]+$/, '').trim();
      const k = normKey(cleanName);
      if (!k || NOISE_HEADER_RE.test(cleanName) || CONTENT_SECTION_HEADER_RE.test(cleanName)) return null;
      if (unitByKey.has(k)) return unitByKey.get(k);
      const uObj = {
        tempId: 'imp-u-' + units.length,
        name: cleanName,
        uncertain: !!isUncertainUnit,
        uncertainReason: reason || '',
        topics: [],
        _topicKeys: new Map()
      };
      unitByKey.set(k, uObj);
      units.push(uObj);
      return uObj;
    };

    const addTopicToUnit = (uObj, rawTitle, subList, isUncertainTopic) => {
      if (!uObj) return null;
      const cleanTitle = stripTopicPrefix(rawTitle);
      const k = normKey(cleanTitle);
      if (!k || isNoiseLine(cleanTitle) || NOISE_HEADER_RE.test(cleanTitle) || CONTENT_SECTION_HEADER_RE.test(cleanTitle)) return null;
      if (uObj._topicKeys.has(k)) {
        const ex = uObj._topicKeys.get(k);
        if (subList && subList.length) {
          for (const s of subList) {
            if (!ex.subtopics.some(x => normKey(x) === normKey(s))) ex.subtopics.push(s);
          }
        }
        return ex;
      }
      const tp = {
        tempId: 'imp-t-' + uObj.topics.length + '-' + Math.random().toString(36).slice(2, 6),
        name: cleanTitle,
        subtopics: Array.isArray(subList) ? [...subList] : [],
        objectives: [],
        note: '',
        selected: true,
        uncertain: !!isUncertainTopic
      };
      uObj._topicKeys.set(k, tp);
      uObj.topics.push(tp);
      return tp;
    };

    const ensureUnitFallback = () => {
      if (curUnit) return curUnit;
      const inferred = docTitle || String(fileName || 'Imported Course').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'Imported Course';
      curUnit = getOrAddUnit(inferred, !docTitle, !docTitle ? 'Unit name inferred from filename' : '');
      if (!docTitle) {
        uncertain = true;
        if (!warnings.some(w => w.includes('inferred from filename'))) {
          warnings.push('No explicit course unit heading detected — unit name inferred from file name (editable below).');
        }
      }
      return curUnit;
    };

    for (let i = 0; i < cleaned.length; i++) {
      const ln = cleaned[i];
      const t = ln.text;
      const numInfo = classifyNumbering(t);

      // 1. Semester detection (early lines or explicit spreadsheet flag)
      if (!semester && (ln.isSemester || (i < 14 && SEMESTER_RE.test(t) && t.length <= 95))) {
        semester = t.replace(/[:;]+$/, '').trim();
        continue;
      }
      if (ln.isSemester || (SEMESTER_RE.test(t) && t.length <= 85 && normKey(t) === normKey(semester))) continue;

      // 2. Skip boilerplate / non-syllabus sections (Objectives, Grading, References, etc.)
      if (NOISE_HEADER_RE.test(t) && !numInfo.hasMarker) {
        skipSection = { level: ln.hLevel || 9, fontH: ln.fontH || bodyFont };
        curTopic = null;
        continue;
      }

      // Check if a boilerplate skipSection should end at this line
      if (skipSection) {
        const isExplicitResume =
          CONTENT_SECTION_HEADER_RE.test(t) ||
          UNIT_MARKER_RE.test(t) ||
          UNIT_BARE_RE.test(t) ||
          COURSE_CODE_RE.test(t) ||
          TOPIC_MARKER_RE.test(t) ||
          (ln.hLevel > 0 && ln.hLevel <= skipSection.level) ||
          (ln.fontH >= Math.max(bodyFont * 1.15, skipSection.fontH - 0.5) && !numInfo.hasMarker && t.length <= 72);
        if (!isExplicitResume) {
          continue;
        }
        skipSection = null;
      }

      // 3. Container headings like "Course Content:" / "Weekly Schedule:" — do NOT turn into a unit or topic
      if (CONTENT_SECTION_HEADER_RE.test(t) && !numInfo.hasMarker) {
        curTopic = null;
        continue;
      }

      // 4. Document cover headlines / institutional headers (never import as topics or units)
      if (isLikelyDocHeadline(t, i, cleaned.length) && !UNIT_MARKER_RE.test(t) && !COURSE_CODE_RE.test(t)) {
        if (!docTitle && i < 6 && !DOC_TITLE_OR_INSTITUTION_RE.test(t)) {
          docTitle = t.replace(/[:;]+$/, '').trim();
        }
        continue;
      }

      // 5. Explicit Course / Unit markers
      const uBare = UNIT_BARE_RE.exec(t);
      if (uBare && i + 1 < cleaned.length) {
        // e.g. "Unit 1" on its own line followed by the unit name on the next line
        const nextLn = cleaned[i + 1];
        if (nextLn && nextLn.text.length <= 90 && !classifyNumbering(nextLn.text).hasMarker && !NOISE_HEADER_RE.test(nextLn.text)) {
          curUnit = getOrAddUnit(`${t}: ${nextLn.text}`, false);
          curTopic = null;
          i++;
          continue;
        }
      }
      const uMarker = UNIT_MARKER_RE.exec(t);
      if (uMarker && t.length <= 95 && !TOPIC_MARKER_RE.test(t)) {
        curUnit = getOrAddUnit(uMarker[1].trim() || t, false);
        curTopic = null;
        continue;
      }
      const cCode = COURSE_CODE_RE.exec(t);
      if (cCode && t.length <= 95 && (ln.hLevel <= 2 || ln.isBold || ln.fontH >= bodyFont * 1.1 || !curUnit || hasMultipleExplicitUnits)) {
        const unitLabel = `${cCode[1].replace(/\s+/g, ' ').trim()} - ${cCode[2].trim()}`;
        curUnit = getOrAddUnit(unitLabel, false);
        curTopic = null;
        continue;
      }

      // 6. Explicit Topic markers (Week 1:, Lecture 2:, Topic 3:, Chapter 1:) -> NEVER promote to Unit
      if (TOPIC_MARKER_RE.test(t)) {
        const u = ensureUnitFallback();
        const added = addTopicToUnit(u, t, [], false);
        if (added) { curTopic = added; curTopicIndent = ln.indentX || minIndent; }
        continue;
      }

      // 7. Colon header (e.g. "Anatomy:" or "Pharmacology:")
      const isColonHeader = /^[^:]{2,64}:$/.test(t) && !/^(?:week|wk|lecture|lec|topic|note|nb|date|example|summary)\b/i.test(t);
      if (isColonHeader) {
        const nextLn = cleaned[i + 1];
        const nextNum = nextLn ? classifyNumbering(nextLn.text) : { hasMarker: false, kind: 'plain' };
        const looksLikeSubHeading = curTopic && ln.indentX > curTopicIndent + 8;
        const hasFollowingItems = nextLn && (nextLn.isList || nextLn.indentX > ln.indentX || nextNum.hasMarker || nextLn.hLevel > ln.hLevel);
        if (!looksLikeSubHeading && (ln.hLevel <= 2 || colonHeaderCount >= 2 || (!curUnit && hasFollowingItems))) {
          curUnit = getOrAddUnit(t.slice(0, -1).trim(), false);
          curTopic = null;
          continue;
        }
      }

      // 8. Structural heading tiers (HTML/MD H1 or top-tier PDF fonts)
      if (ln.hLevel === 1) {
        const nextLn = cleaned[i + 1];
        const hasChildBelow = nextLn && (nextLn.hLevel >= 2 || nextLn.isList || nextLn.indentX > ln.indentX || classifyNumbering(nextLn.text).hasMarker);
        // If there is only 1 H1 in the whole doc and H2/H3 exist, or multiple H1s with children, H1 is a Unit.
        // If there are many H1s and NO H2s and NO lists below them, H1s might actually be topics under a single unit.
        if ((h1Count === 1 && !curUnit && (hasChildBelow || h2Count > 0)) || (hasChildBelow && (h2Count > 0 || h1Count >= 2))) {
          curUnit = getOrAddUnit(stripTopicPrefix(t), false);
          curTopic = null;
          continue;
        }
      }

      if (ln.hLevel === 0 && ln.fontH >= bodyFont * 1.2 && !numInfo.hasMarker) {
        const rH = Math.round(ln.fontH);
        const isTopTier = !hasTwoBigTiers || rH >= bigFonts[0] - 1;
        const nextLn = cleaned[i + 1];
        const hasSmallerBelow = nextLn && nextLn.fontH < ln.fontH - 1;
        if (isTopTier && hasSmallerBelow && t.length <= 85) {
          // Top-of-document cover title before real units -> store as docTitle unless no other units exist
          const isCoverTitle = i < 4 && !curUnit && (hasMultipleExplicitUnits || hasTwoBigTiers);
          if (isCoverTitle) {
            docTitle = stripTopicPrefix(t);
            continue;
          }
          curUnit = getOrAddUnit(stripTopicPrefix(t), !hasMultipleExplicitUnits && units.length > 0, !hasMultipleExplicitUnits ? 'Detected from large heading font' : '');
          curTopic = null;
          continue;
        }
      }

      // 9. Bold standalone heading: only treat as Unit if there are NO explicit unit markers anywhere AND
      //    it sits at base indent with numbered/bulleted children AND isn't inside an existing topic list.
      if (ln.hLevel === 0 && ln.isBold && !numInfo.hasMarker && t.length <= 64 && !/[.!?]$/.test(t)) {
        const nextLn = cleaned[i + 1];
        const nextNum = nextLn ? classifyNumbering(nextLn.text) : { hasMarker: false, kind: 'plain' };
        const followedBySubList = nextLn && (nextLn.indentX > ln.indentX + 8 || nextNum.kind === 'sub' || nextNum.kind === 'bullet');
        if (!curUnit && !explicitUnitCount && !courseCodeCount && followedBySubList) {
          curUnit = getOrAddUnit(t, true, 'Inferred from bold heading');
          uncertain = true;
          curTopic = null;
          continue;
        }
        // Otherwise treat bold standalone headings as Topics (not units!), preserving hierarchy
        if (nextLn && (!nextLn.isBold || followedBySubList || nextNum.hasMarker)) {
          const u = ensureUnitFallback();
          const added = addTopicToUnit(u, t, [], false);
          if (added) { curTopic = added; curTopicIndent = ln.indentX || minIndent; }
          continue;
        }
      }

      // 10. Explanatory prose under an active topic -> attach as genuine source note (do NOT discard real lecture notes!)
      if (looksLikeProseParagraph(t, ln, numInfo)) {
        if (curTopic && !PROSE_START_RE.test(t) && t.length >= 24) {
          curTopic.note = curTopic.note ? (curTopic.note + '\n' + t) : t;
        }
        continue;
      }

      const u = ensureUnitFallback();

      // 11. Decide Topic vs Subtopic / Objective using numbering, heading level, and indentation
      const isDeepIndent = curTopic && ln.indentX >= Math.max(minIndent + 22, curTopicIndent + 14);
      const isSubHeading = curTopic && ln.hLevel >= 3;
      const isBulletUnderNumberedTopic = curTopic && numInfo.kind === 'bullet' && (
        (curTopic._fromNumberedOrHeading && ln.indentX >= curTopicIndent) ||
        ln.indentX > curTopicIndent + 8
      );

      if (curTopic && (numInfo.kind === 'sub' || isSubHeading || (isDeepIndent && numInfo.hasMarker) || isBulletUnderNumberedTopic)) {
        const subClean = stripTopicPrefix(t);
        if (subClean && !isNoiseLine(subClean) && !NOISE_HEADER_RE.test(subClean)) {
          if (/^(?:objective|lo\s*\d+|by the end|students (?:should|will)|explain|describe|define|identify|outline|compare|discuss|classify|demonstrate|list the)\b/i.test(subClean) && subClean.length > 24) {
            if (!curTopic.objectives.some(x => normKey(x) === normKey(subClean))) {
              curTopic.objectives.push(subClean);
            }
          } else if (subClean.length > 110) {
            curTopic.note = curTopic.note ? (curTopic.note + '\n• ' + subClean) : ('• ' + subClean);
          } else if (!curTopic.subtopics.some(x => normKey(x) === normKey(subClean))) {
            curTopic.subtopics.push(subClean);
          }
        }
        continue;
      }

      // 12. Add as Topic under current Unit
      const added = addTopicToUnit(u, t, [], false);
      if (added) {
        added._fromNumberedOrHeading = !!(numInfo.kind === 'topic' || ln.hLevel === 2 || ln.isBold);
        curTopic = added;
        curTopicIndent = ln.indentX || minIndent;
      }
    }

    const nonEmptyUnits = units
      .filter(u => u.topics.length > 0)
      .map(u => {
        delete u._topicKeys;
        u.topics.forEach(tp => { delete tp._fromNumberedOrHeading; });
        return u;
      });

    if (!nonEmptyUnits.length) {
      uncertain = true;
      warnings.push('No structured course units or lecture topics could be extracted cleanly from this file.');
    } else if (nonEmptyUnits.length === 1 && nonEmptyUnits[0].uncertain) {
      uncertain = true;
    } else if (nonEmptyUnits.some(u => u.uncertain)) {
      uncertain = true;
    }

    return { semester, docTitle, units: nonEmptyUnits, uncertain, warnings };
  }

  async function extractFromFile(file, opts) {
    const o = opts || {};
    const name = (file && file.name) || o.fileName || 'outline.txt';
    const ext = name.split('.').pop().toLowerCase();
    let raw;

    if (ext === 'pdf') {
      const pdfjsLib = o.pdfjsLib || global.pdfjsLib;
      if (!pdfjsLib) throw new Error('PDF engine is not loaded yet.');
      raw = await extractPdfLines(file, pdfjsLib, o.onProgress);
    } else if (['docx', 'doc', 'rtf', 'odt'].includes(ext)) {
      if (!global.CtcDocEngines) throw new Error('Document engine is not loaded yet.');
      const docData = await global.CtcDocEngines.openDocument(file, name);
      raw = extractDomLines(docData.pages || []);
      if (docData.warnings) raw.warnings.push(...docData.warnings);
      if (docData.dispose) docData.dispose();
    } else if (['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv'].includes(ext)) {
      if (!global.CtcDocEngines) throw new Error('Spreadsheet engine is not loaded yet.');
      const sheetData = await global.CtcDocEngines.openDocument(file, name);
      raw = extractSheetLines(sheetData.sheets || []);
      if (sheetData.warnings) raw.warnings.push(...sheetData.warnings);
      if (sheetData.dispose) sheetData.dispose();
    } else if (['pptx', 'ppt', 'odp'].includes(ext)) {
      if (!global.CtcDocEngines) throw new Error('Presentation engine is not loaded yet.');
      const pptData = await global.CtcDocEngines.openDocument(file, name);
      raw = extractSlideLines(pptData.slides || []);
      if (pptData.warnings) raw.warnings.push(...pptData.warnings);
      if (pptData.dispose) pptData.dispose();
    } else if (['txt', 'md', 'log', 'tex', 'html', 'htm', 'json'].includes(ext)) {
      const text = (await file.text()).slice(0, 1500000);
      raw = extractTextLines(text, ext);
    } else {
      throw new Error(`Unsupported outline format (.${ext}). Try PDF, DOCX, DOC, XLSX, XLS, CSV, PPTX, TXT, or MD.`);
    }

    const result = buildStructuredOutline(raw, name);
    result.rawPreviewText = (raw && Array.isArray(raw.lines) ? raw.lines.map(l => l.text).join('\n') : '').slice(0, 14000);
    return result;
  }

  async function enhanceWithAi(offlineResult, opts) {
    const o = opts || {};
    const sourceText = String(o.rawText || (offlineResult && offlineResult.rawPreviewText) || '').trim().slice(0, 14000);
    if (!sourceText) return offlineResult;
    if (!global.CtcSync || !global.CtcSync.isConfigured || !global.CtcSync.isConfigured()) return offlineResult;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return offlineResult;

    try {
      if (o.onProgress) o.onProgress('Refining units, topics, objectives, and notes with AI...');
      const res = await global.CtcSync.invokeAiAssistant({
        mode: 'extract-outline',
        messages: [{ role: 'user', content: `Extract the structured syllabus/lecture outline from this document text without inventing missing content:\n\n${sourceText}` }]
      }, { timeoutMs: 28000 });
      const rawReply = String((res && res.reply) || '').trim();
      const jsonMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(rawReply);
      const jsonStr = jsonMatch ? jsonMatch[1].trim() : rawReply;
      const parsed = JSON.parse(jsonStr);
      if (!parsed || !Array.isArray(parsed.units) || !parsed.units.length) return offlineResult;

      const aiUnits = [];
      const seenU = new Map();
      for (const u of parsed.units) {
        const uName = String((u && u.name) || '').trim();
        const uk = normKey(uName);
        if (!uk) continue;
        let uObj = seenU.get(uk);
        if (!uObj) {
          uObj = {
            tempId: 'ai-u-' + aiUnits.length,
            name: uName,
            uncertain: false,
            uncertainReason: '',
            topics: [],
            _tKeys: new Set()
          };
          seenU.set(uk, uObj);
          aiUnits.push(uObj);
        }
        for (const t of (Array.isArray(u.topics) ? u.topics : [])) {
          const tName = stripTopicPrefix(String((t && t.name) || '').trim());
          const tk = normKey(tName);
          if (!tk || uObj._tKeys.has(tk)) continue;
          uObj._tKeys.add(tk);
          const subs = Array.isArray(t.subtopics) ? [...new Set(t.subtopics.map(s => String(s || '').trim()).filter(Boolean))] : [];
          const objs = Array.isArray(t.objectives) ? [...new Set(t.objectives.map(x => String(x || '').trim()).filter(Boolean))] : [];
          const note = typeof t.note === 'string' ? t.note.trim() : '';
          uObj.topics.push({
            tempId: 'ai-t-' + uObj.topics.length + '-' + Math.random().toString(36).slice(2, 6),
            name: tName,
            subtopics: subs,
            objectives: objs,
            note,
            selected: true,
            uncertain: false
          });
        }
      }
      const cleanUnits = aiUnits.filter(u => u.topics.length > 0).map(u => { delete u._tKeys; return u; });
      if (!cleanUnits.length) return offlineResult;

      return {
        semester: String(parsed.semester || offlineResult.semester || '').trim(),
        docTitle: String(parsed.docTitle || offlineResult.docTitle || '').trim(),
        units: cleanUnits,
        uncertain: false,
        aiAssisted: true,
        warnings: [...(offlineResult.warnings || [])],
        rawPreviewText: sourceText
      };
    } catch (e) {
      return offlineResult;
    }
  }

  function findMatchingUnit(extractedName, existingUnits) {
    const targetK = normKey(extractedName);
    if (!targetK) return null;
    const strippedK = normKey(String(extractedName || '').replace(/^[a-z]{2,6}\s*-?\s*\d{2,4}[a-z]?\s*[-–—:]\s*/i, ''));
    return existingUnits.find(u => {
      const uk = normKey(u.name);
      return uk === targetK || (strippedK && uk === strippedK);
    }) || null;
  }

  function findMatchingTopic(topicName, unitId, existingTopics) {
    const tk = normKey(topicName);
    if (!tk || !unitId) return null;
    return existingTopics.find(t => t.unit === unitId && normKey(t.name) === tk) || null;
  }

  global.CtcOutlineExtractor = {
    extractFromFile,
    enhanceWithAi,
    buildStructuredOutline,
    findMatchingUnit,
    findMatchingTopic,
    normKey,
    stripTopicPrefix
  };
})(window);
