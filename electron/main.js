const { app, BrowserWindow, session, shell, dialog, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { pipeline } = require('stream/promises');
const { execFile } = require('child_process');
const { SPACE_ERROR_MESSAGE, formatFsError, hasFreeSpace, cleanupStaleTempFiles } = require('./fs-safety');

app.setAppUserModelId('com.callifae.covertocover'); // needed for Windows notifications

const PROTOCOL_SCHEME = 'com.callifae.covertocover';
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    try { app.setAsDefaultProtocolClient(PROTOCOL_SCHEME, process.execPath, [path.resolve(process.argv[1])]); } catch (e) {}
  }
} else {
  try { app.setAsDefaultProtocolClient(PROTOCOL_SCHEME); } catch (e) {}
}

let mainWindow = null;
let pendingProtocolUrl = null;
let pendingOpenFiles = [];
const pendingOAuthSessions = new Map();
const pendingWriteStreams = new Map();

function extractProtocolUrlFromArgv(argv) {
  if (!Array.isArray(argv)) return null;
  return argv.find((a) => typeof a === 'string' && a.startsWith(`${PROTOCOL_SCHEME}://`)) || null;
}

const MAX_DOC_BYTES = 1024 * 1024 * 1024; // 1 GiB local managed limit (streamed, never buffered in RAM)
const MEMORY_READ_MAX_BYTES = 64 * 1024 * 1024; // in-memory read/render cap; larger files stream from disk
const MEMORY_TOO_LARGE_MESSAGE = 'This file is too large to open in memory here (over 64 MB). PDFs, images, audio and video up to 1 GB stream directly.';
const ALLOWED_EXT = new Set(['pdf','doc','docx','ppt','pptx','xls','xlsx','txt','md','rtf','epub','odt','ods','odp','csv','tsv','json','log','xml','tex','html','htm','mp3','m4a','mp4','mov','webm','png','jpg','jpeg','webp','gif','svg','bmp']);

function validateOpenFilePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return null;
  if (rawPath.startsWith('-') || /^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath)) return null;
  try {
    const resolved = path.resolve(rawPath);
    if (!fs.existsSync(resolved)) return null;
    const st = fs.statSync(resolved);
    if (!st.isFile()) return null;
    const name = path.basename(resolved);
    const ext = path.extname(name).slice(1).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) return null;
    return {
      srcPath: resolved,
      name,
      size: st.size,
      lastModified: Math.floor(st.mtimeMs),
      type: mimeFromExt(name),
      tooLarge: st.size > MAX_DOC_BYTES
    };
  } catch (_) {
    return null;
  }
}

function extractDocumentPathsFromArgv(argv) {
  if (!Array.isArray(argv)) return [];
  const startIdx = process.defaultApp ? 2 : 1;
  const out = [];
  const seen = new Set();
  for (let i = startIdx; i < argv.length; i++) {
    const meta = validateOpenFilePath(argv[i]);
    if (meta && !seen.has(meta.srcPath)) {
      seen.add(meta.srcPath);
      out.push(meta);
    }
  }
  return out;
}

function deliverOpenFilesToApp(files) {
  if (!Array.isArray(files) || !files.length) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    focusMainWindow(mainWindow);
    try { mainWindow.webContents.send('ctc:open-files', files); return; } catch (_) {}
  }
  pendingOpenFiles = pendingOpenFiles.concat(files);
}

function deliverOAuthUrlToApp(url) {
  if (!url) return;
  for (const [sid, sess] of pendingOAuthSessions.entries()) {
    if (sess && typeof sess.resolveCallback === 'function') {
      pendingOAuthSessions.delete(sid);
      sess.resolveCallback(url);
      return;
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    focusMainWindow(mainWindow);
    try { mainWindow.webContents.send('ctc:oauth-callback', url); } catch (e) {}
  } else {
    pendingProtocolUrl = url;
  }
}

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  pendingOpenFiles = extractDocumentPathsFromArgv(process.argv);
  app.on('second-instance', (_ev, argv) => {
    focusMainWindow(mainWindow);
    const protoUrl = extractProtocolUrlFromArgv(argv);
    if (protoUrl) deliverOAuthUrlToApp(protoUrl);
    const docs = extractDocumentPathsFromArgv(argv);
    if (docs.length) deliverOpenFilesToApp(docs);
  });
  app.on('open-url', (ev, url) => {
    ev.preventDefault();
    focusMainWindow(mainWindow);
    deliverOAuthUrlToApp(url);
  });
  app.on('open-file', (ev, filePath) => {
    ev.preventDefault();
    const meta = validateOpenFilePath(filePath);
    if (meta) deliverOpenFilesToApp([meta]);
  });
}

