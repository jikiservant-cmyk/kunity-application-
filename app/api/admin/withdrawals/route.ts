import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { verifyAdminAndTenant, assertTenantMatch } from '@/lib/admin-auth';
import { apiLimiter } from '@/lib/rate-limit';
import { toInetOrNull, toUuidOrNull } from '@/lib/audit-logger';
import {
  WITHDRAWAL_KEYS,
  WITHDRAWAL_DEFAULTS,
  validateWithdrawalSettings,
  type WithdrawalSettings,
} from '@/lib/withdrawal-settings';

// Per-SACCO withdrawal configuration for the admin console.
//
// This is the control a SACCO uses to say "we do not offer withdrawals" (the
// master switch) and to set their own money ceilings. Everything is scoped to
// the caller's own tenant; the client never names another SACCO except a global
// admin, exactly like /api/admin/products.
//
// SECURITY POSTURE
//   * Reads go to kunity.org_settings filtered by organization_id.
//   * Writes are a single upsert per key, keyed by (organization_id, key), which
//     is the live primary key. No row anywhere else is touched.
//   * withdraw.enabled is written through `set_enabled` only, so the switch
//     cannot be flipped by a bulk settings save the way an accidental form
//     submit might.
//   * Audit is written to kunity.audit_events. lib/audit-logger writes to
//     kunity.audit_log, WHICH DOES NOT EXIST LIVE, so its errors are swallowed
//     and nothing is recorded. This route does not use it. See A_NOTE below.

const SETTING_KEYS = Object.values(WITHDRAWAL_KEYS);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface OrgSettingsRow {
  key: string;
  value: string | null;
}

/** Build the settings object from raw rows, applying documented defaults. */
function fromRows(rows: OrgSettingsRow[]): WithdrawalSettings {
  const map = new Map(rows.map((r) => [r.key, r.value]));

  const num = (key: string, fallback: number) => {
    const raw = map.get(key);
    if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return n;
  };

  const rawEnabled = String(map.get(WITHDRAWAL_KEYS.enabled) ?? '').trim().toLowerCase();
  const enabled = ['true', 't', 'yes', 'y', 'on', '1'].includes(rawEnabled);

  return {
    enabled,
    maxPerTxn: num(WITHDRAWAL_KEYS.maxPerTxn, WITHDRAWAL_DEFAULTS.maxPerTxn),
    maxPerDay: num(WITHDRAWAL_KEYS.maxPerDay, WITHDRAWAL_DEFAULTS.maxPerDay),
    maxPerDayCount: num(WITHDRAWAL_KEYS.maxPerDayCount, WITHDRAWAL_DEFAULTS.maxPerDayCount),
    timezone: String(map.get(WITHDRAWAL_KEYS.timezone) ?? '').trim() || WITHDRAWAL_DEFAULTS.timezone,
  };
}

