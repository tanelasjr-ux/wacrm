// src/lib/whatsapp/evolution-api.ts
//
// Evolution API wrapper — unofficial WhatsApp client (Baileys-based).
// Each account has one "instance" identified by instance_name.
// All calls use the api_key in the apikey header.
//
// Evolution API docs: https://docs.evolutionfoundation.com.br/evolution-api/connect-instance
// ============================================================

import type { EvolutionConfig } from '@/types';

class EvolutionApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'EvolutionApiError';
    this.status = status;
  }
}

function evoHeaders(cfg: EvolutionConfig): HeadersInit {
  return {
    'Content-Type': 'application/json',
    apikey: cfg.api_key,
  };
}

function evoUrl(cfg: EvolutionConfig, path: string): string {
  const base = cfg.server_url.replace(/\/$/, '');
  return `${base}${path}`;
}

async function evoFetch(
  cfg: EvolutionConfig,
  path: string,
  options: RequestInit = {}
): Promise<unknown> {
  const url = evoUrl(cfg, path);
  const res = await fetch(url, {
    ...options,
    headers: {
      ...evoHeaders(cfg),
      ...(options.headers ?? {}),
    },
  });

  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      detail = JSON.stringify(body);
    } catch {
      detail = await res.text().catch(() => '');
    }
    throw new EvolutionApiError(
      `Evolution API error ${res.status}: ${detail}`,
      res.status
    );
  }

  return res.json();
}

/**
 * Fetch the current QR code for the instance.
 * Returns { qrcode: base64DataUrl, connected: false } when waiting for scan,
 * or { qrcode: null, connected: true } when already connected.
 */
export async function fetchEvolutionQRCode(
  cfg: EvolutionConfig
): Promise<{ qrcode: string | null; connected: boolean }> {
  const data = (await evoFetch(
    cfg,
    `/instance/connect/${encodeURIComponent(cfg.instance_name)}`
  )) as Record<string, unknown>;

  // Evolution returns { instance: { state: 'open' } } when connected
  const state =
    (data?.instance as Record<string, unknown> | undefined)?.state ??
    data?.state;
  if (state === 'open') {
    return { qrcode: null, connected: true };
  }

  // QR code may be nested under different keys depending on Evolution version
  const qrcode =
    (data?.qrcode as Record<string, unknown> | undefined)?.base64 ??
    (data?.base64 as string | undefined) ??
    null;

  return { qrcode: typeof qrcode === 'string' ? qrcode : null, connected: false };
}

/**
 * Get the current connection state of the instance.
 * Returns { state: 'open' | 'close' | 'connecting' }
 */
export async function getEvolutionInstanceStatus(
  cfg: EvolutionConfig
): Promise<{ state: string }> {
  const data = (await evoFetch(
    cfg,
    `/instance/connectionState/${encodeURIComponent(cfg.instance_name)}`
  )) as Record<string, unknown>;

  const state =
    (data?.instance as Record<string, unknown> | undefined)?.state ??
    (data?.state as string | undefined) ??
    'close';

  return { state: String(state) };
}

/**
 * Send a plain text message.
 * Returns the Evolution message ID.
 */
export async function evolutionSendText(args: {
  cfg: EvolutionConfig;
  to: string;
  text: string;
}): Promise<{ messageId: string }> {
  const { cfg, to, text } = args;
  const data = (await evoFetch(
    cfg,
    `/message/sendText/${encodeURIComponent(cfg.instance_name)}`,
    {
      method: 'POST',
      body: JSON.stringify({
        number: to,
        text,
      }),
    }
  )) as Record<string, unknown>;

  const messageId =
    (data?.key as Record<string, unknown> | undefined)?.id ??
    (data?.messageId as string | undefined) ??
    '';

  return { messageId: String(messageId) };
}

/**
 * Send an image, video, document, or audio message.
 * Returns the Evolution message ID.
 */
export async function evolutionSendMedia(args: {
  cfg: EvolutionConfig;
  to: string;
  mediaUrl: string;
  mediaType: 'image' | 'video' | 'document' | 'audio';
  caption?: string;
  filename?: string;
}): Promise<{ messageId: string }> {
  const { cfg, to, mediaUrl, mediaType, caption, filename } = args;

  const body: Record<string, unknown> = {
    number: to,
    mediatype: mediaType,
    media: mediaUrl,
  };
  if (caption) body.caption = caption;
  if (filename) body.fileName = filename;

  const data = (await evoFetch(
    cfg,
    `/message/sendMedia/${encodeURIComponent(cfg.instance_name)}`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    }
  )) as Record<string, unknown>;

  const messageId =
    (data?.key as Record<string, unknown> | undefined)?.id ??
    (data?.messageId as string | undefined) ??
    '';

  return { messageId: String(messageId) };
}
