/*
 * Cover to Cover — Supabase & Native Google OAuth Configuration
 * -------------------------------------------------------------
 * Paste your Google Cloud OAuth Client IDs below:
 * 1. GOOGLE_ANDROID_CLIENT_ID: Existing Android OAuth 2.0 Client ID (Android app type)
 * 2. GOOGLE_DESKTOP_CLIENT_ID: Desktop OAuth 2.0 Client ID (Desktop app type for Windows .exe)
 *
 * NEVER place a Supabase service_role key or Web Client redirect URL here.
 */
const GOOGLE_ANDROID_CLIENT_ID = "992030287175-tje1js6p4hbej7i47uana5johircbq3j.apps.googleusercontent.com";
const GOOGLE_DESKTOP_CLIENT_ID = "992030287175-f46s92qf5pi5g9fno7jg0get7kov5672.apps.googleusercontent.com";
const GOOGLE_OAUTH_SCOPES = "openid email profile https://www.googleapis.com/auth/drive.file";

window.CTC_SUPABASE_CONFIG = window.CTC_SUPABASE_CONFIG || {
  SUPABASE_URL: 'https://konxnbvopeeqbdvsitti.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_43FqU_TsH6dDt560guNESQ_PQSIs3l1',
  SUPPORT_EMAIL: 'covertocover.support@gmail.com',
  APP_SCHEME: 'com.callifae.covertocover',
  ANDROID_REDIRECT_URI: 'com.callifae.covertocover://auth-callback',
  DESKTOP_LOOPBACK_PORTS: [48120, 48121, 48122],
  DESKTOP_LOOPBACK_PATH: '/oauth-callback',
  GOOGLE_ANDROID_CLIENT_ID,
  GOOGLE_DESKTOP_CLIENT_ID,
  GOOGLE_OAUTH_SCOPES,
  GOOGLE_WEB_REDIRECT_URI: 'https://konxnbvopeeqbdvsitti.supabase.co/auth/v1/callback',
  OAUTH_CALLBACK_PAGE_URL: 'https://hanningtone60-stack.github.io/cover-to-cover/oauth-callback.html',
  CLOUD_FILE_MAX_BYTES: 50 * 1024 * 1024, // 50 MB per uploaded file
  CLOUD_QUOTA_BYTES: 1024 * 1024 * 1024   // 1 GB warning baseline (free tier)
};
