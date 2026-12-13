'use client';

import React, { useEffect, useState } from 'react';
import { KeyRound, ShieldCheck, AlertTriangle } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { AdminBadge, AdminButton, AdminPanel, adminUiStyles as ui } from './AdminUi';

/**
 * Admin Settings > SACCO > NaJiki API key.
 *
 * THE PROBLEM THIS SOLVES
 *   Every SACCO currently shares one NaJiki API key, so one leaked key can move
 *   money for every SACCO and NaJiki cannot tell the callers apart. A SACCO can
 *   be given its own key — the database has held the column for this since
 *   migration 55 — but until now the only way to install one was a psql prompt.
 *
 * WHAT AN OPERATOR SEES
 *   Either "using the shared key" (the default, and working) or "using its own
 *   key, ending ••••1a2b". Never the key itself: a key you can read off a screen
 *   is a key that ends up in a screenshot or a support ticket.
 *
 * THE THREE STEP FLOW, AND WHY IT IS IN THIS ORDER
 *   1. You paste the SACCO's key.
 *   2. Save VERIFIES it against NaJiki BEFORE storing anything.
 *   3. Only a key NaJiki accepts is encrypted and saved.
 *
 *   Step 2 matters more than it looks. If an unverified key were stored, that
 *   SACCO would immediately switch off the shared key and start failing — a
 *   working SACCO taken down by provisioning. Verifying first means a typo is
 *   simply rejected and nothing changes.
 */

type Toast = { type: 'success' | 'error'; text: string };

type State = {
  configured: boolean;
  hint: string | null;
  updatedAt: string | null;
  custodyReady: boolean;
};

const call = async (body: Record<string, unknown>) => {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Your session has expired. Please sign in again.');
  const res = await fetch('/api/admin/najiki-credential', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: session.access_token, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !data.needsConfirmation) throw new Error(data.error || 'Request failed');
  if (!res.ok) {
    // A 409 asking for confirmation is not a failure to report as one: the caller
    // needs the flag and the reason, so it can show the right prompt.
    const err: any = new Error(data.error || 'Confirmation required');
    err.needsConfirmation = data.needsConfirmation;
    throw err;
  }
  return data;
};

const when = (iso: string | null) => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};

