'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '..');
const indexSrc = fs.readFileSync(path.join(rootDir, 'www', 'index.html'), 'utf8');
const Stylus = require(path.join(rootDir, 'www', 'vendor', 'stylus-engine.js'));
const DocEditor = require(path.join(rootDir, 'www', 'vendor', 'doc-editor.js'));

function section(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = endMarker ? src.indexOf(endMarker, start + startMarker.length) : -1;
  return end >= 0 ? src.slice(start, end) : src.slice(start);
}

/* ---------- Inline application script integrity ---------- */

test('Batch 1: inline application script compiles and required vendor engines are loaded', () => {
  const start = indexSrc.lastIndexOf('<script>');
  const end = indexSrc.lastIndexOf('</script>');
  assert.ok(start >= 0 && end > start, 'inline application script block should exist');
  const code = indexSrc.slice(start + '<script>'.length, end);
  assert.doesNotThrow(() => new vm.Script(code, { filename: 'www/index-inline.js' }), 'inline script must parse without syntax errors');
  assert.match(indexSrc, /<script src="vendor\/stylus-engine\.js"><\/script>/);
  assert.match(indexSrc, /<script src="vendor\/doc-editor\.js"><\/script>/);
  assert.match(indexSrc, /async function ensureDocEngines\(\)[\s\S]*?loadScript\('vendor\/doc-engines\.js'\)/);
});

/* ---------- Stylus engine: pressure, smoothing, palm rejection, live surface ---------- */

test('Batch 1: stylus engine varies ink width with real pen pressure and smooths paths', () => {
  const light = Stylus.widthForPressure(3, 0.15, 'fountain', 1);
  const heavy = Stylus.widthForPressure(3, 0.95, 'fountain', 1);
  assert.ok(heavy > light * 1.8, `expected pressure to widen fountain strokes (${light} -> ${heavy})`);
  assert.ok(Stylus.widthForPressure(3, 0.9, 'brush', 1) > Stylus.widthForPressure(3, 0.1, 'brush', 1));
  assert.ok(Stylus.widthForPressure(3, 0.9, 'marker', 1) > 0);

  const pts = [[0.1, 0.1], [0.2, 0.16], [0.3, 0.13], [0.45, 0.22]];
  const d = Stylus.smoothSvgPath(pts, 1000, 1400);
  assert.match(d, /^M[\d.]+,[\d.]+/);
  assert.match(d, /Q[\d.]+,[\d.]+,[\d.]+,[\d.]+/, 'multi-point paths should use quadratic smoothing');
  assert.ok(!/NaN|undefined/.test(d), 'SVG path must be finite');
  assert.equal(d, Stylus.smoothSvgPath(pts, 1000, 1400), 'path output should be deterministic');

  const sampled = Stylus.sampleSmoothPoints(pts, 4);
  assert.ok(sampled.length > pts.length * 2, 'sampling should densify stroke for PDF export');
  assert.deepEqual(Array.from(sampled[0]), pts[0]);
  assert.deepEqual(Array.from(sampled[sampled.length - 1]), pts[pts.length - 1]);
  assert.equal(Stylus.smoothSvgPath([], 1000, 1000), '');
});

test('Batch 1: palm rejection and stylus-only mode keep finger scrolling available', () => {
  const prefs = Stylus.normalizePrefs({ penOnly: false, palmRejection: true });
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'pen', pointerId: 4, button: 0 }, prefs, null, 'pen'), true);
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'touch', pointerId: 2, button: 0, width: 12, height: 12 }, prefs, null, 'pen'), true);
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'touch', pointerId: 2, button: 0, width: 34, height: 38, isPrimary: true }, prefs, null, 'pen'), true, 'normal phone fingertip contact must draw');
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'touch', pointerId: 2, button: 0, width: 30, height: 26, isPrimary: false }, prefs, null, 'pen'), false, 'secondary touch is rejected as palm/multi-touch');
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'touch', pointerId: 2, button: 0, width: 44, height: 42 }, prefs, null, 'pen'), false, 'broad palm contact must be rejected');
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'mouse', pointerId: 1, button: 0 }, prefs, null, 'pen'), true);
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'mouse', pointerId: 1, button: 2, buttons: 2 }, prefs, null, 'pen'), false);
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'pen', pointerId: 4, button: 0 }, prefs, 99, 'pen'), false, 'second pointer cannot interrupt an active stroke');
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'pen', pointerId: 4, button: 0 }, prefs, null, 'read'), false);

  const stylusOnly = Stylus.normalizePrefs({ penOnly: true });
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'touch', pointerId: 2, button: 0, width: 8, height: 8 }, stylusOnly, null, 'pen'), false, 'stylus-only rejects finger ink so fingers scroll');
  assert.equal(Stylus.shouldDrawPointer({ pointerType: 'pen', pointerId: 4, button: 0 }, stylusOnly, null, 'pen'), true);
  assert.equal(Stylus.normalizePrefs({ penWidth: 999 }).penWidth, 24, 'preferences clamp out-of-range sizes');
  assert.equal(Stylus.normalizePrefs({ penTool: 'crayon' }).penTool, 'fountain');
});