function allowedRootsFile() { return path.join(app.getPath('userData'), 'ctc-allowed-folders.json'); }
function loadAllowedRoots() {
  try {
    const arr = JSON.parse(fs.readFileSync(allowedRootsFile(), 'utf8'));
    return new Set(Array.isArray(arr) ? arr.map(p => path.resolve(String(p))) : []);
  } catch (e) { return new Set(); }
}
function saveAllowedRoots(set) {
  try { fs.writeFileSync(allowedRootsFile(), JSON.stringify([...set]), 'utf8'); } catch (e) {}
}
let allowedRoots = null;
function getAllowedRoots() {
  if (!allowedRoots) allowedRoots = loadAllowedRoots();
  return allowedRoots;
}
function isAuthorizedRoot(folderPath) {
  if (typeof folderPath !== 'string' || !folderPath) return false;
  return getAllowedRoots().has(path.resolve(folderPath));
}
function safeSubPath(rootDir, relPath) {
  const root = path.resolve(rootDir);
  const full = path.resolve(root, String(relPath || ''));
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('Access denied outside linked folder');
  return full;
}
async function walkFolder(dir, prefix, out, depth) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isFile()) {
      const st = await fs.promises.stat(full);
      const ext = path.extname(ent.name).slice(1).toLowerCase();
      if (!ALLOWED_EXT.has(ext) || st.size > MAX_DOC_BYTES) continue;
      out.push({ path: prefix + ent.name, name: ent.name, size: st.size, lastModified: Math.floor(st.mtimeMs) });
    } else if (ent.isDirectory() && depth < 3) {
      await walkFolder(full, prefix + ent.name + '/', out, depth + 1);
    }
  }
}
function tempDocsDir() {
  const d = path.join(app.getPath('temp'), 'cover-to-cover-docs');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function libraryFilesDir() {
  const d = path.join(app.getPath('userData'), 'library-files');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function legacyDesktopDocsDir() {
  const d = path.join(app.getPath('userData'), 'ctc-docs');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function resolveExistingDocPath(safeId) {
  const primary = path.join(libraryFilesDir(), safeId);
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(legacyDesktopDocsDir(), safeId);
  if (fs.existsSync(legacy)) return legacy;
  return null;
}
function mimeFromExt(name) {
  const ext = path.extname(String(name || '')).slice(1).toLowerCase();
  const map = {
    pdf: 'application/pdf', doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    txt: 'text/plain', md: 'text/markdown', rtf: 'application/rtf',
    epub: 'application/epub+zip', csv: 'text/csv', json: 'application/json',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
    gif: 'image/gif', svg: 'image/svg+xml', bmp: 'image/bmp',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm'
  };
  return map[ext] || '';
}
function sanitizeDocId(id) {
  const clean = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) throw new Error('Invalid document ID');
  return clean;
}
function sanitizeDocName(name, allowedExts) {
  const base = path.basename(String(name || 'presentation.pptx')).replace(/[^a-zA-Z0-9._ -]/g, '_');
  const ext = path.extname(base).slice(1).toLowerCase();
  if (!allowedExts.includes(ext)) throw new Error('Unsupported presentation file type');
  return `${Date.now()}_${base}`;
}
function findSoffice() {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\LibreOffice\\program\\soffice.exe', 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe', 'soffice.exe']
    : process.platform === 'darwin'
      ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice', 'soffice']
      : ['soffice', '/usr/bin/soffice', '/usr/local/bin/soffice'];
  for (const c of candidates) {
    if (path.isAbsolute(c)) { if (fs.existsSync(c)) return c; }
    else return c;
  }
  return 'soffice';
}

function createWindow() {
  const winIconPath = path.join(__dirname, '..', 'build', 'icon.ico');
  const win = new BrowserWindow({
    width: 1200, height: 800, minWidth: 380, minHeight: 600,
    icon: fs.existsSync(winIconPath) ? winIconPath : undefined,
    backgroundColor: '#0E1420', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: path.join(__dirname, 'preload.js') }
  });
  mainWindow = win;
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
  win.webContents.on('did-finish-load', () => {
    const startUrl = pendingProtocolUrl || extractProtocolUrlFromArgv(process.argv);
    if (startUrl) {
      pendingProtocolUrl = null;
      try { win.webContents.send('ctc:oauth-callback', startUrl); } catch (e) {}
    }
    if (pendingOpenFiles.length) {
      const batch = pendingOpenFiles.slice();
      pendingOpenFiles = [];
      try { win.webContents.send('ctc:open-files', batch); } catch (_) { pendingOpenFiles = batch; }
    }
  });
  win.loadFile(path.join(__dirname, '..', 'www', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('mailto:')) {
      e.preventDefault();
      shell.openExternal(url);
    } else if (/^https?:/i.test(url) && !url.startsWith('http://127.0.0.1')) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });
  win.webContents.on('will-prevent-unload', (e) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['Leave', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      title: 'Close Cover to Cover?',
      message: 'A reading timer or unsaved edit is active. Close anyway?'
    });
    if (choice === 0) e.preventDefault();
  });
}

