'use client';

import React, { useState } from 'react';
import { KeyRound, Mail, ShieldCheck } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { AdminButton, AdminPanel, adminUiStyles as ui } from './AdminUi';

type Toast = { type: 'success' | 'error'; text: string };

async function callAccountSecurity(body: Record<string, unknown>) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Your session has expired. Please sign in again.');
  const res = await fetch('/api/admin/account/security', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: session.access_token, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

export default function AccountSecuritySettings({
  email,
  onToast,
}: {
  email: string;
  onToast: (toast: Toast) => void;
}) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);

  const [newEmail, setNewEmail] = useState('');
  const [emailPassword, setEmailPassword] = useState('');
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailNotice, setEmailNotice] = useState('');

  const changePassword = async (event: React.FormEvent) => {
    event.preventDefault();
    if (newPassword.length < 12) {
      onToast({ type: 'error', text: 'Use a new password of at least 12 characters.' });
      return;
    }
    if (newPassword !== confirmPassword) {
      onToast({ type: 'error', text: 'The new passwords do not match.' });
      return;
    }
    setPasswordBusy(true);
    try {
      const data = await callAccountSecurity({
        action: 'change_password',
        currentPassword,
        newPassword,
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');

      // Password changes do not have to revoke other browser sessions. Do that
      // explicitly while keeping this session signed in.
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'others' });
      onToast({
        type: 'success',
        text: signOutError
          ? data.message
          : 'Password changed. Other signed-in devices were signed out.',
      });
    } catch (error: any) {
      onToast({ type: 'error', text: error.message || 'Could not change the password.' });
    } finally {
      setPasswordBusy(false);
    }
  };

  const changeEmail = async (event: React.FormEvent) => {
    event.preventDefault();
    setEmailBusy(true);
    setEmailNotice('');
    try {
      const data = await callAccountSecurity({
        action: 'change_email',
        currentPassword: emailPassword,
        newEmail,
      });
      setEmailPassword('');
      setEmailNotice(data.message);
      onToast({ type: 'success', text: 'Email confirmation started. Check your inbox.' });
    } catch (error: any) {
      onToast({ type: 'error', text: error.message || 'Could not start the email change.' });
    } finally {
      setEmailBusy(false);
    }
  };

  return (
    <AdminPanel
      eyebrow="Your account"
      title="Account Security"
      description={`Signed in as ${email || 'your staff account'}. Password and email changes require your current password.`}
      icon={ShieldCheck}
      ariaLabel="Account Security"
    >
      <div className={ui.stack}>
        <form onSubmit={changePassword} className={ui.section}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#202d42' }}>
            <KeyRound size={15} />
            <strong style={{ fontSize: 12 }}>Change password</strong>
          </div>
          <div className={ui.formGrid} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))' }}>
            <div className={ui.field}>
              <label htmlFor="current-password" className={ui.label}>Current password</label>
              <input
                id="current-password"
                type="password"
                autoComplete="current-password"
                required
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                className={ui.input}
              />
            </div>
            <div className={ui.field}>
              <label htmlFor="new-password" className={ui.label}>New password (12+ characters)</label>
              <input
                id="new-password"
                type="password"
                autoComplete="new-password"
                minLength={12}
                required
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                className={ui.input}
              />
            </div>
            <div className={ui.field}>
              <label htmlFor="confirm-password" className={ui.label}>Confirm new password</label>
              <input
                id="confirm-password"
                type="password"
                autoComplete="new-password"
                minLength={12}
                required
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                className={ui.input}
              />
            </div>
          </div>
          <div>
            <AdminButton type="submit" disabled={passwordBusy}>
              {passwordBusy ? 'Changing…' : 'Change password'}
            </AdminButton>
          </div>
        </form>

        <form onSubmit={changeEmail} className={ui.section} style={{ borderTop: '1px solid #edf0f5', paddingTop: 18 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#202d42' }}>
            <Mail size={15} />
            <strong style={{ fontSize: 12 }}>Change sign-in email</strong>
          </div>
          <div className={ui.formGrid} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))' }}>
            <div className={ui.field}>
              <label htmlFor="new-email" className={ui.label}>New email address</label>
              <input
                id="new-email"
                type="email"
                autoComplete="email"
                required
                value={newEmail}
                onChange={(event) => setNewEmail(event.target.value)}
                className={ui.input}
                placeholder="you@example.com"
              />
            </div>
            <div className={ui.field}>
              <label htmlFor="email-current-password" className={ui.label}>Current password</label>
              <input
                id="email-current-password"
                type="password"
                autoComplete="current-password"
                required
                value={emailPassword}
                onChange={(event) => setEmailPassword(event.target.value)}
                className={ui.input}
              />
            </div>
          </div>
          {emailNotice && (
            <p role="status" className={`${ui.notice} ${ui.noticeSuccess}`} style={{ margin: 0 }}>
              {emailNotice}
            </p>
          )}
          <div>
            <AdminButton type="submit" disabled={emailBusy}>
              {emailBusy ? 'Starting…' : 'Send confirmation'}
            </AdminButton>
          </div>
        </form>
      </div>
    </AdminPanel>
  );
}