test('Batch 1: dual-canvas stroke surface commits live pressure strokes incrementally and destroys cleanly', () => {
  const originalDocument = global.document;
  const originalWindow = global.window;
  const originalRaf = global.requestAnimationFrame;
  const originalCaf = global.cancelAnimationFrame;

  function makeCtx() {
    const calls = [];
    const ctx = {
      calls, fillStyle: '', strokeStyle: '', globalAlpha: 1, lineWidth: 1, lineCap: '', lineJoin: '',
      font: '', textBaseline: '', globalCompositeOperation: 'source-over',
      clearRect: (...a) => calls.push(['clearRect', ...a]),
      setTransform: (...a) => calls.push(['setTransform', ...a]),
      save: () => calls.push(['save']),
      restore: () => calls.push(['restore']),
      beginPath: () => calls.push(['beginPath']),
      moveTo: (...a) => calls.push(['moveTo', ...a]),
      lineTo: (...a) => calls.push(['lineTo', ...a]),
      quadraticCurveTo: (...a) => calls.push(['quadraticCurveTo', ...a]),
      arc: (...a) => calls.push(['arc', ...a]),
      fill: () => calls.push(['fill']),
      stroke: () => calls.push(['stroke']),
      fillRect: (...a) => calls.push(['fillRect', ...a]),
      fillText: (...a) => calls.push(['fillText', ...a])
    };
    return ctx;
  }
  function makeCanvas() {
    const ctx = makeCtx();
    return {
      className: '', style: {}, width: 0, height: 0, removed: false, ctx,
      getContext: (kind) => (kind === '2d' ? ctx : null),
      remove() { this.removed = true; }
    };
  }
  const rafQueue = [];
  let rafId = 0;
  global.document = { createElement: (tag) => { assert.equal(tag, 'canvas'); return makeCanvas(); } };
  global.window = { devicePixelRatio: 1 };
  global.requestAnimationFrame = (cb) => { const id = ++rafId; rafQueue.push({ id, cb }); return id; };
  global.cancelAnimationFrame = (id) => { const i = rafQueue.findIndex((x) => x.id === id); if (i >= 0) rafQueue.splice(i, 1); };
  const flushRaf = () => { while (rafQueue.length) { const job = rafQueue.shift(); job.cb(0); } };

  try {
    const children = [];
    const container = { appendChild: (node) => { children.push(node); } };
    const surface = Stylus.createStrokeSurface(container);
    assert.equal(children.length, 2);
    assert.equal(children[0].className, 'ctc-ink-base');
    assert.equal(children[1].className, 'ctc-ink-live');

    surface.syncSize(800, 1000);
    const committed = [
      { id: 'p1', type: 'pen', color: '#1d4ed8', w: 4, tool: 'fountain', opacity: 1, pts: [[0.1, 0.1], [0.3, 0.25], [0.5, 0.2]], pressures: [0.2, 0.8, 0.5] },
      { id: 'h1', type: 'hlrect', color: '#fde047', opacity: 0.36, rects: [[0.1, 0.4, 0.3, 0.04]] }
    ];
    surface.setCommitted(committed, 800, 1000);
    const baseCallsAfterCommit = children[0].ctx.calls.length;
    assert.ok(baseCallsAfterCommit > 0, 'committed annotations should be painted to the base canvas');
    assert.ok(children[0].ctx.calls.some((c) => c[0] === 'fillRect'), 'highlight rectangles should be painted');

    const stroke = { id: 's1', type: 'pen', color: '#dc2626', w: 5, tool: 'fountain', opacity: 1, pts: [], pressures: [] };
    surface.beginStroke(stroke, 800, 1000);
    assert.equal(surface.pushPoint(0.2, 0.2, 0.25), true);
    assert.equal(surface.pushPoint(0.2, 0.2, 0.25), false, 'duplicate close points are throttled');
    assert.equal(surface.pushPoint(0.25, 0.23, 0.75), true);
    assert.equal(surface.pushPoint(0.31, 0.27, 0.55), true);
    assert.equal(stroke.pts.length, 3);
    assert.deepEqual(stroke.pressures, [0.25, 0.75, 0.55]);
    assert.ok(stroke.pts.every((p) => p[0] >= 0 && p[0] <= 1 && p[1] >= 0 && p[1] <= 1));

    flushRaf();
    const liveCalls = children[1].ctx.calls;
    assert.ok(liveCalls.some((c) => c[0] === 'clearRect'), 'live layer is cleared before each active stroke frame');
    assert.ok(liveCalls.some((c) => c[0] === 'quadraticCurveTo' || c[0] === 'lineTo'), 'active stroke renders smoothed segments');
    assert.ok(liveCalls.some((c) => c[0] === 'stroke'), 'active stroke is stroked on the live layer');

    const baseBeforeEnd = children[0].ctx.calls.length;
    const done = surface.endStroke();
    assert.equal(done, stroke);
    assert.ok(children[0].ctx.calls.length > baseBeforeEnd, 'ending a stroke paints only the finished stroke onto the committed layer');
    assert.ok(children[0].ctx.calls.slice(baseBeforeEnd).some((c) => c[0] === 'stroke'));

    surface.beginStroke({ id: 's2', type: 'pen', color: '#111827', w: 3, tool: 'ballpoint', opacity: 1, pts: [], pressures: [] }, 800, 1000);
    surface.pushPoint(0.5, 0.5, 0.5);
    flushRaf();
    surface.cancelStroke();
    flushRaf();
    const lastLive = children[1].ctx.calls;
    assert.equal(lastLive[lastLive.length - 1][0], 'clearRect', 'cancelled stroke clears live layer without committing');

    surface.destroy();
    assert.equal(children[0].width, 0);
    assert.equal(children[1].height, 0);
    assert.equal(children[0].removed, true);
    assert.equal(children[1].removed, true);
  } finally {
    global.document = originalDocument;
    global.window = originalWindow;
    global.requestAnimationFrame = originalRaf;
    global.cancelAnimationFrame = originalCaf;
  }
});

