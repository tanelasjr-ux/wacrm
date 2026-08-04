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
