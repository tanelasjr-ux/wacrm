# Evolution API Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Evolution API as a second WhatsApp provider alongside the existing Meta Cloud API, letting users choose their provider in settings and connect via QR code scan.

**Architecture:** Add a `provider` column + `evolution_config` JSONB to the existing `whatsapp_config` table (no new tables). Create a parallel `evolution-api.ts` lib. Bifurcate `send-message.ts`, `automations/meta-send.ts`, and `flows/meta-send.ts` on `config.provider`. Add a separate Evolution webhook route (different envelope format). Update the settings UI with a provider selector and QR code modal.

**Tech Stack:** Next.js App Router, Supabase, TypeScript, Evolution API REST (instance-based, unofficial WhatsApp Web protocol via Baileys)

## Global Constraints

- Never touch `src/lib/whatsapp/meta-api.ts` — it must remain unchanged
- Never touch the Meta webhook route `src/app/api/whatsapp/webhook/route.ts` — separate routes only
- All DB queries remain account-scoped (`eq('account_id', accountId)`)
- Evolution API base URL and API key come from `evolution_config` JSONB stored in `whatsapp_config` (per-account, user-configurable), NOT from env vars
- Provider field values: `'meta'` (existing default) | `'evolution'` (new)
- `whatsapp_config` stays as one row per account — provider switch replaces the row's config

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `supabase/migrations/037_evolution_provider.sql` | Create | Add `provider` + `evolution_config` columns |
| `src/types/index.ts` | Modify | Extend `WhatsAppConfig` with provider fields |
| `src/lib/whatsapp/evolution-api.ts` | Create | Evolution API wrapper: connect, QR, send text, send media |
| `src/app/api/evolution/webhook/route.ts` | Create | Inbound Evolution webhook handler |
| `src/app/api/evolution/qrcode/route.ts` | Create | Proxy QR code fetch from Evolution server |
| `src/lib/whatsapp/send-message.ts` | Modify | Bifurcate outbound send by `config.provider` |
| `src/lib/automations/meta-send.ts` | Modify | Bifurcate automation sends by `config.provider` |
| `src/lib/flows/meta-send.ts` | Modify | Bifurcate flow sends by `config.provider` |
| `src/components/settings/whatsapp-config.tsx` | Modify | Provider selector tabs + Evolution form + QR modal |

---

### Task 1: Database Migration

**Files:**
- Create: `supabase/migrations/037_evolution_provider.sql`

**Interfaces:**
- Produces: `whatsapp_config.provider TEXT NOT NULL DEFAULT 'meta'`, `whatsapp_config.evolution_config JSONB`
- `evolution_config` shape: `{ server_url: string, instance_name: string, api_key: string }`

- [ ] **Step 1: Write the migration**

```sql
-- ============================================================
-- whatsapp_config: multi-provider support
--
-- Adds a `provider` discriminator and a `evolution_config` JSONB
-- column so accounts can switch between Meta Cloud API (existing)
-- and Evolution API (unofficial, QR-code-based) without schema
-- changes to contacts, messages, or any downstream table.
--
-- evolution_config shape:
--   {
--     "server_url":     "https://evo.myserver.com",
--     "instance_name":  "my-instance",
--     "api_key":        "..."
--   }
--
-- Existing rows keep provider='meta' and evolution_config=NULL.
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'meta'
    CHECK (provider IN ('meta', 'evolution')),
  ADD COLUMN IF NOT EXISTS evolution_config JSONB;

COMMENT ON COLUMN whatsapp_config.provider IS
  'Messaging provider: ''meta'' = Meta Cloud API, ''evolution'' = Evolution API (unofficial)';

COMMENT ON COLUMN whatsapp_config.evolution_config IS
  'Provider-specific config for Evolution API: { server_url, instance_name, api_key }';
```

- [ ] **Step 2: Apply the migration**

```bash
npx supabase db push
# or if using local dev:
npx supabase migration up
```

Expected: no errors, `whatsapp_config` now has `provider` and `evolution_config` columns.

- [ ] **Step 3: Commit**