ipcMain.handle('ctc:pick-folder', async (ev) => {
  const win = BrowserWindow.fromWebContents(ev.sender);
  const res = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
  const resolved = path.resolve(res.filePaths[0]);
  const roots = getAllowedRoots();
  roots.add(resolved);
  saveAllowedRoots(roots);
  return { path: resolved, name: path.basename(resolved) || resolved };
});

ipcMain.handle('ctc:scan-folder', async (ev, folderPath) => {
  if (!isAuthorizedRoot(folderPath)) throw new Error('Folder access not authorized');
  const out = [];
  await walkFolder(path.resolve(folderPath), '', out, 0);
  return out;
});

ipcMain.handle('ctc:read-folder-file', async (ev, { folderPath, relPath }) => {
  if (!isAuthorizedRoot(folderPath)) throw new Error('Folder access not authorized');
  const full = safeSubPath(folderPath, relPath);
  const st = await fs.promises.stat(full);
  if (!st.isFile()) throw new Error('Selected item is not a file');
  if (st.size > MAX_DOC_BYTES) throw new Error('File exceeds the 1 GB local attachment limit.');
  if (st.size > MEMORY_READ_MAX_BYTES) throw new Error(MEMORY_TOO_LARGE_MESSAGE);
  const buf = await fs.promises.readFile(full);
  return new Uint8Array(buf);
});

ipcMain.handle('ctc:read-folder-file-range', async (ev, { folderPath, relPath, start, end }) => {
  if (!isAuthorizedRoot(folderPath)) throw new Error('Folder access not authorized');
  const full = safeSubPath(folderPath, relPath);
  const st = await fs.promises.stat(full);
  if (!st.isFile()) throw new Error('Selected item is not a file');
  if (st.size > MAX_DOC_BYTES) throw new Error('File exceeds the 1 GB local attachment limit.');
  const s = Math.max(0, Number(start) || 0);
  const e = Math.min(st.size, Math.max(s, Number(end) || s));
  const len = Math.min(8 * 1024 * 1024, e - s);
  if (len <= 0) return new Uint8Array(0);
  const fh = await fs.promises.open(full, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, s);
    return new Uint8Array(buf.subarray(0, bytesRead));
  } finally {
    await fh.close().catch(() => {});
  }
});

ipcMain.handle('ctc:get-folder-file-url', async (ev, { folderPath, relPath }) => {
  if (!isAuthorizedRoot(folderPath)) throw new Error('Folder access not authorized');
  const full = safeSubPath(folderPath, relPath);
  try {
    const st = await fs.promises.stat(full);
    if (!st.isFile() || st.size <= 0) return { url: '', size: 0 };
    return { url: pathToFileURL(full).href, size: st.size };
  } catch (e) {
    return { url: '', size: 0 };
  }
});

