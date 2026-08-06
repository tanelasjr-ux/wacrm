// src/app/api/evolution/webhook/route.ts
//
// Inbound webhook handler for Evolution API (unofficial WhatsApp).
// Evolution uses a different envelope format than Meta — this route
// normalizes Evolution events into the same DB shape (contacts,
// conversations, messages) as the Meta webhook route.
//
// Configure the webhook URL in your Evolution instance as:
//   https://yourapp.com/api/evolution/webhook
// ============================================================

import { NextResponse, after } from 'next/server';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';
import {
  extractEvolutionBase64,
  persistEvolutionMediaBase64,
} from '@/lib/whatsapp/evolution-media';
import type { EvolutionConfig } from '@/types';

export const maxDuration = 60;

// Extract the bare phone number from a WhatsApp JID
// e.g. "5511999999999@s.whatsapp.net" → "5511999999999"
function jidToPhone(jid: string): string {
  return jid.split('@')[0].replace(/[^0-9]/g, '');
}

// Normalise Evolution messageType to our content_type enum values.
// The messages.content_type CHECK constraint allows:
//   text, image, document, audio, video, location, template, interactive
function mapContentType(evoType: string): string {
  const map: Record<string, string> = {
    conversation: 'text',
    extendedTextMessage: 'text',
    imageMessage: 'image',
    videoMessage: 'video',
    documentMessage: 'document',
    audioMessage: 'audio',
    stickerMessage: 'image',
    locationMessage: 'location',
  };
  return map[evoType] ?? 'text';
}

function extractText(data: Record<string, unknown>): string | null {
  const msg = data.message as Record<string, unknown> | undefined;
  if (!msg) return null;
  const extended = msg.extendedTextMessage as Record<string, unknown> | undefined;
  return (
    (msg.conversation as string | undefined) ??
    (extended?.text as string | undefined) ??
    null
  );
}

function getMediaMessage(
  data: Record<string, unknown>,
): Record<string, unknown> | null {
  const msg = data.message as Record<string, unknown> | undefined;
  if (!msg) return null;
  return (
    (msg.imageMessage as Record<string, unknown> | undefined) ??
    (msg.videoMessage as Record<string, unknown> | undefined) ??
    (msg.documentMessage as Record<string, unknown> | undefined) ??
    (msg.audioMessage as Record<string, unknown> | undefined) ??
    null
  );
}

/**
 * Resolves a usable media URL for an inbound message. Evolution's `url`
 * field always points at WhatsApp's raw encrypted CDN blob (unusable
 * directly — see evolution-media.ts) so this prefers the base64 payload
 * Evolution embeds when "Webhook Base64" is enabled, re-hosting it in
 * our own storage. Falls back to the raw (likely undecryptable) url
 * only when no base64 is present or the upload fails, so a message is
 * never dropped outright.
 */
async function resolveMediaUrl(
  data: Record<string, unknown>,
  accountId: string,
): Promise<string | null> {
  const message = data.message as Record<string, unknown> | undefined;
  const mediaMsg = getMediaMessage(data);
  if (!mediaMsg) {
    // TEMP DIAGNOSTIC (remove once we've confirmed Evolution's real
    // payload shape) — logs only key names, never message content, so
    // we can see what field actually carries the media without a
    // second guessing round.
    console.warn(
      '[evolution/webhook][diag] no known media message type found. message keys:',
      message ? Object.keys(message) : null,
      'messageType:', data.messageType,
    );
    return null;
  }

  const base64 = extractEvolutionBase64(message, mediaMsg);
  if (!base64) {
    // TEMP DIAGNOSTIC (remove once confirmed) — shows the media
    // object's field names so we can find wherever the base64 (or
    // equivalent) payload actually lives if it's not `base64`.
    console.warn(
      '[evolution/webhook][diag] no base64 found. mediaMsg keys:',
      Object.keys(mediaMsg),
      'message-level keys:', message ? Object.keys(message) : null,
    );
  }
  if (base64) {
    const uploaded = await persistEvolutionMediaBase64({
      admin: supabaseAdmin(),
      accountId,
      base64,
      mimetype: mediaMsg.mimetype as string | undefined,
      fileName: mediaMsg.fileName as string | undefined,
    });
    if (uploaded) return uploaded;
    console.warn(
      '[evolution/webhook] base64 upload failed — falling back to the raw Evolution url (likely undecryptable)',
    );
  }

  return (mediaMsg.url as string | undefined) ?? null;
}

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const event = body.event as string | undefined;
  const instanceName = body.instance as string | undefined;

  // Only process incoming messages; ack everything else immediately.
  if (event !== 'messages.upsert') {
    return NextResponse.json({ ok: true });
  }

  if (!instanceName) {
    return NextResponse.json({ error: 'Missing instance' }, { status: 400 });
  }

  // Fast secret check — load only the evolution_config for this instance
  // and validate the webhook secret before dispatching to after().
  {
    const { data: configs } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('evolution_config')
      .eq('provider', 'evolution');

    const matchingConfig = configs?.find(
      (c: { evolution_config: EvolutionConfig | null }) =>
        (c.evolution_config as EvolutionConfig | null)?.instance_name === instanceName
    );

    const webhookSecret = (matchingConfig?.evolution_config as EvolutionConfig | null)?.webhook_secret;
    if (webhookSecret) {
      const receivedSecret =
        request.headers.get('x-webhook-secret') ?? request.headers.get('x-api-key') ?? '';
      if (receivedSecret !== webhookSecret) {
        console.warn('[evolution/webhook] invalid webhook secret for instance', instanceName);
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    }
  }

  // Return 200 immediately; do the heavy lifting in after() so Evolution's
  // delivery timeout is never hit and duplicate deliveries are avoided.
  after(async () => {
    try {
      await processEvolutionMessage({ body, instanceName: instanceName as string });
    } catch (err) {
      console.error('[evolution/webhook] processing error:', err);
    }
  });

  return NextResponse.json({ ok: true });
}

