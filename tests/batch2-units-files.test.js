'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
const indexSrc = read('www/index.html');
const electronMain = read('electron/main.js');
const electronPreload = read('electron/preload.js');
const safJava = read('android/app/src/main/java/com/callifae/covertocover/SafDiscoveryPlugin.java');
const UnitSearch = require(path.join(rootDir, 'www/vendor/unit-search.js'));
const FileIdentity = require(path.join(rootDir, 'www/vendor/file-identity.js'));

function section(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = endMarker ? src.indexOf(endMarker, start + startMarker.length) : -1;
  return end >= 0 ? src.slice(start, end) : src.slice(start);
}
function before(hay, a, b, message) {
  const ia = hay.indexOf(a);
  const ib = hay.indexOf(b);
  assert.ok(ia >= 0, `missing ${a}`);
  assert.ok(ib >= 0, `missing ${b}`);
  assert.ok(ia < ib, message || `expected ${a} before ${b}`);
}

/* ---------- Content search helpers (pure JS) ---------- */

test('Batch 2: unit search classifies study formats and extracts text from PDF/office data', () => {
  assert.equal(UnitSearch.classify('Lecture.PDF'), 'pdf');
  assert.equal(UnitSearch.classify('notes.docx'), 'doc');
  assert.equal(UnitSearch.classify('handout.rtf'), 'doc');
  assert.equal(UnitSearch.classify('grades.xlsx'), 'sheet');
  assert.equal(UnitSearch.classify('table.csv'), 'sheet');
  assert.equal(UnitSearch.classify('deck.pptx'), 'ppt');
  assert.equal(UnitSearch.classify('Readme.md'), 'text');
  assert.equal(UnitSearch.classify('photo.png'), '');
  assert.equal(UnitSearch.classify('no-extension'), '');
  assert.equal(UnitSearch.extOf('folder/My Notes.TXT'), 'txt');

  const html = UnitSearch.htmlToText('<style>.x{color:red}</style><script>evil()</script><p>Hello&nbsp;<b>world</b> &amp; &#65;&#x42;</p>');
  assert.match(html, /Hello world & AB/);
  assert.doesNotMatch(html, /evil\(\)|color:red/);

  const docPages = UnitSearch.pagesFromEngineData({
    kind: 'doc',
    pages: [{ html: '<p>Alpha <b>Beta</b></p>', text: '' }, { html: '', text: 'Second page body' }]
  });
  assert.equal(docPages.length, 2);
  assert.equal(docPages[0].label, 'Page 1');
  assert.match(docPages[0].text, /Alpha/);
  assert.equal(docPages[1].text, 'Second page body');
  assert.equal(docPages[1].pageIndex, 1);

  const sheetPages = UnitSearch.pagesFromEngineData({
    kind: 'sheet',
    sheets: [{ name: 'Scores', rows: [[{ v: 'Name' }, { v: 'Score' }], [{ v: 'Ana' }, { v: 42 }], []] }]
  });
  assert.equal(sheetPages.length, 1);
  assert.equal(sheetPages[0].label, 'Scores');
  assert.match(sheetPages[0].text, /Name\tScore/);
  assert.match(sheetPages[0].text, /Ana\t42/);

  const slidePages = UnitSearch.pagesFromEngineData({
    kind: 'ppt',
    slides: [{ text: 'Title\nEnergy pathways' }, { text: 'Respiration' }]
  });
  assert.deepEqual(slidePages.map((p) => p.label), ['Slide 1', 'Slide 2']);
  assert.equal(slidePages[0].pageIndex, 0);

  const giant = [{ label: 'Page 1', text: 'a'.repeat(1200) }, { label: 'Page 2', text: 'b'.repeat(1200) }];
  const clipped = UnitSearch.clipPages(giant, 1000);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.pages.length, 1);
  assert.equal(clipped.pages[0].text.length, 1000);
});