test('Batch 1: eraser hit testing supports ink segments and highlight rectangles', () => {
  const ink = { type: 'pen', pts: [[0.1, 0.1], [0.5, 0.5]] };
  assert.equal(Stylus.hitTestItem(ink, 0.3, 0.3, 0.02), true);
  assert.equal(Stylus.hitTestItem(ink, 0.8, 0.1, 0.02), false);
  const hl = { type: 'hlrect', rects: [[0.2, 0.6, 0.3, 0.05]] };
  assert.equal(Stylus.hitTestItem(hl, 0.3, 0.62, 0.01), true);
  assert.equal(Stylus.hitTestItem(hl, 0.8, 0.62, 0.01), false);
  assert.equal(Stylus.hitTestItem({ type: 'hlrect', rects: [] }, 0.1, 0.1, 0.05), false);
});

/* ---------- Non-PDF revised copy engine ---------- */

test('Batch 1: revised-copy editor builds valid DOCX, XLSX and CSV bytes without touching originals', () => {
  const xmlEsc = (b) => Buffer.from(b).toString('utf8');

  const docx = DocEditor.buildDocxFromBlocks([
    { type: 'h1', text: 'Chapter 1' },
    { type: 'p', runs: [{ text: 'Revised paragraph ', bold: true }, { text: 'with detail' }] },
    { type: 'li', text: 'First point' },
    { type: 'p', text: 'A & B <test>' },
    { type: 'table', rows: [['Term', 'Meaning'], ['Cell', 'Basic unit']] }
  ]);
  assert.ok(docx instanceof Uint8Array);
  assert.deepEqual(Array.from(docx.slice(0, 4)), [0x50, 0x4b, 0x03, 0x04], 'DOCX must be a ZIP archive');
  const docxText = xmlEsc(docx);
  assert.match(docxText, /word\/document\.xml/);
  assert.match(docxText, /Heading1/);
  assert.match(docxText, /Chapter 1/);
  assert.match(docxText, /<w:b\/>/);
  assert.match(docxText, /Revised paragraph /);
  assert.match(docxText, /A &amp; B &lt;test&gt;/);
  assert.match(docxText, /<w:tbl>/);
  assert.match(docxText, /Basic unit/);

  const xlsx = DocEditor.buildXlsxFromSheets([
    {
      name: 'Grades',
      rows: [
        [{ v: 'Item', bold: true, fill: '#fde047' }, { v: 'Score', bold: true }],
        [{ v: 'Exam' }, { v: 42 }],
        [{ formula: 'SUM(B2:B2)' }, { v: 'Pass', align: 'center' }]
      ]
    },
    { name: 'Notes', rows: [[{ v: 'Keep' }]] }
  ]);
  assert.ok(xlsx instanceof Uint8Array);
  assert.deepEqual(Array.from(xlsx.slice(0, 4)), [0x50, 0x4b, 0x03, 0x04], 'XLSX must be a ZIP archive');
  const xlsxText = xmlEsc(xlsx);
  assert.match(xlsxText, /xl\/workbook\.xml/);
  assert.match(xlsxText, /xl\/worksheets\/sheet1\.xml/);
  assert.match(xlsxText, /xl\/worksheets\/sheet2\.xml/);
  assert.match(xlsxText, /<sheet name="Grades"/);
  assert.match(xlsxText, /<sheet name="Notes"/);
  assert.match(xlsxText, /<f>SUM\(B2:B2\)<\/f>/);
  assert.match(xlsxText, /FFFDE047/);
  assert.match(xlsxText, /horizontal="center"/);
  assert.match(xlsxText, /<b\/>/);

  const csv = DocEditor.buildCsvFromSheet([
    [{ v: 'Name' }, { v: 'Score' }],
    [{ v: 'Ana "A"' }, { formula: 'SUM(B1:B2)' }],
    [{ v: 'Line\nBreak' }, { v: 7 }]
  ]);
  assert.equal(csv, 'Name,Score\r\n"Ana ""A""",SUM(B1:B2)\r\n"Line\nBreak",7');

  const name = DocEditor.makeRevisionName('Biology Notes.docx', 'docx');
  assert.match(name, /^Biology Notes \(revised \d{4}-\d{2}-\d{2}\)\.docx$/);
  assert.notEqual(name, 'Biology Notes.docx');
  assert.equal(DocEditor.makeRevisionName('notes.md', '.txt'), DocEditor.makeRevisionName('notes.md', 'txt'));
  assert.equal(DocEditor.colLetters(0), 'A');
  assert.equal(DocEditor.colLetters(26), 'AA');
});

