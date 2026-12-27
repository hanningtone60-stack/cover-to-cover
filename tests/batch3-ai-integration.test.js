'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
const indexSrc = read('www/index.html');
const voiceSrc = read('www/vendor/voice-input.js');
const aiAssistantSrc = read('www/vendor/ai-assistant.js');
const mainActivity = read('android/app/src/main/java/com/callifae/covertocover/MainActivity.java');
const safJava = read('android/app/src/main/java/com/callifae/covertocover/SafDiscoveryPlugin.java');
const manifest = read('android/app/src/main/AndroidManifest.xml');
const backendTs = read('supabase/functions/ai-study-assistant/index.ts');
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
const tick = () => new Promise((resolve) => setImmediate(resolve));

/* ---------- Shared DOM / VM helpers ---------- */

function makeClassList() {
  const set = new Set();
  return {
    add(...names) { names.forEach((n) => set.add(n)); },
    remove(...names) { names.forEach((n) => set.delete(n)); },
    toggle(name, force) {
      if (force === undefined) force = !set.has(name);
      if (force) set.add(name); else set.delete(name);
      return !!force;
    },
    contains(name) { return set.has(name); }
  };
}

function makeEl(id) {
  return {
    id,
    hidden: false,
    value: '',
    textContent: '',
    title: '',
    style: {},
    dataset: {},
    attrs: {},
    classList: makeClassList(),
    focused: false,
    selectionRange: null,
    offsetWidth: 0,
    offsetHeight: 0,
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k]; },
    focus() { this.focused = true; },
    setSelectionRange(a, b) { this.selectionRange = [a, b]; }
  };
}

/* ====================================================================== */
/* 1. Batch 3 asset / manifest / native bridge contracts                  */
/* ====================================================================== */