test('Batch 2: unit search finds literal case-insensitive matches and bounded snippets', () => {
  const pages = [
    { label: 'Page 1', pageIndex: 0, text: 'Glycolysis starts here. Later GLYCOLYSIS repeats.' },
    { label: 'Slide 2', pageIndex: 1, text: 'Energy and glycolysis again, plus C++ (basic) syntax.' }
  ];
  const hits = UnitSearch.findHits(pages, 'glycolysis');
  assert.equal(hits.length, 3);
  assert.equal(hits[0].label, 'Page 1');
  assert.equal(hits[0].offset, 0);
  assert.equal(hits[0].match.toLowerCase(), 'glycolysis');
  assert.equal(hits[2].label, 'Slide 2');
  assert.equal(hits[2].pageIndex, 1);
  assert.match(hits[2].before, /Energy and/);

  const capped = UnitSearch.findHits(pages, 'glycolysis', { maxHits: 2 });
  assert.equal(capped.length, 2, 'maxHits must bound rendered work');
  const literal = UnitSearch.findHits(pages, 'C++ (basic)');
  assert.equal(literal.length, 1, 'queries with regex characters are treated literally');
  assert.deepEqual(UnitSearch.findHits(pages, '   '), []);
  assert.deepEqual(UnitSearch.findHits(pages, 'not-present'), []);

  const long = 'x'.repeat(200) + 'needle' + 'y'.repeat(200);
  const sn = UnitSearch.makeSnippet(long, 200, 6);
  assert.equal(sn.match, 'needle');
  assert.ok(sn.before.startsWith('…') && sn.after.endsWith('…'));
  assert.ok(sn.before.length < long.length && sn.after.length < long.length);
});

/* ---------- Units search integration ---------- */

