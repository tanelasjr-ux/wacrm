// src/lib/whatsapp/evolution-media.ts
//
// Evolution/Baileys media messages always carry a `url` field, but it
// points at WhatsApp's raw AES-encrypted CDN blob (the path literally
// ends in `.enc`) — it isn't fetchable/openable without the message's
// mediaKey and Baileys' own decryption routine, which we don't run.
// When the Evolution instance has "Webhook Base64" enabled (Settings →
// Webhook in the Evolution manager), it additionally embeds the
// already-decrypted bytes as a base64 string in the webhook payload —
// this module decodes that and re-hosts it in our own `chat-media`
// Storage bucket so `messages.media_url` points at a real, openable
// file instead of the encrypted WhatsApp-internal one.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { buildMediaPath } from '@/lib/storage/upload-media';

// Matches CHAT_MEDIA_BUCKET in src/components/inbox/message-composer.tsx —
// not imported directly since that file is a 'use client' component.
const CHAT_MEDIA_BUCKET = 'chat-media';

const EXT_BY_MIMETYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/aac': 'aac',
  'audio/mp4': 'm4a',
  'audio/amr': 'amr',
};

function extensionForMimetype(mimetype: string | undefined): string {
  if (!mimetype) return 'bin';
  const base = mimetype.split(';')[0].trim().toLowerCase();
  return EXT_BY_MIMETYPE[base] ?? 'bin';
}

/**
 * Finds the base64 payload Evolution embeds for a media message when
 * "Webhook Base64" is on. Where Evolution places it has shifted across
 * versions, so this checks every location observed in the wild: nested
 * on the specific media object (imageMessage/videoMessage/
 * documentMessage/audioMessage) and top-level on the message envelope.
 * Mirrors the same defensive multi-location lookup already used for the
 * QR code payload in fetchEvolutionQRCode (src/lib/whatsapp/evolution-api.ts).
 */
export function extractEvolutionBase64(
  message: Record<string, unknown> | undefined,
  mediaMsg: Record<string, unknown> | undefined,
): string | null {
  const fromMediaMsg = mediaMsg?.base64 as string | undefined;
  const fromMessage = message?.base64 as string | undefined;
  const value = fromMediaMsg ?? fromMessage;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Decodes a base64 media payload and uploads it to the `chat-media`
 * bucket, returning a public URL. Returns null (logging the reason) on
 * any failure — callers fall back to the raw (encrypted, unusable)
 * Evolution URL rather than dropping the message entirely.
 */
export async function persistEvolutionMediaBase64(params: {
  admin: SupabaseClient;
  accountId: string;
  base64: string;
  mimetype?: string;
  fileName?: string;
}): Promise<string | null> {
  const { admin, accountId, base64, mimetype, fileName } = params;

  let buffer: Buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch (err) {
    console.error('[evolution-media] base64 decode failed:', err);
    return null;
  }
  if (buffer.length === 0) return null;

  const ext = extensionForMimetype(mimetype);
  const name =
    fileName && /\.[^.]+$/.test(fileName) ? fileName : `media.${ext}`;
  const path = buildMediaPath(accountId, name);

  const { error: upErr } = await admin.storage
    .from(CHAT_MEDIA_BUCKET)
    .upload(path, buffer, {
      cacheControl: '3600',
      upsert: false,
      contentType: mimetype || 'application/octet-stream',
    });

  if (upErr) {
    console.error('[evolution-media] storage upload failed:', upErr.message);
    return null;
  }

  const {
    data: { publicUrl },
  } = admin.storage.from(CHAT_MEDIA_BUCKET).getPublicUrl(path);

  return publicUrl;
}
