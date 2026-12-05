'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { UserPlus, Users, ShieldCheck } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { INVITABLE_STAFF_ROLES, STAFF_ROLE_LABELS, isInvitableStaffRole } from '@/lib/admin-roles';
import { AdminBadge, AdminButton, AdminPanel, adminUiStyles as ui } from './AdminUi';

type Toast = { type: 'success' | 'error'; text: string };

type StaffRow = {
  id: string;
  email: string;
  full_name: string | null;
  role: string;
  is_active?: boolean;
  invited_at?: string | null;
  password_initialized_at?: string | null;
  created_at?: string;
};

async function callStaff(body: Record<string, unknown>) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Your session has expired. Please sign in again.');
  const res = await fetch('/api/admin/staff', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: session.access_token, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function roleLabel(role: string): string {
  if (isInvitableStaffRole(role)) return STAFF_ROLE_LABELS[role];
  if (role === 'sacco_admin') return 'SACCO Administrator';
  if (role === 'super_admin' || role === 'system_admin') return 'Platform Administrator';
  return role.replace(/_/g, ' ');
}

export default function StaffSettings({
  orgId,
  currentUserId,
  onToast,
}: {
  orgId: string;
  currentUserId: string;
  onToast: (toast: Toast) => void;
}) {
  const [staff, setStaff] = useState<StaffRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<(typeof INVITABLE_STAFF_ROLES)[number]>('loan_officer');
  const [confirmDeactivate, setConfirmDeactivate] = useState<StaffRow | null>(null);
  // Bearer setup links live only in memory and are shown once. They are never
  // written to the database, localStorage, analytics, or audit metadata.
  const [inviteLink, setInviteLink] = useState('');
  const [inviteLinkEmail, setInviteLinkEmail] = useState('');
  const [linkCopied, setLinkCopied] = useState(false);

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const data = await callStaff({ action: 'list', organizationId: orgId });
      setStaff(data.staff || []);
    } catch (error: any) {
      onToast({ type: 'error', text: error.message || 'Could not load staff accounts.' });
    } finally {
      setLoading(false);
    }
  }, [orgId, onToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const submitInvite = async (delivery: 'link' | 'email') => {
    setInviteBusy(true);
    try {
      const invitedEmail = email;
      const data = await callStaff({
        action: 'invite',
        organizationId: orgId,
        fullName,
        email,
        role,
        delivery,
      });
      setFullName('');
      setEmail('');
      setRole('loan_officer');

      if (delivery === 'link') {
        if (typeof data.inviteLink !== 'string' || !data.inviteLink) {
          throw new Error('The server did not return an invitation link.');
        }
        setInviteLink(data.inviteLink);
        setInviteLinkEmail(invitedEmail);
        setLinkCopied(false);
        onToast({
          type: 'success',
          text: 'Invitation link created. Copy it now and send it privately.',
        });
      } else {
        onToast({
          type: 'success',
          text: `Invitation sent to ${invitedEmail}. They must accept it and set their own password.`,
        });
      }
      await load();
    } catch (error: any) {
      onToast({ type: 'error', text: error.message || 'Could not invite this staff member.' });
    } finally {
      setInviteBusy(false);
    }
  };

  const copySetupLink = async (member: StaffRow) => {
    setBusyId(member.id);
    try {
      const data = await callStaff({
        action: 'setup_link',
        organizationId: orgId,
        userId: member.id,
      });
      if (typeof data.inviteLink !== 'string' || !data.inviteLink) {
        throw new Error('The server did not return a setup link.');
      }
      setInviteLink(data.inviteLink);
      setInviteLinkEmail(member.email);
      setLinkCopied(false);
      onToast({
        type: 'success',
        text: 'Setup link created. Copy it now and send it privately.',
      });
      await load();
    } catch (error: any) {
      onToast({ type: 'error', text: error.message || 'Could not create a setup link.' });
    } finally {
      setBusyId(null);
    }
  };

  const copyInviteLink = async () => {
    try {
      await navigator.clipboard.writeText(inviteLink);
      setLinkCopied(true);
    } catch {
      onToast({
        type: 'error',
        text: 'Automatic copy failed. Select the link and copy it manually.',
      });
    }
  };

  const closeInviteLink = () => {
    setInviteLink('');
    setInviteLinkEmail('');
    setLinkCopied(false);
  };

  const updateRole = async (userId: string, nextRole: string) => {
    if (!isInvitableStaffRole(nextRole)) return;
    setBusyId(userId);
    try {
      await callStaff({ action: 'update_role', organizationId: orgId, userId, role: nextRole });
      onToast({ type: 'success', text: 'Staff position updated.' });
      await load();
    } catch (error: any) {
      onToast({ type: 'error', text: error.message || 'Could not update the position.' });
    } finally {
      setBusyId(null);
    }
  };

  const setActive = async (member: StaffRow, isActive: boolean) => {
    setBusyId(member.id);
    try {
      await callStaff({
        action: 'set_active',
        organizationId: orgId,
        userId: member.id,
        isActive,
      });
      setConfirmDeactivate(null);
      onToast({
        type: 'success',
        text: isActive ? 'Staff access restored.' : 'Staff access deactivated.',
      });
      await load();
    } catch (error: any) {
      onToast({ type: 'error', text: error.message || 'Could not change staff access.' });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <AdminPanel
      eyebrow="Team administration"
      title="Staff & Roles"
      description="Invite loan officers, cashiers, and auditors. Create a private setup link, or send an email when Auth email delivery is available. Staff set their own password and do not use the member join link."
      icon={Users}
      ariaLabel="Staff and Roles"
    >
      <div className={ui.stack}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submitInvite('link');
          }}
          className={ui.section}
        >
          <div className={ui.formGrid} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
            <div className={ui.field}>
              <label htmlFor="staff-name" className={ui.label}>Full name</label>
              <input
                id="staff-name"
                required
                minLength={2}
                maxLength={120}
                value={fullName}
                onChange={(event) => setFullName(event.target.value)}
                className={ui.input}
                placeholder="Jane Nakato"
              />
            </div>
            <div className={ui.field}>
              <label htmlFor="staff-email" className={ui.label}>Work email</label>
              <input
                id="staff-email"
                type="email"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                className={ui.input}
                placeholder="jane@sacco.org"
              />
            </div>
            <div className={ui.field}>
              <label htmlFor="staff-role" className={ui.label}>Position</label>
              <select
                id="staff-role"
                value={role}
                onChange={(event) => setRole(event.target.value as typeof role)}
                className={ui.select}
              >
                {INVITABLE_STAFF_ROLES.map((value) => (
                  <option key={value} value={value}>{STAFF_ROLE_LABELS[value]}</option>
                ))}
              </select>
            </div>
          </div>
          <div className={ui.formActions}>
            <AdminButton type="submit" disabled={inviteBusy || !orgId}>
              <UserPlus size={14} /> {inviteBusy ? 'Creating…' : 'Create invite link'}
            </AdminButton>
            <AdminButton
              type="button"
              variant="secondary"
              disabled={inviteBusy || !orgId}
              onClick={() => void submitInvite('email')}
            >
              Send email instead
            </AdminButton>
          </div>
          <p className={ui.help}>
            The private link is shown once. Send it only through a verified private channel;
            anyone holding it can start the invited account’s setup.
          </p>
        </form>

        <div style={{ borderTop: '1px solid #edf0f5', paddingTop: 18 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
            <div>
              <h3 className={ui.sectionTitle}>Team members</h3>
              <p className={ui.sectionDescription}>Positions and access apply only within this SACCO.</p>
            </div>
            <AdminButton type="button" variant="ghost" size="small" onClick={() => void load()} disabled={loading}>
              {loading ? 'Refreshing…' : 'Refresh'}
            </AdminButton>
          </div>

          {loading && staff.length === 0 ? (
            <p className={ui.sectionDescription}>Loading staff…</p>
          ) : staff.length === 0 ? (
            <p className={ui.sectionDescription}>No staff accounts yet.</p>
          ) : (
            <div className={ui.section} style={{ gap: 9 }}>
              {staff.map((member) => {
                const editable = member.id !== currentUserId && isInvitableStaffRole(member.role);
                const active = member.is_active !== false;
                const pending = !member.password_initialized_at;
                return (
                  <div
                    key={member.id}
                    className={ui.staffRow}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 12, color: '#202d42' }}>
                          {member.full_name || member.email}
                        </strong>
                        {member.id === currentUserId && (
                          <span className={`${ui.badge} ${ui.badgeInfo}`}>YOU</span>
                        )}
                        {!active && <AdminBadge tone="danger">Deactivated</AdminBadge>}
                        {active && pending && member.invited_at && (
                          <AdminBadge tone="warning">Password not set</AdminBadge>
                        )}
                      </div>
                      <div className={ui.personMeta} style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {member.email}
                      </div>
                    </div>

                    {editable ? (
                      <select
                        aria-label={`Position for ${member.full_name || member.email}`}
                        value={member.role}
                        disabled={busyId === member.id}
                        onChange={(event) => void updateRole(member.id, event.target.value)}
                        className={ui.select}
                        style={{ width: 'auto', minWidth: 140, minHeight: 32, fontSize: 11 }}
                      >
                        {INVITABLE_STAFF_ROLES.map((value) => (
                          <option key={value} value={value}>{STAFF_ROLE_LABELS[value]}</option>
                        ))}
                      </select>
                    ) : (
                      <span style={{ fontSize: 11, color: '#748197', fontWeight: 650 }}>{roleLabel(member.role)}</span>
                    )}

                    {editable ? (
                      <div className={ui.formActions} style={{ justifyContent: 'flex-end' }}>
                        {active && pending && member.invited_at && (
                          <AdminButton
                            type="button"
                            size="small"
                            variant="secondary"
                            disabled={busyId === member.id}
                            onClick={() => void copySetupLink(member)}
                          >
                            {busyId === member.id ? 'Creating…' : 'Copy setup link'}
                          </AdminButton>
                        )}
                        <AdminButton
                          type="button"
                          size="small"
                          variant={active ? 'danger' : 'secondary'}
                          disabled={busyId === member.id}
                          onClick={() => active ? setConfirmDeactivate(member) : void setActive(member, true)}
                          style={active ? undefined : { color: '#17815f' }}
                        >
                          {busyId === member.id ? 'Saving…' : active ? 'Deactivate' : 'Restore access'}
                        </AdminButton>
                      </div>
                    ) : (
                      <span style={{ color: '#98a3b5', fontSize: 10, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <ShieldCheck size={13} /> Protected
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {confirmDeactivate && (
        <div className={ui.modalScrim}>
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="deactivate-staff-title"
            className={ui.modal}
            style={{ maxWidth: 420 }}
          >
            <div className={ui.modalHeader}>
              <h5 id="deactivate-staff-title" className={ui.sectionTitle} style={{ fontSize: 16 }}>Deactivate staff access?</h5>
            </div>
            <div className={ui.modalBody}>
              <p className={ui.sectionDescription} style={{ margin: 0 }}>
                {confirmDeactivate.full_name || confirmDeactivate.email} will be signed out of the
                staff workspace on their next request. Their history is preserved, and you can restore access later.
              </p>
              <div className={ui.modalActions}>
                <AdminButton type="button" variant="secondary" onClick={() => setConfirmDeactivate(null)}>
                  Cancel
                </AdminButton>
                <AdminButton
                  type="button"
                  variant="dangerSolid"
                  disabled={busyId === confirmDeactivate.id}
                  onClick={() => void setActive(confirmDeactivate, false)}
                >
                  {busyId === confirmDeactivate.id ? 'Deactivating…' : 'Deactivate'}
                </AdminButton>
              </div>
            </div>
          </div>
        </div>
      )}
      {inviteLink && (
        <div className={ui.modalScrim}>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="staff-invite-link-title"
            className={ui.modal}
            style={{ maxWidth: 560 }}
          >
            <div className={ui.modalHeader}>
              <h5 id="staff-invite-link-title" className={ui.sectionTitle} style={{ fontSize: 16 }}>
                Private staff setup link
              </h5>
            </div>
            <div className={ui.modalBody}>
              <p className={ui.sectionDescription} style={{ margin: 0 }}>
                For <strong>{inviteLinkEmail}</strong>. This link is shown once and is not saved.
                Send it only through a verified private channel. Anyone who has it can start
                this staff account’s password setup.
              </p>
              <textarea
                aria-label="Staff setup link"
                readOnly
                value={inviteLink}
                onFocus={(event) => event.currentTarget.select()}
                rows={5}
                className={ui.textarea}
                style={{
                  minHeight: 120,
                  background: '#f8fafd',
                  fontSize: 11,
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  wordBreak: 'break-all',
                }}
              />
              <div className={ui.modalActions}>
                <AdminButton type="button" onClick={() => void copyInviteLink()}>
                  {linkCopied ? 'Copied' : 'Copy link'}
                </AdminButton>
                <AdminButton type="button" variant="secondary" onClick={closeInviteLink}>
                  Done
                </AdminButton>
              </div>
            </div>
          </div>
        </div>
      )}
    </AdminPanel>
  );
}