async function processEvolutionMessage({
  body,
  instanceName,
}: {
  body: Record<string, unknown>;
  instanceName: string;
}) {
  const db = supabaseAdmin();

  // Find the whatsapp_config row for this Evolution instance.
  // The instance_name is stored inside the evolution_config JSONB column.
  const { data: configs, error: configErr } = await db
    .from('whatsapp_config')
    .select('id, account_id, user_id, evolution_config, provider')
    .eq('provider', 'evolution');

  if (configErr || !configs?.length) {
    console.warn('[evolution/webhook] no evolution configs found');
    return;
  }

  const config = configs.find(
    (c: { evolution_config: EvolutionConfig | null }) =>
      (c.evolution_config as EvolutionConfig | null)?.instance_name === instanceName
  );

  if (!config) {
    console.warn(`[evolution/webhook] no config for instance "${instanceName}"`);
    return;
  }

  const accountId = config.account_id as string;
  // Sender-of-record for DB audit columns — mirrors the Meta webhook approach.
  const configOwnerUserId = config.user_id as string;

  const data = body.data as Record<string, unknown> | undefined;
  if (!data) return;

  const key = data.key as Record<string, unknown> | undefined;
  if (!key) return;

  // Skip messages sent by us (fromMe = true).
  if (key.fromMe === true) return;

  const remoteJid = key.remoteJid as string | undefined;
  if (!remoteJid || remoteJid.endsWith('@g.us')) {
    // Skip group messages — not supported yet.
    return;
  }

  const rawPhone = jidToPhone(remoteJid);
  const phone = normalizePhone(rawPhone);
  const pushName = (data.pushName as string | undefined) ?? null;
  const messageType = (data.messageType as string | undefined) ?? 'conversation';
  const contentType = mapContentType(messageType);
  const contentText = extractText(data);
  const mediaUrl = await resolveMediaUrl(data, accountId);
  const evoMessageId = (key.id as string | undefined) ?? '';

  // ── Contact ──────────────────────────────────────────────────────────────
  // Mirrors findOrCreateContact from the Meta webhook: check first to avoid
  // a redundant INSERT, fall back to re-fetch on a unique-violation race.
  let contact = await findExistingContact(db, accountId, phone);

  if (!contact) {
    const { data: newContact, error: insertErr } = await db
      .from('contacts')
      .insert({
        account_id: accountId,
        user_id: configOwnerUserId,
        phone,
        name: pushName ?? phone,
      })
      .select()
      .single();

    if (insertErr) {
      if (isUniqueViolation(insertErr)) {
        // Lost a race — a concurrent delivery created this contact between
        // our lookup and insert. Re-resolve instead of dropping the message.
        contact = await findExistingContact(db, accountId, phone);
      } else {
        console.error('[evolution/webhook] contact insert error:', insertErr);
        return;
      }
    } else {
      contact = newContact;
      if (contact) {
        // Dispatch new_contact_created automation — mirrors Meta webhook behaviour.
        await runAutomationsForTrigger({
          accountId,
          triggerType: 'new_contact_created',
          contactId: contact.id,
          context: {},
        }).catch((err) =>
          console.error('[evolution/webhook] new_contact_created automations error:', err)
        );
      }
    }
  }

  if (!contact) {
    console.error('[evolution/webhook] could not resolve contact for', phone);
    return;
  }

  // ── Conversation ─────────────────────────────────────────────────────────
  // Oldest-first, limit 1 — same dedup-safe pattern as the Meta webhook
  // (avoids the compounding-duplicate bug from issue #363).
  const { data: existingConvRows, error: findConvErr } = await db
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contact.id)
    .order('created_at', { ascending: true })
    .limit(1);

  if (findConvErr) {
    console.error('[evolution/webhook] conversation lookup error:', findConvErr);
    return;
  }

  let conversation: Record<string, unknown> | null = null;
  let conversationCreated = false;

  if (existingConvRows && existingConvRows.length > 0) {
    conversation = existingConvRows[0] as Record<string, unknown>;
  } else {
    const { data: newConv, error: createConvErr } = await db
      .from('conversations')
      .insert({
        account_id: accountId,
        user_id: configOwnerUserId,
        contact_id: contact.id,
      })
      .select()
      .single();

    if (createConvErr) {
      if (isUniqueViolation(createConvErr)) {
        // Race — re-resolve.
        const { data: raced } = await db
          .from('conversations')
          .select('*')
          .eq('account_id', accountId)
          .eq('contact_id', contact.id)
          .order('created_at', { ascending: true })
          .limit(1);
        if (raced && raced.length > 0) {
          conversation = raced[0] as Record<string, unknown>;
        }
      } else {
        console.error('[evolution/webhook] conversation create error:', createConvErr);
        return;
      }
    } else {
      conversation = newConv as Record<string, unknown>;
      conversationCreated = true;
    }
  }

  if (!conversation) {
    console.error('[evolution/webhook] could not resolve conversation for contact', contact.id);
    return;
  }

  const conversationId = conversation.id as string;

  // Emit conversation.created before inserting the first message, so a
  // subscriber always sees the thread open before message.received.
  if (conversationCreated) {
    await dispatchWebhookEvent(db, accountId, 'conversation.created', {
      conversation_id: conversationId,
      contact_id: contact.id,
    }).catch((err) => {
      console.error('[evolution/webhook] conversation.created dispatch error:', err);
    });
  }

  // ── Is this the first inbound message? ───────────────────────────────────
  // Check BEFORE insert so the count is accurate (mirrors Meta webhook logic).
  const { count: priorCustomerMsgCount } = await db
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer');
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0;

  // ── Message insert ────────────────────────────────────────────────────────
  const { data: messageRecord, error: msgErr } = await db
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_type: 'customer',
      content_type: contentType,
      content_text: contentText ?? null,
      media_url: mediaUrl ?? null,
      message_id: evoMessageId,
      status: 'delivered',
      created_at: data.messageTimestamp
        ? new Date((data.messageTimestamp as number) * 1000).toISOString()
        : new Date().toISOString(),
    })
    .select()
    .single();

  if (msgErr) {
    console.error('[evolution/webhook] message insert error:', msgErr);
    return;
  }

  // Update conversation's last-message summary.
  await db
    .from('conversations')
    .update({
      last_message_text: contentText ?? `[${contentType}]`,
      last_message_at: new Date().toISOString(),
      unread_count: ((conversation.unread_count as number) || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversationId);

  // ── Flows engine ──────────────────────────────────────────────────────────
  // Awaited — we need flowConsumed before deciding whether to run automations.
  const flowResult = await dispatchInboundToFlows({
    accountId,
    userId: configOwnerUserId,
    contactId: contact.id,
    conversationId,
    message: {
      kind: 'text',
      text: contentText ?? '',
      meta_message_id: evoMessageId,
    },
    isFirstInboundMessage,
  }).catch((err) => {
    console.error('[evolution/webhook] flows dispatch error:', err);
    return { consumed: false };
  });

  const flowConsumed = flowResult.consumed;

  // ── Automations ───────────────────────────────────────────────────────────
  // Build trigger list — mirrors the Meta webhook's logic.
  const inboundText = contentText ?? '';
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
  )[] = [];

  // Content-level triggers are suppressed when a flow consumed the message.
  if (!flowConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match');
  }

  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message');

  for (const triggerType of automationTriggers) {
    await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contact.id,
      context: {
        message_text: inboundText,
        conversation_id: conversationId,
      },
    }).catch((err) =>
      console.error('[evolution/webhook] automations error:', err)
    );
  }

  // ── AI auto-reply ─────────────────────────────────────────────────────────
  // Only when the flow runner did not consume the message, and there is
  // actual text to reply to.
  if (!flowConsumed && inboundText.trim()) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId,
      contactId: contact.id,
      configOwnerUserId,
    }).catch((err) => {
      console.error('[evolution/webhook] ai-reply error:', err);
    });
  }

  // ── Outbound webhook event ────────────────────────────────────────────────
  await dispatchWebhookEvent(db, accountId, 'message.received', {
    conversation_id: conversationId,
    contact_id: contact.id,
    whatsapp_message_id: evoMessageId,
    content_type: contentType,
    text: contentText,
  }).catch((err) => {
    console.error('[evolution/webhook] webhook dispatch error:', err);
  });
}
