'use client';

import React, { useEffect, useState } from 'react';
import { ClipboardList } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { AdminButton, AdminPanel, AdminBadge, adminUiStyles as ui } from './AdminUi';
import {
  LOAN_FORM_DEFAULTS,
  LOAN_FORM_FIELD_ORDER,
  LOAN_FORM_FIELDS,
  type LoanFormPolicy,
  type LoanFieldState,
} from '@/lib/loan-form-policy';

// Admin Settings > Loan form: what this SACCO's loan application asks for.
//
// This mirrors WithdrawalSettings/ProductsSettings exactly: all reads and writes
// go through /api/admin/loan-form, scoped to the admin's own SACCO, and the
// server re-validates every value it is sent. The console only ever sends a
// state per known field, never free text.
//
// The defaults are "Minimal", which is exactly today's form. A SACCO that never
// opens this panel sees no change.

type Toast = { type: 'success' | 'error'; text: string };

type Preset = { key: string; label: string; hint: string; policy: LoanFormPolicy };

async function callLoanForm(body: Record<string, unknown>) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Your session has expired. Please sign in again.');
  const res = await fetch('/api/admin/loan-form', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: session.access_token, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

const STATE_OPTIONS: { value: LoanFieldState; label: string }[] = [
  { value: 'hidden', label: 'Not asked' },
  { value: 'optional', label: 'Optional' },
  { value: 'required', label: 'Required' },
];

const FIELD_LABELS: Record<string, string> = {
  purpose: LOAN_FORM_FIELDS.purpose.label,
  source_of_repayment: LOAN_FORM_FIELDS.source_of_repayment.label,
  guarantors: LOAN_FORM_FIELDS.guarantors.label,
  collateral: LOAN_FORM_FIELDS.collateral.label,
  declaration: LOAN_FORM_FIELDS.declaration.label,
};

const FIELD_HINTS: Record<string, string> = {
  purpose: LOAN_FORM_FIELDS.purpose.hint,
  source_of_repayment: LOAN_FORM_FIELDS.source_of_repayment.hint,
  guarantors: LOAN_FORM_FIELDS.guarantors.hint,
  collateral: LOAN_FORM_FIELDS.collateral.hint,
  declaration: LOAN_FORM_FIELDS.declaration.hint,
};

export default function LoanFormSettings({ orgId, onToast }: { orgId: string; onToast: (t: Toast) => void }) {
  const [policy, setPolicy] = useState<LoanFormPolicy>({ ...LOAN_FORM_DEFAULTS });
  const [presets, setPresets] = useState<Preset[]>([]);
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  // A locally-tracked copy of what is saved, so "Unsaved changes" is honest and
  // a failed save does not leave the UI claiming success.
  const [savedPolicy, setSavedPolicy] = useState<LoanFormPolicy>({ ...LOAN_FORM_DEFAULTS });

  const load = async () => {
    setLoading(true);
    try {
      const data = await callLoanForm({ action: 'list', organizationId: orgId });
      const p = { ...LOAN_FORM_DEFAULTS, ...(data.policy || {}) } as LoanFormPolicy;
      setPolicy(p);
      setSavedPolicy(p);
      setConfigured(!!data.configured);
      setPresets(Array.isArray(data.presets) ? data.presets : []);
    } catch (e: unknown) {
      onToast({ type: 'error', text: (e as Error).message || 'Could not load the loan form settings' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgId]);

  const setField = (field: string, value: LoanFieldState) => {
    setPolicy((prev) => {
      const next = { ...prev, [field]: value } as LoanFormPolicy;
      // A guarantor count is meaningless when guarantors are not asked for.
      if (field === 'guarantors' && value === 'hidden') {
        next.guarantorCount = LOAN_FORM_DEFAULTS.guarantorCount;
      }
      return next;
    });
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await callLoanForm({ action: 'save', organizationId: orgId, policy });
      setSavedPolicy({ ...policy });
      setConfigured(true);
      onToast({ type: 'success', text: 'Loan form saved. Members will see this on their next application.' });
    } catch (err: unknown) {
      // Revert the visible policy so the panel never shows a value the server
      // did not accept.
      setPolicy({ ...savedPolicy });
      onToast({ type: 'error', text: (err as Error).message || 'Could not save the loan form' });
    } finally {
      setBusy(false);
    }
  };

  const applyPreset = async (key: string) => {
    setBusy(true);
    try {
      await callLoanForm({ action: 'save', organizationId: orgId, preset: key });
      await load();
      const label = presets.find((p) => p.key === key)?.label || key;
      onToast({ type: 'success', text: `Loan form set to "${label}".` });
    } catch (err: unknown) {
      onToast({ type: 'error', text: (err as Error).message || 'Could not apply the preset' });
    } finally {
      setBusy(false);
    }
  };

  const dirty = JSON.stringify(policy) !== JSON.stringify(savedPolicy);
  const requiredCount = LOAN_FORM_FIELD_ORDER.filter((f) => policy[f] === 'required').length;
  const askingCount = LOAN_FORM_FIELD_ORDER.filter((f) => policy[f] !== 'hidden').length;

  return (
    <AdminPanel
      eyebrow="Lending"
      title="Loan application form"
      description="Choose which fields this SACCO's members are asked for when applying for a loan. A field set to Required is enforced by the server, so an application cannot be submitted without it."
      icon={ClipboardList}
      action={
        <AdminBadge tone={askingCount === 0 ? 'neutral' : 'info'} dot>
          {askingCount === 0
            ? 'Product & amount only'
            : `${askingCount} extra field${askingCount === 1 ? '' : 's'}${requiredCount ? ` · ${requiredCount} required` : ''}`}
        </AdminBadge>
      }
    >
      {loading ? (
        <span className={ui.sectionDescription}>Loading…</span>
      ) : (
        <div className={ui.section}>
          {!configured && (
            <div className={ui.notice} style={{ color: '#5b6474', background: '#f6f8fb', borderColor: '#e4e9f2' }}>
              This SACCO has not customised its loan form, so members see the default: pick a
              product and an amount. Choose a starting point below or tick individual fields.
            </div>
          )}

          <div className={ui.field}>
            <span className={ui.label}>Start from a ready-made form</span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
              {presets.map((p) => (
                <AdminButton
                  key={p.key}
                  type="button"
                  disabled={busy}
                  onClick={() => applyPreset(p.key)}
                  title={p.hint}
                >
                  {p.label}
                </AdminButton>
              ))}
            </div>
            <span className={ui.sectionDescription} style={{ marginTop: 6, display: 'block' }}>
              Applying a starting point replaces the fields below. You can adjust them afterwards.
            </span>
          </div>

          <form onSubmit={save} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {LOAN_FORM_FIELD_ORDER.map((field) => (
              <div
                key={field}
                className={ui.field}
                style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <span className={ui.label}>{FIELD_LABELS[field]}</span>
                  <span className={ui.sectionDescription} style={{ display: 'block' }}>
                    {FIELD_HINTS[field]}
                    {field === 'guarantors' && policy.guarantors !== 'hidden' && (
                      <> Guarantors asked for: {policy.guarantorCount}.</>
                    )}
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 190 }}>
                  <select
                    id={`loan-field-${field}`}
                    className={ui.input}
                    value={policy[field]}
                    onChange={(e) => setField(field, e.target.value as LoanFieldState)}
                    disabled={busy}
                  >
                    {STATE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                  {field === 'guarantors' && policy.guarantors !== 'hidden' && (
                    <select
                      className={ui.input}
                      value={policy.guarantorCount}
                      onChange={(e) =>
                        setPolicy((prev) => ({
                          ...prev,
                          guarantorCount: e.target.value === '1' ? 1 : 2,
                        }))
                      }
                      disabled={busy}
                      aria-label="Number of guarantors"
                    >
                      <option value="1">1 guarantor</option>
                      <option value="2">2 guarantors</option>
                    </select>
                  )}
                </div>
              </div>
            ))}

            <div className={ui.formActions}>
              <AdminButton type="submit" disabled={busy || !dirty}>
                {busy ? 'Saving…' : dirty ? 'Save loan form' : 'Saved'}
              </AdminButton>
              {dirty && (
                <AdminButton
                  type="button"
                  disabled={busy}
                  onClick={() => setPolicy({ ...savedPolicy })}
                >
                  Discard changes
                </AdminButton>
              )}
            </div>
          </form>
        </div>
      )}
    </AdminPanel>
  );
}
