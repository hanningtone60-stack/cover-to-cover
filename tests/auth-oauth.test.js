'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '..');
const authConfig = require(path.join(rootDir, 'www', 'auth-config.js'));

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear()
  };
}

function makeDefaultAppState() {
  return {
    units: [],
    topics: [],
    files: [],
    folders: [],
    reminders: [],
    settings: { dwellMin: 15, sound: 'system', vibrate: 'default', snoozeMin: 5, theme: 'hunter' },
    sample: true,
    last: null
  };
}

function createQueryChain(defaultData = []) {
  const makeThenable = (data) => {
    const res = { data, error: null };
    const p = Promise.resolve(res);
    const chain = {
      then: (onFulfilled, onRejected) => p.then(onFulfilled, onRejected),
      catch: (onRejected) => p.catch(onRejected),
      finally: (onFinally) => p.finally(onFinally),
      eq: () => makeThenable(data),
      neq: () => makeThenable(data),
      is: () => makeThenable(data),
      gt: () => makeThenable(data),
      order: () => makeThenable(data),
      limit: () => makeThenable(data),
      maybeSingle: () => Promise.resolve({ data: Array.isArray(data) ? (data[0] || null) : data, error: null }),
      single: () => Promise.resolve({ data: Array.isArray(data) ? (data[0] || null) : data, error: null })
    };
    return chain;
  };
  return {
    select: () => makeThenable(defaultData),
    upsert: () => makeThenable(null),
    insert: () => makeThenable(null),
    update: () => makeThenable(null),
    delete: () => makeThenable(null)
  };
}

function loadSyncHarness({ platform = 'web', origin = 'https://covertocover.example.com', pathname = '/', mockClient, browserOpen, desktopApi, extraLocation = {} } = {}) {
  const localStorage = createMemoryStorage();
  let currentHref = `${origin}${pathname}${extraLocation.search || ''}${extraLocation.hash || ''}`;
  const replacedUrls = [];
  const activeTimeouts = new Set();
  const activeIntervals = new Set();
  let appState = makeDefaultAppState();

  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout(() => {
      activeTimeouts.delete(id);
      fn(...args);
    }, ms);
    if (typeof id.unref === 'function') id.unref();
    activeTimeouts.add(id);
    return id;
  };
  const trackedClearTimeout = (id) => {
    activeTimeouts.delete(id);
    clearTimeout(id);
  };
  const trackedSetInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args);
    if (typeof id.unref === 'function') id.unref();
    activeIntervals.add(id);
    return id;
  };
  const trackedClearInterval = (id) => {
    activeIntervals.delete(id);
    clearInterval(id);
  };

  const locationObj = {
    get href() { return currentHref; },
    set href(v) { currentHref = String(v); },
    origin,
    pathname,
    hostname: extraLocation.hostname || (origin.startsWith('http') ? new URL(origin).hostname : ''),
    protocol: extraLocation.protocol || (origin.startsWith('http') ? new URL(origin).protocol : 'file:'),
    search: extraLocation.search || '',
    hash: extraLocation.hash || ''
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
    crypto: globalThis.crypto,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    localStorage,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    navigator: {
      onLine: true,
      userAgent: platform === 'android'
        ? 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36'
        : (platform === 'desktop'
          ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/33.0.0 Chrome/130.0.0.0'
          : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0'),
      platform: platform === 'android' ? 'Linux aarch64' : 'Win32'
    },
    document: {
      hidden: false,
      title: 'Cover to Cover',
      head: { appendChild: () => {} },
      createElement: () => ({})
    },
    history: {
      replaceState: (_s, _t, nextUrl) => {
        replacedUrls.push(nextUrl);
        const u = new URL(nextUrl, origin.startsWith('http') ? origin : 'https://placeholder.local');
        locationObj.search = u.search;
        locationObj.hash = u.hash;
        locationObj.pathname = u.pathname;
        currentHref = (origin.startsWith('http') ? origin : 'https://placeholder.local') + nextUrl;
      }
    },
    location: locationObj,
    CTC_SUPABASE_CONFIG: {
      SUPABASE_URL: 'https://konxnbvopeeqbdvsitti.supabase.co',
      SUPABASE_ANON_KEY: 'sb_publishable_test_anon_key',
      APP_SCHEME: 'com.callifae.covertocover',
      ANDROID_REDIRECT_URI: 'com.callifae.covertocover://auth-callback',
      DESKTOP_LOOPBACK_PORTS: [48120, 48121, 48122],
      DESKTOP_LOOPBACK_PATH: '/oauth-callback',
      GOOGLE_OAUTH_SCOPES: 'openid email profile https://www.googleapis.com/auth/drive.file'
    },
    supabase: {
      createClient: () => mockClient
    }
  };

  if (platform === 'android') {
    sandbox.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        Browser: {
          open: browserOpen || (async () => {})
        }
      }
    };
  }
  if (platform === 'desktop') {
    sandbox.ctcDesktop = desktopApi;
  }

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
    onSyncedStateChange: () => {},
    loadDocAnns: async () => null,
    saveDocAnns: async () => {},
    loadDocTocMeta: async () => null,
    saveDocTocMeta: async () => {},
    loadAiConversations: async () => [],
    mergeRemoteAiConversations: async () => {}
  };

  return {
    CtcSync: sandbox.CtcSync,
    CtcAuthConfig: sandbox.CtcAuthConfig,
    getCurrentHref: () => currentHref,
    replacedUrls,
    localStorage,
    init: (overrides = {}) => sandbox.CtcSync.init({ ...defaultBridge, ...overrides }),
    cleanup: () => {
      for (const id of activeTimeouts) clearTimeout(id);
      for (const id of activeIntervals) clearInterval(id);
      activeTimeouts.clear();
      activeIntervals.clear();
    }
  };
}