// Stream SHA-256 in Node so folder-linked and picked files share the same
// content identity as manually attached files without buffering whole files in JS.
function hashFileStream(fullPath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(fullPath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

ipcMain.handle('ctc:hash-folder-file', async (ev, { folderPath, relPath }) => {
  if (!isAuthorizedRoot(folderPath)) throw new Error('Folder access not authorized');
  const full = safeSubPath(folderPath, relPath);
  const st = await fs.promises.stat(full);
  if (!st.isFile()) throw new Error('Not a file');
  if (st.size > MAX_DOC_BYTES) throw new Error('File exceeds the 1 GB local attachment limit');
  const sha256 = await hashFileStream(full);
  return { ok: true, sha256, size: st.size };
});

async function streamCopyToLibrary(srcPath, safeId) {
  const st = await fs.promises.stat(srcPath);
  if (!st.isFile()) throw new Error('Selected item is not a file');
  if (st.size > MAX_DOC_BYTES) throw new Error('File exceeds the 1 GB local attachment limit.');
  const dir = libraryFilesDir();
  if (!(await hasFreeSpace(dir, st.size))) throw new Error(SPACE_ERROR_MESSAGE);
  const dest = path.join(dir, safeId);
  const tmp = path.join(dir, `${safeId}.${Date.now()}.tmp`);
  try {
    await pipeline(fs.createReadStream(srcPath), fs.createWriteStream(tmp));
    await fs.promises.rename(tmp, dest);
  } catch (e) {
    try { await fs.promises.unlink(tmp); } catch (_) {}
    throw formatFsError(e);
  }
  return { ok: true, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
}

ipcMain.handle('ctc:pick-files', async (ev) => {
  const win = BrowserWindow.fromWebContents(ev.sender);
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Study Documents', extensions: [...ALLOWED_EXT] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return [];
  const out = [];
  for (const fp of res.filePaths) {
    try {
      const resolved = path.resolve(fp);
      const st = await fs.promises.stat(resolved);
      if (!st.isFile()) continue;
      const name = path.basename(resolved);
      let sha256 = '';
      if (st.size <= MAX_DOC_BYTES) {
        try { sha256 = await hashFileStream(resolved); } catch (_) {}
      }
      out.push({
        srcPath: resolved,
        name,
        size: st.size,
        sha256,
        lastModified: Math.floor(st.mtimeMs),
        type: mimeFromExt(name),
        tooLarge: st.size > MAX_DOC_BYTES
      });
    } catch (e) {}
  }
  return out;
});

ipcMain.handle('ctc:copy-file-from-path', async (_ev, { id, srcPath }) => {
  const safeId = sanitizeDocId(id);
  const resolved = path.resolve(String(srcPath || ''));
  try {
    return await streamCopyToLibrary(resolved, safeId);
  } catch (e) {
    throw formatFsError(e);
  }
});

async function abortPendingWrite(tmpId, entry) {
  try { if (entry && entry.ws) entry.ws.destroy(); } catch (e) {}
  pendingWriteStreams.delete(String(tmpId || ''));
  if (entry && entry.tmpPath) {
    try { await fs.promises.unlink(entry.tmpPath); } catch (e) {}
  }
}

ipcMain.handle('ctc:save-doc-start', async (_ev, idOrOpts) => {
  const id = (idOrOpts && typeof idOrOpts === 'object') ? idOrOpts.id : idOrOpts;
  const expected = (idOrOpts && typeof idOrOpts === 'object') ? Number(idOrOpts.size || idOrOpts.totalBytes || 0) : 0;
  const safeId = sanitizeDocId(id);
  if (Number.isFinite(expected) && expected > MAX_DOC_BYTES) {
    throw new Error('Document exceeds the 1 GB local attachment limit.');
  }
  const dir = libraryFilesDir();
  if (Number.isFinite(expected) && expected > 0 && !(await hasFreeSpace(dir, expected))) {
    throw new Error(SPACE_ERROR_MESSAGE);
  }
  const tmpId = `${safeId}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  const tmpPath = path.join(dir, `${tmpId}.tmp`);
  const ws = fs.createWriteStream(tmpPath);
  const entry = { ws, tmpPath, safeId, total: 0, error: null };
  ws.on('error', (err) => { entry.error = err; });
  pendingWriteStreams.set(tmpId, entry);
  return tmpId;
});

ipcMain.handle('ctc:save-doc-chunk', async (_ev, { tmpId, chunk }) => {
  const entry = pendingWriteStreams.get(String(tmpId || ''));
  if (!entry) throw new Error('Upload stream not found');
  if (entry.error) {
    const err = formatFsError(entry.error);
    await abortPendingWrite(tmpId, entry);
    throw err;
  }
  const buf = Buffer.from(chunk);
  entry.total += buf.length;
  if (entry.total > MAX_DOC_BYTES) {
    await abortPendingWrite(tmpId, entry);
    throw new Error('Document exceeds the 1 GB local attachment limit.');
  }
  try {
    await new Promise((resolve, reject) => {
      const ok = entry.ws.write(buf, (err) => { if (err) reject(err); });
      if (ok) resolve();
      else entry.ws.once('drain', resolve);
    });
  } catch (err) {
    await abortPendingWrite(tmpId, entry);
    throw formatFsError(err);
  }
  return { total: entry.total };
});

ipcMain.handle('ctc:save-doc-finish', async (_ev, { tmpId, id }) => {
  const entry = pendingWriteStreams.get(String(tmpId || ''));
  if (!entry) throw new Error('Upload stream not found');
  pendingWriteStreams.delete(tmpId);
  const safeId = sanitizeDocId(id || entry.safeId);
  try {
    if (entry.error) throw entry.error;
    await new Promise((resolve, reject) => {
      entry.ws.on('error', reject);
      entry.ws.end(resolve);
    });
    const dest = path.join(libraryFilesDir(), safeId);
    await fs.promises.rename(entry.tmpPath, dest);
  } catch (e) {
    try { if (entry.ws) entry.ws.destroy(); } catch (_) {}
    try { await fs.promises.unlink(entry.tmpPath); } catch (_) {}
    throw formatFsError(e);
  }
  return { ok: true, size: entry.total };
});

ipcMain.handle('ctc:save-doc-abort', async (_ev, tmpId) => {
  const entry = pendingWriteStreams.get(String(tmpId || ''));
  if (!entry) return { ok: true };
  pendingWriteStreams.delete(tmpId);
  try { entry.ws.destroy(); } catch (e) {}
  try { await fs.promises.unlink(entry.tmpPath); } catch (e) {}
  return { ok: true };
});

ipcMain.handle('ctc:get-doc-info', async (_ev, id) => {
  const safeId = sanitizeDocId(id);
  const full = resolveExistingDocPath(safeId);
  if (!full) return { exists: false, size: 0 };
  try {
    const st = await fs.promises.stat(full);
    return { exists: true, size: st.size };
  } catch (e) {
    return { exists: false, size: 0 };
  }
});

// Local file URL used by <video>/<audio>/<img> so large attachments stream from disk
// instead of being copied through IPC into renderer memory.
ipcMain.handle('ctc:get-doc-file-url', async (_ev, id) => {
  const safeId = sanitizeDocId(id);
  const full = resolveExistingDocPath(safeId);
  if (!full) return { url: '' };
  try {
    const st = await fs.promises.stat(full);
    if (!st.isFile() || st.size <= 0) return { url: '' };
    return { url: pathToFileURL(full).href };
  } catch (e) {
    return { url: '' };
  }
});

ipcMain.handle('ctc:read-doc-range', async (_ev, { id, start, end }) => {
  const safeId = sanitizeDocId(id);
  const full = resolveExistingDocPath(safeId);
  if (!full) throw new Error('Document not found');
  const s = Math.max(0, Number(start) || 0);
  const e = Math.max(s, Number(end) || s);
  const len = Math.min(8 * 1024 * 1024, e - s);
  if (len <= 0) return new Uint8Array(0);
  const fh = await fs.promises.open(full, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, s);
    return new Uint8Array(buf.subarray(0, bytesRead));
  } finally {
    await fh.close().catch(() => {});
  }
});

ipcMain.handle('ctc:save-doc', async (_ev, { id, bytes }) => {
  const safeId = sanitizeDocId(id);
  const buf = Buffer.from(bytes);
  if (buf.length > MAX_DOC_BYTES) throw new Error('Document exceeds the 1 GB local attachment limit.');
  const dir = libraryFilesDir();
  if (!(await hasFreeSpace(dir, buf.length))) throw new Error(SPACE_ERROR_MESSAGE);
  const dest = path.join(dir, safeId);
  const tmp = path.join(dir, `${safeId}.${Date.now()}.tmp`);
  try {
    await fs.promises.writeFile(tmp, buf);
    await fs.promises.rename(tmp, dest);
  } catch (e) {
    try { await fs.promises.unlink(tmp); } catch (_) {}
    throw formatFsError(e);
  }
  return { ok: true, size: buf.length };
});

ipcMain.handle('ctc:read-doc', async (_ev, id) => {
  const safeId = sanitizeDocId(id);
  const full = resolveExistingDocPath(safeId);
  if (!full) return null;
  try {
    const st = await fs.promises.stat(full);
    if (!st.isFile()) return null;
    if (st.size > MEMORY_READ_MAX_BYTES) throw new Error(MEMORY_TOO_LARGE_MESSAGE);
    const buf = await fs.promises.readFile(full);
    return new Uint8Array(buf);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
});

ipcMain.handle('ctc:delete-doc', async (_ev, id) => {
  const safeId = sanitizeDocId(id);
  try { await fs.promises.unlink(path.join(libraryFilesDir(), safeId)); } catch (e) {}
  try { await fs.promises.unlink(path.join(legacyDesktopDocsDir(), safeId)); } catch (e) {}
  return { ok: true };
});

ipcMain.handle('ctc:open-presentation', async (ev, { name, bytes }) => {
  const safeName = sanitizeDocName(name, ['ppt', 'pptx', 'odp']);
  const buf = Buffer.from(bytes);
  if (buf.length > MAX_DOC_BYTES) throw new Error('Presentation exceeds the 1 GB local attachment limit.');
  if (buf.length > MEMORY_READ_MAX_BYTES) throw new Error(MEMORY_TOO_LARGE_MESSAGE);
  const dir = tempDocsDir();
  if (!(await hasFreeSpace(dir, buf.length))) throw new Error(SPACE_ERROR_MESSAGE);
  const outPath = path.join(dir, safeName);
  try {
    await fs.promises.writeFile(outPath, buf);
  } catch (e) {
    try { await fs.promises.unlink(outPath); } catch (_) {}
    throw formatFsError(e);
  }
  const errMsg = await shell.openPath(outPath);
  if (errMsg) {
    try { await fs.promises.unlink(outPath); } catch (_) {}
    throw new Error(errMsg);
  }
  return { ok: true, path: outPath };
});

ipcMain.handle('ctc:convert-presentation-pdf', async (ev, { name, bytes }) => {
  const safeName = sanitizeDocName(name, ['ppt', 'pptx', 'odp']);
  const buf = Buffer.from(bytes);
  if (buf.length > MAX_DOC_BYTES) throw new Error('Presentation exceeds the 1 GB local attachment limit.');
  if (buf.length > MEMORY_READ_MAX_BYTES) throw new Error(MEMORY_TOO_LARGE_MESSAGE);
  if (!(await hasFreeSpace(tempDocsDir(), buf.length))) throw new Error(SPACE_ERROR_MESSAGE);
  const workDir = path.join(tempDocsDir(), 'conv-' + Date.now());
  await fs.promises.mkdir(workDir, { recursive: true });
  const inPath = path.join(workDir, safeName);
  try {
    await fs.promises.writeFile(inPath, buf);
  } catch (e) {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
    throw formatFsError(e);
  }
  const soffice = findSoffice();
  try {
    await new Promise((res, rej) => {
      execFile(soffice, ['--headless', '--convert-to', 'pdf', '--outdir', workDir, inPath], { timeout: 25000 }, (err) => {
        if (err) rej(err); else res();
      });
    });
    const outPdf = path.join(workDir, safeName.replace(/\.[^.]+$/, '.pdf'));
    const pdfBuf = await fs.promises.readFile(outPdf);
    return { ok: true, pdf: new Uint8Array(pdfBuf) };
  } catch (e) {
    return { ok: false, reason: e.code === 'ENOENT' ? 'no-libreoffice' : (e.message || 'conversion-failed') };
  } finally {
    fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

function toBase64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function focusMainWindow(preferredWin) {
  const win = (preferredWin && !preferredWin.isDestroyed()) ? preferredWin : BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) {
    try { if (win.isMinimized()) win.restore(); } catch (e) {}
    try { win.show(); } catch (e) {}
    try { win.focus(); } catch (e) {}
    if (process.platform === 'win32') {
      try {
        win.setAlwaysOnTop(true);
        setTimeout(() => {
          try { if (!win.isDestroyed()) win.setAlwaysOnTop(false); } catch (e) {}
        }, 250);
      } catch (e) {}
    }
  }
  try { app.focus({ steal: true }); } catch (e) {}
}

function closeStaleOAuthSessions() {
  for (const [sid, oldSess] of pendingOAuthSessions.entries()) {
    pendingOAuthSessions.delete(sid);
    try { if (oldSess && oldSess.timeoutId) clearTimeout(oldSess.timeoutId); } catch (e) {}
    try { if (oldSess && oldSess.server) oldSess.server.close(); } catch (e) {}
  }
}

async function listenLoopbackOnPreferredPort(server, ports) {
  const candidates = Array.isArray(ports) && ports.length ? [...ports, 0] : [48120, 48121, 48122, 0];
  let lastErr = null;
  for (const port of candidates) {
    try {
      await new Promise((resolve, reject) => {
        const onErr = (err) => { server.removeListener('listening', onListen); reject(err); };
        const onListen = () => { server.removeListener('error', onErr); resolve(); };
        server.once('error', onErr);
        server.once('listening', onListen);
        server.listen(port, '127.0.0.1');
      });
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Could not bind local loopback listener for Google sign-in.');
}

ipcMain.handle('ctc:start-oauth-loopback', async (ev, opts = {}) => {
  const callerWin = BrowserWindow.fromWebContents(ev.sender);
  closeStaleOAuthSessions();
  const sessionId = toBase64Url(crypto.randomBytes(12));
  const server = http.createServer();
  const preferredPorts = Array.isArray(opts && opts.preferredPorts) ? opts.preferredPorts : [48120, 48121, 48122];
  const loopbackPath = (opts && typeof opts.path === 'string' && opts.path.startsWith('/')) ? opts.path : '/oauth-callback';
  await listenLoopbackOnPreferredPort(server, preferredPorts);
  const addr = server.address();
  if (!addr || !addr.port) {
    try { server.close(); } catch (e) {}
    throw new Error('Could not bind local loopback listener for Google sign-in.');
  }
  const redirectUri = `http://127.0.0.1:${addr.port}${loopbackPath}`;
  pendingOAuthSessions.set(sessionId, { server, redirectUri, callerWin, resolveCallback: null });
  return { sessionId, redirectUri };
});

ipcMain.handle('ctc:cancel-oauth-loopback', async (_ev, sessionId) => {
  const sess = pendingOAuthSessions.get(sessionId);
  if (sess) {
    pendingOAuthSessions.delete(sessionId);
    try { if (sess.timeoutId) clearTimeout(sess.timeoutId); } catch (e) {}
    try { sess.server.close(); } catch (e) {}
  }
  return { ok: true };
});

ipcMain.handle('ctc:run-oauth-browser', async (ev, { sessionId, authUrl } = {}) => {
  const sess = pendingOAuthSessions.get(sessionId);
  if (!sess) throw new Error('OAuth loopback session expired. Please try again.');
  const callerWin = BrowserWindow.fromWebContents(ev.sender) || sess.callerWin || mainWindow;

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      pendingOAuthSessions.delete(sessionId);
      try { if (sess.timeoutId) clearTimeout(sess.timeoutId); } catch (e) {}
      try { sess.server.close(); } catch (e) {}
    };
    const finishOk = (callbackUrl) => {
      if (settled) return;
      settled = true;
      cleanup();
      focusMainWindow(callerWin);
      resolve({ ok: true, callbackUrl });
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    sess.resolveCallback = finishOk;

    sess.server.on('request', (req, res) => {
      try {
        const fullUrl = new URL(req.url || '/', sess.redirectUri);
        if (fullUrl.pathname === '/favicon.ico') {
          res.writeHead(204);
          res.end();
          return;
        }
        const hasErr = fullUrl.searchParams.get('error') || fullUrl.searchParams.get('error_description');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        if (hasErr) {
          res.end('<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#0E1420;color:#F1F5F9;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;padding:24px"><h2>Sign-in cancelled</h2><p>Returning you to Cover to Cover...</p></div><script>setTimeout(function(){try{window.close()}catch(e){}},350);</script></body></html>');
        } else {
          res.end('<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#0E1420;color:#F1F5F9;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;padding:24px"><h2>Signed in — returning to Cover to Cover</h2><p>You can close this browser tab.</p></div><script>if(window.location.hash&&!window.location.search.includes("code=")){fetch(window.location.pathname+"?hash="+encodeURIComponent(window.location.hash)).catch(function(){});}setTimeout(function(){try{window.close()}catch(e){}},350);</script></body></html>');
        }
        if (fullUrl.searchParams.get('hash')) {
          const h = String(fullUrl.searchParams.get('hash') || '');
          const normHash = h.startsWith('#') ? h : ('#' + h);
          finishOk(sess.redirectUri + normHash);
          return;
        }
        if (fullUrl.searchParams.get('code') || hasErr) {
          finishOk(fullUrl.toString());
        }
      } catch (e) {
        finishErr(e);
      }
    });

    sess.server.on('error', (err) => finishErr(err));
    sess.timeoutId = setTimeout(() => {
      finishErr(new Error('Google sign-in timed out. Please try again.'));
    }, 3 * 60 * 1000);

    shell.openExternal(String(authUrl || '')).catch((err) => finishErr(err));
  });
});

ipcMain.handle('ctc:google-oauth-desktop', async (ev, { clientId, scopes } = {}) => {
  const callerWin = BrowserWindow.fromWebContents(ev.sender);
  const cleanId = String(clientId || '').trim();
  if (!cleanId || cleanId.startsWith('PASTE_')) {
    throw new Error('Google Desktop Client ID is not configured. Paste it into GOOGLE_DESKTOP_CLIENT_ID in www/supabase-config.js.');
  }
  const cleanScopes = String(scopes || 'openid email profile https://www.googleapis.com/auth/drive.file').trim();
  const codeVerifier = toBase64Url(crypto.randomBytes(32));
  const codeChallenge = toBase64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  const state = toBase64Url(crypto.randomBytes(24));

  return new Promise((resolve, reject) => {
    let settled = false;
    let timeoutId = 0;
    const server = http.createServer();

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      try { server.close(); } catch (e) {}
      if (err) reject(err);
      else resolve(result);
    };

    server.on('request', async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname === '/favicon.ico') {
          res.writeHead(204);
          res.end();
          return;
        }
        const cbError = reqUrl.searchParams.get('error');
        const cbState = reqUrl.searchParams.get('state');
        const cbCode = reqUrl.searchParams.get('code');

        if (cbError) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
          res.end('<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#121417;color:#E2E5E9;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;padding:24px"><h2>Sign-in cancelled</h2><p>Returning you to Cover to Cover...</p></div><script>setTimeout(function(){try{window.close()}catch(e){}},300);</script></body></html>');
          focusMainWindow(callerWin);
          finish(new Error(cbError === 'access_denied' ? 'Google sign-in was cancelled.' : `Google sign-in error: ${cbError}`));
          return;
        }

        if (!cbCode || cbState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
          res.end('<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#121417;color:#E2E5E9;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;padding:24px"><h2>Invalid sign-in response</h2><p>Please return to Cover to Cover and try again.</p></div></body></html>');
          focusMainWindow(callerWin);
          finish(new Error('Invalid OAuth callback state.'));
          return;
        }

        const addr = server.address();
        const redirectUri = `http://127.0.0.1:${addr.port}`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        res.end('<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#121417;color:#E2E5E9;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;padding:24px"><h2>Signed in — returning to Cover to Cover</h2><p>You can close this tab.</p></div><script>setTimeout(function(){try{window.close()}catch(e){}},300);</script></body></html>');
        focusMainWindow(callerWin);

        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: cleanId,
            code: cbCode,
            code_verifier: codeVerifier,
            grant_type: 'authorization_code',
            redirect_uri: redirectUri
          }).toString()
        });
        const tokenData = await tokenRes.json().catch(() => ({}));
        if (!tokenRes.ok || !tokenData.access_token) {
          finish(new Error(tokenData.error_description || tokenData.error || 'Could not complete Google token exchange.'));
          return;
        }

        let userinfo = null;
        try {
          const uiRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${tokenData.access_token}` }
          });
          if (uiRes.ok) userinfo = await uiRes.json();
        } catch (e) {}

        finish(null, {
          access_token: tokenData.access_token,
          id_token: tokenData.id_token || '',
          refresh_token: tokenData.refresh_token || '',
          expires_in: Number(tokenData.expires_in) || 3500,
          scope: tokenData.scope || cleanScopes,
          token_type: tokenData.token_type || 'Bearer',
          client_id: cleanId,
          userinfo
        });
        focusMainWindow(callerWin);
      } catch (e) {
        finish(e);
      }
    });

    server.on('error', (err) => finish(err));

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || !addr.port) {
        finish(new Error('Could not bind local loopback listener for Google sign-in.'));
        return;
      }
      const redirectUri = `http://127.0.0.1:${addr.port}`;
      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.searchParams.set('client_id', cleanId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', cleanScopes);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'select_account consent');

      timeoutId = setTimeout(() => {
        finish(new Error('Google sign-in timed out. Please try again.'));
      }, 3 * 60 * 1000);

      shell.openExternal(authUrl.toString()).catch((err) => finish(err));
    });
  });
});