```bash
git add supabase/migrations/037_evolution_provider.sql
git commit -m "feat(db): add provider + evolution_config to whatsapp_config"
```

---

### Task 2: Extend TypeScript Types

**Files:**
- Modify: `src/types/index.ts:269-288`

**Interfaces:**
- Consumes: Migration from Task 1 (new columns)
- Produces: `WhatsAppConfig.provider`, `WhatsAppConfig.evolution_config`, `EvolutionConfig` interface

- [ ] **Step 1: Add `EvolutionConfig` interface and extend `WhatsAppConfig`**

In `src/types/index.ts`, find the `WhatsAppConfig` interface (around line 269) and replace it with:

```typescript
export interface EvolutionConfig {
  server_url: string;
  instance_name: string;
  api_key: string;
}

export interface WhatsAppConfig {
  id: string;
  user_id: string;
  phone_number_id: string;
  waba_id?: string;
  access_token: string;
  verify_token?: string;
  status: 'connected' | 'disconnected';
  connected_at?: string;
  registered_at?: string;
  subscribed_apps_at?: string;
  last_registration_error?: string;
  /** Discriminates between Meta Cloud API and Evolution API. Defaults to 'meta'. */
  provider: 'meta' | 'evolution';
  /** Populated when provider === 'evolution'. */
  evolution_config?: EvolutionConfig | null;
}
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

Expected: no new errors (existing usages of `WhatsAppConfig` don't reference `provider`, so they're unaffected).

- [ ] **Step 3: Commit**

```bash
git add src/types/index.ts
git commit -m "feat(types): add provider + EvolutionConfig to WhatsAppConfig"
```

---

### Task 3: Evolution API Library

**Files:**
- Create: `src/lib/whatsapp/evolution-api.ts`

**Interfaces:**
- Consumes: `EvolutionConfig` from Task 2
- Produces:
  - `fetchEvolutionQRCode(cfg: EvolutionConfig): Promise<{ qrcode: string | null; connected: boolean }>`
  - `evolutionSendText(args: { cfg: EvolutionConfig; to: string; text: string }): Promise<{ messageId: string }>`
  - `evolutionSendMedia(args: { cfg: EvolutionConfig; to: string; mediaUrl: string; mediaType: 'image' | 'video' | 'document' | 'audio'; caption?: string; filename?: string }): Promise<{ messageId: string }>`
  - `getEvolutionInstanceStatus(cfg: EvolutionConfig): Promise<{ state: string }>`

- [ ] **Step 1: Create the Evolution API wrapper**

```typescript
// src/lib/whatsapp/evolution-api.ts
//
// Evolution API wrapper — unofficial WhatsApp client (Baileys-based).
// Each account has one "instance" identified by instance_name.
// All calls use the api_key in the Authorization header.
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
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/lib/whatsapp/evolution-api.ts
git commit -m "feat(evolution): add Evolution API wrapper (QR, send text/media)"
```

---

### Task 4: QR Code API Route

**Files:**
- Create: `src/app/api/evolution/qrcode/route.ts`

**Interfaces:**
- Consumes: `fetchEvolutionQRCode`, `getEvolutionInstanceStatus` from Task 3
- Produces: `GET /api/evolution/qrcode` → `{ qrcode: string | null, connected: boolean }`

This route is called by the settings UI to poll QR code status. It authenticates via Supabase session, loads the account's `evolution_config` from `whatsapp_config`, then proxies to the Evolution server. This avoids exposing the api_key to the browser.

- [ ] **Step 1: Create the route**

```typescript
// src/app/api/evolution/qrcode/route.ts
import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { fetchEvolutionQRCode } from '@/lib/whatsapp/evolution-api';
import type { EvolutionConfig } from '@/types';