test('Batch 2: Units content search renders metadata immediately, runs locally with limits, and cancels stale queries', () => {
  // Inline app script still compiles after all Batch 2 wiring.
  const scriptStart = indexSrc.lastIndexOf('<script>');
  const scriptEnd = indexSrc.lastIndexOf('</script>');
  assert.ok(scriptStart >= 0 && scriptEnd > scriptStart);
  assert.doesNotThrow(() => new vm.Script(indexSrc.slice(scriptStart + 8, scriptEnd), { filename: 'www/index-inline.js' }));
  assert.match(indexSrc, /<script src="vendor\/unit-search\.js"><\/script>/);

  const searchMarkup = section(indexSrc, '<form class="search" id="search-form"', '</form>');
  assert.match(searchMarkup, /id="search"[^>]*placeholder="Search titles, topics, or words inside documents\.\.\."/);
  assert.match(searchMarkup, /id="search-clear" data-act="u-search-clear"/);
  assert.match(indexSrc, /\.u-content-status\{/);
  assert.match(indexSrc, /\.u-content-snippet\{/);
  assert.match(indexSrc, /\.u-search-hit\{/);

  const searchBlock = section(indexSrc, 'let unitSearchTimer=null;', '/* ---------- unit sheet with expand/collapse transition ---------- */');
  assert.match(searchBlock, /const UNIT_SEARCH_MIN_QUERY=2;/);
  assert.match(searchBlock, /const UNIT_SEARCH_FILE_LIMIT=120;/);
  assert.match(searchBlock, /const UNIT_CONTENT_CACHE_MAX=20;/);
  assert.match(searchBlock, /const unitContentCache=new Map\(\);/);
  assert.match(searchBlock, /const runToken=\+\+unitContentRunToken;/);
  before(searchBlock, 'box.innerHTML=html;', 'runUnitContentSearch(raw,runToken,', 'metadata results must be painted before async content indexing starts');
  assert.match(searchBlock, /runUnitContentSearch\(raw,runToken,new Set\(docHits\.map\(f=>f\.id\)\)\);/);
  assert.match(searchBlock, /if\(token!==unitContentRunToken\)return;/);
  assert.match(searchBlock, /if\(raw\.length<UNIT_SEARCH_MIN_QUERY\)\{renderUnitContentResults\(\);return\}/);
  assert.match(searchBlock, /clearTimeout\(unitSearchTimer\);unitSearchTimer=setTimeout\(renderSearch,140\)/);
  assert.match(searchBlock, /function unitContentFileStamp\(f\)\{[\s\S]*?lastModified[\s\S]*?size[\s\S]*?name[\s\S]*?sha256/);
  assert.match(searchBlock, /while\(unitContentCache\.size>UNIT_CONTENT_CACHE_MAX\)/);

  const readBlock = section(searchBlock, 'async function readLocalStudyFile(rec){', 'function unitPdfTextFromContent');
  assert.match(readBlock, /memBlobs\.has\(rec\.id\)/);
  assert.match(readBlock, /await get\('blobs',rec\.id\)/);
  assert.match(readBlock, /readDesktopDoc\(rec\)/);
  assert.match(readBlock, /readNativeDoc\(rec\)/);
  assert.match(readBlock, /readFolderFile\(folder\.path,rec\.path\)/);
  assert.match(readBlock, /saf\.readFile\(\{uri:rec\.uri\}\)/);
  assert.match(readBlock, /queryPermission\(\{mode:'read'\}\)==='granted'/);
  assert.doesNotMatch(readBlock, /requestPermission|ensurePerm|fileFromRec|downloadCloudFileWithProgress|CtcSync/, 'content indexing must stay local-only and never prompt or download');

  const extractBlock = section(searchBlock, 'async function extractUnitSearchEntry(rec){', 'function unitContentStatusText(st){');
  assert.match(extractBlock, /Number\(rec\.size\|\|0\)>U\.MAX_INDEX_BYTES\)return\{status:'too-large'\}/);
  assert.match(extractBlock, /file\.size\|\|0\)>U\.MAX_INDEX_BYTES\)return\{status:'too-large'\}/);
  assert.match(extractBlock, /const pageCap=Math\.min\(totalPages,2000\)/);
  assert.match(extractBlock, /U\.clipPages\(pages,U\.MAX_TEXT_CHARS\)/);
  assert.match(extractBlock, /pdf\.destroy/);
  assert.match(extractBlock, /openPdfDocument\(file,null,rec,\{\}\)/);
  assert.match(extractBlock, /ensureDocEngines\(\)/);
  assert.match(extractBlock, /eng\.openDocument\(file,rec\.name\)/);
  assert.match(extractBlock, /U\.pagesFromEngineData\(data\)/);
  assert.match(extractBlock, /file\.text\(\)/);
  assert.match(extractBlock, /U\.htmlToText\(text\)/);
  assert.doesNotMatch(extractBlock, /fetch\(|CtcSync|supabase|downloadCloudFileWithProgress/);

  const statusBlock = section(searchBlock, 'function unitContentStatusText(st){', 'async function runUnitContentSearch');
  assert.match(statusBlock, /Type at least 2 characters/);
  assert.match(statusBlock, /Searching inside documents…/);
  assert.match(statusBlock, /over \$\{Math\.round\(window\.CtcUnitSearch\.MAX_INDEX_BYTES\/1048576\)\} MB skipped/);
  assert.match(statusBlock, /not available offline/);
  assert.match(statusBlock, /could not be read/);
  assert.match(statusBlock, /partly searched/);
  assert.match(statusBlock, /first \$\{UNIT_SEARCH_FILE_LIMIT\} documents only/);
  assert.match(statusBlock, /first \$\{window\.CtcUnitSearch\.MAX_HITS\} matches shown/);
  assert.match(searchBlock, /esc\(h\.before\|\|''\)/);
  assert.match(searchBlock, /data-act="u-content-hit"/);
  assert.match(searchBlock, /data-label="\$\{esc\(h\.label\|\|''\)\}"/);
  assert.match(searchBlock, /data-page="\$\{Number\(h\.pageIndex\)\|\|0\}"/);
  assert.match(searchBlock, /const hits=U\.findHits\(entry\.pages,qLower,\{maxHits:Math\.max\(0,U\.MAX_HITS-st\.hits\.length\)\}\)/);
  assert.match(searchBlock, /if\(st\.hits\.length>=U\.MAX_HITS\)\{st\.capped=true;/);
});

test('Batch 2: opening a content hit opens the file and runs in-viewer search at the matching page/sheet/slide', () => {
  const actionMap = section(indexSrc, 'const A={', 'function toggleViewerMenu');
  assert.ok(actionMap.includes("'u-search-clear':()=>{const inp=$('#search');if(inp){inp.value='';inp.focus()}clearTimeout(unitSearchTimer);renderSearch()}"), 'clear action should reset search input and re-render');
  assert.ok(actionMap.includes("'u-content-hit':async b=>{await openUnitContentHit(b.dataset.id,b.dataset.q||'',b.dataset.label||'',Number(b.dataset.page)||0)}"), 'content-hit action should open the document and jump to its match');

  const openHit = section(indexSrc, 'async function openUnitContentHit(fileId,query,label,pageIndex){', 'function renderSearch(){');
  before(openHit, 'await openFile(fileId);', 'openDocSearch(true);');
  before(openHit, 'openDocSearch(true);', 'await runDocSearch(q);');
  assert.match(openHit, /await runDocSearch\(q\)/);
  assert.match(openHit, /docSearch\.idx=target;docSearch\.listOpen=docSearch\.hits\.length>1;await activateDocSearchHit\(\)/);
  assert.match(openHit, /V\.kind==='pdf'/);
  assert.match(openHit, /V\.kind==='sheet'/);
  assert.match(openHit, /V\.kind==='ppt'/);
  assert.match(openHit, /V\.kind==='doc'/);
});

/* ---------- Deduplication via CtcFileIdentity ---------- */

test('Batch 2: file identity never merges different hashes and only falls back to exact name+size when a hash is missing', () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  const existing = { id: 'f1', name: 'Lecture.pdf', normName: 'lecture.pdf', size: 2048, sha256: hashA, unit: 'u1', topicId: null };

  const different = FileIdentity.checkAttachment([existing], { name: 'Lecture.pdf', size: 2048, sha256: hashB }, { unit: 'u1', topicId: null });
  assert.equal(different.duplicate, null, 'same name/size with different SHA-256 must not merge');
  assert.equal(different.reusable, null);
  assert.equal(different.matchType, null);

  const same = FileIdentity.checkAttachment([existing], { name: 'Lecture.pdf', size: 2048, sha256: hashA }, { unit: 'u1', topicId: null });
  assert.equal(same.duplicate && same.duplicate.id, 'f1');
  assert.equal(same.matchType, 'sha256');

  const renamedSameContent = FileIdentity.checkAttachment([existing], { name: 'Copy of lecture.pdf', size: 2048, sha256: hashA }, { unit: 'u1', topicId: null });
  assert.equal(renamedSameContent.duplicate && renamedSameContent.duplicate.id, 'f1', 'same destination + same hash is a duplicate even if renamed');

  const otherUnit = FileIdentity.checkAttachment([existing], { name: 'Lecture.pdf', size: 2048, sha256: hashA }, { unit: 'u2', topicId: null });
  assert.equal(otherUnit.duplicate, null, 'same content in a different unit is allowed (cross-unit reuse)');
  assert.equal(otherUnit.reusable && otherUnit.reusable.id, 'f1');
  assert.equal(otherUnit.matchType, 'sha256');

  const legacy = { id: 'f2', name: 'Bio Notes.docx', normName: 'bio notes.docx', size: 512, sha256: '', unit: 'u1', topicId: null };
  const fallback = FileIdentity.checkAttachment([legacy], { name: 'bio notes.docx', size: 512, sha256: '' }, { unit: 'u1', topicId: null });
  assert.equal(fallback.duplicate && fallback.duplicate.id, 'f2');
  assert.equal(fallback.matchType, 'name-size');
  const differentSize = FileIdentity.checkAttachment([legacy], { name: 'bio notes.docx', size: 513, sha256: '' }, { unit: 'u1', topicId: null });
  assert.equal(differentSize.duplicate, null, 'name-only or size-only similarity must not merge');

  const folderExisting = { id: 'f3', name: 'Slides.pptx', size: 999, sha256: hashA, unit: 'u1', topicId: null, folderId: 'fold1', path: 'Unit1/Week1/Slides.pptx' };
  const folderMatch = FileIdentity.checkAttachment([folderExisting], { name: 'Slides.pptx', size: 999, sha256: hashB, folderId: 'fold1', path: 'Unit1\\Week1\\Slides.pptx' }, { unit: 'u1', topicId: null });
  assert.equal(folderMatch.duplicate && folderMatch.duplicate.id, 'f3', 'same folder + normalized path identifies the same folder item');
  assert.equal(folderMatch.matchType, 'folder-path');

  const stamped = FileIdentity.stampIdentity({ id: 'x', name: 'A B.PDF' }, { sha256: hashA.toUpperCase(), size: 7, type: '' });
  assert.equal(stamped.normName, 'a b.pdf');
  assert.equal(stamped.sha256, hashA);
  assert.equal(stamped.size, 7);

  const audit = FileIdentity.auditDuplicates([
    { ...existing },
    { id: 'f4', name: 'Lecture.pdf', size: 2048, sha256: hashA, unit: 'u1', topicId: null },
    { id: 'f5', name: 'Lecture.pdf', size: 2048, sha256: hashB, unit: 'u1', topicId: null }
  ]);
  assert.equal(audit.duplicateGroupCount, 1, 'only equal hashes in the same destination are grouped');
  assert.equal(audit.redundantCount, 1);
});

test('Batch 2: all attachment paths feed content identity into dedup across manual picks and folder scans', () => {
  assert.match(indexSrc, /const FILE_ID_SVC=window\.CtcFileIdentity\|\|null;/);
  assert.match(indexSrc, /if\(FILE_ID_SVC\)return FILE_ID_SVC\.checkAttachment\(S\.files,cand,dest\);/);

  const safBranch = section(indexSrc, '// 1. Android (Capacitor)', '// 2. Windows (Electron)');
  assert.match(safBranch, /if\(it\.tooLarge\)\{toast\(`\$\{it\.name\|\|'File'\} is over 1 GB, so it was skipped\.`\);continue\}/);
  assert.match(safBranch, /checkDupCandidate\(\{name:it\.name\|\|'document',size:Number\(it\.size\)\|\|0,sha256:it\.sha256\|\|''\},target\)/);
  assert.match(safBranch, /attachMetadata\([^;]*\{sha256:it\.sha256\|\|\(chk\.reusable&&chk\.reusable\.sha256\)\|\|''\}\)/);

  const electronBranch = section(indexSrc, '// 2. Windows (Electron)', '// 3. Web / fallback picker');
  assert.match(electronBranch, /checkDupCandidate\(\{name:it\.name\|\|'document',size:Number\(it\.size\)\|\|0,sha256:it\.sha256\|\|''\},target\)/);
  assert.match(electronBranch, /attachMetadata\([^;]*\{sha256:it\.sha256\|\|''\}\)/);
  assert.match(electronBranch, /streamSha256Range\(rec\.size\|\|0/);
  assert.match(electronBranch, /checkAttachment\(S\.files\.filter\(x=>x\.id!==id\),rec,rec\)/);

  const webBranch = section(indexSrc, '// 3. Web / fallback picker', 'async function walk(');
  before(webBranch, 'sha=await FILE_ID_SVC.streamSha256(f)', 'checkDupCandidate({name:f.name,size:f.size,sha256:sha},target)');
  assert.match(webBranch, /attachMetadata\(f\.name,f\.size,f\.lastModified,f\.type\|\|'',null,\{sha256:sha\}\)/);

  const ingestBlock = section(indexSrc, 'async function ingest(folder,entries,copy){', 'const getSafPlugin');
  before(ingestBlock, 'const hashEntry=async(e)=>{', 'const sha=await hashEntry(e);');
  assert.match(ingestBlock, /return await FILE_ID_SVC\.streamSha256\(e\.file\)/);
  assert.match(ingestBlock, /hashFolderFile\(folder\.path,e\.path\)/);
  assert.match(ingestBlock, /saf\.hashUri\(\{uri:e\.uri\}\)/);
  before(ingestBlock, 'const sha=await hashEntry(e);', 'checkDupCandidate({name:nm,size:e.size,folderId:folder.id,path:e.path,sha256:sha}');
  assert.match(ingestBlock, /stampIdentity\(f,\{sha256:sha\|\|\(dupChk\.reusable&&dupChk\.reusable\.sha256\)\|\|''\}\)/);
  assert.match(ingestBlock, /const newSha=await hashEntry\(e\);[\s\S]*?if\(newSha\)f\.sha256=newSha;/);
  assert.match(indexSrc, /const mapped=list\.map\(e=>\(\{path:e\.path,lastModified:e\.lastModified,size:e\.size,uri:e\.uri,file:\{type:e\.mimeType\|\|''\}\}\)\);/);

  // Windows desktop: Node streams source identity for manual picks and folder-linked files.
  assert.match(electronPreload, /hashFolderFile: \(folderPath, relPath\) => ipcRenderer\.invoke\('ctc:hash-folder-file', \{ folderPath, relPath \}\)/);
  assert.match(electronMain, /function hashFileStream\(fullPath\)[\s\S]*?crypto\.createHash\('sha256'\)[\s\S]*?fs\.createReadStream\(fullPath\)/);
  assert.match(electronMain, /ipcMain\.handle\('ctc:hash-folder-file'[\s\S]*?isAuthorizedRoot\(folderPath\)[\s\S]*?safeSubPath\(folderPath, relPath\)/);
  assert.match(electronMain, /sha256 = await hashFileStream\(resolved\)/);

  // Android SAF: streaming SHA-256 during copy/hash without buffering whole files in Java heap.
  assert.match(safJava, /MessageDigest\.getInstance\("SHA-256"\)/);
  assert.match(safJava, /streamCopyUriToFile[\s\S]*?byte\[\] buf = new byte\[65536\][\s\S]*?digest\.update\(buf, 0, n\)/);
  assert.match(safJava, /item\.put\("sha256", copied\.sha256\)/);
  assert.match(safJava, /public void hashUri\(PluginCall call\)[\s\S]*?MessageDigest\.getInstance\("SHA-256"\)[\s\S]*?call\.resolve\(out\)/);
});

/* ---------- Library/viewer menu lag ---------- */

function makeMenuHarness() {
  const openCards = [];
  class MockEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.className = '';
      this.children = [];
      this.attrs = {};
      this.innerHTML = '';
      this._parent = null;
      this._wrap = null;
      this._card = null;
    }
    get classList() {
      const self = this;
      const list = () => self.className.split(/\s+/).filter(Boolean);
      return {
        add: (c) => { const l = list(); if (!l.includes(c)) l.push(c); self.className = l.join(' '); },
        remove: (c) => { self.className = list().filter((x) => x !== c).join(' '); },
        contains: (c) => list().includes(c)
      };
    }
    appendChild(child) { this.children.push(child); child._parent = this; return child; }
    remove() { if (this._parent) this._parent.children = this._parent.children.filter((c) => c !== this); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    querySelector(sel) {
      const want = sel.replace(/^\./, '');
      const matches = (el) => {
        if (sel === '.trow-menu') return el.className === 'trow-menu';
        if (sel === '.trow-more-btn') return el.className === 'trow-more-btn';
        return false;
      };
      const walk = (el) => {
        for (const child of el.children) {
          if (matches(child)) return child;
          const found = walk(child);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    }
    closest(sel) {
      if (sel === '.trow-menu-wrap') return this._wrap || null;
      if (sel === '.lib-book,.lib-folder') return this._card || null;
      return null;
    }
    focus() {}
  }
  const document = {
    querySelectorAll(sel) {
      assert.equal(sel, '.lib-book.menu-open,.lib-folder.menu-open');
      return openCards.filter((el) => el.classList.contains('menu-open'));
    },
    createElement(tag) {
      const el = new MockEl(tag);
      return el;
    }
  };
  const S = {
    files: [{ id: 'f1', name: 'Biology Notes.pdf', size: 1234, unit: 'u1', ready: true }],
    folders: [{ id: 'd1', name: 'Downloads', mode: 'handle', status: 'ok' }]
  };
  const context = {
    document,
    S,
    savingFiles: new Set(),
    libFileMenuItems: (f, rdy) => `<button data-act="cloud-up" data-id="${f.id}">Upload</button><button data-act="del-file" data-id="${f.id}">Remove</button>`,
    console
  };
  vm.createContext(context);
  const helpers = section(indexSrc, 'function toggleLibMenuInPlace(key,btn){', 'function fileRow(f){');
  vm.runInContext(`let openLibMenuId=null;\n${helpers}\nthis.__menu={toggle:toggleLibMenuInPlace,close:closeLibMenuInPlace,setOpen:v=>{openLibMenuId=v},getOpen:()=>openLibMenuId};`, context);

  function makeCard(type, id, open) {
    const card = new MockEl('div');
    card.className = type === 'file' ? 'lib-book' : 'lib-folder';
    const wrap = new MockEl('div');
    wrap.className = 'trow-menu-wrap';
    const btn = new MockEl('button');
    btn.className = 'trow-more-btn';
    btn.dataset = { id };
    btn._wrap = wrap;
    btn._card = card;
    wrap.appendChild(btn);
    card.appendChild(wrap);
    if (open) card.classList.add('menu-open');
    openCards.push(card);
    return { card, wrap, btn };
  }
  return { context, api: context.__menu, openCards, makeCard };
}

test('Batch 2: library menus toggle and close in place without rebuilding Library or thumbnails', () => {
  const actionMap = section(indexSrc, 'const A={', 'function toggleViewerMenu');
  const fileMenuAction = section(actionMap, "'file-menu':", "'fold-menu':");
  const foldMenuAction = section(actionMap, "'fold-menu':", "'lib-help-toggle':");
  assert.match(fileMenuAction, /toggleLibMenuInPlace\('file:'\+b\.dataset\.id,b\)/);
  assert.doesNotMatch(fileMenuAction, /renderLibrary|observeThumbs/);
  assert.match(foldMenuAction, /toggleLibMenuInPlace\('fold:'\+b\.dataset\.id,b\)/);
  assert.doesNotMatch(foldMenuAction, /renderLibrary|observeThumbs/);

  const outsideClick = indexSrc.slice(indexSrc.indexOf("document.addEventListener('click',e=>{"), indexSrc.indexOf("const b=e.target.closest('[data-act]')", indexSrc.indexOf("document.addEventListener('click',e=>{")));
  assert.match(outsideClick, /if\(openLibMenuId&&!e\.target\.closest\('\.trow-menu-wrap'\)\)\{closeLibMenuInPlace\(\)\}/);
  assert.doesNotMatch(outsideClick, /renderLibrary|observeThumbs/);

  const escapeBlock = section(indexSrc, "document.addEventListener('keydown',e=>{", "window.addEventListener('beforeunload'");
  assert.match(escapeBlock, /else if\(openLibMenuId\)\{closeLibMenuInPlace\(\)\}/);
  assert.doesNotMatch(escapeBlock, /renderLibrary|observeThumbs/);

  const menuItems = section(indexSrc, 'function libFileMenuItems(f,rdy){', 'function renderLibraryFilesList');
  for (const act of ['cloud-dl', 'cloud-up', 'cloud-rm', 'del-file']) {
    assert.ok(menuItems.includes(`data-act="${act}"`), `file menu should preserve ${act}`);
  }
  const helpers = section(indexSrc, 'function toggleLibMenuInPlace(key,btn){', 'function fileRow(f){');
  assert.match(helpers, /function closeLibMenuInPlace\(\)/);
  assert.match(helpers, /menu\.className='trow-menu'/);
  assert.match(helpers, /wrap\.appendChild\(menu\)/);
  assert.match(helpers, /data-act="del-folder"/);
  assert.doesNotMatch(helpers, /renderLibrary|observeThumbs/);

  // Viewer more-menu avoids expensive backdrop blur; card menus use in-place DOM toggling.
  const moreMenuCss = /\.v-more-menu\{[^}]*\}/.exec(indexSrc);
  assert.ok(moreMenuCss, 'v-more-menu CSS rule should exist');
  assert.doesNotMatch(moreMenuCss[0], /backdrop-filter/);
  assert.match(moreMenuCss[0], /contain:layout style/);

  // Behavior: toggling opens/closes menus by DOM mutation only, and folder menus keep their actions.
  const h = makeMenuHarness();
  const file = h.makeCard('file', 'f1', false);
  h.api.toggle('file:f1', file.btn);
  assert.equal(h.api.getOpen(), 'file:f1');
  assert.equal(file.btn.getAttribute('aria-expanded'), 'true');
  assert.ok(file.card.classList.contains('menu-open'));
  const fileMenu = file.wrap.querySelector('.trow-menu');
  assert.ok(fileMenu && fileMenu.innerHTML.includes('data-act="del-file"'));
  assert.ok(fileMenu.innerHTML.includes('data-act="cloud-up"'));

  h.api.toggle('file:f1', file.btn);
  assert.equal(h.api.getOpen(), null);
  assert.equal(file.btn.getAttribute('aria-expanded'), 'false');
  assert.equal(file.wrap.querySelector('.trow-menu'), null);
  assert.equal(file.card.classList.contains('menu-open'), false);

  h.api.toggle('file:f1', file.btn);
  const folder = h.makeCard('folder', 'd1', false);
  h.api.toggle('fold:d1', folder.btn);
  assert.equal(h.api.getOpen(), 'fold:d1');
  assert.equal(file.wrap.querySelector('.trow-menu'), null, 'old menu is closed when another opens');
  assert.ok(!file.card.classList.contains('menu-open'));
  const folderMenu = folder.wrap.querySelector('.trow-menu');
  assert.ok(folderMenu && folderMenu.innerHTML.includes('data-act="rescan"'));
  assert.ok(folderMenu.innerHTML.includes('data-act="del-folder"'));

  h.api.close();
  assert.equal(h.api.getOpen(), null);
  assert.equal(folder.wrap.querySelector('.trow-menu'), null);
  assert.equal(folder.btn.getAttribute('aria-expanded'), 'false');
});

/* ---------- Reminder button long-name containment ---------- */

test('Batch 2: Add a reminder button wraps very long unit names without overflow', () => {
  const rule = /\.btn\[data-act="remind-unit"\]\{[^}]*\}/.exec(indexSrc);
  assert.ok(rule, 'dedicated reminder-unit wrap rule should exist');
  assert.match(rule[0], /display:flex/);
  assert.match(rule[0], /width:100%/);
  assert.match(rule[0], /max-width:100%/);
  assert.match(rule[0], /min-width:0/);
  assert.match(rule[0], /height:auto/);
  assert.match(rule[0], /white-space:normal/);
  assert.match(rule[0], /overflow-wrap:anywhere/);
  assert.match(rule[0], /word-break:break-word/);
  assert.doesNotMatch(rule[0], /white-space:nowrap/);

  const baseBtn = /\.btn\{[^}]*\}/.exec(indexSrc);
  assert.ok(baseBtn);
  assert.match(baseBtn[0], /max-width:100%/);
  assert.match(baseBtn[0], /min-width:0/);
  assert.match(baseBtn[0], /white-space:normal/);
  assert.match(baseBtn[0], /overflow-wrap:anywhere/);

  const renderSheet = section(indexSrc, 'function renderSheet(){', 'const expandedTopics=new Set();');
  assert.match(renderSheet, /<button class="btn amber wide" data-act="remind-unit" data-id="\$\{u\.id\}">Add a reminder for \$\{esc\(u\.name\)\}<\/button>/);
  assert.match(indexSrc, /\.sheet-in\{max-width:820px;margin-inline:auto;display:grid;grid-template-columns:minmax\(0,1fr\)/);
});