function createMockSupabaseClient({ sessionUser = null, exchangeHandler, signInWithPasswordHandler, signUpHandler } = {}) {
  const oauthCalls = [];
  const exchangeCalls = [];
  let activeSession = sessionUser ? { user: sessionUser, access_token: 'tok-init', expires_at: Math.floor(Date.now() / 1000) + 3600 } : null;

  const client = {
    auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      getSession: async () => ({ data: { session: activeSession }, error: null }),
      refreshSession: async () => ({ data: { session: activeSession }, error: null }),
      signOut: async () => { activeSession = null; return { error: null }; },
      signInWithOAuth: async ({ provider, options }) => {
        oauthCalls.push({ provider, options });
        const u = new URL('https://konxnbvopeeqbdvsitti.supabase.co/auth/v1/authorize');
        u.searchParams.set('provider', provider);
        if (options && options.redirectTo) u.searchParams.set('redirect_to', options.redirectTo);
        u.searchParams.set('code_challenge', 'pkce-challenge');
        u.searchParams.set('code_challenge_method', 's256');
        return { data: { url: u.toString() }, error: null };
      },
      exchangeCodeForSession: async (code) => {
        exchangeCalls.push(code);
        if (exchangeHandler) {
          return exchangeHandler(code, (s) => { activeSession = s; });
        }
        const user = { id: 'user-1', email: 'student@example.com', app_metadata: { provider: 'google' }, user_metadata: { full_name: 'Alex' } };
        activeSession = { user, access_token: 'tok-new', expires_at: Math.floor(Date.now() / 1000) + 3600 };
        return { data: { user, session: activeSession }, error: null };
      },
      signInWithPassword: async (creds) => {
        if (signInWithPasswordHandler) return signInWithPasswordHandler(creds);
        const user = { id: 'user-email', email: creds.email, app_metadata: { provider: 'email' }, user_metadata: {} };
        activeSession = { user, access_token: 'tok-email', expires_at: Math.floor(Date.now() / 1000) + 3600 };
        return { data: { user, session: activeSession }, error: null };
      },
      signUp: async (creds) => {
        if (signUpHandler) return signUpHandler(creds);
        return { data: { user: { id: 'user-new', email: creds.email }, session: null }, error: null };
      }
    },
    rpc: async (name) => {
      if (name === 'ensure_user_profile') return { data: { user_id: 'user-1', storage_provider: 'supabase' }, error: null };
      if (name === 'register_device_login') return { data: { is_new_device: false }, error: null };
      if (name === 'get_storage_quota_status') return { data: { subscription_tier: 'free', quota_bytes: 1073741824, used_bytes: 0 }, error: null };
      return { data: null, error: null };
    },
    from: (table) => {
      if (table === 'user_profiles') {
        return createQueryChain([{ user_id: 'user-1', storage_provider: 'supabase' }]);
      }
      return createQueryChain([]);
    },
    channel: () => ({ on: function () { return this; }, subscribe: () => ({}) }),
    removeChannel: () => {}
  };

  return { client, oauthCalls, exchangeCalls, getActiveSession: () => activeSession };
}

