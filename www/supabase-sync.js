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
    const tid = ctrl ? setTimeout(() => ctrl.abort(), ms) : 0;
    try {
      return await fetch(url, { ...(options || {}), signal: (options && options.signal) || (ctrl ? ctrl.signal : undefined) });
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('Request timed out. Your local data is safe.');
      throw e;
    } finally {
      if (tid) clearTimeout(tid);
    }
  }

  function isNonRetryableSyncError(err) {
    const code = String((err && (err.code || err.status)) || '');
    const msg = String((err && err.message) || err || '').toLowerCase();
    if (['400', '404', '409', '422', '22P02', '23502', '23503', '23505'].includes(code)) return true;
    return msg.includes('violates foreign key') || msg.includes('invalid input syntax') || msg.includes('null value in column');
  }

  function pushDeadLetter(meta, key, bucket, id, err) {
    if (!meta.deadLetter) meta.deadLetter = [];
    const msg = friendlyError(err, 'Sync item failed');
    const existing = meta.deadLetter.find((d) => d.key === key);
    if (existing) {
      existing.error = msg;
      existing.failedAt = Date.now();
      existing.attempts = (existing.attempts || 1) + 1;
    } else {
      meta.deadLetter.push({ key, bucket, id: id || '', error: msg, attempts: MAX_SYNC_RETRIES, failedAt: Date.now() });
      if (meta.deadLetter.length > MAX_DEAD_LETTER) meta.deadLetter = meta.deadLetter.slice(-MAX_DEAD_LETTER);
    }
    if (meta.retryCounts) delete meta.retryCounts[key];
  }

  function recordItemFailureOrDeadLetter(meta, key, bucket, id, err) {
    if (!meta.retryCounts) meta.retryCounts = {};
    if (isNonRetryableSyncError(err)) {
      pushDeadLetter(meta, key, bucket, id, err);
      return true;
    }
    const nextCount = (meta.retryCounts[key] || 0) + 1;
    meta.retryCounts[key] = nextCount;
    if (nextCount >= MAX_SYNC_RETRIES) {
      pushDeadLetter(meta, key, bucket, id, err);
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
      return 'You have reached the 1 GB free cloud storage limit. Upgrade to Premium for more space, or remove older cloud copies to upload new files. Your local files stay safe on this device.';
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
      dirty: {
        profile: false,
        units: [],
        topics: [],
        topicBases: [],
        files: [],
        annotations: [],
        reminders: [],
        links: [],
        aiChats: []
      },
      deletes: [], // { table, id, deletedAt }
      annDeletedIds: {}, // { [fileId]: string[] }
      readEvents: [], // { eventId, topicId, deviceId, delta, occurredAt }
      topicCounters: {}, // { [topicId]: { baseReads, deviceCounts, manualOffset } }
      cloudFiles: {}, // { [fileId]: { storagePath, driveFileId, storageProvider, sizeBytes, sha256, syncedAt } }
      editedAt: { profile: 0, units: {}, topics: {}, reminders: {}, files: {}, aiChats: {} },
      pendingUploads: {}, // { [fileId]: { tusUrl, offset, storagePath, sizeBytes, sha256, error, updatedAt } }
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

  async function readMeta() {
    if (cachedState) return cachedState;
    try {
      const db = await openSyncDb();
      const rec = await new Promise((res) => {
        const tx = db.transaction('meta', 'readonly');
        const r = tx.objectStore('meta').get(META_KEY);
        tx.oncomplete = () => res(r.result || null);
        tx.onerror = () => res(null);
      });
      const base = defaultMeta();
      cachedState = rec ? {
        ...base,
        ...rec,
        dirty: { ...base.dirty, ...(rec.dirty || {}) },
        deletes: Array.isArray(rec.deletes) ? rec.deletes : [],
        seenAlertIds: Array.isArray(rec.seenAlertIds) ? rec.seenAlertIds.slice(-100) : [],
        annDeletedIds: rec.annDeletedIds && typeof rec.annDeletedIds === 'object' ? rec.annDeletedIds : {},
        readEvents: Array.isArray(rec.readEvents) ? rec.readEvents : [],
        topicCounters: rec.topicCounters && typeof rec.topicCounters === 'object' ? rec.topicCounters : {},
        cloudFiles: rec.cloudFiles && typeof rec.cloudFiles === 'object' ? rec.cloudFiles : {},
        editedAt: {
          ...base.editedAt,
          ...(rec.editedAt && typeof rec.editedAt === 'object' ? rec.editedAt : {}),
          units: (rec.editedAt && rec.editedAt.units) || {},
          topics: (rec.editedAt && rec.editedAt.topics) || {},
          reminders: (rec.editedAt && rec.editedAt.reminders) || {},
          files: (rec.editedAt && rec.editedAt.files) || {},
          aiChats: (rec.editedAt && rec.editedAt.aiChats) || {}
        },
        pendingUploads: rec.pendingUploads && typeof rec.pendingUploads === 'object' ? rec.pendingUploads : {},
        retryCounts: rec.retryCounts && typeof rec.retryCounts === 'object' ? rec.retryCounts : {},
        deadLetter: Array.isArray(rec.deadLetter) ? rec.deadLetter : []
      } : base;
      if (!rec) await writeMeta(cachedState);
      return cachedState;
    } catch (e) {
      cachedState = defaultMeta();
      return cachedState;
    }
  }

  function clonePlainSyncMeta(obj) {
    try { return JSON.parse(JSON.stringify(obj)); } catch (e) { return defaultMeta(); }
  }

  async function writeMeta(next) {
    const safeNext = clonePlainSyncMeta(next || defaultMeta());
    cachedState = safeNext;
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

  function addDirty(meta, bucket, id) {
    const now = Date.now();
    if (!meta.editedAt) meta.editedAt = { profile: 0, units: {}, topics: {}, reminders: {}, files: {}, aiChats: {} };
    if (bucket === 'profile') {
      meta.dirty.profile = true;
      meta.editedAt.profile = now;
      return;
    }
    const list = meta.dirty[bucket] || (meta.dirty[bucket] = []);
    if (id && !list.includes(id)) list.push(id);
    if (id && meta.editedAt[bucket]) meta.editedAt[bucket][id] = now;
  }

  function getPendingCount(meta) {
    const m = meta || cachedState;
    if (!m || !m.dirty) return 0;
    return (m.dirty.profile ? 1 : 0) +
      (m.dirty.units ? m.dirty.units.length : 0) +
      (m.dirty.topics ? m.dirty.topics.length : 0) +
      (m.dirty.files ? m.dirty.files.length : 0) +
      (m.dirty.annotations ? m.dirty.annotations.length : 0) +
      (m.dirty.reminders ? m.dirty.reminders.length : 0) +
      (m.dirty.aiChats ? m.dirty.aiChats.length : 0) +
      (m.deletes ? m.deletes.length : 0) +
      (m.readEvents ? m.readEvents.length : 0);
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
          if (session && session.user && cachedState) {
            cachedState.userId = session.user.id;
            cachedState.userEmail = session.user.email || '';
            cachedState.userName = cachedState.userName || extractDisplayName(session.user);
            await writeMeta(cachedState);
          }
          if (bridge && bridge.onRecoveryRequested) bridge.onRecoveryRequested();
          if (bridge && bridge.onStatusChange) bridge.onStatusChange();
        } else if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'INITIAL_SESSION') {
          if (session && session.user && cachedState) {
            cachedState.userId = session.user.id;
            cachedState.lastSignedInUserId = session.user.id;
            cachedState.userEmail = session.user.email || cachedState.userEmail || '';
            cachedState.lastSignedInEmail = cachedState.userEmail;
            if (!cachedState.userName) cachedState.userName = extractDisplayName(session.user);
            if (!cachedState.avatarUrl) cachedState.avatarUrl = extractAvatarUrl(session.user);
            cachedState.provider = (session.user.app_metadata && session.user.app_metadata.provider) || cachedState.provider || 'email';
            await writeMeta(cachedState);
            if (bridge && bridge.onStatusChange) bridge.onStatusChange();
          }
        } else if (event === 'SIGNED_OUT') {
          if (cachedState && cachedState.userId) {
            cachedState.userId = null;
            cachedState.userEmail = '';
            cachedState.userName = '';
            cachedState.avatarUrl = '';
            cachedState.provider = '';
            cachedState.deviceRegisteredForUser = null;
            await writeMeta(cachedState);
          }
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
      const m = await readMeta();
      if (m.userId) {
        m.userId = null;
        m.deviceRegisteredForUser = null;
        await writeMeta(m);
        if (bridge && bridge.onStatusChange) bridge.onStatusChange();
      }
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

  function getCloudFilesSync() {
    return (cachedState && cachedState.cloudFiles) ? cachedState.cloudFiles : {};
  }

  function getCloudUsage() {
    const cfg = getConfig();
    const m = cachedState;
    const map = getCloudFilesSync();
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
    const cf = meta && meta.cloudFiles ? meta.cloudFiles[fileId] : null;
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
    for (const [fid, pu] of Object.entries(meta.pendingUploads)) {
      const cf = meta.cloudFiles && meta.cloudFiles[fid];
      const rec = byId.get(fid);
      if (cf && (cf.storagePath || cf.driveFileId)) {
        delete meta.pendingUploads[fid];
        changed = true;
        continue;
      }
      if (rec && (rec.driveFileId || rec.cloudPath)) {
        meta.cloudFiles[fid] = {
          storagePath: rec.cloudPath || '',
          driveFileId: rec.driveFileId || '',
          storageProvider: rec.driveFileId ? 'google_drive' : 'supabase',
          sizeBytes: rec.size || (pu && pu.sizeBytes) || 0,
          sha256: (pu && pu.sha256) || '',
          syncedAt: Date.now()
        };
        delete meta.pendingUploads[fid];
        changed = true;
        continue;
      }
      const total = Math.max(1, (pu && pu.sizeBytes) || (rec && rec.size) || 1);
      if (pu && (pu.offset || 0) >= total) {
        delete meta.pendingUploads[fid];
        changed = true;
      }
    }
    return changed;
  }

  function fileSyncBadge(f) {
    const meta = cachedState;
    const c = getConfig();
    const cf = meta && meta.cloudFiles ? meta.cloudFiles[f.id] : null;
    const pu = meta && meta.pendingUploads ? meta.pendingUploads[f.id] : null;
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
    const m = await readMeta();
    const ts = occurredAt || Date.now();
    const tc = m.topicCounters[topicId] || (m.topicCounters[topicId] = { baseReads: 0, deviceCounts: {} });
    tc.deviceCounts[m.deviceId] = (Number(tc.deviceCounts[m.deviceId]) || 0) + 1;
    m.readEvents.push({
      eventId: makeId(),
      topicId,
      deviceId: m.deviceId,
      delta: 1,
      occurredAt: ts
    });
    addDirty(m, 'topics', topicId);
    await writeMeta(m);
  }

  async function recordManualTopicEdit(topicId, prevReads, nextReads) {
    const m = await readMeta();
    const delta = nextReads - prevReads;
    const tc = m.topicCounters[topicId] || (m.topicCounters[topicId] = { baseReads: Math.max(0, prevReads), deviceCounts: {} });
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
    await writeMeta(m);
  }

  async function markDirty(bucket, id) {
    const m = await readMeta();
    addDirty(m, bucket, id);
    await writeMeta(m);
  }

  function queueDeleteInMeta(m, table, id) {
    if (!id) return;
    if (!m.deletes.some((d) => d.table === table && d.id === id)) {
      m.deletes.push({ table, id, deletedAt: new Date().toISOString() });
    }
    if (table === 'units') {
      m.dirty.units = (m.dirty.units || []).filter((x) => x !== id);
    } else if (table === 'topics') {
      m.dirty.topics = (m.dirty.topics || []).filter((x) => x !== id);
      m.dirty.topicBases = (m.dirty.topicBases || []).filter((x) => x !== id);
      m.readEvents = (m.readEvents || []).filter((ev) => ev.topicId !== id);
      if (m.topicCounters && m.topicCounters[id]) delete m.topicCounters[id];
    } else if (table === 'study_files') {
      m.dirty.files = (m.dirty.files || []).filter((x) => x !== id);
      if (m.cloudFiles[id]) delete m.cloudFiles[id];
      if (m.pendingUploads[id]) delete m.pendingUploads[id];
    } else if (table === 'reminders') {
      m.dirty.reminders = (m.dirty.reminders || []).filter((x) => x !== id);
    } else if (table === 'file_annotations') {
      m.dirty.annotations = (m.dirty.annotations || []).filter((x) => x !== id);
    } else if (table === 'ai_conversations') {
      m.dirty.aiChats = (m.dirty.aiChats || []).filter((x) => x !== id);
    }
  }

  async function markDeleted(table, id, extraAnnDeletedIds) {
    const m = await readMeta();
    queueDeleteInMeta(m, table, id);
    if (table === 'file_annotations' && Array.isArray(extraAnnDeletedIds)) {
      m.annDeletedIds[id] = [...new Set([...(m.annDeletedIds[id] || []), ...extraAnnDeletedIds])].slice(-250);
    }
    await writeMeta(m);
  }

  async function deleteAllUnits(unitIds, topicIds, linkIds, detachedFileIds, detachedReminderIds) {
    const m = await readMeta();
    for (const id of unitIds || []) queueDeleteInMeta(m, 'units', id);
    for (const id of topicIds || []) queueDeleteInMeta(m, 'topics', id);
    for (const id of linkIds || []) queueDeleteInMeta(m, 'unit_links', id);
    for (const fid of detachedFileIds || []) addDirty(m, 'files', fid);
    for (const rid of detachedReminderIds || []) addDirty(m, 'reminders', rid);
    await writeMeta(m);
  }

  async function recordAnnotationErase(fileId, removedIds) {
    if (!fileId || !Array.isArray(removedIds) || !removedIds.length) return;
    const m = await readMeta();
    m.annDeletedIds[fileId] = [...new Set([...(m.annDeletedIds[fileId] || []), ...removedIds])].slice(-250);
    addDirty(m, 'annotations', fileId);
    await writeMeta(m);
  }

  function mergeAnnotationDocs(localDoc, remoteRow, tombstones) {
    const dead = new Set([
      ...(Array.isArray(tombstones) ? tombstones : []),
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
      if (!item || !item.id) continue;
      map.set(item.id, item);
    }
    return [...map.values()].sort((x, y) => (Number(x.page) || 0) - (Number(y.page) || 0));
  }

  // Re-key local records when copying another account's local copy into a new account cleanly (prevents PK/RLS collisions)
  async function rekeyLocalStateForNewOwner(S, meta) {
    const unitMap = new Map();
    const topicMap = new Map();
    const fileMap = new Map();

    const newUnits = (S.units || []).map((u) => {
      const nid = makeId();
      unitMap.set(u.id, nid);
      const links = (u.links || []).map((lk) => ({ ...lk, id: makeId() }));
      return { ...u, id: nid, links };
    });
    const newTopics = (S.topics || []).map((t) => {
      const nid = makeId();
      topicMap.set(t.id, nid);
      return { ...t, id: nid, unit: unitMap.get(t.unit) || t.unit };
    });
    const newFiles = [];
    for (const f of S.files || []) {
      if (f.source === 'cloud' && !f._hasLocalCopy) continue;
      const nid = makeId();
      fileMap.set(f.id, nid);
      if (bridge && bridge.remapFileArtifacts) {
        await bridge.remapFileArtifacts(f.id, nid).catch(() => {});
      }
      newFiles.push({
        ...f,
        id: nid,
        unit: f.unit ? (unitMap.get(f.unit) || null) : null,
        topicId: f.topicId ? (topicMap.get(f.topicId) || null) : null
      });
    }
    const newRems = (S.reminders || []).map((r) => ({
      ...r,
      id: makeId(),
      unit: r.unit ? (unitMap.get(r.unit) || '') : ''
    }));

    meta.cloudFiles = {};
    meta.pendingUploads = {};
    meta.topicCounters = {};
    meta.readEvents = [];
    meta.deletes = [];
    meta.dirty = { profile: true, units: newUnits.map((u) => u.id), topics: newTopics.map((t) => t.id), topicBases: newTopics.map((t) => t.id), files: newFiles.map((f) => f.id), annotations: newFiles.map((f) => f.id), reminders: newRems.map((r) => r.id), links: [], aiChats: [] };
    bridge.replaceState({
      ...S,
      units: newUnits,
      topics: newTopics,
      files: newFiles,
      reminders: newRems,
      last: S.last && fileMap.has(S.last.id) ? { id: fileMap.get(S.last.id), at: S.last.at } : null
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

    if (mode === 'replace') {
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
      }
      for (const rl of remote.links || []) {
        if (rl.deleted_at) continue;
        const u = next.units.find((x) => x.id === rl.unit_id);
        if (u) (u.links = u.links || []).push({ id: rl.id, title: rl.title, url: rl.url });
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
        meta.topicCounters[rt.id] = { baseReads: rt.base_reads || 0, deviceCounts: rt.device_counts || {} };
      }
      meta.cloudFiles = {};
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
            syncedAt: Date.now()
          };
        }
        if (rf.toc_meta && bridge.saveDocTocMeta) {
          await bridge.saveDocTocMeta(rf.id, rf.toc_meta).catch(() => {});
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
      }
      for (const ra of remote.annotations || []) {
        if (ra.deleted_at) continue;
        const mergedAnn = mergeAnnotationDocs(null, ra, []);
        await bridge.saveDocAnns(ra.file_id, mergedAnn);
      }
      if (remote.aiChats && bridge.mergeRemoteAiConversations) {
        await bridge.mergeRemoteAiConversations(remote.aiChats, { replace: true });
      }
      meta.dirty = defaultMeta().dirty;
      meta.deletes = [];
      meta.readEvents = [];
      await writeMeta(meta);
      bridge.replaceState(next);
      return;
    }

    // MERGE MODE: guest-to-account initial merge
    const mergedUnits = [];
    for (const ru of remote.units || []) {
      if (ru.deleted_at) continue;
      mergedUnits.push({ id: ru.id, name: ru.name, c: ru.color, ...(ru.semester ? { semester: ru.semester } : {}), kw: [...(ru.keywords || [])], note: ru.note || '', links: [] });
    }
    for (const rl of remote.links || []) {
      if (rl.deleted_at) continue;
      const u = mergedUnits.find((x) => x.id === rl.unit_id);
      if (u) u.links.push({ id: rl.id, title: rl.title, url: rl.url });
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
            syncedAt: Date.now()
          };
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
          syncedAt: Date.now()
        };
      }
      if (rf.toc_meta && bridge.saveDocTocMeta) {
        await bridge.saveDocTocMeta(rf.id, rf.toc_meta).catch(() => {});
      }
    }

    // Annotations union by annotation ID
    for (const ra of remote.annotations || []) {
      if (ra.deleted_at) continue;
      const curLocal = await bridge.loadDocAnns(ra.file_id);
      const mergedAnn = mergeAnnotationDocs(curLocal, ra, meta.annDeletedIds[ra.file_id]);
      await bridge.saveDocAnns(ra.file_id, mergedAnn, { skipSyncMark: true });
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
    await writeMeta(meta);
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
    for (const q of [profRes, uRes, lRes, tRes, fRes, aRes, rRes]) {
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
      aiChats: (aiRes && !aiRes.error && Array.isArray(aiRes.data)) ? aiRes.data : []
    };
  }

  async function refreshServerQuota(client) {
    try {
      if (!client || typeof client.rpc !== 'function') return;
      const { data, error } = await client.rpc('get_storage_quota_status');
      if (!error && data && cachedState) {
        cachedState.subscriptionTier = data.subscription_tier || cachedState.subscriptionTier || 'free';
        cachedState.quotaBytes = Number(data.quota_bytes) || cachedState.quotaBytes || DEFAULT_QUOTA_BYTES;
        cachedState.serverUsedBytes = Number(data.used_bytes);
        await writeMeta(cachedState);
      }
    } catch (e) {}
  }

  async function pushRowsWithDeadLetter(meta, bucket, rows, upsertBatchFn, upsertSingleFn) {
    if (!rows.length) {
      if (Array.isArray(meta.dirty[bucket])) meta.dirty[bucket] = [];
      return;
    }
    try {
      const { error } = await withTimeout(upsertBatchFn(rows), SYNC_TIMEOUT_MS, `Sync ${bucket}`);
      if (!error) {
        for (const r of rows) {
          if (meta.retryCounts) delete meta.retryCounts[`${bucket}:${r.id || r.file_id}`];
        }
        if (Array.isArray(meta.dirty[bucket])) meta.dirty[bucket] = [];
        return;
      }
      throw error;
    } catch (batchErr) {
      const stillDirty = [];
      for (const r of rows) {
        const rid = r.id || r.file_id;
        try {
          const { error } = await withTimeout(upsertSingleFn(r), SYNC_TIMEOUT_MS, `Sync ${bucket}`);
          if (error) throw error;
          if (meta.retryCounts) delete meta.retryCounts[`${bucket}:${rid}`];
        } catch (itemErr) {
          const moved = recordItemFailureOrDeadLetter(meta, `${bucket}:${rid}`, bucket, rid, itemErr);
          if (!moved && rid) stillDirty.push(rid);
        }
      }
      if (Array.isArray(meta.dirty[bucket])) meta.dirty[bucket] = stillDirty;
    }
  }

  async function pushDirtyAndEvents(client, userId, forceAll) {
    if (!bridge) return;
    const meta = await readMeta();
    const S = bridge.getState();
    const nowIso = new Date().toISOString();

    // 1. Profile (lightweight settings & last pointer)
    if (forceAll || meta.dirty.profile) {
      const profPayload = {
        user_id: userId,
        display_name: meta.userName || '',
        email: meta.userEmail || '',
        avatar_url: meta.avatarUrl || '',
        dwell_min: S.settings.dwellMin || 15,
        sound: S.settings.sound || 'system',
        vibrate: S.settings.vibrate || 'default',
        snooze_min: S.settings.snoozeMin || 5,
        theme: S.settings.theme || 'hunter',
        last_file_id: S.last && S.last.id ? S.last.id : null,
        sample_cleared: !S.sample,
        onboarding_completed: !!localStorage.getItem('reading-tracker.onboarding.v2'),
        storage_provider: meta.storageProvider || 'supabase',
        updated_at: nowIso
      };
      try {
        const { error } = await withTimeout(client.from('user_profiles').upsert(profPayload, { onConflict: 'user_id' }), SYNC_TIMEOUT_MS, 'Sync profile');
        if (error) throw error;
        meta.dirty.profile = false;
        if (meta.retryCounts) delete meta.retryCounts.profile;
      } catch (err) {
        if (recordItemFailureOrDeadLetter(meta, 'profile', 'profile', userId, err)) {
          meta.dirty.profile = false;
        }
      }
    }

    // 2. Units + links
    const unitRows = [];
    const linkRows = [];
    for (const u of S.units || []) {
      if (forceAll || meta.dirty.units.includes(u.id)) {
        unitRows.push({
          id: u.id, user_id: userId, name: u.name, color: u.c,
          semester: u.semester || '',
          keywords: Array.isArray(u.kw) ? u.kw : [], note: u.note || '',
          last_device_id: meta.deviceId, updated_at: nowIso, deleted_at: null
        });
        for (const lk of u.links || []) {
          linkRows.push({
            id: lk.id, user_id: userId, unit_id: u.id, title: lk.title, url: lk.url,
            last_device_id: meta.deviceId, updated_at: nowIso, deleted_at: null
          });
        }
      }
    }
    await pushRowsWithDeadLetter(
      meta, 'units', unitRows,
      (rows) => client.from('units').upsert(rows, { onConflict: 'id' }),
      (row) => client.from('units').upsert(row, { onConflict: 'id' })
    );
    if (linkRows.length) {
      await withTimeout(client.from('unit_links').upsert(linkRows, { onConflict: 'id' }), SYNC_TIMEOUT_MS, 'Sync unit links').catch(() => {});
    }
    meta.dirty.links = [];

    // 3. Topics (including note & objectives)
    const topicRows = [];
    const baseSet = new Set(meta.dirty.topicBases || []);
    for (const t of S.topics || []) {
      if (forceAll || meta.dirty.topics.includes(t.id) || baseSet.has(t.id)) {
        const tc = meta.topicCounters[t.id] || { baseReads: t.reads || 0, deviceCounts: {} };
        const row = {
          id: t.id, user_id: userId, unit_id: t.unit, name: t.name,
          subtopics: Array.isArray(t.subtopics) ? t.subtopics : [],
          objectives: Array.isArray(t.objectives) ? t.objectives : [],
          note: t.note || '',
          last_read_at: t.last || null,
          last_device_id: meta.deviceId,
          updated_at: nowIso,
          deleted_at: null
        };
        if (forceAll || baseSet.has(t.id)) {
          row.base_reads = Math.max(0, Number(tc.baseReads) || 0);
          row.reads = Math.max(0, Number(t.reads) || 0);
        }
        topicRows.push(row);
      }
    }
    await pushRowsWithDeadLetter(
      meta, 'topics', topicRows,
      (rows) => client.from('topics').upsert(rows, { onConflict: 'id' }),
      (row) => client.from('topics').upsert(row, { onConflict: 'id' })
    );
    meta.dirty.topicBases = [];

    if (meta.readEvents.length && typeof client.rpc === 'function') {
      const remaining = [];
      for (const ev of meta.readEvents) {
        try {
          const { error } = await withTimeout(client.rpc('apply_topic_read_event', {
            p_event_id: ev.eventId,
            p_topic_id: ev.topicId,
            p_device_id: ev.deviceId,
            p_delta: ev.delta,
            p_occurred_at: ev.occurredAt
          }), SYNC_TIMEOUT_MS, 'Sync read event');
          if (error) throw error;
          if (meta.retryCounts) delete meta.retryCounts[`readEvent:${ev.eventId}`];
        } catch (err) {
          const moved = recordItemFailureOrDeadLetter(meta, `readEvent:${ev.eventId}`, 'readEvents', ev.eventId, err);
          if (!moved) remaining.push(ev);
        }
      }
      meta.readEvents = remaining;
    }

    // 4. Lightweight study file index, reading progress, bookmarks & TOC meta (never binaries)
    const fileRows = [];
    for (const f of S.files || []) {
      if (forceAll || meta.dirty.files.includes(f.id)) {
        const cf = meta.cloudFiles[f.id] || null;
        let tocMeta = null;
        if (bridge.loadDocTocMeta) {
          const tm = await bridge.loadDocTocMeta(f.id).catch(() => null);
          if (tm && (tm.manualOffset !== null || (tm.manualItems && tm.manualItems.length))) {
            tocMeta = { manualOffset: tm.manualOffset, manualItems: tm.manualItems || [] };
          }
        }
        fileRows.push({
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
          last_device_id: meta.deviceId,
          updated_at: nowIso,
          deleted_at: null
        });
      }
    }
    await pushRowsWithDeadLetter(
      meta, 'files', fileRows,
      (rows) => client.from('study_files').upsert(rows, { onConflict: 'id' }),
      (row) => client.from('study_files').upsert(row, { onConflict: 'id' })
    );

    // 5. PDF Annotations
    const annIds = forceAll ? (S.files || []).map((f) => f.id) : [...meta.dirty.annotations];
    const remainingAnns = [];
    for (const fid of annIds) {
      const doc = await bridge.loadDocAnns(fid);
      const hasPages = doc && doc.pages && Object.keys(doc.pages).length > 0;
      const tombstones = meta.annDeletedIds[fid] || [];
      if (hasPages || tombstones.length) {
        try {
          const { error } = await withTimeout(client.from('file_annotations').upsert({
            file_id: fid,
            user_id: userId,
            pages: doc.pages || {},
            deleted_ids: tombstones,
            last_device_id: meta.deviceId,
            updated_at: nowIso,
            deleted_at: null
          }, { onConflict: 'file_id' }), SYNC_TIMEOUT_MS, 'Sync annotations');
          if (error) throw error;
          if (meta.retryCounts) delete meta.retryCounts[`annotations:${fid}`];
        } catch (err) {
          const moved = recordItemFailureOrDeadLetter(meta, `annotations:${fid}`, 'annotations', fid, err);
          if (!moved) remainingAnns.push(fid);
        }
      }
    }
    meta.dirty.annotations = remainingAnns;

    // 6. Reminders
    const remRows = [];
    for (const r of S.reminders || []) {
      if (forceAll || meta.dirty.reminders.includes(r.id)) {
        remRows.push({
          id: r.id, user_id: userId, title: r.title, when_ms: r.when, repeat: r.repeat || 'none',
          kind: r.kind || 'reminder', unit_id: r.unit || null, smart: !!r.smart, enabled: !!r.enabled,
          days: Array.isArray(r.days) ? r.days : null,
          interval_days: r.intervalDays || null,
          snooze_until_ms: r.snoozeUntil || 0,
          sound: r.sound || 'inherit',
          vibrate: r.vibrate || 'default',
          snooze_min: r.snoozeMin || 5,
          last_fired_due_ms: r.lastFiredDue || null,
          last_device_id: meta.deviceId, updated_at: nowIso, deleted_at: null
        });
      }
    }
    await pushRowsWithDeadLetter(
      meta, 'reminders', remRows,
      (rows) => client.from('reminders').upsert(rows, { onConflict: 'id' }),
      (row) => client.from('reminders').upsert(row, { onConflict: 'id' })
    );

    // 7. AI Tutor Conversations (including quiz scores & answers)
    if (bridge.loadAiConversations) {
      const convs = await bridge.loadAiConversations().catch(() => []);
      const dirtyAi = forceAll ? convs.map((c) => c.id) : (meta.dirty.aiChats || []);
      const aiRows = [];
      for (const conv of convs) {
        if (dirtyAi.includes(conv.id)) {
          aiRows.push({
            id: conv.id,
            user_id: userId,
            file_id: conv.fileId || null,
            unit_id: conv.unitId || null,
            title: String(conv.title || 'Study conversation').slice(0, 120),
            messages: Array.isArray(conv.messages) ? conv.messages : [],
            last_device_id: meta.deviceId,
            updated_at: conv.updatedAt ? new Date(conv.updatedAt).toISOString() : nowIso,
            deleted_at: null
          });
        }
      }
      await pushRowsWithDeadLetter(
        meta, 'aiChats', aiRows,
        (rows) => client.from('ai_conversations').upsert(rows, { onConflict: 'id' }),
        (row) => client.from('ai_conversations').upsert(row, { onConflict: 'id' })
      );
    } else {
      meta.dirty.aiChats = [];
    }

    // 8. Deletes (soft tombstones, batched per table with dead-letter protection)
    if (meta.deletes.length) {
      const byTable = new Map();
      for (const delItem of meta.deletes) {
        if (!delItem || !delItem.table || !delItem.id) continue;
        if (!byTable.has(delItem.table)) byTable.set(delItem.table, []);
        byTable.get(delItem.table).push(delItem);
      }
      const left = [];
      for (const [tbl, items] of byTable.entries()) {
        const keyCol = tbl === 'file_annotations' ? 'file_id' : 'id';
        for (let i = 0; i < items.length; i += 100) {
          const chunk = items.slice(i, i + 100);
          const ids = chunk.map((x) => x.id);
          const delTs = chunk[chunk.length - 1].deletedAt || nowIso;
          try {
            const { error } = await withTimeout(client.from(tbl).update({ deleted_at: delTs }).in(keyCol, ids).eq('user_id', userId), SYNC_TIMEOUT_MS, `Sync delete ${tbl}`);
            if (error) throw error;
            for (const x of chunk) { if (meta.retryCounts) delete meta.retryCounts[`delete:${tbl}:${x.id}`]; }
          } catch (err) {
            for (const x of chunk) {
              const moved = recordItemFailureOrDeadLetter(meta, `delete:${tbl}:${x.id}`, 'deletes', `${tbl}:${x.id}`, err);
              if (!moved) left.push(x);
            }
          }
        }
      }
      meta.deletes = left;
    }

    await writeMeta(meta);
  }

  async function applyRemoteDeltas(remote) {
    if (!bridge) return;
    const S = bridge.getState();
    const meta = await readMeta();
    const edited = meta.editedAt || { profile: 0, units: {}, topics: {}, reminders: {}, files: {}, aiChats: {} };
    const tsMs = (iso) => { const t = iso ? new Date(iso).getTime() : 0; return Number.isFinite(t) ? t : 0; };
    const pendingDeletes = new Set((meta.deletes || []).map((d) => `${d.table}:${d.id}`));
    const deletedUnitIds = new Set(
      (meta.deletes || []).filter((d) => d.table === 'units').map((d) => d.id)
    );
    for (const ru of remote.units || []) {
      if (ru.deleted_at) {
        const lTime = edited.units[ru.id] || 0;
        if (!(meta.dirty.units.includes(ru.id) && lTime > tsMs(ru.deleted_at))) {
          deletedUnitIds.add(ru.id);
        }
      }
    }
    let changed = false;

    if (remote.profile) {
      if (remote.profile.subscription_tier) meta.subscriptionTier = remote.profile.subscription_tier;
      if (remote.profile.storage_quota_bytes) meta.quotaBytes = Number(remote.profile.storage_quota_bytes) || DEFAULT_QUOTA_BYTES;
      if (!meta.dirty.profile) {
        const rProfMs = tsMs(remote.profile.server_updated_at || remote.profile.updated_at);
        if (rProfMs > (edited.profile || 0)) {
          if (remote.profile.dwell_min) S.settings.dwellMin = remote.profile.dwell_min;
          if (remote.profile.sound) S.settings.sound = remote.profile.sound;
          if (remote.profile.vibrate) S.settings.vibrate = remote.profile.vibrate;
          if (remote.profile.snooze_min) S.settings.snoozeMin = remote.profile.snooze_min;
          if (remote.profile.theme) S.settings.theme = remote.profile.theme;
          if (remote.profile.display_name) meta.userName = remote.profile.display_name;
          if (remote.profile.storage_provider) meta.storageProvider = remote.profile.storage_provider;
          if (remote.profile.last_file_id && (!S.last || !S.last.id) && S.files.some((f) => f.id === remote.profile.last_file_id)) {
            S.last = { id: remote.profile.last_file_id, at: Date.now() };
          }
          if (remote.profile.onboarding_completed) {
            try { localStorage.setItem('reading-tracker.onboarding.v2', '1'); } catch (e) {}
          }
          changed = true;
        }
      }
    }

    for (const ru of remote.units || []) {
      if (pendingDeletes.has(`units:${ru.id}`)) continue;
      const rTime = tsMs(ru.server_updated_at || ru.updated_at);
      const lTime = edited.units[ru.id] || 0;
      if (ru.deleted_at) {
        if (meta.dirty.units.includes(ru.id) && lTime > tsMs(ru.deleted_at)) continue;
        const before = S.units.length;
        const beforeT = S.topics.length;
        S.units = S.units.filter((u) => u.id !== ru.id);
        S.topics = S.topics.filter((t) => t.unit !== ru.id);
        S.files.forEach((f) => { if (f.unit === ru.id) { f.unit = null; f.topicId = null; } });
        S.reminders.forEach((r) => { if (r.unit === ru.id) r.unit = ''; });
        if (S.units.length !== before || S.topics.length !== beforeT) changed = true;
        continue;
      }
      const ex = S.units.find((u) => u.id === ru.id);
      if (!ex) {
        S.units.push({ id: ru.id, name: ru.name, c: ru.color, ...(ru.semester ? { semester: ru.semester } : {}), kw: ru.keywords || [], note: ru.note || '', links: [] });
        changed = true;
      } else if (!meta.dirty.units.includes(ru.id)) {
        ex.name = ru.name;
        ex.c = ru.color;
        if (ru.semester) ex.semester = ru.semester; else delete ex.semester;
        ex.kw = ru.keywords || [];
        ex.note = ru.note || '';
        changed = true;
      } else {
        ex.kw = [...new Set([...(ex.kw || []), ...(ru.keywords || [])])];
        if (ru.note && ru.note.trim() && (ex.note || '').trim() && ru.note.trim() !== ex.note.trim()) {
          if (ru.note.includes(ex.note.trim())) {
            ex.note = ru.note;
            changed = true;
          } else if (!ex.note.includes(ru.note.trim())) {
            ex.note = rTime > lTime
              ? `${ru.note}\n\n--- Local edit ---\n${ex.note}`
              : `${ex.note}\n\n--- Other device edit ---\n${ru.note}`;
            changed = true;
          }
        } else if (rTime > lTime) {
          ex.name = ru.name; ex.c = ru.color;
          if (ru.semester) ex.semester = ru.semester;
          if (ru.note) ex.note = ru.note;
          changed = true;
        }
      }
    }

    for (const rl of remote.links || []) {
      if (pendingDeletes.has(`unit_links:${rl.id}`) || deletedUnitIds.has(rl.unit_id)) continue;
      const u = S.units.find((x) => x.id === rl.unit_id);
      if (!u) continue;
      u.links = Array.isArray(u.links) ? u.links : [];
      if (rl.deleted_at) {
        const before = u.links.length;
        u.links = u.links.filter((k) => k.id !== rl.id);
        if (u.links.length !== before) changed = true;
        continue;
      }
      const exLk = u.links.find((k) => k.id === rl.id);
      if (!exLk) { u.links.push({ id: rl.id, title: rl.title, url: rl.url }); changed = true; }
      else if (exLk.title !== rl.title || exLk.url !== rl.url) { exLk.title = rl.title; exLk.url = rl.url; changed = true; }
    }

    for (const rt of remote.topics || []) {
      if (pendingDeletes.has(`topics:${rt.id}`) || deletedUnitIds.has(rt.unit_id)) continue;
      if (rt.deleted_at) {
        const lTime = edited.topics[rt.id] || 0;
        if (meta.dirty.topics.includes(rt.id) && lTime > tsMs(rt.deleted_at)) continue;
        const before = S.topics.length;
        S.topics = S.topics.filter((t) => t.id !== rt.id);
        S.files.forEach((f) => { if (f.topicId === rt.id) f.topicId = null; });
        if (S.topics.length !== before) changed = true;
        continue;
      }
      const rDevCounts = (rt.device_counts && typeof rt.device_counts === 'object') ? rt.device_counts : {};
      const localTc = meta.topicCounters[rt.id] || { baseReads: 0, deviceCounts: {} };
      const mergedDevCounts = { ...rDevCounts };
      for (const [dId, cnt] of Object.entries(localTc.deviceCounts || {})) {
        mergedDevCounts[dId] = Math.max(Number(mergedDevCounts[dId]) || 0, Number(cnt) || 0);
      }
      const devSum = Object.values(mergedDevCounts).reduce((a, b) => a + (Number(b) || 0), 0);
      const baseReads = Math.max(Number(rt.base_reads) || 0, Number(localTc.baseReads) || 0);
      let computedReads = Math.max(Number(rt.reads) || 0, baseReads + devSum);
      meta.topicCounters[rt.id] = { baseReads, deviceCounts: mergedDevCounts };

      const rSubs = Array.isArray(rt.subtopics) ? rt.subtopics : [];
      const rObjs = Array.isArray(rt.objectives) ? rt.objectives : [];
      let ex = S.topics.find((t) => t.id === rt.id);
      if (!ex) {
        const dup = S.topics.find((t) => t.unit === rt.unit_id && normName(t.name) === normName(rt.name));
        if (dup) {
          const oldId = dup.id;
          computedReads = Math.max(computedReads, Number(dup.reads) || 0);
          dup.id = rt.id;
          dup.reads = computedReads;
          dup.last = Math.max(dup.last || 0, rt.last_read_at || 0) || null;
          S.files.forEach((f) => { if (f.topicId === oldId) { f.topicId = rt.id; addDirty(meta, 'files', f.id); } });
          meta.readEvents.forEach((ev) => { if (ev.topicId === oldId) ev.topicId = rt.id; });
          meta.dirty.topics = meta.dirty.topics.filter((id) => id !== oldId);
          const dupSubs = Array.isArray(dup.subtopics) ? dup.subtopics : [];
          const seenS = new Set(dupSubs.map(normName));
          const mergedSubs = [...dupSubs, ...rSubs.filter((s) => !seenS.has(normName(s)))];
          if (mergedSubs.length) dup.subtopics = mergedSubs;
          if (rt.note && (!dup.note || !dup.note.trim())) dup.note = rt.note;
          meta.topicCounters[rt.id].baseReads = Math.max(meta.topicCounters[rt.id].baseReads, computedReads - devSum);
          addDirty(meta, 'topicBases', rt.id);
          addDirty(meta, 'topics', rt.id);
          changed = true;
          continue;
        }
        S.topics.push({
          id: rt.id, unit: rt.unit_id, name: rt.name,
          ...(rSubs.length ? { subtopics: rSubs } : {}),
          ...(rObjs.length ? { objectives: rObjs } : {}),
          ...(rt.note ? { note: rt.note } : {}),
          reads: computedReads, last: rt.last_read_at || null
        });
        changed = true;
      } else {
        const lSubs = Array.isArray(ex.subtopics) ? ex.subtopics : [];
        const seenS = new Set(lSubs.map(normName));
        const mergedSubs = [...lSubs, ...rSubs.filter((s) => !seenS.has(normName(s)))];
        const lObjs = Array.isArray(ex.objectives) ? ex.objectives : [];
        const seenO = new Set(lObjs.map(normName));
        const mergedObjs = [...lObjs, ...rObjs.filter((o) => !seenO.has(normName(o)))];
        const rTime = tsMs(rt.server_updated_at || rt.updated_at);
        const lTime = edited.topics[rt.id] || 0;
        if (!meta.dirty.topics.includes(rt.id) || rTime > lTime) {
          ex.name = rt.name;
          ex.unit = rt.unit_id;
        }
        if (rt.note !== undefined) {
          if (!meta.dirty.topics.includes(rt.id)) {
            if ((ex.note || '') !== (rt.note || '')) { ex.note = rt.note || ''; changed = true; }
          } else if (rt.note && rt.note.trim() && (ex.note || '').trim() && rt.note.trim() !== ex.note.trim()) {
            if (rt.note.includes(ex.note.trim())) ex.note = rt.note;
            else if (!ex.note.includes(rt.note.trim())) {
              ex.note = rTime > lTime ? `${rt.note}\n\n--- Local edit ---\n${ex.note}` : `${ex.note}\n\n--- Other device edit ---\n${rt.note}`;
            }
          } else if (rTime > lTime && rt.note) {
            ex.note = rt.note;
          }
        }
        if (mergedSubs.length) ex.subtopics = mergedSubs;
        if (mergedObjs.length) ex.objectives = mergedObjs;
        ex.reads = computedReads;
        ex.last = Math.max(ex.last || 0, rt.last_read_at || 0) || null;
        changed = true;
      }
    }

    for (const rf of remote.files || []) {
      if (pendingDeletes.has(`study_files:${rf.id}`)) continue;
      if (rf.deleted_at) {
        const before = S.files.length;
        S.files = S.files.filter((f) => f.id !== rf.id);
        delete meta.cloudFiles[rf.id];
        if (S.files.length !== before) changed = true;
        continue;
      }
      if (rf.storage_path || rf.drive_file_id) {
        meta.cloudFiles[rf.id] = {
          storagePath: rf.storage_path || '',
          driveFileId: rf.drive_file_id || '',
          storageProvider: rf.storage_provider || 'supabase',
          sizeBytes: rf.size_bytes || 0,
          sha256: rf.sha256 || '',
          syncedAt: Date.now()
        };
      } else {
        delete meta.cloudFiles[rf.id];
      }
      const rPosTs = tsMs(rf.pos_updated_at || rf.server_updated_at || rf.updated_at);
      const ex = S.files.find((f) => f.id === rf.id);
      if (!ex) {
        const bms = Array.isArray(rf.bookmarks) ? rf.bookmarks : [];
        S.files.push({
          id: rf.id, name: rf.name, path: rf.name, folderId: null,
          unit: rf.unit_id || null, topicId: rf.topic_id || null,
          size: rf.size_bytes || 0, lastModified: rf.last_modified_ms || Date.now(),
          type: rf.mime_type || '', source: 'cloud',
          cloudPath: rf.storage_path || '',
          driveFileId: rf.drive_file_id || '',
          pos: rf.pos || undefined,
          posUpdatedAt: rPosTs,
          ...(bms.length ? { bookmarks: bms } : {}),
          progressMs: rf.progress_ms || 0
        });
        if (rf.toc_meta && bridge.saveDocTocMeta) {
          await bridge.saveDocTocMeta(rf.id, rf.toc_meta).catch(() => {});
        }
        changed = true;
      } else {
        if ((rf.drive_file_id || '') !== (ex.driveFileId || '')) { ex.driveFileId = rf.drive_file_id || ''; changed = true; }
        if ((rf.storage_path || '') !== (ex.cloudPath || '')) { ex.cloudPath = rf.storage_path || ''; changed = true; }
        const lPosTs = Number(ex.posUpdatedAt) || (edited.files && edited.files[rf.id]) || 0;
        if (!meta.dirty.files.includes(rf.id)) {
          if ((ex.unit || null) !== (rf.unit_id || null)) { ex.unit = rf.unit_id || null; changed = true; }
          if ((ex.topicId || null) !== (rf.topic_id || null)) { ex.topicId = rf.topic_id || null; changed = true; }
        }
        if (rf.pos && (!ex.pos || rPosTs > lPosTs)) {
          ex.pos = rf.pos;
          ex.posUpdatedAt = rPosTs;
          changed = true;
        }
        if (Array.isArray(rf.bookmarks) && rf.bookmarks.length) {
          ex.bookmarks = mergeBookmarksList(ex.bookmarks, rf.bookmarks);
          changed = true;
        }
        if (rf.toc_meta && bridge.loadDocTocMeta && bridge.saveDocTocMeta) {
          const curToc = await bridge.loadDocTocMeta(rf.id).catch(() => null);
          const mergedItems = mergeBookmarksList(curToc && curToc.manualItems, rf.toc_meta.manualItems);
          await bridge.saveDocTocMeta(rf.id, {
            ...(curToc || {}),
            manualOffset: (curToc && typeof curToc.manualOffset === 'number') ? curToc.manualOffset : rf.toc_meta.manualOffset,
            manualItems: mergedItems
          }).catch(() => {});
        }
        if ((rf.progress_ms || 0) > (ex.progressMs || 0) && !meta.dirty.files.includes(rf.id)) {
          ex.progressMs = rf.progress_ms || 0;
          changed = true;
        }
      }
    }
    // Restore S.last from remote profile if local doesn't have one
    if (remote.profile && remote.profile.last_file_id && (!S.last || !S.last.id) && S.files.some((f) => f.id === remote.profile.last_file_id)) {
      S.last = { id: remote.profile.last_file_id, at: Date.now() };
      changed = true;
    }

    for (const ra of remote.annotations || []) {
      if (ra.deleted_at || pendingDeletes.has(`file_annotations:${ra.file_id}`)) continue;
      const cur = await bridge.loadDocAnns(ra.file_id);
      const merged = mergeAnnotationDocs(cur, ra, meta.annDeletedIds[ra.file_id]);
      await bridge.saveDocAnns(ra.file_id, merged, { skipSyncMark: true });
    }

    for (const rr of remote.reminders || []) {
      if (pendingDeletes.has(`reminders:${rr.id}`)) continue;
      if (rr.deleted_at) {
        const lTime = (edited.reminders && edited.reminders[rr.id]) || 0;
        if (meta.dirty.reminders.includes(rr.id) && lTime > tsMs(rr.deleted_at)) continue;
        S.reminders = S.reminders.filter((r) => r.id !== rr.id);
        changed = true;
        continue;
      }
      const ex = S.reminders.find((r) => r.id === rr.id);
      const nextRec = {
        id: rr.id, title: rr.title, when: rr.when_ms, repeat: rr.repeat || 'none',
        kind: rr.kind || 'reminder', unit: rr.unit_id || '', smart: !!rr.smart, enabled: !!rr.enabled,
        sound: rr.sound || 'inherit', vibrate: rr.vibrate || 'default', snoozeMin: rr.snooze_min || 5
      };
      if (Array.isArray(rr.days) && rr.days.length) nextRec.days = rr.days;
      if (rr.interval_days) nextRec.intervalDays = rr.interval_days;
      if (rr.snooze_until_ms) nextRec.snoozeUntil = rr.snooze_until_ms;
      if (rr.last_fired_due_ms) nextRec.lastFiredDue = rr.last_fired_due_ms;
      if (!ex) {
        if (!S.reminders.some((lr) => normName(lr.title) === normName(nextRec.title) && lr.when === nextRec.when)) {
          S.reminders.push(nextRec);
          changed = true;
        }
      } else {
        const rTime = tsMs(rr.server_updated_at || rr.updated_at);
        const lTime = (edited.reminders && edited.reminders[rr.id]) || 0;
        if (!meta.dirty.reminders.includes(rr.id) || rTime > lTime) {
          Object.assign(ex, nextRec);
          changed = true;
        }
      }
    }

    if (remote.aiChats && bridge.mergeRemoteAiConversations) {
      await bridge.mergeRemoteAiConversations(remote.aiChats, { replace: false });
    }

    await writeMeta(meta);
    if (changed) bridge.onSyncedStateChange();
  }

  // ---- New Device Login Security Registration & Alerts ----
  async function registerCurrentDevice(client, userId) {
    try {
      const meta = await readMeta();
      if (meta.deviceRegisteredForUser === userId) return null;
      if (typeof client.rpc !== 'function') return null;
      const info = detectDeviceDetails();
      const { data, error } = await client.rpc('register_device_login', {
        p_device_id: meta.deviceId,
        p_device_name: info.deviceName,
        p_platform: info.platform,
        p_os: info.os,
        p_push_token: null,
        p_push_provider: null
      });
      if (!error && data) {
        meta.deviceRegisteredForUser = userId;
        await writeMeta(meta);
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
      const meta = await readMeta();
      const { data, error } = await client
        .from('device_login_alerts')
        .select('*')
        .eq('user_id', userId)
        .neq('new_device_id', meta.deviceId)
        .is('acknowledged_at', null)
        .order('occurred_at', { ascending: false })
        .limit(5);
      if (error || !Array.isArray(data) || !data.length) return [];
      const seen = new Set(meta.seenAlertIds || []);
      const fresh = data.filter((a) => !seen.has(a.id));
      if (fresh.length) {
        meta.seenAlertIds = [...new Set([...(meta.seenAlertIds || []), ...fresh.map((a) => a.id)])].slice(-100);
        await writeMeta(meta);
        if (bridge && bridge.onDeviceLoginAlerts) bridge.onDeviceLoginAlerts(fresh);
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
    for (const dl of meta.deadLetter) {
      if (!dl || !dl.bucket) continue;
      if (dl.bucket === 'profile') meta.dirty.profile = true;
      else if (Array.isArray(meta.dirty[dl.bucket]) && dl.id && !meta.dirty[dl.bucket].includes(dl.id)) {
        meta.dirty[dl.bucket].push(dl.id);
      }
    }
    meta.deadLetter = [];
    meta.retryCounts = {};
  }

  async function syncNow(opts) {
    if (!isConfigured()) { syncState = 'idle'; return { ok: false, reason: 'not-configured' }; }
    const meta = await readMeta();
    if (!meta.userId) { syncState = 'idle'; return { ok: false, reason: 'guest' }; }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      lastSyncError = 'Offline — saved on this device';
      syncState = 'error';
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
      return { ok: false, reason: 'offline', error: lastSyncError };
    }
    if (syncBusy) return { ok: false, reason: 'busy' };
    clearTimeout(syncRetryTimer); syncRetryTimer = 0;
    if (opts && opts.retryDeadLetter) {
      syncRetryAttempt = 0;
      requeueDeadLetterItems(meta);
      await writeMeta(meta);
    }
    syncBusy = true;
    syncState = 'syncing';
    lastSyncError = '';
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
    try {
      const client = await getClient();
      if (!client) { syncState = 'idle'; return { ok: false, reason: 'not-configured' }; }
      const session = await withTimeout(requireValidSession(client), SYNC_TIMEOUT_MS, 'Session check');
      const userId = session.user.id;
      meta.userId = userId;
      await withTimeout(ensureUserProfile(client, session.user), SYNC_TIMEOUT_MS, 'Profile check');
      const forceAll = !!(opts && opts.forceAll);
      // Lightweight JSON metadata sync only (never blocks on binary PDF uploads)
      const remote = await pullAllRemote(client, userId);
      await applyRemoteDeltas(remote);
      await pushDirtyAndEvents(client, userId, forceAll);
      await withTimeout(refreshServerQuota(client), SYNC_TIMEOUT_MS, 'Quota check').catch(() => {});
      await withTimeout(registerCurrentDevice(client, userId), SYNC_TIMEOUT_MS, 'Device check').catch(() => {});
      await withTimeout(checkDeviceLoginAlerts(client, userId), SYNC_TIMEOUT_MS, 'Alert check').catch(() => {});
      meta.lastPullAt = new Date().toISOString();
      lastSyncAt = Date.now();
      syncRetryAttempt = 0;
      syncState = 'synced';
      await writeMeta(meta);
      return { ok: true, at: lastSyncAt };
    } catch (e) {
      lastSyncError = friendlyError(e, 'Could not sync right now. Changes are saved on this device.');
      syncState = 'error';
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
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

  async function uploadToGoogleDrive(rec, bytes) {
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
      body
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

  function pauseUpload(fileId) {
    const ctrl = uploadControllers.get(fileId);
    if (!ctrl) return false;
    ctrl.mode = 'pause';
    try { ctrl.abort.abort(); } catch (_) {}
    return true;
  }

  async function cancelUpload(fileId) {
    const ctrl = uploadControllers.get(fileId);
    if (ctrl) {
      ctrl.mode = 'cancel';
      try { ctrl.abort.abort(); } catch (_) {}
    }
    const meta = await readMeta();
    const prev = meta.pendingUploads && meta.pendingUploads[fileId];
    if (prev && prev.tusUrl) {
      try {
        const cfg = getConfig();
        const client = await getClient();
        const sess = await client.auth.getSession();
        const tok = sess && sess.data && sess.data.session && sess.data.session.access_token;
        if (tok) {
          await fetch(prev.tusUrl, {
            method: 'DELETE',
            headers: { 'Tus-Resumable': '1.0.0', Authorization: `Bearer ${tok}`, apikey: cfg.anonKey }
          }).catch(() => {});
        }
      } catch (_) {}
    }
    if (meta.pendingUploads) delete meta.pendingUploads[fileId];
    await writeMeta(meta);
    activeTransfers.delete(fileId);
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

  async function uploadViaTus(cfg, sessionToken, storagePath, fileOrBytes, totalSize, mimeType, fileId, hash, meta, ctrl) {
    const endpoint = `${cfg.url}/storage/v1/upload/resumable`;
    const isBlobLike = fileOrBytes && typeof fileOrBytes.slice === 'function' && !(fileOrBytes instanceof Uint8Array);
    const encB64 = (s) => {
      const u = new TextEncoder().encode(String(s || ''));
      let bin = '';
      u.forEach((b) => { bin += String.fromCharCode(b); });
      return btoa(bin);
    };
    let prev = meta.pendingUploads[fileId];
    let tusUrl = (prev && prev.sha256 === hash && prev.tusUrl) ? prev.tusUrl : '';
    let offset = (prev && prev.sha256 === hash) ? (Number(prev.offset) || 0) : 0;

    if (tusUrl) {
      const headRes = await fetch(tusUrl, {
        method: 'HEAD',
        signal: ctrl && ctrl.abort.signal,
        headers: {
          'Tus-Resumable': '1.0.0',
          Authorization: `Bearer ${sessionToken}`,
          apikey: cfg.anonKey
        }
      }).catch(() => null);
      if (headRes && headRes.ok) {
        offset = parseInt(headRes.headers.get('Upload-Offset') || '0', 10) || 0;
        if (offset > totalSize) { tusUrl = ''; offset = 0; }
      } else {
        tusUrl = '';
        offset = 0;
      }
    }

    if (!tusUrl) {
      const md = [
        `bucketName ${encB64(STORAGE_BUCKET)}`,
        `objectName ${encB64(storagePath)}`,
        `contentType ${encB64(mimeType || 'application/octet-stream')}`,
        `cacheControl ${encB64('3600')}`
      ].join(',');
      const createRes = await fetch(endpoint, {
        method: 'POST',
        signal: ctrl && ctrl.abort.signal,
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
      meta.pendingUploads[fileId] = { tusUrl, offset: 0, storagePath, sizeBytes: totalSize, sha256: hash, updatedAt: Date.now() };
      await writeMeta(meta);
    }

    while (offset < totalSize) {
      if (ctrl && ctrl.abort.signal.aborted) {
        const err = new Error(ctrl.mode === 'pause' ? `Upload paused at ${Math.round((offset / Math.max(1, totalSize)) * 100)}%` : 'Upload cancelled');
        err.name = ctrl.mode === 'pause' ? 'PauseError' : 'AbortError';
        throw err;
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
          patchRes = await fetch(tusUrl, {
            method: 'PATCH',
            signal: ctrl && ctrl.abort.signal,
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
          if (ctrl && ctrl.abort.signal.aborted) throw netErr;
          lastErr = netErr;
        }
        if (attempt < 2) await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      }
      if (!patchRes || !patchRes.ok) {
        if (patchRes && patchRes.status === 413) {
          const detail = await readErrorBody(patchRes);
          throw new Error(`Server file-size limit exceeded (HTTP 413): ${detail || 'Upgrade Storage limit to allow larger uploads.'}`);
        }
        const pctNow = Math.round((offset / Math.max(1, totalSize)) * 100);
        throw new Error(`Upload paused at ${pctNow}%${lastErr ? ' (' + (lastErr.message || 'network error') + ')' : ''}`);
      }
      offset = parseInt(patchRes.headers.get('Upload-Offset') || String(end), 10) || end;
      // Persist offset IMMEDIATELY AFTER each chunk succeeds!
      meta.pendingUploads[fileId] = { tusUrl, offset, storagePath, sizeBytes: totalSize, sha256: hash, updatedAt: Date.now() };
      await writeMeta(meta);
      const pct = Math.min(100, Math.round((offset / Math.max(1, totalSize)) * 100));
      activeTransfers.set(fileId, { kind: 'upload', pct, loaded: offset, total: totalSize, status: 'running', error: '' });
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
    }
    return { ok: true };
  }

  async function uploadDocument(fileId) {
    if (!isConfigured()) throw new Error('Cloud sync is not configured.');
    const meta = await readMeta();
    if (!meta.userId) throw new Error('Sign in to upload documents.');
    const S = bridge.getState();
    const rec = S.files.find((f) => f.id === fileId);
    if (!rec) throw new Error('File not found.');
    if (rec.source === 'cloud') throw new Error('Download this file to your device first.');
    const cfg = getConfig();
    const provider = meta.storageProvider || 'supabase';

    if (provider === 'supabase' && (rec.size || 0) > cfg.maxFileBytes) {
      const limMb = Math.round(cfg.maxFileBytes / (1024 * 1024));
      throw new Error(`This file exceeds the current Supabase cloud limit (${limMb} MB). Keep it saved on this device, connect Google Drive, or raise the Supabase plan/bucket limit (up to 1 GB on Pro+).`);
    }

    const client = await getClient();
    const session = await requireValidSession(client);
    const userId = session.user.id;
    meta.userId = userId;
    try { await ensureUserProfile(client, session.user); } catch (e) {}

    if (provider === 'supabase') {
      try { await refreshServerQuota(client); } catch (e) {}
      const usage = getCloudUsage();
      const prevCf = meta.cloudFiles[rec.id];
      if ((!prevCf || !prevCf.storagePath) && usage.usedBytes + (rec.size || 0) > usage.quotaBytes) {
        throw new Error('You have reached your cloud storage quota. Free space, connect Google Drive, or upgrade your plan — local copies stay safe on this device.');
      }
    }

    const file = await bridge.readFileForSync(rec);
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
    let hash = rec.sha256 || '';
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
        const bytesSmall = new Uint8Array(await file.arrayBuffer());
        hash = await sha256Hex(bytesSmall);
      }
      if (hash) rec.sha256 = hash;
    }

    const prevCf = meta.cloudFiles[rec.id];
    if (prevCf && ((provider === 'supabase' && prevCf.storagePath) || (provider === 'google_drive' && prevCf.driveFileId)) && hash && prevCf.sha256 === hash) {
      uploadControllers.delete(fileId);
      activeTransfers.delete(fileId);
      delete meta.pendingUploads[rec.id];
      addDirty(meta, 'files', rec.id);
      await writeMeta(meta);
      return prevCf;
    }

    activeTransfers.set(fileId, { kind: 'upload', pct: 5, loaded: 0, total: totalSize, status: 'running', error: '' });
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();

    let uploadCompleted = false;
    try {
      if (provider === 'google_drive') {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const driveId = await uploadToGoogleDrive(rec, bytes);
        if (!driveId) throw new Error('Google Drive did not return a file ID.');
        delete meta.pendingUploads[rec.id];
        rec.driveFileId = driveId;
        meta.cloudFiles[rec.id] = { storagePath: '', driveFileId: driveId, storageProvider: 'google_drive', sizeBytes: totalSize, sha256: hash, syncedAt: Date.now() };
      } else {
        const safeName = String(rec.name || 'document').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80);
        const storagePath = (prevCf && prevCf.storagePath) || `${userId}/${rec.id}/${hash ? hash.slice(0, 12) + '-' : ''}${safeName}`;
        let usedFallback = true;
        if (totalSize > TUS_CHUNK_BYTES && session.access_token) {
          const tusRes = await uploadViaTus(cfg, session.access_token, storagePath, file, totalSize, rec.type, fileId, hash, meta, ctrl);
          if (tusRes && tusRes.ok) usedFallback = false;
        }
        if (usedFallback) {
          const bytes = totalSize <= 16 * 1024 * 1024 ? new Uint8Array(await file.arrayBuffer()) : file;
          const { error: upErr } = await client.storage.from(STORAGE_BUCKET).upload(storagePath, bytes, {
            contentType: rec.type || 'application/octet-stream',
            upsert: true
          });
          if (upErr) throw upErr;
          activeTransfers.set(fileId, { kind: 'upload', pct: 100, loaded: totalSize, total: totalSize, status: 'running', error: '' });
        }
        delete meta.pendingUploads[rec.id];
        rec.cloudPath = storagePath;
        meta.cloudFiles[rec.id] = { storagePath, driveFileId: '', storageProvider: 'supabase', sizeBytes: totalSize, sha256: hash, syncedAt: Date.now() };
      }

      uploadCompleted = true;
      uploadControllers.delete(fileId);
      addDirty(meta, 'files', rec.id);
      await writeMeta(meta);
      activeTransfers.delete(fileId);
      if (bridge.onSyncedStateChange) bridge.onSyncedStateChange();
      if (bridge.onStatusChange) bridge.onStatusChange();

      try {
        await pushDirtyAndEvents(client, userId, false);
        await refreshServerQuota(client);
      } catch (metaErr) {
        // Upload already finalized to cloudFiles; metadata sync will retry automatically
      }
      return meta.cloudFiles[rec.id];
    } catch (e) {
      uploadControllers.delete(fileId);
      if (uploadCompleted) {
        activeTransfers.delete(fileId);
        if (bridge.onStatusChange) bridge.onStatusChange();
        return meta.cloudFiles[rec.id];
      }
      if (e && e.name === 'AbortError' && ctrl.mode === 'cancel') {
        activeTransfers.delete(fileId);
        delete meta.pendingUploads[rec.id];
        await writeMeta(meta);
        if (bridge && bridge.onStatusChange) bridge.onStatusChange();
        throw new Error('Upload cancelled.');
      }
      const isPaused = e && e.name === 'PauseError';
      const msg = isPaused ? e.message : friendlyError(e, 'Upload failed');
      const curTr = activeTransfers.get(fileId) || { pct: 0, loaded: 0, total: totalSize };
      const rawLoaded = curTr.loaded || 0;
      const safeOffset = rawLoaded >= totalSize ? 0 : rawLoaded;
      meta.pendingUploads[rec.id] = {
        ...(meta.pendingUploads[rec.id] || {}),
        offset: safeOffset,
        sizeBytes: totalSize,
        sha256: hash,
        updatedAt: Date.now()
      };
      await writeMeta(meta);
      activeTransfers.set(fileId, { kind: 'upload', pct: curTr.pct || 0, loaded: safeOffset, total: totalSize, status: isPaused ? 'paused' : 'error', error: msg });
      if (bridge && bridge.onStatusChange) bridge.onStatusChange();
      throw new Error(msg);
    }
  }

  async function autoUploadPending() {
    if (!isConfigured() || uploadQueueBusy || !bridge) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const meta = await readMeta();
    if (!meta.userId) return;
    const S = bridge.getState();
    const cfg = getConfig();
    const provider = meta.storageProvider || 'supabase';
    if (provider === 'google_drive' && !hasGoogleDriveToken()) return;

    const candidates = (S.files || []).filter((f) => {
      if (!f || f.source === 'cloud') return false;
      if (f.source === 'saf' || f.source === 'filehandle' || f.source === 'folderpath' || f.source === 'electron') {
        // Only auto-upload direct local copies (or explicitly uploaded linked files) to preserve user folder expectations and quota
        if (f.source !== 'copy') return false;
      }
      const cf = meta.cloudFiles[f.id];
      if (cf && (cf.storagePath || cf.driveFileId)) return false;
      if (provider === 'supabase' && (f.size || 0) > cfg.maxFileBytes) return false;
      const tr = activeTransfers.get(f.id);
      if (tr && tr.status === 'running') return false;
      return true;
    });
    if (!candidates.length) return;

    uploadQueueBusy = true;
    try {
      for (const rec of candidates) {
        const usage = getCloudUsage();
        if (provider === 'supabase' && usage.usedBytes + (rec.size || 0) > usage.quotaBytes) break;
        try {
          await uploadDocument(rec.id);
        } catch (e) {
          // Stop queue on auth or quota error; continue on single-file read error
          const m = String(e && e.message || '');
          if (m.includes('1 GB') || m.includes('session')) break;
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
    const cf = meta.cloudFiles[fileId] || (rec && (rec.driveFileId || rec.cloudPath) ? { driveFileId: rec.driveFileId || '', storagePath: rec.cloudPath || '', storageProvider: rec.driveFileId ? 'google_drive' : 'supabase' } : null);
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
    const meta = await readMeta();
    const cf = meta.cloudFiles[fileId];
    if (!meta.userId || !cf) return;
    const client = await getClient();
    const session = await requireValidSession(client);
    if (cf.storagePath) {
      const { error } = await client.storage.from(STORAGE_BUCKET).remove([cf.storagePath]);
      if (error) throw error;
    }
    delete meta.cloudFiles[fileId];
    addDirty(meta, 'files', fileId);
    await writeMeta(meta);
    await pushDirtyAndEvents(client, session.user.id, false);
    await refreshServerQuota(client);
    if (bridge.onSyncedStateChange) bridge.onSyncedStateChange();
  }

  async function finishAuthenticatedSession(sessionUser, provider, promptMigrationChoice) {
    const client = await getClient();
    const meta = await readMeta();
    const prevOwner = meta.lastSignedInUserId;
    const switchingAccounts = !!(prevOwner && prevOwner !== sessionUser.id);

    meta.userId = sessionUser.id;
    meta.lastSignedInUserId = sessionUser.id;
    meta.userEmail = sessionUser.email || '';
    meta.lastSignedInEmail = meta.userEmail;
    meta.userName = extractDisplayName(sessionUser) || (switchingAccounts ? '' : meta.userName);
    meta.avatarUrl = extractAvatarUrl(sessionUser);
    meta.provider = provider || (sessionUser.app_metadata && sessionUser.app_metadata.provider) || 'email';
    meta.deviceRegisteredForUser = null;
    await writeMeta(meta);

    await ensureUserProfile(client, sessionUser);
    const remote = await pullAllRemote(client, sessionUser.id);
    if (remote.profile && remote.profile.display_name) {
      meta.userName = remote.profile.display_name;
      await writeMeta(meta);
    }

    const hasCloudData = (remote.units && remote.units.some((u) => !u.deleted_at)) ||
      (remote.topics && remote.topics.some((t) => !t.deleted_at)) ||
      (remote.files && remote.files.some((f) => !f.deleted_at));

    const S = bridge.getState();
    const hasRealLocalData = !S.sample || (S.files && S.files.length > 0) || (S.reminders && S.reminders.length > 0);

    if (switchingAccounts) {
      if (hasRealLocalData && bridge.promptAccountSwitch) {
        const sw = await bridge.promptAccountSwitch({ email: meta.userEmail });
        if (sw === 'cancel') {
          await signOut();
          return { ok: false, cancelled: true };
        }
        if (sw === 'copy' || sw === 'keep-separate') {
          await rekeyLocalStateForNewOwner(S, meta);
          await mergeGuestWithCloud(remote, 'merge');
        } else {
          await mergeGuestWithCloud(remote, 'replace');
        }
      } else {
        await mergeGuestWithCloud(remote, 'replace');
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
      await mergeGuestWithCloud(remote, choice === 'replace' ? 'replace' : 'merge');
    } else if (hasCloudData) {
      // Fresh device still showing sample units -> replace sample data cleanly with cloud account data
      await mergeGuestWithCloud(remote, 'replace');
    }

    await pushDirtyAndEvents(client, sessionUser.id, true);
    await refreshServerQuota(client);
    await registerCurrentDevice(client, sessionUser.id);
    await checkDeviceLoginAlerts(client, sessionUser.id);
    startAlertListeners(client, sessionUser.id);

    lastSyncAt = Date.now();
    lastSyncError = '';
    if (bridge.onStatusChange) bridge.onStatusChange();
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

    const meta = await readMeta();
    const driveOnly = !!(opts && opts.driveOnly);
    if (opts && opts.includeDriveScope) {
      meta.storageProvider = 'google_drive';
      addDirty(meta, 'profile');
    }
    if (driveOnly) {
      await writeMeta(meta);
      if (meta.userId) syncNow({ autoUpload: false }).catch(() => {});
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
      if (tokens.userinfo) {
        if (!meta.userName && tokens.userinfo.name) meta.userName = String(tokens.userinfo.name).slice(0, 80);
        if (!meta.avatarUrl && tokens.userinfo.picture) meta.avatarUrl = String(tokens.userinfo.picture).slice(0, 400);
        await writeMeta(meta);
      }
      return finishAuthenticatedSession(data.user, 'google', promptMigrationChoice);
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
    const meta = await readMeta();
    meta.storageProvider = 'supabase';
    addDirty(meta, 'profile');
    await writeMeta(meta);
    if (meta.userId) await syncNow({ autoUpload: false }).catch(() => {});
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
  }

  async function setStorageProvider(provider) {
    const p = provider === 'google_drive' ? 'google_drive' : 'supabase';
    const meta = await readMeta();
    meta.storageProvider = p;
    addDirty(meta, 'profile');
    await writeMeta(meta);
    if (meta.userId) await syncNow({ autoUpload: false }).catch(() => {});
    if (bridge && bridge.onStatusChange) bridge.onStatusChange();
  }

  async function updateProfileName(name) {
    const clean = String(name || '').trim().slice(0, 80);
    const meta = await readMeta();
    meta.userName = clean;
    addDirty(meta, 'profile');
    await writeMeta(meta);
    if (meta.userId) await syncNow({ autoUpload: false }).catch(() => {});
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
    if (data && data.user && cachedState) {
      cachedState.userId = data.user.id;
      cachedState.userEmail = data.user.email || cachedState.userEmail;
      await writeMeta(cachedState);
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
              const m = await readMeta();
              m.userId = data.user.id; m.userEmail = data.user.email || '';
              await writeMeta(m);
            }
            if (bridge && bridge.onRecoveryRequested) bridge.onRecoveryRequested();
            if (bridge && bridge.onStatusChange) bridge.onStatusChange();
            return true;
          }
          if (data && data.user) {
            const hasProvToken = !!(providerToken || (data.session && data.session.provider_token));
            if (intent && intent.includeDriveScope) {
              if (!hasProvToken && !hasGoogleDriveToken()) {
                throw new Error('Google did not grant Drive permission. Tap Connect Google Drive again and allow Drive access.');
              }
              const mDrive = await readMeta();
              mDrive.storageProvider = 'google_drive';
              addDirty(mDrive, 'profile');
              await writeMeta(mDrive);
            }
            if (intent && intent.driveOnly && intent.prevUserId && data.user.id === intent.prevUserId) {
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
              const m = await readMeta();
              m.userId = data.user.id; m.userEmail = data.user.email || '';
              await writeMeta(m);
            }
            if (bridge && bridge.onRecoveryRequested) bridge.onRecoveryRequested();
            if (bridge && bridge.onStatusChange) bridge.onStatusChange();
            return true;
          }
          if (data && data.user) {
            if (intent && intent.includeDriveScope) {
              if (!providerToken && !hasGoogleDriveToken()) {
                throw new Error('Google did not grant Drive permission. Tap Connect Google Drive again and allow Drive access.');
              }
              const mDrive = await readMeta();
              mDrive.storageProvider = 'google_drive';
              addDirty(mDrive, 'profile');
              await writeMeta(mDrive);
            }
            if (intent && intent.driveOnly && intent.prevUserId && data.user.id === intent.prevUserId) {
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
    const meta = await readMeta();
    stopAlertListeners();
    clearDriveToken();
    try {
      if (isConfigured()) {
        const client = await getClient();
        if (client) await client.auth.signOut();
      }
    } catch (e) {}
    recoveryPending = false;
    meta.userId = null;
    meta.userEmail = '';
    meta.userName = '';
    meta.avatarUrl = '';
    meta.provider = '';
    meta.lastPullAt = null;
    meta.deviceRegisteredForUser = null;
    meta.pendingUploads = {};
    await writeMeta(meta);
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
      const m = await readMeta();
      if (reconcilePendingUploads(m, bridge && bridge.getState ? bridge.getState() : null)) {
        await writeMeta(m);
      }
      return m;
    })();
    const run = async () => {
      const m = await metaReadyPromise;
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
          m.userId = su.id;
          m.lastSignedInUserId = su.id;
          m.userEmail = su.email || '';
          m.lastSignedInEmail = m.userEmail;
          m.userName = m.userName || extractDisplayName(su);
          m.avatarUrl = m.avatarUrl || extractAvatarUrl(su);
          m.provider = (su.app_metadata && su.app_metadata.provider) || 'email';
          await writeMeta(m);
          startAlertListeners(client, su.id);
          if (!recoveryPending) syncNow().catch(() => {});
        } else if (m.userId) {
          // Stale cached userId without active session -> clear signed-in flag safely without losing local data
          m.userId = null;
          await writeMeta(m);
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
