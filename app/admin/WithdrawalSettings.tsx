'use client';

import React, { useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';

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

const C = {
  text: '#1C1917', sub: '#78716C', ghost: '#A8A29E', border: '#F0E8DF',
  card: '#FFFFFF', cardWarm: '#FCFAEE', cMid: '#F97316', cDeep: '#7C2D12',
  green: '#3D9970', red: '#EF4444', redLt: '#FEE2E2', greenLt: '#DCFCE7',
  amberLt: '#FEF3C7', amber: '#B45309',
};

type Toast = { type: 'success' | 'error'; text: string };

const inputStyle: React.CSSProperties = {
  width: '100%', padding: '10px 12px', borderRadius: 12, border: `1px solid ${C.border}`,
  fontSize: 14, background: '#F9FAFB', outline: 'none', boxSizing: 'border-box',
};
const labelStyle: React.CSSProperties = {
  fontSize: 11, color: C.sub, fontWeight: 700, marginBottom: 4, display: 'block',
};
const helpStyle: React.CSSProperties = { fontSize: 11, color: C.ghost, marginTop: 4 };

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
    <div style={{
      backgroundColor: C.card, borderRadius: 16, padding: '20px 24px',
      border: `1px solid ${C.border}`, display: 'flex', flexDirection: 'column', gap: 18,
    }}>
      {/* ---------------- header ---------------- */}
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <div>
          <h4 style={{ margin: 0, fontSize: 16, fontWeight: 900, color: C.text }}>
            Member Withdrawals
          </h4>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: C.sub, maxWidth: 560 }}>
            Turn member withdrawals on or off for this SACCO, and set the maximum a member
            may take out. These limits are enforced by the database on every withdrawal.
          </p>
        </div>
        <span style={{
          fontSize: 11, fontWeight: 800, padding: '4px 10px', borderRadius: 999,
          background: enabled ? C.greenLt : C.redLt,
          color: enabled ? C.green : C.red,
          whiteSpace: 'nowrap',
        }}>
          {enabled ? 'Withdrawals ON' : 'Withdrawals OFF'}
        </span>
      </div>

      {loading ? (
        <span style={{ fontSize: 13, color: C.sub }}>Loading…</span>
      ) : (
        <>
          {/* ---------------- master switch ---------------- */}
          <div style={{
            borderRadius: 14, padding: '16px 18px',
            border: `1px solid ${enabled ? C.border : C.amberLt}`,
            background: enabled ? C.cardWarm : C.amberLt,
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap',
          }}>
            <div style={{ maxWidth: 460 }}>
              <span style={{ fontSize: 13, fontWeight: 900, color: C.text, display: 'block' }}>
                {enabled ? 'Members can withdraw' : 'Members cannot withdraw'}
              </span>
              <span style={{ fontSize: 12, color: C.sub, display: 'block', marginTop: 2 }}>
                {!configured
                  ? 'This SACCO has never set this up, so withdrawals are off. Turn it on to allow them.'
                  : enabled
                    ? 'Turning this off stops all member withdrawals immediately. Balances are untouched.'
                    : 'All member withdrawals are refused. Existing balances and history are untouched.'}
              </span>
            </div>

            <button
              type="button"
              disabled={busy || !orgId}
              onClick={() => {
                if (enabled) {
                  setConfirmingOff(true);
                } else {
                  toggle(true);
                }
              }}
              style={{
                padding: '11px 20px', borderRadius: 12, border: 'none',
                background: enabled ? C.red : C.green,
                color: '#fff', fontWeight: 800, fontSize: 13,
                cursor: busy || !orgId ? 'not-allowed' : 'pointer',
                opacity: busy || !orgId ? 0.6 : 1,
                minWidth: 150,
              }}
            >
              {busy ? 'Saving…' : enabled ? 'Turn withdrawals off' : 'Turn withdrawals on'}
            </button>
          </div>

          {confirmingOff && (
            <div style={{
              borderRadius: 14, padding: '14px 18px', border: `1px solid ${C.red}`,
              background: C.redLt, display: 'flex', flexDirection: 'column', gap: 10,
            }}>
              <span style={{ fontSize: 13, fontWeight: 800, color: C.red }}>
                Disable withdrawals for this SACCO?
              </span>
              <span style={{ fontSize: 12, color: C.text }}>
                Every member withdrawal will be rejected until you turn this back on.
                No money moves, and no balances or history change.
              </span>
              <div style={{ display: 'flex', gap: 10 }}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => toggle(false)}
                  style={{
                    padding: '9px 16px', borderRadius: 10, border: 'none', background: C.red,
                    color: '#fff', fontWeight: 800, fontSize: 13, cursor: busy ? 'not-allowed' : 'pointer',
                  }}
                >
                  {busy ? 'Saving…' : 'Yes, disable withdrawals'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmingOff(false)}
                  style={{
                    padding: '9px 16px', borderRadius: 10, border: `1px solid ${C.border}`,
                    background: '#fff', color: C.text, fontWeight: 800, fontSize: 13, cursor: 'pointer',
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* ---------------- limits ---------------- */}
          <form onSubmit={saveLimits} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 14 }}>
              <div>
                <label style={labelStyle} htmlFor="wd-txn">Maximum per withdrawal (UGX)</label>
                <input
                  id="wd-txn" type="number" min={1} step="1" inputMode="numeric"
                  value={maxPerTxn} onChange={(e) => setMaxPerTxn(e.target.value)}
                  style={inputStyle} placeholder="500000"
                />
                <span style={helpStyle}>
                  {maxPerTxn && Number(maxPerTxn) > 0 ? `A single withdrawal may not exceed ${money(Number(maxPerTxn))} UGX.` : ' '}
                </span>
              </div>

              <div>
                <label style={labelStyle} htmlFor="wd-day">Maximum per day (UGX)</label>
                <input
                  id="wd-day" type="number" min={1} step="1" inputMode="numeric"
                  value={maxPerDay} onChange={(e) => setMaxPerDay(e.target.value)}
                  style={inputStyle} placeholder="2000000"
                />
                <span style={helpStyle}>
                  {maxPerDay && Number(maxPerDay) > 0 ? `Across all withdrawals in one day: ${money(Number(maxPerDay))} UGX.` : ' '}
                </span>
              </div>

              <div>
                <label style={labelStyle} htmlFor="wd-count">Maximum withdrawals per day</label>
                <input
                  id="wd-count" type="number" min={1} step="1" inputMode="numeric"
                  value={maxPerDayCount} onChange={(e) => setMaxPerDayCount(e.target.value)}
                  style={inputStyle} placeholder="5"
                />
                <span style={helpStyle}>A count limit stops many tiny withdrawals.</span>
              </div>

              <div>
                <label style={labelStyle} htmlFor="wd-tz">Day resets at</label>
                <input
                  id="wd-tz" type="text" value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  style={inputStyle} placeholder="Africa/Kampala"
                />
                <span style={helpStyle}>
                  IANA timezone. The daily limits reset at midnight in this zone.
                </span>
              </div>
            </div>

            {Number(maxPerDay) > 0 && Number(maxPerTxn) > Number(maxPerDay) && (
              <span style={{ fontSize: 12, color: C.red, fontWeight: 700 }}>
                The daily limit cannot be lower than the per-withdrawal limit.
              </span>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <button
                type="submit"
                disabled={busy || !orgId}
                style={{
                  padding: '10px 18px', borderRadius: 12, border: 'none', background: C.cMid,
                  color: '#fff', fontWeight: 800, fontSize: 13,
                  cursor: busy || !orgId ? 'not-allowed' : 'pointer', opacity: busy || !orgId ? 0.6 : 1,
                }}
              >
                {busy ? 'Saving…' : 'Save limits'}
              </button>
              <span style={{ fontSize: 11, color: C.ghost }}>
                {enabled
                  ? 'Saving limits does not change whether withdrawals are on.'
                  : 'Limits are saved, but members still cannot withdraw while the switch is off.'}
              </span>
            </div>
          </form>
        </>
      )}
    </div>
  );
}
