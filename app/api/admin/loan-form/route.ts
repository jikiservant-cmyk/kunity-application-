import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { verifyAdminAndTenant, assertTenantMatch } from '@/lib/admin-auth';
import { apiLimiter } from '@/lib/rate-limit';
import { toInetOrNull, toUuidOrNull } from '@/lib/audit-logger';
import {
  LOAN_FORM_POLICY_KEY,
  LOAN_FORM_PRESETS,
  parseLoanFormPolicy,
  serializeLoanFormPolicy,
  validateLoanFormPolicyInput,
} from '@/lib/loan-form-policy';

// Per-SACCO loan application form configuration for the admin console.
//
// This is the control a SACCO uses to decide WHICH fields its loan application
// asks for and which are mandatory. It stores one JSON document under
// kunity.org_settings key 'form.loan.fields'. Nothing else is written.
//
// SECURITY POSTURE (same shape as /api/admin/withdrawals, which this copies)
//   * The client NEVER names the fields: it sends a state per known field, and
//     lib/loan-form-policy rejects anything that is not required/optional/hidden.
//   * Reads and writes are scoped to the caller's own tenant; only a global
//     admin may name another organization, and assertTenantMatch decides.
//   * The audit row goes to kunity.audit_events, because lib/audit-logger's
//     target table (kunity.audit_log) does not exist live.
//   * A save is a single upsert on (organization_id, key) — the live primary
//     key — so a partial write is impossible.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
      await apiLimiter.check(60, `admin:loan-form:${adminAuth.user.id}`);
    } catch {
      return NextResponse.json({ error: 'Too many requests. Please wait a moment.' }, { status: 429 });
    }

    const targetOrgId = adminAuth.isGlobalAdmin
      ? (organizationId || adminAuth.tenantId)
      : adminAuth.tenantId;
    if (!targetOrgId) return NextResponse.json({ error: 'Organization is required' }, { status: 400 });

    const tenantCheck = assertTenantMatch(adminAuth, targetOrgId);
    if (!tenantCheck.allowed) return NextResponse.json({ error: tenantCheck.error }, { status: 403 });

    if (!UUID_RE.test(targetOrgId)) {
      return NextResponse.json({ error: 'Invalid organization id' }, { status: 400 });
    }
    // An invented id would create orphan org_settings rows and an audit trail
    // pointing at nothing. assertTenantMatch already decided access; this only
    // confirms the tenant is real.
    const { data: targetOrg, error: orgErr } = await supabaseAdmin
      .schema('kunity')
      .from('organizations')
      .select('id')
      .eq('id', targetOrgId)
      .maybeSingle();
    if (orgErr) {
      console.error('[admin/loan-form] organization lookup failed:', orgErr);
      return NextResponse.json({ error: 'Could not verify the organization' }, { status: 500 });
    }
    if (!targetOrg) return NextResponse.json({ error: 'Organization not found' }, { status: 404 });

    const ip = toInetOrNull(req.headers.get('x-forwarded-for'));
    const ua = req.headers.get('user-agent') || undefined;

    // ---------------------------------------------------------------- list --
    if (action === 'list') {
      const { data, error } = await supabaseAdmin
        .schema('kunity')
        .from('org_settings')
        .select('key, value')
        .eq('organization_id', targetOrgId)
        .eq('key', LOAN_FORM_POLICY_KEY);

      if (error) {
        console.error('[admin/loan-form] list failed:', error);
        return NextResponse.json({ error: 'Could not load the loan form settings' }, { status: 500 });
      }

      const row = (data || [])[0] as { value: string | null } | undefined;
      const policy = parseLoanFormPolicy(row?.value ?? null);

      return NextResponse.json({
        success: true,
        policy,
        // Lets the console tell "never configured" apart from "deliberately minimal".
        configured: Boolean(row),
        presets: Object.entries(LOAN_FORM_PRESETS).map(([key, p]) => ({
          key, label: p.label, hint: p.hint, policy: p.policy,
        })),
      });
    }

    // ---------------------------------------------------------------- save --
    if (action === 'save') {
      // `preset` is a convenience: the console may send a preset key instead of
      // a full policy, and the server expands it. A preset is never trusted as
      // an opaque blob — it is looked up here and then validated like any input.
      let candidate: unknown = body.policy;
      if (body.preset !== undefined) {
        const preset = LOAN_FORM_PRESETS[String(body.preset)];
        if (!preset) return NextResponse.json({ error: 'Unknown form preset' }, { status: 400 });
        candidate = preset.policy;
      }

      const v = validateLoanFormPolicyInput(candidate);
      if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 });

      const serialized = serializeLoanFormPolicy(v.value);

      const { error } = await supabaseAdmin
        .schema('kunity')
        .from('org_settings')
        .upsert(
          {
            organization_id: targetOrgId,
            key: LOAN_FORM_POLICY_KEY,
            value: serialized,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'organization_id,key' }
        );

      if (error) {
        console.error('[admin/loan-form] save failed:', error);
        return NextResponse.json({ error: 'Could not save the loan form settings' }, { status: 500 });
      }

      await supabaseAdmin.schema('kunity').from('audit_events').insert({
        organization_id: targetOrgId,
        actor_id: null,           // kunity.profiles is empty live; see withdrawals route
        event_type: 'settings.loan_form_saved',
        entity_type: 'organization',
        entity_id: toUuidOrNull(targetOrgId),
        description: 'Loan application form fields updated',
        metadata: { policy: v.value, source: 'admin_console' },
        ip_address: ip || null,
        user_agent: ua || null,
      });

      return NextResponse.json({ success: true, policy: v.value });
    }

    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  } catch (err: unknown) {
    console.error('Error in /api/admin/loan-form:', err);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
