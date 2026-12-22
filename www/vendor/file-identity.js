/* Cover to Cover — Centralized File Identity & Deduplication Service
 * Pure JS, zero external dependencies, works in Browser, Electron, Android WebView, and Node.js.
 * Provides:
 *  - Streaming FIPS 180-4 SHA-256 over Blob slices or chunk callbacks (bounded RAM for 1 GB+ files)
 *  - Normalized filename & logical destination keying
 *  - Duplicate detection (blocks duplicates within same destination; allows cross-unit reuse)
 *  - Duplicate audit report & safe, reversible merge planner preserving annotations/notes/metadata
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtcFileIdentity = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB bounded read window
  const SUBTLE_MAX_BYTES = 16 * 1024 * 1024;   // Use native WebCrypto directly up to 16 MiB

  // FIPS 180-4 SHA-256 constants
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);

  function createSha256() {
    const H = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ]);
    const W = new Uint32Array(64);
    const buf = new Uint8Array(64);
    let bufLen = 0;
    let totalBytes = 0;

    function compress(block, offset) {
      for (let i = 0; i < 16; i++) {
        const j = offset + i * 4;
        W[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
      }
      for (let i = 16; i < 64; i++) {
        const w15 = W[i - 15], w2 = W[i - 2];
        const s0 = (((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)) >>> 0;
        const s1 = (((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)) >>> 0;
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
      }
      let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (let i = 0; i < 64; i++) {
        const S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
        const ch = ((e & f) ^ ((~e) & g)) >>> 0;
        const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
        const S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
        const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
      H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }

    return {
      update(chunk) {
        const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        totalBytes += data.byteLength;
        let offset = 0;
        if (bufLen > 0) {
          const take = Math.min(64 - bufLen, data.byteLength);
          buf.set(data.subarray(0, take), bufLen);
          bufLen += take;
          offset += take;
          if (bufLen === 64) {
            compress(buf, 0);
            bufLen = 0;
          }
        }
        while (offset + 64 <= data.byteLength) {
          compress(data, offset);
          offset += 64;
        }
        if (offset < data.byteLength) {
          buf.set(data.subarray(offset), 0);
          bufLen = data.byteLength - offset;
        }
        return this;
      },
      digestHex() {
        const bitLen = totalBytes * 8;
        const hi = Math.floor(bitLen / 0x100000000) >>> 0;
        const lo = bitLen >>> 0;
        buf[bufLen++] = 0x80;
        if (bufLen > 56) {
          while (bufLen < 64) buf[bufLen++] = 0;
          compress(buf, 0);
          bufLen = 0;
        }
        while (bufLen < 56) buf[bufLen++] = 0;
        buf[56] = (hi >>> 24) & 0xff; buf[57] = (hi >>> 16) & 0xff;
        buf[58] = (hi >>> 8) & 0xff;  buf[59] = hi & 0xff;
        buf[60] = (lo >>> 24) & 0xff; buf[61] = (lo >>> 16) & 0xff;
        buf[62] = (lo >>> 8) & 0xff;  buf[63] = lo & 0xff;
        compress(buf, 0);
        let hex = '';
        for (let i = 0; i < 8; i++) hex += H[i].toString(16).padStart(8, '0');
        return hex;
      }
    };
  }

  function hexFromBuffer(ab) {
    const bytes = new Uint8Array(ab);
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
    return out;
  }

  async function sha256Bytes(data) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function' && u8.byteLength <= SUBTLE_MAX_BYTES) {
      const digest = await crypto.subtle.digest('SHA-256', u8);
      return hexFromBuffer(digest);
    }
    return createSha256().update(u8).digestHex();
  }

  /**
   * Streaming SHA-256 for Blob/File without loading the full file into memory.
   */
  async function streamSha256(fileOrBlob, opts) {
    opts = opts || {};
    const chunkBytes = Math.max(64 * 1024, Math.min(8 * 1024 * 1024, Number(opts.chunkBytes) || DEFAULT_CHUNK_BYTES));
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const signal = opts.signal || null;

    if (!fileOrBlob) return '';
    if (fileOrBlob instanceof ArrayBuffer || ArrayBuffer.isView(fileOrBlob)) {
      return sha256Bytes(fileOrBlob instanceof ArrayBuffer ? fileOrBlob : new Uint8Array(fileOrBlob.buffer, fileOrBlob.byteOffset, fileOrBlob.byteLength));
    }
    const size = Number(fileOrBlob.size || 0);
    if (size === 0) return 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

    // Small file fast path with WebCrypto
    if (size <= SUBTLE_MAX_BYTES && typeof fileOrBlob.arrayBuffer === 'function' &&
        typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
      const ab = await fileOrBlob.arrayBuffer();
      if (onProgress) onProgress(size, size);
      return hexFromBuffer(await crypto.subtle.digest('SHA-256', ab));
    }

    const hasher = createSha256();
    let offset = 0;
    while (offset < size) {
      if (signal && signal.aborted) {
        const err = new Error('Hash cancelled');
        err.name = 'AbortError';
        throw err;
      }
      const end = Math.min(size, offset + chunkBytes);
      const slice = fileOrBlob.slice(offset, end);
      const ab = await slice.arrayBuffer();
      hasher.update(new Uint8Array(ab));
      offset = end;
      if (onProgress) onProgress(offset, size);
      // Yield to event loop between chunks on large files so UI stays responsive
      if (offset < size) await new Promise(r => setTimeout(r, 0));
    }
    return hasher.digestHex();
  }

  /**
   * Stream SHA-256 via an arbitrary async range reader (e.g., Electron IPC readDocRange or Android readDocChunk).
   */
  async function streamSha256Range(size, readRangeFn, opts) {
    opts = opts || {};
    const total = Number(size || 0);
    if (total <= 0) return 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const chunkBytes = Math.max(64 * 1024, Math.min(2 * 1024 * 1024, Number(opts.chunkBytes) || (1024 * 1024)));
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const signal = opts.signal || null;
    const hasher = createSha256();
    let offset = 0;
    while (offset < total) {
      if (signal && signal.aborted) {
        const err = new Error('Hash cancelled');
        err.name = 'AbortError';
        throw err;
      }
      const len = Math.min(chunkBytes, total - offset);
      const chunk = await readRangeFn(offset, len);
      if (!chunk || !chunk.byteLength) throw new Error('Unexpected empty chunk while hashing file');
      hasher.update(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
      offset += chunk.byteLength;
      if (onProgress) onProgress(offset, total);
      if (offset < total) await new Promise(r => setTimeout(r, 0));
    }
    return hasher.digestHex();
  }

  function normalizeName(name) {
    return String(name || '')
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      .normalize('NFKC')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function normalizePath(p) {
    return String(p || '')
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/+/g, '/')
      .trim()
      .toLowerCase();
  }

  function normalizeMime(mime, name) {
    const m = String(mime || '').trim().toLowerCase();
    if (m && m !== 'application/octet-stream') return m;
    const ext = (normalizeName(name).match(/\.([a-z0-9]+)$/) || [])[1] || '';
    const map = {
      pdf: 'application/pdf',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ppt: 'application/vnd.ms-powerpoint',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      csv: 'text/csv',
      rtf: 'application/rtf',
      odt: 'application/vnd.oasis.opendocument.text',
      ods: 'application/vnd.oasis.opendocument.spreadsheet',
      odp: 'application/vnd.oasis.opendocument.presentation',
      txt: 'text/plain',
      md: 'text/markdown',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      gif: 'image/gif',
      svg: 'image/svg+xml'
    };
    return map[ext] || m || 'application/octet-stream';
  }

  /**
   * Canonical key for a logical attachment destination.
   * Same physical document MAY legitimately live in two different units/topics,
   * but MUST NOT be duplicated inside the same unit+topic (or both unsorted).
   */
  function destinationKey(dest) {
    if (!dest) return 'lib:unsorted';
    const u = dest.unit ? String(dest.unit).trim() : '';
    const t = dest.topicId ? String(dest.topicId).trim() : '';
    if (u && t) return `unit:${u}|topic:${t}`;
    if (u) return `unit:${u}|topic:__none__`;
    return 'lib:unsorted';
  }

  /**
   * Content identity key: primary is SHA-256; fallback is normalized name + exact byte size.
   */
  function contentKey(rec) {
    if (!rec) return '';
    const h = String(rec.sha256 || '').trim().toLowerCase();
    if (/^[a-f0-9]{64}$/.test(h)) return `sha256:${h}`;
    const sz = Number(rec.size || 0);
    const nn = normalizeName(rec.normName || rec.name || rec.path || '');
    if (nn && sz > 0) return `meta:${nn}|${sz}`;
    return '';
  }

  function hasStrongHash(rec) {
    return !!(rec && /^[a-f0-9]{64}$/.test(String(rec.sha256 || '').trim().toLowerCase()));
  }

  /**
   * Check whether a candidate file already exists:
   *  - returns { duplicate, reusable, matchType }
   *    duplicate: existing FileRec in the SAME logical destination (MUST NOT create a new attachment)
   *    reusable:  existing FileRec with SAME content in ANY destination (reuse blob/hash/cloudPath)
   */
  function checkAttachment(files, candidate, dest) {
    const list = Array.isArray(files) ? files : [];
    const targetDest = destinationKey(dest || candidate);
    const candHash = String(candidate && candidate.sha256 || '').trim().toLowerCase();
    const candSize = Number(candidate && candidate.size || 0);
    const candName = normalizeName(candidate && (candidate.normName || candidate.name || candidate.path));
    const candFolder = candidate && candidate.folderId ? String(candidate.folderId) : '';
    const candPath = candidate && candidate.path ? normalizePath(candidate.path) : '';

    let duplicate = null;
    let reusable = null;
    let matchType = null;

    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      if (!f) continue;
      if (candidate && candidate.id && f.id === candidate.id) {
        return { duplicate: f, reusable: f, matchType: 'id', destination: targetDest };
      }

      const fHash = String(f.sha256 || '').trim().toLowerCase();
      const fSize = Number(f.size || 0);
      const fName = normalizeName(f.normName || f.name || f.path);
      const fDest = destinationKey(f);

      let isSameContent = false;
      let kind = null;

      if (candHash && /^[a-f0-9]{64}$/.test(candHash) && fHash && fHash === candHash) {
        isSameContent = true;
        kind = 'sha256';
      } else if (candFolder && f.folderId === candFolder && candPath && normalizePath(f.path) === candPath) {
        isSameContent = true;
        kind = 'folder-path';
      } else if (!candHash || !fHash) {
        // Fallback when either side doesn't yet have SHA-256: exact normalized filename + exact byte size
        if (candName && candSize > 0 && fName === candName && fSize === candSize) {
          isSameContent = true;
          kind = 'name-size';
        }
      }

      if (!isSameContent) continue;

      if (!reusable || (kind === 'sha256' && matchType !== 'sha256')) {
        reusable = f;
        if (!duplicate) matchType = kind;
      }

      // Same logical destination -> duplicate!
      if (fDest === targetDest) {
        duplicate = f;
        matchType = kind;
        if (kind === 'sha256') break; // Strongest possible match
      }
      // Also catch folder-auto-discovered copy of an already-unsorted manual upload (or same folder/path)
      if (!duplicate && kind === 'folder-path') {
        duplicate = f;
        matchType = kind;
      }
    }

    return { duplicate, reusable, matchType, destination: targetDest };
  }

  /**
   * Build a read-only audit report of existing duplicates in S.files.
   * Never modifies or deletes anything.
   */
  function auditDuplicates(files) {
    const list = Array.isArray(files) ? files : [];
    const byDestAndContent = new Map();
    const byContent = new Map();

    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      if (!f) continue;
      const ck = contentKey(f);
      if (!ck) continue;
      const dk = destinationKey(f);
      const combo = `${dk}||${ck}`;

      if (!byDestAndContent.has(combo)) byDestAndContent.set(combo, []);
      byDestAndContent.get(combo).push(f);

      if (!byContent.has(ck)) byContent.set(ck, []);
      byContent.get(ck).push(f);
    }

    const duplicateGroups = [];
    let redundantCount = 0;
    for (const [key, items] of byDestAndContent.entries()) {
      if (items.length <= 1) continue;
      const [destination, contentId] = key.split('||');
      // Choose canonical keeper: prefer one with sha256, cloudPath/driveFileId, local copy, annotations/pos
      const ranked = items.slice().sort((a, b) => scoreKeeper(b) - scoreKeeper(a));
      duplicateGroups.push({
        destination,
        contentId,
        keep: ranked[0],
        duplicates: ranked.slice(1),
        matchType: contentId.startsWith('sha256:') ? 'sha256' : 'name-size'
      });
      redundantCount += ranked.length - 1;
    }

    const crossUnitShares = [];
    for (const [ck, items] of byContent.entries()) {
      const dests = new Set(items.map(destinationKey));
      if (dests.size > 1) {
        crossUnitShares.push({ contentId: ck, destinations: Array.from(dests), count: items.length });
      }
    }

    return {
      totalFiles: list.length,
      duplicateGroupCount: duplicateGroups.length,
      redundantCount,
      duplicateGroups,
      crossUnitShares
    };
  }

  function scoreKeeper(f) {
    let s = 0;
    if (hasStrongHash(f)) s += 100;
    if (f.cloudPath) s += 50;
    if (f.driveFileId) s += 40;
    if (f.source === 'copy' || f.source === 'electron' || f.source === 'saf') s += 30;
    if (f.pos && f.pos.v > 0) s += 20;
    if (Array.isArray(f.bookmarks) && f.bookmarks.length) s += 15;
    if (f.nativePath || f.uri) s += 10;
    if (f.lastModified) s += 1;
    return s;
  }

  /**
   * Pure merge planner for a single duplicate group:
   * Preserves newest reading position, merged bookmarks, sha256, cloud references, and returns
   * { mergedRecord, removeIds, annotationSourceIds, backupSnapshot } so migration is reversible.
   */
  function planMergeGroup(group) {
    if (!group || !group.keep || !Array.isArray(group.duplicates) || !group.duplicates.length) {
      return null;
    }
    const all = [group.keep, ...group.duplicates];
    const backupSnapshot = JSON.parse(JSON.stringify(all));
    const merged = JSON.parse(JSON.stringify(group.keep));

    for (const d of group.duplicates) {
      if (!merged.sha256 && d.sha256) merged.sha256 = d.sha256;
      if (!merged.normName && d.normName) merged.normName = d.normName;
      if (!merged.cloudPath && d.cloudPath) merged.cloudPath = d.cloudPath;
      if (!merged.driveFileId && d.driveFileId) merged.driveFileId = d.driveFileId;
      if (!merged.nativePath && d.nativePath) merged.nativePath = d.nativePath;
      if (!merged.uri && d.uri) merged.uri = d.uri;
      if (!merged.folderId && d.folderId) merged.folderId = d.folderId;
      if (!merged.totalPages && d.totalPages) merged.totalPages = d.totalPages;
      if ((!merged.pos || (d.posUpdatedAt || 0) > (merged.posUpdatedAt || 0)) && d.pos) {
        merged.pos = d.pos;
        merged.posUpdatedAt = d.posUpdatedAt || Date.now();
      }
      if ((d.progressMs || 0) > (merged.progressMs || 0)) merged.progressMs = d.progressMs;
      if (Array.isArray(d.bookmarks) && d.bookmarks.length) {
        const seen = new Set((merged.bookmarks || []).map(b => JSON.stringify(b)));
        merged.bookmarks = merged.bookmarks || [];
        for (const b of d.bookmarks) {
          const bk = JSON.stringify(b);
          if (!seen.has(bk)) { seen.add(bk); merged.bookmarks.push(b); }
        }
      }
    }

    return {
      mergedRecord: merged,
      keepId: merged.id,
      removeIds: group.duplicates.map(d => d.id),
      annotationSourceIds: group.duplicates.map(d => d.id),
      backupSnapshot
    };
  }

  /**
   * Merge annotation documents non-destructively (union of annotations by id per page).
   */
  function mergeAnnotations(keepAnns, dupAnns) {
    const out = {
      fileId: (keepAnns && keepAnns.fileId) || (dupAnns && dupAnns.fileId) || '',
      updatedAt: Math.max(Number(keepAnns && keepAnns.updatedAt || 0), Number(dupAnns && dupAnns.updatedAt || 0), Date.now()),
      pages: {}
    };
    const allPages = new Set([
      ...Object.keys((keepAnns && keepAnns.pages) || {}),
      ...Object.keys((dupAnns && dupAnns.pages) || {})
    ]);
    for (const p of allPages) {
      const seen = new Set();
      const merged = [];
      for (const src of [keepAnns, dupAnns]) {
        const items = (src && src.pages && Array.isArray(src.pages[p])) ? src.pages[p] : [];
        for (const item of items) {
          if (!item) continue;
          const id = item.id || JSON.stringify(item);
          if (seen.has(id)) continue;
          seen.add(id);
          merged.push(item);
        }
      }
      if (merged.length) out.pages[p] = merged;
    }
    return out;
  }

  /**
   * Apply lightweight identity fields to a FileRec before saving.
   */
  function stampIdentity(rec, extra) {
    extra = extra || {};
    const name = extra.name || rec.name || rec.path || '';
    const out = Object.assign({}, rec, {
      normName: normalizeName(name),
      type: normalizeMime(extra.type || rec.type, name),
      size: Number(extra.size != null ? extra.size : (rec.size || 0))
    });
    if (extra.sha256 && /^[a-f0-9]{64}$/i.test(extra.sha256)) {
      out.sha256 = extra.sha256.toLowerCase();
    }
    return out;
  }

  return {
    DEFAULT_CHUNK_BYTES,
    createSha256,
    sha256Bytes,
    streamSha256,
    streamSha256Range,
    normalizeName,
    normalizePath,
    normalizeMime,
    destinationKey,
    contentKey,
    hasStrongHash,
    checkAttachment,
    auditDuplicates,
    planMergeGroup,
    mergeAnnotations,
    stampIdentity
  };
});