test('Batch 1: editor extracts headings, paragraphs, inline emphasis and tables from DOM-like containers', () => {
  const textNode = (value) => ({ nodeType: 3, nodeValue: value });
  const el = (tag, children = [], textContent = '') => ({
    nodeType: 1, tagName: tag.toUpperCase(), style: {}, childNodes: children, textContent,
    querySelectorAll: () => [], querySelector: () => null
  });
  const strong = el('strong', [textNode('bold phrase')], 'bold phrase');
  const para = el('p', [textNode('Intro '), strong], 'Intro bold phrase');
  const h1 = el('h1', [textNode('Section Title')], 'Section Title');
  const root = el('div', [h1, para], 'Section TitleIntro bold phrase');

  const blocks = DocEditor.extractBlocksFromContainer(root);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, 'h1');
  assert.equal(blocks[0].runs[0].text, 'Section Title');
  assert.equal(blocks[1].type, 'p');
  assert.ok(blocks[1].runs.some((r) => r.text === 'Intro ' && !r.bold));
  assert.ok(blocks[1].runs.some((r) => r.text === 'bold phrase' && r.bold));
  const bytes = DocEditor.buildDocxFromBlocks(blocks);
  const body = Buffer.from(bytes).toString('utf8');
  assert.match(body, /Section Title/);
  assert.match(body, /<w:b\/>/);
});

/* ---------- Batch 1 wiring in the app shell ---------- */

