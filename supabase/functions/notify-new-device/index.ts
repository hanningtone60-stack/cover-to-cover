// Supabase Edge Function: notify-new-device
// Foundation for delivering privacy-safe remote push notifications (FCM v1) to a user's primary device
// when a new device registers on their account.
// External setup required for background push when app is closed:
//   - Add Firebase google-services.json to android/app/
//   - Set FCM_SERVICE_ACCOUNT_JSON secret in Supabase Edge Function Secrets

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

async function signJwtRs256(serviceAccount: { client_email: string; private_key: string; token_uri?: string }) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (obj: unknown) => btoa(JSON.stringify(obj)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const header = enc({ alg: 'RS256', typ: 'JWT' });
  const claim = enc({
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: serviceAccount.token_uri || 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  });
  const input = `${header}.${claim}`;
  const pem = serviceAccount.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s+/g, '');
  const rawKey = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    rawKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(input)));
  let bin = '';
  sig.forEach((b) => { bin += String.fromCharCode(b); });
  const sigB64 = btoa(bin).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${input}.${sigB64}`;
}

async function getFcmAccessToken(serviceAccountJson: string) {
  const sa = JSON.parse(serviceAccountJson);
  const jwt = await signJwtRs256(sa);
  const res = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error('Could not obtain FCM access token.');
  return { accessToken: String(data.access_token), projectId: String(sa.project_id) };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    if (!supabaseUrl || !serviceRoleKey) {
      return json(503, { ok: false, error: 'Server environment missing Supabase credentials.' });
    }

    const authHeader = req.headers.get('Authorization') || '';
    if (!authHeader.startsWith('Bearer ')) return json(401, { ok: false, error: 'Authentication required' });
    const jwt = authHeader.slice(7).trim();

    const admin = createClient(supabaseUrl, serviceRoleKey);
    const { data: uData, error: uErr } = await admin.auth.getUser(jwt);
    if (uErr || !uData?.user?.id) return json(401, { ok: false, error: 'Invalid session' });
    const userId = uData.user.id;

    const body = await req.json().catch(() => ({}));
    const alertId = String(body.alertId || '').trim();
    if (!alertId) return json(400, { ok: false, error: 'Missing alertId' });

    const { data: alert } = await admin
      .from('device_login_alerts')
      .select('id, user_id, device_name, platform, os, occurred_at, delivered_at')
      .eq('id', alertId)
      .eq('user_id', userId)
      .maybeSingle();

    if (!alert) return json(404, { ok: false, error: 'Login alert not found' });
    if (alert.delivered_at) return json(200, { ok: true, pushDelivered: true, duplicate: true });

    const { data: primaryDevices } = await admin
      .from('user_devices')
      .select('device_id, push_token, push_provider')
      .eq('user_id', userId)
      .eq('is_primary', true)
      .is('revoked_at', null);

    const targets = (primaryDevices || []).filter((d) => d.push_token && d.push_provider === 'fcm');
    const fcmSa = (Deno.env.get('FCM_SERVICE_ACCOUNT_JSON') || '').trim();

    if (!fcmSa || !targets.length) {
      return json(200, {
        ok: true,
        pushDelivered: false,
        inAppAlertQueued: true,
        reason: !fcmSa ? 'fcm_not_configured' : 'no_primary_push_token'
      });
    }

    const { accessToken, projectId } = await getFcmAccessToken(fcmSa);
    const safeLabel = String(alert.device_name || 'Another device').slice(0, 60);
    const safePlatform = String(alert.os || alert.platform || '').slice(0, 32);

    let sentCount = 0;
    for (const t of targets) {
      const fcmRes = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          message: {
            token: t.push_token,
            notification: {
              title: 'New device sign-in',
              body: `A new sign-in occurred from ${safeLabel}${safePlatform ? ` (${safePlatform})` : ''}. Open Cover to Cover if this wasn't you.`
            },
            data: {
              type: 'new_device_login',
              alertId: String(alert.id)
            }
          }
        })
      });
      if (fcmRes.ok) sentCount++;
    }

    if (sentCount > 0) {
      await admin
        .from('device_login_alerts')
        .update({ delivered_at: new Date().toISOString() })
        .eq('id', alert.id);
    }

    return json(200, { ok: true, pushDelivered: sentCount > 0, sentCount, inAppAlertQueued: true });
  } catch (err) {
    return json(500, { ok: false, error: err instanceof Error ? err.message : 'Notification error' });
  }
});
