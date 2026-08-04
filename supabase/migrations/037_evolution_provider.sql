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