export default function NajikiCredentialSettings({ onToast }: { onToast: (t: Toast) => void }) {
  const [state, setState] = useState<State | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState('');
  const [reveal, setReveal] = useState(false);
  const [needReplaceConfirm, setNeedReplaceConfirm] = useState(false);
  const [needUnverifiedConfirm, setNeedUnverifiedConfirm] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const data = await call({ action: 'get' });
      setState({
        configured: !!data.configured,
        hint: data.hint ?? null,
        updatedAt: data.updatedAt ?? null,
        custodyReady: data.custodyReady !== false,
      });
    } catch (e: any) {
      onToast({ type: 'error', text: e?.message || 'Could not load the credential state.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const save = async (options?: { confirmReplace?: boolean; confirmUnverified?: boolean }) => {
    if (!key.trim()) return;
    setBusy(true);
    setNeedReplaceConfirm(false);
    setNeedUnverifiedConfirm(false);
    try {
      const data = await call({
        action: 'set',
        apiKey: key.trim(),
        confirmReplace: options?.confirmReplace === true,
        confirmUnverified: options?.confirmUnverified === true,
      });
      setKey('');
      setReveal(false);
      setState({
        configured: !!data.configured,
        hint: data.hint ?? null,
        updatedAt: data.updatedAt ?? null,
        custodyReady: true,
      });
      onToast({ type: 'success', text: data.message || 'Key saved and verified with NaJiki.' });
    } catch (e: any) {
      const message = e?.message || 'Could not save the key.';
      if (e?.needsConfirmation === 'replace' || /already has its own NaJiki key/i.test(message)) {
        // Replacing is irreversible, so never do it from a single click.
        setNeedReplaceConfirm(true);
      } else if (e?.needsConfirmation === 'unverified') {
        // The key is real, but which SACCO it belongs to could not be proven.
        setNeedUnverifiedConfirm(true);
      }
      onToast({ type: 'error', text: message });
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    setBusy(true);
    try {
      await call({ action: 'clear' });
      setConfirmingClear(false);
      await load();
      onToast({ type: 'success', text: 'This SACCO is back on the shared NaJiki key.' });
    } catch (e: any) {
      onToast({ type: 'error', text: e?.message || 'Could not clear the key.' });
    } finally {
      setBusy(false);
    }
  };

  const configured = state?.configured === true;

  return (
    <AdminPanel
      eyebrow="Payment provider"
      title="NaJiki API key"
      description="Gives this SACCO its own credential at NaJiki instead of sharing the platform-wide key. Until you set one, this SACCO uses the shared key and works normally."
      icon={KeyRound}
      action={
        loading ? null : configured ? (
          <AdminBadge tone="success">Own key</AdminBadge>
        ) : (
          <AdminBadge tone="warning">Shared key</AdminBadge>
        )
      }
    >
      <div className={ui.stack} style={{ gap: 12 }}>
        {loading ? (
          <span className={ui.help}>Loading…</span>
        ) : (
          <>
            <div className={ui.detailGrid}>
              <div className={ui.detailItem}>
                <span className={ui.detailLabel}>Current credential</span>
                <div className={ui.detailValue} style={{ fontSize: 14 }}>
                  {configured ? `This SACCO's own key` : 'The shared platform key'}
                </div>
                <span className={ui.help}>
                  {configured
                    ? state?.hint
                      ? `Ends ${state.hint}${when(state.updatedAt) ? ` · saved ${when(state.updatedAt)}` : ''}`
                      : 'Set, but it could not be read. This SACCO is being refused until it is re-saved.'
                    : 'Every SACCO on the shared key can be impersonated by anyone holding it.'}
                </span>
              </div>
              <div className={ui.detailItem}>
                <span className={ui.detailLabel}>Stored how</span>
                <div className={ui.detailValue} style={{ fontSize: 14 }}>Encrypted (AES-256-GCM)</div>
                <span className={ui.help}>Never shown again, and never sent to a browser.</span>
              </div>
            </div>

            {!state?.custodyReady && (
              <div className={ui.notice}>
                <div className={ui.section} style={{ gap: 6 }}>
                  <strong style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#8a5a00' }}>
                    <AlertTriangle size={14} aria-hidden="true" /> Encryption is not configured on this deployment
                  </strong>
                  <p style={{ margin: 0 }}>
                    A <code>KUNITY_SECRETS_KEY</code> must be set on the server before any SACCO key can be stored.
                    Saving is disabled to avoid storing something that cannot be read back.
                  </p>
                </div>
              </div>
            )}

            <div className={ui.section} style={{ gap: 8 }}>
              <label htmlFor="najiki-key-input" style={{ fontSize: 12, fontWeight: 600 }}>
                {configured ? 'Replace this SACCO’s key' : 'Paste this SACCO’s NaJiki key'}
              </label>
              <div className={ui.toolbar}>
                <input
                  id="najiki-key-input"
                  // A real password field unless deliberately revealed, so the key
                  // is not left legible on screen while an admin is on a call.
                  type={reveal ? 'text' : 'password'}
                  value={key}
                  onChange={(e) => { setKey(e.target.value); setNeedReplaceConfirm(false); }}
                  placeholder="njk_…"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy || !state?.custodyReady}
                  style={{
                    flex: '1 1 260px',
                    minWidth: 0,
                    padding: '9px 11px',
                    border: '1px solid #e5eaf2',
                    borderRadius: 9,
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    fontSize: 13,
                  }}
                />
                <AdminButton type="button" variant="secondary" size="small" onClick={() => setReveal((v) => !v)} disabled={busy || !key}>
                  {reveal ? 'Hide' : 'Show'}
                </AdminButton>
                <AdminButton
                  type="button"
                  size="small"
                  onClick={() => void save({ confirmReplace: needReplaceConfirm })}
                  disabled={busy || !key.trim() || !state?.custodyReady}
                >
                  {busy ? 'Verifying…' : needReplaceConfirm ? 'Replace anyway' : 'Verify & save'}
                </AdminButton>
              </div>
              <span className={ui.help}>
                The key is checked against NaJiki <em>before</em> it is saved. If NaJiki rejects it, nothing changes
                and this SACCO keeps working.
              </span>

              {needReplaceConfirm && (
                <div className={ui.notice} role="group" aria-labelledby="replace-key-title">
                  <div className={ui.section} style={{ gap: 8 }}>
                    <strong id="replace-key-title" style={{ fontSize: 12, color: '#202d42' }}>
                      Replace this SACCO’s existing key?
                    </strong>
                    <p style={{ margin: 0 }}>
                      The current key stops being used immediately and cannot be recovered — NaJiki only stores a
                      fingerprint of it. Make sure you have the new key working before you confirm.
                    </p>
                    <div className={ui.formActions}>
                      <AdminButton type="button" size="small" disabled={busy} onClick={() => void save({ confirmReplace: true })}>
                        Yes, replace it
                      </AdminButton>
                      <AdminButton type="button" size="small" variant="secondary" onClick={() => setNeedReplaceConfirm(false)}>
                        Cancel
                      </AdminButton>
                    </div>
                  </div>
                </div>
              )}

              {needUnverifiedConfirm && (
                <div className={ui.notice} role="group" aria-labelledby="unverified-key-title">
                  <div className={ui.section} style={{ gap: 8 }}>
                    <strong
                      id="unverified-key-title"
                      style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#8a5a00' }}
                    >
                      <AlertTriangle size={14} aria-hidden="true" /> Which SACCO owns this key could not be proven
                    </strong>
                    <p style={{ margin: 0 }}>
                      The key is valid, but this SACCO has no NaJiki payment history to test it against, so we
                      cannot confirm it belongs to this SACCO. If it belongs to a different one, this
                      SACCO&rsquo;s deposits, payouts and SMS will run under that SACCO&rsquo;s identity.
                    </p>
                    <p style={{ margin: 0 }}>
                      Check the key against the tenant <strong>before</strong> continuing.
                    </p>
                    <div className={ui.formActions}>
                      <AdminButton type="button" size="small" disabled={busy} onClick={() => void save({ confirmReplace: true, confirmUnverified: true })}>
                        I have checked — save it
                      </AdminButton>
                      <AdminButton type="button" size="small" variant="secondary" onClick={() => setNeedUnverifiedConfirm(false)}>
                        Cancel
                      </AdminButton>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {configured && (
              <div className={ui.section} style={{ gap: 8 }}>
                {!confirmingClear ? (
                  <AdminButton type="button" variant="secondary" size="small" onClick={() => setConfirmingClear(true)} disabled={busy}>
                    Remove this SACCO’s key
                  </AdminButton>
                ) : (
                  <div className={ui.notice} role="group" aria-labelledby="clear-key-title">
                    <div className={ui.section} style={{ gap: 8 }}>
                      <strong id="clear-key-title" style={{ fontSize: 12, color: '#202d42' }}>
                        Go back to the shared key?
                      </strong>
                      <p style={{ margin: 0 }}>
                        This SACCO will immediately use the platform-wide key again, and will again be usable by anyone
                        holding that key. Payments keep working throughout.
                      </p>
                      <div className={ui.formActions}>
                        <AdminButton type="button" size="small" disabled={busy} onClick={() => void clear()}>
                          Yes, use the shared key
                        </AdminButton>
                        <AdminButton type="button" size="small" variant="secondary" onClick={() => setConfirmingClear(false)}>
                          Keep the SACCO’s key
                        </AdminButton>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            <span className={ui.help} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <ShieldCheck size={13} aria-hidden="true" style={{ flex: '0 0 auto', color: '#12a779' }} />
              A verified key scopes this SACCO&rsquo;s deposits, payouts and SMS to its own NaJiki credential.
            </span>
          </>
        )}
      </div>
    </AdminPanel>
  );
}
