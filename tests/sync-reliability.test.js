'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const rootDir = path.resolve(__dirname, '..');
const SUPABASE_URL = 'https://example.supabase.co';
const TUS_CHUNK = 2 * 1024 * 1024;
const FIFTY_MIB = 50 * 1024 * 1024;
const ONE_GIB = 1024 * 1024 * 1024;
const DRIVE_TOKEN_KEY = 'reading-tracker.gdrive-token.v1';

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const sha256Hex = (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');

async function waitFor(fn, { timeout = 2500, interval = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) {
      lastErr = e;
    }
    await tick(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear()
  };
}

function makeAppState(overrides = {}) {
  return {
    units: [],
    topics: [],
    files: [],
    folders: [],
    reminders: [],
    settings: { dwellMin: 15, sound: 'system', vibrate: 'default', snoozeMin: 5, theme: 'hunter' },
    sample: false,
    last: null,
    ...overrides
  };
}

function makeMockFile(textOrBytes, name = 'document.pdf', type = 'application/pdf') {
  const u8 = typeof textOrBytes === 'string'
    ? new TextEncoder().encode(textOrBytes)
    : new Uint8Array(textOrBytes);
  return {
    name,
    type,
    size: u8.byteLength,
    async arrayBuffer() {
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    },
    slice(start = 0, end = u8.byteLength) {
      const part = u8.slice(start, end);
      return {
        size: part.byteLength,
        async arrayBuffer() { return part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength); }
      };
    }
  };
}

function bytesOfSize(size, seed = 7) {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + seed) & 255;
  return out;
}

function createFakeIndexedDB() {
  const databases = new Map();

  function makeDb(name, entry) {
    const db = {
      name,
      version: entry.version,
      objectStoreNames: {
        contains: (storeName) => entry.stores.has(storeName),
        get length() { return entry.stores.size; }
      },
      createObjectStore: (storeName) => {
        if (!entry.stores.has(storeName)) entry.stores.set(storeName, new Map());
        return {};
      },
      close: () => {},
      transaction: (storeName) => {
        if (!entry.stores.has(storeName)) entry.stores.set(storeName, new Map());
        const map = entry.stores.get(storeName);
        const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
        const ops = [];
        const store = {
          get: (key) => {
            const req = { result: undefined, error: null };
            ops.push(() => {
              req.result = map.has(key) ? clone(map.get(key)) : undefined;
            });
            return req;
          },
          put: (value, key) => {
            const snap = clone(value);
            ops.push(() => { map.set(key, snap); });
            return {};
          },
          delete: (key) => {
            ops.push(() => { map.delete(key); });
            return {};
          }
        };
        tx.objectStore = () => store;
        queueMicrotask(() => {
          try {
            for (const op of ops) op();
          } catch (e) {
            tx.error = e;
            if (tx.onerror) tx.onerror({ target: tx });
            return;
          }
          if (tx.oncomplete) tx.oncomplete({ target: tx });
        });
        return tx;
      }
    };
    return db;
  }

  function open(name, version) {
    const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try {
        let entry = databases.get(name);
        let needsUpgrade = false;
        const requested = Number(version) || 0;
        if (!entry) {
          const initialVersion = requested || 1;
          entry = { version: initialVersion, stores: new Map() };
          databases.set(name, entry);
          needsUpgrade = true;
        } else if (requested && requested > entry.version) {
          entry.version = requested;
          needsUpgrade = true;
        } else if (requested && requested < entry.version) {
          const err = new Error(`Version ${requested} is older than current ${entry.version}`);
          err.name = 'VersionError';
          req.error = err;
          if (req.onerror) req.onerror({ target: req });
          return;
        }
        const db = makeDb(name, entry);
        req.result = db;
        if (needsUpgrade && req.onupgradeneeded) req.onupgradeneeded({ target: req });
        if (req.onsuccess) req.onsuccess({ target: req });
      } catch (e) {
        req.error = e;
        if (req.onerror) req.onerror({ target: req });
      }
    });
    return req;
  }

  function seedMeta(value) {
    let entry = databases.get('reading-tracker-sync');
    if (!entry) {
      entry = { version: 2, stores: new Map() };
      databases.set('reading-tracker-sync', entry);
    }
    entry.version = Math.max(entry.version, 2);
    if (!entry.stores.has('meta')) entry.stores.set('meta', new Map());
    entry.stores.get('meta').set('state', clone(value));
  }

  function getStoredMeta() {
    const entry = databases.get('reading-tracker-sync');
    if (!entry || !entry.stores.has('meta')) return null;
    const map = entry.stores.get('meta');
    return map.has('state') ? clone(map.get('state')) : null;
  }

  return {
    indexedDB: { open, deleteDatabase: (name) => { databases.delete(name); } },
    seedMeta,
    getStoredMeta
  };
}

function copyBytes(data) {
  return (async () => {
    if (data == null) return new Uint8Array(0);
    if (typeof data === 'string') return new TextEncoder().encode(data);
    if (typeof data.arrayBuffer === 'function' && typeof data.length !== 'number') {
      return new Uint8Array(await data.arrayBuffer());
    }
    const len = Number(data.byteLength != null ? data.byteLength : data.length) || 0;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = Number(data[i]) || 0;
    return out;
  })();
}

function makeSupabaseSession(user) {
  return {
    user,
    access_token: `token-${user.id}`,
    refresh_token: `refresh-${user.id}`,
    expires_at: Math.floor(Date.now() / 1000) + 3600
  };
}

function createMockBackend({ activeUser = null, quota = { subscription_tier: 'free', quota_bytes: ONE_GIB, used_bytes: 0 } } = {}) {
  const tables = new Map();
  const storageObjects = new Map();
  const driveFiles = new Map([['folder-1', { id: 'folder-1', name: 'Cover to Cover Library', mimeType: 'application/vnd.google-apps.folder' }]]);
  const log = {
    selects: [], upserts: [], updates: [], deletes: [], rpc: [],
    storageUploads: [], storageRemoves: [], storageDownloads: [], appliedReadEvents: []
  };
  const controls = {
    beforeQuery: null,
    beforeRpc: null,
    beforeStorageUpload: null,
    beforeStorageRemove: null,
    beforeStorageDownload: null,
    beforeDriveUpload: null,
    quota: { ...quota },
    signInUser: null,
    signInError: null
  };
  let activeSession = activeUser ? makeSupabaseSession(activeUser) : null;
  let driveSeq = 0;
  const authListeners = [];

  function tableMap(table) {
    if (!tables.has(table)) tables.set(table, new Map());
    return tables.get(table);
  }

  function rowKey(table, row) {
    if (table === 'user_profiles') return row.user_id;
    if (table === 'file_annotations') return row.file_id;
    return row.id;
  }

  function applyFilter(row, f) {
    const value = row[f.col];
    if (f.type === 'eq') return value === f.val;
    if (f.type === 'neq') return value !== f.val;
    if (f.type === 'in') return f.vals.includes(value);
    if (f.type === 'is') return f.val === null ? (value === null || value === undefined) : value === f.val;
    return true;
  }

  function matchesFilters(row, filters) {
    return filters.every((f) => applyFilter(row, f));
  }

  function createQuery(table) {
    let op = 'select';
    let payload = null;
    let singleMode = null;
    const filters = [];
    const orderBy = [];
    let limitN = null;

    async function exec() {
      try {
        if (controls.beforeQuery) {
          const err = await controls.beforeQuery({
            op, table, payload: clone(payload),
            filters: filters.map((f) => ({ ...f, vals: f.vals ? [...f.vals] : undefined }))
          });
          if (err) return { data: null, error: err };
        }
        const map = tableMap(table);
        if (op === 'select') {
          let rows = [...map.values()].filter((r) => matchesFilters(r, filters)).map(clone);
          for (let i = orderBy.length - 1; i >= 0; i--) {
            const { col, ascending } = orderBy[i];
            rows.sort((a, b) => {
              const av = a[col], bv = b[col];
              if (av === bv) return 0;
              const cmp = av > bv ? 1 : -1;
              return ascending ? cmp : -cmp;
            });
          }
          if (limitN != null) rows = rows.slice(0, limitN);
          log.selects.push({ table, filters: clone(filters) });
          if (singleMode) return { data: rows[0] || null, error: null };
          return { data: rows, error: null };
        }
        if (op === 'upsert' || op === 'insert') {
          const inputRows = Array.isArray(payload) ? payload : [payload];
          const stored = [];
          for (const raw of inputRows) {
            if (!raw) continue;
            const row = clone(raw);
            const key = rowKey(table, row);
            const existing = op === 'upsert' ? map.get(key) : null;
            const next = existing ? { ...existing, ...row } : row;
            map.set(key, next);
            stored.push(clone(next));
          }
          log.upserts.push({ table, rows: stored, op });
          if (singleMode) return { data: stored[0] || null, error: null };
          return { data: stored, error: null };
        }
        if (op === 'update') {
          const matched = [...map.values()].filter((r) => matchesFilters(r, filters));
          for (const row of matched) {
            Object.assign(row, clone(payload));
            log.updates.push({ table, id: rowKey(table, row), patch: clone(payload) });
          }
          return { data: null, error: null };
        }
        if (op === 'delete') {
          const matched = [...map.entries()].filter(([, r]) => matchesFilters(r, filters));
          for (const [k, row] of matched) {
            map.delete(k);
            log.deletes.push({ table, id: rowKey(table, row) });
          }
          return { data: null, error: null };
        }
        return { data: null, error: new Error(`Unsupported query op ${op}`) };
      } catch (e) {
        return { data: null, error: e };
      }
    }

    const builder = {
      select: () => builder,
      upsert: (rows) => { op = 'upsert'; payload = rows; return builder; },
      insert: (rows) => { op = 'insert'; payload = rows; return builder; },
      update: (patch) => { op = 'update'; payload = patch; return builder; },
      delete: () => { op = 'delete'; return builder; },
      eq: (col, val) => { filters.push({ type: 'eq', col, val }); return builder; },
      neq: (col, val) => { filters.push({ type: 'neq', col, val }); return builder; },
      in: (col, vals) => { filters.push({ type: 'in', col, vals: Array.isArray(vals) ? [...vals] : [] }); return builder; },
      is: (col, val) => { filters.push({ type: 'is', col, val }); return builder; },
      order: (col, opts) => { orderBy.push({ col, ascending: !opts || opts.ascending !== false }); return builder; },
      limit: (n) => { limitN = Number(n); return builder; },
      maybeSingle: () => { singleMode = 'maybe'; return exec(); },
      single: () => { singleMode = 'single'; return exec(); },
      then: (onFulfilled, onRejected) => exec().then(onFulfilled, onRejected),
      catch: (onRejected) => exec().catch(onRejected),
      finally: (onFinally) => exec().finally(onFinally)
    };
    return builder;
  }

  const client = {
    auth: {
      onAuthStateChange: (cb) => {
        authListeners.push(cb);
        return { data: { subscription: { unsubscribe: () => { const i = authListeners.indexOf(cb); if (i >= 0) authListeners.splice(i, 1); } } } };
      },
      getSession: async () => ({ data: { session: activeSession ? clone(activeSession) : null }, error: null }),
      refreshSession: async () => ({ data: { session: activeSession ? clone(activeSession) : null }, error: null }),
      signOut: async () => {
        activeSession = null;
        return { error: null };
      },
      signInWithPassword: async ({ email }) => {
        if (controls.signInError) return { data: { user: null, session: null }, error: controls.signInError };
        const user = controls.signInUser || { id: 'user-default', email: email || 'default@example.com', app_metadata: { provider: 'email' }, user_metadata: {} };
        activeSession = makeSupabaseSession(user);
        return { data: { user, session: clone(activeSession) }, error: null };
      },
      signUp: async ({ email }) => ({ data: { user: { id: 'signup-user', email }, session: null }, error: null }),
      signInWithOAuth: async () => ({ data: { url: 'https://example.supabase.co/auth/v1/authorize?provider=google' }, error: null }),
      exchangeCodeForSession: async () => ({ data: { user: null, session: null }, error: new Error('not implemented in mock') }),
      signInWithIdToken: async () => ({ data: { user: null, session: null }, error: new Error('not implemented in mock') })
    },
    from: (table) => createQuery(table),
    rpc: async (name, params = {}) => {
      log.rpc.push({ name, params: clone(params) });
      try {
        if (controls.beforeRpc) {
          const err = await controls.beforeRpc({ name, params: clone(params) });
          if (err) return { data: null, error: err };
        }
        if (name === 'ensure_user_profile') {
          const uid = activeSession && activeSession.user ? activeSession.user.id : 'anonymous';
          const rows = tableMap('user_profiles');
          let row = rows.get(uid);
          if (!row) {
            row = {
              user_id: uid,
              email: activeSession && activeSession.user ? activeSession.user.email : '',
              display_name: params.p_display_name || '',
              avatar_url: params.p_avatar_url || '',
              storage_provider: 'supabase',
              updated_at: new Date().toISOString()
            };
            rows.set(uid, row);
          }
          return { data: clone(row), error: null };
        }
        if (name === 'get_storage_quota_status') {
          return {
            data: {
              subscription_tier: controls.quota.subscription_tier || 'free',
              quota_bytes: Number(controls.quota.quota_bytes) || ONE_GIB,
              used_bytes: Number(controls.quota.used_bytes) || 0
            },
            error: null
          };
        }
        if (name === 'register_device_login') return { data: { is_new_device: false, alert_id: null }, error: null };
        if (name === 'apply_topic_read_event') {
          log.appliedReadEvents.push(clone(params));
          const row = tableMap('topics').get(params.p_topic_id);
          if (row) {
            row.reads = Math.max(0, (Number(row.reads) || 0) + (Number(params.p_delta) || 0));
            row.device_counts = { ...(row.device_counts || {}) };
            row.device_counts[params.p_device_id] = Math.max(0, (Number(row.device_counts[params.p_device_id]) || 0) + (Number(params.p_delta) || 0));
          }
          return { data: { ok: true }, error: null };
        }
        return { data: null, error: null };
      } catch (e) {
        return { data: null, error: e };
      }
    },
    storage: {
      from: (bucket) => ({
        upload: async (path, data, opts = {}) => {
          const bytes = await copyBytes(data);
          log.storageUploads.push({ bucket, path, size: bytes.byteLength, opts: clone(opts) });
          try {
            if (controls.beforeStorageUpload) {
              const err = await controls.beforeStorageUpload({ bucket, path, bytes, opts });
              if (err) return { data: null, error: err };
            }
            storageObjects.set(`${bucket}:${path}`, bytes);
            return { data: { path, fullPath: `${bucket}/${path}` }, error: null };
          } catch (e) {
            return { data: null, error: e };
          }
        },
        download: async (path) => {
          log.storageDownloads.push({ bucket, path });
          try {
            if (controls.beforeStorageDownload) {
              const err = await controls.beforeStorageDownload({ bucket, path });
              if (err) return { data: null, error: err };
            }
            const bytes = storageObjects.get(`${bucket}:${path}`);
            if (!bytes) return { data: null, error: new Error('Object not found') };
            return { data: new Blob([bytes]), error: null };
          } catch (e) {
            return { data: null, error: e };
          }
        },
        remove: async (paths) => {
          const list = Array.isArray(paths) ? paths : [paths];
          log.storageRemoves.push({ bucket, paths: [...list] });
          try {
            if (controls.beforeStorageRemove) {
              const err = await controls.beforeStorageRemove({ bucket, paths: list });
              if (err) return { data: null, error: err };
            }
            for (const p of list) storageObjects.delete(`${bucket}:${p}`);
            return { data: list.map((p) => ({ name: p })), error: null };
          } catch (e) {
            return { data: null, error: e };
          }
        }
      })
    },
    channel: () => ({ on: function () { return this; }, subscribe: () => ({}) }),
    removeChannel: () => {}
  };

  return {
    client,
    controls,
    log,
    tables,
    storageObjects,
    driveFiles,
    getActiveSession: () => (activeSession ? clone(activeSession) : null),
    setActiveUser: (user) => { activeSession = user ? makeSupabaseSession(user) : null; },
    seed: (table, rows) => {
      const map = tableMap(table);
      for (const row of Array.isArray(rows) ? rows : [rows]) map.set(rowKey(table, row), clone(row));
    },
    getRows: (table) => [...tableMap(table).values()].map(clone),
    getRow: (table, id) => {
      const map = tableMap(table);
      for (const row of map.values()) if (rowKey(table, row) === id) return clone(row);
      return null;
    },
    patchRow: (table, id, patch) => {
      const map = tableMap(table);
      for (const [k, row] of map.entries()) {
        if (rowKey(table, row) === id) {
          const next = { ...row, ...clone(patch) };
          map.set(k, next);
          return clone(next);
        }
      }
      return null;
    },
    nextDriveId: () => `drive-file-${++driveSeq}`
  };
}