test('Batch 3: inline app compiles, voice module loads, and Android declares mic + document Open-with/share filters', () => {
  const scriptStart = indexSrc.lastIndexOf('<script>');
  const scriptEnd = indexSrc.lastIndexOf('</script>');
  assert.ok(scriptStart >= 0 && scriptEnd > scriptStart);
  assert.doesNotThrow(() => new vm.Script(indexSrc.slice(scriptStart + 8, scriptEnd), { filename: 'www/index-inline.js' }));
  assert.match(indexSrc, /<script src="vendor\/voice-input\.js"><\/script>/);
  assert.match(indexSrc, /<script src="vendor\/ai-assistant\.js"><\/script>/);
  assert.doesNotThrow(() => new vm.Script(voiceSrc, { filename: 'www/vendor/voice-input.js' }));

  // Android microphone permission for native SpeechRecognizer (runtime-requested by the plugin).
  assert.match(manifest, /<uses-permission android:name="android\.permission\.RECORD_AUDIO"\s*\/>/);
  assert.match(manifest, /<uses-feature android:name="android\.hardware\.microphone" android:required="false"\s*\/>/);
  assert.match(manifest, /<queries>[\s\S]*android\.speech\.RecognitionService[\s\S]*<\/queries>/);
  assert.match(safJava, /@CapacitorPlugin\(\s*name = "SafDiscovery",\s*permissions = \{\s*@Permission\(alias = "microphone", strings = \{ Manifest\.permission\.RECORD_AUDIO \}\)\s*\}\s*\)/);

  // Preserve existing custom-scheme / OAuth deep-link filters.
  const filters = manifest.match(/<intent-filter>[\s\S]*?<\/intent-filter>/g) || [];
  assert.ok(filters.some((f) => f.includes('android.intent.category.BROWSABLE') && f.includes('com.callifae.covertocover')), 'OAuth app scheme filter preserved');
  assert.ok(filters.some((f) => f.includes('android.intent.category.BROWSABLE') && f.includes('com.googleusercontent.apps.')), 'Google OAuth reverse-DNS filter preserved');
  assert.ok(filters.some((f) => f.includes('android.intent.category.BROWSABLE') && /android:scheme="covertocover"/.test(f)), 'legacy scheme filter preserved');

  // Open with: content/file VIEW filter without BROWSABLE, includes octet-stream + study types.
  const viewDoc = filters.find((f) => /android\.intent\.action\.VIEW/.test(f) && /android:scheme="content"/.test(f));
  assert.ok(viewDoc, 'document VIEW filter must exist');
  assert.ok(!viewDoc.includes('BROWSABLE'), 'document Open-with filter must not be browsable');
  assert.match(viewDoc, /android:scheme="file"/);
  for (const mime of ['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/epub+zip', 'text/plain', 'text/markdown', 'application/json', 'application/octet-stream']) {
    assert.ok(viewDoc.includes(`android:mimeType="${mime}"`), `VIEW filter missing ${mime}`);
  }

  const sendOne = filters.find((f) => /android\.intent\.action\.SEND"/.test(f));
  assert.ok(sendOne, 'ACTION_SEND share target must exist');
  assert.match(sendOne, /android:mimeType="application\/pdf"/);
  assert.match(sendOne, /android:mimeType="application\/octet-stream"/);
  assert.match(sendOne, /android:mimeType="image\/png"/);
  assert.ok(!sendOne.includes('BROWSABLE'));

  const sendMany = filters.find((f) => /android\.intent\.action\.SEND_MULTIPLE/.test(f));
  assert.ok(sendMany, 'ACTION_SEND_MULTIPLE share target must exist');
  assert.match(sendMany, /android:mimeType="application\/pdf"/);
  assert.match(sendMany, /android:mimeType="application\/octet-stream"/);
});

test('Batch 3: MainActivity captures Open-with/share intents safely into a deduplicated queue', () => {
  assert.match(mainActivity, /public void onCreate\(Bundle savedInstanceState\)[\s\S]*registerPlugin\(SafDiscoveryPlugin\.class\)/);
  assert.match(mainActivity, /restoredImportSig = savedInstanceState\.getString\(STATE_LAUNCH_IMPORT_SIG, ""\)/);
  assert.match(mainActivity, /creating = true;\s*super\.onCreate\(savedInstanceState\);\s*creating = false;/);
  assert.match(mainActivity, /public void onSaveInstanceState\(Bundle outState\)[\s\S]*outState\.putString\(STATE_LAUNCH_IMPORT_SIG/);

  const onNewIntent = section(mainActivity, 'protected void onNewIntent(Intent intent) {', 'public void onResume()');
  assert.match(onNewIntent, /super\.onNewIntent\(intent\);/);
  assert.match(onNewIntent, /setIntent\(intent\);/);
  assert.match(onNewIntent, /boolean duringCreate = creating;/);
  assert.match(onNewIntent, /if \(duringCreate && sig\.equals\(restoredImportSig\)\)/);
  assert.match(onNewIntent, /boolean queued = enqueuePendingImports\(found\);/);
  assert.match(onNewIntent, /if \(queued && !duringCreate\) \{\s*SafDiscoveryPlugin\.notifyPendingImportsAvailable\(\);/);

  assert.match(mainActivity, /public void onResume\(\)[\s\S]*if \(pendingImportCount\(\) > 0\) \{\s*SafDiscoveryPlugin\.notifyPendingImportsAvailable\(\);/);
  assert.match(mainActivity, /static List<PendingImport> drainPendingImports\(\) \{\s*synchronized \(PENDING_LOCK\)/);
  assert.match(mainActivity, /if \(PENDING_IMPORTS\.size\(\) >= MAX_PENDING_IMPORTS\) PENDING_IMPORTS\.removeFirst\(\)/);
  assert.match(mainActivity, /if \(queued\.uri\.equals\(item\.uri\)\)/);

  // Only real content/file URIs are captured; OAuth / deep-link / custom schemes are ignored.
  const uriGuard = section(mainActivity, 'private static boolean isImportableUri(Uri uri) {', 'private static List<PendingImport> extractImportItems');
  assert.match(uriGuard, /return \("content"\.equals\(scheme\) \|\| "file"\.equals\(scheme\)\)/);
  assert.doesNotMatch(uriGuard, /covertocover|googleusercontent|https?/);

  const extract = section(mainActivity, 'private static List<PendingImport> extractImportItems(Intent intent) {', 'private static void addImportUri');
  assert.match(extract, /if \(Intent\.ACTION_VIEW\.equals\(action\)\) \{\s*addImportUri\(out, seen, intent\.getData\(\), mimeHint\);\s*return out;/);
  assert.match(extract, /!Intent\.ACTION_SEND\.equals\(action\) && !Intent\.ACTION_SEND_MULTIPLE\.equals\(action\)/);
  assert.match(extract, /intent\.getParcelableExtra\(Intent\.EXTRA_STREAM\)/);
  assert.match(extract, /intent\.getParcelableArrayListExtra\(Intent\.EXTRA_STREAM\)/);
  assert.match(extract, /intent\.getClipData\(\)/);
  assert.match(extract, /clip\.getItemAt\(i\)/);
  assert.match(extract, /intent\.getData\(\), mimeHint\)/);
  // Text-only shares have no stream URI, so nothing is captured.
  assert.doesNotMatch(extract, /EXTRA_TEXT/);
});

test('Batch 3: SafDiscoveryPlugin streams pending imports with validation, storage checks, and safe reason mapping', () => {
  const getPending = section(safJava, 'public void getPendingImports(PluginCall call) {', 'private JSObject importPendingUri');
  assert.match(getPending, /final List<MainActivity\.PendingImport> first = MainActivity\.drainPendingImports\(\);/);
  assert.match(getPending, /new Thread\(\(\) -> \{/);
  assert.match(getPending, /batch = MainActivity\.drainPendingImports\(\);/);
  assert.ok(!getPending.includes('getActivity()'), 'pending imports must not require a resumed Activity');

  const importFn = section(safJava, 'private JSObject importPendingUri(ContentResolver cr, Uri uri, String hintMime) {', '/* ---------- Native Android SpeechRecognizer');
  assert.match(importFn, /if \(!"content"\.equals\(scheme\) && !"file"\.equals\(scheme\)\)/);
  assert.match(importFn, /OpenableColumns\.DISPLAY_NAME, OpenableColumns\.SIZE/);
  assert.match(importFn, /if \(ext\.isEmpty\(\) \|\| !isSupportedStudyFile\(name, mime\)\)/);
  assert.match(importFn, /item\.put\("rejected", true\);/);
  assert.match(importFn, /if \(reportedSize > MAX_BYTES\)/);
  assert.match(importFn, /item\.put\("tooLarge", true\);/);
  assert.match(importFn, /docsDir\.getUsableSpace\(\)/);
  assert.match(importFn, /usable < reportedSize \+ 4L \* 1024L \* 1024L/);
  assert.match(importFn, /item\.put\("reason", "insufficient_storage"\);/);
  assert.match(importFn, /CopyOutcome copied = streamCopyUriToFile\(cr, uri, dest\);/);
  assert.match(importFn, /item\.put\("sha256", copied\.sha256\);/);
  assert.match(importFn, /item\.put\("nativePath", "ctc-docs\/" \+ docId\);/);
  assert.match(importFn, /catch \(IllegalStateException tooBig\)[\s\S]*?item\.put\("tooLarge", true\);/);
  assert.match(importFn, /catch \(Exception err\)[\s\S]*?item\.put\("failed", true\);/);

  // Extension / MIME allow-list is strict and shared with pick/hash/copy paths.
  assert.match(safJava, /private static boolean isSupportedStudyFile\(String name, String mime\)/);
  const supported = section(safJava, 'private static boolean isSupportedStudyFile(String name, String mime) {', '    @PluginMethod');
  assert.match(supported, /if \(!STUDY_EXT\.contains\(ext\)\) return false;/);
  assert.match(supported, /if \(mime == null \|\| mime\.isEmpty\(\) \|\| "application\/octet-stream"\.equals\(mime\) \|\| "\*\/\*"\.equals\(mime\)\) return true;/);
  assert.match(supported, /if \(mime\.startsWith\("text\/"\)\) return true;/);
  assert.match(supported, /if \(mime\.startsWith\("image\/"\)\) return IMAGE_EXT\.contains\(ext\);/);
  assert.match(supported, /if \("application\/zip"\.equals\(mime\)\) return ZIP_BASED_EXT\.contains\(ext\);/);
  assert.match(supported, /return false;\s*\}\s*$/);

  // Java voice bridge has the native SpeechRecognizer + permission flow.
  assert.match(safJava, /public void getVoiceStatus\(PluginCall call\)[\s\S]*SpeechRecognizer\.isRecognitionAvailable\(getContext\(\)\)[\s\S]*getPermissionState\("microphone"\)/);
  assert.match(safJava, /public void startVoiceInput\(PluginCall call\)[\s\S]*requestPermissionForAlias\("microphone", call, "voicePermissionCallback"\)/);
  assert.match(safJava, /@PermissionCallback\s*private void voicePermissionCallback\(PluginCall call\)/);
  assert.match(safJava, /SpeechRecognizer createSpeechRecognizer|SpeechRecognizer\.createSpeechRecognizer\(activity\)/);
  assert.match(safJava, /EXTRA_LANGUAGE_MODEL, RecognizerIntent\.LANGUAGE_MODEL_FREE_FORM/);
  assert.match(safJava, /EXTRA_PARTIAL_RESULTS, true/);
  assert.match(safJava, /notifyListeners\("voicePartial", data, false\)/);
  assert.match(safJava, /notifyListeners\("voiceFinal", data, false\)/);
  assert.match(safJava, /notifyListeners\("voiceError", data, false\)/);
  assert.match(safJava, /ERROR_INSUFFICIENT_PERMISSIONS[\s\S]*?PERMISSION_DENIED/);
  assert.match(safJava, /public void stopVoiceInput\(PluginCall call\)[\s\S]*speechRecognizer\.stopListening\(\)/);
  assert.match(safJava, /public void cancelVoiceInput\(PluginCall call\)[\s\S]*cancelVoiceSession\(true\)/);
  assert.match(safJava, /private void destroyRecognizer\(\)[\s\S]*speechRecognizer\.destroy\(\)/);
});

/* ====================================================================== */
/* 2. Selected-text Ask AI (passage capture, metadata, follow-ups)        */
/* ====================================================================== */

const selectionBlock = section(indexSrc, 'const AI_SELECTION_MAX_CHARS=12000;', '/* ---------- AI voice input UI (native SpeechRecognizer + Web Speech fallback) ---------- */');

function makeSelectionHarness(overrides = {}) {
  const els = {};
  [
    '#sel-ai-pop', '#sel-ai-preview', '#viewer', '#ai-drawer', '#modal', '#sheet', '#ring',
    '#ai-scope', '#ai-custom-txt', '#ai-meta-wrap', '#ai-scope-row', '#ai-share-stat',
    '#ai-sel-passage', '#ai-input', '#ai-offline-note', '#ai-send-btn'
  ].forEach((id) => { els[id] = makeEl(id); });
  els['#viewer'].hidden = false;
  els['#ai-drawer'].hidden = true;
  els['#modal'].hidden = true;
  els['#sheet'].hidden = true;
  els['#ring'].hidden = true;
  els['#ai-scope'].value = 'selection';
  els['#sel-ai-pop'].offsetWidth = 240;
  els['#sel-ai-pop'].offsetHeight = 36;

  const S = { units: [{ id: 'u1', name: 'Unit 1 — Biology' }], topics: [{ id: 't1', name: 'Respiration', unit: 'u1' }], files: [] };
  const state = { selection: null };
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    isFinite,
    document: { documentElement: { clientWidth: 1024, clientHeight: 768 } },
    navigator: { onLine: true },
    $: (sel) => els[sel] || null,
    S,
    V: null,
    aiBusy: false,
    docView: null,
    pdfPageNum: 1,
    pdfTotalPages: 1,
    splitRuntime: { fileId: null, kind: '', page: 1, sheetIdx: 0 },
    splitPrefs: { open: false },
    unitOf: (id) => S.units.find((u) => u.id === id) || null,
    topicOf: (id) => S.topics.find((t) => t.id === id) || null,
    kindOf: (file, fallbackName) => {
      const nm = (file && file.name) || fallbackName || '';
      const e = (nm.split('.').pop() || '').toLowerCase();
      if (e === 'pdf') return 'pdf';
      if (['ppt', 'pptx'].includes(e)) return 'ppt';
      if (['doc', 'docx', 'rtf'].includes(e)) return 'doc';
      if (['xls', 'xlsx', 'csv'].includes(e)) return 'sheet';
      return 'text';
    },
    getSelection: () => state.selection,
    localStorage: { getItem: () => null, setItem: () => {} },
    ...overrides
  };
  vm.createContext(ctx);
  ctx.window = vm.runInContext('globalThis', ctx);
  vm.runInContext('var annMode="read";\n' + selectionBlock + `\nthis.__sel = {
    getAiLiveSelectionInfo, storeAiSelectedPassage, captureAiSelectedPassage, clearAiSelectedPassage,
    aiSelPassageMatchesCurrent, showSelAiPop, hideSelAiPop, refreshSelAiPopup, getAiSelectedText,
    refreshAiScopeUi, aiSelectionPreviewText,
    get passage(){ return aiSelPassage; }
  };`, ctx);
  return { ctx, els, S, state, api: ctx.__sel };
}

function makeSelection(text, closestMap, rect) {
  const element = {
    nodeType: 1,
    closest: (sel) => closestMap[sel] || null
  };
  const range = {
    startContainer: element,
    getBoundingClientRect: () => rect || { left: 100, top: 200, width: 120, height: 20, bottom: 220, right: 220 }
  };
  return { isCollapsed: false, rangeCount: 1, toString: () => text, getRangeAt: () => range };
}

test('Batch 3: selected-text Ask AI captures passage + metadata and keeps following up with it', async () => {
  // Markup + action contracts.
  assert.match(indexSrc, /<div class="sel-ai-pop" id="sel-ai-pop" hidden role="dialog" aria-label="Ask AI about selected text">/);
  assert.match(indexSrc, /<span id="sel-ai-preview">Selection<\/span>\s*<button type="button" data-act="sel-ask-ai">Ask AI about selection<\/button>/);
  assert.match(indexSrc, /<div class="ai-sel-passage" id="ai-sel-passage" hidden><\/div>/);
  assert.match(indexSrc, /<option value="selection">Selected text<\/option>/);
  assert.match(indexSrc, /\$\('#sel-ai-pop'\)&&\$\('#sel-ai-pop'\)\.addEventListener\('mousedown',e=>e\.preventDefault\(\)\)/);
  assert.match(indexSrc, /document\.addEventListener\('selectionchange',scheduleSelAiPopupCheck\)/);
  assert.match(indexSrc, /document\.addEventListener\('touchend',scheduleSelAiPopupCheck,\{passive:true\}\)/);
  assert.match(indexSrc, /document\.addEventListener\('pointerup',e=>\{if\(e\.pointerType!=='mouse'\)scheduleSelAiPopupCheck\(\)\}\)/);
  assert.ok(indexSrc.includes("'ai-voice-toggle':async()=>{if(aiVoice&&aiVoice.active)stopAiVoice();else await startAiVoice()}"));
  assert.ok(indexSrc.includes("'ai-voice-stop':()=>stopAiVoice()"));
  assert.ok(indexSrc.includes("'ai-voice-cancel':()=>cancelAiVoice()"));

  const selAction = section(indexSrc, "'sel-ask-ai':()=>{", "'ai-hist-toggle'");
  assert.match(selAction, /const live=getAiLiveSelectionInfo\(\);/);
  assert.match(selAction, /const info=\(live&&live\.text\)\?live:\(selAiPopInfo&&selAiPopInfo\.text\?selAiPopInfo:null\);/);
  assert.match(selAction, /storeAiSelectedPassage\(info\);/);
  assert.match(selAction, /hideSelAiPop\(\);/);
  assert.match(selAction, /toggleAiDrawer\(true,\{scope:'selection'\}\);/);
  assert.match(indexSrc, /function cleanupActiveViewerSession\(\)\{[\s\S]*?clearAiSelectedPassage\('main'\);[\s\S]*?toggleAiDrawer\(false\);/);
  assert.match(indexSrc, /function resetSplitRuntime\(\)\{[\s\S]*?hideSelAiPop\(\);\s*clearAiSelectedPassage\('split'\);/);

  // Backend contract: existing function already consumes context.sharedText + metadata (no deploy needed).
  assert.match(backendTs, /const sharedText = typeof ctx\.sharedText === 'string' \? ctx\.sharedText\.trim\(\)\.slice\(0, 14000\) : '';/);
  assert.match(backendTs, /ctx\.unitName[\s\S]*?ctx\.topicName[\s\S]*?ctx\.docTitle[\s\S]*?ctx\.docFormat[\s\S]*?ctx\.pageLabel/);
  assert.match(backendTs, /const context = body\.context && typeof body\.context === 'object'/);

  // Live selection extraction for a PDF in the main viewer.
  const h = makeSelectionHarness();
  const longText = 'A'.repeat(9000) + ' ' + 'cell respiration '.repeat(500);
  const mainPage = { dataset: { page: '4' } };
  const mainPane = { id: 'v-body' };
  const vRec = { id: 'f1', name: 'Biology Notes.pdf', unit: 'u1', topicId: 't1' };
  h.ctx.V = { rec: vRec, kind: 'pdf' };
  h.ctx.pdfPageNum = 4;
  h.ctx.pdfTotalPages = 10;
  h.state.selection = makeSelection('  Oxidative   phosphorylation  occurs in the inner mitochondrial membrane.  ', { '.pdf-page-wrap': mainPage, '#v-body': mainPane });

  const live = h.api.getAiLiveSelectionInfo();
  assert.ok(live, 'must detect live selection inside viewer');
  assert.equal(live.text, 'Oxidative   phosphorylation  occurs in the inner mitochondrial membrane.');
  assert.equal(live.pane, 'main');
  assert.equal(live.fileId, 'f1');
  assert.equal(live.docName, 'Biology Notes.pdf');
  assert.equal(live.kind, 'pdf');
  assert.equal(live.pageLabel, 'Page 4 of 10');
  assert.equal(live.unitId, 'u1');
  assert.equal(live.unitName, 'Unit 1 — Biology');
  assert.equal(live.topicId, 't1');
  assert.equal(live.topicName, 'Respiration');

  // Selections longer than 12k chars are clamped before storing.
  h.state.selection = makeSelection(longText, { '.pdf-page-wrap': mainPage, '#v-body': mainPane });
  const storedBig = h.api.storeAiSelectedPassage(h.api.getAiLiveSelectionInfo());
  assert.equal(storedBig.text.length, 12000);
  assert.equal(h.api.getAiLiveSelectionInfo().text.length, 12000);

  // Split pane selection carries split-pane file info and slide label.
  h.ctx.S.files.push({ id: 'f2', name: 'Deck.pptx', unit: 'u1', topicId: 't1' });
  h.ctx.splitPrefs.open = true;
  h.ctx.splitRuntime = { fileId: 'f2', kind: 'ppt', page: 3, sheetIdx: 0 };
  const splitHost = { id: 'split-doc-body' };
  const splitSlide = { dataset: { slide: '3' } };
  h.state.selection = makeSelection('ATP synthase rotates', { '#split-doc-body': splitHost, '[data-slide]': splitSlide });
  const splitLive = h.api.getAiLiveSelectionInfo();
  assert.equal(splitLive.pane, 'split');
  assert.equal(splitLive.fileId, 'f2');
  assert.equal(splitLive.docName, 'Deck.pptx');
  assert.equal(splitLive.kind, 'ppt');
  assert.equal(splitLive.pageLabel, 'Slide 3');

  // Popup refresh + hide paths.
  h.ctx.V = { rec: vRec, kind: 'pdf' };
  h.ctx.splitPrefs.open = false;
  h.ctx.annMode = 'read';
  h.state.selection = makeSelection('Krebs cycle overview', { '.pdf-page-wrap': mainPage, '#v-body': mainPane });
  h.ctx.S.files = [vRec];
  h.api.storeAiSelectedPassage(h.api.getAiLiveSelectionInfo());
  h.api.refreshSelAiPopup();
  assert.equal(h.els['#sel-ai-pop'].hidden, false);
  assert.equal(h.els['#sel-ai-pop'].dataset.pane, 'main');
  assert.match(h.els['#sel-ai-preview'].textContent, /^“Krebs cycle overview”$/);
  h.els['#modal'].hidden = false;
  h.api.refreshSelAiPopup();
  assert.equal(h.els['#sel-ai-pop'].hidden, true, 'popup hides while a modal is open');
  h.els['#modal'].hidden = true;
  h.ctx.annMode = 'annotate';
  h.api.refreshSelAiPopup();
  assert.equal(h.els['#sel-ai-pop'].hidden, true, 'PDF popup hides while annotating');
  h.ctx.annMode = 'read';
  h.state.selection = { isCollapsed: true, rangeCount: 0, toString: () => '' };
  h.api.refreshSelAiPopup();
  assert.equal(h.els['#sel-ai-pop'].hidden, true);

  // Selection -> stored passage lifetime + current-document matching.
  assert.equal(h.api.aiSelPassageMatchesCurrent(), true);
  assert.equal(h.api.getAiSelectedText(), 'Krebs cycle overview');
  h.ctx.V = { rec: { id: 'other', name: 'Other.pdf', unit: 'u1', topicId: null }, kind: 'pdf' };
  assert.equal(h.api.aiSelPassageMatchesCurrent(), false);
  assert.equal(h.api.getAiSelectedText(), '', 'stale passage must not be sent for a different document');
  h.api.clearAiSelectedPassage('split');
  assert.ok(h.api.passage, 'clearing split pane must not drop a main-pane passage');
  h.ctx.V = { rec: vRec, kind: 'pdf' };

  // AI drawer context UI shows the stored passage + metadata and selected-text placeholder.
  h.els['#ai-scope'].value = 'selection';
  await h.api.refreshAiScopeUi();
  assert.equal(h.els['#ai-sel-passage'].hidden, false);
  assert.match(h.els['#ai-sel-passage'].textContent, /^Biology Notes\.pdf · Page 4 of 10: “Krebs cycle overview”$/);
  assert.equal(h.els['#ai-share-stat'].textContent, '20 chars ready');
  assert.equal(h.els['#ai-input'].placeholder, 'Ask about the selected passage, or tap a quick action…');
  await h.api.refreshAiScopeUi();
  h.api.clearAiSelectedPassage('main');
  await h.api.refreshAiScopeUi();
  assert.equal(h.els['#ai-sel-passage'].hidden, true);
  assert.equal(h.els['#ai-share-stat'].textContent, 'No text selected');

  // Drawer open captures live selection and chooses selection scope; closing cleans voice UI.
  const drawerCalls = { hidePop: 0, refreshVoice: 0, refreshScope: 0, closeVoice: 0, stored: [] };
  const drawerEls = {
    '#ai-drawer': makeEl('ai-drawer'),
    '#viewer': makeEl('viewer'),
    '#v-ai-btn': makeEl('v-ai-btn'),
    '#ai-hist-panel': makeEl('ai-hist-panel'),
    '#ai-scope': makeEl('ai-scope'),
    '#ai-input': makeEl('ai-input')
  };
  drawerEls['#ai-drawer'].hidden = true;
  drawerEls['#ai-scope'].value = 'none';
  const drawerCtx = {
    console,
    setTimeout: (fn) => { drawerCalls.focusScheduled = true; return 1; },
    clearTimeout: () => {},
    $: (sel) => drawerEls[sel] || null,
    V: { rec: vRec, kind: 'pdf' },
    window: null,
    CtcAiAssistant: null,
    aiActiveConvId: null,
    aiErr: '',
    aiHistOpen: true,
    aiZoom: 1,
    get liveSel() { return drawerCalls.liveSel; },
    hideSelAiPop: () => { drawerCalls.hidePop++; },
    setAiZoom: () => {},
    updateAiHomeDockVisibility: () => {},
    updateAiViewportHeight: () => {},
    refreshAiVoiceCapabilityUi: () => { drawerCalls.refreshVoice++; },
    refreshAiScopeUi: () => { drawerCalls.refreshScope++; },
    renderAiMessages: () => {},
    autoResizeAiInput: () => {},
    closeAiVoiceUi: () => { drawerCalls.closeVoice++; },
    getAiLiveSelectionInfo: () => drawerCalls.liveSel,
    storeAiSelectedPassage: (info) => { drawerCalls.stored.push(info); return info; },
    getAiSelectedText: () => 'Krebs cycle overview'
  };
  const drawerBlock = section(indexSrc, 'function toggleAiDrawer(open,opts){', 'function openAiTutor(opts){');
  vm.createContext(drawerCtx);
  drawerCtx.window = vm.runInContext('globalThis', drawerCtx);
  vm.runInContext(drawerBlock, drawerCtx);
  drawerCalls.liveSel = { text: 'Krebs cycle overview', pane: 'main', fileId: 'f1', docName: 'Biology Notes.pdf', kind: 'pdf', pageLabel: 'Page 4 of 10', unitName: 'Unit 1 — Biology', topicName: 'Respiration' };
  drawerCtx.toggleAiDrawer(true);
  assert.equal(drawerEls['#ai-drawer'].hidden, false);
  assert.equal(drawerEls['#viewer'].classList.contains('ai-open'), true);
  assert.equal(drawerEls['#v-ai-btn'].getAttribute('aria-expanded'), 'true');
  assert.equal(drawerEls['#ai-scope'].value, 'selection');
  assert.equal(drawerCalls.stored.length, 1);
  assert.equal(drawerCalls.hidePop, 1);
  assert.equal(drawerCalls.refreshVoice, 1);
  assert.equal(drawerCalls.refreshScope, 1);
  drawerCtx.toggleAiDrawer(false);
  assert.equal(drawerEls['#ai-drawer'].hidden, true);
  assert.equal(drawerCalls.closeVoice, 1);

  // Follow-up chat: context (passage + unit/topic/doc metadata) is sent on the first AND later turns.
  const storage = new Map();
  const sentPayloads = [];
  const assistantCtx = {
    console,
    crypto: undefined,
    Date,
    Math,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    CtcSync: {
      async invokeAiAssistant(payload) {
        sentPayloads.push(payload);
        return { reply: `Answer ${sentPayloads.length}`, provider: 'test' };
      }
    }
  };
  assistantCtx.window = assistantCtx;
  vm.createContext(assistantCtx);
  vm.runInContext(aiAssistantSrc, assistantCtx);
  const Assistant = assistantCtx.CtcAiAssistant;

  const followUpContext = {
    unitName: 'Unit 1 — Biology',
    topicName: 'Respiration',
    docTitle: 'Biology Notes.pdf',
    docFormat: 'pdf',
    pageLabel: 'Page 4 of 10',
    sharedText: 'Krebs cycle overview'
  };
  const first = await Assistant.sendMessage({ fileId: 'f1', docName: 'Biology Notes.pdf', unitId: 'u1', mode: 'chat', prompt: 'What does this passage mean?', context: followUpContext });
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].context.sharedText, 'Krebs cycle overview');
  assert.equal(sentPayloads[0].context.pageLabel, 'Page 4 of 10');
  assert.equal(sentPayloads[0].context.unitName, 'Unit 1 — Biology');
  assert.equal(sentPayloads[0].messages.at(-1).content, 'What does this passage mean?');

  await Assistant.sendMessage({ convId: first.conv.id, fileId: 'f1', docName: 'Biology Notes.pdf', unitId: 'u1', mode: 'chat', prompt: 'Give me an example.', context: followUpContext });
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[1].context.sharedText, 'Krebs cycle overview', 'follow-up keeps the same stored passage context');
  assert.equal(sentPayloads[1].context.pageLabel, 'Page 4 of 10');
  assert.ok(sentPayloads[1].messages.length >= 3, 'follow-up includes prior conversation turns');
  assert.equal(sentPayloads[1].messages.at(-1).content, 'Give me an example.');
  assert.equal(sentPayloads[1].messages.some((m) => m.content === 'Answer 1'), true);
  assert.equal(first.conv.messages.at(-1).content, 'Answer 1');
});

test('Batch 3: submitAiPrompt builds selection context from stored passage and metadata', async () => {
  const els = {
    '#ai-input': makeEl('ai-input'),
    '#ai-scope': makeEl('ai-scope'),
    '#ai-share-meta': makeEl('ai-share-meta')
  };
  els['#ai-input'].value = 'Why does this step release energy?';
  els['#ai-scope'].value = 'selection';
  els['#ai-share-meta'].checked = true;
  const sent = [];
  const calls = { voiceSendCleanup: 0, render: 0, refresh: 0 };
  const ctx = {
    console,
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    navigator: { onLine: true },
    $: (sel) => els[sel] || null,
    V: { rec: { id: 'f1', name: 'Biology Notes.pdf', unit: 'u1', topicId: 't1' }, kind: 'pdf' },
    docView: null,
    pdfPageNum: 4,
    pdfTotalPages: 10,
    aiBusy: false,
    aiErr: '',
    aiInFlightCtrl: null,
    aiHistOpen: false,
    aiSelPassage: {
      text: 'Oxidative phosphorylation occurs in the inner mitochondrial membrane.',
      pane: 'main', fileId: 'f1', docName: 'Biology Notes.pdf', kind: 'pdf', pageLabel: 'Page 4 of 10',
      unitName: 'Unit 1 — Biology', topicName: 'Respiration', unitId: 'u1', topicId: 't1'
    },
    aiSelPassageMatchesCurrent: () => true,
    stopAiVoiceForSend: () => { calls.voiceSendCleanup++; },
    toast: () => {},
    renderAiMessages: () => { calls.render++; },
    refreshAiScopeUi: () => { calls.refresh++; },
    renderAiHistoryPanel: () => {},
    autoResizeAiInput: () => {},
    ensureActiveAiConv: () => ({ id: 'conv-1' }),
    resolveAiSharedText: async () => 'Oxidative phosphorylation occurs in the inner mitochondrial membrane.',
    unitOf: () => ({ id: 'u1', name: 'Unit 1 — Biology' }),
    topicOf: () => ({ id: 't1', name: 'Respiration' }),
    CtcAiAssistant: {
      async sendMessage(opts) { sent.push(opts); }
    }
  };
  vm.createContext(ctx);
  ctx.window = vm.runInContext('globalThis', ctx);
  const submitBlock = section(indexSrc, "async function submitAiPrompt(customPrompt,mode='chat'){", 'if(window.visualViewport)window.visualViewport.addEventListener');
  vm.runInContext(submitBlock, ctx);

  // Custom (quick-action) prompt keeps whatever is typed in the input.
  await ctx.submitAiPrompt('Explain this step', 'explain');
  assert.equal(sent.length, 1);
  assert.equal(calls.voiceSendCleanup, 1, 'sending must finish/cancel active voice input');
  assert.equal(sent[0].prompt, 'Explain this step');
  assert.equal(sent[0].mode, 'explain');
  assert.equal(sent[0].convId, 'conv-1');
  assert.equal(sent[0].fileId, 'f1');
  assert.equal(sent[0].unitId, 'u1');
  assert.equal(sent[0].context.sharedText, 'Oxidative phosphorylation occurs in the inner mitochondrial membrane.');
  assert.equal(sent[0].context.unitName, 'Unit 1 — Biology');
  assert.equal(sent[0].context.topicName, 'Respiration');
  assert.equal(sent[0].context.docTitle, 'Biology Notes.pdf');
  assert.equal(sent[0].context.docFormat, 'pdf');
  assert.equal(sent[0].context.pageLabel, 'Page 4 of 10');

  // Typed prompt is read from the input and cleared after send.
  await ctx.submitAiPrompt();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].prompt, 'Why does this step release energy?');
  assert.equal(sent[1].mode, 'chat');
  assert.equal(els['#ai-input'].value, '');
  assert.equal(sent[1].context.sharedText, 'Oxidative phosphorylation occurs in the inner mitochondrial membrane.');

  // When metadata sharing is unchecked, passage is still sent but identifying metadata is omitted.
  els['#ai-share-meta'].checked = false;
  els['#ai-input'].value = 'Follow-up question';
  await ctx.submitAiPrompt();
  assert.equal(sent[2].context.sharedText, 'Oxidative phosphorylation occurs in the inner mitochondrial membrane.');
  assert.equal(sent[2].context.unitName, '');
  assert.equal(sent[2].context.topicName, '');
  assert.equal(sent[2].context.docTitle, '');
  assert.equal(sent[2].context.pageLabel, '');
  assert.equal(sent[2].context.docFormat, 'pdf', 'format stays harmless even without metadata');
});

/* ====================================================================== */
/* 3. Native + Web Speech voice controller                                */
/* ====================================================================== */

function loadVoiceModule(extra = {}) {
  const ctx = { console, navigator: { language: 'en-US' }, ...extra };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(voiceSrc, ctx, { filename: 'www/vendor/voice-input.js' });
  return { ctx, api: ctx.CtcVoiceInput };
}

function makeNativePlugin() {
  const listeners = new Map();
  const events = [];
  let removeCount = 0;
  const handles = [];
  const calls = { start: [], stop: 0, cancel: 0 };
  let startImpl = async () => ({ ok: true, listening: true });
  const plugin = {
    addListener(name, fn) {
      events.push('add:' + name);
      if (!listeners.has(name)) listeners.set(name, []);
      const rec = { name, fn, removed: false };
      listeners.get(name).push(rec);
      const handle = Promise.resolve({
        remove() { if (!rec.removed) { rec.removed = true; removeCount++; } }
      });
      handles.push(handle);
      return handle;
    },
    startVoiceInput(opts) {
      events.push('start');
      calls.start.push(opts);
      return startImpl(opts);
    },
    async stopVoiceInput() { calls.stop++; return { ok: true, stopping: true }; },
    async cancelVoiceInput() { calls.cancel++; return { ok: true, cancelled: true }; }
  };
  return {
    plugin, events, calls,
    setStart(fn) { startImpl = fn; },
    emit(name, payload) {
      for (const rec of (listeners.get(name) || [])) if (!rec.removed) rec.fn(payload);
    },
    activeListenerCount() {
      let n = 0;
      for (const arr of listeners.values()) for (const rec of arr) if (!rec.removed) n++;
      return n;
    },
    removedCount: () => removeCount
  };
}

test('Batch 3: native voice controller waits for listeners, streams partials, handles final/stop/error/cancel/permission', async () => {
  const native = makeNativePlugin();
  const { api } = loadVoiceModule({
    Capacitor: { isNativePlatform: () => true, Plugins: { SafDiscovery: native.plugin } }
  });
  const cap = api.getCapability();
  assert.equal(cap.available, true);
  assert.equal(cap.backend, 'android-native');

  // Happy path: listeners registered before start; partial + final events flow through; stop + final resolves.
  const ctrl = api.createSessionController();
  const log = [];
  const started = ctrl.start({
    onState: (s) => log.push(['state', s]),
    onPartial: (t) => log.push(['partial', t]),
    onTranscript: (t, f) => log.push(['transcript', t, f]),
    onError: (m, c) => log.push(['error', m, c])
  });
  assert.equal(ctrl.isListening(), true);
  await tick();
  assert.equal(native.calls.start.length, 1);
  assert.equal(native.calls.start[0].lang, 'en-US');
  const addEvents = native.events.filter((e) => e.startsWith('add:'));
  assert.equal(addEvents.length, 4, 'native path must register all 4 event listeners');
  for (const name of ['voiceState', 'voicePartial', 'voiceFinal', 'voiceError']) {
    assert.ok(native.events.includes('add:' + name), `missing listener ${name}`);
  }
  before(native.events, 'add:voiceState', 'start', 'listeners must be registered before startVoiceInput');
  before(native.events, 'add:voiceError', 'start', 'listeners must be registered before startVoiceInput');
  assert.equal(log[0][0], 'state');
  assert.equal(log[0][1], 'requesting');
  assert.equal(log.at(-1)[1], 'listening');

  native.emit('voiceState', { state: 'listening' });
  native.emit('voicePartial', { text: 'the krebs' });
  native.emit('voiceState', { state: 'processing' });
  native.emit('voicePartial', { text: 'the krebs cycle' });
  native.emit('voicePartial', { text: '   ' }); // blank partials ignored
  assert.ok(log.some((l) => l[0] === 'partial' && l[1] === 'the krebs cycle'));
  assert.ok(log.some((l) => l[0] === 'transcript' && l[1] === 'the krebs cycle' && l[2] === false));
  assert.ok(log.some((l) => l[0] === 'state' && l[1] === 'processing'));

  ctrl.stop();
  assert.equal(native.calls.stop, 1);
  native.emit('voiceFinal', { text: 'the Krebs cycle produces NADH' });
  const result = await started;
  assert.equal(result.ok, true);
  assert.equal(result.text, 'the Krebs cycle produces NADH');
  assert.equal(result.backend, 'android-native');
  assert.ok(log.some((l) => l[0] === 'transcript' && l[1] === 'the Krebs cycle produces NADH' && l[2] === true));
  assert.equal(ctrl.isListening(), false);
  await tick();
  assert.equal(native.activeListenerCount(), 0, 'native listeners must be removed when the session ends');
  assert.equal(native.removedCount(), 4);

  // Empty final transcript must surface NO_SPEECH instead of leaving the UI stuck "listening".
  const ctrlEmpty = api.createSessionController();
  const emptyLog = [];
  const startedEmpty = ctrlEmpty.start({
    onState: (s) => emptyLog.push(['state', s]),
    onPartial: () => {},
    onTranscript: () => { emptyLog.push(['transcript']); },
    onError: (m, c) => emptyLog.push(['error', m, c])
  });
  await tick();
  native.emit('voiceFinal', { text: '   ' });
  const emptyResult = await startedEmpty;
  assert.equal(emptyResult.ok, false);
  assert.equal(emptyResult.code, 'NO_SPEECH');
  assert.ok(emptyLog.some((l) => l[0] === 'error' && l[2] === 'NO_SPEECH' && /No speech detected/.test(l[1])));
  assert.ok(!emptyLog.some((l) => l[0] === 'transcript'), 'blank final must not be inserted');
  assert.equal(ctrlEmpty.isListening(), false);

  // voiceError event (network) -> onError + finish, listeners cleaned up.
  const ctrlErr = api.createSessionController();
  const errLog = [];
  const startedErr = ctrlErr.start({
    onState: () => {},
    onPartial: () => {},
    onTranscript: () => {},
    onError: (m, c) => errLog.push([m, c])
  });
  await tick();
  native.emit('voiceError', { code: 'NETWORK', message: 'Speech recognition needs a network connection or on-device language pack.' });
  const errResult = await startedErr;
  assert.equal(errResult.ok, false);
  assert.equal(errResult.code, 'NETWORK');
  assert.equal(errLog.length, 1);
  assert.equal(errLog[0][1], 'NETWORK');
  assert.match(errLog[0][0], /network connection or on-device language pack/);
  await tick();
  assert.equal(native.activeListenerCount(), 0);

  // Permission rejection -> clear PERMISSION_DENIED message + normalized code.
  native.setStart(async () => {
    const err = new Error('Microphone permission denied.');
    err.code = 'PERMISSION_DENIED';
    throw err;
  });
  const ctrlPerm = api.createSessionController();
  const permLog = [];
  const permResult = await ctrlPerm.start({
    onState: () => {}, onPartial: () => {}, onTranscript: () => {},
    onError: (m, c) => permLog.push([m, c])
  });
  assert.equal(permResult.ok, false);
  assert.equal(permResult.code, 'PERMISSION_DENIED');
  assert.equal(permLog.length, 1);
  assert.equal(permLog[0][1], 'PERMISSION_DENIED');
  assert.match(permLog[0][0], /Microphone permission denied\. Enable Microphone access in Android Settings/);
  assert.equal(ctrlPerm.isListening(), false);
  await tick();
  assert.equal(native.activeListenerCount(), 0);

  // Rejection without a code but with "permission" wording is still mapped to PERMISSION_DENIED.
  native.setStart(async () => { throw new Error('permission missing'); });
  const permResult2 = await api.createSessionController().start({ onError: () => {} });
  assert.equal(permResult2.code, 'PERMISSION_DENIED');

  // {ok:false} result (e.g. recognizer unavailable) surfaces message + code.
  native.setStart(async () => ({ ok: false, code: 'UNAVAILABLE', error: 'Speech recognition is not available on this device.' }));
  const unavailLog = [];
  const unavail = await api.createSessionController().start({ onError: (m, c) => unavailLog.push([m, c]) });
  assert.equal(unavail.ok, false);
  assert.equal(unavail.code, 'UNAVAILABLE');
  assert.match(unavailLog[0][0], /not available on this device/);

  // Cancelling while start is still pending cleans up and reports CANCELLED.
  let resolveStart;
  native.setStart(() => new Promise((res) => { resolveStart = res; }));
  const ctrlCancel = api.createSessionController();
  const cancelLog = [];
  const cancelPromise = ctrlCancel.start({ onState: (s) => cancelLog.push(s), onError: () => { cancelLog.push('error'); } });
  await tick();
  const cancelBefore = native.calls.cancel;
  ctrlCancel.cancel();
  assert.equal(native.calls.cancel, cancelBefore + 1);
  const cancelResult = await cancelPromise;
  assert.equal(cancelResult.ok, false);
  assert.equal(cancelResult.code, 'CANCELLED');
  assert.equal(cancelResult.cancelled, true);
  assert.equal(cancelLog.at(-1), 'idle');
  assert.equal(ctrlCancel.isListening(), false);
  await tick();
  assert.equal(native.activeListenerCount(), 0, 'cancel removes listeners even while start is pending');
  resolveStart({ ok: true, listening: true });
  await tick();
  assert.ok(!cancelLog.includes('error'), 'late start resolution after cancel must not raise errors');
});

function makeFakeSpeech() {
  const instances = [];
  class FakeSpeechRecognition {
    constructor() {
      this.lang = '';
      this.interimResults = false;
      this.continuous = true;
      this.maxAlternatives = 0;
      this.started = false;
      this.stopped = false;
      this.aborted = false;
      instances.push(this);
    }
    start() { this.started = true; }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; }
  }
  return { FakeSpeechRecognition, instances };
}
function speechEvent(items, resultIndex = 0) {
  const results = items.map(([transcript, isFinal]) => {
    const r = [{ transcript, confidence: 0.9 }];
    r.isFinal = isFinal;
    return r;
  });
  return { resultIndex, results };
}

test('Batch 3: Web Speech fallback reports interim/final transcripts, clear errors, cancel and unsupported states', async () => {
  const speech = makeFakeSpeech();
  const { api } = loadVoiceModule({ SpeechRecognition: speech.FakeSpeechRecognition });
  const cap = api.getCapability();
  assert.equal(cap.available, true);
  assert.equal(cap.backend, 'web-speech');

  const ctrl = api.createSessionController();
  const log = [];
  const started = ctrl.start({
    onState: (s) => log.push(['state', s]),
    onPartial: (t) => log.push(['partial', t]),
    onTranscript: (t, f) => log.push(['transcript', t, f]),
    onError: (m, c) => log.push(['error', m, c])
  });
  assert.equal(ctrl.isListening(), true);
  assert.equal(speech.instances.length, 1);
  const rec = speech.instances[0];
  assert.equal(rec.started, true);
  assert.equal(rec.lang, 'en-US');
  assert.equal(rec.interimResults, true);
  assert.equal(rec.continuous, false);
  assert.equal(rec.maxAlternatives, 1);
  assert.equal((await started).backend, 'web-speech');
  assert.ok(log.some((l) => l[0] === 'state' && l[1] === 'listening'));

  rec.onresult(speechEvent([['mitochondria', false]]));
  assert.ok(log.some((l) => l[0] === 'partial' && l[1] === 'mitochondria'));
  assert.ok(log.some((l) => l[0] === 'transcript' && l[1] === 'mitochondria' && l[2] === false));

  rec.onresult(speechEvent([['mitochondria are', true]]));
  assert.ok(log.some((l) => l[0] === 'partial' && l[1] === 'mitochondria are'));
  rec.onresult(speechEvent([['the powerhouse', false]]));
  assert.ok(log.some((l) => l[0] === 'partial' && l[1] === 'mitochondria are the powerhouse'));
  rec.onend();
  assert.ok(log.some((l) => l[0] === 'state' && l[1] === 'idle'));
  assert.ok(log.some((l) => l[0] === 'transcript' && l[1] === 'mitochondria are the powerhouse' && l[2] === true));
  assert.equal(ctrl.isListening(), false);

  // Silently ending with no speech surfaces a helpful NO_SPEECH error.
  const emptyCtrl = api.createSessionController();
  const emptyLog = [];
  await emptyCtrl.start({
    onState: () => {}, onPartial: () => {}, onTranscript: () => {},
    onError: (m, c) => emptyLog.push([m, c])
  });
  const emptyRec = speech.instances.at(-1);
  emptyRec.onend();
  assert.equal(emptyLog.length, 1);
  assert.equal(emptyLog[0][1], 'NO_SPEECH');
  assert.match(emptyLog[0][0], /No speech detected/);

  // Permission / service errors are mapped to clear messages and constants; no late transcript.
  for (const [code, expectedMsg, expectedCode] of [
    ['not-allowed', /Microphone permission denied or blocked/, 'PERMISSION_DENIED'],
    ['service-not-allowed', /Microphone permission denied or blocked/, 'PERMISSION_DENIED'],
    ['no-speech', /No speech detected/, 'NO-SPEECH'],
    ['network', /requires a network connection on this browser/, 'NETWORK'],
    ['audio-capture', /No microphone was found/, 'AUDIO-CAPTURE'],
    ['aborted', /interrupted/, 'ABORTED'],
    ['bad-thing', /Voice input error \(bad-thing\)/, 'BAD-THING']
  ]) {
    const c = api.createSessionController();
    const errs = [];
    const finals = [];
    await c.start({
      onState: () => {}, onPartial: () => {}, onTranscript: (t, f) => finals.push([t, f]),
      onError: (m, cd) => errs.push([m, cd])
    });
    const r = speech.instances.at(-1);
    r.onerror({ error: code });
    assert.equal(errs.length, 1, `error event ${code} should emit one error`);
    assert.match(errs[0][0], expectedMsg);
    assert.equal(errs[0][1], expectedCode);
    r.onend();
    assert.equal(finals.length, 0, `no transcript should be emitted after ${code}`);
    assert.equal(c.isListening(), false);
  }

  // Manual Stop calls rec.stop(); the final result still arrives through onend.
  const stopCtrl = api.createSessionController();
  const stopLog = [];
  await stopCtrl.start({
    onState: () => {}, onPartial: () => {},
    onTranscript: (t, f) => stopLog.push([t, f]),
    onError: (m) => stopLog.push(['error', m])
  });
  const stopRec = speech.instances.at(-1);
  stopRec.onresult(speechEvent([['final from stop', false]]));
  stopCtrl.stop();
  assert.equal(stopRec.stopped, true);
  stopRec.onend();
  assert.ok(stopLog.some((l) => l[0] === 'final from stop' && l[1] === true));

  // Cancel aborts the recognizer and suppresses the late onend transcript.
  const cancelCtrl = api.createSessionController();
  const cancelLog = [];
  await cancelCtrl.start({
    onState: () => {}, onPartial: () => {},
    onTranscript: (t, f) => cancelLog.push([t, f]),
    onError: (m) => cancelLog.push(['error', m])
  });
  const cancelRec = speech.instances.at(-1);
  cancelCtrl.cancel();
  cancelLog.length = 0;
  assert.equal(cancelRec.aborted, true);
  cancelRec.onerror({ error: 'aborted' });
  cancelRec.onend();
  assert.equal(cancelLog.length, 0, 'cancelled Web Speech session must not emit further transcripts or errors');
  assert.equal(cancelCtrl.isListening(), false);

  // Starting while already listening stops the current session instead of stacking two recognizers.
  const toggleCtrl = api.createSessionController();
  await toggleCtrl.start({ onState: () => {}, onPartial: () => {}, onTranscript: () => {}, onError: () => {} });
  const countBefore = speech.instances.length;
  const again = await toggleCtrl.start({ onError: () => {} });
  assert.equal(again.stopped, true);
  assert.equal(speech.instances.length, countBefore, 'no second recognizer may be created while one is active');
  assert.equal(speech.instances.at(-1).stopped, true);
  speech.instances.at(-1).onend();
  assert.equal(toggleCtrl.isListening(), false);

  // Unsupported browser/WebView: capability reports unavailable + reason; start emits UNAVAILABLE without throwing.
  const unsupported = loadVoiceModule({}).api;
  const noneCap = unsupported.getCapability();
  assert.equal(noneCap.available, false);
  assert.equal(noneCap.backend, 'none');
  assert.match(noneCap.reason, /Speech recognition is not supported on this device or browser/);
  const unsupportedLog = [];
  const unsupportedRes = await unsupported.createSessionController().start({
    onState: (s) => unsupportedLog.push(['state', s]),
    onError: (m, c) => unsupportedLog.push(['error', m, c])
  });
  assert.equal(unsupportedRes.ok, false);
  assert.equal(unsupportedRes.code, 'UNAVAILABLE');
  assert.ok(unsupportedLog.some((l) => l[0] === 'error' && l[2] === 'UNAVAILABLE'));
  assert.ok(unsupportedLog.some((l) => l[0] === 'state' && l[1] === 'idle'));
});

/* ====================================================================== */
/* 4. AI Tutor voice UI states / editable transcript                      */
/* ====================================================================== */

function makeVoiceUiHarness(cap, opts = {}) {
  const els = {
    '#ai-input': makeEl('ai-input'),
    '#ai-voice-status': makeEl('ai-voice-status'),
    '#ai-voice-status-txt': makeEl('ai-voice-status-txt'),
    '#ai-mic-btn': makeEl('ai-mic-btn')
  };
  els['#ai-voice-status'].hidden = true;
  els['#ai-input'].value = opts.initialValue || '';
  const toasts = [];
  const sessions = [];
  const timers = new Map();
  let timerSeq = 0;
  const fakeSetTimeout = (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; };
  const fakeClearTimeout = (id) => { timers.delete(id); };

  const fakeVoiceApi = opts.api || {
    getCapability: () => ({ ...cap }),
    createSessionController() {
      let callbacks = null;
      const ctrl = {
        started: false, stopped: 0, cancelled: 0,
        start(cbs) {
          callbacks = cbs;
          ctrl.started = true;
          if (opts.start) return opts.start(cbs, ctrl);
          return Promise.resolve({ ok: true, backend: cap.backend });
        },
        stop() { ctrl.stopped++; },
        cancel() { ctrl.cancelled++; },
        isListening: () => false
      };
      sessions.push({ ctrl, callbacks: () => callbacks });
      return ctrl;
    }
  };

  const ctx = {
    console,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    $: (sel) => els[sel] || null,
    toast: (m) => toasts.push(m),
    autoResizeAiInput: () => {},
    aiSelectionPreviewText: (text, max) => {
      const s = String(text || '').replace(/\s+/g, ' ').trim();
      const n = Math.max(12, Number(max) || 80);
      return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
    },
    CtcVoiceInput: fakeVoiceApi
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  const voiceUiBlock = section(indexSrc, '/* ---------- AI voice input UI (native SpeechRecognizer + Web Speech fallback) ---------- */', 'function ensureActiveAiConv(){');
  vm.runInContext(voiceUiBlock + `\nthis.__voiceUi = {
    startAiVoice, stopAiVoice, cancelAiVoice, closeAiVoiceUi, stopAiVoiceForSend,
    refreshAiVoiceCapabilityUi, aiVoiceState,
    get session(){ return aiVoice; }
  };`, ctx);
  return {
    ctx, els, toasts, sessions, timers,
    api: ctx.__voiceUi,
    flushTimers() { for (const [id, t] of [...timers.entries()]) { timers.delete(id); t.fn(); } }
  };
}

test('Batch 3: AI Tutor voice UI tracks clear states, keeps manual edits, and cleans up on stop/cancel/close/error/send', async () => {
  let resolveStart;
  let callbacks;
  const cap = { available: true, backend: 'android-native' };
  const h = makeVoiceUiHarness(cap, {
    initialValue: 'Explain',
    start(cbs) {
      callbacks = cbs;
      return new Promise((resolve) => { resolveStart = resolve; });
    }
  });
  const { els, api, toasts } = h;

  // Capability label reflects native Android speech.
  api.refreshAiVoiceCapabilityUi();
  assert.equal(els['#ai-mic-btn'].dataset.cap, 'android-native');
  assert.equal(els['#ai-mic-btn'].title, 'Voice input (Android speech recognition)');

  // Start -> requesting state with live mic styling.
  const p = api.startAiVoice();
  assert.equal(api.session.active, true);
  assert.equal(els['#ai-voice-status'].hidden, false);
  assert.equal(els['#ai-voice-status'].dataset.state, 'requesting');
  assert.equal(els['#ai-voice-status-txt'].textContent, 'Allow microphone access if prompted…');
  assert.equal(els['#ai-mic-btn'].classList.contains('is-listening'), true);
  assert.equal(els['#ai-mic-btn'].getAttribute('aria-pressed'), 'true');
  assert.equal(els['#ai-mic-btn'].getAttribute('aria-label'), 'Stop voice input');
  assert.equal(h.sessions.length, 1);
  assert.equal(h.sessions[0].ctrl.started, true);

  // Listening + partial transcript appended to the existing draft.
  callbacks.onState('listening');
  assert.equal(els['#ai-voice-status'].dataset.state, 'listening');
  assert.equal(els['#ai-voice-status-txt'].textContent, 'Listening… speak, then tap Done.');
  callbacks.onPartial('the krebs');
  assert.equal(els['#ai-input'].value, 'Explain the krebs');
  assert.equal(els['#ai-voice-status-txt'].textContent, 'Listening: the krebs');

  // Manual edit freezes automatic updates: later partial + final text never overwrite or duplicate manual edits.
  els['#ai-input'].value = 'Explain the Krebs cycle in detail';
  api.session.edited = true;
  callbacks.onPartial('cycle and electron transport');
  assert.equal(els['#ai-input'].value, 'Explain the Krebs cycle in detail');
  callbacks.onTranscript('cycle and electron transport chain', true);
  assert.equal(els['#ai-input'].value, 'Explain the Krebs cycle in detail', 'final transcript must not be appended after a manual edit');
  assert.equal(api.session, null);
  assert.equal(els['#ai-voice-status'].dataset.state, 'done');
  assert.equal(els['#ai-voice-status-txt'].textContent, 'Voice input stopped — your edits were kept.');
  assert.equal(els['#ai-mic-btn'].classList.contains('is-listening'), false);
  assert.equal(els['#ai-mic-btn'].getAttribute('aria-pressed'), 'false');
  resolveStart({ ok: true, backend: 'android-native' });
  await p;
  assert.equal(els['#ai-voice-status'].hidden, false, 'status remains visible until its auto-hide timer fires');
  h.flushTimers();
  assert.equal(els['#ai-voice-status'].hidden, true, 'done status auto-hides');
  assert.equal(els['#ai-voice-status'].dataset.state, '');

  // Done flow: stop -> processing -> final transcript inserted, status prompts edit-before-send, input focused.
  const h2 = makeVoiceUiHarness(cap, { initialValue: '', start(cbs) { callbacks = cbs; return new Promise((res) => { resolveStart = res; }); } });
  const p2 = h2.api.startAiVoice();
  callbacks.onState('listening');
  callbacks.onPartial('what is ATP');
  assert.equal(h2.els['#ai-input'].value, 'what is ATP');
  callbacks.onTranscript('what is ATP synthase', false);
  assert.equal(h2.els['#ai-input'].value, 'what is ATP synthase');
  h2.api.stopAiVoice();
  assert.equal(h2.sessions[0].ctrl.stopped, 1);
  assert.equal(h2.els['#ai-voice-status'].dataset.state, 'processing');
  assert.equal(h2.els['#ai-voice-status-txt'].textContent, 'Finishing transcript…');
  callbacks.onTranscript('what is ATP synthase?', true);
  assert.equal(h2.els['#ai-input'].value, 'what is ATP synthase?');
  assert.equal(h2.api.session, null);
  assert.equal(h2.els['#ai-voice-status'].dataset.state, 'done');
  assert.equal(h2.els['#ai-voice-status-txt'].textContent, 'Transcript ready — edit it before sending.');
  assert.equal(h2.els['#ai-input'].focused, true);
  assert.deepEqual(h2.els['#ai-input'].selectionRange, [21, 21]);
  resolveStart({ ok: true, backend: 'android-native' });
  await p2;

  // Cancel restores the pre-voice draft and cancels the controller.
  const h3 = makeVoiceUiHarness(cap, { initialValue: 'Base question', start(cbs) { callbacks = cbs; return new Promise((res) => { resolveStart = res; }); } });
  const p3 = h3.api.startAiVoice();
  callbacks.onPartial('draft words');
  assert.equal(h3.els['#ai-input'].value, 'Base question draft words');
  h3.api.cancelAiVoice();
  assert.equal(h3.sessions[0].ctrl.cancelled, 1);
  assert.equal(h3.els['#ai-input'].value, 'Base question', 'Cancel restores what was typed before voice input');
  assert.equal(h3.api.session, null);
  assert.equal(h3.els['#ai-voice-status'].hidden, true);
  assert.equal(h3.els['#ai-voice-status'].dataset.state, '');
  assert.equal(h3.toasts.includes('Voice input cancelled.'), true);
  resolveStart({ ok: false, code: 'CANCELLED', cancelled: true });
  await p3;

  // Closing the drawer / sending keeps recognized text but cancels active listening.
  const h4 = makeVoiceUiHarness(cap, { initialValue: '', start(cbs) { callbacks = cbs; return new Promise((res) => { resolveStart = res; }); } });
  const p4 = h4.api.startAiVoice();
  callbacks.onPartial('transcript to keep');
  h4.api.closeAiVoiceUi();
  assert.equal(h4.sessions[0].ctrl.cancelled, 1);
  assert.equal(h4.els['#ai-input'].value, 'transcript to keep');
  assert.equal(h4.api.session, null);
  assert.equal(h4.els['#ai-voice-status'].hidden, true);
  resolveStart({ ok: false, code: 'CANCELLED', cancelled: true });
  await p4;

  const h5 = makeVoiceUiHarness(cap, { initialValue: '', start(cbs) { callbacks = cbs; return new Promise((res) => { resolveStart = res; }); } });
  const p5 = h5.api.startAiVoice();
  callbacks.onPartial('send this');
  h5.api.stopAiVoiceForSend();
  assert.equal(h5.sessions[0].ctrl.cancelled, 1);
  assert.equal(h5.els['#ai-input'].value, 'send this');
  assert.equal(h5.api.session, null);
  resolveStart({ ok: false, code: 'CANCELLED', cancelled: true });
  await p5;

  // Error callback clears the session with a visible error state + toast.
  const h6 = makeVoiceUiHarness(cap, { start(cbs) { callbacks = cbs; return new Promise((res) => { resolveStart = res; }); } });
  const p6 = h6.api.startAiVoice();
  callbacks.onError('Microphone permission denied. Enable Microphone access in Android Settings to use voice input.');
  assert.equal(h6.api.session, null);
  assert.equal(h6.els['#ai-voice-status'].hidden, false);
  assert.equal(h6.els['#ai-voice-status'].dataset.state, 'error');
  assert.match(h6.els['#ai-voice-status-txt'].textContent, /Microphone permission denied/);
  assert.ok(h6.toasts.some((t) => /Microphone permission denied/.test(t)));
  resolveStart({ ok: false, code: 'PERMISSION_DENIED', error: 'denied' });
  await p6;

  // Unavailable capability: explicit status + toast, typed input untouched, no controller created.
  const h7 = makeVoiceUiHarness({ available: false, backend: 'none', reason: 'Speech recognition is not supported on this device or browser. You can keep typing your question.' }, { initialValue: 'Typed text stays' });
  h7.api.refreshAiVoiceCapabilityUi();
  assert.equal(h7.els['#ai-mic-btn'].title, 'Voice input unavailable');
  assert.equal(h7.els['#ai-mic-btn'].dataset.cap, 'none');
  assert.equal(h7.els['#ai-mic-btn'].getAttribute('aria-pressed'), 'false');
  await h7.api.startAiVoice();
  assert.equal(h7.sessions.length, 0);
  assert.equal(h7.els['#ai-voice-status'].hidden, false);
  assert.equal(h7.els['#ai-voice-status'].dataset.state, 'error');
  assert.match(h7.els['#ai-voice-status-txt'].textContent, /Speech recognition is not supported/);
  assert.ok(h7.toasts.some((t) => /Speech recognition is not supported/.test(t)));
  assert.equal(h7.els['#ai-input'].value, 'Typed text stays');
  assert.equal(h7.els['#ai-input'].focused, false);
});

/* ====================================================================== */
/* 5. Android Open with / share-target import pipeline                    */
/* ====================================================================== */

function makePendingImportHarness(options = {}) {
  const els = { '#lib-unit': makeEl('lib-unit') };
  els['#lib-unit'].value = options.selectedUnit || '';
  const S = {
    units: options.units || [{ id: 'u1', name: 'Biology' }],
    topics: options.topics || [],
    files: options.files || []
  };
  const log = { toasts: [], deleted: [], opened: [], syncCalls: [], renders: 0, saves: 0, cleanup: [], retried: 0 };
  let saveResult = options.saveResult !== false;
  let uidSeq = 0;
  const saf = {
    addListener(name, fn) { log.listeners = log.listeners || []; log.listeners.push([name, fn]); return Promise.resolve({ remove() {} }); },
    async getPendingImports() {
      log.getPendingCalls = (log.getPendingCalls || 0) + 1;
      if (options.getPendingImpl) return options.getPendingImpl(log.getPendingCalls);
      return { files: (options.items || []) };
    }
  };
  const ctx = {
    console,
    setTimeout: options.setTimeout || setTimeout,
    clearTimeout,
    window: null,
    NATIVE: true,
    Capacitor: { Plugins: { SafDiscovery: saf } },
    $: (sel) => els[sel] || null,
    S,
    LOCAL_MAX_BYTES: 1024 * 1024 * 1024,
    FILE_ID_SVC: FileIdentity,
    uid: () => `gen${++uidSeq}`,
    baseName: (n) => String(n).replace(/\.[^.]+$/, ''),
    autoMatch: (name) => S.units[0] || null,
    ensureTopic: (unitId, name) => {
      let t = S.topics.find((x) => x.unit === unitId && x.name.toLowerCase() === String(name).toLowerCase());
      if (!t) { t = { id: 'tp-' + name, name, unit: unitId }; S.topics.push(t); }
      return t;
    },
    checkDupCandidate: (cand, dest) => FileIdentity.checkAttachment(S.files, cand, dest),
    deleteNativeDoc: async (id) => { log.deleted.push(id); },
    save: () => { log.saves++; return saveResult; },
    renderAll: () => { log.renders++; },
    toast: (m) => { log.toasts.push(m); },
    syncCall: (fn, table, id) => { log.syncCalls.push([fn, table, id]); },
    cleanupOrphanedFiles: (recs, x, o) => { log.cleanup.push(recs.map((r) => r.id)); },
    openFile: (id) => { log.opened.push(id); return Promise.resolve(); }
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  ctx.window = vm.runInContext('globalThis', ctx);
  const block = section(indexSrc, 'const getSafPlugin=()=>', 'function b64ToBytes(b64){');
  vm.runInContext(block, ctx);
  return {
    ctx, els, S, log, saf,
    setSaveResult(v) { saveResult = v; },
    setItems(items) { options.items = items; },
    api: ctx
  };
}

test('Batch 3: Android Open-with/share pending imports validate, dedupe, roll back, and open the right file', async () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);

  // 1) New document -> imported into the selected unit + auto topic with identity metadata and dirty-sync markers.
  const h = makePendingImportHarness({
    items: [{ id: 'doc1', name: 'Lecture 4.pdf', mimeType: 'application/pdf', size: 2048, lastModified: 111, sha256: hashA, nativePath: 'ctc-docs/doc1' }]
  });
  const res1 = await h.api.importPendingAndroidFiles();
  assert.equal(res1.added, 1);
  assert.equal(h.S.files.length, 1);
  const rec1 = h.S.files[0];
  assert.equal(rec1.id, 'doc1');
  assert.equal(rec1.name, 'Lecture 4.pdf');
  assert.equal(rec1.size, 2048);
  assert.equal(rec1.sha256, hashA);
  assert.equal(rec1.normName, 'lecture 4.pdf');
  assert.equal(rec1.source, 'copy');
  assert.equal(rec1.ready, true);
  assert.equal(rec1.nativePath, 'ctc-docs/doc1');
  assert.equal(rec1.type, 'application/pdf');
  assert.equal(rec1.unit, 'u1');
  assert.ok(rec1.topicId, 'topic must be attached');
  const createdTopic = h.S.topics.find((t) => t.id === rec1.topicId);
  assert.equal(createdTopic.name, 'Lecture 4');
  assert.equal(createdTopic.unit, 'u1');
  assert.equal(h.log.saves, 1);
  assert.ok(h.log.syncCalls.some((c) => c[0] === 'markDirty' && c[1] === 'files' && c[2] === 'doc1'));
  assert.ok(h.log.syncCalls.some((c) => c[0] === 'markDirty' && c[1] === 'topics' && c[2] === rec1.topicId));
  assert.ok(h.log.toasts.some((t) => /1 file imported\./.test(t)));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(h.log.opened.length, 1, 'first imported file should open automatically');
  assert.equal(h.log.opened[0], 'doc1');

  // 2) Duplicate (same SHA-256 in the same destination) -> reject, delete copied native file, open existing.
  const h2 = makePendingImportHarness({
    topics: [{ id: 't1', name: 'Lecture 4', unit: 'u1' }],
    files: [{ id: 'old1', name: 'Lecture 4.pdf', normName: 'lecture 4.pdf', size: 2048, sha256: hashA, unit: 'u1', topicId: 't1', ready: true }],
    items: [{ id: 'doc2', name: 'Lecture 4.pdf', mimeType: 'application/pdf', size: 2048, sha256: hashA, nativePath: 'ctc-docs/doc2' }]
  });
  const res2 = await h2.api.importPendingAndroidFiles();
  assert.equal(res2.added, 0);
  assert.equal(res2.duplicates, 1);
  assert.equal(h2.S.files.length, 1, 'duplicate must not create another attachment');
  assert.ok(h2.log.deleted.includes('doc2'), 'copied duplicate native file must be deleted');
  assert.ok(h2.log.toasts.some((t) => /Already in your library — opening the existing copy\./.test(t)));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(h2.log.opened[0], 'old1');

  // Different hash with same name/size must NOT be merged.
  const h3 = makePendingImportHarness({
    topics: [{ id: 't1', name: 'Lecture 4', unit: 'u1' }],
    files: [{ id: 'old1', name: 'Lecture 4.pdf', normName: 'lecture 4.pdf', size: 2048, sha256: hashA, unit: 'u1', topicId: 't1', ready: true }],
    items: [{ id: 'doc3', name: 'Lecture 4.pdf', mimeType: 'application/pdf', size: 2048, sha256: hashB, nativePath: 'ctc-docs/doc3' }]
  });
  const res3 = await h3.api.importPendingAndroidFiles();
  assert.equal(res3.added, 1);
  assert.equal(h3.S.files.length, 2);
  assert.equal(h3.log.deleted.length, 0);

  // 3) tooLarge / rejected / failed / oversize JS guard items are counted and surfaced; copied oversize file is deleted.
  const h4 = makePendingImportHarness({
    items: [
      { name: 'Huge.pdf', tooLarge: true, size: 2147483648 },
      { name: 'Script.exe', rejected: true },
      { name: 'Notes.pdf', failed: true, reason: 'insufficient_storage', error: 'Not enough free storage for this file.' },
      { id: 'big1', name: 'Bigger.pdf', size: 1024 * 1024 * 1024 + 5, sha256: hashA, nativePath: 'ctc-docs/big1' }
    ]
  });
  const res4 = await h4.api.importPendingAndroidFiles();
  assert.equal(res4.added, 0);
  assert.equal(h4.S.files.length, 0);
  assert.ok(h4.log.deleted.includes('big1'), 'native copy over the 1 GB limit is removed');
  const statusToast = h4.log.toasts.join(' | ');
  assert.match(statusToast, /2 too large/);
  assert.match(statusToast, /1 unsupported type/);
  assert.match(statusToast, /1 failed/);

  // 4) save() failure rolls back files/topics and cleans up native copies.
  const h5 = makePendingImportHarness({
    saveResult: false,
    items: [{ id: 'doc5', name: 'Lecture 5.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 4096, sha256: hashB, nativePath: 'ctc-docs/doc5' }]
  });
  const res5 = await h5.api.importPendingAndroidFiles();
  assert.equal(res5.added, 0);
  assert.equal(h5.S.files.length, 0, 'unsaved file record must be rolled back');
  assert.equal(h5.S.topics.length, 0, 'newly created topic must be rolled back');
  assert.equal(h5.log.cleanup.length, 1);
  assert.equal(h5.log.cleanup[0][0], 'doc5');
  assert.ok(h5.log.toasts.some((t) => /Could not save the imported file — storage may be full\./.test(t)));
  assert.equal(h5.log.syncCalls.length, 0, 'failed import must not mark records dirty for sync');

  // 5) Busy guard queues one follow-up pass; listener registration + startup poll are installed.
  let releaseFirst;
  const h6 = makePendingImportHarness({
    setTimeout: (fn) => { if (fn) fn(); return 1; }, // immediate retry timer for deterministic test
    getPendingImpl: (call) => {
      if (call === 1) {
        return new Promise((resolve) => { releaseFirst = () => resolve({ files: [] }); });
      }
      return { files: [] };
    }
  });
  h6.api.initAndroidPendingImports();
  assert.equal(h6.log.listeners.length, 1);
  assert.equal(h6.log.listeners[0][0], 'pendingImports');
  const firstCall = h6.api.importPendingAndroidFiles();
  const secondCall = await h6.api.importPendingAndroidFiles();
  assert.equal(secondCall.busy, true, 'concurrent imports must coalesce instead of racing');
  releaseFirst();
  await firstCall;
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(h6.log.getPendingCalls >= 2, 'queued follow-up pass must run after the busy import finishes');
  assert.equal(typeof h6.log.listeners[0][1], 'function');
});
