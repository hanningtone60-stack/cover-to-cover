/*
 * Cover to Cover — Client-side Supabase Auth, Persistent Cloud Sync, Quota & Device Security Adapter
 * -------------------------------------------------------------------------------------------------
 * Works strictly offline in Guest mode when SUPABASE_URL / SUPABASE_ANON_KEY
 * are empty or unconfigured. Never stores service_role credentials.
 */
(function (global) {
  'use strict';

  const SYNC_DB_NAME = 'reading-tracker-sync';
  const SYNC_DB_VER = 2;
  const META_KEY = 'state';
  const DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 50 MB per file
  const DEFAULT_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GB free tier
  const STORAGE_BUCKET = 'study-docs';
  const DRIVE_TOKEN_KEY = 'reading-tracker.gdrive-token.v1';
  const GOOGLE_PKCE_KEY = 'reading-tracker.google-pkce.v1';
  const GOOGLE_OAUTH_INTENT_KEY = 'reading-tracker.google-intent.v1';
  const DEFAULT_GOOGLE_SCOPES = 'openid email profile https://www.googleapis.com/auth/drive.file';
  const DEFAULT_OAUTH_CALLBACK_PAGE = 'https://hanningtone60-stack.github.io/cover-to-cover/oauth-callback.html';

  const normName = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const makeId = () => (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : (Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4));

  let syncDbp = null;
  let sdkLoading = null;
  let sbClient = null;
  let sbClientSig = '';
  let bridge = null;
  let cachedState = null;
  let syncBusy = false;
  let syncState = 'idle'; // 'idle' | 'syncing' | 'synced' | 'error'
  let syncRetryAttempt = 0;
  let syncRetryTimer = 0;
  let uploadQueueBusy = false;
  let lastSyncError = '';
  let lastAuthError = '';
  let lastSyncAt = 0;
  let recoveryPending = false;
  let metaReadyPromise = null;
  let initPromise = null;
  let authLock = Promise.resolve();
  let alertPollTimer = 0;
  let realtimeSub = null;
  const SYNC_TIMEOUT_MS = 10000;
  const MAX_SYNC_RETRIES = 3;
  const MAX_DEAD_LETTER = 40;
  const completedAuthCodes = new Set();
  const inFlightAuthCallbacks = new Set();
  const activeTransfers = new Map(); // fileId -> { kind, pct, loaded, total, status, error }
  const TUS_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB resumable chunks

  function withTimeout(promise, ms = SYNC_TIMEOUT_MS, label = 'Cloud request') {
    let tid = 0;
    const timeout = new Promise((_, rej) => {
      tid = setTimeout(() => rej(new Error(`${label} timed out after ${Math.round(ms / 1000)}s.`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => { if (tid) clearTimeout(tid); });
  }

  async function fetchWithTimeout(url, options, ms = SYNC_TIMEOUT_MS) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const extSignal = options && options.signal;
    let onExtAbort = null;
    if (ctrl && extSignal) {
      if (extSignal.aborted) ctrl.abort();
      else {
        onExtAbort = () => { try { ctrl.abort(); } catch (e) {} };
        try { extSignal.addEventListener('abort', onExtAbort, { once: true }); } catch (e) {}
      }
    }
    const tid = ctrl ? setTimeout(() => ctrl.abort(), ms) : 0;
    try {
      return await fetch(url, { ...(options || {}), signal: ctrl ? ctrl.signal : undefined });
    } catch (e) {
      if (e && e.name === 'AbortError') {
        if (extSignal && extSignal.aborted) throw e;
        throw new Error('Request timed out. Your local data is safe.');
      }
      throw e;
    } finally {
      if (tid) clearTimeout(tid);
      if (onExtAbort) {
        try { extSignal.removeEventListener('abort', onExtAbort); } catch (e) {}
      }
    }
  }

  function isNonRetryableSyncError(err) {
    const code = String((err && (err.code || err.status)) || '');
    const msg = String((err && err.message) || err || '').toLowerCase();
    if (['400', '404', '409', '422', '22P02', '23502', '23503', '23505'].includes(code)) return true;
    return msg.includes('violates foreign key') || msg.includes('invalid input syntax') || msg.includes('null value in column');
  }

  function pushDeadLetter(meta, key, bucket, id, err, payload) {
    if (!meta.deadLetter) meta.deadLetter = [];
    const msg = friendlyError(err, 'Sync item failed');
    const existing = meta.deadLetter.find((d) => d.key === key);
    if (existing) {
      existing.error = msg;
      existing.failedAt = Date.now();
      existing.attempts = (existing.attempts || 1) + 1;
      if (payload !== undefined) existing.payload = clonePlainSyncMeta(payload);
    } else {
      meta.deadLetter.push({ key, bucket, id: id || '', error: msg, attempts: MAX_SYNC_RETRIES, failedAt: Date.now(), ...(payload !== undefined ? { payload: clonePlainSyncMeta(payload) } : {}) });
      if (meta.deadLetter.length > MAX_DEAD_LETTER) meta.deadLetter = meta.deadLetter.slice(-MAX_DEAD_LETTER);
    }
    if (meta.retryCounts) delete meta.retryCounts[key];
  }

  function recordItemFailureOrDeadLetter(meta, key, bucket, id, err, payload) {
    if (!meta.retryCounts) meta.retryCounts = {};
    if (isNonRetryableSyncError(err)) {
      pushDeadLetter(meta, key, bucket, id, err, payload);
      return true;
    }
    const nextCount = (meta.retryCounts[key] || 0) + 1;
    meta.retryCounts[key] = nextCount;
    if (nextCount >= MAX_SYNC_RETRIES) {
      pushDeadLetter(meta, key, bucket, id, err, payload);
      return true;
    }
    return false;
  }

  function friendlyError(err, fallback = 'Something went wrong. Your data on this device is safe.') {
    const raw = typeof err === 'string' ? err : ((err && (err.message || err.error_description || err.msg)) || '');
    const code = (err && (err.code || err.status)) ? String(err.code || err.status) : '';
    const low = raw.toLowerCase();

    if (!raw && !code) return fallback;
    if (low.includes('cloud_quota_exceeded') || low.includes('quota reached') || low.includes('quota exceeded')) {
      return 'You have reached the 1 GB free cloud storage quota. Remove older cloud copies to upload new files, or keep them saved on this device. Raising the cloud quota requires a paid Supabase plan.';
    }
    if (low.includes('permission denied') || code === '42501' || low.includes('row-level security')) {
      return 'Your sign-in session needs to be refreshed. Please sign in again to continue syncing — your local study data is safe.';
    }
    if (low.includes('jwt expired') || low.includes('invalid jwt') || low.includes('refresh_token') || code === '401') {
      return 'Your session has expired. Please sign in again to sync your data.';
    }
    if (low.includes('invalid login credentials')) {
      return 'Incorrect email or password. Please check your details and try again.';
    }
    if (low.includes('email not confirmed')) {
      return 'Please check your email inbox and confirm your account before signing in.';
    }
    if (low.includes('user already registered')) {
      return 'An account with this email already exists. Try signing in instead.';
    }
    if (low.includes('failed to fetch') || low.includes('networkerror') || low.includes('network request failed') || low.includes('load failed')) {
      return 'You appear to be offline. Changes are saved safely on this device and will sync once you reconnect.';
    }
    if (low.includes('access_denied') || low.includes('cancelled')) {
      return 'Google sign-in was cancelled.';
    }
    if (low.includes('flow state') || low.includes('code verifier')) {
      return 'That sign-in link expired. Please tap Google sign-in again.';
    }
    if (low.includes('database schema') || low.includes('object store') || low.includes('key path') || low.includes('pgrst204') || low.includes('schema cache')) {
      return 'Sync storage is updating its local schema. Please try again in a moment — your files are safe.';
    }
    return raw || fallback;
  }

  function getConfig() {
    const raw = (global.CTC_SUPABASE_CONFIG && typeof global.CTC_SUPABASE_CONFIG === 'object')
      ? global.CTC_SUPABASE_CONFIG
      : {};
    const url = String(raw.SUPABASE_URL || '').trim().replace(/\/+$/, '');
    const anonKey = String(raw.SUPABASE_ANON_KEY || '').trim();
    const maxFileBytes = Number(raw.CLOUD_FILE_MAX_BYTES) > 0 ? Number(raw.CLOUD_FILE_MAX_BYTES) : DEFAULT_MAX_BYTES;
    const quotaBytes = Number(raw.CLOUD_QUOTA_BYTES) > 0 ? Number(raw.CLOUD_QUOTA_BYTES) : DEFAULT_QUOTA_BYTES;
    const googleAndroidClientId = String(raw.GOOGLE_ANDROID_CLIENT_ID || '').trim();
    const googleDesktopClientId = String(raw.GOOGLE_DESKTOP_CLIENT_ID || '').trim();
    const googleScopes = String(raw.GOOGLE_OAUTH_SCOPES || DEFAULT_GOOGLE_SCOPES).trim();
    const oauthCallbackPageUrl = String(raw.OAUTH_CALLBACK_PAGE_URL || DEFAULT_OAUTH_CALLBACK_PAGE).trim();
    const googleWebRedirectUri = String(raw.GOOGLE_WEB_REDIRECT_URI || (url ? `${url}/auth/v1/callback` : '')).trim();
    return { url, anonKey, maxFileBytes, quotaBytes, googleAndroidClientId, googleDesktopClientId, googleScopes, oauthCallbackPageUrl, googleWebRedirectUri };
  }

  function getAuthConfig() {
    if (global.CtcAuthConfig && typeof global.CtcAuthConfig.resolveAuthConfig === 'function') {
      return global.CtcAuthConfig.resolveAuthConfig({ config: global.CTC_SUPABASE_CONFIG });
    }
    const cfg = getConfig();
    const native = !!(global.Capacitor && global.Capacitor.isNativePlatform && global.Capacitor.isNativePlatform());
    const isDesktop = !native && !!(global.ctcDesktop && global.ctcDesktop.isElectron);
    const redirectTo = native
      ? 'com.callifae.covertocover://auth-callback'
      : (isDesktop
        ? 'http://127.0.0.1:48120/oauth-callback'
        : ((global.location && global.location.origin && /^https?:/i.test(global.location.origin))
          ? (global.location.origin + global.location.pathname)
          : 'com.callifae.covertocover://auth-callback'));
    return {
      platform: native ? 'android' : (isDesktop ? 'desktop' : 'web'),
      callbackMode: native ? 'custom-scheme' : (isDesktop ? 'loopback' : 'web-origin'),
      isNative: native,
      isDesktop,
      isWeb: !native && !isDesktop,
      isLocalDev: false,
      appScheme: 'com.callifae.covertocover',
      customSchemeRedirectTo: 'com.callifae.covertocover://auth-callback',
      redirectTo,
      emailRedirectTo: native || isDesktop ? 'com.callifae.covertocover://auth-callback' : redirectTo,
      recoveryRedirectTo: native || isDesktop
        ? 'com.callifae.covertocover://auth-callback?type=recovery'
        : (redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'type=recovery'),
      desktopLoopbackPorts: [48120, 48121, 48122],
      desktopLoopbackPath: '/oauth-callback',
      supabaseUrl: cfg.url,
      supabaseAnonKey: cfg.anonKey,
      googleWebRedirectUri: cfg.googleWebRedirectUri,
      googleScopes: cfg.googleScopes
    };
  }

  function isValidUrl(url) {
    return /^https:\/\/[a-z0-9.-]+/i.test(url);
  }

  function isConfigured() {
    const c = getConfig();
    return isValidUrl(c.url) && c.anonKey.length > 0;
  }

  function detectDeviceDetails() {
    const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
    const pf = typeof navigator !== 'undefined' ? (navigator.platform || '') : '';
    const native = !!(global.Capacitor && global.Capacitor.isNativePlatform && global.Capacitor.isNativePlatform());
    const isElectron = /Electron\//i.test(ua) || !!global.ctcDesktop;
    let platform = 'web';
    if (native) {
      const capPlat = global.Capacitor && typeof global.Capacitor.getPlatform === 'function' ? global.Capacitor.getPlatform() : 'android';
      platform = capPlat === 'ios' ? 'ios' : 'android';
    } else if (isElectron) {
      platform = 'electron';
    }
    let os = 'Unknown';
    if (/Android/i.test(ua)) os = 'Android';
    else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
    else if (/Windows|Win32|Win64/i.test(ua + pf)) os = 'Windows';
    else if (/Mac/i.test(ua + pf)) os = 'macOS';
    else if (/Linux/i.test(ua + pf)) os = 'Linux';

    let deviceName = 'Study Device';
    if (platform === 'android') {
      const m = /Android[^;]*;\s*([^;)]+?)(?:\s+Build|\))/i.exec(ua);
      deviceName = (m && m[1] && !/wv/i.test(m[1])) ? m[1].trim().slice(0, 48) : 'Android Phone';
    } else if (platform === 'ios') {
      deviceName = /iPad/i.test(ua) ? 'iPad' : 'iPhone';
    } else if (platform === 'electron') {
      deviceName = `${os} Desktop App`;
    } else {
      let browser = 'Browser';
      if (/Edg\//i.test(ua)) browser = 'Edge';
      else if (/Chrome\//i.test(ua)) browser = 'Chrome';
      else if (/Firefox\//i.test(ua)) browser = 'Firefox';
      else if (/Safari\//i.test(ua)) browser = 'Safari';
      deviceName = `${browser} on ${os}`;
    }
    return { deviceName, platform, os };
  }

  function extractDisplayName(user) {
    if (!user) return '';
    const md = user.user_metadata || {};
    const raw = String(md.full_name || md.name || md.given_name || md.preferred_username || '').trim();
    if (!raw || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(raw)) return '';
    return raw.slice(0, 80);
  }

  function extractAvatarUrl(user) {
    if (!user || !user.user_metadata) return '';
    return String(user.user_metadata.avatar_url || user.user_metadata.picture || '').trim().slice(0, 400);
  }

  function emptyDirty() {
    return {
      profile: false,
      units: [],
      topics: [],
      topicBases: [],
      files: [],
      annotations: [],
      reminders: [],
      links: [],
      aiChats: []
    };
  }

  function emptyBase() {
    return {
      profile: null,
      units: {},
      topics: {},
      files: {},
      reminders: {},
      links: {},
      annotations: {},
      aiChats: {},
      tocs: {}
    };
  }

  function defaultMeta() {
    return {
      deviceId: 'dev-' + makeId(),
      userId: null,
      lastSignedInUserId: null,
      lastSignedInEmail: '',
      userEmail: '',
      userName: '',
      avatarUrl: '',
      provider: '',
      subscriptionTier: 'free',
      quotaBytes: DEFAULT_QUOTA_BYTES,
      serverUsedBytes: null,
      storageProvider: 'supabase', // 'supabase' | 'google_drive'
      lastPullAt: null,
      deviceRegisteredForUser: null,
      seenAlertIds: [],
      dirty: emptyDirty(),
      dirtyRevs: {}, // { [bucket]: number | { [id]: number } } — preserves edits made while a push is in flight
      deleteRevs: {}, // { [table:id]: number }
      deletes: [], // { table, id, deletedAt }
      annDeletedIds: {}, // { [fileId]: string[] }
      readEvents: [], // { eventId, topicId, deviceId, delta, occurredAt }
      topicCounters: {}, // { [topicId]: { baseReads, deviceCounts, manualOffset } }
      cloudFiles: {}, // { [fileId]: { storagePath, driveFileId, storageProvider, sizeBytes, sha256, syncedAt } }
      cloudOwnerId: null, // userId that owns cloudFiles/cloud state; cleared on account switch
      editedAt: { profile: 0, units: {}, topics: {}, reminders: {}, files: {}, annotations: {}, links: {}, topicBases: {}, aiChats: {} },
      base: emptyBase(), // last successfully synced snapshots used for 3-way conflict detection/merge
      pendingUploads: {}, // { [fileId]: { tusUrl, offset, storagePath, sizeBytes, sha256, userId, error, updatedAt } }
      retryCounts: {}, // { [key]: number }
      deadLetter: [] // [{ key, bucket, id, error, attempts, failedAt }]
    };
  }

  function ensureSyncStores(db) {
    if (!db.objectStoreNames.contains('meta')) {
      db.createObjectStore('meta');
    }
  }

  function openSyncDb() {
    if (syncDbp) return syncDbp;
    syncDbp = new Promise((res, rej) => {
      const bindDb = (d) => {
        d.onclose = () => { syncDbp = null; };
        d.onversionchange = () => { try { d.close(); } catch (e) {} syncDbp = null; };
      };
      const openWithUpgrade = (ver) => {
        const req = ver ? indexedDB.open(SYNC_DB_NAME, ver) : indexedDB.open(SYNC_DB_NAME);
        req.onupgradeneeded = () => { ensureSyncStores(req.result); };
        req.onsuccess = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains('meta')) {
            const nextVer = (Number(d.version) || SYNC_DB_VER) + 1;
            try { d.close(); } catch (e) {}
            openWithUpgrade(nextVer);
            return;
          }
          bindDb(d);
          res(d);
        };
        req.onerror = () => {
          const err = req.error;
          if (err && err.name === 'VersionError' && ver) {
            try {
              const probe = indexedDB.open(SYNC_DB_NAME);
              probe.onsuccess = () => {
                const pd = probe.result;
                if (pd.objectStoreNames.contains('meta')) {
                  bindDb(pd);
                  res(pd);
                } else {
                  const nextVer = (Number(pd.version) || 1) + 1;
                  try { pd.close(); } catch (e) {}
                  openWithUpgrade(nextVer);
                }
              };
              probe.onerror = () => { syncDbp = null; rej(probe.error || err); };
              return;
            } catch (e2) {}
          }
          syncDbp = null;
          rej(err);
        };
      };
      try {
        openWithUpgrade(SYNC_DB_VER);
      } catch (e) {
        syncDbp = null;
        rej(e);
      }
    });
    return syncDbp;
  }

  function clonePlainSyncMeta(obj) {
    try { return JSON.parse(JSON.stringify(obj)); } catch (e) { return defaultMeta(); }
  }

  function normalizeMeta(rec) {
    const base = defaultMeta();
    if (!rec || typeof rec !== 'object') return base;
    const dirtyBase = base.dirty;
    const rawDirty = (rec.dirty && typeof rec.dirty === 'object') ? rec.dirty : {};
    const dirty = { ...dirtyBase, profile: !!rawDirty.profile };
    for (const k of ['units', 'topics', 'topicBases', 'files', 'annotations', 'reminders', 'links', 'aiChats']) {
      dirty[k] = Array.isArray(rawDirty[k]) ? [...new Set(rawDirty[k].filter(Boolean).map(String))] : [];
    }
    const rawBase = (rec.base && typeof rec.base === 'object') ? rec.base : {};
    const baseSnap = emptyBase();
    for (const k of ['units', 'topics', 'files', 'reminders', 'links', 'annotations', 'aiChats', 'tocs']) {
      baseSnap[k] = (rawBase[k] && typeof rawBase[k] === 'object' && !Array.isArray(rawBase[k])) ? rawBase[k] : {};
    }
    baseSnap.profile = rawBase.profile && typeof rawBase.profile === 'object' ? rawBase.profile : null;
    const rawEdited = (rec.editedAt && typeof rec.editedAt === 'object') ? rec.editedAt : {};
    const editedAt = { ...base.editedAt, ...rawEdited };
    editedAt.profile = Number(rawEdited.profile) || 0;
    for (const k of ['units', 'topics', 'reminders', 'files', 'annotations', 'links', 'topicBases', 'aiChats']) {
      editedAt[k] = (rawEdited[k] && typeof rawEdited[k] === 'object' && !Array.isArray(rawEdited[k])) ? rawEdited[k] : {};
    }
    const cleanMap = (v) => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
    const cleanIntMap = (v) => {
      const out = {};
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k, n] of Object.entries(v)) out[k] = Math.max(0, Number(n) || 0);
      }
      return out;
    };
    const dirtyRevs = { profile: Math.max(0, Number(rec.dirtyRevs && rec.dirtyRevs.profile) || 0) };
    for (const k of ['units', 'topics', 'topicBases', 'files', 'annotations', 'reminders', 'links', 'aiChats']) {
      dirtyRevs[k] = cleanIntMap(rec.dirtyRevs && rec.dirtyRevs[k]);
    }
    const annDeletedIds = {};
    if (rec.annDeletedIds && typeof rec.annDeletedIds === 'object' && !Array.isArray(rec.annDeletedIds)) {
      for (const [fid, ids] of Object.entries(rec.annDeletedIds)) {
        if (Array.isArray(ids)) annDeletedIds[fid] = [...new Set(ids.filter(Boolean).map(String))].slice(-250);
      }
    }
    const deletes = Array.isArray(rec.deletes)
      ? rec.deletes.filter((d) => d && d.table && d.id).map((d) => ({ table: String(d.table), id: String(d.id), deletedAt: d.deletedAt || new Date().toISOString() }))
      : [];
    const pendingUploads = {};
    if (rec.pendingUploads && typeof rec.pendingUploads === 'object' && !Array.isArray(rec.pendingUploads)) {
      for (const [fid, pu] of Object.entries(rec.pendingUploads)) {
        if (pu && typeof pu === 'object') pendingUploads[fid] = { ...pu };
      }
    }
    return {
      ...base,
      ...rec,
      dirty,
      dirtyRevs,
      deleteRevs: cleanIntMap(rec.deleteRevs),
      deletes,
      base: baseSnap,
      annDeletedIds,
      seenAlertIds: Array.isArray(rec.seenAlertIds) ? rec.seenAlertIds.slice(-100) : [],
      readEvents: Array.isArray(rec.readEvents) ? rec.readEvents.filter((ev) => ev && ev.eventId && ev.topicId) : [],
      topicCounters: cleanMap(rec.topicCounters),
      cloudFiles: cleanMap(rec.cloudFiles),
      cloudOwnerId: rec.cloudOwnerId ? String(rec.cloudOwnerId) : null,
      editedAt,
      pendingUploads,
      retryCounts: cleanIntMap(rec.retryCounts),
      deadLetter: Array.isArray(rec.deadLetter) ? rec.deadLetter.filter((d) => d && d.key) : []
    };
  }

  async function persistMetaRaw(safeNext) {
    try {
      const db = await openSyncDb();
      await new Promise((res, rej) => {
        const tx = db.transaction('meta', 'readwrite');
        tx.objectStore('meta').put(safeNext, META_KEY);
        tx.oncomplete = () => res(true);
        tx.onerror = () => rej(tx.error);
        tx.onabort = () => rej(tx.error || new Error('Meta write aborted'));
      });
    } catch (e) {}
  }

  // readMeta always returns an isolated snapshot so a stale local variable can never silently
  // overwrite newer edits. All read-modify-write cycles must go through mutateMeta().
  async function readMeta() {
    if (!cachedState) {
      try {
        const db = await openSyncDb();
        const rec = await new Promise((res) => {
          const tx = db.transaction('meta', 'readonly');
          const r = tx.objectStore('meta').get(META_KEY);
          tx.oncomplete = () => res(r.result || null);
          tx.onerror = () => res(null);
        });
        cachedState = normalizeMeta(rec);
        if (!rec) await persistMetaRaw(cachedState);
      } catch (e) {
        cachedState = defaultMeta();
      }
    }
    return clonePlainSyncMeta(cachedState);
  }

  async function writeMeta(next) {
    const safeNext = normalizeMeta(clonePlainSyncMeta(next || defaultMeta()));
    cachedState = safeNext;
    await persistMetaRaw(safeNext);
    return clonePlainSyncMeta(safeNext);
  }

  // Serialized atomic metadata mutation queue. Mutators receive a private draft and may be sync
  // or async (only for local bridge storage reads/writes, never long network waits).
  let metaMutationQueue = Promise.resolve();
  function mutateMeta(mutator) {
    const run = async () => {
      const current = await readMeta();
      const draft = clonePlainSyncMeta(current);
      const result = await mutator(draft);
      await writeMeta(draft);
      return result;
    };
    const p = metaMutationQueue.then(run, run);
    metaMutationQueue = p.then(() => {}, () => {});
    return p;
  }

  function getDirtyRev(meta, bucket, id) {
    if (!meta || !meta.dirtyRevs) return 0;
    if (bucket === 'profile') return Number(meta.dirtyRevs.profile) || 0;
    const map = meta.dirtyRevs[bucket];
    if (bucket === 'deletes') return Number((meta.deleteRevs && meta.deleteRevs[id]) || 0);
    return Number((map && map[id]) || 0);
  }

  function bumpDirtyRev(meta, bucket, id) {
    if (!meta.dirtyRevs) meta.dirtyRevs = {};
    if (bucket === 'profile') {
      meta.dirtyRevs.profile = (Number(meta.dirtyRevs.profile) || 0) + 1;
      return meta.dirtyRevs.profile;
    }
    const map = meta.dirtyRevs[bucket] || (meta.dirtyRevs[bucket] = {});
    map[id] = (Number(map[id]) || 0) + 1;
    return map[id];
  }

  function bumpDeleteRev(meta, table, id) {
    if (!meta.deleteRevs) meta.deleteRevs = {};
    const key = `${table}:${id}`;
    meta.deleteRevs[key] = (Number(meta.deleteRevs[key]) || 0) + 1;
    return meta.deleteRevs[key];
  }

  function addDirty(meta, bucket, id) {
    if (!meta.dirty) meta.dirty = emptyDirty();
    const now = Date.now();
    if (!meta.editedAt) meta.editedAt = defaultMeta().editedAt;
    if (bucket === 'profile') {
      meta.dirty.profile = true;
      meta.editedAt.profile = now;
      bumpDirtyRev(meta, 'profile');
      return;
    }
    const list = meta.dirty[bucket] || (meta.dirty[bucket] = []);
    if (id && !list.includes(id)) list.push(id);
    if (id) {
      if (!meta.editedAt[bucket] || typeof meta.editedAt[bucket] !== 'object') meta.editedAt[bucket] = {};
      meta.editedAt[bucket][id] = now;
      bumpDirtyRev(meta, bucket, id);
    }
  }

  function clearDirtyIfSameRev(meta, bucket, id, rev) {
    if (bucket === 'profile') {
      if ((Number(meta.dirtyRevs && meta.dirtyRevs.profile) || 0) === rev) {
        meta.dirty.profile = false;
        if (meta.dirtyRevs) delete meta.dirtyRevs.profile;
      }
      return;
    }
    if (getDirtyRev(meta, bucket, id) !== rev) return;
    if (Array.isArray(meta.dirty[bucket])) meta.dirty[bucket] = meta.dirty[bucket].filter((x) => x !== id);
    if (meta.dirtyRevs && meta.dirtyRevs[bucket]) delete meta.dirtyRevs[bucket][id];
  }

  function ensureDirty(meta, bucket, id) {
    if (bucket === 'profile') {
      if (!meta.dirty.profile) addDirty(meta, 'profile');
      return;
    }
    if (!(meta.dirty[bucket] || []).includes(id)) addDirty(meta, bucket, id);
  }

  function getPendingCount(meta) {
    const m = meta || cachedState;
    if (!m || !m.dirty) return 0;
    const len = (k) => (Array.isArray(m.dirty[k]) ? m.dirty[k].length : 0);
    return (m.dirty.profile ? 1 : 0) +
      len('units') + len('topics') + len('files') +
      len('annotations') + len('reminders') + len('links') + len('aiChats') +
      (m.deletes ? m.deletes.length : 0) +
      (m.readEvents ? m.readEvents.length : 0) +
      Object.values(m.pendingUploads || {}).length;
  }

  // Clear/scopes all account-derived sync state at account boundaries so one account's
  // cloud pointers, pending uploads or queued deletes can never be applied to another.
  function resetAccountDerivedMeta(m) {
    if (!m) return;
    m.cloudFiles = {};
    m.cloudOwnerId = null;
    m.pendingUploads = {};
    m.topicCounters = {};
    m.base = emptyBase();
    m.dirty = emptyDirty();
    m.dirtyRevs = {};
    m.deletes = [];
    m.deleteRevs = {};
    m.annDeletedIds = {};
    m.editedAt = defaultMeta().editedAt;
    m.deadLetter = [];
    m.retryCounts = {};
    m.readEvents = [];
    m.seenAlertIds = [];
    m.subscriptionTier = 'free';
    m.quotaBytes = DEFAULT_QUOTA_BYTES;
    m.serverUsedBytes = null;
    m.storageProvider = 'supabase';
  }

  function applyRecoveryUserInMeta(m, user) {
    if (!m || !user || !user.id) return;
    const prevOwner = m.lastSignedInUserId || m.userId;
    if (prevOwner && prevOwner !== user.id) {
      resetAccountDerivedMeta(m);
      m.userName = '';
      m.avatarUrl = '';
    }
    m.userId = user.id;
    m.userEmail = user.email || '';
    if (!m.userName) m.userName = extractDisplayName(user) || '';
    if (!m.avatarUrl) m.avatarUrl = extractAvatarUrl(user) || '';
  }

  function saveDriveToken(token, expiresInSec, extra) {
    if (!token) return;
    try {
      const prev = loadDriveTokenData() || {};
      const exp = Date.now() + Math.max(300, (Number(expiresInSec) || 3500) - 60) * 1000;
      const rec = {
        token: String(token),
        exp,
        refreshToken: (extra && extra.refreshToken) || prev.refreshToken || '',
        clientId: (extra && extra.clientId) || prev.clientId || ''
      };
      localStorage.setItem(DRIVE_TOKEN_KEY, JSON.stringify(rec));
    } catch (e) {}
  }

  function loadDriveTokenData() {
    try {
      const raw = localStorage.getItem(DRIVE_TOKEN_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw);
      return o && typeof o === 'object' ? o : null;
    } catch (e) {
      return null;
    }
  }

  function loadDriveToken() {
    const o = loadDriveTokenData();
    if (!o || !o.token || (o.exp && Date.now() > o.exp)) return '';
    return String(o.token);
  }

  async function getValidDriveToken() {
    const cur = loadDriveToken();
    if (cur) return cur;
    const o = loadDriveTokenData();
    if (o && o.refreshToken && o.clientId) {
      try {
        const res = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: o.clientId,
            refresh_token: o.refreshToken,
            grant_type: 'refresh_token'
          }).toString()
        }, SYNC_TIMEOUT_MS);
        const data = await res.json().catch(() => ({}));
        if (res.ok && data && data.access_token) {
          saveDriveToken(data.access_token, data.expires_in || 3500, { refreshToken: data.refresh_token || o.refreshToken, clientId: o.clientId });
          return String(data.access_token);
        }
      } catch (e) {}
    }
    return '';
  }

  function clearDriveToken() {
    try { localStorage.removeItem(DRIVE_TOKEN_KEY); } catch (e) {}
  }

  function hasGoogleDriveToken() {
    const o = loadDriveTokenData();
    if (!o) return false;
    if (o.token && (!o.exp || Date.now() <= o.exp)) return true;
    return !!(o.refreshToken && o.clientId);
  }

  async function loadSdk() {
    if (global.supabase && typeof global.supabase.createClient === 'function') return global.supabase;
    if (sdkLoading) return sdkLoading;
    sdkLoading = new Promise((res, rej) => {
      const sc = document.createElement('script');
      sc.src = 'vendor/supabase.min.js';
      sc.onload = () => res(global.supabase);
      sc.onerror = () => rej(new Error('Could not load authentication module.'));
      document.head.appendChild(sc);
    });
    return sdkLoading;
  }

  async function getClient() {
    if (!isConfigured()) return null;
    const c = getConfig();
    const sig = c.url + '|' + c.anonKey;
    if (sbClient && sbClientSig === sig) return sbClient;
    const sdk = await loadSdk();
    sbClient = sdk.createClient(c.url, c.anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        flowType: 'pkce'
      }
    });
    if (sbClient && sbClient.auth && typeof sbClient.auth.onAuthStateChange === 'function') {
      sbClient.auth.onAuthStateChange(async (event, session) => {
        if (session && session.provider_token) {
          saveDriveToken(session.provider_token, 3500);
        }
        if (event === 'PASSWORD_RECOVERY') {
          recoveryPending = true;
          if (session && session.user) {
            await mutateMeta((m) => { applyRecoveryUserInMeta(m, session.user); });
          }
          if (bridge && bridge.onRecoveryRequested) bridge.onRecoveryRequested();
          if (bridge && bridge.onStatusChange) bridge.onStatusChange();
        } else if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'INITIAL_SESSION') {
          if (session && session.user) {
            const su = session.user;
            await mutateMeta((m) => {
              // Never race an account switch here: finishAuthenticatedSession performs the
              // owner-boundary reset before changing userId/lastSignedInUserId.
              if (m.lastSignedInUserId && m.lastSignedInUserId !== su.id) return;
              m.userId = su.id;
              m.userEmail = su.email || m.userEmail || '';
              m.lastSignedInEmail = m.userEmail;
              if (!m.userName) m.userName = extractDisplayName(su);
              if (!m.avatarUrl) m.avatarUrl = extractAvatarUrl(su);
              m.provider = (su.app_metadata && su.app_metadata.provider) || m.provider || 'email';
            });
            if (bridge && bridge.onStatusChange) bridge.onStatusChange();
          }
        } else if (event === 'SIGNED_OUT') {
          await mutateMeta((m) => {
            if (!m.userId) return;
            m.userId = null;
            m.userEmail = '';
            m.userName = '';
            m.avatarUrl = '';
            m.provider = '';
            m.deviceRegisteredForUser = null;
            m.lastPullAt = null;
            resetAccountDerivedMeta(m);
          });
          stopAlertListeners();
          recoveryPending = false;
          if (bridge && bridge.onStatusChange) bridge.onStatusChange();
        }
      });
    }
    sbClientSig = sig;
    return sbClient;
  }

  // Always verify a valid authenticated session JWT before hitting any RLS-protected table/storage
  async function requireValidSession(client) {
    if (!client || !client.auth) throw new Error('Cloud sync is not configured.');
    let { data, error } = await client.auth.getSession();
    let session = data && data.session ? data.session : null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (session && session.expires_at && session.expires_at < nowSec + 45) {
      const refreshed = await client.auth.refreshSession().catch(() => null);
      if (refreshed && refreshed.data && refreshed.data.session) {
        session = refreshed.data.session;
      }
    }
    if (!session || !session.access_token || !session.user || !session.user.id) {
      await mutateMeta((m) => {
        if (m.userId) {
          m.userId = null;
          m.userEmail = '';
          m.userName = '';
          m.avatarUrl = '';
          m.provider = '';
          m.deviceRegisteredForUser = null;
        }
      });
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
      throw new Error(error ? friendlyError(error) : 'Your session has expired. Please sign in again to sync.');
    }
    if (session.provider_token) saveDriveToken(session.provider_token, 3500);
    return session;
  }

  async function ensureUserProfile(client, sessionUser) {
    const uid = sessionUser && sessionUser.id;
    if (!uid) return null;
    const dName = extractDisplayName(sessionUser);
    const email = sessionUser.email || '';
    const avatar = extractAvatarUrl(sessionUser);

    if (typeof client.rpc === 'function') {
      const { data, error } = await client.rpc('ensure_user_profile', {
        p_display_name: dName || null,
        p_email: email || null,
        p_avatar_url: avatar || null
      });
      if (!error && data) return data;
    }

    // Fallback direct select/upsert when RPC is absent
    const { data: existing, error: selErr } = await client
      .from('user_profiles')
      .select('*')
      .eq('user_id', uid)
      .maybeSingle();
    if (selErr) throw selErr;
    if (existing) return existing;

    const { data: inserted, error: insErr } = await client
      .from('user_profiles')
      .upsert({
        user_id: uid,
        email,
        display_name: dName,
        avatar_url: avatar,
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id' })
      .select('*')
      .maybeSingle();
    if (insErr) throw insErr;
    return inserted;
  }

  async function sha256Hex(bytes) {
    try {
      const dig = await crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(dig)).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch (e) {
      return '';
    }
  }

  function getOwnedCloudFiles(meta) {
    const m = meta || cachedState;
    const map = (m && m.cloudFiles && typeof m.cloudFiles === 'object') ? m.cloudFiles : {};
    const uid = m && m.userId;
    const owner = m && m.cloudOwnerId;
    if (uid && owner && owner !== uid) return {};
    const out = {};
    for (const [fid, entry] of Object.entries(map)) {
      if (!entry) continue;
      if (uid && entry.ownerId && entry.ownerId !== uid) continue;
      out[fid] = entry;
    }
    return out;
  }

  function getCloudFilesSync() {
    return getOwnedCloudFiles(cachedState);
  }

  function getCloudUsage(meta) {
    const cfg = getConfig();
    const m = meta || cachedState;
    const map = getOwnedCloudFiles(m);
    let localCalcBytes = 0;
    let fileCount = 0;
    for (const entry of Object.values(map)) {
      if (entry && entry.storagePath && (entry.storageProvider || 'supabase') === 'supabase') {
        localCalcBytes += Math.max(0, Number(entry.sizeBytes) || 0);
        fileCount++;
      }
    }
    const quotaBytes = (m && Number(m.quotaBytes) > 0) ? Number(m.quotaBytes) : cfg.quotaBytes;
    const usedBytes = (m && typeof m.serverUsedBytes === 'number' && m.serverUsedBytes >= 0)
      ? Math.max(m.serverUsedBytes, localCalcBytes)
      : localCalcBytes;
    const pct = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0;
    return {
      usedBytes,
      quotaBytes,
      maxFileBytes: cfg.maxFileBytes,
      tier: (m && m.subscriptionTier) || 'free',
      storageProvider: (m && m.storageProvider) || 'supabase',
      fileCount,
      pct,
      warn: pct >= 80,
      full: usedBytes >= quotaBytes
    };
  }

  function getTransfer(fileId) {
    return activeTransfers.get(fileId) || null;
  }

  function hasCloudCopy(fileId) {
    const meta = cachedState;
    const cf = meta ? getOwnedCloudFiles(meta)[fileId] : null;
    if (cf && (cf.storagePath || cf.driveFileId)) return true;
    const S = bridge && bridge.getState ? bridge.getState() : null;
    const rec = S && Array.isArray(S.files) ? S.files.find((x) => x.id === fileId) : null;
    return !!(rec && (rec.driveFileId || rec.cloudPath));
  }

  function reconcilePendingUploads(meta, S) {
    if (!meta || !meta.pendingUploads) return false;
    let changed = false;
    const files = (S && Array.isArray(S.files)) ? S.files : [];
    const byId = new Map(files.map((f) => [f.id, f]));
    if (!meta.cloudFiles) meta.cloudFiles = {};
    for (const [fid, pu] of Object.entries(meta.pendingUploads)) {
      if (!pu) { delete meta.pendingUploads[fid]; changed = true; continue; }
      // Pending upload state from another account must never be resumed or leaked across owners.
      if (pu.userId && meta.userId && String(pu.userId) !== String(meta.userId)) {
        delete meta.pendingUploads[fid];
        changed = true;
        continue;
      }
      const cf = meta.cloudFiles[fid];
      const cfOwned = cf && (!cf.ownerId || !meta.userId || String(cf.ownerId) === String(meta.userId));
      if (cfOwned && ((cf.storageProvider === 'google_drive' && cf.driveFileId) || cf.storagePath)) {
        delete meta.pendingUploads[fid];
        changed = true;
        continue;
      }
      const rec = byId.get(fid);
      if (rec && (rec.driveFileId || rec.cloudPath)) {
        const prov = rec.driveFileId ? 'google_drive' : 'supabase';
        if (!pu.provider || pu.provider === prov) {
          meta.cloudFiles[fid] = {
            storagePath: rec.cloudPath || '',
            driveFileId: rec.driveFileId || '',
            storageProvider: prov,
            sizeBytes: rec.size || pu.sizeBytes || 0,
            sha256: pu.sha256 || rec.sha256 || '',
            syncedAt: Date.now(),
            ownerId: meta.userId || pu.userId || null
          };
          meta.cloudOwnerId = meta.userId || meta.cloudOwnerId || null;
          delete meta.pendingUploads[fid];
          changed = true;
          continue;
        }
      }
      // IMPORTANT: do NOT drop pending uploads merely because offset >= totalSize.
      // The storage object may not have been finalized into metadata yet (interrupted between
      // the last chunk and metadata commit). Keeping the entry lets HEAD/resume finalize it.
    }
    return changed;
  }

  function fileSyncBadge(f) {
    const meta = cachedState;
    const c = getConfig();
    const cf = meta ? getOwnedCloudFiles(meta)[f.id] : null;
    const rawPu = meta && meta.pendingUploads ? meta.pendingUploads[f.id] : null;
    const pu = rawPu && (!rawPu.userId || !meta.userId || String(rawPu.userId) === String(meta.userId)) ? rawPu : null;
    const tr = activeTransfers.get(f.id);
    const signedIn = !!(meta && meta.userId && isConfigured());
    const hasCloudRef = !!(cf && (cf.storagePath || cf.driveFileId)) || !!(f.driveFileId || f.cloudPath);
    if (tr && tr.status === 'running') {
      const verb = tr.kind === 'download' ? 'Downloading' : 'Uploading';
      return { state: 'cloud-only', label: `${verb} ${tr.pct}%`, canUpload: false, canDownload: false, canRemoveCloud: false, transfer: tr };
    }
    if (pu && !hasCloudRef) {
      const pct = Math.min(99, Math.round(((pu.offset || 0) / Math.max(1, pu.sizeBytes || f.size || 1)) * 100));
      return { state: 'over-limit', label: pct > 0 ? `Upload paused (${pct}%)` : 'Waiting to upload', canUpload: signedIn, canDownload: false, canRemoveCloud: false, resumeUpload: true, transfer: tr };
    }
    if ((cf && cf.storageProvider === 'google_drive' && cf.driveFileId) || f.driveFileId) {
      if (f.source === 'cloud') {
        return { state: 'cloud-only', label: 'Google Drive (tap to download)', canUpload: false, canDownload: signedIn, canRemoveCloud: false };
      }
      return { state: 'cloud-synced', label: 'Google Drive synced', canUpload: false, canDownload: false, canRemoveCloud: signedIn };
    }
    if (f.source === 'cloud') {
      if ((cf && cf.storagePath) || f.cloudPath) {
        return { state: 'cloud-only', label: 'In cloud (tap to download)', canUpload: false, canDownload: signedIn, canRemoveCloud: false };
      }
      return { state: 'local-only', label: 'Saved on another device only', canUpload: false, canDownload: false, canRemoveCloud: false };
    }
    if ((cf && cf.storagePath) || f.cloudPath) {
      return { state: 'cloud-synced', label: 'Cloud synced', canUpload: false, canDownload: false, canRemoveCloud: signedIn };
    }
    if ((f.size || 0) > c.maxFileBytes) {
      return { state: 'over-limit', label: 'Device only (over 50 MB)', canUpload: false, canDownload: false, canRemoveCloud: false };
    }
    return { state: 'local-only', label: signedIn ? 'On this device' : 'Saved on this device', canUpload: signedIn, canDownload: false, canRemoveCloud: false };
  }

  async function recordTopicRead(topicId, occurredAt) {
    await mutateMeta((m) => {
      const ts = occurredAt || Date.now();
      if (!m.topicCounters) m.topicCounters = {};
      const tc = m.topicCounters[topicId] || (m.topicCounters[topicId] = { baseReads: 0, deviceCounts: {} });
      if (!tc.deviceCounts) tc.deviceCounts = {};
      tc.deviceCounts[m.deviceId] = (Number(tc.deviceCounts[m.deviceId]) || 0) + 1;
      m.readEvents.push({
        eventId: makeId(),
        topicId,
        deviceId: m.deviceId,
        delta: 1,
        occurredAt: ts
      });
      addDirty(m, 'topics', topicId);
    });
  }

  async function recordManualTopicEdit(topicId, prevReads, nextReads) {
    await mutateMeta((m) => {
      const delta = nextReads - prevReads;
      if (!m.topicCounters) m.topicCounters = {};
      const tc = m.topicCounters[topicId] || (m.topicCounters[topicId] = { baseReads: Math.max(0, prevReads), deviceCounts: {} });
      if (!tc.deviceCounts) tc.deviceCounts = {};
      const ts = Date.now();
      if (delta !== 0) {
        tc.deviceCounts[m.deviceId] = (Number(tc.deviceCounts[m.deviceId]) || 0) + delta;
        m.readEvents.push({
          eventId: makeId(),
          topicId,
          deviceId: m.deviceId,
          delta,
          occurredAt: ts
        });
      }
      addDirty(m, 'topics', topicId);
    });
  }

  async function markDirty(bucket, id) {
    await mutateMeta((m) => {
      addDirty(m, bucket, id);
    });
  }

  function queueDeleteInMeta(m, table, id) {
    if (!id) return;
    if (!m.deletes.some((d) => d.table === table && d.id === id)) {
      m.deletes.push({ table, id, deletedAt: new Date().toISOString() });
    }
    bumpDeleteRev(m, table, id);
    const tableBucket = {
      units: 'units', topics: 'topics', study_files: 'files', reminders: 'reminders',
      file_annotations: 'annotations', ai_conversations: 'aiChats', unit_links: 'links'
    }[table];
    if (tableBucket && Array.isArray(m.dirty[tableBucket])) {
      m.dirty[tableBucket] = m.dirty[tableBucket].filter((x) => x !== id);
      if (m.dirtyRevs && m.dirtyRevs[tableBucket]) delete m.dirtyRevs[tableBucket][id];
    }
    if (table === 'topics') {
      m.dirty.topicBases = (m.dirty.topicBases || []).filter((x) => x !== id);
      if (m.dirtyRevs && m.dirtyRevs.topicBases) delete m.dirtyRevs.topicBases[id];
      m.readEvents = (m.readEvents || []).filter((ev) => ev.topicId !== id);
      if (m.topicCounters && m.topicCounters[id]) delete m.topicCounters[id];
    } else if (table === 'study_files') {
      if (m.cloudFiles) delete m.cloudFiles[id];
      if (m.pendingUploads) delete m.pendingUploads[id];
    } else if (table === 'file_annotations') {
      if (m.annDeletedIds) delete m.annDeletedIds[id];
    }
  }

  async function markDeleted(table, id, extraAnnDeletedIds) {
    await mutateMeta((m) => {
      queueDeleteInMeta(m, table, id);
      if (table === 'file_annotations' && Array.isArray(extraAnnDeletedIds)) {
        m.annDeletedIds[id] = [...new Set([...(m.annDeletedIds[id] || []), ...extraAnnDeletedIds])].slice(-250);
      }
    });
  }

  async function deleteAllUnits(unitIds, topicIds, linkIds, detachedFileIds, detachedReminderIds) {
    await mutateMeta((m) => {
      for (const id of unitIds || []) queueDeleteInMeta(m, 'units', id);
      for (const id of topicIds || []) queueDeleteInMeta(m, 'topics', id);
      for (const id of linkIds || []) queueDeleteInMeta(m, 'unit_links', id);
      for (const fid of detachedFileIds || []) addDirty(m, 'files', fid);
      for (const rid of detachedReminderIds || []) addDirty(m, 'reminders', rid);
    });
  }

  async function recordAnnotationErase(fileId, removedIds) {
    if (!fileId || !Array.isArray(removedIds) || !removedIds.length) return;
    await mutateMeta((m) => {
      m.annDeletedIds[fileId] = [...new Set([...(m.annDeletedIds[fileId] || []), ...removedIds.map(String)])].slice(-250);
      addDirty(m, 'annotations', fileId);
    });
  }

  function mergeAnnotationDocs(localDoc, remoteRow, tombstones) {
    const dead = new Set([
      ...(Array.isArray(tombstones) ? tombstones : []),
      ...(Array.isArray(localDoc && localDoc.deletedIds) ? localDoc.deletedIds : []),
      ...(Array.isArray(remoteRow && remoteRow.deleted_ids) ? remoteRow.deleted_ids : [])
    ]);
    const mergedPages = {};
    const collect = (pagesObj) => {
      if (!pagesObj || typeof pagesObj !== 'object') return;
      for (const [pKey, arr] of Object.entries(pagesObj)) {
        if (!Array.isArray(arr)) continue;
        const map = mergedPages[pKey] || (mergedPages[pKey] = new Map());
        for (const item of arr) {
          if (item && item.id && !dead.has(item.id)) map.set(item.id, item);
        }
      }
    };
    collect(remoteRow && remoteRow.pages);
    collect(localDoc && localDoc.pages);
    const outPages = {};
    for (const [pKey, map] of Object.entries(mergedPages)) {
      if (map.size > 0) outPages[pKey] = [...map.values()];
    }
    return {
      fileId: (remoteRow && remoteRow.file_id) || (localDoc && localDoc.fileId) || '',
      pages: outPages,
      deletedIds: [...dead].slice(-250),
      updatedAt: Date.now()
    };
  }

  function mergeBookmarksList(a, b) {
    const map = new Map();
    for (const item of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
      if (!item) continue;
      const key = item.id ? 'id:' + item.id : (item.k ? 'k:' + item.k : ('p:' + item.page + ':' + (item.label || '')));
      map.set(key, item);
    }
    return [...map.values()].sort((x, y) => (Number(x.page) || 0) - (Number(y.page) || 0));
  }

  // ---- Three-way (base / local / remote) merge helpers ----
  function cloneRow(row) {
    if (row === null || row === undefined) return null;
    try { return JSON.parse(JSON.stringify(row)); } catch (e) { return null; }
  }

  function setBaseRow(meta, kind, id, row) {
    if (!meta.base) meta.base = emptyBase();
    if (!meta.base[kind]) meta.base[kind] = {};
    if (row === null || row === undefined) delete meta.base[kind][id];
    else meta.base[kind][id] = cloneRow(row);
  }

  function removeBaseRow(meta, kind, id) {
    if (meta.base && meta.base[kind]) delete meta.base[kind][id];
  }

  function getBaseRow(meta, kind, id) {
    return (meta.base && meta.base[kind] && meta.base[kind][id]) || null;
  }

  function mergeScalar3(localVal, remoteVal, baseVal, hasBase) {
    const lv = localVal === undefined ? '' : localVal;
    const rv = remoteVal === undefined ? '' : remoteVal;
    if (lv === rv) return lv;
    if (hasBase) {
      if (lv === baseVal) return rv;
      if (rv === baseVal) return lv;
    }
    return lv !== '' && lv !== null && lv !== undefined ? lv : rv;
  }

  function mergeNote3(localNote, remoteNote, baseNote, hasBase) {
    const l = String(localNote || '');
    const r = String(remoteNote || '');
    const b = String(baseNote || '');
    if (l === r) return l;
    if (!l.trim()) return r;
    if (!r.trim()) return l;
    if (hasBase) {
      if (l === b) return r;
      if (r === b) return l;
    }
    if (l.includes(r)) return l;
    if (r.includes(l)) return r;
    return `${l}\n\n--- Other device edit ---\n${r}`;
  }

  function mergeList3(localArr, remoteArr, baseArr, keyFn, valFn) {
    const lArr = Array.isArray(localArr) ? localArr : [];
    const rArr = Array.isArray(remoteArr) ? remoteArr : [];
    const bArr = Array.isArray(baseArr) ? baseArr : [];
    const keyOf = (x) => String(keyFn ? keyFn(x) : x);
    const valOf = (x) => JSON.stringify(valFn ? valFn(x) : x);
    const lMap = new Map(lArr.map((x) => [keyOf(x), x]));
    const rMap = new Map(rArr.map((x) => [keyOf(x), x]));
    const bMap = new Map(bArr.map((x) => [keyOf(x), x]));
    const keys = [...new Set([...lMap.keys(), ...rMap.keys()])];
    const out = [];
    for (const k of keys) {
      const inL = lMap.has(k), inR = rMap.has(k), inB = bMap.has(k);
      const lv = lMap.get(k), rv = rMap.get(k), bv = bMap.get(k);
      if (inL && inR) {
        if (valOf(lv) === valOf(rv)) out.push(lv);
        else if (inB && valOf(lv) === valOf(bv)) out.push(rv);
        else out.push(lv);
      } else if (inL && !inR) {
        if (inB && valOf(lv) === valOf(bv)) continue;
        out.push(lv);
      } else if (!inL && inR) {
        if (inB && valOf(rv) === valOf(bv)) continue;
        out.push(rv);
      }
    }
    return out;
  }

  const subKey = (x) => normName(typeof x === 'string' ? x : ((x && x.name) || ''));
  const subVal = (x) => typeof x === 'string' ? x : JSON.stringify(x);

  function unitFieldsLocal(u) {
    return { name: u.name || '', color: u.c || '', semester: u.semester || '', keywords: Array.isArray(u.kw) ? u.kw : [], note: u.note || '' };
  }
  function unitFieldsRow(r) {
    return { name: r.name || '', color: r.color || '', semester: r.semester || '', keywords: Array.isArray(r.keywords) ? r.keywords : [], note: r.note || '' };
  }
  function unitProjLocal(u) { return JSON.stringify(unitFieldsLocal(u)); }
  function unitProjRow(r) { return JSON.stringify(unitFieldsRow(r)); }
  function mergeUnit3(u, ru, baseRow) {
    const lf = unitFieldsLocal(u), rf = unitFieldsRow(ru), bf = baseRow ? unitFieldsRow(baseRow) : null;
    const hasBase = !!bf;
    const merged = {
      name: hasBase ? mergeScalar3(lf.name, rf.name, bf.name, true) : (lf.name || rf.name),
      color: hasBase ? mergeScalar3(lf.color, rf.color, bf.color, true) : (lf.color || rf.color),
      semester: hasBase ? mergeScalar3(lf.semester, rf.semester, bf.semester, true) : (lf.semester || rf.semester),
      keywords: mergeList3(lf.keywords, rf.keywords, hasBase ? bf.keywords : [], (x) => String(x), (x) => String(x)),
      note: mergeNote3(lf.note, rf.note, hasBase ? bf.note : '', hasBase)
    };
    u.name = merged.name;
    u.c = merged.color;
    if (merged.semester) u.semester = merged.semester; else delete u.semester;
    u.kw = merged.keywords;
    u.note = merged.note;
    return merged;
  }

  function topicFieldsLocal(t) {
    return {
      unit: t.unit || '', name: t.name || '', note: t.note || '',
      subtopics: Array.isArray(t.subtopics) ? t.subtopics : [],
      objectives: Array.isArray(t.objectives) ? t.objectives : []
    };
  }
  function topicFieldsRow(r) {
    return {
      unit: r.unit_id || '', name: r.name || '', note: r.note || '',
      subtopics: Array.isArray(r.subtopics) ? r.subtopics : [],
      objectives: Array.isArray(r.objectives) ? r.objectives : []
    };
  }
  function topicProjLocal(t) {
    const f = topicFieldsLocal(t);
    return JSON.stringify([f.unit, f.name, f.note, f.subtopics.map(subKey), f.objectives.map(subKey)]);
  }
  function topicProjRow(r) {
    const f = topicFieldsRow(r);
    return JSON.stringify([f.unit, f.name, f.note, f.subtopics.map(subKey), f.objectives.map(subKey)]);
  }
  function topicProjFields(f) {
    return JSON.stringify([f.unit || '', f.name || '', f.note || '', (f.subtopics || []).map(subKey), (f.objectives || []).map(subKey)]);
  }
  function mergeTopic3(t, rt, baseRow) {
    const lf = topicFieldsLocal(t), rf = topicFieldsRow(rt), bf = baseRow ? topicFieldsRow(baseRow) : null;
    const hasBase = !!bf;
    const merged = {
      unit: hasBase ? mergeScalar3(lf.unit, rf.unit, bf.unit, true) : (lf.unit || rf.unit),
      name: hasBase ? mergeScalar3(lf.name, rf.name, bf.name, true) : (lf.name || rf.name),
      note: mergeNote3(lf.note, rf.note, hasBase ? bf.note : '', hasBase),
      subtopics: mergeList3(lf.subtopics, rf.subtopics, hasBase ? bf.subtopics : [], subKey, subVal),
      objectives: mergeList3(lf.objectives, rf.objectives, hasBase ? bf.objectives : [], subKey, subVal)
    };
    t.unit = merged.unit;
    t.name = merged.name;
    t.note = merged.note;
    if (merged.subtopics.length) t.subtopics = merged.subtopics; else delete t.subtopics;
    if (merged.objectives.length) t.objectives = merged.objectives; else delete t.objectives;
    return merged;
  }

  function normBookmarks(b) { return Array.isArray(b) ? b : []; }
  function fileFieldsLocal(f) {
    return {
      unit: f.unit || null, topicId: f.topicId || null, name: f.name || '', size: Number(f.size) || 0,
      type: f.type || '', pos: f.pos || null, progressMs: Number(f.progressMs) || 0, bookmarks: normBookmarks(f.bookmarks)
    };
  }
  function fileFieldsRow(r) {
    return {
      unit: r.unit_id || null, topicId: r.topic_id || null, name: r.name || '', size: Number(r.size_bytes) || 0,
      type: r.mime_type || '', pos: r.pos || null, progressMs: Number(r.progress_ms) || 0, bookmarks: normBookmarks(r.bookmarks)
    };
  }
  function fileProjLocal(f) { return JSON.stringify(fileFieldsLocal(f)); }
  function fileProjRow(r) { return JSON.stringify(fileFieldsRow(r)); }
  function mergeToc3(localToc, remoteToc, baseToc) {
    const norm = (o) => (o && typeof o === 'object') ? {
      manualOffset: (typeof o.manualOffset === 'number') ? o.manualOffset : null,
      manualItems: Array.isArray(o.manualItems) ? o.manualItems : []
    } : null;
    const lt = norm(localToc), rt = norm(remoteToc), bt = norm(baseToc);
    if (!rt) return lt;
    if (!lt) return rt;
    const hasBase = !!bt;
    if (JSON.stringify(lt) === JSON.stringify(rt)) return lt;
    if (hasBase && JSON.stringify(lt) === JSON.stringify(bt)) return rt;
    if (hasBase && JSON.stringify(rt) === JSON.stringify(bt)) return lt;
    const items = mergeList3(lt.manualItems, rt.manualItems, hasBase ? bt.manualItems : [], (x) => String((x && x.id) || ''), (x) => JSON.stringify(x));
    const itemKey = (x) => String((x && x.id) || '');
    return {
      manualOffset: hasBase
        ? mergeScalar3(lt.manualOffset, rt.manualOffset, bt.manualOffset, true)
        : (lt.manualOffset !== null ? lt.manualOffset : rt.manualOffset),
      manualItems: items.filter((x) => itemKey(x))
    };
  }
  function tocMetaToSync(t) {
    if (!t) return null;
    if (t.manualOffset === null && (!t.manualItems || !t.manualItems.length)) return null;
    return { manualOffset: t.manualOffset, manualItems: t.manualItems || [] };
  }

  function reminderFieldsLocal(r) {
    const out = {
      title: r.title || '', whenMs: Number(r.when) || 0, repeat: r.repeat || 'none', kind: r.kind || 'reminder',
      unitId: r.unit || '', smart: !!r.smart, enabled: !!r.enabled, sound: r.sound || 'inherit',
      vibrate: r.vibrate || 'default', snoozeMin: Number(r.snoozeMin) || 5,
      days: Array.isArray(r.days) ? r.days : [], intervalDays: Number(r.intervalDays) || 0,
      snoozeUntil: Number(r.snoozeUntil) || 0, lastFiredDue: Number(r.lastFiredDue) || 0
    };
    return out;
  }
  function reminderFieldsRow(r) {
    return {
      title: r.title || '', whenMs: Number(r.when_ms) || 0, repeat: r.repeat || 'none', kind: r.kind || 'reminder',
      unitId: r.unit_id || '', smart: !!r.smart, enabled: r.enabled !== false, sound: r.sound || 'inherit',
      vibrate: r.vibrate || 'default', snoozeMin: Number(r.snooze_min) || 5,
      days: Array.isArray(r.days) ? r.days : [], intervalDays: Number(r.interval_days) || 0,
      snoozeUntil: Number(r.snooze_until_ms) || 0, lastFiredDue: Number(r.last_fired_due_ms) || 0
    };
  }
  function reminderProjLocal(r) { return JSON.stringify(reminderFieldsLocal(r)); }
  function reminderProjRow(r) { return JSON.stringify(reminderFieldsRow(r)); }
  function applyReminderFields(rec, f) {
    rec.title = f.title; rec.when = f.whenMs; rec.repeat = f.repeat; rec.kind = f.kind; rec.unit = f.unitId;
    rec.smart = f.smart; rec.enabled = f.enabled; rec.sound = f.sound; rec.vibrate = f.vibrate; rec.snoozeMin = f.snoozeMin;
    if (f.days.length) rec.days = f.days; else delete rec.days;
    if (f.intervalDays) rec.intervalDays = f.intervalDays; else delete rec.intervalDays;
    if (f.snoozeUntil) rec.snoozeUntil = f.snoozeUntil; else delete rec.snoozeUntil;
    if (f.lastFiredDue) rec.lastFiredDue = f.lastFiredDue; else delete rec.lastFiredDue;
  }
  function mergeReminder3(rec, rr, baseRow) {
    const lf = reminderFieldsLocal(rec), rf = reminderFieldsRow(rr), bf = baseRow ? reminderFieldsRow(baseRow) : null;
    const hasBase = !!bf;
    const out = {};
    for (const k of Object.keys(rf)) {
      if (k === 'days') out.days = mergeList3(lf.days, rf.days, hasBase ? bf.days : [], (x) => String(x), (x) => String(x));
      else out[k] = hasBase ? mergeScalar3(lf[k], rf[k], bf[k], true) : lf[k];
    }
    if (!hasBase) {
      // Without base prefer whichever side has a non-empty value for text fields, local otherwise.
      if (!out.unitId) out.unitId = lf.unitId || rf.unitId;
      if (!out.title) out.title = lf.title || rf.title;
    }
    applyReminderFields(rec, out);
    return out;
  }

  function linkFieldsLocal(lk) { return { unitId: '', title: lk.title || '', url: lk.url || '' }; }
  function linkFieldsRow(lk) { return { unitId: lk.unit_id || '', title: lk.title || '', url: lk.url || '' }; }
  function linkProjLocal(lk) { return JSON.stringify({ title: lk.title || '', url: lk.url || '' }); }
  function linkProjRow(lk) { return JSON.stringify({ title: lk.title || '', url: lk.url || '' }); }
  function mergeLink3(lk, rl, baseRow) {
    const lf = linkFieldsLocal(lk), rf = linkFieldsRow(rl), bf = baseRow ? linkFieldsRow(baseRow) : null;
    const hasBase = !!bf;
    lk.title = hasBase ? mergeScalar3(lf.title, rf.title, bf.title, true) : (lf.title || rf.title);
    lk.url = hasBase ? mergeScalar3(lf.url, rf.url, bf.url, true) : (lf.url || rf.url);
  }

  function mergeAnnotationLocal(localDoc, remoteRow, tombstones) {
    const merged = mergeAnnotationDocs(localDoc, remoteRow, tombstones);
    return merged;
  }

  // Standard result handlers used by push stages. They only touch the LATEST metadata inside
  // mutateMeta, and only clear dirty flags whose revision has not advanced while in flight.
  async function markPushSuccess(bucket, items) {
    await mutateMeta((m) => {
      for (const it of items) {
        if (bucket === 'profile') {
          if (it.baseRow !== undefined && it.baseRow !== null) m.base.profile = cloneRow(it.baseRow);
          if (m.retryCounts) {
            delete m.retryCounts.profile;
            if (it.id) delete m.retryCounts[`profile:${it.id}`];
          }
          clearDirtyIfSameRev(m, 'profile', null, it.rev);
          continue;
        }
        if (it.baseKind && it.id) {
          if (it.baseRow === null) removeBaseRow(m, it.baseKind, it.id);
          else if (it.baseRow !== undefined) setBaseRow(m, it.baseKind, it.id, it.baseRow);
        }
        if (it.baseToc !== undefined && it.id) {
          if (it.baseToc === null) { if (m.base && m.base.tocs) delete m.base.tocs[it.id]; }
          else if (m.base) { if (!m.base.tocs) m.base.tocs = {}; m.base.tocs[it.id] = cloneRow(it.baseToc); }
        }
        if (it.clearBucket) {
          if (m.retryCounts) delete m.retryCounts[it.clearKey || `${it.clearBucket}:${it.id}`];
          clearDirtyIfSameRev(m, it.clearBucket, it.id, it.clearRev || 0);
        } else if (it.clearSingleBase) {
          // topic row carries both topics + topicBases dirty revisions
          if (m.retryCounts) delete m.retryCounts[`topics:${it.id}`];
          clearDirtyIfSameRev(m, 'topics', it.id, it.rev);
          if (it.baseRev !== undefined) {
            if (it.baseRev === 0) {
              // Was only queued in topicBases (no topic dirty entry)
              if (getDirtyRev(m, 'topicBases', it.id) === 0 && (m.dirty.topicBases || []).includes(it.id)) {
                m.dirty.topicBases = m.dirty.topicBases.filter((x) => x !== it.id);
              }
            } else {
              clearDirtyIfSameRev(m, 'topicBases', it.id, it.baseRev);
            }
          }
        } else {
          if (m.retryCounts) delete m.retryCounts[`${bucket}:${it.id}`];
          clearDirtyIfSameRev(m, bucket, it.id, it.rev);
        }
      }
    });
  }

  async function markPushFailure(bucket, item, err, opts = {}) {
    let moved = false;
    await mutateMeta((m) => {
      const key = item.key || `${bucket}:${item.id}`;
      moved = recordItemFailureOrDeadLetter(m, key, bucket, item.id, err, item.payload);
      if (moved) {
        if (bucket === 'profile') clearDirtyIfSameRev(m, 'profile', null, item.rev);
        else {
          if (item.clearBucket) clearDirtyIfSameRev(m, item.clearBucket, item.id, item.clearRev || 0);
          else clearDirtyIfSameRev(m, bucket, item.id, item.rev);
          if (item.baseRev !== undefined && !opts.keepTopicsDirty) {
            clearDirtyIfSameRev(m, 'topicBases', item.id, item.baseRev);
          }
        }
      } else if (!opts.noEnsureDirty) {
        if (bucket === 'profile') {
          if (!m.dirty.profile) addDirty(m, 'profile');
        } else if (bucket === 'topics' && item.clearSingleBase) {
          if (item.rev) ensureDirty(m, 'topics', item.id);
          if (item.baseRev) ensureDirty(m, 'topicBases', item.id);
        } else if (item.clearBucket) {
          ensureDirty(m, item.clearBucket, item.id);
        } else if (item.alsoTopicsDirty) {
          ensureDirty(m, 'topics', item.id);
          if (item.baseRev) ensureDirty(m, 'topicBases', item.id);
        } else {
          ensureDirty(m, bucket, item.id);
          if (item.baseRev) ensureDirty(m, 'topicBases', item.id);
        }
      }
    });
    return moved;
  }

  // Re-key local records when copying another account's local copy into a new account cleanly (prevents PK/RLS collisions)
  async function rekeyLocalStateForNewOwner(S, metaSnapshot) {
    const unitMap = new Map();
    const topicMap = new Map();
    const fileMap = new Map();
    const prevMeta = metaSnapshot || await readMeta();

    const newUnits = (S.units || []).map((u) => {
      const nid = makeId();
      unitMap.set(u.id, nid);
      const links = (u.links || []).map((lk) => ({ ...lk, id: makeId() }));
      return { ...u, id: nid, links };
    });
    const newTopics = (S.topics || []).map((t) => {
      const nid = makeId();
      topicMap.set(t.id, nid);
      return { ...t, id: nid, unit: unitMap.get(t.unit) || '' };
    });
    const newFiles = [];
    for (const f of S.files || []) {
      if (f.source === 'cloud' && !f._hasLocalCopy) continue;
      const nid = makeId();
      fileMap.set(f.id, nid);
      if (bridge && bridge.remapFileArtifacts) {
        await bridge.remapFileArtifacts(f.id, nid).catch(() => {});
      }
      const copy = {
        ...f,
        id: nid,
        unit: f.unit ? (unitMap.get(f.unit) || null) : null,
        topicId: f.topicId ? (topicMap.get(f.topicId) || null) : null,
        source: f.source === 'cloud' ? 'copy' : f.source
      };
      // Never carry cloud object references owned by the previous account into the new owner.
      delete copy.cloudPath;
      delete copy.driveFileId;
      delete copy._hasLocalCopy;
      newFiles.push(copy);
    }
    const newRems = (S.reminders || []).map((r) => ({
      ...r,
      id: makeId(),
      unit: r.unit ? (unitMap.get(r.unit) || '') : ''
    }));

    const nextState = {
      ...S,
      units: newUnits,
      topics: newTopics,
      files: newFiles,
      reminders: newRems,
      last: S.last && fileMap.has(S.last.id) ? { id: fileMap.get(S.last.id), at: S.last.at } : null
    };

    await mutateMeta((m) => {
      m.cloudFiles = {};
      m.cloudOwnerId = null;
      m.pendingUploads = {};
      m.topicCounters = {};
      for (const t of newTopics) {
        m.topicCounters[t.id] = { baseReads: Math.max(0, Number(t.reads) || 0), deviceCounts: {} };
      }
      m.readEvents = [];
      m.deletes = [];
      m.deleteRevs = {};
      m.dirty = emptyDirty();
      m.dirtyRevs = {};
      m.base = emptyBase();
      m.annDeletedIds = {};
      for (const [oldId, newId] of fileMap.entries()) {
        const tombs = prevMeta.annDeletedIds && prevMeta.annDeletedIds[oldId];
        if (Array.isArray(tombs) && tombs.length) m.annDeletedIds[newId] = tombs.slice(-250);
      }
      m.deadLetter = [];
      m.retryCounts = {};
      m.editedAt = defaultMeta().editedAt;
      addDirty(m, 'profile');
      for (const u of newUnits) addDirty(m, 'units', u.id);
      for (const t of newTopics) { addDirty(m, 'topics', t.id); addDirty(m, 'topicBases', t.id); }
      for (const f of newFiles) { addDirty(m, 'files', f.id); addDirty(m, 'annotations', f.id); }
      for (const r of newRems) addDirty(m, 'reminders', r.id);
    });
    bridge.replaceState(nextState);
  }

  async function commitMergedMeta(meta) {
    await mutateMeta((m) => {
      for (const k of ['userName', 'storageProvider', 'subscriptionTier', 'quotaBytes', 'cloudOwnerId', 'topicCounters', 'cloudFiles', 'base', 'dirty', 'dirtyRevs', 'deletes', 'deleteRevs', 'annDeletedIds', 'readEvents', 'editedAt', 'pendingUploads', 'retryCounts', 'deadLetter', 'seenAlertIds']) {
        if (meta[k] !== undefined) m[k] = cloneRow(meta[k]);
      }
    });
  }

  // Merge guest state S and local annotations with pulled remote state.
  // Topic counts strictly follow MAXIMUM for guest-to-account migration (no naive addition).
  async function mergeGuestWithCloud(remote, mode) {
    if (!bridge) throw new Error('App bridge not initialized');
    const S = bridge.getState();
    const meta = await readMeta();
    const idMapUnits = new Map();
    const idMapTopics = new Map();
    const idMapFiles = new Map();

    // Ownership / conflict baseline reset before importing remote rows.
    meta.cloudFiles = {};
    meta.cloudOwnerId = meta.userId || null;
    meta.base = emptyBase();
    if (remote.profile) meta.base.profile = cloneRow(remote.profile);
    meta.dirty = emptyDirty();
    meta.dirtyRevs = {};
    meta.deletes = [];
    meta.deleteRevs = {};
    meta.readEvents = [];
    meta.deadLetter = [];
    meta.retryCounts = {};
    meta.topicCounters = {};
    meta.pendingUploads = {};
    meta.editedAt = defaultMeta().editedAt;

    if (mode === 'replace') {
      meta.annDeletedIds = {};
      const next = {
        units: [],
        topics: [],
        files: [],
        folders: S.folders || [],
        reminders: [],
        settings: { ...S.settings },
        last: null,
        sample: false
      };
      if (remote.profile) {
        next.settings = {
          dwellMin: remote.profile.dwell_min || 15,
          sound: remote.profile.sound || 'system',
          vibrate: remote.profile.vibrate || 'default',
          snoozeMin: remote.profile.snooze_min || 5,
          theme: remote.profile.theme || 'hunter'
        };
        if (remote.profile.display_name) meta.userName = remote.profile.display_name;
        if (remote.profile.storage_provider) meta.storageProvider = remote.profile.storage_provider;
        if (remote.profile.subscription_tier) meta.subscriptionTier = remote.profile.subscription_tier;
        if (remote.profile.storage_quota_bytes) meta.quotaBytes = Number(remote.profile.storage_quota_bytes) || DEFAULT_QUOTA_BYTES;
      }
      for (const ru of remote.units || []) {
        if (ru.deleted_at) continue;
        next.units.push({ id: ru.id, name: ru.name, c: ru.color, ...(ru.semester ? { semester: ru.semester } : {}), kw: ru.keywords || [], note: ru.note || '', links: [] });
        meta.base.units[ru.id] = cloneRow(ru);
      }
      for (const rl of remote.links || []) {
        if (rl.deleted_at) continue;
        const u = next.units.find((x) => x.id === rl.unit_id);
        if (u) {
          (u.links = u.links || []).push({ id: rl.id, title: rl.title, url: rl.url });
          meta.base.links[rl.id] = cloneRow(rl);
        }
      }
      for (const rt of remote.topics || []) {
        if (rt.deleted_at) continue;
        const subs = Array.isArray(rt.subtopics) ? rt.subtopics : [];
        const objs = Array.isArray(rt.objectives) ? rt.objectives : [];
        next.topics.push({
          id: rt.id, unit: rt.unit_id, name: rt.name,
          ...(subs.length ? { subtopics: subs } : {}),
          ...(objs.length ? { objectives: objs } : {}),
          ...(rt.note ? { note: rt.note } : {}),
          reads: rt.reads || 0, last: rt.last_read_at || null
        });
        meta.topicCounters[rt.id] = { baseReads: rt.base_reads || 0, deviceCounts: { ...(rt.device_counts || {}) } };
        meta.base.topics[rt.id] = cloneRow(rt);
      }
      for (const rf of remote.files || []) {
        if (rf.deleted_at) continue;
        const bms = Array.isArray(rf.bookmarks) ? rf.bookmarks : [];
        next.files.push({
          id: rf.id, name: rf.name, path: rf.name, folderId: null,
          unit: rf.unit_id || null, topicId: rf.topic_id || null,
          size: rf.size_bytes || 0, lastModified: rf.last_modified_ms || Date.now(),
          type: rf.mime_type || '', source: 'cloud',
          ...(rf.drive_file_id ? { driveFileId: rf.drive_file_id } : {}),
          ...(rf.storage_path ? { cloudPath: rf.storage_path } : {}),
          pos: rf.pos || undefined,
          posUpdatedAt: rf.pos_updated_at ? new Date(rf.pos_updated_at).getTime() : 0,
          ...(bms.length ? { bookmarks: bms } : {}),
          progressMs: rf.progress_ms || 0
        });
        if (rf.storage_path || rf.drive_file_id) {
          meta.cloudFiles[rf.id] = {
            storagePath: rf.storage_path || '',
            driveFileId: rf.drive_file_id || '',
            storageProvider: rf.storage_provider || 'supabase',
            sizeBytes: rf.size_bytes || 0,
            sha256: rf.sha256 || '',
            syncedAt: Date.now(),
            ownerId: meta.userId || null
          };
        }
        meta.base.files[rf.id] = cloneRow(rf);
        if (rf.toc_meta && bridge.saveDocTocMeta) {
          await bridge.saveDocTocMeta(rf.id, rf.toc_meta).catch(() => {});
          meta.base.tocs[rf.id] = cloneRow(rf.toc_meta);
        }
      }
      if (remote.profile && remote.profile.last_file_id && next.files.some((f) => f.id === remote.profile.last_file_id)) {
        next.last = { id: remote.profile.last_file_id, at: Date.now() };
      }
      for (const rr of remote.reminders || []) {
        if (rr.deleted_at) continue;
        const rec = {
          id: rr.id, title: rr.title, when: rr.when_ms, repeat: rr.repeat || 'none',
          kind: rr.kind || 'reminder', unit: rr.unit_id || '', smart: !!rr.smart, enabled: !!rr.enabled,
          sound: rr.sound || 'inherit', vibrate: rr.vibrate || 'default', snoozeMin: rr.snooze_min || 5
        };
        if (Array.isArray(rr.days) && rr.days.length) rec.days = rr.days;
        if (rr.interval_days) rec.intervalDays = rr.interval_days;
        if (rr.snooze_until_ms) rec.snoozeUntil = rr.snooze_until_ms;
        if (rr.last_fired_due_ms) rec.lastFiredDue = rr.last_fired_due_ms;
        next.reminders.push(rec);
        meta.base.reminders[rr.id] = cloneRow(rr);
      }
      for (const ra of remote.annotations || []) {
        if (ra.deleted_at) continue;
        const mergedAnn = mergeAnnotationDocs(null, ra, []);
        await bridge.saveDocAnns(ra.file_id, mergedAnn, { skipSyncMark: true });
        meta.base.annotations[ra.file_id] = cloneRow(ra);
      }
      if (remote.aiChats && bridge.mergeRemoteAiConversations) {
        await bridge.mergeRemoteAiConversations(remote.aiChats, { replace: true });
      }
      await commitMergedMeta(meta);
      bridge.replaceState(next);
      return;
    }

    // MERGE MODE: guest-to-account initial merge
    const mergedUnits = [];
    for (const ru of remote.units || []) {
      if (ru.deleted_at) continue;
      mergedUnits.push({ id: ru.id, name: ru.name, c: ru.color, ...(ru.semester ? { semester: ru.semester } : {}), kw: [...(ru.keywords || [])], note: ru.note || '', links: [] });
      meta.base.units[ru.id] = cloneRow(ru);
    }
    for (const rl of remote.links || []) {
      if (rl.deleted_at) continue;
      const u = mergedUnits.find((x) => x.id === rl.unit_id);
      if (u) {
        u.links.push({ id: rl.id, title: rl.title, url: rl.url });
        meta.base.links[rl.id] = cloneRow(rl);
      }
    }
    for (const lu of S.units || []) {
      const match = mergedUnits.find((x) => normName(x.name) === normName(lu.name));
      if (match) {
        idMapUnits.set(lu.id, match.id);
        match.kw = [...new Set([...(match.kw || []), ...(lu.kw || [])])];
        if (!match.semester && lu.semester) match.semester = lu.semester;
        if (lu.note && lu.note.trim() && lu.note.trim() !== (match.note || '').trim()) {
          match.note = match.note ? `${match.note}\n\n--- Local note ---\n${lu.note}` : lu.note;
        }
        for (const lk of lu.links || []) {
          if (!match.links.some((x) => x.url === lk.url)) match.links.push(lk);
        }
        addDirty(meta, 'units', match.id);
      } else {
        idMapUnits.set(lu.id, lu.id);
        mergedUnits.push(lu);
        addDirty(meta, 'units', lu.id);
      }
    }

    // Topics: MAXIMUM on matching reads + preserve notes/subtopics/objectives
    const mergedTopics = [];
    for (const rt of remote.topics || []) {
      if (rt.deleted_at) continue;
      const subs = Array.isArray(rt.subtopics) ? rt.subtopics : [];
      const objs = Array.isArray(rt.objectives) ? rt.objectives : [];
      mergedTopics.push({
        id: rt.id, unit: rt.unit_id, name: rt.name,
        ...(subs.length ? { subtopics: subs } : {}),
        ...(objs.length ? { objectives: objs } : {}),
        ...(rt.note ? { note: rt.note } : {}),
        reads: Math.max(0, Number(rt.reads) || 0),
        last: rt.last_read_at || null
      });
      meta.topicCounters[rt.id] = { baseReads: Number(rt.base_reads) || 0, deviceCounts: { ...(rt.device_counts || {}) } };
      meta.base.topics[rt.id] = cloneRow(rt);
    }
    for (const lt of S.topics || []) {
      const mappedUnit = idMapUnits.get(lt.unit) || lt.unit;
      const match = mergedTopics.find((x) => x.unit === mappedUnit && normName(x.name) === normName(lt.name));
      if (match) {
        idMapTopics.set(lt.id, match.id);
        const maxReads = Math.max(match.reads || 0, Number(lt.reads) || 0);
        match.reads = maxReads;
        match.last = Math.max(match.last || 0, lt.last || 0) || null;
        if (Array.isArray(lt.subtopics) && lt.subtopics.length) {
          const prev = Array.isArray(match.subtopics) ? match.subtopics : [];
          const seen = new Set(prev.map(normName));
          const union = [...prev, ...lt.subtopics.filter((s) => !seen.has(normName(s)))];
          if (union.length) match.subtopics = union;
        }
        if (Array.isArray(lt.objectives) && lt.objectives.length) {
          const prevO = Array.isArray(match.objectives) ? match.objectives : [];
          const seenO = new Set(prevO.map(normName));
          const unionO = [...prevO, ...lt.objectives.filter((o) => !seenO.has(normName(o)))];
          if (unionO.length) match.objectives = unionO;
        }
        if (lt.note && lt.note.trim() && lt.note.trim() !== (match.note || '').trim()) {
          match.note = match.note ? `${match.note}\n\n--- Local note ---\n${lt.note}` : lt.note;
        }
        const tc = meta.topicCounters[match.id] || { baseReads: 0, deviceCounts: {} };
        const devSum = Object.values(tc.deviceCounts || {}).reduce((a, b) => a + (Number(b) || 0), 0);
        tc.baseReads = Math.max(0, maxReads - devSum);
        meta.topicCounters[match.id] = tc;
        addDirty(meta, 'topicBases', match.id);
        addDirty(meta, 'topics', match.id);
      } else {
        const cloned = { ...lt, unit: mappedUnit };
        idMapTopics.set(lt.id, cloned.id);
        mergedTopics.push(cloned);
        meta.topicCounters[cloned.id] = { baseReads: Math.max(0, Number(cloned.reads) || 0), deviceCounts: {} };
        addDirty(meta, 'topicBases', cloned.id);
        addDirty(meta, 'topics', cloned.id);
      }
    }

    // Files: preserve local copies cleanly & add remote files (SHA-256 first, then normalized name+size+unit)
    const mergedFiles = [];
    const seenIds = new Set();
    for (const lf of S.files || []) {
      const mappedU = lf.unit ? (idMapUnits.get(lf.unit) || lf.unit) : null;
      const mappedT = lf.topicId ? (idMapTopics.get(lf.topicId) || lf.topicId) : null;
      const lHash = String(lf.sha256 || '').trim().toLowerCase();
      const rfMatch = (remote.files || []).find((rf) => {
        if (rf.deleted_at) return false;
        if (rf.id === lf.id) return true;
        if (rf.unit_id !== mappedU || (rf.topic_id || null) !== (mappedT || null)) return false;
        const rHash = String(rf.sha256 || '').trim().toLowerCase();
        if (lHash && /^[a-f0-9]{64}$/.test(lHash) && rHash && rHash === lHash) return true;
        if (!lHash || !rHash) {
          return normName(rf.name) === normName(lf.name) && Number(rf.size_bytes) === Number(lf.size || 0);
        }
        return false;
      });
      if (rfMatch) {
        idMapFiles.set(lf.id, rfMatch.id);
        const keepLocalSource = lf.source && lf.source !== 'cloud';
        const rPosTs = rfMatch.pos_updated_at ? new Date(rfMatch.pos_updated_at).getTime() : 0;
        const lPosTs = Number(lf.posUpdatedAt) || 0;
        const useRemotePos = rfMatch.pos && (!lf.pos || rPosTs > lPosTs);
        const mergedRec = {
          ...lf,
          id: rfMatch.id,
          unit: mappedU,
          topicId: mappedT,
          source: keepLocalSource ? lf.source : 'cloud',
          ...(rfMatch.drive_file_id || lf.driveFileId ? { driveFileId: rfMatch.drive_file_id || lf.driveFileId } : {}),
          ...(rfMatch.storage_path || lf.cloudPath ? { cloudPath: rfMatch.storage_path || lf.cloudPath } : {}),
          ...(rfMatch.sha256 || lf.sha256 ? { sha256: rfMatch.sha256 || lf.sha256 } : {}),
          progressMs: Math.max(lf.progressMs || 0, rfMatch.progress_ms || 0),
          pos: useRemotePos ? rfMatch.pos : (lf.pos || rfMatch.pos || undefined),
          posUpdatedAt: Math.max(rPosTs, lPosTs),
          bookmarks: mergeBookmarksList(lf.bookmarks, rfMatch.bookmarks)
        };
        if (lf.id !== rfMatch.id) {
          await bridge.remapFileArtifacts(lf.id, rfMatch.id);
          const oldTombs = meta.annDeletedIds[lf.id];
          if (Array.isArray(oldTombs) && oldTombs.length) {
            meta.annDeletedIds[rfMatch.id] = [...new Set([...(meta.annDeletedIds[rfMatch.id] || []), ...oldTombs])].slice(-250);
            delete meta.annDeletedIds[lf.id];
          }
        }
        mergedFiles.push(mergedRec);
        seenIds.add(rfMatch.id);
        if (rfMatch.storage_path || rfMatch.drive_file_id) {
          meta.cloudFiles[rfMatch.id] = {
            storagePath: rfMatch.storage_path || '',
            driveFileId: rfMatch.drive_file_id || '',
            storageProvider: rfMatch.storage_provider || 'supabase',
            sizeBytes: rfMatch.size_bytes || 0,
            sha256: rfMatch.sha256 || '',
            syncedAt: Date.now(),
            ownerId: meta.userId || null
          };
        }
        meta.base.files[rfMatch.id] = cloneRow(rfMatch);
        if (rfMatch.toc_meta && bridge.saveDocTocMeta) {
          await bridge.saveDocTocMeta(rfMatch.id, rfMatch.toc_meta).catch(() => {});
          meta.base.tocs[rfMatch.id] = cloneRow(rfMatch.toc_meta);
        }
        addDirty(meta, 'files', rfMatch.id);
      } else {
        idMapFiles.set(lf.id, lf.id);
        mergedFiles.push({ ...lf, unit: mappedU, topicId: mappedT });
        seenIds.add(lf.id);
        addDirty(meta, 'files', lf.id);
      }
    }
    for (const rf of remote.files || []) {
      if (rf.deleted_at || seenIds.has(rf.id)) continue;
      const bms = Array.isArray(rf.bookmarks) ? rf.bookmarks : [];
      mergedFiles.push({
        id: rf.id, name: rf.name, path: rf.name, folderId: null,
        unit: rf.unit_id || null, topicId: rf.topic_id || null,
        size: rf.size_bytes || 0, lastModified: rf.last_modified_ms || Date.now(),
        type: rf.mime_type || '', source: 'cloud',
        ...(rf.drive_file_id ? { driveFileId: rf.drive_file_id } : {}),
        ...(rf.storage_path ? { cloudPath: rf.storage_path } : {}),
        pos: rf.pos || undefined,
        posUpdatedAt: rf.pos_updated_at ? new Date(rf.pos_updated_at).getTime() : 0,
        ...(bms.length ? { bookmarks: bms } : {}),
        progressMs: rf.progress_ms || 0
      });
      if (rf.storage_path || rf.drive_file_id) {
        meta.cloudFiles[rf.id] = {
          storagePath: rf.storage_path || '',
          driveFileId: rf.drive_file_id || '',
          storageProvider: rf.storage_provider || 'supabase',
          sizeBytes: rf.size_bytes || 0,
          sha256: rf.sha256 || '',
          syncedAt: Date.now(),
          ownerId: meta.userId || null
        };
      }
      meta.base.files[rf.id] = cloneRow(rf);
      if (rf.toc_meta && bridge.saveDocTocMeta) {
        await bridge.saveDocTocMeta(rf.id, rf.toc_meta).catch(() => {});
        meta.base.tocs[rf.id] = cloneRow(rf.toc_meta);
      }
    }

    // Annotations union by annotation ID
    for (const ra of remote.annotations || []) {
      if (ra.deleted_at) continue;
      const curLocal = await bridge.loadDocAnns(ra.file_id);
      const mergedAnn = mergeAnnotationDocs(curLocal, ra, meta.annDeletedIds[ra.file_id]);
      await bridge.saveDocAnns(ra.file_id, mergedAnn, { skipSyncMark: true });
      meta.base.annotations[ra.file_id] = cloneRow(ra);
      addDirty(meta, 'annotations', ra.file_id);
    }

    // Reminders merge by ID / title+when
    const mergedRems = (S.reminders || []).map((r) => ({ ...r, unit: r.unit ? (idMapUnits.get(r.unit) || r.unit) : '' }));
    for (const rr of remote.reminders || []) {
      if (rr.deleted_at) continue;
      if (!mergedRems.some((lr) => lr.id === rr.id || (normName(lr.title) === normName(rr.title) && lr.when === rr.when_ms))) {
        const rec = {
          id: rr.id, title: rr.title, when: rr.when_ms, repeat: rr.repeat || 'none',
          kind: rr.kind || 'reminder', unit: rr.unit_id || '', smart: !!rr.smart, enabled: !!rr.enabled,
          sound: rr.sound || 'inherit', vibrate: rr.vibrate || 'default', snoozeMin: rr.snooze_min || 5
        };
        if (Array.isArray(rr.days) && rr.days.length) rec.days = rr.days;
        if (rr.interval_days) rec.intervalDays = rr.interval_days;
        if (rr.snooze_until_ms) rec.snoozeUntil = rr.snooze_until_ms;
        if (rr.last_fired_due_ms) rec.lastFiredDue = rr.last_fired_due_ms;
        mergedRems.push(rec);
      }
    }

    if (remote.aiChats && bridge.mergeRemoteAiConversations) {
      await bridge.mergeRemoteAiConversations(remote.aiChats, { replace: false });
    }

    const nextSettings = remote.profile ? {
      dwellMin: remote.profile.dwell_min || S.settings.dwellMin || 15,
      sound: remote.profile.sound || S.settings.sound || 'system',
      vibrate: remote.profile.vibrate || S.settings.vibrate || 'default',
      snoozeMin: remote.profile.snooze_min || S.settings.snoozeMin || 5,
      theme: S.settings.theme || remote.profile.theme || 'hunter'
    } : S.settings;
    if (remote.profile) {
      if (remote.profile.display_name && !meta.userName) meta.userName = remote.profile.display_name;
      if (remote.profile.storage_provider) meta.storageProvider = remote.profile.storage_provider;
      if (remote.profile.subscription_tier) meta.subscriptionTier = remote.profile.subscription_tier;
      if (remote.profile.storage_quota_bytes) meta.quotaBytes = Number(remote.profile.storage_quota_bytes) || DEFAULT_QUOTA_BYTES;
    }

    let nextLast = S.last && S.last.id ? { id: idMapFiles.get(S.last.id) || S.last.id, at: S.last.at } : null;
    if (!nextLast && remote.profile && remote.profile.last_file_id && mergedFiles.some((f) => f.id === remote.profile.last_file_id)) {
      nextLast = { id: remote.profile.last_file_id, at: Date.now() };
    }
    await commitMergedMeta(meta);
    bridge.replaceState({
      units: mergedUnits,
      topics: mergedTopics,
      files: mergedFiles,
      folders: S.folders || [],
      reminders: mergedRems,
      settings: nextSettings,
      last: nextLast,
      sample: false
    });
  }

  async function pullAllRemote(client, userId) {
    const [profRes, uRes, lRes, tRes, fRes, aRes, rRes, aiRes] = await withTimeout(Promise.all([
      client.from('user_profiles').select('*').eq('user_id', userId).maybeSingle(),
      client.from('units').select('*').eq('user_id', userId),
      client.from('unit_links').select('*').eq('user_id', userId),
      client.from('topics').select('*').eq('user_id', userId),
      client.from('study_files').select('*').eq('user_id', userId),
      client.from('file_annotations').select('*').eq('user_id', userId),
      client.from('reminders').select('*').eq('user_id', userId),
      client.from('ai_conversations').select('*').eq('user_id', userId)
    ]), SYNC_TIMEOUT_MS, 'Pull sync');
    for (const q of [profRes, uRes, lRes, tRes, fRes, aRes, rRes, aiRes]) {
      if (q && q.error) throw q.error;
    }
    return {
      profile: profRes.data || null,
      units: uRes.data || [],
      links: lRes.data || [],
      topics: tRes.data || [],
      files: fRes.data || [],
      annotations: aRes.data || [],
      reminders: rRes.data || [],
      aiChats: Array.isArray(aiRes && aiRes.data) ? aiRes.data : []
    };
  }

  async function refreshServerQuota(client) {
    try {
      if (!client || typeof client.rpc !== 'function') return;
      const { data, error } = await client.rpc('get_storage_quota_status');
      if (!error && data) {
        await mutateMeta((m) => {
          m.subscriptionTier = data.subscription_tier || m.subscriptionTier || 'free';
          m.quotaBytes = Number(data.quota_bytes) || m.quotaBytes || DEFAULT_QUOTA_BYTES;
          m.serverUsedBytes = Number(data.used_bytes);
        });
      }
    } catch (e) {}
  }

  async function pushRowItems(bucket, items, batchUpsertFn, singleUpsertFn) {
    const result = { succeeded: new Set(), failed: new Set(), deadLettered: new Set() };
    if (!items || !items.length) return result;
    const markOk = async (it) => {
      await markPushSuccess(bucket, [it]);
      result.succeeded.add(it.id);
    };
    const markFail = async (it, err) => {
      const moved = await markPushFailure(bucket, it, err);
      result.failed.add(it.id);
      if (moved) result.deadLettered.add(it.id);
    };
    try {
      const { error } = await withTimeout(batchUpsertFn(items.map((it) => it.row)), SYNC_TIMEOUT_MS, `Sync ${bucket}`);
      if (error) throw error;
      for (const it of items) await markOk(it);
      return result;
    } catch (batchErr) {
      if (items.length === 1) {
        await markFail(items[0], batchErr);
        return result;
      }
    }
    for (const it of items) {
      try {
        const { error } = await withTimeout(singleUpsertFn(it.row), SYNC_TIMEOUT_MS, `Sync ${bucket}`);
        if (error) throw error;
        await markOk(it);
      } catch (itemErr) {
        await markFail(it, itemErr);
      }
    }
    return result;
  }

  async function clearDirtyItemIfSameRev(bucket, id, rev) {
    await mutateMeta((m) => {
      clearDirtyIfSameRev(m, bucket, id, rev);
      if (m.retryCounts) delete m.retryCounts[`${bucket}:${id}`];
    });
  }

  async function pushDirtyAndEvents(client, userId, forceAll) {
    if (!bridge) return;
    const meta0 = await readMeta();
    const S = bridge.getState();
    const nowIso = new Date().toISOString();
    const settings = S.settings || {};

    // 1. Profile (lightweight settings & last pointer)
    if (forceAll || meta0.dirty.profile) {
      const rev = getDirtyRev(meta0, 'profile');
      const profPayload = {
        user_id: userId,
        display_name: meta0.userName || '',
        email: meta0.userEmail || '',
        avatar_url: meta0.avatarUrl || '',
        dwell_min: settings.dwellMin || 15,
        sound: settings.sound || 'system',
        vibrate: settings.vibrate || 'default',
        snooze_min: settings.snoozeMin || 5,
        theme: settings.theme || 'hunter',
        last_file_id: S.last && S.last.id ? S.last.id : null,
        sample_cleared: !S.sample,
        onboarding_completed: !!localStorage.getItem('reading-tracker.onboarding.v2'),
        storage_provider: meta0.storageProvider || 'supabase',
        updated_at: nowIso
      };
      await pushRowItems(
        'profile',
        [{ id: userId, key: 'profile', rev, row: profPayload, baseRow: profPayload }],
        (rows) => client.from('user_profiles').upsert(rows[0], { onConflict: 'user_id' }),
        (row) => client.from('user_profiles').upsert(row, { onConflict: 'user_id' })
      );
    }

    // 2. Units, then their links (links only pushed after units so FK ordering holds)
    const dirtyUnitIds = forceAll ? (S.units || []).map((u) => u.id) : [...(meta0.dirty.units || [])];
    const unitItems = [];
    const linkItems = [];
    const linkIdsQueued = new Set();
    const pushLinkItem = (lk, unitId) => {
      if (!lk || !lk.id || linkIdsQueued.has(lk.id)) return;
      linkIdsQueued.add(lk.id);
      const lrow = {
        id: lk.id, user_id: userId, unit_id: unitId, title: lk.title, url: lk.url,
        last_device_id: meta0.deviceId, updated_at: nowIso, deleted_at: null
      };
      linkItems.push({ id: lk.id, rev: getDirtyRev(meta0, 'links', lk.id), row: lrow, baseKind: 'links', baseRow: lrow });
    };
    for (const u of S.units || []) {
      if (!u || !u.id || !dirtyUnitIds.includes(u.id)) continue;
      const row = {
        id: u.id, user_id: userId, name: u.name, color: u.c, semester: u.semester || '',
        keywords: Array.isArray(u.kw) ? u.kw : [], note: u.note || '',
        last_device_id: meta0.deviceId, updated_at: nowIso, deleted_at: null
      };
      unitItems.push({ id: u.id, rev: getDirtyRev(meta0, 'units', u.id), row, baseKind: 'units', baseRow: row });
      for (const lk of u.links || []) pushLinkItem(lk, u.id);
    }
    const unresolvedLinkIds = [];
    if (!forceAll) {
      for (const lkId of (meta0.dirty.links || [])) {
        if (linkIdsQueued.has(lkId)) continue;
        let found = null;
        for (const u of S.units || []) {
          const lk = (u.links || []).find((k) => k && k.id === lkId);
          if (lk) { found = { lk, unitId: u.id }; break; }
        }
        if (found) pushLinkItem(found.lk, found.unitId);
        else unresolvedLinkIds.push(lkId);
      }
    }
    const unitRes = await pushRowItems(
      'units', unitItems,
      (rows) => client.from('units').upsert(rows, { onConflict: 'id' }),
      (row) => client.from('units').upsert(row, { onConflict: 'id' })
    );
    // Links attached to units that failed this round are deferred so a transient parent failure
    // cannot dead-letter every child link. They are re-queued as dirty for the next sync.
    const skipLinkIds = new Set();
    for (const u of S.units || []) {
      if (unitRes.failed.has(u.id)) for (const lk of u.links || []) if (lk && lk.id) skipLinkIds.add(lk.id);
    }
    if (skipLinkIds.size) {
      await mutateMeta((m) => { for (const lkId of skipLinkIds) ensureDirty(m, 'links', lkId); });
    }
    const linkItemsToPush = linkItems.filter((it) => !skipLinkIds.has(it.id));
    await pushRowItems(
      'links', linkItemsToPush,
      (rows) => client.from('unit_links').upsert(rows, { onConflict: 'id' }),
      (row) => client.from('unit_links').upsert(row, { onConflict: 'id' })
    );
    for (const lkId of unresolvedLinkIds) {
      await clearDirtyItemIfSameRev('links', lkId, getDirtyRev(meta0, 'links', lkId));
    }

    // 3. Topics (note, objectives & manual read adjustments) then append-only read events
    const dirtyTopicIds = forceAll ? (S.topics || []).map((t) => t.id) : [...(meta0.dirty.topics || [])];
    const baseTopicIds = new Set(meta0.dirty.topicBases || []);
    const topicItems = [];
    for (const t of S.topics || []) {
      if (!t || !t.id) continue;
      const isDirty = dirtyTopicIds.includes(t.id);
      const isBaseDirty = baseTopicIds.has(t.id);
      if (!isDirty && !isBaseDirty) continue;
      const tc = (meta0.topicCounters && meta0.topicCounters[t.id]) || { baseReads: t.reads || 0, deviceCounts: {} };
      const row = {
        id: t.id, user_id: userId, unit_id: t.unit, name: t.name,
        subtopics: Array.isArray(t.subtopics) ? t.subtopics : [],
        objectives: Array.isArray(t.objectives) ? t.objectives : [],
        note: t.note || '',
        last_read_at: t.last || null,
        last_device_id: meta0.deviceId,
        updated_at: nowIso,
        deleted_at: null
      };
      if (forceAll || isBaseDirty) {
        row.base_reads = Math.max(0, Number(tc.baseReads) || 0);
        row.reads = Math.max(0, Number(t.reads) || 0);
      }
      topicItems.push({
        id: t.id,
        rev: isDirty ? getDirtyRev(meta0, 'topics', t.id) : 0,
        baseRev: isBaseDirty ? getDirtyRev(meta0, 'topicBases', t.id) : 0,
        clearSingleBase: true,
        row,
        baseKind: 'topics',
        baseRow: row
      });
    }
    await pushRowItems(
      'topics', topicItems,
      (rows) => client.from('topics').upsert(rows, { onConflict: 'id' }),
      (row) => client.from('topics').upsert(row, { onConflict: 'id' })
    );

    if (typeof client.rpc === 'function') {
      const pendingReadEvents = (meta0.readEvents || []).map((ev) => ({ ...ev }));
      for (const ev of pendingReadEvents) {
        if (!ev || !ev.eventId) continue;
        try {
          const { error } = await withTimeout(client.rpc('apply_topic_read_event', {
            p_event_id: ev.eventId,
            p_topic_id: ev.topicId,
            p_device_id: ev.deviceId,
            p_delta: ev.delta,
            p_occurred_at: ev.occurredAt
          }), SYNC_TIMEOUT_MS, 'Sync read event');
          if (error) throw error;
          await mutateMeta((m) => {
            if (m.retryCounts) delete m.retryCounts[`readEvent:${ev.eventId}`];
            m.readEvents = (m.readEvents || []).filter((x) => x.eventId !== ev.eventId);
          });
        } catch (err) {
          await mutateMeta((m) => {
            const moved = recordItemFailureOrDeadLetter(m, `readEvent:${ev.eventId}`, 'readEvents', ev.eventId, err, ev);
            if (moved) m.readEvents = (m.readEvents || []).filter((x) => x.eventId !== ev.eventId);
          });
        }
      }
    }

    // 4. Lightweight study file index, reading progress, bookmarks & TOC meta (never binaries)
    const dirtyFileIds = forceAll ? (S.files || []).map((f) => f.id) : [...(meta0.dirty.files || [])];
    const fileItems = [];
    for (const f of S.files || []) {
      if (!f || !f.id || !dirtyFileIds.includes(f.id)) continue;
      const cf = (meta0.cloudFiles && meta0.cloudFiles[f.id]) || null;
      let tocMeta = null;
      if (bridge.loadDocTocMeta) {
        const tm = await bridge.loadDocTocMeta(f.id).catch(() => null);
        if (tm && (tm.manualOffset !== null || (tm.manualItems && tm.manualItems.length))) {
          tocMeta = { manualOffset: tm.manualOffset, manualItems: tm.manualItems || [] };
        }
      }
      const row = {
        id: f.id, user_id: userId, unit_id: f.unit || null, topic_id: f.topicId || null,
        name: f.name, size_bytes: f.size || 0, mime_type: f.type || '',
        sha256: (cf && cf.sha256) || f.sha256 || null,
        storage_path: (cf && cf.storagePath) ? cf.storagePath : null,
        drive_file_id: (cf && cf.driveFileId) ? cf.driveFileId : (f.driveFileId || null),
        storage_provider: (cf && cf.storageProvider) ? cf.storageProvider : (f.driveFileId ? 'google_drive' : 'supabase'),
        pos: f.pos || null,
        bookmarks: Array.isArray(f.bookmarks) ? f.bookmarks : [],
        toc_meta: tocMeta,
        progress_ms: f.progressMs || 0,
        pos_updated_at: f.posUpdatedAt ? new Date(f.posUpdatedAt).toISOString() : nowIso,
        last_modified_ms: f.lastModified || Date.now(),
        last_device_id: meta0.deviceId,
        updated_at: nowIso,
        deleted_at: null
      };
      fileItems.push({
        id: f.id, rev: getDirtyRev(meta0, 'files', f.id), row,
        baseKind: 'files', baseRow: row, baseToc: tocMeta
      });
    }
    await pushRowItems(
      'files', fileItems,
      (rows) => client.from('study_files').upsert(rows, { onConflict: 'id' }),
      (row) => client.from('study_files').upsert(row, { onConflict: 'id' })
    );

    // 5. PDF Annotations
    const annIds = forceAll ? (S.files || []).map((f) => f.id) : [...(meta0.dirty.annotations || [])];
    for (const fid of annIds) {
      if (!fid) continue;
      const rev = getDirtyRev(meta0, 'annotations', fid);
      const doc = bridge.loadDocAnns ? await bridge.loadDocAnns(fid).catch(() => null) : null;
      const pages = (doc && doc.pages && typeof doc.pages === 'object') ? doc.pages : {};
      const hasPages = Object.keys(pages).length > 0;
      const tombstones = (meta0.annDeletedIds && meta0.annDeletedIds[fid]) || [];
      if (!hasPages && !tombstones.length) {
        await clearDirtyItemIfSameRev('annotations', fid, rev);
        continue;
      }
      const row = {
        file_id: fid, user_id: userId, pages,
        deleted_ids: tombstones,
        last_device_id: meta0.deviceId, updated_at: nowIso, deleted_at: null
      };
      await pushRowItems(
        'annotations',
        [{ id: fid, rev, row, baseKind: 'annotations', baseRow: row }],
        (rows) => client.from('file_annotations').upsert(rows[0], { onConflict: 'file_id' }),
        (row) => client.from('file_annotations').upsert(row, { onConflict: 'file_id' })
      );
    }

    // 6. Reminders
    const dirtyRemIds = forceAll ? (S.reminders || []).map((r) => r.id) : [...(meta0.dirty.reminders || [])];
    const remItems = [];
    for (const r of S.reminders || []) {
      if (!r || !r.id || !dirtyRemIds.includes(r.id)) continue;
      const row = {
        id: r.id, user_id: userId, title: r.title, when_ms: r.when, repeat: r.repeat || 'none',
        kind: r.kind || 'reminder', unit_id: r.unit || null, smart: !!r.smart, enabled: !!r.enabled,
        days: Array.isArray(r.days) ? r.days : null,
        interval_days: r.intervalDays || null,
        snooze_until_ms: r.snoozeUntil || 0,
        sound: r.sound || 'inherit',
        vibrate: r.vibrate || 'default',
        snooze_min: r.snoozeMin || 5,
        last_fired_due_ms: r.lastFiredDue || null,
        last_device_id: meta0.deviceId, updated_at: nowIso, deleted_at: null
      };
      remItems.push({ id: r.id, rev: getDirtyRev(meta0, 'reminders', r.id), row, baseKind: 'reminders', baseRow: row });
    }
    await pushRowItems(
      'reminders', remItems,
      (rows) => client.from('reminders').upsert(rows, { onConflict: 'id' }),
      (row) => client.from('reminders').upsert(row, { onConflict: 'id' })
    );

    // 7. AI Tutor Conversations (including quiz scores & answers)
    if (bridge.loadAiConversations) {
      const convs = await bridge.loadAiConversations().catch(() => []);
      const dirtyAi = forceAll ? (convs || []).map((c) => c.id) : [...(meta0.dirty.aiChats || [])];
      const aiItems = [];
      const foundAi = new Set();
      for (const conv of convs || []) {
        if (!conv || !conv.id || !dirtyAi.includes(conv.id)) continue;
        foundAi.add(conv.id);
        const row = {
          id: conv.id,
          user_id: userId,
          file_id: conv.fileId || null,
          unit_id: conv.unitId || null,
          title: String(conv.title || 'Study conversation').slice(0, 120),
          messages: Array.isArray(conv.messages) ? conv.messages : [],
          last_device_id: meta0.deviceId,
          updated_at: conv.updatedAt ? new Date(conv.updatedAt).toISOString() : nowIso,
          deleted_at: null
        };
        aiItems.push({ id: conv.id, rev: getDirtyRev(meta0, 'aiChats', conv.id), row, baseKind: 'aiChats', baseRow: row });
      }
      await pushRowItems(
        'aiChats', aiItems,
        (rows) => client.from('ai_conversations').upsert(rows, { onConflict: 'id' }),
        (row) => client.from('ai_conversations').upsert(row, { onConflict: 'id' })
      );
      for (const cid of dirtyAi) {
        if (!foundAi.has(cid)) await clearDirtyItemIfSameRev('aiChats', cid, getDirtyRev(meta0, 'aiChats', cid));
      }
    } else {
      await mutateMeta((m) => {
        const captured = new Set(meta0.dirty.aiChats || []);
        m.dirty.aiChats = (m.dirty.aiChats || []).filter((id) => !captured.has(id));
      });
    }

    // 8. Deletes (soft tombstones, revision-guarded per table/id with dead-letter protection)
    const deleteSnapshots = (meta0.deletes || []).filter((d) => d && d.table && d.id).map((d) => ({ ...d }));
    if (deleteSnapshots.length) {
      const byTable = new Map();
      for (const delItem of deleteSnapshots) {
        if (!byTable.has(delItem.table)) byTable.set(delItem.table, []);
        byTable.get(delItem.table).push(delItem);
      }
      for (const [tbl, items] of byTable.entries()) {
        const keyCol = tbl === 'file_annotations' ? 'file_id' : 'id';
        for (let i = 0; i < items.length; i += 100) {
          const chunk = items.slice(i, i + 100);
          const ids = chunk.map((x) => x.id);
          const delTs = chunk[chunk.length - 1].deletedAt || nowIso;
          const captured = chunk.map((x) => ({ ...x, rev: getDirtyRev(meta0, 'deletes', `${tbl}:${x.id}`) }));
          try {
            const { error } = await withTimeout(client.from(tbl).update({ deleted_at: delTs }).in(keyCol, ids).eq('user_id', userId), SYNC_TIMEOUT_MS, `Sync delete ${tbl}`);
            if (error) throw error;
            await mutateMeta((m) => {
              for (const x of captured) {
                const key = `${tbl}:${x.id}`;
                if (m.retryCounts) delete m.retryCounts[`delete:${key}`];
                if (getDirtyRev(m, 'deletes', key) === x.rev) {
                  m.deletes = (m.deletes || []).filter((d) => !(d.table === tbl && d.id === x.id));
                  if (m.deleteRevs) delete m.deleteRevs[key];
                }
              }
            });
          } catch (err) {
            await mutateMeta((m) => {
              for (const x of captured) {
                const key = `${tbl}:${x.id}`;
                const moved = recordItemFailureOrDeadLetter(m, `delete:${key}`, 'deletes', key, err, { table: tbl, id: x.id, deletedAt: x.deletedAt });
                if (moved && getDirtyRev(m, 'deletes', key) === x.rev) {
                  m.deletes = (m.deletes || []).filter((d) => !(d.table === tbl && d.id === x.id));
                  if (m.deleteRevs) delete m.deleteRevs[key];
                }
              }
            });
          }
        }
      }
    }
  }

  function stableStr(v) {
    if (v === null || v === undefined) return JSON.stringify(v === undefined ? null : v);
    if (typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(stableStr).join(',') + ']';
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableStr(v[k])).join(',') + '}';
  }

  function rowSemantic(table, row) {
    if (!row) return '';
    if (table === 'units') return stableStr(unitFieldsRow(row));
    if (table === 'unit_links') { const f = linkFieldsRow(row); return stableStr({ title: f.title, url: f.url }); }
    if (table === 'topics') {
      return stableStr([topicFieldsRow(row), Number(row.reads) || 0, Number(row.base_reads) || 0, row.device_counts || {}]);
    }
    if (table === 'study_files') {
      return stableStr([fileFieldsRow(row), row.storage_path || '', row.drive_file_id || '', row.sha256 || '', row.toc_meta || null]);
    }
    if (table === 'reminders') return stableStr(reminderFieldsRow(row));
    if (table === 'file_annotations') {
      return stableStr({ pages: row.pages || {}, deleted_ids: [...new Set(Array.isArray(row.deleted_ids) ? row.deleted_ids : [])].sort() });
    }
    if (table === 'ai_conversations') {
      return stableStr({ file_id: row.file_id || null, unit_id: row.unit_id || null, title: row.title || '', messages: row.messages || [] });
    }
    return stableStr(row);
  }

  async function applyRemoteDeltas(remote) {
    if (!bridge || !remote) return;
    const meta0 = await readMeta();
    const ownerId = meta0.userId || null;
    const S = bridge.getState();
    if (!S) return;
    S.units = Array.isArray(S.units) ? S.units : [];
    S.topics = Array.isArray(S.topics) ? S.topics : [];
    S.files = Array.isArray(S.files) ? S.files : [];
    S.reminders = Array.isArray(S.reminders) ? S.reminders : [];
    if (!S.settings) S.settings = { dwellMin: 15, sound: 'system', vibrate: 'default', snoozeMin: 5, theme: 'hunter' };

    const dirtySet = (bucket) => new Set(Array.isArray(meta0.dirty && meta0.dirty[bucket]) ? meta0.dirty[bucket] : []);
    const dirtyUnits = dirtySet('units');
    const dirtyLinks = dirtySet('links');
    const dirtyTopics = dirtySet('topics');
    const dirtyTopicBases = dirtySet('topicBases');
    const dirtyFiles = dirtySet('files');
    const dirtyAnns = dirtySet('annotations');
    const dirtyRems = dirtySet('reminders');
    const baseOf = (kind, id) => (meta0.base && meta0.base[kind] && meta0.base[kind][id]) || null;
    const pendingUploads = meta0.pendingUploads || {};
    const tsMs = (iso) => { const t = iso ? new Date(iso).getTime() : 0; return Number.isFinite(t) ? t : 0; };
    const bmKey = (b) => (b && (b.k ? 'k:' + b.k : (b.id ? 'id:' + b.id : 'p:' + b.page + ':' + (b.label || '')))) || '';

    // Planned metadata patch applied atomically against fresh metadata (never a stale snapshot).
    const plan = {
      baseSet: { units: {}, topics: {}, files: {}, reminders: {}, links: {}, annotations: {}, aiChats: {}, tocs: {} },
      baseRemove: { units: new Set(), topics: new Set(), files: new Set(), reminders: new Set(), links: new Set(), annotations: new Set(), aiChats: new Set(), tocs: new Set() },
      ensureDirty: [],
      topicCounters: {},
      cloudFiles: {},
      cancelDeletes: [],
      removed: { units: new Set(), topics: new Set(), files: new Set(), reminders: new Set(), annotations: new Set() },
      annTombstones: {},
      annTombstoneClear: new Set(),
      profile: {},
      baseProfileSet: false,
      baseProfile: null
    };
    const markDirtyPlan = (bucket, id) => { plan.ensureDirty.push([bucket, id || null]); };

    const pendingDeletes = new Map();
    for (const d of (meta0.deletes || [])) {
      if (d && d.table && d.id) pendingDeletes.set(`${d.table}:${d.id}`, d);
    }
    const baseKindForTable = {
      units: 'units', topics: 'topics', study_files: 'files', reminders: 'reminders',
      file_annotations: 'annotations', unit_links: 'links', ai_conversations: 'aiChats'
    };
    // Returns true when the local pending delete should win and the remote row should be skipped.
    // If the remote copy was edited after the delete was queued, the delete is cancelled so remote data survives.
    const resolvePendingDelete = (table, id, remoteRow) => {
      const key = `${table}:${id}`;
      const pd = pendingDeletes.get(key);
      if (!pd) return false;
      if (!remoteRow || remoteRow.deleted_at) return true;
      const kind = baseKindForTable[table] || table;
      const baseRow = baseOf(kind, id);
      const remoteEdited = baseRow
        ? rowSemantic(table, baseRow) !== rowSemantic(table, remoteRow)
        : tsMs(remoteRow.updated_at) > tsMs(pd.deletedAt);
      if (!remoteEdited) return true;
      pendingDeletes.delete(key);
      plan.cancelDeletes.push({ table, id, rev: getDirtyRev(meta0, 'deletes', key) });
      return false;
    };

    let changed = false;

    // ---- Profile / settings three-way merge ----
    if (remote.profile) {
      const rp = remote.profile;
      const bp = (meta0.base && meta0.base.profile) || null;
      const profileDirty = !!(meta0.dirty && meta0.dirty.profile);
      const pick3 = (localVal, remoteVal, baseVal, fallback) => {
        const rv = (remoteVal === undefined || remoteVal === null || remoteVal === '') ? fallback : remoteVal;
        const lv = (localVal === undefined || localVal === null || localVal === '') ? fallback : localVal;
        if (bp) return mergeScalar3(lv, rv, (baseVal === undefined || baseVal === null || baseVal === '') ? fallback : baseVal, true);
        return profileDirty ? lv : rv;
      };
      const mergedDwell = Math.max(15, Math.min(180, Number(pick3(S.settings.dwellMin, rp.dwell_min, bp && bp.dwell_min, 15)) || 15));
      const mergedSound = String(pick3(S.settings.sound, rp.sound, bp && bp.sound, 'system') || 'system');
      const mergedVibrate = String(pick3(S.settings.vibrate, rp.vibrate, bp && bp.vibrate, 'default') || 'default');
      const mergedSnooze = Math.max(1, Math.min(60, parseInt(pick3(S.settings.snoozeMin, rp.snooze_min, bp && bp.snooze_min, 5), 10) || 5));
      const mergedTheme = String(pick3(S.settings.theme, rp.theme, bp && bp.theme, 'hunter') || 'hunter');
      const beforeSettings = stableStr(S.settings);
      S.settings.dwellMin = mergedDwell;
      S.settings.sound = mergedSound;
      S.settings.vibrate = mergedVibrate;
      S.settings.snoozeMin = mergedSnooze;
      S.settings.theme = mergedTheme;
      if (stableStr(S.settings) !== beforeSettings) changed = true;
      const settingsDifferRemote = mergedDwell !== Number(rp.dwell_min || 15) || mergedSound !== String(rp.sound || 'system') ||
        mergedVibrate !== String(rp.vibrate || 'default') || mergedSnooze !== Number(rp.snooze_min || 5) || mergedTheme !== String(rp.theme || 'hunter');
      if (settingsDifferRemote) markDirtyPlan('profile', null);

      const mergedName = String(pick3(meta0.userName, rp.display_name, bp && bp.display_name, '') || '');
      if (mergedName && mergedName !== (meta0.userName || '')) plan.profile.userName = mergedName;
      if (mergedName !== String(rp.display_name || '')) markDirtyPlan('profile', null);
      if (rp.subscription_tier) plan.profile.subscriptionTier = rp.subscription_tier;
      if (rp.storage_quota_bytes) plan.profile.quotaBytes = Number(rp.storage_quota_bytes) || DEFAULT_QUOTA_BYTES;
      const mergedProvider = String(pick3(meta0.storageProvider, rp.storage_provider, bp && bp.storage_provider, 'supabase') || 'supabase');
      if (mergedProvider !== (meta0.storageProvider || 'supabase')) plan.profile.storageProvider = mergedProvider;
      if (mergedProvider !== String(rp.storage_provider || 'supabase')) markDirtyPlan('profile', null);
      if (rp.onboarding_completed) {
        try { if (!localStorage.getItem('reading-tracker.onboarding.v2')) localStorage.setItem('reading-tracker.onboarding.v2', '1'); } catch (e) {}
      }
      const mergedLastId = String(pick3((S.last && S.last.id) || '', rp.last_file_id || '', bp && bp.last_file_id, '') || '');
      if (mergedLastId && mergedLastId !== ((S.last && S.last.id) || '') && S.files.some((f) => f.id === mergedLastId)) {
        S.last = { id: mergedLastId, at: Date.now() };
        changed = true;
      }
      if (mergedLastId !== String(rp.last_file_id || '')) markDirtyPlan('profile', null);
      plan.baseProfileSet = true;
      plan.baseProfile = cloneRow(rp);
    }

    // ---- Units ----
    const deletedUnitIds = new Set();
    for (const ru of (remote.units || [])) {
      if (!ru || !ru.id) continue;
      const keepDelete = resolvePendingDelete('units', ru.id, ru);
      if (keepDelete) continue;
      const local = S.units.find((u) => u.id === ru.id);
      const baseRow = baseOf('units', ru.id);
      if (ru.deleted_at) {
        if (local) {
          const localEdited = dirtyUnits.has(ru.id) || (baseRow ? stableStr(unitFieldsLocal(local)) !== stableStr(unitFieldsRow(baseRow)) : false);
          const hasProtectedChildren =
            S.topics.some((t) => t && t.unit === ru.id && (dirtyTopics.has(t.id) || dirtyTopicBases.has(t.id) || (baseOf('topics', t.id) && topicProjLocal(t) !== topicProjRow(baseOf('topics', t.id))))) ||
            S.files.some((f) => f && f.unit === ru.id && (dirtyFiles.has(f.id) || !!pendingUploads[f.id] || (baseOf('files', f.id) && fileProjLocal(f) !== fileProjRow(baseOf('files', f.id))))) ||
            S.reminders.some((r) => r && r.unit === ru.id && (dirtyRems.has(r.id) || (baseOf('reminders', r.id) && reminderProjLocal(r) !== reminderProjRow(baseOf('reminders', r.id)))));
          if (localEdited || hasProtectedChildren) {
            // Unsynced local content outranks the remote tombstone; re-push the unit to revive it.
            markDirtyPlan('units', ru.id);
            continue;
          }
        }
        deletedUnitIds.add(ru.id);
        plan.removed.units.add(ru.id);
        plan.baseRemove.units.add(ru.id);
        const beforeUnits = S.units.length, beforeTopics = S.topics.length;
        const beforeFiles = stableStr(S.files), beforeRem = stableStr(S.reminders);
        S.units = S.units.filter((u) => u.id !== ru.id);
        const removedTopics = S.topics.filter((t) => t.unit === ru.id).map((t) => t.id);
        if (removedTopics.length) {
          S.topics = S.topics.filter((t) => t.unit !== ru.id);
          for (const tid of removedTopics) {
            plan.removed.topics.add(tid);
            plan.baseRemove.topics.add(tid);
            plan.topicCounters[tid] = null;
          }
        }
        for (const lk of (local && Array.isArray(local.links) ? local.links : [])) {
          if (lk && lk.id) plan.baseRemove.links.add(lk.id);
        }
        for (const f of S.files) {
          if (f.unit === ru.id) { f.unit = null; f.topicId = null; markDirtyPlan('files', f.id); }
        }
        for (const r of S.reminders) {
          if (r.unit === ru.id) { r.unit = ''; markDirtyPlan('reminders', r.id); }
        }
        if (S.units.length !== beforeUnits || S.topics.length !== beforeTopics || stableStr(S.files) !== beforeFiles || stableStr(S.reminders) !== beforeRem) changed = true;
        continue;
      }
      if (local) {
        const before = stableStr(unitFieldsLocal(local));
        mergeUnit3(local, ru, baseRow);
        const after = stableStr(unitFieldsLocal(local));
        if (after !== before) changed = true;
        if (after !== stableStr(unitFieldsRow(ru))) markDirtyPlan('units', ru.id);
        plan.baseSet.units[ru.id] = cloneRow(ru);
      } else {
        S.units.push({
          id: ru.id, name: ru.name || '', c: ru.color || '', ...(ru.semester ? { semester: ru.semester } : {}),
          kw: Array.isArray(ru.keywords) ? ru.keywords : [], note: ru.note || '', links: []
        });
        plan.baseSet.units[ru.id] = cloneRow(ru);
        changed = true;
      }
    }

    // ---- Unit links ----
    for (const rl of (remote.links || [])) {
      if (!rl || !rl.id) continue;
      const keepDelete = resolvePendingDelete('unit_links', rl.id, rl);
      if (keepDelete) continue;
      const baseRow = baseOf('links', rl.id);
      let ownerUnit = null, localLk = null;
      for (const u of S.units) {
        const found = (u.links || []).find((k) => k && k.id === rl.id);
        if (found) { ownerUnit = u; localLk = found; break; }
      }
      if (rl.deleted_at) {
        if (localLk && ownerUnit) {
          const localEdited = !baseRow || dirtyLinks.has(rl.id) || stableStr(linkFieldsLocal(localLk)) !== stableStr(linkFieldsRow(baseRow));
          if (localEdited) {
            markDirtyPlan('units', ownerUnit.id);
            markDirtyPlan('links', rl.id);
            continue;
          }
          ownerUnit.links = (ownerUnit.links || []).filter((k) => k && k.id !== rl.id);
          changed = true;
        }
        plan.baseRemove.links.add(rl.id);
        continue;
      }
      if (deletedUnitIds.has(rl.unit_id)) continue;
      const targetUnit = S.units.find((u) => u.id === rl.unit_id);
      if (pendingDeletes.has(`units:${rl.unit_id}`) && !targetUnit) continue;
      if (localLk && ownerUnit) {
        const before = stableStr(linkFieldsLocal(localLk));
        mergeLink3(localLk, rl, baseRow);
        const after = stableStr(linkFieldsLocal(localLk));
        if (after !== before) changed = true;
        if (after !== stableStr(linkFieldsRow(rl))) {
          markDirtyPlan('units', ownerUnit.id);
          markDirtyPlan('links', rl.id);
        }
        plan.baseSet.links[rl.id] = cloneRow(rl);
      } else if (targetUnit) {
        targetUnit.links = Array.isArray(targetUnit.links) ? targetUnit.links : [];
        targetUnit.links.push({ id: rl.id, title: rl.title, url: rl.url });
        plan.baseSet.links[rl.id] = cloneRow(rl);
        changed = true;
      }
    }

    // ---- Topics ----
    for (const rt of (remote.topics || [])) {
      if (!rt || !rt.id) continue;
      const keepDelete = resolvePendingDelete('topics', rt.id, rt);
      if (keepDelete) continue;
      if (deletedUnitIds.has(rt.unit_id)) continue;
      const localEx = S.topics.find((t) => t.id === rt.id);
      const baseRow = baseOf('topics', rt.id);
      if (rt.deleted_at) {
        if (localEx) {
          const localEdited = dirtyTopics.has(rt.id) || (baseRow ? topicProjLocal(localEx) !== topicProjRow(baseRow) : false);
          if (localEdited) {
            markDirtyPlan('topics', rt.id);
            continue;
          }
        }
        if (localEx) S.topics = S.topics.filter((t) => t.id !== rt.id);
        let detached = false;
        for (const f of S.files) {
          if (f.topicId === rt.id) { f.topicId = null; detached = true; markDirtyPlan('files', f.id); }
        }
        plan.removed.topics.add(rt.id);
        plan.baseRemove.topics.add(rt.id);
        plan.topicCounters[rt.id] = null;
        if (localEx || detached) changed = true;
        continue;
      }
      const rDevCounts = (rt.device_counts && typeof rt.device_counts === 'object') ? rt.device_counts : {};
      const localTc = (meta0.topicCounters && meta0.topicCounters[rt.id]) || { baseReads: 0, deviceCounts: {} };
      const mergedDevCounts = { ...rDevCounts };
      for (const [dId, cnt] of Object.entries(localTc.deviceCounts || {})) {
        mergedDevCounts[dId] = Math.max(Number(mergedDevCounts[dId]) || 0, Number(cnt) || 0);
      }
      const devSum = Object.values(mergedDevCounts).reduce((a, b) => a + (Number(b) || 0), 0);
      const baseReads = Math.max(Number(rt.base_reads) || 0, Number(localTc.baseReads) || 0);
      const remoteBaseReads = Number(rt.base_reads) || 0;
      const remoteDevSum = Object.values(rDevCounts).reduce((a, b) => a + (Number(b) || 0), 0);
      const remoteTotal = Math.max(Number(rt.reads) || 0, remoteBaseReads + remoteDevSum);
      const countersDifferRemote = baseReads !== remoteBaseReads || stableStr(mergedDevCounts) !== stableStr(rDevCounts);
      if (!localEx) {
        const localReads = Math.max(remoteTotal, baseReads + devSum);
        S.topics.push({
          id: rt.id, unit: rt.unit_id, name: rt.name,
          ...((Array.isArray(rt.subtopics) && rt.subtopics.length) ? { subtopics: rt.subtopics } : {}),
          ...((Array.isArray(rt.objectives) && rt.objectives.length) ? { objectives: rt.objectives } : {}),
          ...(rt.note ? { note: rt.note } : {}),
          reads: localReads, last: rt.last_read_at || null
        });
        if (localReads !== remoteTotal || countersDifferRemote) {
          plan.topicCounters[rt.id] = { baseReads, deviceCounts: mergedDevCounts };
          markDirtyPlan('topics', rt.id);
          markDirtyPlan('topicBases', rt.id);
        } else if (baseReads || Object.keys(mergedDevCounts).length) {
          plan.topicCounters[rt.id] = { baseReads, deviceCounts: mergedDevCounts };
        }
        plan.baseSet.topics[rt.id] = cloneRow(rt);
        changed = true;
        continue;
      }
      const beforeProj = topicProjLocal(localEx);
      const beforeReads = Number(localEx.reads) || 0;
      const beforeLast = localEx.last || null;
      mergeTopic3(localEx, rt, baseRow);
      const localReads = Math.max(remoteTotal, baseReads + devSum, Number(localEx.reads) || 0);
      localEx.reads = localReads;
      localEx.last = Math.max(localEx.last || 0, rt.last_read_at || 0) || null;
      const afterProj = topicProjLocal(localEx);
      if (afterProj !== beforeProj || localEx.reads !== beforeReads || localEx.last !== beforeLast) changed = true;
      const fieldsDifferRemote = afterProj !== topicProjRow(rt);
      if (fieldsDifferRemote) markDirtyPlan('topics', rt.id);
      if (localReads !== remoteTotal || countersDifferRemote) {
        plan.topicCounters[rt.id] = { baseReads, deviceCounts: mergedDevCounts };
        markDirtyPlan('topics', rt.id);
        markDirtyPlan('topicBases', rt.id);
      } else if (baseReads || Object.keys(mergedDevCounts).length) {
        plan.topicCounters[rt.id] = { baseReads, deviceCounts: mergedDevCounts };
      }
      plan.baseSet.topics[rt.id] = cloneRow(rt);
    }

    // ---- Study files (metadata only; binaries never move here) ----
    const tocTasks = [];
    for (const rf of (remote.files || [])) {
      if (!rf || !rf.id) continue;
      const keepDelete = resolvePendingDelete('study_files', rf.id, rf);
      if (keepDelete) continue;
      const localEx = S.files.find((f) => f.id === rf.id);
      const baseRow = baseOf('files', rf.id);
      const pendingUpload = !!pendingUploads[rf.id];
      const localDirty = dirtyFiles.has(rf.id);
      if (rf.deleted_at) {
        if (localEx) {
          const baseLocalMatch = baseRow ? fileProjLocal(localEx) === fileProjRow(baseRow) : false;
          const localOnly = !baseRow && localEx.source !== 'cloud';
          const protectedLocal = localDirty || pendingUpload || (baseRow && !baseLocalMatch) || localOnly;
          if (protectedLocal) {
            markDirtyPlan('files', rf.id);
            continue;
          }
        }
        if (localEx) {
          S.files = S.files.filter((f) => f.id !== rf.id);
          if (S.last && S.last.id === rf.id) S.last = null;
          changed = true;
        }
        plan.removed.files.add(rf.id);
        plan.baseRemove.files.add(rf.id);
        plan.baseRemove.tocs.add(rf.id);
        plan.baseRemove.annotations.add(rf.id);
        plan.cloudFiles[rf.id] = null;
        continue;
      }
      const rPosTs = tsMs(rf.pos_updated_at || rf.server_updated_at || rf.updated_at);
      const hasRemoteCloudRef = !!(rf.storage_path || rf.drive_file_id);
      const remoteCloudEntry = hasRemoteCloudRef ? {
        storagePath: rf.storage_path || '',
        driveFileId: rf.drive_file_id || '',
        storageProvider: rf.storage_provider || 'supabase',
        sizeBytes: rf.size_bytes || 0,
        sha256: rf.sha256 || '',
        syncedAt: Date.now(),
        ownerId: ownerId || null
      } : null;
      const scheduleCloudEntry = (fid) => {
        if (remoteCloudEntry) {
          const localCf = meta0.cloudFiles && meta0.cloudFiles[fid];
          if ((localDirty || pendingUploads[fid]) && localCf && (localCf.storagePath || localCf.driveFileId)) return;
          plan.cloudFiles[fid] = remoteCloudEntry;
        } else if (!localDirty && !pendingUploads[fid]) {
          plan.cloudFiles[fid] = null;
        }
      };
      if (!localEx) {
        const bms = Array.isArray(rf.bookmarks) ? rf.bookmarks : [];
        const newFile = {
          id: rf.id, name: rf.name, path: rf.name, folderId: null,
          unit: (rf.unit_id && !deletedUnitIds.has(rf.unit_id)) ? rf.unit_id : null,
          topicId: (rf.topic_id && !plan.removed.topics.has(rf.topic_id)) ? rf.topic_id : null,
          size: rf.size_bytes || 0, lastModified: rf.last_modified_ms || Date.now(),
          type: rf.mime_type || '', source: 'cloud',
          ...(rf.drive_file_id ? { driveFileId: rf.drive_file_id } : {}),
          ...(rf.storage_path ? { cloudPath: rf.storage_path } : {}),
          ...(rf.sha256 ? { sha256: rf.sha256 } : {}),
          pos: rf.pos || undefined,
          posUpdatedAt: rPosTs,
          ...(bms.length ? { bookmarks: bms } : {}),
          progressMs: rf.progress_ms || 0
        };
        S.files.push(newFile);
        plan.baseSet.files[rf.id] = cloneRow(rf);
        if (rf.toc_meta) plan.baseSet.tocs[rf.id] = cloneRow(rf.toc_meta); else plan.baseRemove.tocs.add(rf.id);
        scheduleCloudEntry(rf.id);
        if (rf.toc_meta) tocTasks.push({ id: rf.id, remoteToc: rf.toc_meta, baseToc: null });
        changed = true;
        continue;
      }
      const beforeProj = fileProjLocal(localEx);
      const beforePos = localEx.pos || undefined;
      const beforePosTs = localEx.posUpdatedAt || 0;
      const beforeBm = stableStr(localEx.bookmarks || []);
      const lf = fileFieldsLocal(localEx), rfFields = fileFieldsRow(rf);
      const bf = baseRow ? fileFieldsRow(baseRow) : null;
      localEx.name = bf ? mergeScalar3(lf.name, rfFields.name, bf.name, true) : (lf.name || rfFields.name);
      localEx.size = bf ? mergeScalar3(lf.size, rfFields.size, bf.size, true) : (lf.size || rfFields.size);
      localEx.type = bf ? mergeScalar3(lf.type, rfFields.type, bf.type, true) : (lf.type || rfFields.type);
      if (!bf || lf.unit === bf.unit) localEx.unit = rfFields.unit;
      if (!bf || lf.topicId === bf.topicId) localEx.topicId = rfFields.topicId;
      if (localEx.unit && deletedUnitIds.has(localEx.unit)) localEx.unit = null;
      if (localEx.topicId && plan.removed.topics.has(localEx.topicId)) localEx.topicId = null;
      if (!bf) {
        if (!localDirty && rfFields.pos !== undefined) { localEx.pos = rfFields.pos; localEx.posUpdatedAt = rPosTs; }
        if (!localDirty) localEx.progressMs = rfFields.progressMs;
      } else {
        const localPosMoved = (lf.pos === null ? undefined : lf.pos) !== (bf.pos === null ? undefined : bf.pos);
        const remotePosMoved = (rfFields.pos === null ? undefined : rfFields.pos) !== (bf.pos === null ? undefined : bf.pos);
        if (remotePosMoved) {
          if (!localPosMoved) {
            localEx.pos = rfFields.pos === null ? undefined : rfFields.pos;
            localEx.posUpdatedAt = rPosTs;
          } else if (rPosTs > (Number(localEx.posUpdatedAt) || 0) && rfFields.pos !== lf.pos) {
            localEx.pos = rfFields.pos === null ? undefined : rfFields.pos;
            localEx.posUpdatedAt = rPosTs;
          }
        }
        if (localEx.pos === null) delete localEx.pos;
        localEx.progressMs = mergeScalar3(lf.progressMs, rfFields.progressMs, bf.progressMs, true);
      }
      const baseBms = baseRow ? normBookmarks(baseRow.bookmarks) : null;
      const mergedBms = baseBms
        ? mergeList3(lf.bookmarks, rfFields.bookmarks, baseBms, bmKey, (x) => stableStr(x))
        : mergeBookmarksList(lf.bookmarks, rfFields.bookmarks);
      if (mergedBms.length) localEx.bookmarks = mergedBms; else delete localEx.bookmarks;
      if (!localEx.sha256 && rf.sha256) localEx.sha256 = rf.sha256;
      const localCloudKept = (localDirty || pendingUpload) && (localEx.cloudPath || localEx.driveFileId);
      if (!localCloudKept) {
        if (rf.storage_path) localEx.cloudPath = rf.storage_path; else if (!localDirty && !pendingUpload) delete localEx.cloudPath;
        if (rf.drive_file_id) localEx.driveFileId = rf.drive_file_id; else if (!localDirty && !pendingUpload) delete localEx.driveFileId;
        if (!hasRemoteCloudRef && !localDirty && !pendingUpload) { delete localEx.cloudPath; delete localEx.driveFileId; }
      }
      const afterProj = fileProjLocal(localEx);
      const bmAfter = stableStr(localEx.bookmarks || []);
      if (afterProj !== beforeProj || bmAfter !== beforeBm || (localEx.pos || undefined) !== beforePos || (localEx.posUpdatedAt || 0) !== beforePosTs) changed = true;
      if (afterProj !== fileProjRow(rf)) markDirtyPlan('files', rf.id);
      plan.baseSet.files[rf.id] = cloneRow(rf);
      if (rf.toc_meta) plan.baseSet.tocs[rf.id] = cloneRow(rf.toc_meta); else plan.baseRemove.tocs.add(rf.id);
      scheduleCloudEntry(rf.id);
      tocTasks.push({
        id: rf.id,
        remoteToc: rf.toc_meta || null,
        baseToc: baseRow ? (baseRow.toc_meta || null) : ((meta0.base && meta0.base.tocs && meta0.base.tocs[rf.id]) || null)
      });
    }

    // ---- Reminders ----
    for (const rr of (remote.reminders || [])) {
      if (!rr || !rr.id) continue;
      const keepDelete = resolvePendingDelete('reminders', rr.id, rr);
      if (keepDelete) continue;
      const localEx = S.reminders.find((r) => r.id === rr.id);
      const baseRow = baseOf('reminders', rr.id);
      if (rr.deleted_at) {
        if (localEx) {
          const localEdited = dirtyRems.has(rr.id) || (baseRow ? reminderProjLocal(localEx) !== reminderProjRow(baseRow) : false);
          if (localEdited) { markDirtyPlan('reminders', rr.id); continue; }
        }
        if (localEx) { S.reminders = S.reminders.filter((r) => r.id !== rr.id); changed = true; }
        plan.removed.reminders.add(rr.id);
        plan.baseRemove.reminders.add(rr.id);
        continue;
      }
      if (localEx) {
        const before = reminderProjLocal(localEx);
        mergeReminder3(localEx, rr, baseRow);
        if (rr.unit_id && deletedUnitIds.has(rr.unit_id)) localEx.unit = '';
        const after = reminderProjLocal(localEx);
        if (after !== before) changed = true;
        if (after !== reminderProjRow(rr)) markDirtyPlan('reminders', rr.id);
        plan.baseSet.reminders[rr.id] = cloneRow(rr);
      } else {
        const nextRec = {
          id: rr.id, title: rr.title, when: rr.when_ms, repeat: rr.repeat || 'none',
          kind: rr.kind || 'reminder', unit: (rr.unit_id && !deletedUnitIds.has(rr.unit_id)) ? rr.unit_id : '',
          smart: !!rr.smart, enabled: !!rr.enabled, sound: rr.sound || 'inherit',
          vibrate: rr.vibrate || 'default', snoozeMin: rr.snooze_min || 5
        };
        if (Array.isArray(rr.days) && rr.days.length) nextRec.days = rr.days;
        if (rr.interval_days) nextRec.intervalDays = rr.interval_days;
        if (rr.snooze_until_ms) nextRec.snoozeUntil = rr.snooze_until_ms;
        if (rr.last_fired_due_ms) nextRec.lastFiredDue = rr.last_fired_due_ms;
        const dup = S.reminders.some((lr) => normName(lr.title) === normName(nextRec.title) && lr.when === nextRec.when);
        if (!dup) { S.reminders.push(nextRec); changed = true; }
        plan.baseSet.reminders[rr.id] = cloneRow(rr);
      }
    }

    // Atomic metadata patch for the synchronous phase (fresh metadata + owner guard).
    const commitPlan = async () => {
      await mutateMeta((m) => {
        if (ownerId && m.userId !== ownerId) return; // account switched mid-flight: never cross-contaminate
        for (const d of plan.cancelDeletes) {
          const key = `${d.table}:${d.id}`;
          if (getDirtyRev(m, 'deletes', key) === d.rev) {
            m.deletes = (m.deletes || []).filter((x) => !(x.table === d.table && x.id === d.id));
            if (m.deleteRevs) delete m.deleteRevs[key];
            if (m.retryCounts) delete m.retryCounts[`delete:${key}`];
          }
        }
        plan.cancelDeletes = [];
        for (const kind of ['units', 'topics', 'files', 'reminders', 'links', 'annotations', 'aiChats', 'tocs']) {
          for (const id of plan.baseRemove[kind]) {
            if (m.base && m.base[kind]) delete m.base[kind][id];
            if (m.retryCounts) delete m.retryCounts[`${kind}:${id}`];
          }
          for (const [id, row] of Object.entries(plan.baseSet[kind])) {
            if (!m.base) m.base = emptyBase();
            if (!m.base[kind]) m.base[kind] = {};
            m.base[kind][id] = cloneRow(row);
          }
          plan.baseRemove[kind].clear();
          plan.baseSet[kind] = {};
        }
        if (plan.baseProfileSet) {
          if (!m.base) m.base = emptyBase();
          m.base.profile = plan.baseProfile ? cloneRow(plan.baseProfile) : null;
          plan.baseProfileSet = false;
          plan.baseProfile = null;
        }
        for (const [k, v] of Object.entries(plan.profile)) m[k] = v;
        plan.profile = {};
        if (!m.cloudFiles) m.cloudFiles = {};
        for (const [id, entry] of Object.entries(plan.cloudFiles)) {
          const snap = (meta0.cloudFiles && meta0.cloudFiles[id]) || null;
          const cur = m.cloudFiles[id] || null;
          if (stableStr(cur) !== stableStr(snap)) continue; // a fresher local cloud update wins
          if (entry === null) delete m.cloudFiles[id];
          else { m.cloudFiles[id] = cloneRow(entry); m.cloudOwnerId = m.userId || m.cloudOwnerId || null; }
        }
        plan.cloudFiles = {};
        if (!m.topicCounters) m.topicCounters = {};
        for (const [id, entry] of Object.entries(plan.topicCounters)) {
          const snap = (meta0.topicCounters && meta0.topicCounters[id]) || null;
          const cur = m.topicCounters[id] || null;
          if (stableStr(cur) !== stableStr(snap)) continue;
          if (entry === null) delete m.topicCounters[id];
          else m.topicCounters[id] = cloneRow(entry);
        }
        plan.topicCounters = {};
        for (const id of plan.removed.units) {
          if (m.dirty && Array.isArray(m.dirty.units)) m.dirty.units = m.dirty.units.filter((x) => x !== id);
          if (m.dirtyRevs && m.dirtyRevs.units) delete m.dirtyRevs.units[id];
          if (m.retryCounts) delete m.retryCounts[`units:${id}`];
        }
        for (const id of plan.removed.topics) {
          if (m.dirty) {
            m.dirty.topics = (m.dirty.topics || []).filter((x) => x !== id);
            m.dirty.topicBases = (m.dirty.topicBases || []).filter((x) => x !== id);
          }
          if (m.dirtyRevs) { if (m.dirtyRevs.topics) delete m.dirtyRevs.topics[id]; if (m.dirtyRevs.topicBases) delete m.dirtyRevs.topicBases[id]; }
          if (m.topicCounters) delete m.topicCounters[id];
          m.readEvents = (m.readEvents || []).filter((ev) => ev.topicId !== id);
          if (m.retryCounts) delete m.retryCounts[`topics:${id}`];
        }
        for (const id of plan.removed.files) {
          if (m.dirty) {
            m.dirty.files = (m.dirty.files || []).filter((x) => x !== id);
            m.dirty.annotations = (m.dirty.annotations || []).filter((x) => x !== id);
          }
          if (m.dirtyRevs) { if (m.dirtyRevs.files) delete m.dirtyRevs.files[id]; if (m.dirtyRevs.annotations) delete m.dirtyRevs.annotations[id]; }
          if (m.pendingUploads) delete m.pendingUploads[id];
          if (m.cloudFiles) delete m.cloudFiles[id];
          if (m.annDeletedIds) delete m.annDeletedIds[id];
          if (m.retryCounts) { delete m.retryCounts[`files:${id}`]; delete m.retryCounts[`annotations:${id}`]; }
        }
        for (const id of plan.removed.reminders) {
          if (m.dirty) m.dirty.reminders = (m.dirty.reminders || []).filter((x) => x !== id);
          if (m.dirtyRevs && m.dirtyRevs.reminders) delete m.dirtyRevs.reminders[id];
          if (m.retryCounts) delete m.retryCounts[`reminders:${id}`];
        }
        for (const id of plan.removed.annotations) {
          if (m.dirty) m.dirty.annotations = (m.dirty.annotations || []).filter((x) => x !== id);
          if (m.dirtyRevs && m.dirtyRevs.annotations) delete m.dirtyRevs.annotations[id];
          if (m.retryCounts) delete m.retryCounts[`annotations:${id}`];
        }
        if (m.annDeletedIds) {
          for (const fid of plan.annTombstoneClear) {
            const snap = (meta0.annDeletedIds && meta0.annDeletedIds[fid]) || [];
            const cur = m.annDeletedIds[fid] || [];
            if (stableStr(cur) === stableStr(snap)) delete m.annDeletedIds[fid];
          }
          for (const [fid, ids] of Object.entries(plan.annTombstones)) {
            const cur = Array.isArray(m.annDeletedIds[fid]) ? m.annDeletedIds[fid] : [];
            m.annDeletedIds[fid] = [...new Set([...cur, ...ids])].slice(-250);
          }
        }
        plan.annTombstoneClear.clear();
        plan.annTombstones = {};
        for (const [bucket, id] of plan.ensureDirty) {
          if (bucket === 'profile') { if (!m.dirty.profile) addDirty(m, 'profile'); }
          else if (id) ensureDirty(m, bucket, id);
        }
        plan.ensureDirty = [];
        plan.removed.units.clear();
        plan.removed.topics.clear();
        plan.removed.files.clear();
        plan.removed.reminders.clear();
        plan.removed.annotations.clear();
      });
    };

    try {
      await commitPlan();
    } catch (e) {}

    // ---- TOC metadata (async local cache + bidirectional three-way merge) ----
    for (const task of tocTasks) {
      try {
        if (!bridge.loadDocTocMeta || !bridge.saveDocTocMeta) continue;
        const localToc = (await bridge.loadDocTocMeta(task.id).catch(() => null)) || { fileId: task.id, manualOffset: null, manualItems: [], cached: null };
        const localSync = tocMetaToSync(localToc);
        const normToc = (t) => t ? { manualOffset: (typeof t.manualOffset === 'number') ? t.manualOffset : null, manualItems: Array.isArray(t.manualItems) ? t.manualItems : [] } : null;
        const remoteSync = tocMetaToSync(normToc(task.remoteToc));
        const baseSync = tocMetaToSync(normToc(task.baseToc));
        const merged = mergeToc3(localSync, remoteSync, baseSync);
        const mergedSync = (merged && (merged.manualOffset !== null || (merged.manualItems && merged.manualItems.length)))
          ? { manualOffset: (typeof merged.manualOffset === 'number') ? merged.manualOffset : null, manualItems: merged.manualItems || [] }
          : null;
        if (stableStr(mergedSync) !== stableStr(localSync)) {
          await bridge.saveDocTocMeta(task.id, {
            ...localToc,
            fileId: task.id,
            manualOffset: mergedSync ? mergedSync.manualOffset : null,
            manualItems: mergedSync ? mergedSync.manualItems : []
          }).catch(() => {});
          if (mergedSync) changed = true;
        }
        if (stableStr(mergedSync) !== stableStr(remoteSync)) {
          await mutateMeta((m) => {
            if (ownerId && m.userId !== ownerId) return;
            ensureDirty(m, 'files', task.id);
          });
        }
      } catch (e) {}
    }

    // ---- Annotations (pages union + tombstones, remote tombstone safety) ----
    let annChanged = false;
    try {
      for (const ra of (remote.annotations || [])) {
        if (!ra || !ra.file_id) continue;
        const fid = ra.file_id;
        if (plan.removed.files.has(fid) || pendingDeletes.has(`study_files:${fid}`)) continue;
        const keepDelete = resolvePendingDelete('file_annotations', fid, ra);
        if (keepDelete) continue;
        const localTomb = (meta0.annDeletedIds && meta0.annDeletedIds[fid]) || [];
        const remoteTomb = Array.isArray(ra.deleted_ids) ? ra.deleted_ids : [];
        if (ra.deleted_at) {
          const protectedLocal = dirtyAnns.has(fid) || localTomb.length > 0;
          if (protectedLocal) { markDirtyPlan('annotations', fid); continue; }
          const curDoc = bridge.loadDocAnns ? await bridge.loadDocAnns(fid).catch(() => null) : null;
          if (curDoc && curDoc.pages && Object.keys(curDoc.pages).length && bridge.saveDocAnns) {
            await bridge.saveDocAnns(fid, { fileId: fid, pages: {}, deletedIds: [] }, { skipSyncMark: true }).catch(() => {});
            annChanged = true;
          }
          plan.baseRemove.annotations.add(fid);
          plan.annTombstoneClear.add(fid);
          continue;
        }
        if (!bridge.loadDocAnns) continue;
        const localDoc = await bridge.loadDocAnns(fid).catch(() => null);
        const merged = mergeAnnotationDocs(localDoc, ra, localTomb);
        const mergedTombs = [...new Set([...(merged.deletedIds || []), ...localTomb, ...remoteTomb])].slice(-250);
        merged.deletedIds = mergedTombs;
        const remotePagesStr = stableStr(ra.pages || {});
        const localPagesStr = stableStr((localDoc && localDoc.pages) || {});
        const mergedPagesStr = stableStr(merged.pages || {});
        const remoteTombsStr = stableStr([...new Set(remoteTomb)].sort());
        const mergedTombsStr = stableStr([...new Set(mergedTombs)].sort());
        const mergedDiffersRemote = mergedPagesStr !== remotePagesStr || mergedTombsStr !== remoteTombsStr;
        if (bridge.saveDocAnns) await bridge.saveDocAnns(fid, merged, { skipSyncMark: true }).catch(() => {});
        if (mergedPagesStr !== localPagesStr) annChanged = true;
        plan.baseSet.annotations[fid] = cloneRow(ra);
        plan.annTombstones[fid] = mergedTombs;
        if (mergedDiffersRemote) markDirtyPlan('annotations', fid);
      }
    } catch (e) {}
    try {
      await commitPlan();
    } catch (e) {}

    // ---- AI Tutor conversations (merged by the app bridge's own conversation merger) ----
    if (remote.aiChats && bridge.mergeRemoteAiConversations) {
      try {
        await bridge.mergeRemoteAiConversations(remote.aiChats, { replace: false });
      } catch (e) {}
    }

    if (changed || annChanged) {
      if (bridge.onSyncedStateChange) bridge.onSyncedStateChange();
    }
  }

  // ---- New Device Login Security Registration & Alerts ----
  async function registerCurrentDevice(client, userId) {
    try {
      const meta0 = await readMeta();
      if (meta0.deviceRegisteredForUser === userId) return null;
      if (typeof client.rpc !== 'function') return null;
      const info = detectDeviceDetails();
      const { data, error } = await client.rpc('register_device_login', {
        p_device_id: meta0.deviceId,
        p_device_name: info.deviceName,
        p_platform: info.platform,
        p_os: info.os,
        p_push_token: null,
        p_push_provider: null
      });
      if (!error && data) {
        await mutateMeta((m) => {
          if (m.userId === userId) m.deviceRegisteredForUser = userId;
        });
        if (data.is_new_device && data.alert_id) {
          // Trigger push notification Edge Function best-effort
          const cfg = getConfig();
          const sess = await client.auth.getSession().catch(() => null);
          const tok = sess && sess.data && sess.data.session && sess.data.session.access_token;
          if (tok) {
            fetch(`${cfg.url}/functions/v1/notify-new-device`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', apikey: cfg.anonKey, Authorization: `Bearer ${tok}` },
              body: JSON.stringify({ alertId: data.alert_id })
            }).catch(() => {});
          }
        }
        return data;
      }
    } catch (e) {}
    return null;
  }

  async function checkDeviceLoginAlerts(client, userId) {
    try {
      const meta0 = await readMeta();
      const { data, error } = await client
        .from('device_login_alerts')
        .select('*')
        .eq('user_id', userId)
        .neq('new_device_id', meta0.deviceId)
        .is('acknowledged_at', null)
        .order('occurred_at', { ascending: false })
        .limit(5);
      if (error || !Array.isArray(data) || !data.length) return [];
      const seen = new Set(meta0.seenAlertIds || []);
      const fresh = data.filter((a) => !seen.has(a.id));
      if (fresh.length) {
        const freshIds = fresh.map((a) => a.id);
        const applied = await mutateMeta((m) => {
          if (m.userId !== userId) return false;
          m.seenAlertIds = [...new Set([...(m.seenAlertIds || []), ...freshIds])].slice(-100);
          return true;
        });
        if (applied && bridge && bridge.onDeviceLoginAlerts) bridge.onDeviceLoginAlerts(fresh);
      }
      return data;
    } catch (e) {
      return [];
    }
  }

  function startAlertListeners(client, userId) {
    stopAlertListeners();
    try {
      if (typeof client.channel === 'function') {
        realtimeSub = client
          .channel(`ctc-alerts-${userId}`)
          .on('postgres_changes', {
            event: 'INSERT',
            schema: 'public',
            table: 'device_login_alerts',
            filter: `user_id=eq.${userId}`
          }, () => {
            checkDeviceLoginAlerts(client, userId);
          })
          .subscribe();
      }
    } catch (e) {}
    alertPollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      checkDeviceLoginAlerts(client, userId);
    }, 45000);
  }

  function stopAlertListeners() {
    if (alertPollTimer) { clearInterval(alertPollTimer); alertPollTimer = 0; }
    if (realtimeSub && sbClient && typeof sbClient.removeChannel === 'function') {
      try { sbClient.removeChannel(realtimeSub); } catch (e) {}
    }
    realtimeSub = null;
  }

  async function acknowledgeLoginAlert(alertId) {
    if (!isConfigured() || !alertId) return;
    const client = await getClient();
    const session = await requireValidSession(client);
    await client
      .from('device_login_alerts')
      .update({ acknowledged_at: new Date().toISOString() })
      .eq('id', alertId)
      .eq('user_id', session.user.id);
  }

  async function getDevices() {
    if (!isConfigured()) return [];
    const client = await getClient();
    const session = await requireValidSession(client);
    const { data, error } = await client
      .from('user_devices')
      .select('*')
      .eq('user_id', session.user.id)
      .is('revoked_at', null)
      .order('is_primary', { ascending: false })
      .order('last_seen_at', { ascending: false });
    if (error) throw error;
    return data || [];
  }

  async function setPrimaryDevice(deviceId) {
    const client = await getClient();
    await requireValidSession(client);
    const { error } = await client.rpc('set_primary_device', { p_device_id: deviceId });
    if (error) throw error;
    return true;
  }

  async function revokeDevice(deviceId) {
    const client = await getClient();
    const session = await requireValidSession(client);
    const { error } = await client
      .from('user_devices')
      .update({ revoked_at: new Date().toISOString(), is_trusted: false, is_primary: false })
      .eq('user_id', session.user.id)
      .eq('device_id', deviceId);
    if (error) throw error;
    return true;
  }

  function requeueDeadLetterItems(meta) {
    if (!meta || !Array.isArray(meta.deadLetter) || !meta.deadLetter.length) return;
    if (!meta.readEvents) meta.readEvents = [];
    if (!meta.deletes) meta.deletes = [];
    for (const dl of meta.deadLetter) {
      if (!dl || !dl.bucket) continue;
      if (dl.bucket === 'profile') {
        addDirty(meta, 'profile');
      } else if (dl.bucket === 'readEvents') {
        const ev = dl.payload;
        if (ev && ev.eventId && !meta.readEvents.some((x) => x && x.eventId === ev.eventId)) {
          meta.readEvents.push(clonePlainSyncMeta(ev));
        }
      } else if (dl.bucket === 'deletes') {
        const d = dl.payload;
        if (d && d.table && d.id && !meta.deletes.some((x) => x.table === d.table && x.id === d.id)) {
          meta.deletes.push(clonePlainSyncMeta({ table: d.table, id: d.id, deletedAt: d.deletedAt || new Date().toISOString() }));
          bumpDeleteRev(meta, d.table, d.id);
        }
      } else if (Array.isArray(meta.dirty[dl.bucket]) && dl.id) {
        addDirty(meta, dl.bucket, dl.id);
        if (dl.bucket === 'topics' && Array.isArray(meta.dirty.topicBases)) {
          addDirty(meta, 'topicBases', dl.id);
        }
      }
    }
    meta.deadLetter = [];
    meta.retryCounts = {};
  }

  async function syncNow(opts) {
    if (!isConfigured()) { syncState = 'idle'; return { ok: false, reason: 'not-configured' }; }
    const metaPre = await readMeta();
    if (!metaPre.userId) { syncState = 'idle'; return { ok: false, reason: 'guest' }; }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      lastSyncError = 'Offline — saved on this device';
      syncState = 'error';
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
      return { ok: false, reason: 'offline', error: lastSyncError };
    }
    if (syncBusy) return { ok: false, reason: 'busy' };
    syncBusy = true;
    clearTimeout(syncRetryTimer); syncRetryTimer = 0;
    syncState = 'syncing';
    lastSyncError = '';
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
    try {
      if (opts && opts.retryDeadLetter) {
        syncRetryAttempt = 0;
        await mutateMeta((m) => { if (m.userId === metaPre.userId) requeueDeadLetterItems(m); });
      }
      const client = await getClient();
      if (!client) { syncState = 'idle'; return { ok: false, reason: 'not-configured' }; }
      const session = await withTimeout(requireValidSession(client), SYNC_TIMEOUT_MS, 'Session check');
      const userId = session.user.id;
      const ownerCheck = await mutateMeta((m) => {
        if (!m.userId) {
          if (m.lastSignedInUserId && m.lastSignedInUserId !== userId) return false;
          m.userId = userId;
          return true;
        }
        return m.userId === userId;
      });
      if (!ownerCheck) {
        const err = new Error('Your account changed. Please sign in again to keep your local data separate.');
        err.code = 'OWNER_MISMATCH';
        throw err;
      }
      await withTimeout(ensureUserProfile(client, session.user), SYNC_TIMEOUT_MS, 'Profile check');
      const forceAll = !!(opts && opts.forceAll);
      // Lightweight JSON metadata sync only (never blocks on binary PDF uploads)
      const remote = await pullAllRemote(client, userId);
      await applyRemoteDeltas(remote);
      await pushDirtyAndEvents(client, userId, forceAll);
      await withTimeout(refreshServerQuota(client), SYNC_TIMEOUT_MS, 'Quota check').catch(() => {});
      await withTimeout(registerCurrentDevice(client, userId), SYNC_TIMEOUT_MS, 'Device check').catch(() => {});
      await withTimeout(checkDeviceLoginAlerts(client, userId), SYNC_TIMEOUT_MS, 'Alert check').catch(() => {});
      const nowIso = new Date().toISOString();
      await mutateMeta((m) => {
        if (m.userId === userId) m.lastPullAt = nowIso;
      });
      lastSyncAt = Date.now();
      syncRetryAttempt = 0;
      syncState = 'synced';
      if (!opts || opts.autoUpload !== false) {
        autoUploadPending().catch(() => {});
      }
      return { ok: true, at: lastSyncAt };
    } catch (e) {
      lastSyncError = friendlyError(e, 'Could not sync right now. Changes are saved on this device.');
      syncState = 'error';
      if ((!e || e.code !== 'OWNER_MISMATCH') && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        if (syncRetryAttempt < MAX_SYNC_RETRIES) {
          const delayMs = 1500 * Math.pow(2, syncRetryAttempt);
          syncRetryAttempt++;
          syncRetryTimer = setTimeout(() => { syncNow({ autoUpload: false }).catch(() => {}); }, delayMs);
        }
      }
      return { ok: false, reason: 'error', error: lastSyncError };
    } finally {
      syncBusy = false;
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
    }
  }

  // ---- Google Drive & Native OAuth PKCE Helpers (Android Custom Tabs + Desktop Loopback) ----
  function toBase64Url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function createPkcePair() {
    const verifierBytes = new Uint8Array(32);
    crypto.getRandomValues(verifierBytes);
    const codeVerifier = toBase64Url(verifierBytes);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
    const codeChallenge = toBase64Url(new Uint8Array(digest));
    const stateBytes = new Uint8Array(24);
    crypto.getRandomValues(stateBytes);
    const state = toBase64Url(stateBytes);
    return { codeVerifier, codeChallenge, state };
  }

  function androidRedirectUriForClientId(clientId) {
    const prefix = String(clientId || '').trim().replace(/\.apps\.googleusercontent\.com$/i, '');
    return `com.googleusercontent.apps.${prefix}:/oauth2redirect`;
  }

  function savePendingPkce(rec) {
    try { localStorage.setItem(GOOGLE_PKCE_KEY, JSON.stringify(rec)); } catch (e) {}
  }

  function loadPendingPkce() {
    try {
      const raw = localStorage.getItem(GOOGLE_PKCE_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (!o || !o.codeVerifier || !o.state) return null;
      if (o.createdAt && Date.now() - o.createdAt > 15 * 60 * 1000) return null;
      return o;
    } catch (e) {
      return null;
    }
  }

  function clearPendingPkce() {
    try { localStorage.removeItem(GOOGLE_PKCE_KEY); } catch (e) {}
  }

  async function uploadToGoogleDrive(rec, bytes, signal) {
    const token = await getValidDriveToken();
    if (!token) throw new Error('Connect Google Drive in Settings to upload to your Drive.');
    const folderId = await ensureGoogleDriveFolder(token);
    const metaPart = JSON.stringify({
      name: rec.name,
      parents: [folderId],
      appProperties: { ctcFileId: rec.id }
    });
    const boundary = 'ctc_drive_' + makeId();
    const head = new TextEncoder().encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaPart}\r\n--${boundary}\r\nContent-Type: ${rec.type || 'application/octet-stream'}\r\n\r\n`
    );
    const tail = new TextEncoder().encode(`\r\n--${boundary}--`);
    const body = new Uint8Array(head.length + bytes.byteLength + tail.length);
    body.set(head, 0);
    body.set(bytes, head.length);
    body.set(tail, head.length + bytes.byteLength);

    const res = await fetchWithTimeout('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/related; boundary=${boundary}`
      },
      body,
      signal
    }, 45000);
    if (res.status === 401) {
      clearDriveToken();
      throw new Error('Google Drive permission expired. Reconnect Google Drive in Settings.');
    }
    if (!res.ok) throw new Error(`Google Drive upload failed (${res.status}).`);
    const data = await res.json();
    return data.id;
  }

  async function ensureGoogleDriveFolder(token) {
    const q = encodeURIComponent("name = 'Cover to Cover Library' and mimeType = 'application/vnd.google-apps.folder' and trashed = false");
    const searchRes = await fetchWithTimeout(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&spaces=drive`, {
      headers: { Authorization: `Bearer ${token}` }
    }, SYNC_TIMEOUT_MS);
    if (searchRes.status === 401) {
      clearDriveToken();
      throw new Error('Google Drive permission expired. Reconnect Google Drive in Settings.');
    }
    if (!searchRes.ok) throw new Error('Could not access Google Drive.');
    const found = await searchRes.json();
    if (found && Array.isArray(found.files) && found.files.length) return found.files[0].id;

    const createRes = await fetchWithTimeout('https://www.googleapis.com/drive/v3/files', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Cover to Cover Library', mimeType: 'application/vnd.google-apps.folder' })
    }, SYNC_TIMEOUT_MS);
    if (!createRes.ok) throw new Error('Could not create folder in Google Drive.');
    const created = await createRes.json();
    return created.id;
  }

  async function downloadFromGoogleDrive(driveFileId, totalHint, onProgress) {
    const token = await getValidDriveToken();
    if (!token) throw new Error('Reconnect Google Drive in Settings to download this Drive file.');
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let stallTid = ctrl ? setTimeout(() => ctrl.abort(), 15000) : 0;
    const resetStall = () => {
      if (!ctrl) return;
      if (stallTid) clearTimeout(stallTid);
      stallTid = setTimeout(() => ctrl.abort(), 15000);
    };
    try {
      const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: ctrl ? ctrl.signal : undefined
      });
      if (res.status === 401) {
        clearDriveToken();
        throw new Error('Google Drive permission expired. Reconnect Google Drive in Settings.');
      }
      if (!res.ok) throw new Error('Could not download file from Google Drive.');
      const total = Number(res.headers.get('Content-Length')) || Number(totalHint) || 0;
      if (!res.body || typeof res.body.getReader !== 'function') {
        const b = await res.blob();
        if (onProgress) onProgress({ loaded: b.size, total: total || b.size, pct: 100 });
        return b;
      }
      const reader = res.body.getReader();
      const chunks = [];
      let loaded = 0;
      while (true) {
        resetStall();
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          chunks.push(value);
          loaded += value.byteLength;
          const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 50;
          if (onProgress) onProgress({ loaded, total, pct });
        }
      }
      if (onProgress) onProgress({ loaded, total: total || loaded, pct: 100 });
      return new Blob(chunks, { type: res.headers.get('Content-Type') || 'application/octet-stream' });
    } finally {
      if (stallTid) clearTimeout(stallTid);
    }
  }

  const uploadControllers = new Map(); // fileId -> { abort: AbortController, mode: 'pause' | 'cancel' }
  const uploadInFlight = new Map(); // fileId -> Promise (prevents duplicate concurrent uploads)

  function makeOwnerMismatchError() {
    const err = new Error('Your account changed. Please sign in again to keep your local data separate.');
    err.code = 'OWNER_MISMATCH';
    return err;
  }

  function uploadAbortError(ctrl, offset, totalSize) {
    const paused = !!(ctrl && ctrl.mode === 'pause');
    const pct = Math.min(99, Math.round(((Number(offset) || 0) / Math.max(1, Number(totalSize) || 1)) * 100));
    const err = new Error(paused ? `Upload paused at ${pct}%` : 'Upload cancelled');
    err.name = paused ? 'PauseError' : 'AbortError';
    return err;
  }

  function pauseUpload(fileId) {
    const ctrl = uploadControllers.get(fileId);
    if (!ctrl) return false;
    ctrl.mode = 'pause';
    try { ctrl.abort.abort(); } catch (_) {}
    return true;
  }

  async function cancelUpload(fileId) {
    const preMeta = await readMeta();
    const prePending = preMeta.pendingUploads && preMeta.pendingUploads[fileId];
    const ownerId = preMeta.userId || null;
    const ctrl = uploadControllers.get(fileId);
    if (ctrl) {
      ctrl.mode = 'cancel';
      try { ctrl.abort.abort(); } catch (_) {}
    }
    const inflight = uploadInFlight.get(fileId);
    if (inflight) {
      try { await inflight; } catch (_) {}
    }
    const meta = await readMeta();
    const pu = (meta.pendingUploads && meta.pendingUploads[fileId]) || prePending;
    const cf = meta.cloudFiles && meta.cloudFiles[fileId];
    const finalized = !!(cf && (cf.storagePath || cf.driveFileId));
    if (pu && pu.tusUrl && !finalized) {
      try {
        const cfg = getConfig();
        const client = await getClient();
        const sess = client && client.auth ? await client.auth.getSession() : null;
        const tok = sess && sess.data && sess.data.session && sess.data.session.access_token;
        if (tok) {
          await fetch(pu.tusUrl, {
            method: 'DELETE',
            headers: { 'Tus-Resumable': '1.0.0', Authorization: `Bearer ${tok}`, apikey: cfg.anonKey }
          }).catch(() => {});
        }
      } catch (_) {}
    }
    if (!finalized) {
      await mutateMeta((m) => {
        if (ownerId && m.userId && m.userId !== ownerId) return;
        if (m.pendingUploads) delete m.pendingUploads[fileId];
      });
    }
    activeTransfers.delete(fileId);
    if (uploadControllers.get(fileId) === ctrl) uploadControllers.delete(fileId);
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
    return true;
  }

  async function resumeUpload(fileId) {
    return uploadDocument(fileId);
  }

  async function readErrorBody(res) {
    try {
      const txt = await res.text();
      if (!txt) return '';
      try {
        const j = JSON.parse(txt);
        return String(j.message || j.error || j.msg || txt).slice(0, 240);
      } catch (_) {
        return txt.slice(0, 240);
      }
    } catch (_) {
      return '';
    }
  }

  async function uploadViaTus(cfg, sessionToken, storagePath, fileOrBytes, totalSize, mimeType, fileId, hash, userId, ctrl) {
    const endpoint = `${cfg.url}/storage/v1/upload/resumable`;
    const isBlobLike = fileOrBytes && typeof fileOrBytes.slice === 'function' && !(fileOrBytes instanceof Uint8Array);
    const encB64 = (s) => {
      const u = new TextEncoder().encode(String(s || ''));
      let bin = '';
      u.forEach((b) => { bin += String.fromCharCode(b); });
      return btoa(bin);
    };
    let offset = 0;
    const startMeta = await readMeta();
    if (startMeta.userId !== userId) throw makeOwnerMismatchError();
    const prev = startMeta.pendingUploads && startMeta.pendingUploads[fileId];
    const canResume = !!(prev && prev.tusUrl
      && (prev.sha256 === hash || !prev.sha256 || !hash)
      && (!prev.storagePath || prev.storagePath === storagePath)
      && (!prev.userId || prev.userId === userId));
    let tusUrl = canResume ? String(prev.tusUrl) : '';
    offset = canResume ? Math.max(0, Math.min(totalSize, Number(prev.offset) || 0)) : 0;

    const persistPending = async (nextOffset) => {
      const applied = await mutateMeta((m) => {
        if (m.userId !== userId) return false;
        if (!m.pendingUploads) m.pendingUploads = {};
        m.pendingUploads[fileId] = {
          tusUrl,
          offset: nextOffset,
          storagePath,
          sizeBytes: totalSize,
          sha256: hash || '',
          provider: 'supabase',
          userId,
          updatedAt: Date.now()
        };
        return true;
      });
      if (!applied) throw makeOwnerMismatchError();
    };

    const tusFetch = async (url, opts) => {
      if (ctrl && ctrl.abort && ctrl.abort.signal.aborted) throw uploadAbortError(ctrl, offset, totalSize);
      try {
        return await fetch(url, { ...(opts || {}), signal: ctrl && ctrl.abort ? ctrl.abort.signal : undefined });
      } catch (e) {
        if (ctrl && ctrl.abort && ctrl.abort.signal.aborted) throw uploadAbortError(ctrl, offset, totalSize);
        throw e;
      }
    };

    if (tusUrl) {
      let headRes = null;
      try {
        headRes = await tusFetch(tusUrl, {
          method: 'HEAD',
          headers: {
            'Tus-Resumable': '1.0.0',
            Authorization: `Bearer ${sessionToken}`,
            apikey: cfg.anonKey
          }
        });
      } catch (e) {
        if (e && (e.name === 'PauseError' || e.name === 'AbortError')) throw e;
        // Transient network failure while checking resumable offset: keep pending state intact.
        throw e;
      }
      if (headRes && headRes.ok) {
        const serverOffset = parseInt(headRes.headers.get('Upload-Offset') || '0', 10);
        if (Number.isFinite(serverOffset) && serverOffset >= 0 && serverOffset <= totalSize) {
          offset = serverOffset;
        } else {
          tusUrl = '';
          offset = 0;
        }
      } else if (headRes && (headRes.status === 404 || headRes.status === 410)) {
        tusUrl = '';
        offset = 0;
      } else if (headRes) {
        throw new Error(`Upload could not resume (HTTP ${headRes.status}).`);
      }
    }

    if (!tusUrl) {
      const md = [
        `bucketName ${encB64(STORAGE_BUCKET)}`,
        `objectName ${encB64(storagePath)}`,
        `contentType ${encB64(mimeType || 'application/octet-stream')}`,
        `cacheControl ${encB64('3600')}`
      ].join(',');
      const createRes = await tusFetch(endpoint, {
        method: 'POST',
        headers: {
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(totalSize),
          'Upload-Metadata': md,
          'x-upsert': 'true',
          Authorization: `Bearer ${sessionToken}`,
          apikey: cfg.anonKey
        }
      });
      if (createRes.status === 404 || createRes.status === 405 || createRes.status === 501) {
        return { unsupported: true };
      }
      if (createRes.status === 413) {
        const detail = await readErrorBody(createRes);
        throw new Error(`Server rejected file size (HTTP 413): ${detail || 'Supabase Storage bucket/plan limit reached (50 MB on Free plan; Pro+ required for up to 1 GB).'}`);
      }
      if (!createRes.ok) {
        const detail = await readErrorBody(createRes);
        throw new Error(`Upload could not start (HTTP ${createRes.status})${detail ? ': ' + detail : ''}`);
      }
      const loc = createRes.headers.get('Location') || '';
      tusUrl = loc.startsWith('http') ? loc : new URL(loc, endpoint).toString();
      offset = 0;
      await persistPending(0);
    }

    while (offset < totalSize) {
      if (ctrl && ctrl.abort && ctrl.abort.signal.aborted) {
        throw uploadAbortError(ctrl, offset, totalSize);
      }
      const end = Math.min(totalSize, offset + TUS_CHUNK_BYTES);
      // Stream-read ONLY one 2 MB chunk into memory at a time!
      let chunk;
      if (isBlobLike) {
        chunk = new Uint8Array(await fileOrBytes.slice(offset, end).arrayBuffer());
      } else {
        chunk = fileOrBytes.subarray(offset, end);
      }

      let patchRes = null;
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          patchRes = await tusFetch(tusUrl, {
            method: 'PATCH',
            headers: {
              'Tus-Resumable': '1.0.0',
              'Upload-Offset': String(offset),
              'Content-Type': 'application/offset+octet-stream',
              Authorization: `Bearer ${sessionToken}`,
              apikey: cfg.anonKey
            },
            body: chunk
          });
          if (patchRes.ok || patchRes.status === 413 || patchRes.status === 409) break;
          lastErr = new Error(`HTTP ${patchRes.status}`);
        } catch (netErr) {
          if (netErr && (netErr.name === 'PauseError' || netErr.name === 'AbortError')) throw netErr;
          lastErr = netErr;
        }
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
          if (ctrl && ctrl.abort && ctrl.abort.signal.aborted) {
            throw uploadAbortError(ctrl, offset, totalSize);
          }
        }
      }
      if (!patchRes || !patchRes.ok) {
        if (patchRes && patchRes.status === 413) {
          const detail = await readErrorBody(patchRes);
          throw new Error(`Server file-size limit exceeded (HTTP 413): ${detail || 'The configured cloud bucket rejects files this large; a higher Supabase plan/bucket limit is required.'}`);
        }
        const pctNow = Math.round((offset / Math.max(1, totalSize)) * 100);
        throw new Error(`Upload interrupted at ${pctNow}%${lastErr ? ' (' + (lastErr.message || 'network error') + ')' : ''}`);
      }
      const nextOffset = parseInt(patchRes.headers.get('Upload-Offset') || String(end), 10);
      offset = Number.isFinite(nextOffset) && nextOffset > offset ? Math.min(totalSize, nextOffset) : end;
      // Persist offset IMMEDIATELY AFTER each chunk succeeds, merging into the latest metadata.
      await persistPending(offset);
      const pct = Math.min(100, Math.round((offset / Math.max(1, totalSize)) * 100));
      activeTransfers.set(fileId, { kind: 'upload', pct, loaded: offset, total: totalSize, status: 'running', error: '' });
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
    }
    return { ok: true };
  }

  async function uploadDocument(fileId) {
    if (uploadInFlight.has(fileId)) return uploadInFlight.get(fileId);
    let p;
    p = uploadDocumentInner(fileId).finally(() => {
      if (uploadInFlight.get(fileId) === p) uploadInFlight.delete(fileId);
    });
    uploadInFlight.set(fileId, p);
    return p;
  }

  async function uploadDocumentInner(fileId) {
    if (!isConfigured()) throw new Error('Cloud sync is not configured.');
    const metaPre = await readMeta();
    if (!metaPre.userId) throw new Error('Sign in to upload documents.');
    const ownerUserId = metaPre.userId;
    const S = bridge.getState();
    const rec = S.files.find((f) => f.id === fileId);
    if (!rec) throw new Error('File not found.');
    if (rec.source === 'cloud') throw new Error('Download this file to your device first.');
    const cfg = getConfig();
    let provider = metaPre.storageProvider || 'supabase';

    if (provider === 'supabase' && (rec.size || 0) > cfg.maxFileBytes) {
      const limMb = Math.round(cfg.maxFileBytes / (1024 * 1024));
      throw new Error(`This file exceeds the current Supabase cloud limit (${limMb} MB). Keep it saved on this device, connect Google Drive, or raise the Supabase plan/bucket limit (up to 1 GB on Pro+).`);
    }

    const client = await getClient();
    const session = await requireValidSession(client);
    const userId = session.user.id;
    if (userId !== ownerUserId) throw makeOwnerMismatchError();
    try { await ensureUserProfile(client, session.user); } catch (e) {}

    if (provider === 'supabase') {
      try { await refreshServerQuota(client); } catch (e) {}
    }
    const metaChecked = await readMeta();
    if (metaChecked.userId !== userId) throw makeOwnerMismatchError();
    provider = metaChecked.storageProvider || provider;
    if (provider === 'supabase' && (rec.size || 0) > cfg.maxFileBytes) {
      const limMb = Math.round(cfg.maxFileBytes / (1024 * 1024));
      throw new Error(`This file exceeds the current Supabase cloud limit (${limMb} MB). Keep it saved on this device, connect Google Drive, or raise the Supabase plan/bucket limit (up to 1 GB on Pro+).`);
    }
    if (provider === 'supabase') {
      const ownedPre = getOwnedCloudFiles(metaChecked);
      const prevCf = ownedPre[rec.id];
      const usage = getCloudUsage(metaChecked);
      if ((!prevCf || !prevCf.storagePath) && !rec.cloudPath && usage.usedBytes + (rec.size || 0) > usage.quotaBytes) {
        throw new Error('You have reached the 1 GB free cloud storage quota. Remove older cloud copies to upload new files, connect Google Drive, or keep new files saved on this device. Raising the cloud quota requires a paid Supabase plan.');
      }
    }

    const file = await bridge.readFileForSync(rec);
    if (!file) throw new Error('Could not read this file from this device.');
    const totalSize = Number(file.size || rec.size || 0);
    if (provider === 'supabase' && totalSize > cfg.maxFileBytes) {
      const limMb = Math.round(cfg.maxFileBytes / (1024 * 1024));
      throw new Error(`This file exceeds the current Supabase cloud limit (${limMb} MB). Files above that limit stay safely on this device.`);
    }

    const ctrl = { abort: new AbortController(), mode: 'cancel' };
    uploadControllers.set(fileId, ctrl);
    activeTransfers.set(fileId, { kind: 'upload', pct: 2, loaded: 0, total: totalSize, status: 'hashing', error: '' });
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();

    // Streaming SHA-256 (bounded ~2 MB RAM even for 1 GB files!)
    let hash = String(rec.sha256 || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/i.test(hash)) {
      if (typeof global !== 'undefined' && global.CtcFileIdentity && typeof global.CtcFileIdentity.streamSha256 === 'function') {
        hash = await global.CtcFileIdentity.streamSha256(file, {
          chunkBytes: TUS_CHUNK_BYTES,
          signal: ctrl.abort.signal,
          onProgress: (done, tot) => {
            const hp = Math.round((done / Math.max(1, tot)) * 10);
            activeTransfers.set(fileId, { kind: 'upload', pct: hp, loaded: 0, total: tot, status: 'hashing', error: '' });
          }
        });
      } else {
        if (ctrl.abort.signal.aborted) throw uploadAbortError(ctrl, 0, totalSize);
        const bytesSmall = new Uint8Array(await file.arrayBuffer());
        if (ctrl.abort.signal.aborted) throw uploadAbortError(ctrl, 0, totalSize);
        hash = await sha256Hex(bytesSmall);
      }
      if (ctrl.abort.signal.aborted) throw uploadAbortError(ctrl, 0, totalSize);
      if (hash) rec.sha256 = hash;
    }

    // Deduplicate against an existing cloud copy (works even when sha256 was missing or with Google Drive)
    const metaNow = await readMeta();
    if (metaNow.userId !== userId) throw makeOwnerMismatchError();
    const ownedNow = getOwnedCloudFiles(metaNow);
    let existing = ownedNow[rec.id] || null;
    if (!existing && (rec.cloudPath || rec.driveFileId)) {
      const recProv = rec.driveFileId ? 'google_drive' : 'supabase';
      existing = {
        storagePath: recProv === 'supabase' ? (rec.cloudPath || '') : '',
        driveFileId: recProv === 'google_drive' ? (rec.driveFileId || '') : '',
        storageProvider: recProv,
        sizeBytes: totalSize,
        sha256: hash || rec.sha256 || '',
        syncedAt: Date.now(),
        ownerId: userId
      };
    }
    const existingMatchesProvider = !!(existing && (
      (provider === 'supabase' && existing.storagePath) ||
      (provider === 'google_drive' && existing.driveFileId)
    ));
    const hashConflict = !!(existingMatchesProvider && existing.sha256 && hash && String(existing.sha256).toLowerCase() !== hash);
    if (existingMatchesProvider && !hashConflict) {
      const normalized = {
        storagePath: existing.storagePath || '',
        driveFileId: existing.driveFileId || '',
        storageProvider: provider,
        sizeBytes: Number(existing.sizeBytes) || totalSize,
        sha256: existing.sha256 || hash || '',
        syncedAt: existing.syncedAt || Date.now(),
        ownerId: existing.ownerId || userId
      };
      if (provider === 'google_drive') rec.driveFileId = normalized.driveFileId;
      else rec.cloudPath = normalized.storagePath;
      const applied = await mutateMeta((m) => {
        if (m.userId !== userId) return false;
        if (!m.cloudFiles) m.cloudFiles = {};
        m.cloudFiles[rec.id] = normalized;
        m.cloudOwnerId = userId;
        if (m.pendingUploads) delete m.pendingUploads[rec.id];
        addDirty(m, 'files', rec.id);
        return true;
      });
      if (!applied) throw makeOwnerMismatchError();
      uploadControllers.delete(fileId);
      activeTransfers.delete(fileId);
      if (bridge.onSyncedStateChange) bridge.onSyncedStateChange();
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
      return normalized;
    }

    activeTransfers.set(fileId, { kind: 'upload', pct: 5, loaded: 0, total: totalSize, status: 'running', error: '' });
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();

    let uploadCompleted = false;
    let finalCf = null;
    try {
      if (provider === 'google_drive') {
        if (ctrl.abort.signal.aborted) throw uploadAbortError(ctrl, 0, totalSize);
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (ctrl.abort.signal.aborted) throw uploadAbortError(ctrl, 0, totalSize);
        const driveId = await uploadToGoogleDrive(rec, bytes, ctrl.abort.signal);
        if (!driveId) throw new Error('Google Drive did not return a file ID.');
        finalCf = {
          storagePath: '',
          driveFileId: driveId,
          storageProvider: 'google_drive',
          sizeBytes: totalSize,
          sha256: hash || '',
          syncedAt: Date.now(),
          ownerId: userId
        };
        const applied = await mutateMeta((m) => {
          if (m.userId !== userId) return false;
          if (m.pendingUploads) delete m.pendingUploads[rec.id];
          if (!m.cloudFiles) m.cloudFiles = {};
          m.cloudFiles[rec.id] = finalCf;
          m.cloudOwnerId = userId;
          addDirty(m, 'files', rec.id);
          return true;
        });
        if (!applied) throw makeOwnerMismatchError();
        rec.driveFileId = driveId;
      } else {
        const ownedPre = getOwnedCloudFiles(metaNow);
        const prevCf = ownedPre[rec.id];
        const safeName = String(rec.name || 'document').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80);
        const storagePath = (prevCf && prevCf.storagePath) || `${userId}/${rec.id}/${hash ? hash.slice(0, 12) + '-' : ''}${safeName}`;
        let usedFallback = true;
        if (totalSize > TUS_CHUNK_BYTES && session.access_token) {
          const tusRes = await uploadViaTus(cfg, session.access_token, storagePath, file, totalSize, rec.type, fileId, hash, userId, ctrl);
          if (tusRes && tusRes.ok) usedFallback = false;
        }
        if (usedFallback) {
          if (ctrl.abort.signal.aborted) throw uploadAbortError(ctrl, 0, totalSize);
          const bytes = totalSize <= 16 * 1024 * 1024 ? new Uint8Array(await file.arrayBuffer()) : file;
          const { error: upErr } = await client.storage.from(STORAGE_BUCKET).upload(storagePath, bytes, {
            contentType: rec.type || 'application/octet-stream',
            upsert: true
          });
          if (upErr) throw upErr;
          activeTransfers.set(fileId, { kind: 'upload', pct: 100, loaded: totalSize, total: totalSize, status: 'running', error: '' });
        }
        finalCf = {
          storagePath,
          driveFileId: '',
          storageProvider: 'supabase',
          sizeBytes: totalSize,
          sha256: hash || '',
          syncedAt: Date.now(),
          ownerId: userId
        };
        const applied = await mutateMeta((m) => {
          if (m.userId !== userId) return false;
          if (m.pendingUploads) delete m.pendingUploads[rec.id];
          if (!m.cloudFiles) m.cloudFiles = {};
          m.cloudFiles[rec.id] = finalCf;
          m.cloudOwnerId = userId;
          addDirty(m, 'files', rec.id);
          return true;
        });
        if (!applied) throw makeOwnerMismatchError();
        rec.cloudPath = storagePath;
      }

      uploadCompleted = true;
      if (hash) rec.sha256 = hash;
      uploadControllers.delete(fileId);
      activeTransfers.delete(fileId);
      if (bridge.onSyncedStateChange) bridge.onSyncedStateChange();
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();

      try {
        await pushDirtyAndEvents(client, userId, false);
        await refreshServerQuota(client);
      } catch (metaErr) {
        // Upload already finalized to cloudFiles; metadata sync will retry automatically
      }
      return finalCf;
    } catch (e) {
      if (uploadControllers.get(fileId) === ctrl) uploadControllers.delete(fileId);
      if (uploadCompleted) {
        activeTransfers.delete(fileId);
        if (bridge && bridge.onStatusChange) bridge.onStatusChange();
        return finalCf;
      }
      const latestMeta = await readMeta();
      if (latestMeta.userId !== userId) {
        activeTransfers.delete(fileId);
        if (bridge && bridge.onStatusChange) bridge.onStatusChange();
        throw e;
      }
      const aborted = !!(ctrl.abort && ctrl.abort.signal.aborted);
      const pausedNow = (e && e.name === 'PauseError') || (aborted && ctrl.mode === 'pause');
      const cancelledNow = (e && e.name === 'AbortError' && ctrl.mode === 'cancel') || (aborted && ctrl.mode === 'cancel');
      if (cancelledNow) {
        await mutateMeta((m) => {
          if (m.userId === userId && m.pendingUploads) delete m.pendingUploads[rec.id];
        });
        activeTransfers.delete(fileId);
        if (bridge && bridge.onStatusChange) bridge.onStatusChange();
        throw new Error('Upload cancelled.');
      }
      const curTr = activeTransfers.get(fileId) || { pct: 0, loaded: 0, total: totalSize };
      const persisted = latestMeta.pendingUploads && latestMeta.pendingUploads[rec.id]
        ? (Number(latestMeta.pendingUploads[rec.id].offset) || 0)
        : 0;
      const rawLoaded = Math.max(Number(curTr.loaded) || 0, persisted);
      const safeOffset = Math.max(0, Math.min(totalSize, rawLoaded));
      const msg = pausedNow
        ? ((e && e.message && /paused/i.test(e.message)) ? e.message : `Upload paused at ${Math.round((safeOffset / Math.max(1, totalSize)) * 100)}%`)
        : friendlyError(e, 'Upload failed');
      await mutateMeta((m) => {
        if (m.userId !== userId) return;
        if (!m.pendingUploads) m.pendingUploads = {};
        const prevPu = m.pendingUploads[rec.id] || {};
        m.pendingUploads[rec.id] = {
          ...prevPu,
          offset: safeOffset,
          sizeBytes: totalSize,
          sha256: hash || prevPu.sha256 || '',
          provider,
          userId,
          error: pausedNow ? '' : msg,
          updatedAt: Date.now()
        };
      });
      activeTransfers.set(fileId, {
        kind: 'upload',
        pct: curTr.pct || Math.round((safeOffset / Math.max(1, totalSize)) * 100),
        loaded: safeOffset,
        total: totalSize,
        status: pausedNow ? 'paused' : 'error',
        error: pausedNow ? '' : msg
      });
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
      throw new Error(msg);
    } finally {
      if (uploadControllers.get(fileId) === ctrl) uploadControllers.delete(fileId);
    }
  }

  async function autoUploadPending() {
    if (!isConfigured() || uploadQueueBusy || !bridge) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const initial = await readMeta();
    if (!initial.userId) return;
    const ownerId = initial.userId;
    uploadQueueBusy = true;
    try {
      const attempted = new Set();
      while (true) {
        const meta = await readMeta();
        if (meta.userId !== ownerId) return;
        const provider = meta.storageProvider || 'supabase';
        if (provider === 'google_drive' && !hasGoogleDriveToken()) return;
        const S = bridge.getState();
        const ownedCloud = getOwnedCloudFiles(meta);
        const pending = meta.pendingUploads || {};
        const cfg = getConfig();
        const candidates = (S.files || []).filter((f) => {
          if (!f || !f.id || attempted.has(f.id) || f.source === 'cloud') return false;
          const hasPending = !!pending[f.id];
          if ((f.source === 'saf' || f.source === 'filehandle' || f.source === 'folderpath' || f.source === 'electron') && !hasPending) return false;
          const cf = ownedCloud[f.id];
          if (cf && (cf.storagePath || cf.driveFileId)) return false;
          if (provider === 'supabase' && (f.size || 0) > cfg.maxFileBytes) return false;
          if (uploadInFlight.has(f.id)) return false;
          const tr = activeTransfers.get(f.id);
          if (tr && tr.status === 'running') return false;
          return true;
        });
        if (!candidates.length) break;
        const rec = candidates[0];
        const usage = getCloudUsage(meta);
        const hasExistingCloudRef = !!rec.cloudPath || !!(ownedCloud[rec.id] && (ownedCloud[rec.id].storagePath || ownedCloud[rec.id].driveFileId));
        if (provider === 'supabase' && !hasExistingCloudRef && usage.usedBytes + (rec.size || 0) > usage.quotaBytes) break;
        attempted.add(rec.id);
        try {
          await uploadDocument(rec.id);
        } catch (e) {
          const m = String((e && e.message) || '');
          if ((e && e.code === 'OWNER_MISMATCH') || /session|sign in|quota|cloud storage limit|1 GB|limit reached|paused|cancelled/i.test(m)) break;
        }
      }
    } finally {
      uploadQueueBusy = false;
    }
  }

  async function downloadDocument(fileId, onProgress) {
    if (!isConfigured()) throw new Error('Cloud sync is not configured.');
    const meta = await readMeta();
    const S = bridge.getState();
    const rec = S.files.find((f) => f.id === fileId);
    const ownedCf = getOwnedCloudFiles(meta)[fileId];
    const cf = ownedCf || (rec && !meta.cloudOwnerId && (rec.driveFileId || rec.cloudPath) ? { driveFileId: rec.driveFileId || '', storagePath: rec.cloudPath || '', storageProvider: rec.driveFileId ? 'google_drive' : 'supabase' } : null);
    if (!rec || !cf || (!cf.storagePath && !cf.driveFileId)) {
      throw new Error('This file is only saved locally on the device where it was added.');
    }
    const isDriveFile = cf.storageProvider === 'google_drive' && cf.driveFileId;
    if (!meta.userId && !isDriveFile) throw new Error('Sign in to download cloud documents.');
    const client = !isDriveFile ? await getClient() : null;
    if (!isDriveFile) await requireValidSession(client);
    activeTransfers.set(fileId, { kind: 'download', pct: 8, loaded: 0, total: rec.size || 0, status: 'running', error: '' });
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
    try {
      let blob;
      if (isDriveFile) {
        blob = await downloadFromGoogleDrive(cf.driveFileId, rec.size || 0, (prog) => {
          activeTransfers.set(fileId, { kind: 'download', pct: prog.pct, loaded: prog.loaded, total: prog.total || rec.size || 0, status: 'running', error: '' });
          if (typeof onProgress === 'function') onProgress(prog);
        });
      } else {
        if (typeof onProgress === 'function') onProgress({ loaded: 0, total: rec.size || 0, pct: 35 });
        const { data, error } = await withTimeout(client.storage.from(STORAGE_BUCKET).download(cf.storagePath), 45000, 'Cloud download');
        if (error || !data) throw (error || new Error('Could not download cloud document.'));
        blob = data;
        if (typeof onProgress === 'function') onProgress({ loaded: blob.size, total: blob.size, pct: 100 });
      }
      const file = new File([blob], rec.name, { type: rec.type || blob.type || '', lastModified: rec.lastModified || Date.now() });
      await bridge.saveLocalBlob(rec.id, file);
      if (rec.source === 'cloud' || rec.source === 'filehandle' || rec.source === 'folderpath') rec.source = 'copy';
      activeTransfers.delete(fileId);
      if (bridge.onSyncedStateChange) bridge.onSyncedStateChange();
      if (bridge.onStatusChange) bridge.onStatusChange();
      return file;
    } catch (e) {
      const msg = friendlyError(e, 'Download failed');
      activeTransfers.set(fileId, { kind: 'download', pct: 0, loaded: 0, total: rec.size || 0, status: 'failed', error: msg });
      if (bridge.onStatusChange) bridge.onStatusChange();
      throw new Error(msg);
    }
  }

  async function removeCloudCopy(fileId) {
    if (!isConfigured()) return;
    const pre = await readMeta();
    if (!pre.userId) return;
    const ownerId = pre.userId;
    const cf = getOwnedCloudFiles(pre)[fileId];
    if (!cf) return;
    const client = await getClient();
    const session = await requireValidSession(client);
    if (session.user.id !== ownerId) throw makeOwnerMismatchError();
    if (cf.storagePath) {
      const { error } = await client.storage.from(STORAGE_BUCKET).remove([cf.storagePath]);
      if (error) throw error;
    }
    const applied = await mutateMeta((m) => {
      if (m.userId !== ownerId) return false;
      if (m.cloudFiles) delete m.cloudFiles[fileId];
      addDirty(m, 'files', fileId);
      return true;
    });
    if (!applied) throw makeOwnerMismatchError();
    const S = bridge && bridge.getState ? bridge.getState() : null;
    const rec = S && (S.files || []).find((f) => f && f.id === fileId);
    if (rec) {
      const after = await readMeta();
      if (!(after.cloudFiles && after.cloudFiles[fileId]) && !(after.pendingUploads && after.pendingUploads[fileId])) {
        delete rec.cloudPath;
        delete rec.driveFileId;
      }
    }
    await pushDirtyAndEvents(client, ownerId, false);
    await refreshServerQuota(client);
    if (bridge && bridge.onSyncedStateChange) bridge.onSyncedStateChange();
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
  }

  async function finishAuthenticatedSession(sessionUser, provider, promptMigrationChoice) {
    const client = await getClient();
    const meta0 = await readMeta();
    const prevOwner = meta0.lastSignedInUserId || meta0.userId;
    const switchingAccounts = !!(prevOwner && prevOwner !== sessionUser.id);
    const displayName = extractDisplayName(sessionUser);
    const avatarUrl = extractAvatarUrl(sessionUser);
    const authProvider = provider || (sessionUser.app_metadata && sessionUser.app_metadata.provider) || 'email';

    await ensureUserProfile(client, sessionUser);
    const remote = await pullAllRemote(client, sessionUser.id);
    const hasCloudData = (remote.units && remote.units.some((u) => !u.deleted_at)) ||
      (remote.topics && remote.topics.some((t) => !t.deleted_at)) ||
      (remote.files && remote.files.some((f) => !f.deleted_at));

    const S = bridge.getState();
    const hasRealLocalData = !S.sample || (S.files && S.files.length > 0) || (S.reminders && S.reminders.length > 0);
    let mergeMode = null;
    let rekeyOldData = false;

    if (switchingAccounts) {
      if (hasRealLocalData && bridge.promptAccountSwitch) {
        const sw = await bridge.promptAccountSwitch({ email: meta0.userEmail || sessionUser.email || '' });
        if (sw === 'cancel') {
          await signOut();
          return { ok: false, cancelled: true };
        }
        if (sw === 'copy' || sw === 'keep-separate') {
          rekeyOldData = true;
          mergeMode = 'merge';
        } else {
          mergeMode = 'replace';
        }
      } else {
        mergeMode = 'replace';
      }
    } else if (hasCloudData && hasRealLocalData && typeof promptMigrationChoice === 'function') {
      const choice = await promptMigrationChoice({
        remoteUnits: (remote.units || []).filter((u) => !u.deleted_at).length,
        remoteTopics: (remote.topics || []).filter((t) => !t.deleted_at).length,
        remoteFiles: (remote.files || []).filter((f) => !f.deleted_at).length
      });
      if (choice === 'cancel') {
        await signOut();
        return { ok: false, cancelled: true };
      }
      mergeMode = choice === 'replace' ? 'replace' : 'merge';
    } else if (hasCloudData) {
      // Fresh device still showing sample units -> replace sample data cleanly with cloud account data
      mergeMode = 'replace';
    }

    await mutateMeta((m) => {
      if (switchingAccounts) resetAccountDerivedMeta(m);
      m.userId = sessionUser.id;
      m.lastSignedInUserId = sessionUser.id;
      m.userEmail = sessionUser.email || '';
      m.lastSignedInEmail = m.userEmail;
      m.userName = switchingAccounts ? (displayName || '') : (displayName || m.userName || '');
      m.avatarUrl = avatarUrl || '';
      m.provider = authProvider;
      m.deviceRegisteredForUser = null;
    });

    if (rekeyOldData) await rekeyLocalStateForNewOwner(S, meta0);
    if (mergeMode === 'replace') {
      await mergeGuestWithCloud(remote, 'replace');
    } else if (mergeMode === 'merge') {
      await mergeGuestWithCloud(remote, 'merge');
    } else if (remote.profile && remote.profile.display_name) {
      await mutateMeta((m) => {
        if (m.userId === sessionUser.id) m.userName = remote.profile.display_name;
      });
    }

    const afterMerge = await readMeta();
    if (afterMerge.userId !== sessionUser.id) return { ok: false, cancelled: true, reason: 'owner-changed' };

    await pushDirtyAndEvents(client, sessionUser.id, true);
    await refreshServerQuota(client);
    await registerCurrentDevice(client, sessionUser.id);
    await checkDeviceLoginAlerts(client, sessionUser.id);
    startAlertListeners(client, sessionUser.id);

    lastSyncAt = Date.now();
    lastSyncError = '';
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
    autoUploadPending().catch(() => {});
    return { ok: true, user: sessionUser };
  }

  async function signInWithEmail(email, password, isSignUp, promptMigrationChoice) {
    if (!isConfigured()) throw new Error('Cloud sync is not set up in this build.');
    const client = await getClient();
    const cleanEmail = String(email || '').trim();
    const cleanPassword = String(password || '');
    let res;
    if (isSignUp) {
      const authCfg = getAuthConfig();
      const signUpPayload = { email: cleanEmail, password: cleanPassword };
      if (authCfg.emailRedirectTo) signUpPayload.options = { emailRedirectTo: authCfg.emailRedirectTo };
      res = await client.auth.signUp(signUpPayload);
    } else {
      res = await client.auth.signInWithPassword({ email: cleanEmail, password: cleanPassword });
    }
    const { data, error } = res;
    if (error) throw new Error(friendlyError(error));
    if (!data || !data.user || (isSignUp && !data.session)) {
      return { ok: true, pendingVerification: true };
    }
    return finishAuthenticatedSession(data.user, 'email', promptMigrationChoice);
  }

  async function completeNativeGoogleTokens(tokens, promptMigrationChoice, opts) {
    if (!tokens || !tokens.access_token) throw new Error('Google sign-in did not return an access token.');
    saveDriveToken(tokens.access_token, tokens.expires_in || 3500, {
      refreshToken: tokens.refresh_token || '',
      clientId: tokens.client_id || ''
    });
    const driveOnly = !!(opts && opts.driveOnly);
    const includeDrive = !!(opts && opts.includeDriveScope);
    if (driveOnly) {
      const uid = await mutateMeta((m) => {
        if (includeDrive) {
          m.storageProvider = 'google_drive';
          addDirty(m, 'profile');
        }
        return m.userId || null;
      });
      if (uid) syncNow({ autoUpload: false }).catch(() => {});
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
      return { ok: true, redirected: false, driveOnly: true };
    }

    if (!isConfigured()) throw new Error('Cloud sync is not set up in this build.');
    if (!tokens.id_token) throw new Error('Google sign-in did not include an identity token.');
    const client = await getClient();
    const { data, error } = await client.auth.signInWithIdToken({
      provider: 'google',
      token: tokens.id_token
    });
    if (error) {
      const msg = friendlyError(error);
      if (/unacceptable audience|client.?id/i.test(String(error.message || ''))) {
        throw new Error('Add this app\'s Google Client ID to Supabase Auth > Google > Authorized Client IDs, then try again.');
      }
      throw new Error(msg);
    }
    if (data && data.user) {
      const res = await finishAuthenticatedSession(data.user, 'google', promptMigrationChoice);
      if (res && res.ok && (tokens.userinfo || includeDrive)) {
        const uid = data.user.id;
        const applied = await mutateMeta((m) => {
          if (m.userId !== uid) return false;
          if (tokens.userinfo) {
            if (!m.userName && tokens.userinfo.name) m.userName = String(tokens.userinfo.name).slice(0, 80);
            if (!m.avatarUrl && tokens.userinfo.picture) m.avatarUrl = String(tokens.userinfo.picture).slice(0, 400);
          }
          if (includeDrive) {
            m.storageProvider = 'google_drive';
            addDirty(m, 'profile');
          }
          return true;
        });
        if (applied && includeDrive) syncNow({ autoUpload: false }).catch(() => {});
      }
      return res;
    }
    return { ok: false };
  }

  function saveOAuthIntent(intent) {
    try { localStorage.setItem(GOOGLE_OAUTH_INTENT_KEY, JSON.stringify(intent)); } catch (e) {}
  }

  function consumeOAuthIntent() {
    try {
      const raw = localStorage.getItem(GOOGLE_OAUTH_INTENT_KEY);
      localStorage.removeItem(GOOGLE_OAUTH_INTENT_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (!o || (o.createdAt && Date.now() - o.createdAt > 15 * 60 * 1000)) return null;
      return o;
    } catch (e) {
      return null;
    }
  }

  function clearOAuthIntent() {
    try { localStorage.removeItem(GOOGLE_OAUTH_INTENT_KEY); } catch (e) {}
  }

  function buildSupabaseGoogleOAuthUrl(baseAuthorizeUrl, redirectTo, wantDrive) {
    const u = new URL(baseAuthorizeUrl);
    u.searchParams.set('access_type', 'offline');
    u.searchParams.set('prompt', 'consent');
    if (redirectTo) u.searchParams.set('redirect_to', redirectTo);
    u.searchParams.set('scopes', wantDrive ? 'openid email profile https://www.googleapis.com/auth/drive.file' : 'openid email profile');
    return u.toString();
  }

  async function signInWithGoogle(promptMigrationChoice, opts) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error('You appear to be offline. Connect to the internet to sign in with Google.');
    }
    if (!isConfigured()) {
      throw new Error('Cloud sync is not configured in this build.');
    }
    lastAuthError = '';
    const authCfg = getAuthConfig();
    const wantDrive = !!(opts && opts.includeDriveScope);
    const scopes = wantDrive
      ? 'openid email profile https://www.googleapis.com/auth/drive.file'
      : 'openid email profile';
    const meta = await readMeta();
    const intent = {
      includeDriveScope: wantDrive,
      driveOnly: !!(opts && opts.driveOnly),
      prevUserId: meta.userId || null,
      createdAt: Date.now()
    };
    const client = await getClient();

    // 1. Windows / Desktop Electron — Localhost 127.0.0.1 loopback + Supabase PKCE OAuth
    if (authCfg.isDesktop && global.ctcDesktop && typeof global.ctcDesktop.startOAuthLoopback === 'function' && typeof global.ctcDesktop.runOAuthBrowser === 'function') {
      const loop = await global.ctcDesktop.startOAuthLoopback({
        preferredPorts: authCfg.desktopLoopbackPorts,
        path: authCfg.desktopLoopbackPath
      });
      if (!loop || !loop.redirectUri || !/^http:\/\/127\.0\.0\.1:\d+\//.test(loop.redirectUri)) {
        throw new Error('Desktop OAuth loopback listener returned an invalid redirect URI.');
      }
      saveOAuthIntent(intent);
      const { data, error } = await client.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: loop.redirectUri,
          skipBrowserRedirect: true,
          scopes,
          queryParams: {
            access_type: 'offline',
            prompt: 'consent'
          }
        }
      });
      if (error || !data || !data.url) {
        clearOAuthIntent();
        if (typeof global.ctcDesktop.cancelOAuthLoopback === 'function') {
          global.ctcDesktop.cancelOAuthLoopback(loop.sessionId).catch(() => {});
        }
        throw new Error(friendlyError(error || 'Could not start Google sign-in.'));
      }
      const authUrl = buildSupabaseGoogleOAuthUrl(data.url, loop.redirectUri, wantDrive);
      const res = await global.ctcDesktop.runOAuthBrowser({ sessionId: loop.sessionId, authUrl });
      if (res && res.callbackUrl) {
        const ok = await handleAuthCallbackUrl(res.callbackUrl, promptMigrationChoice);
        if (!ok) {
          throw new Error(lastAuthError || 'Google sign-in did not complete.');
        }
        return { ok: true, redirected: false };
      }
      return { ok: true, redirected: true };
    }

    // 2. Android / iOS Capacitor — Chrome Custom Tabs + registered custom deep-link scheme (com.callifae.covertocover://auth-callback)
    if (authCfg.isNative) {
      const Browser = global.Capacitor && global.Capacitor.Plugins && global.Capacitor.Plugins.Browser;
      if (!Browser || typeof Browser.open !== 'function') {
        throw new Error('Chrome Custom Tabs browser plugin is unavailable on this device.');
      }
      const redirectTo = authCfg.redirectTo;
      if (!redirectTo || !redirectTo.startsWith(authCfg.appScheme + '://')) {
        throw new Error('Native OAuth redirect scheme is not configured.');
      }
      saveOAuthIntent(intent);
      const { data, error } = await client.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo,
          skipBrowserRedirect: true,
          scopes,
          queryParams: {
            access_type: 'offline',
            prompt: 'consent'
          }
        }
      });
      if (error || !data || !data.url) {
        clearOAuthIntent();
        throw new Error(friendlyError(error || 'Could not start Google sign-in.'));
      }
      const authUrl = buildSupabaseGoogleOAuthUrl(data.url, redirectTo, wantDrive);
      await Browser.open({ url: authUrl });
      return { ok: true, redirected: true };
    }

    // 3. Web / Windows Browser / PWA — real current web origin (never localhost in production)
    const webRedirect = authCfg.redirectTo;
    saveOAuthIntent(intent);
    const { data, error } = await client.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: webRedirect,
        skipBrowserRedirect: true,
        scopes,
        queryParams: {
          access_type: 'offline',
          prompt: 'consent'
        }
      }
    });
    if (error || !data || !data.url) {
      clearOAuthIntent();
      throw new Error(friendlyError(error || 'Could not start Google sign-in.'));
    }
    global.location.href = buildSupabaseGoogleOAuthUrl(data.url, webRedirect, wantDrive);
    return { ok: true, redirected: true };
  }

  async function connectGoogleDrive() {
    const meta = await readMeta();
    return signInWithGoogle(bridge && bridge.promptMigrationChoice, {
      includeDriveScope: true,
      driveOnly: !!meta.userId
    });
  }

  async function disconnectGoogleDrive() {
    clearDriveToken();
    const uid = await mutateMeta((m) => {
      m.storageProvider = 'supabase';
      addDirty(m, 'profile');
      return m.userId || null;
    });
    if (uid) await syncNow({ autoUpload: false }).catch(() => {});
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
  }

  async function setStorageProvider(provider) {
    const p = provider === 'google_drive' ? 'google_drive' : 'supabase';
    const uid = await mutateMeta((m) => {
      m.storageProvider = p;
      addDirty(m, 'profile');
      return m.userId || null;
    });
    if (uid) await syncNow({ autoUpload: false }).catch(() => {});
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
  }

  async function updateProfileName(name) {
    const clean = String(name || '').trim().slice(0, 80);
    const uid = await mutateMeta((m) => {
      m.userName = clean;
      addDirty(m, 'profile');
      return m.userId || null;
    });
    if (uid) await syncNow({ autoUpload: false }).catch(() => {});
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
  }

  async function requestPasswordReset(email) {
    if (!isConfigured()) throw new Error('Cloud sync is not set up in this build.');
    const cleanEmail = String(email || '').trim();
    if (!cleanEmail || !cleanEmail.includes('@')) throw new Error('Enter a valid email address first.');
    const client = await getClient();
    const authCfg = getAuthConfig();
    const redirectTo = authCfg.recoveryRedirectTo;
    const { error } = await client.auth.resetPasswordForEmail(cleanEmail, { redirectTo });
    if (error) throw new Error(friendlyError(error));
    return { ok: true };
  }

  async function updatePassword(newPassword) {
    if (!isConfigured()) throw new Error('Cloud sync is not set up in this build.');
    const pw = String(newPassword || '');
    if (pw.length < 6) throw new Error('New password must be at least 6 characters.');
    const client = await getClient();
    const { data, error } = await client.auth.updateUser({ password: pw });
    if (error) throw new Error(friendlyError(error));
    recoveryPending = false;
    if (data && data.user) {
      await mutateMeta((m) => {
        if (m.userId && m.userId !== data.user.id) {
          applyRecoveryUserInMeta(m, data.user);
        } else {
          m.userId = data.user.id;
          m.userEmail = data.user.email || m.userEmail;
        }
      });
    }
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
    return { ok: true };
  }

  function handleAuthCallbackUrl(urlStr, promptMigrationChoice) {
    if (!isConfigured() || !urlStr) return Promise.resolve(false);
    if (inFlightAuthCallbacks.has(urlStr)) return authLock;
    inFlightAuthCallbacks.add(urlStr);
    const run = async () => {
      if (metaReadyPromise) await metaReadyPromise.catch(() => {});
      lastAuthError = '';
      const migPrompt = promptMigrationChoice || (bridge && bridge.promptMigrationChoice);
      try {
        const cb = (global.CtcAuthConfig && typeof global.CtcAuthConfig.parseAuthCallback === 'function')
          ? global.CtcAuthConfig.parseAuthCallback(urlStr)
          : (() => {
            const p = new URL(urlStr);
            const hp = new URLSearchParams(String(p.hash || '').replace(/^#/, ''));
            const err = p.searchParams.get('error') || hp.get('error') || '';
            const desc = p.searchParams.get('error_description') || hp.get('error_description') || '';
            return {
              valid: !!(p.searchParams.get('code') || (hp.get('access_token') && hp.get('refresh_token')) || err || desc),
              isOAuth2Redirect: urlStr.includes('oauth2redirect'),
              code: p.searchParams.get('code') || '',
              state: p.searchParams.get('state') || '',
              type: p.searchParams.get('type') || hp.get('type') || '',
              accessToken: hp.get('access_token') || '',
              refreshToken: hp.get('refresh_token') || '',
              providerToken: hp.get('provider_token') || '',
              providerRefreshToken: hp.get('provider_refresh_token') || '',
              expiresIn: Number(hp.get('expires_in') || 0) || 0,
              error: err,
              errorDescription: desc,
              cancelled: err === 'access_denied'
            };
          })();

        if (cb.error || cb.errorDescription) {
          clearPendingPkce();
          clearOAuthIntent();
          const cleanErr = decodeURIComponent(String(cb.errorDescription || cb.error).replace(/\+/g, ' '));
          const cancelled = cb.cancelled || cb.error === 'access_denied';
          lastAuthError = cancelled ? 'Google sign-in was cancelled.' : friendlyError(cleanErr);
          lastSyncError = lastAuthError;
          if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: false, cancelled, error: lastAuthError });
          if (bridge && bridge.onStatusChange) bridge.onStatusChange();
          return false;
        }

        // Handle Android reverse-DNS Google OAuth PKCE redirect (com.googleusercontent.apps.<PREFIX>:/oauth2redirect)
        if (cb.isOAuth2Redirect) {
          if (cb.code && completedAuthCodes.has('oauth2:' + cb.code)) return true;
          const pkce = loadPendingPkce();
          clearPendingPkce();
          if (!cb.code || !pkce || cb.state !== pkce.state) {
            throw new Error('Google sign-in session expired or did not match. Please try again.');
          }
          const tokenRes = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: pkce.clientId,
              code: cb.code,
              code_verifier: pkce.codeVerifier,
              grant_type: 'authorization_code',
              redirect_uri: pkce.redirectUri
            }).toString()
          }, SYNC_TIMEOUT_MS);
          const tokenData = await tokenRes.json().catch(() => ({}));
          if (!tokenRes.ok || !tokenData.access_token) {
            throw new Error(tokenData.error_description || tokenData.error || 'Could not complete Google token exchange.');
          }
          completedAuthCodes.add('oauth2:' + cb.code);
          let userinfo = null;
          try {
            const uiRes = await fetchWithTimeout('https://www.googleapis.com/oauth2/v3/userinfo', {
              headers: { Authorization: `Bearer ${tokenData.access_token}` }
            }, SYNC_TIMEOUT_MS);
            if (uiRes.ok) userinfo = await uiRes.json();
          } catch (e) {}
          const res = await completeNativeGoogleTokens({
            access_token: tokenData.access_token,
            id_token: tokenData.id_token || '',
            refresh_token: tokenData.refresh_token || '',
            expires_in: Number(tokenData.expires_in) || 3500,
            client_id: pkce.clientId,
            userinfo
          }, migPrompt, { includeDriveScope: pkce.includeDriveScope, driveOnly: pkce.driveOnly });
          if (res && res.cancelled) {
            lastAuthError = 'Sign-in cancelled.';
            if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: false, cancelled: true, error: lastAuthError });
            return false;
          }
          const m = await readMeta();
          if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: true, provider: 'google', email: m.userEmail || (userinfo && userinfo.email) || '' });
          return true;
        }

        const type = cb.type;
        const code = cb.code;
        const accessToken = cb.accessToken;
        const refreshToken = cb.refreshToken;
        const providerToken = cb.providerToken;
        const providerRefreshToken = cb.providerRefreshToken;
        if (providerToken) saveDriveToken(providerToken, cb.expiresIn || 3500, { refreshToken: providerRefreshToken || '' });

        const intent = consumeOAuthIntent();
        const client = await getClient();
        if (code) {
          if (completedAuthCodes.has('code:' + code)) return true;
          const { data, error } = await client.auth.exchangeCodeForSession(code);
          if (error) throw error;
          completedAuthCodes.add('code:' + code);
          if (data && data.session && data.session.provider_token) {
            saveDriveToken(data.session.provider_token, 3500, { refreshToken: data.session.provider_refresh_token || '' });
          }
          if (type === 'recovery') {
            recoveryPending = true;
            if (data && data.user) {
              await mutateMeta((m) => { applyRecoveryUserInMeta(m, data.user); });
            }
            if (bridge && bridge.onRecoveryRequested) bridge.onRecoveryRequested();
            if (bridge && bridge.onStatusChange) bridge.onStatusChange();
            return true;
          }
          if (data && data.user) {
            const hasProvToken = !!(providerToken || (data.session && data.session.provider_token));
            if (intent && intent.includeDriveScope && !hasProvToken && !hasGoogleDriveToken()) {
              throw new Error('Google did not grant Drive permission. Tap Connect Google Drive again and allow Drive access.');
            }
            if (intent && intent.driveOnly && intent.prevUserId && data.user.id === intent.prevUserId) {
              if (intent.includeDriveScope) {
                await mutateMeta((m) => {
                  if (m.userId === data.user.id) {
                    m.storageProvider = 'google_drive';
                    addDirty(m, 'profile');
                  }
                });
              }
              syncNow({ autoUpload: false }).catch(() => {});
              if (bridge && bridge.onStatusChange) bridge.onStatusChange();
              if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: true, provider: 'google', email: data.user.email || '', driveOnly: true });
              return true;
            }
            const provider = (data.user.app_metadata && data.user.app_metadata.provider) || (type === 'signup' || type === 'email' ? 'email' : 'google');
            const res = await finishAuthenticatedSession(data.user, provider, migPrompt);
            if (res && res.cancelled) {
              lastAuthError = 'Sign-in cancelled.';
              if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: false, cancelled: true, error: lastAuthError });
              return false;
            }
            if (res && res.ok && intent && intent.includeDriveScope) {
              const applied = await mutateMeta((m) => {
                if (m.userId !== data.user.id) return false;
                m.storageProvider = 'google_drive';
                addDirty(m, 'profile');
                return true;
              });
              if (applied) syncNow({ autoUpload: false }).catch(() => {});
            }
            if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: true, provider, email: data.user.email || '' });
            return true;
          }
        } else if (accessToken && refreshToken && client.auth && typeof client.auth.setSession === 'function') {
          if (completedAuthCodes.has('tok:' + accessToken)) return true;
          const { data, error } = await client.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
          if (error) throw error;
          completedAuthCodes.add('tok:' + accessToken);
          if (type === 'recovery') {
            recoveryPending = true;
            if (data && data.user) {
              await mutateMeta((m) => { applyRecoveryUserInMeta(m, data.user); });
            }
            if (bridge && bridge.onRecoveryRequested) bridge.onRecoveryRequested();
            if (bridge && bridge.onStatusChange) bridge.onStatusChange();
            return true;
          }
          if (data && data.user) {
            if (intent && intent.includeDriveScope && !providerToken && !hasGoogleDriveToken()) {
              throw new Error('Google did not grant Drive permission. Tap Connect Google Drive again and allow Drive access.');
            }
            if (intent && intent.driveOnly && intent.prevUserId && data.user.id === intent.prevUserId) {
              if (intent.includeDriveScope) {
                await mutateMeta((m) => {
                  if (m.userId === data.user.id) {
                    m.storageProvider = 'google_drive';
                    addDirty(m, 'profile');
                  }
                });
              }
              syncNow({ autoUpload: false }).catch(() => {});
              if (bridge && bridge.onStatusChange) bridge.onStatusChange();
              if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: true, provider: 'google', email: data.user.email || '', driveOnly: true });
              return true;
            }
            const provider = (data.user.app_metadata && data.user.app_metadata.provider) || 'google';
            const res = await finishAuthenticatedSession(data.user, provider, migPrompt);
            if (res && res.cancelled) {
              lastAuthError = 'Sign-in cancelled.';
              if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: false, cancelled: true, error: lastAuthError });
              return false;
            }
            if (res && res.ok && intent && intent.includeDriveScope) {
              const applied = await mutateMeta((m) => {
                if (m.userId !== data.user.id) return false;
                m.storageProvider = 'google_drive';
                addDirty(m, 'profile');
                return true;
              });
              if (applied) syncNow({ autoUpload: false }).catch(() => {});
            }
            if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: true, provider, email: data.user.email || '' });
            return true;
          }
        } else {
          lastAuthError = 'Google sign-in did not complete. Please try again.';
          if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: false, error: lastAuthError });
        }
      } catch (e) {
        lastAuthError = friendlyError(e, 'Could not complete sign-in. Please try again.');
        lastSyncError = lastAuthError;
        if (bridge && bridge.onAuthStateResult) bridge.onAuthStateResult({ ok: false, error: lastAuthError });
        if (bridge && bridge.onStatusChange) bridge.onStatusChange();
      } finally {
        inFlightAuthCallbacks.delete(urlStr);
      }
      return false;
    };
    authLock = authLock.then(run, run);
    return authLock;
  }

  async function invokeAiAssistant(payload, opts) {
    if (!isConfigured()) {
      const err = new Error('AI Tutor requires cloud connection.');
      err.code = 'AI_NOT_CONFIGURED';
      throw err;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const err = new Error('You are offline. Reconnect to ask the AI Tutor.');
      err.code = 'OFFLINE';
      throw err;
    }
    const cfg = getConfig();
    const client = await getClient();
    const headers = { 'Content-Type': 'application/json', apikey: cfg.anonKey };
    let tok = '';
    try {
      if (client && client.auth) {
        const sess = await client.auth.getSession();
        tok = sess && sess.data && sess.data.session ? sess.data.session.access_token : '';
      }
    } catch (e) {}
    headers.Authorization = 'Bearer ' + (tok || cfg.anonKey);

    const endpoint = `${cfg.url}/functions/v1/ai-study-assistant`;
    const ctrl = (opts && opts.signal) ? null : (typeof AbortController !== 'undefined' ? new AbortController() : null);
    const signal = (opts && opts.signal) || (ctrl ? ctrl.signal : undefined);
    const timer = ctrl ? setTimeout(() => ctrl.abort(), (opts && opts.timeoutMs) || 30000) : 0;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload || {}),
        signal
      });
      let body = {};
      try { body = await res.json(); } catch (e) {}
      if (!res.ok || !body || body.ok === false) {
        const err = new Error((body && body.error) || 'AI Tutor could not answer right now.');
        err.code = (body && body.code) || (res.status === 404 || res.status === 503 ? 'AI_NOT_CONFIGURED' : 'AI_ERROR');
        throw err;
      }
      return body;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function signOut() {
    const pre = await readMeta();
    const ownerId = pre.userId || null;
    stopAlertListeners();
    clearDriveToken();
    try {
      if (isConfigured()) {
        const client = await getClient();
        if (client) await client.auth.signOut();
      }
    } catch (e) {}
    recoveryPending = false;
    await mutateMeta((m) => {
      if (ownerId && m.userId && m.userId !== ownerId) return;
      m.userId = null;
      m.userEmail = '';
      m.userName = '';
      m.avatarUrl = '';
      m.provider = '';
      m.lastPullAt = null;
      m.deviceRegisteredForUser = null;
      resetAccountDerivedMeta(m);
    });
    clearTimeout(syncRetryTimer); syncRetryTimer = 0;
    syncRetryAttempt = 0;
    syncState = 'idle';
    lastSyncError = '';
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
  }

  function getStatus() {
    const c = getConfig();
    const configured = isConfigured();
    const m = cachedState || defaultMeta();
    return {
      configured,
      url: c.url,
      signedIn: !!(configured && m.userId),
      userId: m.userId || null,
      email: m.userEmail || '',
      displayName: m.userName || '',
      avatarUrl: m.avatarUrl || '',
      provider: m.provider || 'guest',
      deviceId: m.deviceId,
      storageProvider: m.storageProvider || 'supabase',
      driveConnected: hasGoogleDriveToken(),
      syncBusy,
      syncState,
      lastSyncAt,
      lastSyncError,
      pendingCount: getPendingCount(m),
      deadLetterCount: Array.isArray(m.deadLetter) ? m.deadLetter.length : 0,
      recoveryPending,
      usage: getCloudUsage()
    };
  }

  function init(appBridge) {
    bridge = appBridge;
    metaReadyPromise = (async () => {
      const S = bridge && bridge.getState ? bridge.getState() : null;
      await mutateMeta((m) => {
        reconcilePendingUploads(m, S);
      });
      return readMeta();
    })();
    const run = async () => {
      await metaReadyPromise;
      if (!isConfigured()) {
        if (bridge && bridge.onStatusChange) bridge.onStatusChange();
        return getStatus();
      }
      try {
        const href = global.location && typeof global.location.href === 'string' ? global.location.href : '';
        const parsedCb = (href && global.CtcAuthConfig && typeof global.CtcAuthConfig.parseAuthCallback === 'function')
          ? global.CtcAuthConfig.parseAuthCallback(href)
          : { valid: false };
        if (parsedCb && parsedCb.valid) {
          try {
            await handleAuthCallbackUrl(href, bridge && bridge.promptMigrationChoice);
          } finally {
            if (global.history && global.history.replaceState) {
              const cleaned = (global.CtcAuthConfig && typeof global.CtcAuthConfig.stripAuthParamsFromUrl === 'function')
                ? global.CtcAuthConfig.stripAuthParamsFromUrl(href)
                : global.location.pathname;
              global.history.replaceState({}, document.title, cleaned);
            }
          }
        }
        const client = await getClient();
        const { data } = await client.auth.getSession();
        if (data && data.session && data.session.user) {
          const su = data.session.user;
          if (data.session.provider_token) saveDriveToken(data.session.provider_token, 3500);
          const fresh = await readMeta();
          const prevOwner = fresh.lastSignedInUserId || fresh.userId;
          const switching = !!(prevOwner && prevOwner !== su.id);
          if (switching) {
            const authProvider = (su.app_metadata && su.app_metadata.provider) || 'email';
            await finishAuthenticatedSession(su, authProvider, bridge && bridge.promptMigrationChoice);
          } else {
            await mutateMeta((m) => {
              if ((m.userId && m.userId !== su.id) || (m.lastSignedInUserId && m.lastSignedInUserId !== su.id)) return;
              m.userId = su.id;
              m.lastSignedInUserId = su.id;
              m.userEmail = su.email || m.userEmail || '';
              m.lastSignedInEmail = m.userEmail;
              m.userName = m.userName || extractDisplayName(su) || '';
              m.avatarUrl = m.avatarUrl || extractAvatarUrl(su) || '';
              m.provider = (su.app_metadata && su.app_metadata.provider) || m.provider || 'email';
            });
            startAlertListeners(client, su.id);
            if (!recoveryPending) syncNow().catch(() => {});
          }
        } else if (freshMetaHasUser()) {
          // Stale cached userId without active session -> clear signed-in flag safely without losing local data
          await mutateMeta((m) => {
            if (!m.userId) return;
            m.userId = null;
            m.userEmail = '';
            m.userName = '';
            m.avatarUrl = '';
            m.provider = '';
            m.lastPullAt = null;
            m.deviceRegisteredForUser = null;
            resetAccountDerivedMeta(m);
          });
        }
      } catch (e) {
        lastSyncError = 'Offline — using local data';
      }
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
      return getStatus();
    };
    initPromise = run();
    return initPromise;
  }

  async function freshMetaHasUser() {
    const m = await readMeta();
    return !!m.userId;
  }

  global.CtcSync = {
    init,
    isConfigured,
    getConfig,
    getAuthConfig,
    getClient,
    getStatus,
    friendlyError,
    getLastAuthError: () => lastAuthError,
    getTransfer,
    getCloudUsage,
    getCloudFilesSync,
    fileSyncBadge,
    hasCloudCopy,
    markDirty,
    markDeleted,
    deleteAllUnits,
    recordTopicRead,
    recordManualTopicEdit,
    recordAnnotationErase,
    mergeGuestWithCloud,
    syncNow,
    uploadDocument,
    pauseUpload,
    resumeUpload,
    cancelUpload,
    autoUploadPending,
    downloadDocument,
    removeCloudCopy,
    invokeAiAssistant,
    signInWithEmail,
    signInWithGoogle,
    connectGoogleDrive,
    disconnectGoogleDrive,
    hasGoogleDriveToken,
    setStorageProvider,
    updateProfileName,
    getDevices,
    setPrimaryDevice,
    revokeDevice,
    acknowledgeLoginAlert,
    requestPasswordReset,
    updatePassword,
    handleAuthCallbackUrl,
    signOut
  };
})(window);