test('1. Web development OAuth redirect uses current local dev origin (not hardcoded localhost:3000)', async (t) => {
  const mock = createMockSupabaseClient();
  const h = loadSyncHarness({ platform: 'web', origin: 'http://localhost:5173', pathname: '/app/', mockClient: mock.client });
  t.after(() => h.cleanup());
  await h.init();

  const res = await h.CtcSync.signInWithGoogle();
  assert.equal(res.redirected, true);
  assert.equal(mock.oauthCalls.length, 1);
  assert.equal(mock.oauthCalls[0].options.redirectTo, 'http://localhost:5173/app/');
  assert.match(h.getCurrentHref(), /redirect_to=http%3A%2F%2Flocalhost%3A5173%2Fapp%2F/);
  assert.doesNotMatch(h.getCurrentHref(), /localhost%3A3000|localhost:3000/);
});

test('2. Production web OAuth redirect uses real deployed origin and never localhost', async (t) => {
  const mock = createMockSupabaseClient();
  const h = loadSyncHarness({ platform: 'web', origin: 'https://covertocover.app', pathname: '/', mockClient: mock.client });
  t.after(() => h.cleanup());
  await h.init();

  await h.CtcSync.signInWithGoogle();
  assert.equal(mock.oauthCalls[0].options.redirectTo, 'https://covertocover.app/');
  assert.doesNotMatch(h.getCurrentHref(), /localhost|127\.0\.0\.1/i);
});