ipcMain.handle('ctc:get-pending-open-files', async () => {
  const batch = pendingOpenFiles.slice();
  pendingOpenFiles = [];
  return batch;
});

ipcMain.handle('ctc:save-revised-doc', async (ev, { defaultName, bytes }) => {
  const win = BrowserWindow.fromWebContents(ev.sender);
  const safeName = path.basename(String(defaultName || 'document-revised.docx')).replace(/[<>:"/\\|?*]/g, '_');
  const res = await dialog.showSaveDialog(win, { defaultPath: safeName });
  if (res.canceled || !res.filePath) return { canceled: true };
  const buf = Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : (bytes || []));
  await fs.promises.writeFile(res.filePath, buf);
  return { ok: true, filePath: res.filePath };
});

app.whenReady().then(() => {
  if (!gotSingleLock) return;
  // Clear temp files left by an interrupted large copy/upload in a previous session.
  try { cleanupStaleTempFiles(libraryFilesDir(), 0).catch(() => {}); } catch (e) {}
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(['notifications', 'fileSystem', 'clipboard-sanitized-write', 'media'].includes(permission)));
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
function cleanupPendingWritesSync() {
  for (const [tmpId, entry] of pendingWriteStreams.entries()) {
    try { if (entry && entry.ws) entry.ws.destroy(); } catch (e) {}
    try { if (entry && entry.tmpPath) fs.unlinkSync(entry.tmpPath); } catch (e) {}
    pendingWriteStreams.delete(tmpId);
  }
}
app.on('will-quit', () => {
  cleanupPendingWritesSync();
  try { fs.rmSync(path.join(app.getPath('temp'), 'cover-to-cover-docs'), { recursive: true, force: true }); } catch (e) {}
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