function makeResponse(status = 200, body = '', headers = {}) {
  const values = new Map();
  for (const [k, v] of Object.entries(headers || {})) values.set(String(k).toLowerCase(), String(v));
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (values.has(String(name).toLowerCase()) ? values.get(String(name).toLowerCase()) : null) },
    text: async () => textBody,
    json: async () => (typeof body === 'string' ? JSON.parse(body || '{}') : clone(body)),
    blob: async () => new Blob([textBody])
  };
}

function headerValue(headers, name) {
  if (!headers) return '';
  const lower = String(name).toLowerCase();
  if (typeof headers.get === 'function') return headers.get(name) || '';
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === lower) return v == null ? '' : String(v);
  }
  return '';
}

function abortError() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function createMockFetch(backend) {
  const tus = {
    uploads: new Map(),
    seq: 0,
    log: [],
    driveUploads: [],
    driveRequests: [],
    onPost: null,
    onHead: null,
    onPatch: null,
    onDelete: null
  };

  async function fetchImpl(url, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const signal = options.signal;
    const isAborted = () => !!(signal && signal.aborted);
    const checkAbort = () => { if (isAborted()) throw abortError(); };

    if (url === `${SUPABASE_URL}/storage/v1/upload/resumable` && method === 'POST') {
      checkAbort();
      tus.log.push({ method, url });
      if (tus.onPost) {
        const r = await tus.onPost({ url, method, headers: options.headers, options });
        checkAbort();
        if (r && r.error) throw r.error;
        if (r && r.status) return makeResponse(r.status, r.body || '', r.headers || {});
      }
      const id = ++tus.seq;
      const relative = `/storage/v1/upload/resumable/tus-${id}`;
      const fullUrl = `${SUPABASE_URL}${relative}`;
      const length = Number(headerValue(options.headers, 'Upload-Length')) || 0;
      tus.uploads.set(fullUrl, {
        id, url: fullUrl, length, offset: 0, bytes: new Uint8Array(length),
        storagePath: null, metadataHeader: headerValue(options.headers, 'Upload-Metadata'), chunks: []
      });
      return makeResponse(201, '', { Location: relative, 'Tus-Resumable': '1.0.0' });
    }

    const tusPrefix = `${SUPABASE_URL}/storage/v1/upload/resumable/`;
    if (url.startsWith(tusPrefix)) {
      checkAbort();
      const upload = tus.uploads.get(url);
      if (method === 'HEAD') {
        tus.log.push({ method, url });
        if (tus.onHead) {
          const r = await tus.onHead({ upload, url, method, headers: options.headers });
          checkAbort();
          if (r && r.error) throw r.error;
          if (r && r.status) return makeResponse(r.status, r.body || '', r.headers || {});
        }
        if (!upload) return makeResponse(404, 'not found');
        return makeResponse(200, '', { 'Upload-Offset': String(upload.offset), 'Upload-Length': String(upload.length), 'Tus-Resumable': '1.0.0' });
      }
      if (method === 'PATCH') {
        const offset = Number(headerValue(options.headers, 'Upload-Offset'));
        const body = await copyBytes(options.body);
        if (tus.onPatch) {
          const r = await tus.onPatch({ upload, url, method, offset, body, bytes: body, headers: options.headers, signal });
          checkAbort();
          if (r && r.error) throw r.error;
          if (r && r.status) {
            tus.log.push({ method, url, offset, status: r.status });
            return makeResponse(r.status, r.body || '', r.headers || {});
          }
        }
        checkAbort();
        if (!upload) return makeResponse(404, 'upload not found');
        if (offset !== upload.offset) {
          tus.log.push({ method, url, offset, status: 409 });
          return makeResponse(409, 'offset mismatch', { 'Upload-Offset': String(upload.offset) });
        }
        upload.bytes.set(body, offset);
        upload.offset = offset + body.byteLength;
        upload.chunks.push({ offset, length: body.byteLength });
        tus.log.push({ method, url, offset, length: body.byteLength, newOffset: upload.offset, status: 204 });
        return makeResponse(204, '', { 'Upload-Offset': String(upload.offset), 'Tus-Resumable': '1.0.0' });
      }
      if (method === 'DELETE') {
        tus.log.push({ method, url });
        if (tus.onDelete) {
          const r = await tus.onDelete({ upload, url, method, headers: options.headers });
          checkAbort();
          if (r && r.error) throw r.error;
          if (r && r.status) return makeResponse(r.status, r.body || '', r.headers || {});
        }
        if (!upload) return makeResponse(404, 'not found');
        tus.uploads.delete(url);
        return makeResponse(204, '');
      }
      return makeResponse(405, 'method not allowed');
    }

    if (url === 'https://oauth2.googleapis.com/token') {
      return makeResponse(200, { access_token: 'drive-token-refreshed', expires_in: 3600 });
    }
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      checkAbort();
      const bytes = await copyBytes(options.body);
      tus.driveRequests.push({ method, url });
      const err = backend.controls.beforeDriveUpload ? await backend.controls.beforeDriveUpload({ url, bytes, headers: options.headers }) : null;
      if (err) throw err;
      const id = backend.nextDriveId();
      backend.driveFiles.set(id, { id, bytes, name: 'uploaded' });
      tus.driveUploads.push({ id, url, size: bytes.byteLength });
      return makeResponse(200, { id, size: bytes.byteLength });
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/files')) {
      tus.driveRequests.push({ method, url });
      if (method === 'GET' && url.includes('alt=media')) {
        const m = /\/files\/([^?]+)\?/.exec(url);
        const id = m ? decodeURIComponent(m[1]) : '';
        const file = backend.driveFiles.get(id);
        if (!file) return makeResponse(404, 'not found');
        return {
          ok: true, status: 200,
          headers: { get: (n) => (String(n).toLowerCase() === 'content-length' ? String(file.bytes.byteLength) : null) },
          blob: async () => new Blob([file.bytes]),
          json: async () => ({})
        };
      }
      if (method === 'GET') {
        const files = [...backend.driveFiles.values()].filter((f) => f.mimeType === 'application/vnd.google-apps.folder').map((f) => ({ id: f.id, name: f.name }));
        return makeResponse(200, { files });
      }
      if (method === 'POST') {
        return makeResponse(200, { id: 'folder-1', name: 'Cover to Cover Library' });
      }
    }
    return makeResponse(200, {});
  }

  fetchImpl.tus = tus;
  return fetchImpl;
}

