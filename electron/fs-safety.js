'use strict';
const fs = require('fs');
const path = require('path');

const SPACE_ERROR_MESSAGE = 'Not enough free storage on this device. Free up space and try again.';
const DEFAULT_FS_MARGIN_BYTES = 4 * 1024 * 1024;

/**
 * Convert low-level filesystem errors into clear, actionable messages so large
 * imports never surface raw ENOSPC/EACCES strings (or fail silently).
 */
function formatFsError(err, fallback) {
  const code = String((err && err.code) || '');
  const msg = String((err && err.message) || err || '');
  const low = (code + ' ' + msg).toLowerCase();
  if (code === 'ENOSPC' || code === 'EDQUOT' || /no space left|not enough (free )?(disk )?space|disk full|quota exceeded|insufficient storage/.test(low)) {
    return new Error(SPACE_ERROR_MESSAGE);
  }
  if (code === 'EACCES' || code === 'EPERM' || /permission denied/.test(low)) {
    return new Error('Permission denied while storing the file. Choose a writable location and try again.');
  }
  if (code === 'ENOENT' || /no such file/.test(low)) {
    return new Error('The file could not be found. It may have been moved or removed.');
  }
  if (/interrupted|aborted|cancel/.test(low)) {
    return new Error('Import was interrupted. Please try again.');
  }
  return new Error(msg || fallback || 'Could not store the file. Check free storage and try again.');
}

/**
 * Best-effort free disk check before starting a large streamed copy.
 * Returns true when statfs is unavailable so callers still rely on write errors.
 */
async function hasFreeSpace(dir, requiredBytes, marginBytes) {
  const need = Number(requiredBytes);
  if (!dir || !Number.isFinite(need) || need <= 0) return true;
  try {
    if (typeof fs.promises.statfs !== 'function') return true;
    const st = await fs.promises.statfs(dir);
    const blockSize = Number(st.bsize || 4096);
    const availBlocks = Number(st.bavail != null ? st.bavail : st.bfree);
    if (!Number.isFinite(availBlocks) || availBlocks <= 0) return true;
    const avail = availBlocks * blockSize;
    const margin = Number.isFinite(Number(marginBytes)) ? Number(marginBytes) : DEFAULT_FS_MARGIN_BYTES;
    return avail >= need + margin;
  } catch (_) {
    return true;
  }
}

/**
 * Remove leftover *.tmp files from interrupted copies/uploads. Called at startup
 * with maxAgeMs=0 so files from a previous crashed session are cleaned up.
 */
async function cleanupStaleTempFiles(dir, maxAgeMs, now) {
  if (!dir) return 0;
  const maxAge = Number.isFinite(Number(maxAgeMs)) ? Number(maxAgeMs) : 60 * 60 * 1000;
  const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  let removed = 0;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (_) {
    return 0;
  }
  for (const ent of entries) {
    if (!ent || !ent.isFile() || !ent.name.endsWith('.tmp')) continue;
    const full = path.join(dir, ent.name);
    try {
      const st = await fs.promises.stat(full);
      if (maxAge <= 0 || (current - st.mtimeMs) > maxAge) {
        await fs.promises.unlink(full);
        removed++;
      }
    } catch (_) {}
  }
  return removed;
}

module.exports = {
  SPACE_ERROR_MESSAGE,
  DEFAULT_FS_MARGIN_BYTES,
  formatFsError,
  hasFreeSpace,
  cleanupStaleTempFiles
};
