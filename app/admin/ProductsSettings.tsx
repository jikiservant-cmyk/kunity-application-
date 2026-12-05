'use client';

import React, { useEffect, useState } from 'react';
import { Landmark, PiggyBank } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { AdminButton, AdminPanel, adminUiStyles as ui } from './AdminUi';

// Admin Settings > Products: create and activate/deactivate this SACCO's savings
// and loan products. All reads and writes go through /api/admin/products, which
// scopes everything to the admin's own SACCO.

type Toast = { type: 'success' | 'error'; text: string };

interface SavingsProduct {
  id: string; name: string; interest_rate: number; min_balance: number;
  allows_withdrawals: boolean; deposit_frequency: string; contribution_amount: number | null; is_active: boolean;
}
interface LoanProduct {
  id: string; name: string; interest_rate: number; min_principal: number | null;
  max_principal: number | null; term_months: number | null; is_active: boolean;
}

async function callProducts(body: Record<string, unknown>) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Your session has expired. Please sign in again.');
  const res = await fetch('/api/admin/products', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: session.access_token, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'Request failed');
  }
  return data;
}

function StatusPill({ active }: { active: boolean }) {
  return (
    <span className={`${ui.badge} ${active ? ui.badgeSuccess : ui.badgeNeutral}`}>
      <span className={ui.badgeDot} aria-hidden="true" />
      {active ? 'Active' : 'Inactive'}
    </span>
  );
}

function ProductRow({ children, action }: { children: React.ReactNode; action: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14, flexWrap: 'wrap' }}>
      <div style={{ minWidth: 0, flex: 1 }}>{children}</div>
      <div className={ui.formActions}>{action}</div>
    </div>
  );
}

