/*
 * Cover to Cover — Centralized Platform-Aware Authentication Configuration
 * ----------------------------------------------------------------------
 * Resolves OAuth redirect URIs, email/recovery callbacks, and callback parsing
 * cleanly across Web (dev & production), Android Capacitor, and Windows Electron.
 * Never exposes client secrets or Supabase service_role keys, and never falls back
 * to http://localhost:3000 in production.
 */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.CtcAuthConfig = api;
  }
})(typeof window !== 'undefined' ? window : globalThis, function (global) {
  'use strict';

  const DEFAULT_APP_SCHEME = 'com.callifae.covertocover';
  const DEFAULT_CUSTOM_CALLBACK_HOST = 'auth-callback';
  const DEFAULT_DESKTOP_LOOPBACK_PORTS = Object.freeze([48120, 48121, 48122]);
  const DEFAULT_DESKTOP_LOOPBACK_PATH = '/oauth-callback';

  const AUTH_QUERY_KEYS = Object.freeze([
    'code',
    'state',
    'error',
    'error_code',
    'error_description',
    'type',
    'sb'
  ]);

  const AUTH_HASH_KEYS = Object.freeze([
    'access_token',
    'refresh_token',
    'provider_token',
    'provider_refresh_token',
    'expires_in',
    'expires_at',
    'token_type',
    'error',
    'error_code',
    'error_description',
    'type'
  ]);

  /**
   * @typedef {'web'|'android'|'ios'|'desktop'} AuthPlatform
   * @typedef {Object} AuthEnvironment
   * @property {AuthPlatform} platform
   * @property {boolean} isNative
   * @property {boolean} isDesktop
   * @property {boolean} isWeb
   * @property {boolean} isWindowsHost
   * @property {boolean} isLocalDev
   * @property {string} currentOrigin
   * @property {string} currentPathname
   */

  /**
   * @typedef {Object} ResolvedAuthConfig
   * @property {AuthPlatform} platform
   * @property {'custom-scheme'|'loopback'|'web-origin'} callbackMode
   * @property {boolean} isNative
   * @property {boolean} isDesktop
   * @property {boolean} isWeb
   * @property {boolean} isLocalDev
   * @property {string} appScheme
   * @property {string} customSchemeRedirectTo
   * @property {string} redirectTo
   * @property {string} emailRedirectTo
   * @property {string} recoveryRedirectTo
   * @property {readonly number[]} desktopLoopbackPorts
   * @property {string} desktopLoopbackPath
   * @property {string} supabaseUrl
   * @property {string} supabaseAnonKey
   * @property {string} googleWebRedirectUri
   * @property {string} googleScopes
   */

  function isLocalHostname(hostname) {
    const h = String(hostname || '').trim().toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
  }

  function sanitizePathname(pathname) {
    const raw = String(pathname || '/').trim();
    if (!raw || raw === '/') return '/';
    // Keep directory or explicit HTML route consistent without trailing query/hash
    return raw.startsWith('/') ? raw : '/' + raw;
  }

  function buildCustomSchemeUrl(scheme, host, query) {
    const cleanScheme = String(scheme || DEFAULT_APP_SCHEME).trim().replace(/:\/\/.*$/, '');
    const cleanHost = String(host || DEFAULT_CUSTOM_CALLBACK_HOST).trim().replace(/^\/+/, '');
    const base = `${cleanScheme}://${cleanHost}`;
    return query ? `${base}?${query}` : base;
  }

  function buildLoopbackUri(port, path) {
    const p = Number(port);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) {
      throw new Error('Invalid desktop loopback port: ' + port);
    }
    const cleanPath = String(path || DEFAULT_DESKTOP_LOOPBACK_PATH).startsWith('/')
      ? String(path || DEFAULT_DESKTOP_LOOPBACK_PATH)
      : '/' + String(path || DEFAULT_DESKTOP_LOOPBACK_PATH);
    return `http://127.0.0.1:${p}${cleanPath}`;
  }

  /**
   * Detects runtime platform without conflating Windows browser/PWA with installed Electron desktop
   * or Capacitor Android's internal https://localhost WebView origin.
   * @param {Object=} overrides
   * @returns {AuthEnvironment}
   */
  function detectAuthEnvironment(overrides) {
    const o = overrides && typeof overrides === 'object' ? overrides : {};
    const cap = o.Capacitor !== undefined ? o.Capacitor : (global && global.Capacitor);
    const desk = o.ctcDesktop !== undefined ? o.ctcDesktop : (global && global.ctcDesktop);
    const nav = o.navigator !== undefined ? o.navigator : (global && global.navigator);
    const loc = o.location !== undefined ? o.location : (global && global.location);

    const ua = nav && typeof nav.userAgent === 'string' ? nav.userAgent : '';
    const navPlat = nav && typeof nav.platform === 'string' ? nav.platform : '';

    const isNative = !!(
      o.isNative !== undefined
        ? o.isNative
        : (cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform())
    );

    const isDesktop = !isNative && !!(
      o.isDesktop !== undefined
        ? o.isDesktop
        : ((desk && desk.isElectron) || /Electron\//i.test(ua))
    );

    /** @type {AuthPlatform} */
    let platform = 'web';
    if (isNative) {
      const capPlat = (cap && typeof cap.getPlatform === 'function') ? cap.getPlatform() : 'android';
      platform = capPlat === 'ios' ? 'ios' : 'android';
    } else if (isDesktop) {
      platform = 'desktop';
    }

    const currentOrigin = (loc && typeof loc.origin === 'string' && loc.origin !== 'null') ? loc.origin : '';
    const currentPathname = (loc && typeof loc.pathname === 'string') ? sanitizePathname(loc.pathname) : '/';

    let hostname = '';
    let protocol = '';
    if (loc && typeof loc.hostname === 'string' && loc.hostname) {
      hostname = loc.hostname;
      protocol = String(loc.protocol || '');
    } else if (currentOrigin && /^https?:/i.test(currentOrigin)) {
      try {
        const u = new URL(currentOrigin);
        hostname = u.hostname;
        protocol = u.protocol;
      } catch (e) {}
    }

    const isWeb = platform === 'web';
    const isWindowsHost = /Windows|Win32|Win64/i.test(ua + ' ' + navPlat);
    const isLocalDev = isWeb && /^https?:$/i.test(protocol) && isLocalHostname(hostname);

    return Object.freeze({
      platform,
      isNative,
      isDesktop,
      isWeb,
      isWindowsHost,
      isLocalDev,
      currentOrigin,
      currentPathname
    });
  }

  /**
   * Resolves the canonical, immutable authentication configuration for the active platform.
   * @param {Object=} overrides
   * @returns {ResolvedAuthConfig}
   */
  function resolveAuthConfig(overrides) {
    const o = overrides && typeof overrides === 'object' ? overrides : {};
    const rawCfg = o.config || (global && global.CTC_SUPABASE_CONFIG) || {};
    const env = detectAuthEnvironment(o);

    const supabaseUrl = String(rawCfg.SUPABASE_URL || '').trim().replace(/\/+$/, '');
    const supabaseAnonKey = String(rawCfg.SUPABASE_ANON_KEY || '').trim();
    const googleWebRedirectUri = String(
      rawCfg.GOOGLE_WEB_REDIRECT_URI || (supabaseUrl ? `${supabaseUrl}/auth/v1/callback` : '')
    ).trim();
    const googleScopes = String(
      rawCfg.GOOGLE_OAUTH_SCOPES || 'openid email profile https://www.googleapis.com/auth/drive.file'
    ).trim();

    const appScheme = String(rawCfg.APP_SCHEME || DEFAULT_APP_SCHEME).trim().replace(/:\/\/.*$/, '');
    const customSchemeRedirectTo = String(
      rawCfg.ANDROID_REDIRECT_URI || buildCustomSchemeUrl(appScheme, DEFAULT_CUSTOM_CALLBACK_HOST)
    ).trim();

    const rawPorts = Array.isArray(rawCfg.DESKTOP_LOOPBACK_PORTS) && rawCfg.DESKTOP_LOOPBACK_PORTS.length
      ? rawCfg.DESKTOP_LOOPBACK_PORTS
      : DEFAULT_DESKTOP_LOOPBACK_PORTS;
    const desktopLoopbackPorts = Object.freeze(
      rawPorts.map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)
    );
    const desktopLoopbackPath = String(rawCfg.DESKTOP_LOOPBACK_PATH || DEFAULT_DESKTOP_LOOPBACK_PATH).trim() || DEFAULT_DESKTOP_LOOPBACK_PATH;

    let callbackMode = 'web-origin';
    let redirectTo = '';
    let emailRedirectTo = '';
    let recoveryRedirectTo = '';

    if (env.isNative) {
      callbackMode = 'custom-scheme';
      redirectTo = customSchemeRedirectTo;
      emailRedirectTo = customSchemeRedirectTo;
      recoveryRedirectTo = buildCustomSchemeUrl(appScheme, DEFAULT_CUSTOM_CALLBACK_HOST, 'type=recovery');
    } else if (env.isDesktop) {
      callbackMode = 'loopback';
      // Exact OAuth redirectTo is bound per-login to the active 127.0.0.1 loopback server port;
      // default here uses the primary deterministic loopback port rather than localhost:3000.
      redirectTo = buildLoopbackUri(desktopLoopbackPorts[0] || 48120, desktopLoopbackPath);
      emailRedirectTo = customSchemeRedirectTo;
      recoveryRedirectTo = buildCustomSchemeUrl(appScheme, DEFAULT_CUSTOM_CALLBACK_HOST, 'type=recovery');
    } else {
      callbackMode = 'web-origin';
      const hasHttpOrigin = /^https?:\/\/[^/]+$/i.test(env.currentOrigin);
      if (hasHttpOrigin) {
        const base = env.currentOrigin + env.currentPathname;
        // Guard: never emit localhost/127.0.0.1 when running on a non-local deployed origin
        if (!env.isLocalDev && /\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(base)) {
          throw new Error('Invalid localhost OAuth redirect detected in production web environment.');
        }
        redirectTo = base;
      } else {
        // Explicit deployed web URL if configured when non-HTTP origin (never localhost:3000)
        const configuredWebUrl = String(rawCfg.WEB_APP_URL || '').trim();
        if (configuredWebUrl && /^https:\/\//i.test(configuredWebUrl)) {
          redirectTo = configuredWebUrl;
        } else {
          redirectTo = customSchemeRedirectTo;
        }
      }
      emailRedirectTo = redirectTo;
      try {
        const recUrl = new URL(redirectTo);
        recUrl.searchParams.set('type', 'recovery');
        recoveryRedirectTo = recUrl.toString();
      } catch (e) {
        recoveryRedirectTo = redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'type=recovery';
      }
    }

    return Object.freeze({
      platform: env.platform,
      callbackMode,
      isNative: env.isNative,
      isDesktop: env.isDesktop,
      isWeb: env.isWeb,
      isLocalDev: env.isLocalDev,
      appScheme,
      customSchemeRedirectTo,
      redirectTo,
      emailRedirectTo,
      recoveryRedirectTo,
      desktopLoopbackPorts,
      desktopLoopbackPath,
      supabaseUrl,
      supabaseAnonKey,
      googleWebRedirectUri,
      googleScopes
    });
  }

  /**
   * Returns true if the URL is an OAuth / Auth deep link or callback URL intended for this app.
   * @param {string} urlStr
   * @returns {boolean}
   */
  function isAuthCallbackUrl(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return false;
    const s = urlStr.trim();
    if (!s) return false;
    if (
      s.startsWith(DEFAULT_APP_SCHEME + '://') ||
      s.startsWith('covertocover://') ||
      s.includes('com.googleusercontent.apps.') ||
      s.includes('oauth2redirect') ||
      s.includes('auth-callback') ||
      s.includes('oauth-callback') ||
      s.includes('login-callback')
    ) {
      return true;
    }
    try {
      const u = new URL(s);
      const hp = new URLSearchParams(String(u.hash || '').replace(/^#/, ''));
      return !!(
        u.searchParams.get('code') ||
        u.searchParams.get('error') ||
        hp.get('access_token') ||
        hp.get('error')
      );
    } catch (e) {
      return false;
    }
  }

  /**
   * Parses query and hash parameters from an OAuth callback URL.
   * @param {string} urlStr
   */
  function parseAuthCallback(urlStr) {
    const empty = {
      valid: false,
      isOAuth2Redirect: false,
      code: '',
      state: '',
      type: '',
      accessToken: '',
      refreshToken: '',
      providerToken: '',
      providerRefreshToken: '',
      expiresIn: 0,
      error: '',
      errorCode: '',
      errorDescription: '',
      cancelled: false
    };
    if (!urlStr || typeof urlStr !== 'string') return empty;
    try {
      const parsed = new URL(urlStr);
      const hashParams = new URLSearchParams(String(parsed.hash || '').replace(/^#/, ''));
      const error = parsed.searchParams.get('error') || hashParams.get('error') || '';
      const errorCode = parsed.searchParams.get('error_code') || hashParams.get('error_code') || '';
      const errorDescription = parsed.searchParams.get('error_description') || hashParams.get('error_description') || '';
      const code = parsed.searchParams.get('code') || '';
      const state = parsed.searchParams.get('state') || '';
      const type = parsed.searchParams.get('type') || hashParams.get('type') || '';
      const accessToken = hashParams.get('access_token') || '';
      const refreshToken = hashParams.get('refresh_token') || '';
      const providerToken = hashParams.get('provider_token') || '';
      const providerRefreshToken = hashParams.get('provider_refresh_token') || '';
      const expiresIn = Number(hashParams.get('expires_in') || 0) || 0;
      const isOAuth2Redirect = urlStr.includes('oauth2redirect');
      const cancelled = error === 'access_denied' || /access_denied|cancelled/i.test(errorDescription);
      const valid = !!(code || (accessToken && refreshToken) || error || errorDescription);
      return {
        valid,
        isOAuth2Redirect,
        code,
        state,
        type,
        accessToken,
        refreshToken,
        providerToken,
        providerRefreshToken,
        expiresIn,
        error,
        errorCode,
        errorDescription,
        cancelled
      };
    } catch (e) {
      return empty;
    }
  }

  /**
   * Removes OAuth callback query/hash parameters from a Web URL without reloading or wiping app params.
   * @param {string} urlStr
   * @returns {string}
   */
  function stripAuthParamsFromUrl(urlStr) {
    try {
      const u = new URL(urlStr);
      for (const k of AUTH_QUERY_KEYS) u.searchParams.delete(k);
      if (u.hash) {
        const hp = new URLSearchParams(String(u.hash).replace(/^#/, ''));
        let hadAuthHash = false;
        for (const k of AUTH_HASH_KEYS) {
          if (hp.has(k)) {
            hp.delete(k);
            hadAuthHash = true;
          }
        }
        if (hadAuthHash) {
          const rest = hp.toString();
          u.hash = rest ? '#' + rest : '';
        }
      }
      return u.pathname + u.search + u.hash;
    } catch (e) {
      return '/';
    }
  }

  return Object.freeze({
    DEFAULT_APP_SCHEME,
    DEFAULT_CUSTOM_CALLBACK_HOST,
    DEFAULT_DESKTOP_LOOPBACK_PORTS,
    DEFAULT_DESKTOP_LOOPBACK_PATH,
    isLocalHostname,
    buildCustomSchemeUrl,
    buildLoopbackUri,
    detectAuthEnvironment,
    resolveAuthConfig,
    isAuthCallbackUrl,
    parseAuthCallback,
    stripAuthParamsFromUrl
  });
});
