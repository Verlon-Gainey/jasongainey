import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { recordAuditEvent } from './audit.ts';
import { getOrganizationDetails, getSiteSettings } from './siteSettings.ts';

// Shared transactional email sending via Resend. Every send attempt is
// recorded in the admin audit log with whether Resend accepted it, so a
// failure is visible instead of silent.
//
// Who the email comes from is the Site Settings page's sender
// (site_settings.email_from_*). Replies go to the organization's reply-to
// address when the email is on an organization's behalf and it has one.

export type EmailType =
  | 'required_forms'
  | 'purchase_confirmation'
  | 'order_updated'
  | 'order_cancelled'
  | 'provider_invite'
  | 'seat_request'
  | 'seat_request_decided'
  | 'booking_approved'
  | 'commission_approval'
  | 'commission_report'
  | 'commission_invoice'
  | 'invoice';

// Anything from a form (names, addresses, notes) must be escaped before it
// goes into an HTML email.
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A file to send with the message. Resend takes the content base64-encoded. */
export interface EmailAttachment {
  filename: string;
  /** Base64, without a data: prefix. */
  content: string;
  contentType?: string;
}

export interface SendEmailOptions {
  /** One address, or several — a commission report often goes to a list. */
  to: string | string[];
  recipientName?: string | null;
  subject: string;
  html: string;
  text: string;
  emailType: EmailType;
  /** Human label for the audit log summary, e.g. "Required Forms". */
  label: string;
  orderId?: string | null;
  /** Whose email this is: its reply-to address is used, if it has one. */
  organizationId?: string | null;
  attachments?: EmailAttachment[];
  extraDetails?: Record<string, unknown>;
}

/** Bytes as base64, in chunks so a large PDF can't blow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export async function sendEmail(supabase: SupabaseClient, options: SendEmailOptions): Promise<'sent' | 'failed'> {
  let providerMessageId: string | undefined;
  let errorMessage: string | undefined;

  const recipients = (Array.isArray(options.to) ? options.to : [options.to]).map((a) => a.trim()).filter(Boolean);
  if (recipients.length === 0) {
    await recordAuditEvent(supabase, {
      event_type: 'email',
      summary: `${options.label} email not sent — no recipient`,
      details: { email_type: options.emailType, status: 'failed', error: 'No recipient address' },
    });
    return 'failed';
  }

  let from: string | null = null;
  let replyTo: string | null = null;
  try {
    const [site, organization] = await Promise.all([
      getSiteSettings(supabase),
      getOrganizationDetails(supabase, options.organizationId),
    ]);
    if (site.email_from_address) {
      from = site.email_from_name ? `${site.email_from_name} <${site.email_from_address}>` : site.email_from_address;
    } else {
      errorMessage = 'No sender address is set. Set one on the Site Settings page.';
    }
    replyTo = organization?.reply_to_email ?? null;
  } catch (e) {
    errorMessage = (e as Error).message;
  }

  if (from) {
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${Deno.env.get('RESEND_API_KEY') ?? ''}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: recipients,
          ...(replyTo ? { reply_to: replyTo } : {}),
          subject: options.subject,
          html: options.html,
          text: options.text,
          ...(options.attachments?.length
            ? {
                attachments: options.attachments.map((file) => ({
                  filename: file.filename,
                  content: file.content,
                  ...(file.contentType ? { content_type: file.contentType } : {}),
                })),
              }
            : {}),
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok) providerMessageId = result.id;
      else errorMessage = result.message ?? `Resend returned HTTP ${response.status}`;
    } catch (e) {
      errorMessage = (e as Error).message;
    }
  }

  const status = errorMessage ? 'failed' : 'sent';

  await recordAuditEvent(supabase, {
    event_type: 'email',
    summary: `${options.label} email ${status} — ${recipients.join(', ')}`,
    actor_name: options.recipientName ?? null,
    actor_email: recipients[0],
    order_id: options.orderId ?? null,
    details: {
      email_type: options.emailType,
      recipient_name: options.recipientName ?? null,
      recipient_email: recipients.join(', '),
      recipient_count: recipients.length,
      attachments: (options.attachments ?? []).map((file) => file.filename),
      subject: options.subject,
      from,
      reply_to: replyTo,
      status,
      provider: 'resend',
      provider_message_id: providerMessageId ?? null,
      error: errorMessage ?? null,
      ...options.extraDetails,
    },
  });

  return status;
}
