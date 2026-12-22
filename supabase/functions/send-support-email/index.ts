// Supabase Edge Function: send-support-email
// Validates feedback, records ticket in public.support_tickets, and sends email
// to covertocover.support@gmail.com via configured provider (RESEND_API_KEY, BREVO_API_KEY, or SENDGRID_API_KEY).
// Never reports emailDelivered=true unless the email provider accepted the message.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const DEFAULT_RECIPIENT = 'covertocover.support@gmail.com';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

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

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
}

async function sendViaResend(opts: {
  apiKey: string;
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  attachment?: { name: string; type: string; base64: string } | null;
}) {
  const payload: Record<string, unknown> = {
    from: opts.from,
    to: [opts.to],
    subject: opts.subject,
    text: opts.text,
    html: opts.html
  };
  if (opts.replyTo) payload.reply_to = opts.replyTo;
  if (opts.attachment?.base64) {
    payload.attachments = [{ filename: opts.attachment.name, content: opts.attachment.base64 }];
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body?.message || body?.error || `Resend returned status ${res.status}`);
  }
  return { provider: 'resend', messageId: String(body?.id || '') };
}

async function sendViaBrevo(opts: {
  apiKey: string;
  fromEmail: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  attachment?: { name: string; type: string; base64: string } | null;
}) {
  const payload: Record<string, unknown> = {
    sender: { name: 'Cover to Cover Feedback', email: opts.fromEmail },
    to: [{ email: opts.to }],
    subject: opts.subject,
    textContent: opts.text,
    htmlContent: opts.html
  };
  if (opts.replyTo) payload.replyTo = { email: opts.replyTo };
  if (opts.attachment?.base64) {
    payload.attachment = [{ name: opts.attachment.name, content: opts.attachment.base64 }];
  }
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': opts.apiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body?.message || `Brevo returned status ${res.status}`);
  }
  return { provider: 'brevo', messageId: String(body?.messageId || '') };
}

