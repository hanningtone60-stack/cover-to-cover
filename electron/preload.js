'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('ctcDesktop', {
  isElectron: true,
  pickFolder: () => ipcRenderer.invoke('ctc:pick-folder'),
  scanFolder: (folderPath) => ipcRenderer.invoke('ctc:scan-folder', folderPath),
  readFolderFile: (folderPath, relPath) => ipcRenderer.invoke('ctc:read-folder-file', { folderPath, relPath }),
  readFolderFileRange: (folderPath, relPath, start, end) => ipcRenderer.invoke('ctc:read-folder-file-range', { folderPath, relPath, start, end }),
  getFolderFileUrl: (folderPath, relPath) => ipcRenderer.invoke('ctc:get-folder-file-url', { folderPath, relPath }),
  hashFolderFile: (folderPath, relPath) => ipcRenderer.invoke('ctc:hash-folder-file', { folderPath, relPath }),
  openPresentation: (name, bytes) => ipcRenderer.invoke('ctc:open-presentation', { name, bytes }),
  convertPresentationPdf: (name, bytes) => ipcRenderer.invoke('ctc:convert-presentation-pdf', { name, bytes }),
  googleOAuthDesktop: (opts) => ipcRenderer.invoke('ctc:google-oauth-desktop', opts),
  startOAuthLoopback: () => ipcRenderer.invoke('ctc:start-oauth-loopback'),
  runOAuthBrowser: (opts) => ipcRenderer.invoke('ctc:run-oauth-browser', opts),
  cancelOAuthLoopback: (sessionId) => ipcRenderer.invoke('ctc:cancel-oauth-loopback', sessionId),
  onOAuthCallback: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_ev, url) => cb(url);
    ipcRenderer.on('ctc:oauth-callback', handler);
    return () => ipcRenderer.removeListener('ctc:oauth-callback', handler);
  },
  onOpenFiles: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_ev, files) => cb(files);
    ipcRenderer.on('ctc:open-files', handler);
    return () => ipcRenderer.removeListener('ctc:open-files', handler);
  },
  getPendingOpenFiles: () => ipcRenderer.invoke('ctc:get-pending-open-files'),
  saveRevisedDoc: (defaultName, bytes) => ipcRenderer.invoke('ctc:save-revised-doc', { defaultName, bytes }),
  pickFiles: () => ipcRenderer.invoke('ctc:pick-files'),
  getFilePath: (file) => {
    try { return (webUtils && typeof webUtils.getPathForFile === 'function') ? (webUtils.getPathForFile(file) || '') : ''; }
    catch (e) { return ''; }
  },
  copyFileFromPath: (id, srcPath) => ipcRenderer.invoke('ctc:copy-file-from-path', { id, srcPath }),
  saveDoc: (id, bytes) => ipcRenderer.invoke('ctc:save-doc', { id, bytes }),
  saveDocStart: (id, size) => ipcRenderer.invoke('ctc:save-doc-start', { id, size }),
  saveDocChunk: (tmpId, chunk) => ipcRenderer.invoke('ctc:save-doc-chunk', { tmpId, chunk }),
  saveDocFinish: (tmpId, id) => ipcRenderer.invoke('ctc:save-doc-finish', { tmpId, id }),
  saveDocAbort: (tmpId) => ipcRenderer.invoke('ctc:save-doc-abort', tmpId),
  getDocInfo: (id) => ipcRenderer.invoke('ctc:get-doc-info', id),
  getDocFileUrl: (id) => ipcRenderer.invoke('ctc:get-doc-file-url', id),
  readDocRange: (id, start, end) => ipcRenderer.invoke('ctc:read-doc-range', { id, start, end }),
  readDoc: (id) => ipcRenderer.invoke('ctc:read-doc', id),
  deleteDoc: (id) => ipcRenderer.invoke('ctc:delete-doc', id)
});