export async function GET() {
  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Resolve account_id from profile
  const { data: profile } = await supabase
    .from('profiles')
    .select('account_id')
    .eq('id', user.id)
    .single();

  if (!profile?.account_id) {
    return NextResponse.json({ error: 'Account not found' }, { status: 404 });
  }

  const { data: config, error: configError } = await supabase
    .from('whatsapp_config')
    .select('provider, evolution_config')
    .eq('account_id', profile.account_id)
    .single();

  if (configError || !config) {
    return NextResponse.json(
      { error: 'WhatsApp not configured' },
      { status: 404 }
    );
  }

  if (config.provider !== 'evolution' || !config.evolution_config) {
    return NextResponse.json(
      { error: 'Evolution API not configured' },
      { status: 400 }
    );
  }

  try {
    const result = await fetchEvolutionQRCode(
      config.evolution_config as EvolutionConfig
    );
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[evolution/qrcode] fetch failed:', message);
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 3: Commit**

```bash
git add src/app/api/evolution/qrcode/route.ts
git commit -m "feat(evolution): add /api/evolution/qrcode proxy route"
```

---

### Task 5: Evolution Inbound Webhook Route

**Files:**
- Create: `src/app/api/evolution/webhook/route.ts`

**Interfaces:**
- Consumes: Supabase admin client, existing helpers: `findExistingContact`, `isUniqueViolation`, `normalizePhone`, `runAutomationsForTrigger`, `dispatchInboundToFlows`, `dispatchInboundToAiReply`, `dispatchWebhookEvent`
- Produces: `POST /api/evolution/webhook` → 200 OK

Evolution webhook payload shape (sent to a URL you configure in the Evolution instance settings):
```json
{
  "event": "messages.upsert",
  "instance": "my-instance",
  "data": {
    "key": { "remoteJid": "5511999999999@s.whatsapp.net", "id": "MSG_ID" },
    "pushName": "John Doe",
    "message": { "conversation": "hello" },
    "messageType": "conversation",
    "messageTimestamp": 1700000000
  }
}
```

- [ ] **Step 1: Create the route**

```typescript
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
import { createClient } from '@supabase/supabase-js';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';
import type { EvolutionConfig } from '@/types';

export const maxDuration = 60;

let _adminClient: ReturnType<typeof createClient> | null = null;
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }
  return _adminClient;
}

// Extract the bare phone number from a WhatsApp JID (e.g. "5511999999999@s.whatsapp.net" → "5511999999999")
function jidToPhone(jid: string): string {
  return jid.split('@')[0].replace(/[^0-9]/g, '');
}

// Normalise Evolution messageType to our content_type enum
function mapContentType(evoType: string): string {
  const map: Record<string, string> = {
    conversation: 'text',
    extendedTextMessage: 'text',
    imageMessage: 'image',
    videoMessage: 'video',
    documentMessage: 'document',
    audioMessage: 'audio',
    stickerMessage: 'image',
  };
  return map[evoType] ?? 'text';
}

function extractText(data: Record<string, unknown>): string | null {
  const msg = data.message as Record<string, unknown> | undefined;
  if (!msg) return null;
  return (
    (msg.conversation as string | undefined) ??
    (msg.extendedTextMessage as Record<string, unknown> | undefined)?.text as string | undefined ??
    null
  );
}

function extractMediaUrl(data: Record<string, unknown>): string | null {
  // Evolution sends media as base64 or a URL depending on configuration.
  // If the instance is set to send URLs, they appear in directPath or url.
  const msg = data.message as Record<string, unknown> | undefined;
  if (!msg) return null;
  const mediaMsg =
    (msg.imageMessage as Record<string, unknown> | undefined) ??
    (msg.videoMessage as Record<string, unknown> | undefined) ??
    (msg.documentMessage as Record<string, unknown> | undefined) ??
    (msg.audioMessage as Record<string, unknown> | undefined);
  if (!mediaMsg) return null;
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

  // Only process incoming messages
  if (event !== 'messages.upsert') {
    return NextResponse.json({ ok: true });
  }

  if (!instanceName) {
    return NextResponse.json({ error: 'Missing instance' }, { status: 400 });
  }

  // Return 200 immediately; process async with after()
  after(async () => {
    try {
      await processEvolutionMessage({ body, instanceName });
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
  // The instance_name is stored inside evolution_config JSONB.
  const { data: configs, error: configErr } = await db
    .from('whatsapp_config')
    .select('id, account_id, evolution_config, provider')
    .eq('provider', 'evolution');

  if (configErr || !configs?.length) {
    console.warn('[evolution/webhook] no evolution configs found');
    return;
  }

  const config = configs.find(
    (c) =>
      (c.evolution_config as EvolutionConfig | null)?.instance_name === instanceName
  );

  if (!config) {
    console.warn(`[evolution/webhook] no config for instance "${instanceName}"`);
    return;
  }

  const accountId = config.account_id as string;
  const data = body.data as Record<string, unknown> | undefined;
  if (!data) return;

  const key = data.key as Record<string, unknown> | undefined;
  if (!key) return;

  // Skip messages sent by us (fromMe = true)
  if (key.fromMe === true) return;

  const remoteJid = key.remoteJid as string | undefined;
  if (!remoteJid || remoteJid.endsWith('@g.us')) {
    // Skip group messages for now
    return;
  }

  const rawPhone = jidToPhone(remoteJid);
  const phone = normalizePhone(rawPhone);
  const pushName = (data.pushName as string | undefined) ?? null;
  const messageType = (data.messageType as string | undefined) ?? 'conversation';
  const contentType = mapContentType(messageType);
  const contentText = extractText(data);
  const mediaUrl = extractMediaUrl(data);
  const evoMessageId = (key.id as string | undefined) ?? '';

  // Find or create contact
  let contact = await findExistingContact(db, accountId, phone);
  if (!contact) {
    const { data: newContact, error: insertErr } = await db
      .from('contacts')
      .insert({
        account_id: accountId,
        phone,
        name: pushName ?? phone,
      })
      .select()
      .single();

    if (insertErr) {
      if (isUniqueViolation(insertErr)) {
        // Race condition — fetch the row that was just inserted
        contact = await findExistingContact(db, accountId, phone);
      } else {
        console.error('[evolution/webhook] contact insert error:', insertErr);
        return;
      }
    } else {
      contact = newContact;
    }
  }

  if (!contact) {
    console.error('[evolution/webhook] could not resolve contact for', phone);
    return;
  }

  // Find or create conversation
  let { data: conversation } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contact.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  if (!conversation) {
    const { data: newConv } = await db
      .from('conversations')
      .insert({ account_id: accountId, contact_id: contact.id, status: 'open' })
      .select('id')
      .single();
    conversation = newConv;
  }

  if (!conversation) {
    console.error('[evolution/webhook] could not resolve conversation for contact', contact.id);
    return;
  }

  // Persist the inbound message
  const { data: messageRecord, error: msgErr } = await db
    .from('messages')
    .insert({
      conversation_id: conversation.id,
      sender_type: 'customer',
      content_type: contentType,
      content_text: contentText ?? null,
      media_url: mediaUrl ?? null,
      message_id: evoMessageId,
      status: 'delivered',
    })
    .select()
    .single();

  if (msgErr) {
    console.error('[evolution/webhook] message insert error:', msgErr);
    return;
  }

  // Update conversation last message
  await db
    .from('conversations')
    .update({
      last_message_text: contentText ?? `[${contentType}]`,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id);

  // Dispatch to Flows engine (may consume the message)
  const consumed = await dispatchInboundToFlows({
    db,
    accountId,
    contactId: contact.id,
    conversationId: conversation.id,
    messageId: messageRecord.id,
    contentText: contentText ?? '',
    contentType,
  }).catch((err) => {
    console.error('[evolution/webhook] flows dispatch error:', err);
    return false;
  });

  if (!consumed) {
    // Automations
    await runAutomationsForTrigger({
      db,
      accountId,
      contactId: contact.id,
      conversationId: conversation.id,
      messageId: messageRecord.id,
      contentText: contentText ?? '',
    }).catch((err) => {
      console.error('[evolution/webhook] automations error:', err);
    });

    // AI auto-reply
    await dispatchInboundToAiReply({
      db,
      accountId,
      contactId: contact.id,
      conversationId: conversation.id,
      messageId: messageRecord.id,
    }).catch((err) => {
      console.error('[evolution/webhook] ai-reply error:', err);
    });
  }

  // Public API webhook event
  await dispatchWebhookEvent({
    accountId,
    event: 'message.received',
    payload: {
      message_id: messageRecord.id,
      conversation_id: conversation.id,
      contact_id: contact.id,
      content_type: contentType,
      content_text: contentText,
    },
  }).catch((err) => {
    console.error('[evolution/webhook] webhook dispatch error:', err);
  });
}
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

Fix any errors. The dispatch helpers (`dispatchInboundToFlows`, `runAutomationsForTrigger`, etc.) may have different parameter shapes than what's shown — check the actual function signatures in their source files and align the call sites.

- [ ] **Step 3: Commit**

```bash
git add src/app/api/evolution/webhook/route.ts
git commit -m "feat(evolution): add inbound Evolution webhook route"
```

---

### Task 6: Bifurcate `send-message.ts` by Provider

**Files:**
- Modify: `src/lib/whatsapp/send-message.ts:183-516`

**Interfaces:**
- Consumes: `evolutionSendText`, `evolutionSendMedia` from Task 3
- Produces: same `sendMessageToConversation` signature, now handles both providers

The only change is in the `attempt()` function and the `accessToken` / `config` usage. For Evolution, we don't need `accessToken` or `phone_number_id` — we use `evolutionSendText`/`evolutionSendMedia` with the `evolution_config`. Note: Evolution does not support templates or interactive messages — throw a clear error for those.

- [ ] **Step 1: Add Evolution imports at top of `send-message.ts`**

After the existing imports (around line 44), add:

```typescript
import {
  evolutionSendText,
  evolutionSendMedia,
} from '@/lib/whatsapp/evolution-api';
import type { EvolutionConfig } from '@/types';
```

- [ ] **Step 2: Replace the `attempt()` function and the send block**

Find this block in `send-message.ts` (around line 332):

```typescript
  const attempt = async (phone: string): Promise<string> => {
```

Replace the entire `attempt` function AND the retry loop below it (lines 332–431) with:

```typescript
  // ── Evolution API path ──────────────────────────────────────────────
  if (config.provider === 'evolution') {
    const evoCfg = config.evolution_config as EvolutionConfig | null;
    if (!evoCfg) {
      throw new SendMessageError(
        'whatsapp_not_configured',
        'Evolution API config missing. Re-save your settings.',
        400
      );
    }

    if (messageType === 'template' || messageType === 'interactive') {
      throw new SendMessageError(
        'bad_request',
        `Message type "${messageType}" is not supported with Evolution API. Use "text" or a media type.`,
        400
      );
    }

    let waMessageId = '';
    if (isMediaKind) {
      const result = await evolutionSendMedia({
        cfg: evoCfg,
        to: sanitizedPhone,
        mediaUrl: mediaUrl!,
        mediaType: messageType as 'image' | 'video' | 'document' | 'audio',
        caption: contentText || undefined,
        filename: filename || undefined,
      });
      waMessageId = result.messageId;
    } else {
      const result = await evolutionSendText({
        cfg: evoCfg,
        to: sanitizedPhone,
        text: contentText!,
      });
      waMessageId = result.messageId;
    }

    // Persist and return (same DB logic as Meta path below)
    const { data: messageRecord, error: msgError } = await db
      .from('messages')
      .insert({
        conversation_id: conversationId,
        sender_type: 'agent',
        content_type: messageType,
        content_text: contentText ?? null,
        media_url: mediaUrl || null,
        message_id: waMessageId,
        status: 'sent',
        reply_to_message_id: replyToMessageId || null,
      })
      .select()
      .single();

    if (msgError) {
      throw new SendMessageError(
        'db_error',
        `Message sent to Evolution but failed to save to DB: ${msgError.message}`,
        500
      );
    }

    await db
      .from('conversations')
      .update({
        last_message_text: contentText || `[${messageType}]`,
        last_message_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', conversationId);

    return { messageId: messageRecord.id, whatsappMessageId: waMessageId };
  }
  // ── End Evolution path ──────────────────────────────────────────────

  const accessToken = decrypt(config.access_token);

  // Self-heal legacy CBC ciphertexts. Fire-and-forget; idempotent.
  if (isLegacyFormat(config.access_token)) {
    void db
      .from('whatsapp_config')
      .update({ access_token: encrypt(accessToken) })
      .eq('id', config.id)
      .then(({ error }: { error: { message: string } | null }) => {
        if (error) {
          console.warn(
            '[send-message] access_token GCM upgrade failed:',
            error.message
          );
        }
      });
  }
```

> **Note:** Move the `const accessToken = decrypt(...)` and `isLegacyFormat` block (currently around line 265) into the Meta-only section. Also move the `contextMessageId` resolution and `templateRow` resolution to inside the Meta path (they're not needed for Evolution). The Evolution early-return above means the rest of the function only runs for Meta.

- [ ] **Step 3: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 4: Commit**

```bash
git add src/lib/whatsapp/send-message.ts
git commit -m "feat(evolution): bifurcate send-message.ts by provider"
```

---

### Task 7: Bifurcate Engine Senders by Provider

**Files:**
- Modify: `src/lib/automations/meta-send.ts`
- Modify: `src/lib/flows/meta-send.ts`

**Interfaces:**
- Consumes: `evolutionSendText`, `evolutionSendMedia` from Task 3

Both engine files follow the same pattern: load config, then call Meta. We need to add an Evolution branch after config load.

- [ ] **Step 1: Add Evolution import to `automations/meta-send.ts`**

At the top, after existing imports:

```typescript
import {
  evolutionSendText,
} from '@/lib/whatsapp/evolution-api';
import type { EvolutionConfig } from '@/types';
```

- [ ] **Step 2: Find `sendViaMeta` in `automations/meta-send.ts` and add Evolution branch**

Read the full `sendViaMeta` function. After the config is loaded (the `whatsapp_config` SELECT), add this branch before the Meta logic:

```typescript
  // Evolution API path
  if (config.provider === 'evolution') {
    const evoCfg = config.evolution_config as EvolutionConfig | null;
    if (!evoCfg) throw new Error('Evolution config missing');

    if (input.kind === 'template') {
      throw new Error('Template messages not supported with Evolution API');
    }

    const phone = normalizePhone(contact.phone);
    const result = await evolutionSendText({
      cfg: evoCfg,
      to: phone,
      text: (input as SendTextArgs & { kind: 'text' }).text,
    });

    await db.from('messages').insert({
      conversation_id: input.conversationId,
      sender_type: 'bot',
      content_type: 'text',
      content_text: (input as SendTextArgs & { kind: 'text' }).text,
      message_id: result.messageId,
      status: 'sent',
    });

    return { whatsapp_message_id: result.messageId };
  }
```

Add `import { normalizePhone } from '@/lib/whatsapp/phone-utils'` if not already imported.

- [ ] **Step 3: Repeat for `flows/meta-send.ts`**

Read `src/lib/flows/meta-send.ts`. Identify where `whatsapp_config` is loaded in each engine send function. Add the same Evolution branch pattern (load config → check provider → call evolutionSendText) for `engineSendInteractiveButtons` and `engineSendInteractiveList` (for those, throw an unsupported error for Evolution since interactive is Meta-only).

- [ ] **Step 4: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 5: Commit**

```bash
git add src/lib/automations/meta-send.ts src/lib/flows/meta-send.ts
git commit -m "feat(evolution): bifurcate engine senders by provider"
```

---

### Task 8: Settings UI — Provider Selector + QR Code Modal

**Files:**
- Modify: `src/components/settings/whatsapp-config.tsx`

**Interfaces:**
- Consumes: `/api/evolution/qrcode` route from Task 4
- Produces: UI with provider selector tabs, conditional form fields, QR code modal

The component is currently ~840 lines. The approach: add a `provider` state (`'meta' | 'evolution'`), render tabs to switch, and show Evolution-specific form (server_url, instance_name, api_key) + a "Connect via QR Code" button that opens a modal with polling.

- [ ] **Step 1: Add provider state and Evolution form state near the top of the component**

After the existing state declarations (around line 71), add:

```typescript
  // Provider selection
  const [provider, setProvider] = useState<'meta' | 'evolution'>('meta');

  // Evolution-specific form fields
  const [evoServerUrl, setEvoServerUrl] = useState('');
  const [evoInstanceName, setEvoInstanceName] = useState('');
  const [evoApiKey, setEvoApiKey] = useState('');
  const [showEvoApiKey, setShowEvoApiKey] = useState(false);

  // QR code modal
  const [showQrModal, setShowQrModal] = useState(false);
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [qrPolling, setQrPolling] = useState(false);
  const [evoConnected, setEvoConnected] = useState(false);
```

- [ ] **Step 2: Populate Evolution fields when config loads**

In the `fetchConfig` function, after setting existing Meta fields, add:

```typescript
    if (data.provider === 'evolution') {
      setProvider('evolution');
      const evoCfg = data.evolution_config as { server_url?: string; instance_name?: string; api_key?: string } | null;
      setEvoServerUrl(evoCfg?.server_url ?? '');
      setEvoInstanceName(evoCfg?.instance_name ?? '');
      setEvoApiKey(evoCfg?.api_key ?? '');
    } else {
      setProvider('meta');
    }
```

- [ ] **Step 3: Add QR polling function**

```typescript
  const pollQrCode = useCallback(async () => {
    setQrPolling(true);
    setQrCode(null);
    setEvoConnected(false);
    setShowQrModal(true);

    let attempts = 0;
    const maxAttempts = 40; // ~2 minutes at 3s intervals

    const poll = async () => {
      if (attempts >= maxAttempts) {
        setQrPolling(false);
        toast.error('QR code timed out. Please try again.');
        return;
      }
      attempts++;

      try {
        const res = await fetch('/api/evolution/qrcode');
        const data = await res.json();
        if (data.connected) {
          setEvoConnected(true);
          setQrPolling(false);
          toast.success('WhatsApp connected via Evolution API!');
          return;
        }
        if (data.qrcode) {
          setQrCode(data.qrcode);
        }
        setTimeout(poll, 3000);
      } catch {
        setTimeout(poll, 3000);
      }
    };

    await poll();
  }, []);
```

- [ ] **Step 4: Update the save handler to include provider + evolution_config**

In the existing save handler, change the upsert payload to:

```typescript
    const upsertPayload =
      provider === 'evolution'
        ? {
            account_id: accountId,
            provider: 'evolution' as const,
            evolution_config: {
              server_url: evoServerUrl.trim(),
              instance_name: evoInstanceName.trim(),
              api_key: evoApiKey.trim(),
            },
            // Clear Meta-specific fields
            phone_number_id: '',
            access_token: '',
            status: 'disconnected' as const,
          }
        : {
            account_id: accountId,
            provider: 'meta' as const,
            phone_number_id: phoneNumberId.trim(),
            waba_id: wabaId.trim() || null,
            access_token: accessToken,
            verify_token: verifyToken || null,
            status: 'connected' as const,
            evolution_config: null,
          };
```

- [ ] **Step 5: Add provider tabs and conditional form rendering**

Before the existing Meta form fields, add a provider selector. After the existing `<SettingsPanelHead>`, wrap the form content:

```tsx
      {/* Provider selector */}
      <div className="flex gap-2 mb-6">
        <Button
          type="button"
          variant={provider === 'meta' ? 'default' : 'outline'}
          onClick={() => setProvider('meta')}
        >
          Meta (Official)
        </Button>
        <Button
          type="button"
          variant={provider === 'evolution' ? 'default' : 'outline'}
          onClick={() => setProvider('evolution')}
        >
          Evolution API
        </Button>
      </div>

      {provider === 'meta' && (
        <>
          {/* EXISTING Meta form fields — no changes here */}
        </>
      )}

      {provider === 'evolution' && (
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="evo-server-url">Server URL</Label>
            <Input
              id="evo-server-url"
              placeholder="https://evo.yourserver.com"
              value={evoServerUrl}
              onChange={(e) => setEvoServerUrl(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="evo-instance-name">Instance Name</Label>
            <Input
              id="evo-instance-name"
              placeholder="my-instance"
              value={evoInstanceName}
              onChange={(e) => setEvoInstanceName(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="evo-api-key">API Key</Label>
            <div className="relative">
              <Input
                id="evo-api-key"
                type={showEvoApiKey ? 'text' : 'password'}
                placeholder="Your Evolution API key"
                value={evoApiKey}
                onChange={(e) => setEvoApiKey(e.target.value)}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute right-2 top-1/2 -translate-y-1/2"
                onClick={() => setShowEvoApiKey((v) => !v)}
              >
                {showEvoApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </Button>
            </div>
          </div>

          <Button
            type="button"
            variant="outline"
            onClick={pollQrCode}
            disabled={!evoServerUrl || !evoInstanceName || !evoApiKey}
          >
            Connect via QR Code
          </Button>

          {evoConnected && (
            <Alert>
              <CheckCircle2 className="h-4 w-4" />
              <AlertTitle>Connected</AlertTitle>
              <AlertDescription>
                WhatsApp is connected via Evolution API.
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}
```

- [ ] **Step 6: Add QR code modal**

At the end of the component JSX (before the final closing tag):

```tsx
      {/* QR Code Modal */}
      {showQrModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="bg-white dark:bg-gray-900 rounded-lg p-8 shadow-xl max-w-sm w-full text-center space-y-4">
            <h3 className="text-lg font-semibold">Scan QR Code</h3>
            <p className="text-sm text-muted-foreground">
              Open WhatsApp on your phone → Linked Devices → Link a Device
            </p>

            {qrPolling && !qrCode && (
              <div className="flex justify-center py-8">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              </div>
            )}

            {qrCode && !evoConnected && (
              <img
                src={qrCode}
                alt="WhatsApp QR Code"
                className="mx-auto w-64 h-64 object-contain"
              />
            )}

            {evoConnected && (
              <div className="flex flex-col items-center gap-2 py-4">
                <CheckCircle2 className="h-12 w-12 text-green-500" />
                <p className="font-medium">Connected!</p>
              </div>
            )}

            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setShowQrModal(false);
                setQrPolling(false);
              }}
            >
              Close
            </Button>
          </div>
        </div>
      )}
```

- [ ] **Step 7: Verify TypeScript compiles and app loads**

```bash
npx tsc --noEmit
npm run dev
```

Navigate to Settings → WhatsApp. Verify provider tabs appear and switch correctly.

- [ ] **Step 8: Commit**

```bash
git add src/components/settings/whatsapp-config.tsx
git commit -m "feat(evolution): add provider selector + QR code modal to settings UI"
```

---

## Self-Review

### Spec coverage check

| Requirement | Task |
|---|---|
| Second WhatsApp provider (Evolution API) | Task 3 |
| QR code connection flow | Tasks 3, 4, 8 |
| Provider selector in settings UI | Task 8 |
| No breakage to Meta path | Tasks 6, 7 (Meta path unchanged, only Evolution branch added) |
| DB schema non-destructive | Task 1 (additive migration, DEFAULT 'meta') |
| Inbound messages from Evolution | Task 5 |
| Outbound messages via Evolution | Task 6 |
| Automation/Flow sends via Evolution | Task 7 |

### Gap: Evolution webhook URL configuration

The Evolution API requires the user to configure the webhook URL in their Evolution instance settings. The settings UI should display this URL. **Add to Task 8 Step 5:**

After saving Evolution config, show an info block:
```tsx
<Alert>
  <AlertDescription>
    Configure your Evolution webhook URL to:<br/>
    <code className="text-xs">{window.location.origin}/api/evolution/webhook</code>
  </AlertDescription>
</Alert>
```

### Gap: `normalizePhone` vs Evolution phone format

Evolution JIDs use the full country+number without `+`. `normalizePhone` from the Meta path strips `+` and normalizes — verify it handles this correctly. In Task 5, `jidToPhone()` strips the JID suffix and `normalizePhone` handles the rest. ✓

### Type consistency

- `EvolutionConfig` defined in Task 2, used in Tasks 3, 4, 5, 6, 7, 8 — consistent.
- `config.provider` accessed as `config.provider === 'evolution'` everywhere — consistent.
- `evolution_config` accessed with `as EvolutionConfig | null` cast everywhere — consistent.