async function sendViaSendGrid(opts: {
  apiKey: string;
  fromEmail: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  attachment?: { name: string; type: string; base64: string } | null;
}) {
  const payload: Record<string, unknown> = {
    personalizations: [{ to: [{ email: opts.to }] }],
    from: { email: opts.fromEmail, name: 'Cover to Cover Feedback' },
    subject: opts.subject,
    content: [
      { type: 'text/plain', value: opts.text },
      { type: 'text/html', value: opts.html }
    ]
  };
  if (opts.replyTo) payload.reply_to = { email: opts.replyTo };
  if (opts.attachment?.base64) {
    payload.attachments = [{
      content: opts.attachment.base64,
      filename: opts.attachment.name,
      type: opts.attachment.type || 'application/octet-stream',
      disposition: 'attachment'
    }];
  }
  const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(errText || `SendGrid returned status ${res.status}`);
  }
  return { provider: 'sendgrid', messageId: res.headers.get('x-message-id') || '' };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });

  try {
    const body = await req.json();
    const subject = String(body.subject || '').trim();
    const message = String(body.message || '').trim();
    const replyEmail = String(body.replyEmail || '').trim();
    const submissionId = String(body.submissionId || crypto.randomUUID()).trim().slice(0, 120);
    const diagnostics = body.diagnostics && typeof body.diagnostics === 'object' ? body.diagnostics : null;
    const attachment = body.attachment && typeof body.attachment === 'object' ? body.attachment : null;

    if (!subject || subject.length > 200) return json(400, { ok: false, error: 'Please enter a subject between 1 and 200 characters.' });
    if (!message || message.length > 8000) return json(400, { ok: false, error: 'Please enter a message between 1 and 8000 characters.' });
    if (replyEmail && !EMAIL_RE.test(replyEmail)) return json(400, { ok: false, error: 'Please enter a valid email address.' });
    if (attachment && typeof attachment.base64 === 'string' && attachment.base64.length > 3 * 1024 * 1024) {
      return json(400, { ok: false, error: 'Attachment exceeds the 2 MB limit.' });
    }

    const recipient = (Deno.env.get('SUPPORT_TO_EMAIL') || DEFAULT_RECIPIENT).trim();
    const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    const resendKey = (Deno.env.get('RESEND_API_KEY') || '').trim();
    const brevoKey = (Deno.env.get('BREVO_API_KEY') || '').trim();
    const sendgridKey = (Deno.env.get('SENDGRID_API_KEY') || '').trim();
    const fromHeader = (Deno.env.get('SUPPORT_FROM_EMAIL') || 'Cover to Cover <onboarding@resend.dev>').trim();
    const fromEmailOnly = (fromHeader.match(/<([^>]+)>/)?.[1] || fromHeader).trim();

    const safeAttachment = attachment && typeof attachment.base64 === 'string'
      ? {
          name: String(attachment.name || 'attachment').slice(0, 120),
          type: String(attachment.type || 'application/octet-stream').slice(0, 120),
          size: Number(attachment.size) || 0,
          base64: attachment.base64
        }
      : null;

    let ticketId = submissionId;
    let admin: ReturnType<typeof createClient> | null = null;

    if (supabaseUrl && serviceRoleKey) {
      admin = createClient(supabaseUrl, serviceRoleKey);
      let userId: string | null = null;
      const authHeader = req.headers.get('Authorization') || '';
      if (authHeader.startsWith('Bearer ')) {
        const jwt = authHeader.slice(7).trim();
        const { data: uData } = await admin.auth.getUser(jwt).catch(() => ({ data: null }));
        if (uData?.user?.id) userId = uData.user.id;
      }

      const { data: existing } = await admin
        .from('support_tickets')
        .select('id, status')
        .eq('submission_id', submissionId)
        .maybeSingle();

      if (existing) {
        ticketId = existing.id;
        if (existing.status === 'emailed') {
          return json(200, { ok: true, emailDelivered: true, ticketId, duplicate: true, recipient });
        }
      } else {
        const { data: inserted, error: insErr } = await admin
          .from('support_tickets')
          .insert({
            submission_id: submissionId,
            user_id: userId,
            reply_email: replyEmail,
            subject,
            message,
            recipient,
            diagnostics,
            attachment: safeAttachment ? { name: safeAttachment.name, type: safeAttachment.type, size: safeAttachment.size } : null,
            status: 'pending_email'
          })
          .select('id')
          .single();
        if (!insErr && inserted?.id) ticketId = inserted.id;
      }
    }

    if (!resendKey && !brevoKey && !sendgridKey) {
      return json(503, {
        ok: false,
        emailDelivered: false,
        savedTicket: !!admin,
        ticketId,
        code: 'EMAIL_PROVIDER_NOT_CONFIGURED',
        error: 'Automatic email delivery is not enabled on the server yet. Please use Send email to open your email app.'
      });
    }

    const emailSubject = `[Cover to Cover Feedback] ${subject}`;
    const textLines = [
      `Ticket Ref: ${ticketId}`,
      `Reply-To: ${replyEmail || 'Not provided'}`,
      '',
      message
    ];
    if (diagnostics) {
      textLines.push('', '--- Device Details ---', JSON.stringify(diagnostics, null, 2));
    }
    const textBody = textLines.join('\n');
    const htmlBody = `
      <div style="font-family:system-ui,sans-serif;line-height:1.5;color:#111">
        <p><strong>Ticket Ref:</strong> ${escapeHtml(String(ticketId))}<br>
        <strong>Reply-To:</strong> ${escapeHtml(replyEmail || 'Not provided')}</p>
        <hr>
        <p style="white-space:pre-wrap">${escapeHtml(message)}</p>
        ${diagnostics ? `<hr><p><strong>Device Details</strong></p><pre style="background:#f4f4f5;padding:12px;border-radius:8px;font-size:12px">${escapeHtml(JSON.stringify(diagnostics, null, 2))}</pre>` : ''}
      </div>
    `;

    let delivery: { provider: string; messageId: string };
    if (resendKey) {
      delivery = await sendViaResend({
        apiKey: resendKey,
        from: fromHeader,
        to: recipient,
        replyTo: replyEmail || undefined,
        subject: emailSubject,
        text: textBody,
        html: htmlBody,
        attachment: safeAttachment
      });
    } else if (brevoKey) {
      delivery = await sendViaBrevo({
        apiKey: brevoKey,
        fromEmail: fromEmailOnly,
        to: recipient,
        replyTo: replyEmail || undefined,
        subject: emailSubject,
        text: textBody,
        html: htmlBody,
        attachment: safeAttachment
      });
    } else {
      delivery = await sendViaSendGrid({
        apiKey: sendgridKey,
        fromEmail: fromEmailOnly,
        to: recipient,
        replyTo: replyEmail || undefined,
        subject: emailSubject,
        text: textBody,
        html: htmlBody,
        attachment: safeAttachment
      });
    }

    if (admin && ticketId) {
      await admin
        .from('support_tickets')
        .update({ status: 'emailed' })
        .eq('id', ticketId);
    }

    return json(200, {
      ok: true,
      emailDelivered: true,
      ticketId,
      id: ticketId,
      provider: delivery.provider,
      messageId: delivery.messageId,
      recipient
    });
  } catch (err) {
    return json(502, {
      ok: false,
      emailDelivered: false,
      code: 'EMAIL_DELIVERY_FAILED',
      error: err instanceof Error ? err.message : 'Could not send email.'
    });
  }
});
