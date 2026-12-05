'use client';

import React, { useEffect, useState } from 'react';
import { Wallet } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { AdminBadge, AdminButton, AdminPanel, adminUiStyles as ui } from './AdminUi';

// Admin Settings > Withdrawals
//
// Two controls, deliberately separate:
//   1. A master switch. Off means members of this SACCO cannot withdraw at all.
//      It is off by default — a SACCO that has never configured withdrawals
//      does not offer them.
//   2. The money ceilings, saved independently so changing a limit can never
//      accidentally flip the switch (or vice versa).
//
// All reads and writes go through /api/admin/withdrawals, which scopes
// everything to the admin's own SACCO. The SQL that enforces these values is
// kunity.member_withdraw_atomic (file 06 of live-2026-11-30).

type Toast = { type: 'success' | 'error'; text: string };

const money = (n: number) =>
  n.toLocaleString('en-UG', { maximumFractionDigits: 0 });

async function callWithdrawals(body: Record<string, unknown>) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Your session has expired. Please sign in again.');
  const res = await fetch('/api/admin/withdrawals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: session.access_token, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

export default function WithdrawalSettings({
  orgId,
  onToast,
}: {
  orgId: string;
  onToast: (t: Toast) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [configured, setConfigured] = useState(false);

  const [maxPerTxn, setMaxPerTxn] = useState('');
  const [maxPerDay, setMaxPerDay] = useState('');
  const [maxPerDayCount, setMaxPerDayCount] = useState('');
  const [timezone, setTimezone] = useState('Africa/Kampala');

  const [confirmingOff, setConfirmingOff] = useState(false);

  const load = async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const data = await callWithdrawals({ action: 'list', organizationId: orgId });
      const s = data.settings || {};
      setEnabled(!!s.enabled);
      setConfigured(!!data.configured);
      setMaxPerTxn(String(s.maxPerTxn ?? ''));
      setMaxPerDay(String(s.maxPerDay ?? ''));
      setMaxPerDayCount(String(s.maxPerDayCount ?? ''));
      setTimezone(s.timezone || 'Africa/Kampala');
    } catch (e: any) {
      onToast({ type: 'error', text: e.message || 'Could not load withdrawal settings' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgId]);

  const toggle = async (next: boolean) => {
    setBusy(true);
    try {
      await callWithdrawals({ action: 'set_enabled', organizationId: orgId, enabled: next });
      setEnabled(next);
      setConfigured(true);
      setConfirmingOff(false);
      onToast({
        type: 'success',
        text: next
          ? 'Withdrawals are now ENABLED for this SACCO.'
          : 'Withdrawals are now DISABLED for this SACCO. Members cannot withdraw.',
      });
    } catch (e: any) {
      onToast({ type: 'error', text: e.message || 'Could not change the switch' });
    } finally {
      setBusy(false);
    }
  };

  const saveLimits = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await callWithdrawals({
        action: 'save',
        organizationId: orgId,
        settings: {
          maxPerTxn: Number(maxPerTxn),
          maxPerDay: Number(maxPerDay),
          maxPerDayCount: Number(maxPerDayCount),
          timezone,
        },
      });
      onToast({ type: 'success', text: 'Withdrawal limits saved.' });
      await load();
    } catch (err: any) {
      onToast({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <AdminPanel
      eyebrow="Member access"
      title="Member Withdrawals"
      description="Turn member withdrawals on or off for this SACCO, and set the maximum a member may take out. These limits are enforced by the database on every withdrawal."
      icon={Wallet}
      action={<AdminBadge tone={enabled ? 'success' : 'danger'} dot>{enabled ? 'Withdrawals ON' : 'Withdrawals OFF'}</AdminBadge>}
    >
      {loading ? (
        <span className={ui.sectionDescription}>Loading…</span>
      ) : (
        <div className={ui.section}>
          <div
            className={ui.notice}
            style={enabled
              ? { color: '#17815f', background: '#eefaf5', borderColor: '#d8f1e5', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }
              : { alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}
          >
            <div style={{ maxWidth: 480 }}>
              <strong style={{ display: 'block', color: '#202d42', fontSize: 12 }}>
                {enabled ? 'Members can withdraw' : 'Members cannot withdraw'}
              </strong>
              <span style={{ display: 'block', marginTop: 3, color: '#748197', fontSize: 11, lineHeight: 1.55 }}>
                {!configured
                  ? 'This SACCO has never set this up, so withdrawals are off. Turn it on to allow them.'
                  : enabled
                    ? 'Turning this off stops all member withdrawals immediately. Balances are untouched.'
                    : 'All member withdrawals are refused. Existing balances and history are untouched.'}
              </span>
            </div>

            <AdminButton
              type="button"
              variant={enabled ? 'dangerSolid' : 'success'}
              disabled={busy || !orgId}
              onClick={() => {
                if (enabled) {
                  setConfirmingOff(true);
                } else {
                  toggle(true);
                }
              }}
              style={{ minWidth: 150 }}
            >
              {busy ? 'Saving…' : enabled ? 'Turn withdrawals off' : 'Turn withdrawals on'}
            </AdminButton>
          </div>

          {confirmingOff && (
            <div className={`${ui.notice} ${ui.noticeDanger}`} role="alertdialog" aria-labelledby="disable-withdrawals-title">
              <div className={ui.section} style={{ gap: 9 }}>
                <strong id="disable-withdrawals-title" style={{ fontSize: 12 }}>Disable withdrawals for this SACCO?</strong>
                <span style={{ color: '#45536a', fontSize: 11 }}>
                  Every member withdrawal will be rejected until you turn this back on.
                  No money moves, and no balances or history change.
                </span>
                <div className={ui.formActions}>
                  <AdminButton type="button" size="small" variant="dangerSolid" disabled={busy} onClick={() => toggle(false)}>
                    {busy ? 'Saving…' : 'Yes, disable withdrawals'}
                  </AdminButton>
                  <AdminButton type="button" size="small" variant="secondary" disabled={busy} onClick={() => setConfirmingOff(false)}>
                    Cancel
                  </AdminButton>
                </div>
              </div>
            </div>
          )}

          <form onSubmit={saveLimits} className={ui.section}>
            <div className={ui.formGrid} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' }}>
              <div className={ui.field}>
                <label className={ui.label} htmlFor="wd-txn">Maximum per withdrawal (UGX)</label>
                <input
                  id="wd-txn" type="number" min={1} step="1" inputMode="numeric"
                  value={maxPerTxn} onChange={(e) => setMaxPerTxn(e.target.value)}
                  className={ui.input} placeholder="500000"
                />
                <span className={ui.help}>
                  {maxPerTxn && Number(maxPerTxn) > 0 ? `A single withdrawal may not exceed ${money(Number(maxPerTxn))} UGX.` : ' '}
                </span>
              </div>

              <div className={ui.field}>
                <label className={ui.label} htmlFor="wd-day">Maximum per day (UGX)</label>
                <input
                  id="wd-day" type="number" min={1} step="1" inputMode="numeric"
                  value={maxPerDay} onChange={(e) => setMaxPerDay(e.target.value)}
                  className={ui.input} placeholder="2000000"
                />
                <span className={ui.help}>
                  {maxPerDay && Number(maxPerDay) > 0 ? `Across all withdrawals in one day: ${money(Number(maxPerDay))} UGX.` : ' '}
                </span>
              </div>

              <div className={ui.field}>
                <label className={ui.label} htmlFor="wd-count">Maximum withdrawals per day</label>
                <input
                  id="wd-count" type="number" min={1} step="1" inputMode="numeric"
                  value={maxPerDayCount} onChange={(e) => setMaxPerDayCount(e.target.value)}
                  className={ui.input} placeholder="5"
                />
                <span className={ui.help}>A count limit stops many tiny withdrawals.</span>
              </div>

              <div className={ui.field}>
                <label className={ui.label} htmlFor="wd-tz">Day resets at</label>
                <input
                  id="wd-tz" type="text" value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className={ui.input} placeholder="Africa/Kampala"
                />
                <span className={ui.help}>
                  IANA timezone. The daily limits reset at midnight in this zone.
                </span>
              </div>
            </div>

            {Number(maxPerDay) > 0 && Number(maxPerTxn) > Number(maxPerDay) && (
              <span style={{ fontSize: 11, color: '#b91c1c', fontWeight: 700 }}>
                The daily limit cannot be lower than the per-withdrawal limit.
              </span>
            )}

            <div className={ui.formActions}>
              <AdminButton type="submit" disabled={busy || !orgId}>
                {busy ? 'Saving…' : 'Save limits'}
              </AdminButton>
              <span className={ui.help}>
                {enabled
                  ? 'Saving limits does not change whether withdrawals are on.'
                  : 'Limits are saved, but members still cannot withdraw while the switch is off.'}
              </span>
            </div>
          </form>
        </div>
      )}
    </AdminPanel>
  );
}