export default function ProductsSettings({ orgId, onToast }: { orgId: string; onToast: (t: Toast) => void }) {
  const [savings, setSavings] = useState<SavingsProduct[]>([]);
  const [loans, setLoans] = useState<LoanProduct[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  // savings form
  const [sName, setSName] = useState('');
  const [sRate, setSRate] = useState('');
  const [sMin, setSMin] = useState('');
  const [sFrequency, setSFrequency] = useState<'weekly' | 'monthly'>('weekly');
  const [sContribution, setSContribution] = useState('');
  const [sWithdraw, setSWithdraw] = useState(true);

  // loan form
  const [lName, setLName] = useState('');
  const [lRate, setLRate] = useState('');
  const [lMin, setLMin] = useState('');
  const [lMax, setLMax] = useState('');
  const [lTerm, setLTerm] = useState('');
  const [editingTermId, setEditingTermId] = useState<string | null>(null);
  const [editingTerm, setEditingTerm] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      const data = await callProducts({ action: 'list', organizationId: orgId || undefined });
      setSavings(data.savingsProducts || []);
      setLoans(data.loanProducts || []);
    } catch (e: any) {
      onToast({ type: 'error', text: e.message || 'Could not load products' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (orgId) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgId]);

  const createSavings = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await callProducts({
        action: 'create_savings', organizationId: orgId || undefined,
        name: sName, interestRate: sRate, minBalance: sMin || 0,
        depositFrequency: sFrequency, contributionAmount: sContribution, allowsWithdrawals: sWithdraw,
      });
      onToast({ type: 'success', text: `Savings product "${sName.trim()}" created.` });
      setSName(''); setSRate(''); setSMin(''); setSContribution(''); setSFrequency('weekly'); setSWithdraw(true);
      await load();
    } catch (err: any) {
      onToast({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const createLoan = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await callProducts({
        action: 'create_loan', organizationId: orgId || undefined,
        name: lName, interestRate: lRate, minAmount: lMin || 0, maxAmount: lMax, termMonths: lTerm,
      });
      onToast({ type: 'success', text: `Loan product "${lName.trim()}" created.` });
      setLName(''); setLRate(''); setLMin(''); setLMax(''); setLTerm('');
      await load();
    } catch (err: any) {
      onToast({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const saveLoanTerm = async (e: React.FormEvent, id: string) => {
    e.preventDefault();
    setBusy(true);
    try {
      await callProducts({ action: 'set_loan_term', organizationId: orgId || undefined, productId: id, termMonths: editingTerm });
      setEditingTermId(null);
      onToast({ type: 'success', text: 'Repayment term updated for future applications. Existing loans are unchanged.' });
      await load();
    } catch (err: any) {
      onToast({ type: 'error', text: err.message || 'Could not save the repayment term.' });
    } finally { setBusy(false); }
  };

  const toggle = async (productType: 'savings' | 'loan', id: string, isActive: boolean) => {
    setBusy(true);
    try {
      await callProducts({ action: 'set_active', organizationId: orgId || undefined, productType, productId: id, isActive: !isActive });
      onToast({ type: 'success', text: isActive ? 'Product deactivated. New members and loans cannot use it.' : 'Product activated.' });
      await load();
    } catch (err: any) {
      onToast({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={ui.stack}>
      <AdminPanel
        eyebrow="Products"
        title="Savings products"
        description="Members open a savings plan from these. Deactivating a product stops new plans; existing plans are not changed."
        icon={PiggyBank}
      >
        {loading && savings.length === 0 && <p className={ui.sectionDescription}>Loading…</p>}
        {!loading && savings.length === 0 && <p className={ui.sectionDescription}>No savings products yet. Add one below.</p>}

        {savings.length > 0 && (
          <div className={ui.section} style={{ marginBottom: 18 }}>
            {savings.map((p) => (
              <div key={p.id} className={ui.detailGrid} style={{ display: 'block', padding: '13px 15px' }}>
                <ProductRow
                  action={(
                    <AdminButton
                      size="small"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => toggle('savings', p.id, p.is_active)}
                      style={{ color: p.is_active ? '#b91c1c' : '#17815f' }}
                    >
                      {p.is_active ? 'Deactivate' : 'Activate'}
                    </AdminButton>
                  )}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className={ui.personName}>{p.name}</span>
                    <StatusPill active={p.is_active} />
                  </div>
                  <div className={ui.personMeta} style={{ marginTop: 5, lineHeight: 1.55 }}>
                    {p.interest_rate}% · {p.deposit_frequency} deposits · {p.contribution_amount == null ? 'contribution not set' : `UGX ${Number(p.contribution_amount).toLocaleString()} per period`} · min balance UGX {Number(p.min_balance || 0).toLocaleString()} · withdrawals {p.allows_withdrawals ? 'allowed' : 'locked'}
                  </div>
                </ProductRow>
              </div>
            ))}
          </div>
        )}

        <form onSubmit={createSavings} className={ui.formGrid}>
          <div className={ui.field}><label className={ui.label}>Name</label><input required className={ui.input} value={sName} onChange={e => setSName(e.target.value)} placeholder="e.g. Standard Savings" maxLength={60} /></div>
          <div className={ui.field}><label className={ui.label}>Interest rate (% a year)</label><input required type="number" min="0" max="100" step="0.01" className={ui.input} value={sRate} onChange={e => setSRate(e.target.value)} /></div>
          <div className={ui.field}><label className={ui.label}>Minimum balance (UGX)</label><input type="number" min="0" step="100" className={ui.input} value={sMin} onChange={e => setSMin(e.target.value)} placeholder="0" /></div>
          <div className={ui.field}>
            <label className={ui.label}>Deposit frequency</label>
            <select className={ui.select} value={sFrequency} onChange={e => setSFrequency(e.target.value as 'weekly' | 'monthly')}><option value="weekly">Weekly</option><option value="monthly">Monthly</option></select>
          </div>
          <div className={ui.field}><label className={ui.label}>Contribution per {sFrequency === 'weekly' ? 'week' : 'month'} (UGX)</label><input required type="number" min="0.01" step="0.01" className={ui.input} value={sContribution} onChange={e => setSContribution(e.target.value)} placeholder="e.g. 2000" /></div>
          <label className={ui.checkboxLabel}>
            <input type="checkbox" checked={sWithdraw} onChange={e => setSWithdraw(e.target.checked)} /> Allow withdrawals
          </label>
          <div className={ui.field} style={{ justifyContent: 'end' }}>
            <AdminButton type="submit" disabled={busy}>{busy ? 'Saving…' : 'Add savings product'}</AdminButton>
          </div>
        </form>
      </AdminPanel>

      <AdminPanel
        eyebrow="Products"
        title="Loan products"
        description="Members choose one of these when they apply for a loan. The rate and amount limits come from the product. Members can only apply when at least one loan product is active."
        icon={Landmark}
      >
        {!loading && loans.length === 0 && <p className={ui.sectionDescription}>No loan products yet. Add one below.</p>}

        {loans.length > 0 && (
          <div className={ui.section} style={{ marginBottom: 18 }}>
            {loans.map((p) => (
              <div key={p.id} className={ui.detailGrid} style={{ display: 'block', padding: '13px 15px' }}>
                <ProductRow
                  action={(
                    <>
                      <AdminButton size="small" variant="secondary" disabled={busy} onClick={() => { setEditingTermId(p.id); setEditingTerm(p.term_months ? String(p.term_months) : ''); }}>Change term</AdminButton>
                      <AdminButton
                        size="small"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => toggle('loan', p.id, p.is_active)}
                        style={{ color: p.is_active ? '#b91c1c' : '#17815f' }}
                      >
                        {p.is_active ? 'Deactivate' : 'Activate'}
                      </AdminButton>
                    </>
                  )}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className={ui.personName}>{p.name}</span>
                    <StatusPill active={p.is_active} />
                  </div>
                  <div className={ui.personMeta} style={{ marginTop: 5, lineHeight: 1.55 }}>
                    {p.interest_rate}% · UGX {Number(p.min_principal || 0).toLocaleString()}{p.max_principal != null ? ` – ${Number(p.max_principal).toLocaleString()}` : ' and up (no maximum)'} · {p.term_months && p.term_months > 0 ? `${p.term_months} months` : 'Repayment term missing — update before use'}
                  </div>
                </ProductRow>
              </div>
            ))}
          </div>
        )}

        {editingTermId && (
          <form onSubmit={(e) => saveLoanTerm(e, editingTermId)} className={ui.section} style={{ padding: 16, marginBottom: 18, borderRadius: 10, border: '1px solid #e5eaf2', background: '#f8fafd' }}>
            <div className={ui.field}>
              <label htmlFor="edit-loan-term" className={ui.label}>Repayment term (months) for {loans.find((p) => p.id === editingTermId)?.name}</label>
              <input id="edit-loan-term" required type="number" min="1" max="360" step="1" value={editingTerm} onChange={e => setEditingTerm(e.target.value)} className={ui.input} />
              <p className={ui.help}>Applies only to future applications. Existing loans keep their original terms.</p>
            </div>
            <div className={ui.formActions}>
              <AdminButton type="submit" size="small" disabled={busy}>Save term</AdminButton>
              <AdminButton type="button" size="small" variant="secondary" disabled={busy} onClick={() => setEditingTermId(null)}>Cancel</AdminButton>
            </div>
          </form>
        )}

        <form onSubmit={createLoan} className={ui.formGrid}>
          <div className={ui.field}><label className={ui.label}>Name</label><input required className={ui.input} value={lName} onChange={e => setLName(e.target.value)} placeholder="e.g. Development Loan" maxLength={60} /></div>
          <div className={ui.field}><label className={ui.label}>Interest rate (%)</label><input required type="number" min="0" max="100" step="0.01" className={ui.input} value={lRate} onChange={e => setLRate(e.target.value)} /></div>
          <div className={ui.field}><label className={ui.label}>Minimum amount (UGX)</label><input type="number" min="0" step="1000" className={ui.input} value={lMin} onChange={e => setLMin(e.target.value)} placeholder="0" /></div>
          <div className={ui.field}><label htmlFor="new-loan-term" className={ui.label}>Repayment term (months)</label><input id="new-loan-term" required type="number" min="1" max="360" step="1" className={ui.input} value={lTerm} onChange={e => setLTerm(e.target.value)} placeholder="e.g. 6" /></div>
          <div className={ui.field}><label className={ui.label}>Maximum amount (UGX, optional)</label><input type="number" min="1" step="1000" className={ui.input} value={lMax} onChange={e => setLMax(e.target.value)} placeholder="No maximum" /></div>
          <div className={ui.field} style={{ justifyContent: 'end' }}>
            <AdminButton type="submit" disabled={busy}>{busy ? 'Saving…' : 'Add loan product'}</AdminButton>
          </div>
        </form>
      </AdminPanel>
    </div>
  );
}