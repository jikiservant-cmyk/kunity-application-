import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import {
  LOAN_FORM_POLICY_KEY,
  LOAN_FORM_FIELDS,
  parseLoanFormPolicy,
  visibleLoanFields,
  isMinimalPolicy,
} from '@/lib/loan-form-policy';

// Tells the signed-in member's browser which loan application fields their SACCO
// asks for (read-only).
//
// This deliberately returns only booleans and labels — never the policy itself,
// never another SACCO's configuration, and never anything that would let the
// client decide what it is allowed to submit. The server enforces the policy
// again in /api/member/transactions; this route exists only so the form can
// render the right inputs.
//
// If the SACCO has never configured the form, the default (minimal) policy is
// returned and the member sees exactly today's form.
export async function GET() {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!supabaseUrl || !supabaseServiceKey) {
      return NextResponse.json({ error: 'Server configuration missing' }, { status: 500 });
    }

    const cookieStore = await cookies();
    const supabaseClient = createServerClient(supabaseUrl, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      cookies: { get(name: string) { return cookieStore.get(name)?.value; } },
    });
    const { data: { user }, error: authError } = await supabaseClient.auth.getUser();
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const admin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: member, error: memberErr } = await admin
      .schema('kunity')
      .from('members')
      .select('organization_id')
      .eq('id', user.id)
      .maybeSingle();
    if (memberErr || !member) {
      return NextResponse.json({ error: 'Member profile not found' }, { status: 403 });
    }

    const { data: rows, error: settingsErr } = await admin
      .schema('kunity')
      .from('org_settings')
      .select('key, value')
      .eq('organization_id', member.organization_id)
      .eq('key', LOAN_FORM_POLICY_KEY);

    // A settings read failure must NOT block a member from applying for a loan.
    // Falling back to the default (minimal) policy is the safe direction: the
    // server will still enforce whatever is actually stored when the application
    // is submitted. Failing loudly here would take the loan form offline for a
    // reason the member cannot act on.
    if (settingsErr) {
      console.warn('[member/loan-form] settings read failed, using defaults:', settingsErr.message);
    }

    const row = (rows || [])[0] as { value: string | null } | undefined;
    const policy = parseLoanFormPolicy(row?.value ?? null);

    return NextResponse.json({
      success: true,
      // Convenience flag the client uses to skip rendering a container at all.
      minimal: isMinimalPolicy(policy),
      fields: visibleLoanFields(policy),
      // Labels live on the server so a copy change does not require a client
      // release, and so all SACCOs read the same wording for the same field.
      labels: {
        purpose: { label: LOAN_FORM_FIELDS.purpose.label, hint: LOAN_FORM_FIELDS.purpose.hint },
        sourceOfRepayment: {
          label: LOAN_FORM_FIELDS.source_of_repayment.label,
          hint: LOAN_FORM_FIELDS.source_of_repayment.hint,
        },
        guarantors: { label: LOAN_FORM_FIELDS.guarantors.label, hint: LOAN_FORM_FIELDS.guarantors.hint },
        collateral: { label: LOAN_FORM_FIELDS.collateral.label, hint: LOAN_FORM_FIELDS.collateral.hint },
        declaration: { label: LOAN_FORM_FIELDS.declaration.label, hint: LOAN_FORM_FIELDS.declaration.hint },
      },
    });
  } catch (err: unknown) {
    console.error('Error in /api/member/loan-form:', err);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
