'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '..');
const indexSrc = fs.readFileSync(path.join(rootDir, 'www', 'index.html'), 'utf8');
const syncSrc = fs.readFileSync(path.join(rootDir, 'www', 'supabase-sync.js'), 'utf8');
const configSrc = fs.readFileSync(path.join(rootDir, 'www', 'supabase-config.js'), 'utf8');
const electronMain = fs.readFileSync(path.join(rootDir, 'electron', 'main.js'), 'utf8');
const electronPreload = fs.readFileSync(path.join(rootDir, 'electron', 'preload.js'), 'utf8');
const javaSrc = fs.readFileSync(path.join(rootDir, 'android', 'app', 'src', 'main', 'java', 'com', 'callifae', 'covertocover', 'SafDiscoveryPlugin.java'), 'utf8');
const FsSafety = require(path.join(rootDir, 'electron', 'fs-safety.js'));

function section(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = endMarker ? src.indexOf(endMarker, start + startMarker.length) : -1;
  return end >= 0 ? src.slice(start, end) : src.slice(start);
}

/* ---------- Android: streaming, limits, storage preflight, cleanup ---------- */

test('Batch 4: Android import streams up to 1 GiB, caps legacy reads, preflights storage, and cleans temp files', () => {
  assert.match(javaSrc, /MAX_BYTES = 1024L \* 1024 \* 1024/);
  assert.match(javaSrc, /LEGACY_READ_MAX_BYTES = 20L \* 1024 \* 1024/);
  assert.match(javaSrc, /FREE_SPACE_MARGIN_BYTES = 4L \* 1024 \* 1024/);
  assert.match(javaSrc, /DOC_CHUNK_MAX_BYTES = 2L \* 1024 \* 1024/);

  const readFileBlock = section(javaSrc, 'public void readFile(PluginCall call)', 'private File getDocsDir()');
  assert.match(readFileBlock, /if \(total > LEGACY_READ_MAX_BYTES\)/);
  assert.match(readFileBlock, /20 MB in-memory read limit/);
  assert.match(readFileBlock, /"TOO_LARGE"/);
  assert.match(readFileBlock, /OutOfMemoryError/);

  const streamBlock = section(javaSrc, 'private CopyOutcome streamCopyUriToFile(', 'public void pickFiles(PluginCall call)');
  assert.match(streamBlock, /new byte\[65536\]/);
  assert.match(streamBlock, /MessageDigest\.getInstance\("SHA-256"\)/);
  assert.match(streamBlock, /if \(total > MAX_BYTES\)/);
  assert.match(streamBlock, /throw new IllegalStateException\("TOO_LARGE"\)/);
  assert.match(streamBlock, /digest\.update\(buf, 0, n\)/);
  assert.match(streamBlock, /out\.write\(buf, 0, n\)/);
  assert.match(streamBlock, /File tmpFile = new File\(parent, destFile\.getName\(\) \+ "\." \+ System\.nanoTime\(\) \+ "\.tmp"\)/);
  assert.match(streamBlock, /tmpFile\.delete\(\);/);
  assert.match(streamBlock, /classifyCopyFailure\(e\)/);
  assert.match(streamBlock, /if \(!tmpFile\.renameTo\(destFile\)\)/);
  assert.match(streamBlock, /Import was interrupted while finalizing the copied file/);

  const classifyBlock = section(javaSrc, 'private static Exception classifyCopyFailure(', 'private CopyOutcome streamCopyUriToFile(');
  assert.match(classifyBlock, /no space left/);
  assert.match(classifyBlock, /Not enough free storage on this device/);
  assert.match(classifyBlock, /Import was interrupted\. Please try again\./);
  assert.match(classifyBlock, /"insufficient_storage"/);
  assert.match(classifyBlock, /"interrupted"/);

  const pickBlock = section(javaSrc, 'private void onPickFilesResult(', 'public void copyUriToDoc(PluginCall call)');
  assert.match(pickBlock, /if \(reportedSize > MAX_BYTES\)/);
  assert.match(pickBlock, /hasUsableSpace\(docsDir, reportedSize\)/);
  assert.match(pickBlock, /"insufficient_storage"/);
  assert.match(pickBlock, /"reason", failureReason\(err\)/);
  assert.match(pickBlock, /streamCopyUriToFile\(cr, uri, dest\)/);

  const copyBlock = section(javaSrc, 'public void copyUriToDoc(PluginCall call)', 'public void getDocInfo(PluginCall call)');
  assert.match(copyBlock, /if \(knownSize > MAX_BYTES\)/);
  assert.match(copyBlock, /hasUsableSpace\(docsDir, knownSize\)/);
  assert.match(copyBlock, /call\.reject\("Not enough free storage on this device\. Free up space and try again\.", "insufficient_storage"\)/);

  const infoBlock = section(javaSrc, 'public void getStorageStatus(PluginCall call)', 'public void readDocChunk(PluginCall call)');
  assert.match(infoBlock, /docsDir\.getUsableSpace\(\)/);
  assert.match(infoBlock, /out\.put\("maxAttachmentBytes", MAX_BYTES\)/);
  assert.match(infoBlock, /out\.put\("marginBytes", FREE_SPACE_MARGIN_BYTES\)/);

  const chunkBlock = section(javaSrc, 'public void readDocChunk(PluginCall call)', 'private JSObject importPendingUri(');
  assert.match(chunkBlock, /Math\.min\(DOC_CHUNK_MAX_BYTES,/);
  assert.match(chunkBlock, /new RandomAccessFile\(f, "r"\)/);
});

/* ---------- Electron: handlers, preload bridge, memory caps ---------- */

test('Batch 4: Electron streams up to 1 GiB, caps in-memory reads at 64 MiB, and exposes file URLs + folder ranges', () => {
  assert.match(electronMain, /const MAX_DOC_BYTES = 1024 \* 1024 \* 1024;/);
  assert.match(electronMain, /const MEMORY_READ_MAX_BYTES = 64 \* 1024 \* 1024;/);
  assert.match(electronMain, /const MEMORY_TOO_LARGE_MESSAGE = '[^']*over 64 MB[^']*PDFs, images, audio and video up to 1 GB stream directly\.'/);

  const copyBlock = section(electronMain, 'async function streamCopyToLibrary(', "ipcMain.handle('ctc:pick-files'");
  assert.match(copyBlock, /if \(st\.size > MAX_DOC_BYTES\)/);
  assert.match(copyBlock, /await hasFreeSpace\(dir, st\.size\)/);
  assert.match(copyBlock, /const tmp = path\.join\(dir, `\$\{safeId\}\.\$\{Date\.now\(\)\}\.tmp`\)/);
  assert.match(copyBlock, /pipeline\(fs\.createReadStream\(srcPath\), fs\.createWriteStream\(tmp\)\)/);
  assert.match(copyBlock, /await fs\.promises\.rename\(tmp, dest\)/);
  assert.match(copyBlock, /await fs\.promises\.unlink\(tmp\)/);
  assert.match(copyBlock, /throw formatFsError\(e\)/);

  const readFolderBlock = section(electronMain, "ipcMain.handle('ctc:read-folder-file',", "ipcMain.handle('ctc:read-folder-file-range',");
  assert.match(readFolderBlock, /if \(st\.size > MAX_DOC_BYTES\)/);
  assert.match(readFolderBlock, /if \(st\.size > MEMORY_READ_MAX_BYTES\) throw new Error\(MEMORY_TOO_LARGE_MESSAGE\)/);

  const folderRangeBlock = section(electronMain, "ipcMain.handle('ctc:read-folder-file-range',", "ipcMain.handle('ctc:get-folder-file-url',");
  assert.match(folderRangeBlock, /isAuthorizedRoot\(folderPath\)/);
  assert.match(folderRangeBlock, /safeSubPath\(folderPath, relPath\)/);
  assert.match(folderRangeBlock, /Math\.min\(8 \* 1024 \* 1024, e - s\)/);
  assert.match(folderRangeBlock, /fh\.read\(buf, 0, len, s\)/);

  const folderUrlBlock = section(electronMain, "ipcMain.handle('ctc:get-folder-file-url',", '// Stream SHA-256');
  assert.match(folderUrlBlock, /pathToFileURL\(full\)\.href/);
  assert.match(folderUrlBlock, /isAuthorizedRoot\(folderPath\)/);
  assert.match(folderUrlBlock, /safeSubPath\(folderPath, relPath\)/);

  const startBlock = section(electronMain, "ipcMain.handle('ctc:save-doc-start',", "ipcMain.handle('ctc:save-doc-chunk',");
  assert.match(startBlock, /const id = \(idOrOpts && typeof idOrOpts === 'object'\) \? idOrOpts\.id : idOrOpts;/);
  assert.match(startBlock, /idOrOpts\.size \|\| idOrOpts\.totalBytes/);
  assert.match(startBlock, /expected > MAX_DOC_BYTES/);
  assert.match(startBlock, /await hasFreeSpace\(dir, expected\)/);
  assert.match(startBlock, /\.tmp`/);

  const chunkHandler = section(electronMain, "ipcMain.handle('ctc:save-doc-chunk',", "ipcMain.handle('ctc:save-doc-finish',");
  assert.match(chunkHandler, /entry\.total > MAX_DOC_BYTES/);
  assert.match(chunkHandler, /await abortPendingWrite\(tmpId, entry\)/);
  assert.match(chunkHandler, /throw formatFsError\(err\)/);

  const finishHandler = section(electronMain, "ipcMain.handle('ctc:save-doc-finish',", "ipcMain.handle('ctc:save-doc-abort',");
  assert.match(finishHandler, /await fs\.promises\.rename\(entry\.tmpPath, dest\)/);
  assert.match(finishHandler, /await fs\.promises\.unlink\(entry\.tmpPath\)/);

  const docRangeBlock = section(electronMain, "ipcMain.handle('ctc:read-doc-range',", "ipcMain.handle('ctc:save-doc',");
  assert.match(docRangeBlock, /Math\.min\(8 \* 1024 \* 1024, e - s\)/);
  assert.match(docRangeBlock, /const fh = await fs\.promises\.open\(full, 'r'\)/);

  const readDocBlock = section(electronMain, "ipcMain.handle('ctc:read-doc',", "ipcMain.handle('ctc:delete-doc',");
  assert.match(readDocBlock, /if \(st\.size > MEMORY_READ_MAX_BYTES\) throw new Error\(MEMORY_TOO_LARGE_MESSAGE\)/);
  assert.match(readDocBlock, /const buf = await fs\.promises\.readFile\(full\)/);

  const docUrlBlock = section(electronMain, "ipcMain.handle('ctc:get-doc-file-url',", "ipcMain.handle('ctc:read-doc-range',");
  assert.match(docUrlBlock, /pathToFileURL\(full\)\.href/);

  const openPres = section(electronMain, "ipcMain.handle('ctc:open-presentation',", "ipcMain.handle('ctc:convert-presentation-pdf',");
  assert.match(openPres, /if \(buf\.length > MAX_DOC_BYTES\)/);
  assert.match(openPres, /if \(buf\.length > MEMORY_READ_MAX_BYTES\)/);
  assert.match(openPres, /await hasFreeSpace\(dir, buf\.length\)/);
  assert.match(openPres, /await fs\.promises\.unlink\(outPath\)/);

  const convertPres = section(electronMain, "ipcMain.handle('ctc:convert-presentation-pdf',", "ipcMain.handle('ctc:start-oauth-loopback',");
  assert.match(convertPres, /if \(buf\.length > MEMORY_READ_MAX_BYTES\)/);
  assert.match(convertPres, /await hasFreeSpace\(tempDocsDir\(\), buf\.length\)/);
  assert.match(convertPres, /fs\.promises\.rm\(workDir, \{ recursive: true, force: true \}\)/);

  const quitBlock = section(electronMain, 'function cleanupPendingWritesSync()', "app.on('window-all-closed'");
  assert.match(quitBlock, /entry\.ws\.destroy\(\)/);
  assert.match(quitBlock, /fs\.unlinkSync\(entry\.tmpPath\)/);
  assert.match(quitBlock, /app\.on\('will-quit'/);
  assert.match(electronMain, /cleanupStaleTempFiles\(libraryFilesDir\(\), 0\)/);

  assert.match(electronPreload, /getDocFileUrl: \(id\) => ipcRenderer\.invoke\('ctc:get-doc-file-url', id\)/);
  assert.match(electronPreload, /getFolderFileUrl: \(folderPath, relPath\) => ipcRenderer\.invoke\('ctc:get-folder-file-url', \{ folderPath, relPath \}\)/);
  assert.match(electronPreload, /readFolderFileRange: \(folderPath, relPath, start, end\) => ipcRenderer\.invoke\('ctc:read-folder-file-range', \{ folderPath, relPath, start, end \}\)/);
  assert.match(electronPreload, /saveDocStart: \(id, size\) => ipcRenderer\.invoke\('ctc:save-doc-start', \{ id, size \}\)/);
});

/* ---------- fs-safety helper: real filesystem behavior ---------- */

test('Batch 4: fs-safety maps storage failures clearly and removes stale temp files on real disk', async () => {
  assert.match(FsSafety.SPACE_ERROR_MESSAGE, /Not enough free storage on this device/);

  const enospc = FsSafety.formatFsError(Object.assign(new Error('write failed'), { code: 'ENOSPC' }));
  assert.equal(enospc.message, FsSafety.SPACE_ERROR_MESSAGE);
  assert.equal(FsSafety.formatFsError(new Error('EDQUOT: disk quota exceeded')).message, FsSafety.SPACE_ERROR_MESSAGE);
  assert.equal(FsSafety.formatFsError(new Error('no space left on device')).message, FsSafety.SPACE_ERROR_MESSAGE);

  const denied = FsSafety.formatFsError(Object.assign(new Error('open failed'), { code: 'EACCES' }));
  assert.match(denied.message, /Permission denied while storing the file/);
  assert.match(FsSafety.formatFsError(Object.assign(new Error('nope'), { code: 'EPERM' })).message, /Permission denied/);

  const missing = FsSafety.formatFsError(Object.assign(new Error('missing'), { code: 'ENOENT' }));
  assert.match(missing.message, /could not be found/i);

  assert.match(FsSafety.formatFsError(new Error('Import aborted by OS')).message, /Import was interrupted\. Please try again\./);
  assert.match(FsSafety.formatFsError(new Error('cancelled by user')).message, /Import was interrupted/);
  assert.equal(FsSafety.formatFsError(new Error('some custom failure')).message, 'some custom failure');
  assert.equal(FsSafety.formatFsError(null, 'fallback text').message, 'fallback text');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctc-batch4-'));
  try {
    const oldTmp = path.join(dir, 'a.tmp');
    const freshTmp = path.join(dir, 'b.tmp');
    const keepTxt = path.join(dir, 'keep.txt');
    const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.writeFileSync(oldTmp, 'x');
    fs.writeFileSync(freshTmp, 'y');
    fs.writeFileSync(keepTxt, 'z');
    fs.utimesSync(oldTmp, oldDate, oldDate);

    assert.equal(await FsSafety.cleanupStaleTempFiles(dir, 60 * 60 * 1000), 1, 'only the old .tmp file is removed');
    assert.equal(fs.existsSync(oldTmp), false);
    assert.equal(fs.existsSync(freshTmp), true, 'fresh in-progress temp file is kept');
    assert.equal(fs.existsSync(keepTxt), true, 'non-temp files are never removed');

    assert.equal(await FsSafety.cleanupStaleTempFiles(dir, 0), 1, 'startup mode removes all leftover .tmp files');
    assert.equal(fs.existsSync(freshTmp), false);
    assert.equal(fs.existsSync(keepTxt), true);
    assert.equal(await FsSafety.cleanupStaleTempFiles(dir, 0), 0);
    assert.equal(await FsSafety.cleanupStaleTempFiles(path.join(dir, 'missing-dir'), 0), 0);

    assert.equal(await FsSafety.hasFreeSpace(dir, 1024), true);
    assert.equal(await FsSafety.hasFreeSpace(dir, 0), true);
    assert.equal(await FsSafety.hasFreeSpace('', 1024), true);
    if (typeof fs.promises.statfs === 'function') {
      assert.equal(await FsSafety.hasFreeSpace(dir, Number.MAX_SAFE_INTEGER), false);
      assert.equal(await FsSafety.hasFreeSpace(dir, 1, Number.MAX_SAFE_INTEGER), false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- Inline app: real chunked write, cleanup, and clear errors ---------- */

function makeNativePersistHarness(fsStub, storageStatus) {
  const start = indexSrc.indexOf('const NATIVE_CHUNK_BYTES=512*1024;');
  const end = indexSrc.indexOf('async function getNativeDocUri(rec){', start);
  assert.ok(start >= 0 && end > start, 'persistNativeDoc slice markers must exist');
  const code = `${indexSrc.slice(start, end)}\nthis.__persistNative=persistNativeDoc;this.__localFsError=localFsError;`;
  const context = {
    NATIVE: true,
    window: { Capacitor: { Plugins: { Filesystem: fsStub } } },
    getSafPlugin: () => ({
      getStorageStatus: async () => storageStatus || { known: false, freeBytes: 0, marginBytes: 0 }
    }),
    bytesToB64: (u8) => Buffer.from(u8).toString('base64'),
    Buffer,
    Uint8Array,
    console
  };
  vm.createContext(context);
  vm.runInContext(code, context, { filename: 'index-persist-native.js' });
  return context;
}

function makeChunkBlob(size) {
  const blob = {
    size,
    sliceCalls: 0,
    async arrayBuffer() { throw new Error('whole-blob arrayBuffer() must not be called'); },
    slice(offset, end) {
      blob.sliceCalls++;
      return {
        async arrayBuffer() { return new Uint8Array(Math.max(0, end - offset)); }
      };
    }
  };
  return blob;
}

test('Batch 4: native persistence streams large blobs in 512 KB chunks without buffering, and deletes partial files', async () => {
  const ops = [];
  const fsStub = {
    async writeFile({ path: p, data, directory }) { ops.push({ op: 'write', path: p, dir: directory, len: Buffer.from(data, 'base64').length }); },
    async appendFile({ path: p, data, directory }) { ops.push({ op: 'append', path: p, dir: directory, len: Buffer.from(data, 'base64').length }); },
    async deleteFile({ path: p, directory }) { ops.push({ op: 'delete', path: p, dir: directory }); }
  };
  const h = makeNativePersistHarness(fsStub);

  const blob = makeChunkBlob(1200000);
  const ok = await h.__persistNative('doc-stream', blob);
  assert.equal(ok, true);
  assert.equal(blob.sliceCalls, 3, '512 KB chunks => 524288 + 524288 + 151424 bytes');
  assert.deepEqual(ops.map((o) => o.op), ['write', 'append', 'append']);
  assert.deepEqual(ops.map((o) => o.len), [524288, 524288, 151424]);
  assert.ok(ops.every((o) => o.path === 'ctc-docs/doc-stream' && o.dir === 'DATA'));

  // Small file path still works.
  ops.length = 0;
  assert.equal(await h.__persistNative('doc-small', { size: 1024, async arrayBuffer() { return new Uint8Array(1024); } }), true);
  assert.deepEqual(ops.map((o) => o.op), ['write']);
  assert.equal(ops[0].len, 1024);

  // Append failure (disk full mid-stream) removes the partial native file and reports the storage message.
  ops.length = 0;
  let appends = 0;
  const failingFull = {
    async writeFile({ path: p, data, directory }) { ops.push({ op: 'write', path: p, dir: directory, len: Buffer.from(data, 'base64').length }); },
    async appendFile() { appends++; throw new Error('ENOSPC: no space left on device'); },
    async deleteFile({ path: p, directory }) { ops.push({ op: 'delete', path: p, dir: directory }); }
  };
  const hFail = makeNativePersistHarness(failingFull);
  await assert.rejects(() => hFail.__persistNative('doc-full', makeChunkBlob(1200000)), /Not enough free storage on this device\. Free up space and try again\./);
  assert.equal(appends, 1);
  assert.ok(ops.some((o) => o.op === 'delete' && o.path === 'ctc-docs/doc-full' && o.dir === 'DATA'), 'partial file is deleted');

  // Interrupted append is reported clearly and partial file removed.
  ops.length = 0;
  const failingInterrupted = {
    async writeFile({ path: p, data, directory }) { ops.push({ op: 'write', path: p, dir: directory }); },
    async appendFile() { throw new Error('Import cancelled by system'); },
    async deleteFile({ path: p, directory }) { ops.push({ op: 'delete', path: p, dir: directory }); }
  };
  const hInt = makeNativePersistHarness(failingInterrupted);
  await assert.rejects(() => hInt.__persistNative('doc-int', makeChunkBlob(1200000)), /Import was interrupted\. Please try again\./);
  assert.ok(ops.some((o) => o.op === 'delete' && o.path === 'ctc-docs/doc-int'));

  // Over 1 GiB is rejected before any write or delete.
  ops.length = 0;
  const tooBigBlob = { size: 1024 * 1024 * 1024 + 1, async arrayBuffer() { throw new Error('must not read'); } };
  await assert.rejects(() => h.__persistNative('doc-big', tooBigBlob), /1 GB local attachment limit/);
  assert.equal(ops.length, 0);

  // Storage preflight blocks writes for large files when free space is below size + margin.
  ops.length = 0;
  const preflightHarness = makeNativePersistHarness(fsStub, { known: true, freeBytes: 1024, marginBytes: 1024 });
  await assert.rejects(() => preflightHarness.__persistNative('doc-nospace', { size: 9 * 1048576 }), /Not enough free storage on this device/);
  assert.equal(ops.length, 0, 'no write attempted when preflight reports insufficient storage');

  assert.match(indexSrc, /async function persistNativeDoc\(id,blob\)\{/);
  assert.match(indexSrc, /await FS\.appendFile\(\{path:relPath,data:b64,directory:'DATA'\}\)/);
  assert.match(indexSrc, /await FS\.deleteFile\(\{path:relPath,directory:'DATA'\}\)/);
  assert.match(indexSrc, /async function persistDesktopDoc\(id,bytesOrBlob\)\{/);
  assert.match(indexSrc, /await D\.copyFileFromPath\(id,srcPath\)/);
  assert.match(indexSrc, /const tmpId=await D\.saveDocStart\(id,size\)/);
  assert.match(indexSrc, /const chunkSz=2\*1048576/);
  assert.match(indexSrc, /await D\.saveDocFinish\(tmpId,id\)/);
  assert.match(indexSrc, /await D\.saveDocAbort\(tmpId\)/);
  assert.match(indexSrc, /await D\.saveDoc\(id,arr\)/);
});

/* ---------- Inline app: limits, streaming open/split, import feedback, CSP, cloud honesty ---------- */

test('Batch 4: app enforces 1 GiB local / 64 MiB memory limits and streams large PDFs, media, and split panes', () => {
  assert.match(indexSrc, /const LOCAL_MAX_BYTES=1024\*1024\*1024;/);
  assert.match(indexSrc, /const LOCAL_MEMORY_MAX_BYTES=64\*1048576;/);
  assert.match(indexSrc, /const LOCAL_FS_MARGIN_BYTES=4\*1048576;/);
  assert.match(indexSrc, /blob\.size>1024\*1048576/);
  assert.match(indexSrc, /f\.size<=1024\*1048576/);
  assert.match(indexSrc, /const LOCAL_TOO_LARGE_OPEN_MSG='[^']*over the 64 MB in-memory viewer limit[^']*PDFs, images, audio and video up to 1 GB stream directly\.'/);
  assert.match(indexSrc, /const LOCAL_WEB_LARGE_MSG='[^']*over 64 MB[^']*cannot be stored offline[^']*'/);

  const fsErrorBlock = section(indexSrc, 'function localFsError(e,fallback){', 'function localCanStream(){');
  assert.match(fsErrorBlock, /insufficient storage/);
  assert.match(fsErrorBlock, /return new Error\(LOCAL_FULL_MSG\)/);
  assert.match(fsErrorBlock, /return new Error\(LOCAL_INTERRUPTED_MSG\)/);

  const readNative = section(indexSrc, 'async function readNativeDoc(rec){', 'async function deleteNativeDoc(id){');
  assert.match(readNative, /if\(total>LOCAL_MEMORY_MAX_BYTES\)throw new Error\(NATIVE_TOO_LARGE_MSG\)/);
  assert.match(readNative, /await saf\.readDocChunk\(\{id:rec\.id,offset:off,length:Math\.min\(step,total-off\)\}\)/);
  assert.match(readNative, /if\(st&&Number\(st\.size\)>LOCAL_MEMORY_MAX_BYTES\)throw new Error\(NATIVE_TOO_LARGE_MSG\)/);

  const readDesktop = section(indexSrc, 'async function readDesktopDoc(rec){', 'async function deleteDesktopDoc(id){');
  assert.match(readDesktop, /if\(Number\(rec\.size\|\|0\)>LOCAL_MEMORY_MAX_BYTES\)throw new Error\(DESKTOP_TOO_LARGE_MSG\)/);
  assert.match(readDesktop, /if\(\/over 64 MB\|too large\|64 MB\/\.test\(msg\)\)throw e;/);

  const saveOwned = section(indexSrc, 'async function saveOwnedLocalBlob(id,fileOrBlob){', "const CLEANUP_KEY='reading-tracker.pending-cleanup.v1'");
  assert.match(saveOwned, /if\(!localCanStream\(\)&&size>LOCAL_MEMORY_MAX_BYTES\)throw new Error\(LOCAL_WEB_LARGE_MSG\)/);
  assert.match(saveOwned, /if\(size>LOCAL_MEMORY_MAX_BYTES\)throw new Error\(LOCAL_TOO_LARGE_OPEN_MSG\)/);
  assert.match(saveOwned, /persistDesktopDoc\(id,fileOrBlob\)/);
  assert.match(saveOwned, /persistNativeDoc\(id,fileOrBlob\)/);
  assert.match(saveOwned, /throw localFsError\(reason,'Could not persist file to local storage\.'\)/);

  const streamHelpers = section(indexSrc, 'async function getDesktopDocInfo(rec){', 'async function openFile(id){');
  assert.match(streamHelpers, /window\.ctcDesktop\.getFolderFileUrl\(folder\.path,rec\.path\)/);
  assert.match(streamHelpers, /window\.ctcDesktop\.getDocFileUrl\(rec\.id\)/);
  assert.match(streamHelpers, /const getStreamUrlForRec=async\(rec\)=>\{|async function getStreamUrlForRec\(rec\)\{/);
  assert.match(streamHelpers, /getNativeDocUri\(rec\)/);
  assert.match(streamHelpers, /saf\.copyUriToDoc\(\{uri:rec\.uri,id:rec\.id\}\)/);

  const openFileBlock = section(indexSrc, 'async function openFile(id){', 'function cleanupActiveViewerSession(){');
  assert.match(openFileBlock, /kindHint==='image'\|\|kindHint==='video'\|\|kindHint==='audio'/);
  assert.match(openFileBlock, /streamUrl=await getStreamUrlForRec\(rec\)/);
  assert.match(openFileBlock, /\(Number\(rec\.size\)\|\|0\)>LOCAL_MEMORY_MAX_BYTES/);
  assert.match(openFileBlock, /toast\(LOCAL_TOO_LARGE_OPEN_MSG\);return/);
  assert.match(openFileBlock, /const url=pdfSourceUrl\|\|streamUrl\|\|\(file\?URL\.createObjectURL\(file\):''\)/);
  assert.match(openFileBlock, /ext\.hidden=NATIVE\|\|\(kind==='pdf'&&!!desktopPdfInfo\)\|\|!\(url&&String\(url\)\.startsWith\('blob:'\)\)/);

  const cleanupBlock = section(indexSrc, 'function cleanupActiveViewerSession(){', 'function closeViewer(opts){');
  assert.match(cleanupBlock, /if\(V\.url&&String\(V\.url\)\.startsWith\('blob:'\)\)\{try\{URL\.revokeObjectURL\(V\.url\)\}catch\(e\)\{\}\}/);

  const pdfOpenBlock = section(indexSrc, 'async function openPdfDocument(file,preloadedBytes,recOrHint,hintOpts){', 'async function renderPdf(file,body,pos,preloadedBytes,sourceOpts){');
  assert.match(pdfOpenBlock, /typeof window\.ctcDesktop\.readFolderFileRange==='function'/);
  assert.match(pdfOpenBlock, /window\.ctcDesktop\.readDocRange\(rec\.id,b,e\)/);
  assert.match(pdfOpenBlock, /class DesktopRangeTransport extends pdfjsLib\.PDFDataRangeTransport/);

  const splitBlock = section(indexSrc, 'async function loadSplitDocument(fileId){', 'async function renderSplitPdfViewer(');
  assert.match(splitBlock, /streamUrl=await getStreamUrlForRec\(rec\)/);
  assert.match(splitBlock, /hint==='image'\|\|hint==='video'\|\|hint==='audio'/);
  assert.match(splitBlock, /if\(!streamUrl\)/);
  assert.match(splitBlock, /file\.slice\(0,4\*1048576\)/);
  assert.match(splitBlock, /const el=document\.createElement\(kind\)/);
  assert.match(splitBlock, /if\(Number\(\(file&&file\.size\)\|\|rec\.size\|\|0\)>LOCAL_MEMORY_MAX_BYTES\)throw new Error\(LOCAL_TOO_LARGE_OPEN_MSG\)/);

  const officeBlock = section(indexSrc, 'async function renderOfficeDoc(file,rec,kind,body,pos,url){', 'async function renderTextViewer(file,rec,body,pos){');
  assert.match(officeBlock, /if\(Number\(\(file&&file\.size\)\|\|\(rec&&rec\.size\)\|\|0\)>LOCAL_MEMORY_MAX_BYTES\)throw new Error\(LOCAL_TOO_LARGE_OPEN_MSG\)/);

  const textBlock = section(indexSrc, 'async function renderTextViewer(file,rec,body,pos){', 'function renderImageViewer(');
  assert.match(textBlock, /const textSlice=\(file&&file\.size>4\*1048576&&typeof file\.slice==='function'\)\?file\.slice\(0,4\*1048576\):file/);
  assert.match(textBlock, /truncated:Number\(file&&file\.size\|\|0\)>textSlice\.size\|\|fullText\.length>raw\.length/);

  const openPptBlock = section(indexSrc, 'async function openPptExternal(){', 'function cancelActivePdfRender(){');
  assert.match(openPptBlock, /window\.ctcDesktop\.openPresentation\(V\.rec\.name,bytes\)/);
  assert.match(openPptBlock, /window\.ctcDesktop\.convertPresentationPdf\(V\.rec\.name,bytes\)/);
});

test('Batch 4: import flows surface too-large, storage-full, interrupted and rollback feedback; CSP enables file media', () => {
  const safBranch = section(indexSrc, '// 1. Android (Capacitor)', '// 2. Windows (Electron)');
  assert.match(safBranch, /if\(it\.tooLarge\)\{toast\(`\$\{it\.name\|\|'File'\} is over 1 GB, so it was skipped\.`\);continue\}/);
  assert.match(safBranch, /it\.reason==='insufficient_storage'/);
  assert.match(safBranch, /it\.reason==='interrupted'/);
  assert.match(safBranch, /lastSaveErr=\(/);
  assert.match(safBranch, /localFullMsg/);
  assert.match(safBranch, /localInterruptedMsg/);

  const addTail = section(indexSrc, 'if(n)toast(`${n} file${n>1?\'s\':\'\'} added.`', '/* ---------- Android Open with');
  assert.match(addTail, /\(failed\?` \(\$\{failed\} failed to store\$\{lastSaveErr\?': '\+lastSaveErr:''\}\)`:\'\'\)/);
  assert.match(addTail, /else if\(failed\)toast\(`Could not store \$\{failed\} file\$\{failed>1\?'s':''\} — \$\{lastSaveErr\|\|'storage may be full or unavailable\.'\}`\)/);

  const electronBranch = section(indexSrc, '// 2. Windows (Electron)', '// 3. Web / fallback picker');
  assert.match(electronBranch, /await window\.ctcDesktop\.deleteDoc\(id\)/);
  assert.match(electronBranch, /\/ENOSPC\|no space\|not enough free\|disk full\|quota\|insufficient storage\/i\.test\(why\)/);

  const webBranch = section(indexSrc, '// 3. Web / fallback picker', 'async function walk(');
  assert.match(webBranch, /if\(f\.size>localMaxBytes\)\{toast\(`\$\{f\.name\} is over 1 GB, so it was skipped\.`\);continue\}/);
  assert.match(webBranch, /await deleteNativeDoc\(id\)/);
  assert.match(webBranch, /await deleteDesktopDoc\(id\)/);
  assert.match(webBranch, /await idbDel\('blobs',id\)/);
  assert.match(webBranch, /lastSaveErr=String\(\(e&&e\.message\)\|\|lastSaveErr\)/);

  const pendingImport = section(indexSrc, 'async function importPendingAndroidFiles(){', 'let pendingAndroidImportInited');
  assert.match(pendingImport, /if\(it\.tooLarge\)\{if\(it\.id\)\{try\{await deleteNativeDoc\(it\.id\)\}catch\(e\)\{\}\}tooLarge\+\+;continue\}/);
  assert.match(pendingImport, /it\.reason==='insufficient_storage'/);
  assert.match(pendingImport, /localInterruptedMsg/);
  assert.match(pendingImport, /if\(it\.failed\|\|!it\.id\)\{[\s\S]*?await deleteNativeDoc\(it\.id\)/);
  assert.match(pendingImport, /if\(size>localMaxBytes\)\{[\s\S]*?await deleteNativeDoc\(it\.id\)/);
  assert.match(pendingImport, /\(failedNow&&failDetail\?` \$\{failDetail\}`:''\)/);
  assert.match(pendingImport, /toast\('Import: '\+bits\.join\(', '\)\+'\.'\+\(failedNow&&failDetail\?' '\+failDetail:''\)\)/);

  assert.match(indexSrc, /<meta http-equiv="Content-Security-Policy"[^>]*img-src 'self' blob: data: file: https:\/\/localhost http:\/\/localhost; media-src 'self' blob: data: file: https:\/\/localhost http:\/\/localhost;/);
});

/* ---------- Cloud storage honesty ---------- */

test('Batch 4: cloud wording states real 50 MB / 1 GB free limits and paid Supabase requirement without false Premium promise', () => {
  const cloudBlock = section(indexSrc, 'function cloudUsageHtml(){', 'function updateAccPill(){');
  assert.match(cloudBlock, /cloud uploads are capped at 50 MB per file on the free Supabase plan/);
  assert.match(cloudBlock, /1 GB free-plan quota/);
  assert.match(cloudBlock, /Raising the cloud quota or per-file limit requires a paid Supabase plan/);
  assert.match(cloudBlock, /local attachments support up to 1 GB/);
  assert.equal(/Upgrade to Premium/.test(indexSrc), false, 'index.html must not promise a nonexistent Premium tier');
  assert.equal(/Upgrade to Premium/.test(syncSrc), false, 'supabase-sync.js must not promise a nonexistent Premium tier');

  const friendly = section(syncSrc, 'function friendlyError(err, fallback', 'if (low.includes(\'permission denied\')');
  assert.match(friendly, /1 GB free cloud storage quota/);
  assert.match(friendly, /Raising the cloud quota requires a paid Supabase plan/);

  assert.match(syncSrc, /throw new Error\(`This file exceeds the current Supabase cloud limit \(\$\{limMb\} MB\)\. Keep it saved on this device, connect Google Drive, or raise the Supabase plan\/bucket limit \(up to 1 GB on Pro\+\)\.`\)/);
  assert.match(syncSrc, /1 GB free cloud storage quota[\s\S]*?connect Google Drive[\s\S]*?Raising the cloud quota requires a paid Supabase plan/);
  assert.match(syncSrc, /a higher Supabase plan\/bucket limit is required/);
  assert.match(syncSrc, /async function uploadToGoogleDrive\(rec, bytes, signal\)/);

  assert.match(configSrc, /CLOUD_FILE_MAX_BYTES:\s*50\s*\*\s*1024\s*\*\s*1024/);
  assert.match(configSrc, /CLOUD_QUOTA_BYTES:\s*1024\s*\*\s*1024\s*\*\s*1024/);
});