function loadSyncHarness({
  backend = createMockBackend(),
  state = makeAppState(),
  storedMeta = null,
  online = true,
  driveToken = null,
  files = {},
  anns = {},
  tocs = {},
  aiConversations = []
} = {}) {
  const localStorage = makeMemoryStorage();
  if (driveToken) {
    localStorage.setItem(DRIVE_TOKEN_KEY, JSON.stringify({ token: driveToken, exp: Date.now() + 3600000, refreshToken: '', clientId: '' }));
  }
  const idb = createFakeIndexedDB();
  if (storedMeta) idb.seedMeta(storedMeta);
  const fetchImpl = createMockFetch(backend);
  const trackedTimeouts = new Set();
  const trackedIntervals = new Set();
  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout(() => { trackedTimeouts.delete(id); fn(...args); }, ms);
    if (typeof id.unref === 'function') id.unref();
    trackedTimeouts.add(id);
    return id;
  };
  const trackedClearTimeout = (id) => { trackedTimeouts.delete(id); clearTimeout(id); };
  const trackedSetInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args);
    if (typeof id.unref === 'function') id.unref();
    trackedIntervals.add(id);
    return id;
  };
  const trackedClearInterval = (id) => { trackedIntervals.delete(id); clearInterval(id); };

  let appState = clone(state);
  let aiState = clone(aiConversations);
  const fileStore = new Map(Object.entries(files));
  const annStore = new Map(Object.entries(anns).map(([k, v]) => [k, clone(v)]));
  const tocStore = new Map(Object.entries(tocs).map(([k, v]) => [k, clone(v)]));
  const metrics = { syncedStateChanges: 0, statusChanges: 0, readFileCalls: 0, savedBlobs: [], remapCalls: [] };

  const navigatorObj = {
    onLine: online,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0',
    platform: 'Win32'
  };
  const locationObj = {
    origin: 'https://covertocover.example',
    pathname: '/',
    hostname: 'covertocover.example',
    protocol: 'https:',
    search: '',
    hash: '',
    href: 'https://covertocover.example/'
  };

  const sandbox = {
    window: null,
    globalThis: null,
    self: null,
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    DOMException,
    Blob,
    File,
    crypto: globalThis.crypto,
    atob,
    btoa,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    localStorage,
    indexedDB: idb.indexedDB,
    fetch: fetchImpl,
    navigator: navigatorObj,
    document: {
      hidden: false,
      visibilityState: 'visible',
      title: 'Cover to Cover',
      head: { appendChild: () => {} },
      createElement: () => ({})
    },
    history: { replaceState: () => {} },
    location: locationObj,
    CTC_SUPABASE_CONFIG: {
      SUPABASE_URL,
      SUPABASE_ANON_KEY: 'sb_publishable_test_anon_key',
      CLOUD_FILE_MAX_BYTES: FIFTY_MIB,
      CLOUD_QUOTA_BYTES: ONE_GIB,
      APP_SCHEME: 'com.callifae.covertocover',
      ANDROID_REDIRECT_URI: 'com.callifae.covertocover://auth-callback',
      DESKTOP_LOOPBACK_PORTS: [48120, 48121, 48122],
      DESKTOP_LOOPBACK_PATH: '/oauth-callback',
      GOOGLE_OAUTH_SCOPES: 'openid email profile https://www.googleapis.com/auth/drive.file'
    },
    supabase: { createClient: () => backend.client }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const authCfgSrc = fs.readFileSync(path.join(rootDir, 'www', 'auth-config.js'), 'utf8');
  const syncSrc = fs.readFileSync(path.join(rootDir, 'www', 'supabase-sync.js'), 'utf8');
  vm.runInNewContext(authCfgSrc, sandbox, { filename: 'auth-config.js' });
  vm.runInNewContext(syncSrc, sandbox, { filename: 'supabase-sync.js' });

  const defaultBridge = {
    getState: () => appState,
    replaceState: (next) => { appState = next; },
    onSyncedStateChange: () => { metrics.syncedStateChanges++; },
    onStatusChange: () => { metrics.statusChanges++; },
    loadDocAnns: async (fileId) => (annStore.has(fileId) ? clone(annStore.get(fileId)) : null),
    saveDocAnns: async (fileId, doc) => { annStore.set(fileId, clone(doc)); },
    loadDocTocMeta: async (fileId) => (tocStore.has(fileId) ? clone(tocStore.get(fileId)) : null),
    saveDocTocMeta: async (fileId, meta) => { tocStore.set(fileId, clone(meta)); },
    loadAiConversations: async () => clone(aiState),
    mergeRemoteAiConversations: async (rows, opts = {}) => {
      const incoming = Array.isArray(rows) ? clone(rows) : [];
      if (opts.replace) {
        aiState = incoming;
        return;
      }
      const byId = new Map(aiState.map((c) => [c.id, c]));
      for (const row of incoming) {
        if (!row || !row.id) continue;
        const existing = byId.get(row.id);
        if (!existing || String(row.updated_at || '') > String(existing.updatedAt || '')) {
          byId.set(row.id, {
            id: row.id,
            fileId: row.file_id || null,
            unitId: row.unit_id || null,
            title: row.title || 'Study conversation',
            messages: Array.isArray(row.messages) ? row.messages : [],
            updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now()
          });
        }
      }
      aiState = [...byId.values()];
    },
    readFileForSync: async (rec) => {
      metrics.readFileCalls++;
      return fileStore.get(rec.id) || null;
    },
    saveLocalBlob: async (fileId, blob) => {
      fileStore.set(fileId, blob);
      metrics.savedBlobs.push(fileId);
    },
    remapFileArtifacts: async (oldId, newId) => {
      metrics.remapCalls.push([oldId, newId]);
      if (fileStore.has(oldId)) { fileStore.set(newId, fileStore.get(oldId)); fileStore.delete(oldId); }
      if (annStore.has(oldId)) { annStore.set(newId, annStore.get(oldId)); annStore.delete(oldId); }
      if (tocStore.has(oldId)) { tocStore.set(newId, tocStore.get(oldId)); tocStore.delete(oldId); }
    }
  };

  const h = {
    sandbox,
    CtcSync: sandbox.CtcSync,
    backend,
    idb,
    localStorage,
    metrics,
    fetchMock: fetchImpl,
    tus: fetchImpl.tus,
    init: (overrides = {}) => sandbox.CtcSync.init({ ...defaultBridge, ...overrides }),
    getState: () => appState,
    setState: (next) => { appState = clone(next); },
    getAnnotations: (fileId) => (annStore.has(fileId) ? clone(annStore.get(fileId)) : null),
    setAnnotations: (fileId, doc) => { annStore.set(fileId, clone(doc)); },
    getToc: (fileId) => (tocStore.has(fileId) ? clone(tocStore.get(fileId)) : null),
    setToc: (fileId, meta) => { tocStore.set(fileId, clone(meta)); },
    setFileBlob: (fileId, blob) => { fileStore.set(fileId, blob); },
    getFileBlob: (fileId) => fileStore.get(fileId) || null,
    getAiConversations: () => clone(aiState),
    getStoredMeta: () => idb.getStoredMeta(),
    setOnline: (value) => { navigatorObj.onLine = !!value; },
    setDriveToken: (token) => {
      if (token) localStorage.setItem(DRIVE_TOKEN_KEY, JSON.stringify({ token, exp: Date.now() + 3600000, refreshToken: '', clientId: '' }));
      else localStorage.removeItem(DRIVE_TOKEN_KEY);
    },
    cleanup: () => {
      for (const id of trackedTimeouts) clearTimeout(id);
      for (const id of trackedIntervals) clearInterval(id);
      trackedTimeouts.clear();
      trackedIntervals.clear();
    }
  };
  return h;
}

function makeUser(id, email) {
  return {
    id,
    email: email || `${id}@example.com`,
    app_metadata: { provider: 'email' },
    user_metadata: { full_name: id.replace(/[-_]/g, ' ') }
  };
}

async function signInAs(h, targetUser) {
  h.backend.controls.signInUser = targetUser;
  const res = await h.CtcSync.signInWithEmail(targetUser.email, 'secret123', false);
  assert.equal(res.ok, true, 'sign-in should succeed');
  return res;
}

test('offline edits, read events, and local files stay queued and sync/upload after reconnect', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  const userA = makeUser('user-a', 'a@example.com');
  await signInAs(h, userA);

  h.setOnline(false);
  const s = h.getState();
  s.units.push({
    id: 'unit-1', name: 'Physics', c: '#123456', kw: ['motion'], note: 'offline note',
    links: [{ id: 'link-1', title: 'Lecture', url: 'https://example.com/lecture' }]
  });
  s.topics.push({ id: 'topic-1', unit: 'unit-1', name: 'Kinematics', reads: 1, last: 1700000000000 });
  s.files.push({
    id: 'file-1', name: 'notes.pdf', path: 'notes.pdf', folderId: null,
    unit: 'unit-1', topicId: 'topic-1', size: 5, lastModified: Date.now(),
    type: 'application/pdf', source: 'copy'
  });
  s.sample = false;
  h.setFileBlob('file-1', makeMockFile('hello', 'notes.pdf'));

  await h.CtcSync.markDirty('units', 'unit-1');
  await h.CtcSync.markDirty('links', 'link-1');
  await h.CtcSync.markDirty('files', 'file-1');
  await h.CtcSync.recordTopicRead('topic-1', 1700000001000);

  const offlineMeta = h.getStoredMeta();
  assert.ok(offlineMeta.dirty.units.includes('unit-1'));
  assert.ok(offlineMeta.dirty.files.includes('file-1'));
  assert.equal(offlineMeta.readEvents.length, 1);
  assert.equal(offlineMeta.readEvents[0].topicId, 'topic-1');

  const offlineResult = await h.CtcSync.syncNow();
  assert.equal(offlineResult.ok, false);
  assert.equal(offlineResult.reason, 'offline');
  assert.equal(backend.getRows('units').length, 0);
  assert.equal(backend.log.storageUploads.length, 0);
  assert.equal(h.getState().files.length, 1, 'offline local file must remain in state');

  h.setOnline(true);
  const onlineResult = await h.CtcSync.syncNow();
  assert.equal(onlineResult.ok, true, onlineResult.error || 'sync should succeed');

  await waitFor(() => {
    const row = backend.getRow('study_files', 'file-1');
    const meta = h.getStoredMeta();
    return !!(row && row.storage_path && meta.cloudFiles['file-1'] && !meta.pendingUploads['file-1'] && !meta.dirty.files.includes('file-1'));
  }, { label: 'reconnected file upload and metadata sync' });

  const unitRow = backend.getRow('units', 'unit-1');
  assert.equal(unitRow.name, 'Physics');
  assert.equal(unitRow.note, 'offline note');
  const linkRow = backend.getRow('unit_links', 'link-1');
  assert.equal(linkRow.url, 'https://example.com/lecture');
  const fileRow = backend.getRow('study_files', 'file-1');
  assert.equal(fileRow.ownerId, undefined);
  assert.equal(fileRow.user_id, 'user-a');
  assert.equal(fileRow.storage_path, h.getState().files[0].cloudPath);
  assert.ok(backend.storageObjects.has(`study-docs:${fileRow.storage_path}`));
  assert.ok(backend.log.appliedReadEvents.some((ev) => ev.p_topic_id === 'topic-1' && ev.p_delta === 1));

  const finalMeta = h.getStoredMeta();
  assert.deepEqual(finalMeta.dirty.units, []);
  assert.deepEqual(finalMeta.dirty.files, []);
  assert.deepEqual(finalMeta.dirty.links, []);
  assert.equal(finalMeta.readEvents.length, 0);
  assert.equal(finalMeta.cloudFiles['file-1'].ownerId, 'user-a');
  assert.equal(finalMeta.pendingUploads['file-1'], undefined);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
  assert.equal(h.getState().files.length, 1);
  assert.equal(h.getState().files[0].cloudPath, fileRow.storage_path);

  const indexSrc = fs.readFileSync(path.join(rootDir, 'www', 'index.html'), 'utf8');
  assert.match(indexSrc, /function syncOnReconnect\(\)[\s\S]*?CtcSync\.syncNow\(\)/);
  assert.match(indexSrc, /addEventListener\('online'[\s\S]*?syncOnReconnect\(\)/);
  assert.match(indexSrc, /addEventListener\('focus'[\s\S]*?syncOnReconnect\(\)/);
});

test('three-way merge preserves both local and remote edits across units, links, topics, files, and bookmarks', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  const userA = makeUser('user-a');
  h.setState(makeAppState({
    units: [{
      id: 'u1', name: 'Biology', c: '#111111', semester: 'Fall', kw: ['cells'], note: 'base unit note',
      links: [{ id: 'l1', title: 'Base Link', url: 'https://base.example' }]
    }],
    topics: [{
      id: 't1', unit: 'u1', name: 'Cells', note: 'base topic note',
      subtopics: ['Nucleus'], objectives: ['Know organelles'], reads: 2, last: 100
    }],
    files: [{
      id: 'f1', name: 'bio.pdf', path: 'bio.pdf', folderId: null, unit: 'u1', topicId: 't1',
      size: 10, lastModified: 1000, type: 'application/pdf', source: 'filehandle',
      pos: 1, posUpdatedAt: 1000, progressMs: 100,
      bookmarks: [{ id: 'b1', page: 1, label: 'start' }]
    }]
  }));
  await signInAs(h, userA);

  assert.ok(backend.getRow('units', 'u1'), 'base unit should be synced');
  assert.ok(backend.getRow('study_files', 'f1'), 'base file metadata should be synced');

  // Local edits (no network sync yet).
  const s = h.getState();
  const u1 = s.units.find((u) => u.id === 'u1');
  u1.note = 'local-only note';
  u1.kw.push('localKW');
  u1.links[0].title = 'Local Link Title';
  u1.links.push({ id: 'l3', title: 'Local Link', url: 'https://local.example' });
  s.units.push({ id: 'u3', name: 'Local Unit', c: '#333333', kw: [], note: '', links: [] });
  const t1 = s.topics.find((x) => x.id === 't1');
  t1.note = 'local topic note';
  t1.subtopics.push('Local Sub');
  const f1 = s.files.find((x) => x.id === 'f1');
  f1.pos = 5;
  f1.posUpdatedAt = 2000;
  f1.bookmarks.push({ id: 'b2', page: 2, label: 'local bookmark' });

  await h.CtcSync.markDirty('units', 'u1');
  await h.CtcSync.markDirty('units', 'u3');
  await h.CtcSync.markDirty('topics', 't1');
  await h.CtcSync.markDirty('files', 'f1');
  await h.CtcSync.markDirty('links', 'l3');

  // Concurrent remote edits from another device.
  backend.patchRow('units', 'u1', {
    color: '#222222', semester: 'Spring', keywords: ['cells', 'remoteKW']
  });
  backend.seed('units', [{ id: 'u2', user_id: 'user-a', name: 'Remote Unit', color: '#444444', keywords: [], note: '', links: [] }]);
  backend.seed('unit_links', [{
    id: 'l2', user_id: 'user-a', unit_id: 'u1', title: 'Remote Link',
    url: 'https://remote.example', updated_at: new Date().toISOString(), deleted_at: null
  }]);
  backend.patchRow('topics', 't1', {
    subtopics: ['Nucleus', 'Remote Sub'],
    objectives: ['Know organelles', 'Remote Obj']
  });
  backend.seed('topics', [{
    id: 't2', user_id: 'user-a', unit_id: 'u2', name: 'Remote Topic', subtopics: [], objectives: [],
    note: '', reads: 3, base_reads: 3, device_counts: {}, last_read_at: 200, updated_at: new Date().toISOString(), deleted_at: null
  }]);
  backend.patchRow('study_files', 'f1', {
    progress_ms: 500,
    bookmarks: [{ id: 'b1', page: 1, label: 'start' }, { id: 'b3', page: 3, label: 'remote bookmark' }]
  });

  const res = await h.CtcSync.syncNow({ autoUpload: false });
  assert.equal(res.ok, true, res.error || 'sync should succeed');

  const merged = h.getState();
  const mergedU1 = merged.units.find((u) => u.id === 'u1');
  assert.equal(mergedU1.note, 'local-only note');
  assert.equal(mergedU1.c, '#222222');
  assert.equal(mergedU1.semester, 'Spring');
  assert.deepEqual(clone(mergedU1.kw), ['cells', 'localKW', 'remoteKW']);
  assert.equal(mergedU1.links.find((l) => l.id === 'l1').title, 'Local Link Title');
  assert.ok(mergedU1.links.some((l) => l.id === 'l2' && l.url === 'https://remote.example'));
  assert.ok(mergedU1.links.some((l) => l.id === 'l3' && l.title === 'Local Link'));
  assert.ok(merged.units.some((u) => u.id === 'u2' && u.name === 'Remote Unit'));
  assert.ok(merged.units.some((u) => u.id === 'u3' && u.name === 'Local Unit'));

  const mergedT1 = merged.topics.find((x) => x.id === 't1');
  assert.equal(mergedT1.note, 'local topic note');
  assert.deepEqual(clone(mergedT1.subtopics), ['Nucleus', 'Local Sub', 'Remote Sub']);
  assert.deepEqual(clone(mergedT1.objectives), ['Know organelles', 'Remote Obj']);
  assert.ok(merged.topics.some((x) => x.id === 't2' && x.name === 'Remote Topic'));

  const mergedF1 = merged.files.find((x) => x.id === 'f1');
  assert.equal(mergedF1.pos, 5);
  assert.equal(mergedF1.progressMs, 500);
  assert.deepEqual(clone(mergedF1.bookmarks).map((b) => b.id), ['b1', 'b2', 'b3']);

  // Merged values were also pushed back up to the server.
  const remoteU1 = backend.getRow('units', 'u1');
  assert.equal(remoteU1.color, '#222222');
  assert.equal(remoteU1.note, 'local-only note');
  assert.deepEqual(remoteU1.keywords, ['cells', 'localKW', 'remoteKW']);
  assert.equal(backend.getRow('unit_links', 'l1').title, 'Local Link Title');
  assert.equal(backend.getRow('unit_links', 'l2').title, 'Remote Link');
  assert.equal(backend.getRow('unit_links', 'l3').title, 'Local Link');
  assert.ok(backend.getRow('units', 'u3'));

  const remoteT1 = backend.getRow('topics', 't1');
  assert.equal(remoteT1.note, 'local topic note');
  assert.deepEqual(remoteT1.subtopics, ['Nucleus', 'Local Sub', 'Remote Sub']);
  assert.deepEqual(remoteT1.objectives, ['Know organelles', 'Remote Obj']);

  const remoteF1 = backend.getRow('study_files', 'f1');
  assert.equal(remoteF1.pos, 5);
  assert.equal(remoteF1.progress_ms, 500);
  assert.deepEqual(remoteF1.bookmarks.map((b) => b.id), ['b1', 'b2', 'b3']);

  const finalMeta = h.getStoredMeta();
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
  assert.deepEqual(finalMeta.dirty.units, []);
  assert.deepEqual(finalMeta.dirty.files, []);
  assert.deepEqual(finalMeta.dirty.topics, []);
});