test('3. Android OAuth uses custom deep-link scheme, opens external browser, and returns to installed app', async (t) => {
  const manifest = fs.readFileSync(path.join(rootDir, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');
  assert.match(manifest, /android:scheme="com\.callifae\.covertocover"/);

  const openedUrls = [];
  const authEvents = [];
  const mock = createMockSupabaseClient();
  // Capacitor Android serves internal WebView from https://localhost — verify Android still uses custom scheme, NOT localhost!
  const h = loadSyncHarness({
    platform: 'android',
    origin: 'https://localhost',
    pathname: '/',
    mockClient: mock.client,
    browserOpen: async ({ url }) => { openedUrls.push(url); }
  });
  t.after(() => h.cleanup());
  await h.init({ onAuthStateResult: (r) => authEvents.push(r) });

  const res = await h.CtcSync.signInWithGoogle();
  assert.equal(res.redirected, true);
  assert.equal(mock.oauthCalls[0].options.redirectTo, 'com.callifae.covertocover://auth-callback');
  assert.equal(openedUrls.length, 1);
  assert.match(openedUrls[0], /redirect_to=com\.callifae\.covertocover%3A%2F%2Fauth-callback/);
  assert.doesNotMatch(openedUrls[0], /localhost/);

  const ok = await h.CtcSync.handleAuthCallbackUrl('com.callifae.covertocover://auth-callback?code=android-pkce-code');
  assert.equal(ok, true);
  assert.deepEqual(mock.exchangeCalls, ['android-pkce-code']);
  assert.equal(authEvents.at(-1).ok, true);
  assert.equal(h.CtcSync.getStatus().signedIn, true);
});

test('4. Windows differentiates browser/PWA from installed Electron desktop and completes loopback callback', async (t) => {
  // Windows Browser/PWA -> uses web origin
  const webWinCfg = authConfig.resolveAuthConfig({
    isNative: false,
    isDesktop: false,
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/130.0', platform: 'Win32' },
    location: { origin: 'https://covertocover.app', pathname: '/', hostname: 'covertocover.app', protocol: 'https:' }
  });
  assert.equal(webWinCfg.platform, 'web');
  assert.equal(webWinCfg.callbackMode, 'web-origin');
  assert.equal(webWinCfg.redirectTo, 'https://covertocover.app/');

  // Windows Electron Desktop -> uses 127.0.0.1 loopback (not localhost:3000 and not Android scheme)
  const mock = createMockSupabaseClient();
  const desktopApi = {
    isElectron: true,
    startOAuthLoopback: async ({ preferredPorts, path: cbPath }) => ({
      sessionId: 'sess-win-1',
      redirectUri: `http://127.0.0.1:${preferredPorts[0]}${cbPath}`
    }),
    runOAuthBrowser: async ({ authUrl }) => {
      assert.match(authUrl, /redirect_to=http%3A%2F%2F127\.0\.0\.1%3A48120%2Foauth-callback/);
      return { ok: true, callbackUrl: 'http://127.0.0.1:48120/oauth-callback?code=win-pkce-code' };
    }
  };
  const h = loadSyncHarness({
    platform: 'desktop',
    origin: 'file://',
    pathname: '/index.html',
    mockClient: mock.client,
    desktopApi
  });
  t.after(() => h.cleanup());
  await h.init();

  const res = await h.CtcSync.signInWithGoogle();
  assert.equal(res.ok, true);
  assert.equal(res.redirected, false);
  assert.deepEqual(mock.exchangeCalls, ['win-pkce-code']);
  assert.equal(h.CtcSync.getStatus().signedIn, true);
});

test('5. Successful session restoration on app startup', async (t) => {
  const existingUser = { id: 'user-restored', email: 'restored@example.com', app_metadata: { provider: 'google' }, user_metadata: { full_name: 'Sam' } };
  const mock = createMockSupabaseClient({ sessionUser: existingUser });
  const h = loadSyncHarness({ platform: 'web', origin: 'https://covertocover.app', pathname: '/', mockClient: mock.client });
  t.after(() => h.cleanup());

  const st = await h.init();
  assert.equal(st.signedIn, true);
  assert.equal(st.userId, 'user-restored');
  assert.equal(st.email, 'restored@example.com');
  assert.equal(st.displayName, 'Sam');
});

test('6. Expired or invalid callback displays error and preserves existing valid session', async (t) => {
  const existingUser = { id: 'user-keep', email: 'keep@example.com', app_metadata: { provider: 'email' }, user_metadata: {} };
  const mock = createMockSupabaseClient({
    sessionUser: existingUser,
    exchangeHandler: async () => ({ data: { user: null, session: null }, error: { message: 'invalid flow state / code verifier expired' } })
  });
  const authEvents = [];
  const h = loadSyncHarness({ platform: 'android', origin: 'https://localhost', pathname: '/', mockClient: mock.client });
  t.after(() => h.cleanup());
  await h.init({ onAuthStateResult: (r) => authEvents.push(r) });

  const ok = await h.CtcSync.handleAuthCallbackUrl('com.callifae.covertocover://auth-callback?code=expired-code');
  assert.equal(ok, false);
  assert.equal(authEvents.at(-1).ok, false);
  assert.match(authEvents.at(-1).error, /expired/i);
  assert.equal(h.CtcSync.getStatus().signedIn, true);
  assert.equal(h.CtcSync.getStatus().userId, 'user-keep');
});

test('7. OAuth cancellation handles access_denied cleanly, preserves session, and can be retried', async (t) => {
  const existingUser = { id: 'user-keep-2', email: 'keep2@example.com', app_metadata: { provider: 'email' }, user_metadata: {} };
  const mock = createMockSupabaseClient({ sessionUser: existingUser });
  const authEvents = [];
  const h = loadSyncHarness({ platform: 'android', origin: 'https://localhost', pathname: '/', mockClient: mock.client });
  t.after(() => h.cleanup());
  await h.init({ onAuthStateResult: (r) => authEvents.push(r) });

  const ok1 = await h.CtcSync.handleAuthCallbackUrl('com.callifae.covertocover://auth-callback?error=access_denied&error_description=User+denied+access');
  assert.equal(ok1, false);
  assert.equal(authEvents.at(-1).cancelled, true);

  const ok2 = await h.CtcSync.handleAuthCallbackUrl('com.callifae.covertocover://auth-callback?error=access_denied&error_description=User+denied+access');
  assert.equal(ok2, false);
  assert.equal(authEvents.length, 2);
  assert.equal(h.CtcSync.getStatus().signedIn, true);
});

test('8. No localhost redirect in production web or Android builds', () => {
  const androidCfg = authConfig.resolveAuthConfig({
    isNative: true,
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' },
    location: { origin: 'https://localhost', pathname: '/', hostname: 'localhost', protocol: 'https:' }
  });
  assert.doesNotMatch(androidCfg.redirectTo, /localhost|127\.0\.0\.1/i);
  assert.equal(androidCfg.redirectTo, 'com.callifae.covertocover://auth-callback');

  assert.throws(() => {
    authConfig.resolveAuthConfig({
      isNative: false,
      isDesktop: false,
      location: { origin: 'http://localhost:3000', pathname: '/', hostname: 'app.covertocover.example', protocol: 'https:' }
    });
  }, /localhost/i);
});

test('9. No redirect loops and PKCE code is exchanged at most once', async (t) => {
  const mock = createMockSupabaseClient();
  const h = loadSyncHarness({
    platform: 'web',
    origin: 'https://covertocover.app',
    pathname: '/study',
    extraLocation: { search: '?unit=bio&code=single-use-code&state=xyz' },
    mockClient: mock.client
  });
  t.after(() => h.cleanup());

  await h.init();
  assert.deepEqual(mock.exchangeCalls, ['single-use-code']);
  assert.equal(h.replacedUrls.at(-1), '/study?unit=bio');

  const okAgain = await h.CtcSync.handleAuthCallbackUrl('https://covertocover.app/study?code=single-use-code');
  assert.equal(okAgain, true);
  assert.deepEqual(mock.exchangeCalls, ['single-use-code']);
});

test('10. Existing email/password sign-in and sign-up remain functional', async (t) => {
  const mock = createMockSupabaseClient();
  const h = loadSyncHarness({ platform: 'web', origin: 'https://covertocover.app', pathname: '/', mockClient: mock.client });
  t.after(() => h.cleanup());
  await h.init();

  const signUpRes = await h.CtcSync.signInWithEmail('new@example.com', 'secret123', true);
  assert.equal(signUpRes.ok, true);
  assert.equal(signUpRes.pendingVerification, true);

  const signInRes = await h.CtcSync.signInWithEmail('user@example.com', 'secret123', false);
  assert.equal(signInRes.ok, true);
  assert.equal(h.CtcSync.getStatus().signedIn, true);
  assert.equal(h.CtcSync.getStatus().email, 'user@example.com');
});