test('Batch 1: PDF annotation UI exposes size, style, redo, clear and persists preferences', () => {
  const annBar = section(indexSrc, '<div class="pdf-ann-bar"', '<div class="v-body"');
  for (const id of ['ann-size-range', 'ann-size-val', 'ann-size-dot', 'ann-pen-tool', 'ann-custom-color', 'ann-pen-only', 'ann-undo', 'ann-redo', 'ann-clear-page']) {
    assert.ok(annBar.includes(`id="${id}"`), `annotation bar should include #${id}`);
  }
  assert.match(annBar, /min="0\.5" max="24" step="0\.5"/);
  assert.match(annBar, /data-act="ann-redo"/);
  assert.match(annBar, /data-act="ann-clear-page"/);
  assert.match(annBar, /data-act="ann-color" data-c="#1d4ed8"/);
  assert.match(annBar, /type="color" id="ann-custom-color"/);

  const helperBlock = section(indexSrc, 'function annEngine()', 'function commitAnnSave()');
  assert.match(helperBlock, /function annApplySize\(val\)/);
  assert.match(helperBlock, /annPrefs\.penWidth=Math\.max\(0\.5,Math\.min\(24,n\)\)/);
  assert.match(helperBlock, /annPrefs\.hlWidth=Math\.max\(8,Math\.min\(60,n\)\)/);
  assert.match(helperBlock, /annPrefs\.eraserRadius=Math\.max\(0\.008,Math\.min\(0\.09,n\/100\)\)/);
  assert.match(helperBlock, /function setAnnColor\(c,silent\)/);
  assert.match(helperBlock, /saveAnnPrefs\(\)/);
  assert.match(helperBlock, /function updateAnnUi\(\)/);
  assert.match(helperBlock, /updateAnnUi\(\)/);

  const actionMap = section(indexSrc, 'const A={', 'function toggleViewerMenu');
  assert.match(actionMap, /'ann-pen-only':\(\)=>\{annPrefs\.penOnly=!annPrefs\.penOnly/);
  assert.match(actionMap, /'ann-redo':\(\)=>redoAnn\(\)/);
  assert.match(actionMap, /'ann-clear-page':\(\)=>clearCurrentPageAnnotations\(\)/);
  assert.match(actionMap, /'ann-color':b=>\{setAnnColor\(b\.dataset\.c\|\|'#fde047'\)\}/);
  assert.match(indexSrc, /annSizeRange\.addEventListener\('input',\(\)=>annApplySize\(annSizeRange\.value\)\)/);
  assert.match(indexSrc, /annPenToolSel\.addEventListener\('change'/);
  assert.match(indexSrc, /annCustomColorEl\.addEventListener\('input',\(\)=>\{setAnnColor\(annCustomColorEl\.value\)\}\)/);
  assert.match(indexSrc, /if\(splitPrefs\.open\)maybeRestoreSplitView\(\);/);
});

test('Batch 1: live PDF ink uses pressure stylus surface, coalesced events, undo/redo and faithful export', () => {
  const mountBlock = section(indexSrc, 'function mountPdfPage(m,pagesBox)', 'function syncMountedPdfPages');
  assert.match(mountBlock, /se\.createStrokeSurface\(wrap\)/);
  assert.match(mountBlock, /m\.inkSurface=se\.createStrokeSurface\(wrap\)/);
  assert.match(mountBlock, /if\(m\.inkSurface\|\|\(docAnns&&docAnns\.pages&&docAnns\.pages\[m\.page\]&&docAnns\.pages\[m\.page\]\.length\)\)renderAnnPage\(m\.page\)/);

  const releaseBlock = section(indexSrc, 'function releasePdfPageResources(m,keepWrap)', 'function cleanupPdf()');
  assert.match(releaseBlock, /m\.inkSurface\.destroy\(\)/);
  assert.match(releaseBlock, /m\.inkSurface=null/);

  const renderPdfBlock = section(indexSrc, '// Annotation pointer handling', "$('#pdf-bar').hidden=false;$('#pdf-ann-bar').hidden=false;");
  assert.match(renderPdfBlock, /se\.shouldDrawPointer\(e,annPrefs,drawAct\?drawAct\.id:null,annMode==='eraser'\?'pen':annMode\)/);
  assert.match(renderPdfBlock, /getCoalescedEvents/);
  assert.match(renderPdfBlock, /surface\.beginStroke\(stroke,m\.cssW\|\|1,m\.cssH\|\|1\)/);
  assert.match(renderPdfBlock, /surface\.pushPoint\(nx,ny,eventPressure\(ce\)\)/);
  assert.match(renderPdfBlock, /act\.surface\.endStroke\(\)/);
  assert.match(renderPdfBlock, /pushAnnUndo\(\{op:'add',page:act\.page,id:stroke\.id,item:stroke\}\)/);
  assert.match(renderPdfBlock, /const makeStroke=\(\)=>\(\{[\s\S]*?w:annWidth\(\)[\s\S]*?tool:annPrefs\.penTool\|\|'fountain',opacity:annOpacity\(\),pts:\[\],pressures:\[\]/);
  assert.match(renderPdfBlock, /viewerEl\.classList\.add\('pen-drawing'\)/);
  assert.match(renderPdfBlock, /viewerEl\.classList\.remove\('pen-drawing'\)/);
  assert.doesNotMatch(renderPdfBlock, /stroke-width','3\.5'/);
  assert.doesNotMatch(renderPdfBlock, /annUndoStack\.push/);
  assert.match(renderPdfBlock, /stage\.addEventListener\('lostpointercapture',finishDraw\)/, 'capture loss must finalize the active stroke');
  assert.match(indexSrc, /if\(drawAct&&drawAct\.pointerType==='pen'\)return;/, 'only an active pen stroke may block touch gestures');
  assert.match(renderPdfBlock, /Apply the lift sample\/coalesced tail so fast eraser swipes[\s\S]*?eraseAtPoint\(act\.page,nx,ny,\{defer:true\}\)/, 'eraser must process the final pointerup sample');

  const cleanupBlock = section(indexSrc, 'function cleanupPdf()', 'async function ensurePdfJs()');
  assert.match(cleanupBlock, /docAnns=null;annUndoStack=\[\];annRedoStack=\[\]/);

  const exportBlock = section(indexSrc, 'async function exportAnnotatedPdf()', 'async function openPptExternal()');
  assert.match(exportBlock, /sampleSmoothPoints\(it\.pts,4\)/);
  assert.match(exportBlock, /widthForPressure\(baseW,pr,it\.tool\|\|'ballpoint',1\)/);
  assert.match(exportBlock, /it\.pressures/);
  assert.match(exportBlock, /it\.opacity!=null\?Math\.max\(0\.08,Math\.min\(1,Number\(it\.opacity\)\)\)/);
  assert.match(exportBlock, /it\.type==='hlrect'/);

  const layoutBlock = section(indexSrc, 'function layoutPdfPages()', 'function getVisiblePdfRange');
  assert.match(layoutBlock, /annResizePages\.push\(m\.page\)/);
  assert.match(layoutBlock, /for\(const p of annResizePages\)renderAnnPage\(p\)/);

  assert.match(indexSrc, /\.viewer\[data-ann="pen"\] \.pdf-ann-svg,\.viewer\[data-ann="eraser"\] \.pdf-ann-svg\{pointer-events:all;touch-action:none\}/);
  assert.doesNotMatch(indexSrc, /\.pen-only[^{}]*\.pdf-ann-svg\{[^}]*touch-action:pan/, 'Stylus-only mode must not enable browser panning on the ink surface (it steals stylus strokes)');
  assert.match(indexSrc, /const stylusFingerScroll=\(\)=>/, 'Stylus-only finger scrolling must be handled explicitly in JS');
  assert.match(indexSrc, /\.pdf-page-wrap \.ctc-ink-base,\.pdf-page-wrap \.ctc-ink-live\{[^}]*z-index:3/);
});

test('Batch 1: split-screen pane supports independent second documents, resize and responsive layout', () => {
  assert.match(indexSrc, /id="split-divider"[^>]*role="separator"/);
  const pane = section(indexSrc, '<aside class="split-pane" id="split-pane"', '<div class="pdf-bottom-pill"');
  assert.match(pane, /id="split-doc-select"/);
  assert.match(pane, /id="split-doc-body"/);
  assert.match(pane, /data-act="split-send-ai"/);
  assert.match(pane, /data-act="split-close"/);
  assert.match(indexSrc, /<button[^>]*data-act="split-toggle"[^>]*id="doc-split-btn"/);
  assert.match(indexSrc, /<button[^>]*id="pdf-split-btn"[^>]*data-act="split-toggle"/);
  assert.match(indexSrc, /#viewer\.split-open\{display:flex;flex-direction:row;align-items:stretch\}/);
  assert.match(indexSrc, /#viewer\.split-open > \.v-body\{[^}]*flex:1 1 0%/);
  assert.match(indexSrc, /@media\(max-width:720px\)\{[\s\S]*?#viewer\.split-open\{flex-direction:column\}/);
  assert.match(indexSrc, /@media\(max-width:720px\)\{[\s\S]*?#viewer\.split-open > \.split-pane\{[^}]*height:var\(--split-size,42%\)/);

  const splitBlock = section(indexSrc, "const SPLIT_PREFS_KEY='reading-tracker.split-view.v1'", '/* ---------- non-PDF revised-copy editor ---------- */');
  assert.match(splitBlock, /localStorage\.getItem\(SPLIT_PREFS_KEY\)/);
  assert.match(splitBlock, /localStorage\.setItem\(SPLIT_PREFS_KEY/);
  assert.match(splitBlock, /function recordSplitPos\(\)/);
  assert.match(splitBlock, /body\.addEventListener\('scroll',onScroll,\{passive:true\}\)/);
  assert.match(splitBlock, /function renderSplitPdfViewer\(file,rec,token,opts\)/);
  assert.match(splitBlock, /IntersectionObserver/);
  assert.match(splitBlock, /new ResizeObserver/);
  assert.match(splitBlock, /splitPrefs\.positions\[id\]=\{ratio:/);
  assert.match(splitBlock, /function loadSplitDocument\(fileId\)/);
  assert.match(splitBlock, /function openSplitView\(fileId\)/);
  assert.match(splitBlock, /function cleanupSplitView\(resetPrefsOpen\)/);
  assert.match(splitBlock, /function applySplitDragPoint\(cx,cy\)/);
  assert.match(splitBlock, /const mobile=\(window\.matchMedia\?window\.matchMedia\('\(max-width:720px\)'\)\.matches:window\.innerWidth<=720\)/);
  assert.match(splitBlock, /addEventListener\('pointerdown'/);
  assert.match(splitBlock, /addEventListener\('keydown'/);
  assert.match(splitBlock, /data-sheet-idx/);
  assert.match(splitBlock, /splitSlideHtml/);
  assert.match(splitBlock, /splitRuntime\.aiText/);

  const openFileBlock = section(indexSrc, 'async function openFile(id)', 'function vTick()');
  assert.match(openFileBlock, /if\(splitPrefs\.open\)maybeRestoreSplitView\(\);/);
  const cleanupSession = section(indexSrc, 'function cleanupActiveViewerSession()', '/* ---------- AI Tutor');
  assert.match(cleanupSession, /closeDocEditor\(true\)/);
  assert.match(cleanupSession, /cleanupSplitView\(false\)/);
  assert.match(indexSrc, /function closeViewer\(opts\)\{[\s\S]*?cleanupActiveViewerSession\(\)/);

  const actionMap = section(indexSrc, 'const A={', 'function toggleViewerMenu');
  assert.match(actionMap, /'split-toggle':\(\)=>toggleSplitView\(\)/);
  assert.match(actionMap, /'split-close':\(\)=>closeSplitView\(true\)/);
  assert.match(actionMap, /'split-send-ai':\(\)=>\{sendSplitToAi\(\)\}/);
});

test('Batch 1: non-PDF revision editor supports DOC, text, sheets and slides exports via revised copies', () => {
  assert.match(indexSrc, /<button class="btn small amber" data-act="doc-edit" id="doc-edit-btn" hidden title="Edit a revised copy without changing the original">Edit copy<\/button>/);
  assert.match(indexSrc, /host\.id='ctc-ed-host'/);
  assert.match(indexSrc, /\.ctc-ed-host\{position:absolute;inset:0;z-index:7/);
  const updateBar = section(indexSrc, 'function updateDocBarUi()', 'function bindDocZoomGestures');
  assert.match(updateBar, /#doc-edit-btn/);
  assert.match(updateBar, /V\.kind!=='pdf'&&\['doc','sheet','ppt','text'\]\.includes\(docView\.kind\)/);

  const textViewer = section(indexSrc, 'async function renderTextViewer(file,rec,body,pos)', 'function cleanupDocView');
  assert.match(textViewer, /kind:'text',stage,contentRoot:wrap,page:1,total:1,zoom:1,zoomMode:'fit',\s*formatted:isMd,modeLabel:isMd\?'Raw text':'',raw,rec,file/);

  const editorBlock = section(indexSrc, 'let docEditor=null;', 'function cleanupActiveViewerSession()');
  assert.match(editorBlock, /function ensureEditorHost\(\)/);
  assert.match(editorBlock, /function openDocEditor\(\)/);
  assert.match(editorBlock, /function closeDocEditor\(silent\)/);
  assert.match(editorBlock, /function buildDocEditor\(ed\)/);
  assert.match(editorBlock, /function buildTextEditor\(ed\)/);
  assert.match(editorBlock, /function buildSheetEditor\(ed\)/);
  assert.match(editorBlock, /function buildSlidesEditor\(ed\)/);
  assert.match(editorBlock, /function docEditorExportSheets\(ed\)/);
  assert.match(editorBlock, /else if\(c\.bg\)o\.fill=c\.bg/);
  assert.match(editorBlock, /async function saveRevisedCopyBlob\(bytes,name,mime\)/);
  assert.match(editorBlock, /cap&&cap\.Plugins&&cap\.Plugins\.Filesystem&&cap\.Plugins\.Share/);
  assert.match(editorBlock, /const FS=cap\.Plugins\.Filesystem,SH=cap\.Plugins\.Share/);
  assert.match(editorBlock, /async function exportDocEditor\(fmt\)/);
  assert.match(editorBlock, /DE\.buildDocxFromElement\(ed\.surface\)/);
  assert.match(editorBlock, /DE\.makeRevisionName\(ed\.originalName,'docx'\)/);
  assert.match(editorBlock, /DE\.buildXlsxFromSheets\(docEditorExportSheets\(ed\)\)/);
  assert.match(editorBlock, /DE\.buildCsvFromSheet\(sh\.rows\)/);
  assert.match(editorBlock, /buildRevisedNotesCopy|Revised notes copy/);
  assert.match(editorBlock, /The original document is never modified/);
  assert.match(editorBlock, /Original unchanged/);
  assert.doesNotMatch(editorBlock, /Content-Disposition.*attachment.*original/i);

  const actionMap = section(indexSrc, 'const A={', 'function toggleViewerMenu');
  assert.match(actionMap, /'doc-edit':\(\)=>openDocEditor\(\)/);
  assert.match(actionMap, /'ed-export':b=>\{exportDocEditor\(b\.dataset\.fmt\|\|''\)\}/);
  assert.match(actionMap, /'ed-close':\(\)=>closeDocEditor\(false\)/);
  assert.match(actionMap, /'ed-add-row':\(\)=>docEditorAddRow\(\)/);
  assert.match(actionMap, /'ed-add-col':\(\)=>docEditorAddCol\(\)/);
});

test('Batch 1: presentations default to single-slide mode with swipe, buttons, and persisted mode', () => {
  const slidesBlock = section(indexSrc, "if(data.kind==='slides'){", '\n    }\n  }catch(e){\n    cleanupDocView();');
  assert.match(slidesBlock, /localStorage\.getItem\('reading-tracker\.ppt-single\.v1'\)==='0'/);
  assert.match(slidesBlock, /singleMode:prefSingle,modeLabel:prefSingle\?'All slides':'Single slide'/);
  assert.match(slidesBlock, /class="slide-indicator" aria-live="polite">Slide \$\{dv\.page\} \/ \$\{dv\.total\}/);
  assert.match(slidesBlock, /data-slide-step="-1"/);
  assert.match(slidesBlock, /data-slide-step="1"/);
  assert.match(slidesBlock, /stage\.classList\.toggle\('slide-stage-single',!!dv\.singleMode\)/);
  assert.match(slidesBlock, /localStorage\.setItem\('reading-tracker\.ppt-single\.v1',dv\.singleMode\?'1':'0'\)/);
  assert.match(slidesBlock, /touchstart/);
  assert.match(slidesBlock, /touchmove/);
  assert.match(slidesBlock, /touchend/);
  assert.match(slidesBlock, /Math\.abs\(dx\)>Math\.abs\(dy\)\*1\.25&&stage\.scrollWidth<=stage\.clientWidth\+8/);
  assert.match(slidesBlock, /if\(!dv\.singleMode\|\|axis!=='x'\)return;/);
  assert.match(slidesBlock, /Math\.abs\(dx\)>=48&&Math\.abs\(dx\)>=Math\.abs\(dy\)\*1\.1&&dt<900/);
  assert.match(slidesBlock, /const dir=dx<0\?1:-1/);
  assert.match(slidesBlock, /if\(dv\.page\+dir>=1&&dv\.page\+dir<=dv\.total\)dv\.goTo\(dv\.page\+dir\)/);
  assert.match(slidesBlock, /if\(V\)\{V\.pos=\{t:'slide',v:p\}\}/);
  assert.match(indexSrc, /\.slide-stage-single\{[^}]*touch-action:pan-y pinch-zoom/);
});