test('concurrent metadata mutations are serialized and an in-flight push never clears newer edits', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));

  const s = h.getState();
  s.units.push({ id: 'u1', name: 'Unit 1', c: '#111', kw: [], note: 'v1', links: [] });
  s.units.push({ id: 'u2', name: 'Unit 2', c: '#222', kw: [], note: 'u2v1', links: [] });
  s.topics.push({ id: 't1', unit: 'u1', name: 'Topic 1', reads: 0, last: null });

  await Promise.all([
    h.CtcSync.markDirty('units', 'u1'),
    h.CtcSync.markDirty('units', 'u2'),
    h.CtcSync.markDirty('topics', 't1')
  ]);
  const concurrentMeta = h.getStoredMeta();
  assert.deepEqual(concurrentMeta.dirty.units.slice().sort(), ['u1', 'u2']);
  assert.deepEqual(concurrentMeta.dirty.topics, ['t1']);

  let releaseGate;
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let blocked = false;
  backend.controls.beforeQuery = async ({ op, table, payload }) => {
    const rows = Array.isArray(payload) ? payload : (payload ? [payload] : []);
    if (!blocked && op === 'upsert' && table === 'units' && rows.some((r) => r && r.id === 'u1')) {
      blocked = true;
      signalStarted();
      await gate;
    }
    return null;
  };

  const inFlight = h.CtcSync.syncNow({ autoUpload: false });
  await started;
  const live = h.getState();
  live.units.find((u) => u.id === 'u1').note = 'v2-while-syncing';
  await h.CtcSync.markDirty('units', 'u1');

  const midMeta = h.getStoredMeta();
  assert.equal(midMeta.dirtyRevs.units.u1, 2);
  assert.equal(midMeta.dirtyRevs.units.u2, 1);

  releaseGate();
  const first = await inFlight;
  assert.equal(first.ok, true, first.error || 'first sync should succeed');

  const afterFirst = h.getStoredMeta();
  assert.deepEqual(afterFirst.dirty.units, ['u1'], 'u2 cleared while newer u1 edit remains dirty');
  assert.equal(afterFirst.dirtyRevs.units.u2, undefined);
  assert.equal(afterFirst.dirtyRevs.units.u1, 2);
  assert.equal(backend.getRow('units', 'u1').note, 'v1', 'in-flight payload was the pre-edit snapshot');
  assert.equal(backend.getRow('units', 'u2').note, 'u2v1');
  assert.ok(backend.getRow('topics', 't1'));
  assert.equal(h.CtcSync.getStatus().pendingCount, 1);

  backend.controls.beforeQuery = null;
  const second = await h.CtcSync.syncNow({ autoUpload: false });
  assert.equal(second.ok, true, second.error || 'second sync should succeed');
  assert.equal(backend.getRow('units', 'u1').note, 'v2-while-syncing');
  const afterSecond = h.getStoredMeta();
  assert.deepEqual(afterSecond.dirty.units, []);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
});

test('partial batch push failures preserve only the failed dirty rows and defer their child links', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));

  const s = h.getState();
  s.units.push(
    { id: 'u1', name: 'Unit 1', c: '#111', kw: [], note: 'n1', links: [{ id: 'l1', title: 'L1', url: 'https://l1.example' }] },
    { id: 'u2', name: 'Unit 2', c: '#222', kw: [], note: 'n2', links: [{ id: 'l2', title: 'L2', url: 'https://l2.example' }] }
  );
  await h.CtcSync.markDirty('units', 'u1');
  await h.CtcSync.markDirty('units', 'u2');
  await h.CtcSync.markDirty('links', 'l1');
  await h.CtcSync.markDirty('links', 'l2');

  backend.controls.beforeQuery = async ({ op, table, payload }) => {
    if (op === 'upsert' && table === 'units') {
      if (Array.isArray(payload) && payload.length > 1) {
        const err = new Error('temporary batch rejection');
        err.code = '503';
        return err;
      }
      if (payload && payload.id === 'u2') {
        const err = new Error('temporary single row rejection');
        err.code = '503';
        return err;
      }
    }
    return null;
  };

  const first = await h.CtcSync.syncNow({ autoUpload: false });
  assert.equal(first.ok, true, first.error || 'sync itself should complete with item-level failures preserved');
  assert.ok(backend.getRow('units', 'u1'));
  assert.equal(backend.getRow('units', 'u2'), null);
  assert.ok(backend.getRow('unit_links', 'l1'));
  assert.equal(backend.getRow('unit_links', 'l2'), null);

  const afterFail = h.getStoredMeta();
  assert.deepEqual(afterFail.dirty.units, ['u2']);
  assert.deepEqual(afterFail.dirty.links, ['l2']);
  assert.equal(afterFail.retryCounts['units:u2'], 1);
  assert.equal(h.CtcSync.getStatus().pendingCount, 2);

  backend.controls.beforeQuery = null;
  const second = await h.CtcSync.syncNow({ autoUpload: false });
  assert.equal(second.ok, true, second.error || 'retry should succeed');
  assert.ok(backend.getRow('units', 'u2'));
  assert.ok(backend.getRow('unit_links', 'l2'));
  const afterRetry = h.getStoredMeta();
  assert.deepEqual(afterRetry.dirty.units, []);
  assert.deepEqual(afterRetry.dirty.links, []);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
  assert.equal(afterRetry.retryCounts['units:u2'], undefined);
});

test('dead-lettered deletes and read events keep payloads and requeue cleanly', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));

  const s = h.getState();
  s.units.push({ id: 'u-del', name: 'Delete Me', c: '#111', kw: [], note: '', links: [] });
  s.topics.push({ id: 't1', unit: 'u-del', name: 'Topic', reads: 0, last: null });
  await h.CtcSync.markDirty('units', 'u-del');
  await h.CtcSync.markDirty('topics', 't1');
  assert.equal((await h.CtcSync.syncNow({ autoUpload: false })).ok, true);
  assert.ok(backend.getRow('units', 'u-del'));

  s.units = s.units.filter((u) => u.id !== 'u-del');
  await h.CtcSync.markDeleted('units', 'u-del');
  await h.CtcSync.recordTopicRead('t1', 1700000002000);

  let failRpc = true;
  let failDelete = true;
  backend.controls.beforeRpc = async ({ name }) => {
    if (failRpc && name === 'apply_topic_read_event') {
      const err = new Error('invalid read event payload');
      err.code = '422';
      return err;
    }
    return null;
  };
  backend.controls.beforeQuery = async ({ op, table }) => {
    if (failDelete && op === 'update' && table === 'units') {
      const err = new Error('invalid delete payload');
      err.code = '422';
      return err;
    }
    return null;
  };

  const failed = await h.CtcSync.syncNow({ autoUpload: false });
  assert.equal(failed.ok, true, failed.error || 'dead-letter is an item-level result');
  assert.ok(backend.getRow('units', 'u-del'));
  assert.equal(backend.getRow('units', 'u-del').deleted_at, null);
  assert.equal(backend.log.appliedReadEvents.length, 0);

  const deadMeta = h.getStoredMeta();
  assert.equal(deadMeta.deadLetter.length, 2);
  const dlDelete = deadMeta.deadLetter.find((d) => d.key === 'delete:units:u-del');
  const dlRead = deadMeta.deadLetter.find((d) => d.key === 'readEvent:ev-any' || d.bucket === 'readEvents');
  assert.ok(dlDelete, 'delete item should be dead-lettered');
  assert.ok(dlRead, 'read event should be dead-lettered');
  assert.equal(dlDelete.bucket, 'deletes');
  assert.equal(dlDelete.payload.table, 'units');
  assert.equal(dlDelete.payload.id, 'u-del');
  assert.ok(dlDelete.payload.deletedAt);
  assert.equal(dlRead.payload.topicId, 't1');
  assert.equal(dlRead.payload.delta, 1);
  assert.equal(deadMeta.deletes.length, 0);
  assert.equal(deadMeta.readEvents.length, 0);
  assert.equal(h.CtcSync.getStatus().deadLetterCount, 2);

  failRpc = false;
  failDelete = false;
  backend.controls.beforeRpc = null;
  backend.controls.beforeQuery = null;
  const retried = await h.CtcSync.syncNow({ autoUpload: false, retryDeadLetter: true });
  assert.equal(retried.ok, true, retried.error || 'dead-letter retry should succeed');

  const finalMeta = h.getStoredMeta();
  assert.equal(finalMeta.deadLetter.length, 0);
  assert.equal(finalMeta.deletes.length, 0);
  assert.equal(finalMeta.readEvents.length, 0);
  assert.ok(backend.getRow('units', 'u-del').deleted_at, 'delete should be applied on requeue');
  assert.ok(backend.log.appliedReadEvents.some((ev) => ev.p_topic_id === 't1' && ev.p_delta === 1));
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
  assert.equal(h.CtcSync.getStatus().deadLetterCount, 0);
});