export async function POST(req: NextRequest) {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!supabaseUrl || !supabaseServiceKey) {
      return NextResponse.json({ error: 'Server database configuration missing' }, { status: 500 });
    }
    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const body = await req.json().catch(() => ({}));
    const { token, organizationId, action } = body as {
      token?: string; organizationId?: string; action?: string;
    };
    if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const authResult = await verifyAdminAndTenant(supabaseAdmin, token);
    if (authResult.error || !authResult.auth) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }
    const adminAuth = authResult.auth;

    try {
      await apiLimiter.check(60, `admin:withdrawals:${adminAuth.user.id}`);
    } catch {
      return NextResponse.json({ error: 'Too many requests. Please wait a moment.' }, { status: 429 });
    }

    const targetOrgId = adminAuth.isGlobalAdmin
      ? (organizationId || adminAuth.tenantId)
      : adminAuth.tenantId;
    if (!targetOrgId) return NextResponse.json({ error: 'Organization is required' }, { status: 400 });

    const tenantCheck = assertTenantMatch(adminAuth, targetOrgId);
    if (!tenantCheck.allowed) return NextResponse.json({ error: tenantCheck.error }, { status: 403 });

    // A global admin may name any organization. Verify it actually exists before
    // writing settings for it: an invented id would otherwise create orphan
    // kunity.org_settings rows and an audit trail pointing at nothing. This does
    // not grant access — assertTenantMatch already decided that — it only stops
    // writes to a tenant that is not real.
    if (!UUID_RE.test(targetOrgId)) {
      return NextResponse.json({ error: 'Invalid organization id' }, { status: 400 });
    }
    const { data: targetOrg, error: orgErr } = await supabaseAdmin
      .schema('kunity')
      .from('organizations')
      .select('id')
      .eq('id', targetOrgId)
      .maybeSingle();
    if (orgErr) {
      console.error('[admin/withdrawals] organization lookup failed:', orgErr);
      return NextResponse.json({ error: 'Could not verify the organization' }, { status: 500 });
    }
    if (!targetOrg) {
      return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
    }

    const ip = toInetOrNull(req.headers.get('x-forwarded-for'));
    const ua = req.headers.get('user-agent') || undefined;

    // ---------------------------------------------------------------- list --
    if (action === 'list') {
      const { data, error } = await supabaseAdmin
        .schema('kunity')
        .from('org_settings')
        .select('key, value')
        .eq('organization_id', targetOrgId)
        .in('key', SETTING_KEYS);

      if (error) {
        console.error('[admin/withdrawals] list failed:', error);
        return NextResponse.json({ error: 'Could not load withdrawal settings' }, { status: 500 });
      }

      const settings = fromRows((data as OrgSettingsRow[]) || []);
      // `configured` lets the console distinguish "off because never set up"
      // from "deliberately turned off".
      const configured = ((data as OrgSettingsRow[]) || []).some(
        (r) => r.key === WITHDRAWAL_KEYS.enabled
      );

      return NextResponse.json({ success: true, settings, defaults: WITHDRAWAL_DEFAULTS, configured });
    }

    // -------------------------------------------------------------- toggle --
    if (action === 'set_enabled') {
      if (typeof body.enabled !== 'boolean') {
        return NextResponse.json({ error: 'enabled must be true or false' }, { status: 400 });
      }

      const { error } = await supabaseAdmin
        .schema('kunity')
        .from('org_settings')
        .upsert(
          {
            organization_id: targetOrgId,
            key: WITHDRAWAL_KEYS.enabled,
            value: body.enabled ? 'true' : 'false',
            // kunity.profiles is empty live and updated_by FKs to it, so we
            // cannot attribute this. Writing NULL is correct; writing the admin
            // id would fail with 23503.
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'organization_id,key' }
        );

      if (error) {
        console.error('[admin/withdrawals] set_enabled failed:', error);
        return NextResponse.json({ error: 'Could not save the withdrawal switch' }, { status: 500 });
      }

      // A_NOTE: kunity.audit_log does not exist, so logAudit() silently no-ops.
      // Record the change where the money engine already writes instead.
      await supabaseAdmin.schema('kunity').from('audit_events').insert({
        organization_id: targetOrgId,
        actor_id: null,           // see updated_by note above
        event_type: 'settings.withdrawals_toggled',
        entity_type: 'organization',
        entity_id: toUuidOrNull(targetOrgId),
        description: `Withdrawals ${body.enabled ? 'ENABLED' : 'DISABLED'} for this SACCO`,
        metadata: { enabled: body.enabled, source: 'admin_console' },
        ip_address: ip || null,
        user_agent: ua || null,
      });

      return NextResponse.json({ success: true, enabled: body.enabled });
    }

    // --------------------------------------------------------------- save --
    if (action === 'save') {
      const v = validateWithdrawalSettings(body.settings);
      if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 });

      const rows = [
        { key: WITHDRAWAL_KEYS.maxPerTxn, value: String(v.value.maxPerTxn) },
        { key: WITHDRAWAL_KEYS.maxPerDay, value: String(v.value.maxPerDay) },
        { key: WITHDRAWAL_KEYS.maxPerDayCount, value: String(v.value.maxPerDayCount) },
        { key: WITHDRAWAL_KEYS.timezone, value: v.value.timezone },
      ].map((r) => ({
        organization_id: targetOrgId,
        key: r.key,
        value: r.value,
        updated_at: new Date().toISOString(),
      }));

      const { error } = await supabaseAdmin
        .schema('kunity')
        .from('org_settings')
        .upsert(rows, { onConflict: 'organization_id,key' });

      if (error) {
        console.error('[admin/withdrawals] save failed:', error);
        return NextResponse.json({ error: 'Could not save withdrawal limits' }, { status: 500 });
      }

      await supabaseAdmin.schema('kunity').from('audit_events').insert({
        organization_id: targetOrgId,
        actor_id: null,
        event_type: 'settings.withdrawal_limits_saved',
        entity_type: 'organization',
        entity_id: toUuidOrNull(targetOrgId),
        description: `Withdrawal limits set: ${v.value.maxPerTxn} per transaction, ` +
          `${v.value.maxPerDay} per day, ${v.value.maxPerDayCount} per day`,
        metadata: { ...v.value, source: 'admin_console' },
        ip_address: ip || null,
        user_agent: ua || null,
      });

      return NextResponse.json({ success: true, settings: v.value });
    }

    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  } catch (err: unknown) {
    console.error('Error in /api/admin/withdrawals:', err);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