test('pending local delete yields to a concurrent remote edit while an unconflicted delete is pushed', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));

  const s = h.getState();
  s.units.push(
    { id: 'u-edit', name: 'Edited Remotely', c: '#111', kw: [], note: 'base note', links: [] },
    { id: 'u-delete', name: 'Delete Locally', c: '#222', kw: [], note: 'base delete', links: [] }
  );
  await h.CtcSync.markDirty('units', 'u-edit');
  await h.CtcSync.markDirty('units', 'u-delete');
  assert.equal((await h.CtcSync.syncNow({ autoUpload: false })).ok, true);

  s.units = s.units.filter((u) => u.id !== 'u-edit' && u.id !== 'u-delete');
  await h.CtcSync.markDeleted('units', 'u-edit');
  await h.CtcSync.markDeleted('units', 'u-delete');

  backend.patchRow('units', 'u-edit', { note: 'remote edit after delete was queued', updated_at: new Date().toISOString() });

  const res = await h.CtcSync.syncNow({ autoUpload: false });
  assert.equal(res.ok, true, res.error || 'sync should succeed');

  const after = h.getState();
  const revived = after.units.find((u) => u.id === 'u-edit');
  assert.ok(revived, 'remote-edited unit must be restored locally instead of deleted');
  assert.equal(revived.note, 'remote edit after delete was queued');
  assert.equal(backend.getRow('units', 'u-edit').deleted_at, null);
  assert.equal(after.units.some((u) => u.id === 'u-delete'), false);
  assert.ok(backend.getRow('units', 'u-delete').deleted_at, 'unconflicted local delete should be pushed');

  const meta = h.getStoredMeta();
  assert.equal(meta.deletes.some((d) => d.table === 'units' && d.id === 'u-edit'), false);
  assert.equal(meta.deletes.some((d) => d.table === 'units' && d.id === 'u-delete'), false);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
});

test('remote tombstones never erase dirty local files, pending uploads, or their parent unit', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));

  h.setState(makeAppState({
    units: [{ id: 'u1', name: 'Parent Unit', c: '#111', kw: [], note: '', links: [] }],
    files: [
      { id: 'f-dirty', name: 'dirty.pdf', path: 'dirty.pdf', folderId: null, unit: 'u1', topicId: null, size: 5, lastModified: 1000, type: 'application/pdf', source: 'filehandle', progressMs: 10 },
      { id: 'f-pending', name: 'pending.pdf', path: 'pending.pdf', folderId: null, unit: 'u1', topicId: null, size: 7, lastModified: 1000, type: 'application/pdf', source: 'filehandle', progressMs: 0 }
    ]
  }));
  h.setFileBlob('f-pending', makeMockFile('pending', 'pending.pdf'));
  await h.CtcSync.markDirty('units', 'u1');
  await h.CtcSync.markDirty('files', 'f-dirty');
  await h.CtcSync.markDirty('files', 'f-pending');
  assert.equal((await h.CtcSync.syncNow({ autoUpload: false })).ok, true);
  assert.ok(backend.getRow('study_files', 'f-dirty'));
  assert.ok(backend.getRow('study_files', 'f-pending'));

  // Create a real interrupted-upload pending record for f-pending.
  backend.controls.beforeStorageUpload = async () => {
    const err = new Error('temporary storage outage');
    err.code = '503';
    return err;
  };
  let uploadErr = null;
  try { await h.CtcSync.uploadDocument('f-pending'); } catch (e) { uploadErr = e; }
  assert.ok(uploadErr, 'upload should fail');
  let meta = h.getStoredMeta();
  assert.ok(meta.pendingUploads['f-pending'], 'failed upload must leave pending state');
  backend.controls.beforeStorageUpload = null;

  // Local edit on the other file while remote deletes everything in the unit.
  const live = h.getState();
  live.files.find((f) => f.id === 'f-dirty').progressMs = 88;
  await h.CtcSync.markDirty('files', 'f-dirty');
  const tomb = new Date().toISOString();
  backend.patchRow('units', 'u1', { deleted_at: tomb });
  backend.patchRow('study_files', 'f-dirty', { deleted_at: tomb });
  backend.patchRow('study_files', 'f-pending', { deleted_at: tomb });

  const res = await h.CtcSync.syncNow({ autoUpload: false });
  assert.equal(res.ok, true, res.error || 'sync should succeed');

  const afterState = h.getState();
  assert.ok(afterState.units.some((u) => u.id === 'u1'), 'unit with dirty/pending child must survive remote tombstone');
  assert.ok(afterState.files.some((f) => f.id === 'f-dirty'));
  assert.ok(afterState.files.some((f) => f.id === 'f-pending'));
  assert.equal(afterState.files.find((f) => f.id === 'f-dirty').progressMs, 88);

  assert.equal(backend.getRow('units', 'u1').deleted_at, null);
  assert.equal(backend.getRow('study_files', 'f-dirty').deleted_at, null);
  assert.equal(backend.getRow('study_files', 'f-pending').deleted_at, null);
  assert.equal(backend.getRow('study_files', 'f-dirty').progress_ms, 88);

  meta = h.getStoredMeta();
  assert.ok(meta.pendingUploads['f-pending'], 'pending upload must not be dropped by remote tombstone');
  assert.equal(meta.dirty.files.includes('f-pending'), false, 'revived file metadata pushed and cleared');
  assert.equal(h.CtcSync.getStatus().pendingCount, 1, 'only the pending upload remains queued');
});

test('annotation merge unions pages and tombstones in both directions without resurrecting erased items', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  h.setState(makeAppState({
    files: [{
      id: 'f1', name: 'paper.pdf', path: 'paper.pdf', folderId: null, unit: null, topicId: null,
      size: 5, lastModified: 1000, type: 'application/pdf', source: 'filehandle'
    }]
  }));
  h.setAnnotations('f1', {
    fileId: 'f1',
    pages: { 1: [{ id: 'a1', x: 1 }, { id: 'a2', x: 2 }] },
    deletedIds: []
  });
  await signInAs(h, makeUser('user-a'));

  const baseRow = backend.getRow('file_annotations', 'f1');
  assert.ok(baseRow);
  assert.deepEqual(baseRow.deleted_ids, []);

  // Local adds a3 and erases a1 via metadata tombstone (keep a1 in the local page array
  // to prove the tombstone is applied during merge rather than relying on local cleanup).
  h.setAnnotations('f1', {
    fileId: 'f1',
    pages: { 1: [{ id: 'a1', x: 1 }, { id: 'a2', x: 2 }, { id: 'a3', x: 3 }] },
    deletedIds: []
  });
  await h.CtcSync.recordAnnotationErase('f1', ['a1']);
  await h.CtcSync.markDirty('annotations', 'f1');

  // Remote adds a4 and erased a2.
  backend.patchRow('file_annotations', 'f1', {
    pages: { 1: [{ id: 'a1', x: 1 }, { id: 'a4', x: 4 }] },
    deleted_ids: ['a2'],
    updated_at: new Date().toISOString()
  });

  const res = await h.CtcSync.syncNow({ autoUpload: false });
  assert.equal(res.ok, true, res.error || 'sync should succeed');

  const localDoc = h.getAnnotations('f1');
  const localIds = clone(localDoc.pages['1']).map((a) => a.id).sort();
  assert.deepEqual(localIds, ['a3', 'a4']);
  assert.deepEqual(clone(localDoc.deletedIds).sort(), ['a1', 'a2']);

  const remoteRow = backend.getRow('file_annotations', 'f1');
  assert.deepEqual(clone(remoteRow.pages['1']).map((a) => a.id).sort(), ['a3', 'a4']);
  assert.deepEqual(clone(remoteRow.deleted_ids).sort(), ['a1', 'a2']);

  const meta = h.getStoredMeta();
  assert.equal(meta.dirty.annotations.length, 0);
  assert.deepEqual(clone(meta.annDeletedIds.f1).sort(), ['a1', 'a2']);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
});

test('TOC metadata merges local and remote manual edits and pushes the merged result', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  const f1 = {
    id: 'f1', name: 'book.pdf', path: 'book.pdf', folderId: null, unit: null, topicId: null,
    size: 5, lastModified: 1000, type: 'application/pdf', source: 'filehandle'
  };
  h.setState(makeAppState({ files: [f1] }));
  h.setToc('f1', {
    fileId: 'f1', manualOffset: 10,
    manualItems: [{ id: 'toc-1', title: 'Chapter 1', page: 1 }], cached: null
  });
  await signInAs(h, makeUser('user-a'));
  assert.equal(backend.getRow('study_files', 'f1').toc_meta.manualOffset, 10);

  h.setToc('f1', {
    fileId: 'f1', manualOffset: 10,
    manualItems: [
      { id: 'toc-1', title: 'Chapter 1', page: 1 },
      { id: 'toc-2', title: 'Chapter 2 local', page: 11 }
    ],
    cached: null
  });
  await h.CtcSync.markDirty('files', 'f1');
  backend.patchRow('study_files', 'f1', {
    toc_meta: {
      manualOffset: 10,
      manualItems: [
        { id: 'toc-1', title: 'Chapter 1', page: 1 },
        { id: 'toc-3', title: 'Chapter 3 remote', page: 21 }
      ]
    },
    updated_at: new Date().toISOString()
  });

  const res = await h.CtcSync.syncNow({ autoUpload: false });
  assert.equal(res.ok, true, res.error || 'sync should succeed');

  const localToc = h.getToc('f1');
  assert.equal(localToc.manualOffset, 10);
  assert.deepEqual(clone(localToc.manualItems).map((i) => i.id), ['toc-1', 'toc-2', 'toc-3']);
  const remoteToc = backend.getRow('study_files', 'f1').toc_meta;
  assert.equal(remoteToc.manualOffset, 10);
  assert.deepEqual(clone(remoteToc.manualItems).map((i) => i.id), ['toc-1', 'toc-2', 'toc-3']);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
});

test('duplicate uploads are prevented for missing hashes, concurrent calls, and Google Drive copies', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  const userA = makeUser('user-a');
  await signInAs(h, userA);
  const helloHash = sha256Hex(new TextEncoder().encode('hello'));

  // 1. Existing Supabase cloud copy referenced by state/metadata with no sha256.
  const existingFile = {
    id: 'f-existing', name: 'existing.pdf', path: 'existing.pdf', folderId: null, unit: null, topicId: null,
    size: 5, lastModified: 1000, type: 'application/pdf', source: 'copy',
    cloudPath: 'user-a/f-existing/existing.pdf'
  };
  const s1 = h.getState();
  s1.files.push(existingFile);
  h.setFileBlob('f-existing', makeMockFile('hello', 'existing.pdf'));
  const deduped = await h.CtcSync.uploadDocument('f-existing');
  assert.equal(deduped.storagePath, 'user-a/f-existing/existing.pdf');
  assert.equal(deduped.sha256, helloHash);
  assert.equal(backend.log.storageUploads.length, 0, 'existing copy must not be re-uploaded');
  assert.equal(h.getState().files.find((f) => f.id === 'f-existing').cloudPath, 'user-a/f-existing/existing.pdf');
  let meta = h.getStoredMeta();
  assert.equal(meta.cloudFiles['f-existing'].storagePath, 'user-a/f-existing/existing.pdf');
  assert.equal(meta.cloudFiles['f-existing'].sha256, helloHash);
  assert.equal(meta.cloudFiles['f-existing'].ownerId, 'user-a');
  assert.equal(meta.pendingUploads['f-existing'], undefined);

  // 2. Two concurrent uploadDocument calls for the same local file upload once.
  const s2 = h.getState();
  s2.files.push({
    id: 'f-concurrent', name: 'concurrent.pdf', path: 'concurrent.pdf', folderId: null, unit: null, topicId: null,
    size: 10, lastModified: 1000, type: 'application/pdf', source: 'copy'
  });
  h.setFileBlob('f-concurrent', makeMockFile('0123456789', 'concurrent.pdf'));
  const [r1, r2] = await Promise.all([
    h.CtcSync.uploadDocument('f-concurrent'),
    h.CtcSync.uploadDocument('f-concurrent')
  ]);
  assert.equal(r1.storagePath, r2.storagePath);
  const concurrentUploads = backend.log.storageUploads.filter((u) => u.path.includes('f-concurrent'));
  assert.equal(concurrentUploads.length, 1, 'concurrent duplicate uploads must deduplicate to one request');
  assert.ok(backend.getRow('study_files', 'f-concurrent').storage_path);
  meta = h.getStoredMeta();
  assert.equal(meta.pendingUploads['f-concurrent'], undefined);
  assert.ok(meta.cloudFiles['f-concurrent']);

  // 3. Existing Google Drive copy with missing sha256 is deduplicated without calling Drive.
  await h.CtcSync.setStorageProvider('google_drive');
  h.setDriveToken('drive-token-test');
  const s3 = h.getState();
  s3.files.push({
    id: 'f-drive-existing', name: 'drive-existing.pdf', path: 'drive-existing.pdf', folderId: null, unit: null, topicId: null,
    size: 5, lastModified: 1000, type: 'application/pdf', source: 'copy',
    driveFileId: 'drive-existing-id'
  });
  h.setFileBlob('f-drive-existing', makeMockFile('hello', 'drive-existing.pdf'));
  const driveDeduped = await h.CtcSync.uploadDocument('f-drive-existing');
  assert.equal(driveDeduped.driveFileId, 'drive-existing-id');
  assert.equal(driveDeduped.storageProvider, 'google_drive');
  assert.equal(h.tus.driveUploads.length, 0, 'existing Drive copy must not be uploaded');
  meta = h.getStoredMeta();
  assert.equal(meta.cloudFiles['f-drive-existing'].driveFileId, 'drive-existing-id');
  assert.equal(meta.cloudFiles['f-drive-existing'].storageProvider, 'google_drive');
  assert.equal(meta.cloudFiles['f-drive-existing'].sha256, helloHash);

  // 4. A genuinely new Drive file uploads once and records Drive metadata.
  const s4 = h.getState();
  s4.files.push({
    id: 'f-drive-new', name: 'new-drive.pdf', path: 'new-drive.pdf', folderId: null, unit: null, topicId: null,
    size: 5, lastModified: 1000, type: 'application/pdf', source: 'copy'
  });
  h.setFileBlob('f-drive-new', makeMockFile('hello', 'new-drive.pdf'));
  const driveUploaded = await h.CtcSync.uploadDocument('f-drive-new');
  assert.equal(driveUploaded.storageProvider, 'google_drive');
  assert.match(driveUploaded.driveFileId, /^drive-file-/);
  assert.equal(h.tus.driveUploads.length, 1);
  assert.equal(h.getState().files.find((f) => f.id === 'f-drive-new').driveFileId, driveUploaded.driveFileId);
  const driveRow = backend.getRow('study_files', 'f-drive-new');
  assert.equal(driveRow.storage_provider, 'google_drive');
  assert.equal(driveRow.drive_file_id, driveUploaded.driveFileId);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
});

test('failed uploads preserve pending state and automatically retry successfully', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));

  const s = h.getState();
  s.files.push({
    id: 'f-fail', name: 'retry.pdf', path: 'retry.pdf', folderId: null, unit: null, topicId: null,
    size: 8, lastModified: 1000, type: 'application/pdf', source: 'copy'
  });
  h.setFileBlob('f-fail', makeMockFile('retry-me', 'retry.pdf'));

  let failures = 0;
  backend.controls.beforeStorageUpload = async ({ path }) => {
    if (path.includes('f-fail') && failures === 0) {
      failures++;
      const err = new Error('temporary upload outage');
      err.code = '503';
      return err;
    }
    return null;
  };

  await assert.rejects(() => h.CtcSync.uploadDocument('f-fail'), /temporary upload outage|Upload failed/i);
  let meta = h.getStoredMeta();
  assert.ok(meta.pendingUploads['f-fail']);
  assert.equal(meta.pendingUploads['f-fail'].provider, 'supabase');
  assert.match(meta.pendingUploads['f-fail'].error, /temporary upload outage|Upload failed/i);
  assert.equal(meta.cloudFiles['f-fail'], undefined);
  assert.equal(h.getState().files.find((f) => f.id === 'f-fail').cloudPath, undefined);
  assert.equal(h.CtcSync.getTransfer('f-fail').status, 'error');

  backend.controls.beforeStorageUpload = null;
  await h.CtcSync.autoUploadPending();
  await waitFor(() => {
    const m = h.getStoredMeta();
    return m.cloudFiles['f-fail'] && !m.pendingUploads['f-fail'];
  }, { label: 'automatic retry upload' });

  meta = h.getStoredMeta();
  assert.equal(meta.pendingUploads['f-fail'], undefined);
  assert.ok(meta.cloudFiles['f-fail'].storagePath);
  const row = backend.getRow('study_files', 'f-fail');
  assert.equal(row.storage_path, meta.cloudFiles['f-fail'].storagePath);
  assert.equal(h.getState().files.find((f) => f.id === 'f-fail').cloudPath, meta.cloudFiles['f-fail'].storagePath);
  assert.equal(backend.log.storageUploads.filter((u) => u.path.includes('f-fail')).length, 2);
  assert.equal(h.CtcSync.getTransfer('f-fail'), null);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
});

test('resumable upload pause preserves the TUS session and resumes from the persisted offset', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));

  const totalSize = TUS_CHUNK + 64 * 1024;
  const data = bytesOfSize(totalSize, 11);
  const s = h.getState();
  s.files.push({
    id: 'f-tus', name: 'large.pdf', path: 'large.pdf', folderId: null, unit: null, topicId: null,
    size: totalSize, lastModified: 1000, type: 'application/pdf', source: 'copy'
  });
  h.setFileBlob('f-tus', makeMockFile(data, 'large.pdf'));

  let patchCalls = 0;
  h.tus.onPatch = ({ offset }) => {
    patchCalls++;
    if (patchCalls === 2 && offset === TUS_CHUNK) {
      h.CtcSync.pauseUpload('f-tus');
    }
    return null;
  };

  await assert.rejects(() => h.CtcSync.uploadDocument('f-tus'), /paused|PauseError/i);
  let meta = h.getStoredMeta();
  const paused = meta.pendingUploads['f-tus'];
  assert.ok(paused, 'paused upload must keep pending state');
  assert.equal(paused.provider, 'supabase');
  assert.equal(paused.offset, TUS_CHUNK);
  assert.equal(paused.sizeBytes, totalSize);
  assert.ok(paused.tusUrl);
  assert.equal(paused.error, '');
  assert.ok(paused.sha256, 'hash is persisted for safe resume');
  assert.equal(h.tus.log.filter((e) => e.method === 'POST').length, 1);
  assert.equal(meta.cloudFiles['f-tus'], undefined);
  const pausedTransfer = h.CtcSync.getTransfer('f-tus');
  assert.equal(pausedTransfer.status, 'paused');
  assert.equal(pausedTransfer.loaded, TUS_CHUNK);
  assert.equal(pausedTransfer.total, totalSize);

  h.tus.onPatch = null;
  const resumed = await h.CtcSync.resumeUpload('f-tus');
  assert.equal(resumed.storagePath, paused.storagePath);
  assert.equal(resumed.sizeBytes, totalSize);
  meta = h.getStoredMeta();
  assert.equal(meta.pendingUploads['f-tus'], undefined);
  assert.equal(meta.cloudFiles['f-tus'].storagePath, paused.storagePath);
  assert.equal(meta.cloudFiles['f-tus'].ownerId, 'user-a');

  assert.equal(h.tus.log.filter((e) => e.method === 'POST').length, 1, 'resume must reuse the existing TUS upload');
  assert.equal(h.tus.log.filter((e) => e.method === 'HEAD').length, 1);
  const patches = h.tus.log.filter((e) => e.method === 'PATCH' && e.status === 204);
  assert.deepEqual(patches.map((p) => p.offset), [0, TUS_CHUNK]);
  const serverUpload = h.tus.uploads.get(paused.tusUrl);
  assert.equal(serverUpload.offset, totalSize);
  assert.equal(serverUpload.bytes.byteLength, totalSize);
  assert.equal(Buffer.compare(Buffer.from(serverUpload.bytes), Buffer.from(data)), 0);
  assert.equal(backend.getRow('study_files', 'f-tus').storage_path, paused.storagePath);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
});

test('resuming a TUS upload whose persisted offset already equals totalSize finalizes with no new POST or PATCH', async (t) => {
  const backend = createMockBackend({ activeUser: makeUser('user-a') });
  const totalSize = TUS_CHUNK + 4096;
  const data = bytesOfSize(totalSize, 17);
  const hash = sha256Hex(data);
  const storagePath = `user-a/f-complete/${hash.slice(0, 12)}-large-complete.pdf`;
  const tusUrl = `${SUPABASE_URL}/storage/v1/upload/resumable/tus-existing-complete`;
  const storedMeta = {
    userId: 'user-a',
    lastSignedInUserId: 'user-a',
    userEmail: 'user-a@example.com',
    lastSignedInEmail: 'user-a@example.com',
    storageProvider: 'supabase',
    deviceId: 'device-test',
    pendingUploads: {
      'f-complete': {
        tusUrl,
        offset: totalSize,
        storagePath,
        sizeBytes: totalSize,
        sha256: hash,
        provider: 'supabase',
        userId: 'user-a',
        updatedAt: Date.now()
      }
    }
  };
  const h = loadSyncHarness({
    backend,
    online: false,
    storedMeta,
    state: makeAppState({
      files: [{
        id: 'f-complete', name: 'large-complete.pdf', path: 'large-complete.pdf', folderId: null,
        unit: null, topicId: null, size: totalSize, lastModified: 1000,
        type: 'application/pdf', source: 'copy', sha256: hash
      }]
    })
  });
  t.after(() => h.cleanup());
  h.setFileBlob('f-complete', makeMockFile(data, 'large-complete.pdf'));
  h.tus.uploads.set(tusUrl, {
    id: 99, url: tusUrl, length: totalSize, offset: totalSize, bytes: data.slice(),
    storagePath, metadataHeader: '', chunks: []
  });
  await h.init();

  let meta = h.getStoredMeta();
  assert.ok(meta.pendingUploads['f-complete'], 'pending full-offset upload must be preserved at startup');
  assert.equal(meta.pendingUploads['f-complete'].offset, totalSize);

  h.setOnline(true);
  const result = await h.CtcSync.resumeUpload('f-complete');
  assert.equal(result.storagePath, storagePath);
  assert.equal(result.sha256, hash);
  assert.equal(h.tus.log.filter((e) => e.method === 'POST').length, 0);
  assert.equal(h.tus.log.filter((e) => e.method === 'PATCH').length, 0);
  assert.equal(h.tus.log.filter((e) => e.method === 'HEAD').length, 1);
  meta = h.getStoredMeta();
  assert.equal(meta.pendingUploads['f-complete'], undefined);
  assert.equal(meta.cloudFiles['f-complete'].storagePath, storagePath);
  assert.equal(backend.getRow('study_files', 'f-complete').storage_path, storagePath);
  assert.equal(h.getState().files.find((f) => f.id === 'f-complete').cloudPath, storagePath);
});

test('cancelling an in-flight TUS upload removes pending state and deletes the server upload', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));

  const totalSize = TUS_CHUNK + 32 * 1024;
  const data = bytesOfSize(totalSize, 23);
  const s = h.getState();
  s.files.push({
    id: 'f-cancel', name: 'cancel.pdf', path: 'cancel.pdf', folderId: null, unit: null, topicId: null,
    size: totalSize, lastModified: 1000, type: 'application/pdf', source: 'copy'
  });
  h.setFileBlob('f-cancel', makeMockFile(data, 'cancel.pdf'));

  let patchCalls = 0;
  let cancelPromise = null;
  h.tus.onPatch = async () => {
    patchCalls++;
    if (patchCalls === 2) {
      cancelPromise = h.CtcSync.cancelUpload('f-cancel');
      await tick(10);
    }
    return null;
  };

  await assert.rejects(() => h.CtcSync.uploadDocument('f-cancel'), /cancelled|Abort/i);
  assert.ok(cancelPromise, 'hook should have started cancellation');
  assert.equal(await cancelPromise, true);

  const meta = h.getStoredMeta();
  assert.equal(meta.pendingUploads['f-cancel'], undefined, 'cancel must clear pending upload');
  assert.equal(meta.cloudFiles['f-cancel'], undefined, 'cancel must not finalize cloud metadata');
  assert.equal(meta.dirty.files.includes('f-cancel'), false);
  assert.equal(h.tus.log.filter((e) => e.method === 'DELETE').length, 1);
  assert.equal(h.tus.uploads.size, 0, 'TUS DELETE should remove the partial upload');
  assert.equal(h.CtcSync.getTransfer('f-cancel'), null);
  assert.equal(backend.getRow('study_files', 'f-cancel')?.storage_path, undefined);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
});

test('switching accounts with replace clears prior-account pending work and imports the new account without touching old rows', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a', 'a@example.com'));

  const s = h.getState();
  s.units.push({ id: 'u-a', name: 'A Unit', c: '#111', kw: [], note: 'A only', links: [] });
  s.files.push({
    id: 'f-a', name: 'a.pdf', path: 'a.pdf', folderId: null, unit: 'u-a', topicId: null,
    size: 5, lastModified: 1000, type: 'application/pdf', source: 'filehandle'
  });
  h.setFileBlob('f-a', makeMockFile('file-a', 'a.pdf'));
  await h.CtcSync.markDirty('units', 'u-a');
  await h.CtcSync.markDirty('files', 'f-a');
  assert.equal((await h.CtcSync.syncNow({ autoUpload: false })).ok, true);
  assert.ok(backend.getRow('units', 'u-a'));
  assert.ok(backend.getRow('study_files', 'f-a'));

  backend.controls.beforeStorageUpload = async ({ path }) => {
    if (path.includes('f-a')) {
      const err = new Error('offline storage failure');
      err.code = '503';
      return err;
    }
    return null;
  };
  await assert.rejects(() => h.CtcSync.uploadDocument('f-a'), /offline storage failure|Upload failed/i);
  backend.controls.beforeStorageUpload = null;
  const uploadsBeforeSwitch = backend.log.storageUploads.length;
  let metaA = h.getStoredMeta();
  assert.ok(metaA.pendingUploads['f-a'], 'A should have a pending upload before switching');

  // Queue local dirty work for A as well so it must not be pushed under B.
  s.units.find((u) => u.id === 'u-a').note = 'A unsent edit';
  await h.CtcSync.markDirty('units', 'u-a');

  const iso = new Date().toISOString();
  backend.seed('units', [{ id: 'u-b', user_id: 'user-b', name: 'B Unit', color: '#222', keywords: ['b'], note: 'B note', updated_at: iso, deleted_at: null }]);
  backend.seed('study_files', [{
    id: 'f-b', user_id: 'user-b', name: 'b.pdf', storage_path: 'user-b/f-b/b.pdf',
    storage_provider: 'supabase', drive_file_id: null, size_bytes: 3,
    mime_type: 'application/pdf', last_modified_ms: 1700000000000, unit_id: 'u-b', topic_id: null,
    folder_id: null, pos: 0, pos_updated_at: null, progress_ms: 0, sha256: 'bbb', bookmarks: [],
    toc_meta: null, updated_at: iso, deleted_at: null
  }]);

  const userB = makeUser('user-b', 'b@example.com');
  backend.controls.signInUser = userB;
  const res = await h.CtcSync.signInWithEmail(userB.email, 'secret123', false);
  assert.equal(res.ok, true);

  await tick(40);
  const stateB = h.getState();
  assert.equal(stateB.units.some((u) => u.id === 'u-a'), false, 'A local data should be replaced');
  assert.equal(stateB.files.some((f) => f.id === 'f-a'), false);
  assert.ok(stateB.units.some((u) => u.id === 'u-b' && u.name === 'B Unit'));
  assert.ok(stateB.files.some((f) => f.id === 'f-b' && f.name === 'b.pdf' && f.source === 'cloud'));

  const metaB = h.getStoredMeta();
  assert.equal(metaB.userId, 'user-b');
  assert.equal(metaB.pendingUploads['f-a'], undefined);
  assert.equal(metaB.pendingUploads['f-b'], undefined);
  assert.equal(metaB.cloudFiles['f-a'], undefined);
  assert.ok(metaB.cloudFiles['f-b']);
  assert.equal(metaB.cloudFiles['f-b'].ownerId, 'user-b');
  assert.equal(metaB.cloudOwnerId, 'user-b');
  assert.deepEqual(metaB.deletes, []);
  assert.equal(metaB.readEvents.length, 0);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);

  // A's backend data is untouched and no new upload was launched for A's pending file.
  assert.equal(backend.getRow('units', 'u-a').note, 'A only');
  assert.equal(backend.getRow('study_files', 'f-a').user_id, 'user-a');
  assert.equal(backend.log.storageUploads.slice(uploadsBeforeSwitch).some((u) => u.path.includes('f-a')), false);
  assert.equal(backend.log.updates.some((u) => u.table === 'units' && u.id === 'u-a'), false);
  assert.equal(metaB.pendingUploads && Object.keys(metaB.pendingUploads).length, 0);
});

test('keep-separate account switch rekeys copied data, strips old cloud references, and preserves local artifacts under new IDs', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init({
    promptAccountSwitch: async () => 'keep-separate'
  });
  await signInAs(h, makeUser('user-a', 'a@example.com'));

  const s = h.getState();
  s.units.push({
    id: 'u-a', name: 'Shared Unit', c: '#123456', kw: ['kw'], note: 'copy me',
    links: [{ id: 'l-a', title: 'Old Link', url: 'https://old.example' }]
  });
  s.topics.push({ id: 't-a', unit: 'u-a', name: 'Shared Topic', reads: 4, last: 100 });
  s.files.push({
    id: 'f-a', name: 'shared.pdf', path: 'shared.pdf', folderId: null, unit: 'u-a', topicId: 't-a',
    size: 5, lastModified: 1000, type: 'application/pdf', source: 'copy'
  });
  h.setFileBlob('f-a', makeMockFile('abcde', 'shared.pdf'));
  h.setAnnotations('f-a', { fileId: 'f-a', pages: { 1: [{ id: 'ann-a', x: 1 }] }, deletedIds: [] });
  h.setToc('f-a', { fileId: 'f-a', manualOffset: 3, manualItems: [{ id: 'toc-a', title: 'Ch 1', page: 1 }] });
  await h.CtcSync.markDirty('units', 'u-a');
  await h.CtcSync.markDirty('topics', 't-a');
  await h.CtcSync.markDirty('files', 'f-a');
  await h.CtcSync.markDirty('annotations', 'f-a');
  assert.equal((await h.CtcSync.syncNow({ autoUpload: false })).ok, true);
  const uploadedA = await h.CtcSync.uploadDocument('f-a');
  assert.ok(uploadedA.storagePath.startsWith('user-a/'));
  assert.equal(backend.getRow('study_files', 'f-a').storage_path, uploadedA.storagePath);
  const uploadCountBeforeSwitch = backend.log.storageUploads.length;

  // A second account already has cloud data; keep-separate copies local A data under B's ownership.
  const iso = new Date().toISOString();
  backend.seed('units', [{ id: 'u-b-existing', user_id: 'user-b', name: 'B Existing', color: '#333', keywords: [], note: '', updated_at: iso, deleted_at: null }]);
  const userB = makeUser('user-b', 'b@example.com');
  backend.controls.signInUser = userB;
  const res = await h.CtcSync.signInWithEmail(userB.email, 'secret123', false);
  assert.equal(res.ok, true);
  await waitFor(async () => {
    const m = h.getStoredMeta();
    const uploads = backend.log.storageUploads.slice(uploadCountBeforeSwitch);
    return uploads.some((u) => u.path.startsWith('user-b/')) && m && !Object.keys(m.pendingUploads || {}).length;
  }, { label: 'copied file auto-upload under new owner', timeout: 4000 });

  const stateB = h.getState();
  assert.ok(stateB.units.some((u) => u.id === 'u-b-existing'));
  const copiedUnit = stateB.units.find((u) => u.name === 'Shared Unit');
  assert.ok(copiedUnit, 'local unit copied to new account');
  assert.notEqual(copiedUnit.id, 'u-a');
  assert.notEqual(copiedUnit.links[0].id, 'l-a');
  const copiedTopic = stateB.topics.find((t) => t.name === 'Shared Topic');
  assert.ok(copiedTopic);
  assert.notEqual(copiedTopic.id, 't-a');
  assert.equal(copiedTopic.unit, copiedUnit.id);
  const copiedFile = stateB.files.find((f) => f.name === 'shared.pdf');
  assert.ok(copiedFile);
  assert.notEqual(copiedFile.id, 'f-a');
  assert.equal(copiedFile.unit, copiedUnit.id);
  assert.equal(copiedFile.topicId, copiedTopic.id);
  assert.notEqual(copiedFile.cloudPath, uploadedA.storagePath, 'old cloudPath must never be reused');
  assert.ok(copiedFile.cloudPath.startsWith('user-b/'));
  assert.equal(copiedFile.driveFileId, undefined);
  assert.equal(copiedFile._hasLocalCopy, undefined);

  // Local artifacts followed the rekeyed file ID.
  const remappedIds = h.metrics.remapCalls.map((pair) => pair[1]);
  assert.ok(remappedIds.includes(copiedFile.id), 'bridge remap should target the new file ID');
  const copiedAnn = h.getAnnotations(copiedFile.id);
  assert.ok(copiedAnn && copiedAnn.pages['1'].some((a) => a.id === 'ann-a'));
  const copiedToc = h.getToc(copiedFile.id);
  assert.ok(copiedToc && copiedToc.manualItems.some((i) => i.id === 'toc-a'));
  assert.ok(h.getFileBlob(copiedFile.id), 'local file blob remapped to new file ID');

  const metaB = h.getStoredMeta();
  assert.equal(metaB.userId, 'user-b');
  assert.equal(metaB.cloudFiles['f-a'], undefined, 'old cloud entry not retained');
  assert.equal(metaB.cloudFiles[copiedFile.id]?.ownerId, 'user-b');
  assert.ok(metaB.cloudFiles[copiedFile.id].storagePath.startsWith('user-b/'));
  const newUploads = backend.log.storageUploads.slice(uploadCountBeforeSwitch);
  assert.ok(newUploads.every((u) => u.path.startsWith('user-b/')), 'copied file must upload as B, never reuse A path');

  // Old account row and object remain owned by A.
  const oldRow = backend.getRow('study_files', 'f-a');
  assert.equal(oldRow.user_id, 'user-a');
  assert.equal(oldRow.storage_path, uploadedA.storagePath);
  assert.ok(backend.storageObjects.has(`study-docs:${uploadedA.storagePath}`));
  const newRow = backend.getRow('study_files', copiedFile.id);
  assert.ok(newRow);
  assert.equal(newRow.user_id, 'user-b');
  assert.notEqual(newRow.storage_path, uploadedA.storagePath);
  assert.equal(backend.getRow('file_annotations', copiedFile.id).file_id, copiedFile.id);
  const newAnnRow = backend.getRow('file_annotations', copiedFile.id);
  assert.ok(newAnnRow && newAnnRow.pages['1'].some((a) => a.id === 'ann-a'));
});

test('signing out clears account-derived metadata while preserving local files and blocking further cloud operations', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));

  const s = h.getState();
  s.units.push({ id: 'u1', name: 'Local Unit', c: '#111', kw: [], note: '', links: [] });
  s.topics.push({ id: 't1', unit: 'u1', name: 'Local Topic', reads: 2, last: null });
  s.files.push({
    id: 'f1', name: 'local.pdf', path: 'local.pdf', folderId: null, unit: 'u1', topicId: 't1',
    size: 5, lastModified: 1000, type: 'application/pdf', source: 'filehandle'
  });
  h.setFileBlob('f1', makeMockFile('12345', 'local.pdf'));
  await h.CtcSync.markDirty('units', 'u1');
  await h.CtcSync.markDirty('topics', 't1');
  await h.CtcSync.markDirty('files', 'f1');
  assert.equal((await h.CtcSync.syncNow({ autoUpload: false })).ok, true);
  await h.CtcSync.uploadDocument('f1');

  // Queue account-derived work without syncing.
  s.units[0].note = 'unsent';
  await h.CtcSync.markDirty('units', 'u1');
  await h.CtcSync.recordTopicRead('t1', 1700000005000);
  s.units = s.units.filter((u) => u.id !== 'u1');
  await h.CtcSync.markDeleted('units', 'u1');
  let meta = h.getStoredMeta();
  assert.ok(meta.cloudFiles['f1']);
  assert.ok(meta.deletes.length > 0);
  assert.ok(meta.readEvents.length > 0);
  const uploadsBefore = backend.log.storageUploads.length;

  await h.CtcSync.signOut();
  meta = h.getStoredMeta();
  assert.equal(meta.userId, null);
  assert.equal(meta.cloudOwnerId, null);
  assert.deepEqual(meta.cloudFiles, {});
  assert.deepEqual(meta.pendingUploads, {});
  assert.deepEqual(meta.base.units, {});
  assert.deepEqual(meta.base.files, {});
  assert.equal(meta.dirty.profile, false);
  assert.deepEqual(meta.dirty.units, []);
  assert.deepEqual(meta.dirty.files, []);
  assert.deepEqual(meta.dirty.topics, []);
  assert.deepEqual(meta.deletes, []);
  assert.deepEqual(meta.deleteRevs, {});
  assert.equal(meta.readEvents.length, 0);
  assert.deepEqual(meta.deadLetter, []);
  assert.deepEqual(meta.annDeletedIds, {});
  assert.equal(meta.topicCounters && Object.keys(meta.topicCounters).length, 0);
  assert.equal(meta.storageProvider, 'supabase');
  assert.equal(h.CtcSync.getStatus().signedIn, false);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);

  // Local user data is not destroyed by signing out.
  assert.equal(h.getState().files.length, 1);
  assert.equal(h.getState().files[0].id, 'f1');
  assert.equal(h.getState().topics.length, 1);

  // No cloud write operations are allowed while signed out.
  h.setState({
    ...h.getState(),
    files: [{
      id: 'f2', name: 'new.pdf', path: 'new.pdf', folderId: null, unit: null, topicId: null,
      size: 3, lastModified: 1000, type: 'application/pdf', source: 'copy'
    }]
  });
  h.setFileBlob('f2', makeMockFile('new', 'new.pdf'));
  await assert.rejects(() => h.CtcSync.uploadDocument('f2'), /sign in|not configured/i);
  const syncRes = await h.CtcSync.syncNow({ autoUpload: true });
  assert.equal(syncRes.ok, false);
  await h.CtcSync.removeCloudCopy('f1');
  assert.equal(backend.log.storageUploads.length, uploadsBefore);
  assert.equal(backend.log.storageRemoves.length, 0);
  assert.ok(backend.getRow('units', 'u1'));
  assert.equal(backend.log.updates.some((u) => u.table === 'units' && u.id === 'u1'), false);
});

test('owner mismatch between cached account metadata and active session blocks uploads and cloud deletes', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));
  const s = h.getState();
  s.files.push({
    id: 'f1', name: 'owned.pdf', path: 'owned.pdf', folderId: null, unit: null, topicId: null,
    size: 5, lastModified: 1000, type: 'application/pdf', source: 'filehandle'
  });
  h.setFileBlob('f1', makeMockFile('owned', 'owned.pdf'));
  await h.CtcSync.markDirty('files', 'f1');
  assert.equal((await h.CtcSync.syncNow({ autoUpload: false })).ok, true);
  const uploaded = await h.CtcSync.uploadDocument('f1');
  assert.ok(backend.storageObjects.has(`study-docs:${uploaded.storagePath}`));
  const uploadsBefore = backend.log.storageUploads.length;

  // Simulate a raw session replacement without going through the account-switch flow.
  backend.setActiveUser(makeUser('user-b'));
  await assert.rejects(() => h.CtcSync.uploadDocument('f1'), /account|owner|mismatch|different/i);
  await assert.rejects(() => h.CtcSync.removeCloudCopy('f1'), /account|owner|mismatch|different/i);

  assert.equal(backend.log.storageUploads.length, uploadsBefore);
  assert.equal(backend.log.storageRemoves.length, 0);
  assert.ok(backend.storageObjects.has(`study-docs:${uploaded.storagePath}`));
  const meta = h.getStoredMeta();
  assert.equal(meta.userId, 'user-a');
  assert.ok(meta.cloudFiles['f1']);
  assert.equal(meta.cloudFiles['f1'].storagePath, uploaded.storagePath);
});

test('files over the 50 MiB cloud cap stay local, are never read for upload, and are skipped by auto-upload', async (t) => {
  const backend = createMockBackend();
  const h = loadSyncHarness({ backend });
  t.after(() => h.cleanup());
  await h.init();
  await signInAs(h, makeUser('user-a'));

  const bigSize = FIFTY_MIB + 1;
  const s = h.getState();
  s.files.push({
    id: 'f-big', name: 'textbook.pdf', path: 'textbook.pdf', folderId: null, unit: null, topicId: null,
    size: bigSize, lastModified: 1000, type: 'application/pdf', source: 'copy'
  });
  // Even if a tiny placeholder were returned, size checks must reject before reading it.
  h.setFileBlob('f-big', makeMockFile('placeholder', 'textbook.pdf'));

  await assert.rejects(() => h.CtcSync.uploadDocument('f-big'), /exceeds the current Supabase cloud limit \(50 MB\)/i);
  await h.CtcSync.autoUploadPending();

  const meta = h.getStoredMeta();
  assert.equal(meta.pendingUploads['f-big'], undefined);
  assert.equal(meta.cloudFiles['f-big'], undefined);
  assert.equal(h.getState().files.length, 1, 'oversized local file remains in local state');
  assert.equal(h.getState().files[0].size, bigSize);
  assert.equal(h.CtcSync.getCloudFilesSync()['f-big'], undefined);
  assert.equal(h.CtcSync.hasCloudCopy('f-big'), false);
  assert.equal(h.metrics.readFileCalls, 0, 'oversized file must not be read into memory');
  assert.equal(backend.log.storageUploads.length, 0);
  assert.equal(backend.log.upserts.some((u) => u.table === 'study_files' && u.rows.some((r) => r.id === 'f-big')), false);
  assert.equal(h.CtcSync.getStatus().pendingCount, 0);
});

test('legacy metadata is normalized without losing local data, dirty markers, or existing cloud records', async (t) => {
  const backend = createMockBackend({ activeUser: makeUser('user-a') });
  const legacyFile = {
    id: 'f-legacy', name: 'thesis.pdf', path: 'thesis.pdf', folderId: null, unit: 'u-legacy', topicId: null,
    size: FIFTY_MIB + 1024, lastModified: 123456, type: 'application/pdf', source: 'filehandle'
  };
  const legacyMeta = {
    deviceId: 'legacy-device-id',
    userId: 'user-a',
    lastSignedInUserId: 'user-a',
    userEmail: 'a@example.com',
    lastSignedInEmail: 'a@example.com',
    storageProvider: 'supabase',
    dirty: { units: ['u-legacy'], files: [] },
    cloudFiles: {
      'f-legacy': {
        storagePath: 'user-a/f-legacy/old.pdf', driveFileId: '', storageProvider: 'supabase',
        sizeBytes: 1024, sha256: 'legacyhash', ownerId: 'user-a'
      }
    },
    legacyExtraField: 'keep-me'
  };
  const h = loadSyncHarness({
    backend,
    online: false,
    storedMeta: legacyMeta,
    state: makeAppState({
      units: [{ id: 'u-legacy', name: 'Legacy Unit', c: '#111', kw: [], note: 'old data', links: [] }],
      files: [legacyFile]
    })
  });
  t.after(() => h.cleanup());
  await h.init();

  const normalized = h.getStoredMeta();
  assert.equal(normalized.deviceId, 'legacy-device-id');
  assert.equal(normalized.userId, 'user-a');
  assert.equal(normalized.legacyExtraField, 'keep-me');
  assert.ok(Array.isArray(normalized.dirty.units) && normalized.dirty.units.includes('u-legacy'));
  assert.deepEqual(clone(normalized.dirty.topics), []);
  assert.deepEqual(clone(normalized.dirty.files), []);
  assert.equal(typeof normalized.dirty.profile, 'boolean');
  assert.equal(typeof normalized.dirtyRevs, 'object');
  assert.equal(typeof normalized.deleteRevs, 'object');
  assert.ok(normalized.base && typeof normalized.base.units === 'object');
  assert.ok(normalized.base.files && typeof normalized.base.files === 'object');
  assert.ok(normalized.pendingUploads && typeof normalized.pendingUploads === 'object');
  assert.ok(normalized.readEvents && Array.isArray(normalized.readEvents));
  assert.ok(normalized.deletes && Array.isArray(normalized.deletes));
  assert.ok(normalized.cloudFiles['f-legacy']);
  assert.equal(normalized.cloudFiles['f-legacy'].storagePath, 'user-a/f-legacy/old.pdf');

  const state = h.getState();
  assert.equal(state.units.length, 1);
  assert.equal(state.units[0].note, 'old data');
  assert.equal(state.files.length, 1);
  assert.equal(state.files[0].id, 'f-legacy');
  assert.equal(state.files[0].size, FIFTY_MIB + 1024);
  assert.equal(h.CtcSync.getStatus().signedIn, true);
  assert.ok(h.CtcSync.getStatus().pendingCount >= 1);
  assert.equal(backend.log.storageUploads.length, 0);

  // Still works after reconnecting: dirty legacy unit pushes and the large local file stays local.
  h.setOnline(true);
  const res = await h.CtcSync.syncNow({ autoUpload: true });
  assert.equal(res.ok, true, res.error || 'sync should succeed');
  assert.equal(backend.getRow('units', 'u-legacy').note, 'old data');
  assert.equal(h.getState().files.length, 1);
  assert.equal(backend.log.storageUploads.length, 0);
});

test('cloud metadata, usage, copy checks, and cloud deletion are scoped to the current owner', async (t) => {
  const userA = makeUser('user-a');
  const backend = createMockBackend({ activeUser: userA });
  const storedMeta = {
    userId: 'user-a',
    lastSignedInUserId: 'user-a',
    userEmail: 'user-a@example.com',
    lastSignedInEmail: 'user-a@example.com',
    cloudOwnerId: 'user-a',
    cloudFiles: {
      'f-a': { storagePath: 'user-a/f-a/a.pdf', storageProvider: 'supabase', sizeBytes: 100, ownerId: 'user-a' },
      'f-b': { storagePath: 'user-b/f-b/b.pdf', storageProvider: 'supabase', sizeBytes: 900, ownerId: 'user-b' },
      'f-legacy': { storagePath: 'user-a/f-legacy/l.pdf', storageProvider: 'supabase', sizeBytes: 50 }
    }
  };
  const state = makeAppState({
    files: [
      { id: 'f-a', name: 'a.pdf', path: 'a.pdf', folderId: null, unit: null, topicId: null, size: 100, lastModified: 1, type: 'application/pdf', source: 'cloud' },
      { id: 'f-b', name: 'b.pdf', path: 'b.pdf', folderId: null, unit: null, topicId: null, size: 900, lastModified: 1, type: 'application/pdf', source: 'cloud' },
      { id: 'f-legacy', name: 'l.pdf', path: 'l.pdf', folderId: null, unit: null, topicId: null, size: 50, lastModified: 1, type: 'application/pdf', source: 'cloud' }
    ]
  });
  const h = loadSyncHarness({ backend, online: false, storedMeta, state });
  t.after(() => h.cleanup());
  await h.init();

  const owned = h.CtcSync.getCloudFilesSync();
  assert.deepEqual(Object.keys(owned).sort(), ['f-a', 'f-legacy']);
  assert.equal(owned['f-b'], undefined);
  assert.equal(h.CtcSync.hasCloudCopy('f-a'), true);
  assert.equal(h.CtcSync.hasCloudCopy('f-legacy'), true);
  assert.equal(h.CtcSync.hasCloudCopy('f-b'), false);
  const usage = h.CtcSync.getCloudUsage();
  assert.equal(usage.usedBytes, 150);
  assert.equal(usage.fileCount, 2);
  assert.equal(usage.maxFileBytes, FIFTY_MIB);
  assert.equal(usage.quotaBytes, ONE_GIB);

  // Cannot delete another owner's cloud copy even if its record is present locally.
  await h.CtcSync.removeCloudCopy('f-b');
  assert.equal(backend.log.storageRemoves.length, 0);
  const meta = h.getStoredMeta();
  assert.ok(meta.cloudFiles['f-b'], 'foreign metadata is not silently mutated by the active owner');

  // The global owner guard suppresses all cloudFiles if metadata ownership conflicts with userId.
  const backend2 = createMockBackend({ activeUser: userA });
  const storedMeta2 = {
    ...storedMeta,
    cloudOwnerId: 'user-b'
  };
  const h2 = loadSyncHarness({ backend: backend2, online: false, storedMeta: storedMeta2, state });
  t.after(() => h2.cleanup());
  await h2.init();
  assert.deepEqual(clone(h2.CtcSync.getCloudFilesSync()), {});
  assert.equal(h2.CtcSync.hasCloudCopy('f-a'), false);
  assert.equal(h2.CtcSync.getCloudUsage().usedBytes, 0);
  assert.equal(h2.CtcSync.getCloudUsage().fileCount, 0);
  await h2.CtcSync.removeCloudCopy('f-a');
  assert.equal(backend2.log.storageRemoves.length, 0);
});

test('storage limits are consistently configured as 50 MiB cloud uploads, 1 GiB quota, and 1 GiB local files', () => {
  const configSrc = fs.readFileSync(path.join(rootDir, 'www', 'supabase-config.js'), 'utf8');
  const syncSrc = fs.readFileSync(path.join(rootDir, 'www', 'supabase-sync.js'), 'utf8');
  const indexSrc = fs.readFileSync(path.join(rootDir, 'www', 'index.html'), 'utf8');
  const electronSrc = fs.readFileSync(path.join(rootDir, 'electron', 'main.js'), 'utf8');
  const schemaSrc = fs.readFileSync(path.join(rootDir, 'supabase', 'schema.sql'), 'utf8');
  const migrationSrc = fs.readFileSync(
    path.join(rootDir, 'supabase', 'migrations', '20261220000001_dedup_and_large_uploads.sql'),
    'utf8'
  );

  assert.match(configSrc, /CLOUD_FILE_MAX_BYTES:\s*50\s*\*\s*1024\s*\*\s*1024/);
  assert.match(configSrc, /CLOUD_QUOTA_BYTES:\s*1024\s*\*\s*1024\s*\*\s*1024/);
  assert.match(syncSrc, /CLOUD_FILE_MAX_BYTES/);
  assert.match(schemaSrc, /file_size_limit\)\s*\n\s*values \('study-docs', 'study-docs', false, 52428800\)/);
  assert.match(schemaSrc, /size_bytes <= 52428800/);
  assert.match(migrationSrc, /--\s*update storage\.buckets set file_size_limit = 1073741824 where id = 'study-docs';/);
  assert.equal(/^\s*update storage\.buckets set file_size_limit = 1073741824/m.test(migrationSrc), false,
    '1 GiB bucket size is an explicit commented opt-in, not an automatic migration change');

  assert.match(indexSrc, /LOCAL_MAX_BYTES=1024\*1024\*1024/);
  assert.match(indexSrc, /blob\.size>1024\*1048576/);
  assert.match(indexSrc, /f\.size<=1024\*1048576/);
  assert.equal(/150\s*\*\s*1048576|150\s*MB/.test(indexSrc), false, 'no stale 150 MiB local guard remains');
  assert.match(electronSrc, /MAX_DOC_BYTES\s*=\s*1024\s*\*\s*1024\s*\*\s*1024/);
  assert.equal(/150\s*MB|150\s*\*\s*1024\s*\*\s*1024/.test(electronSrc), false, 'no stale 150 MB electron limit remains');
});
