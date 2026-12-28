'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Loader2, ShieldCheck } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import {
  readAuthCallback,
  redeemAuthCallback,
  withoutAuthCallback,
  type AuthCallback,
} from '@/lib/auth-callback';
import { establishFreshInvitationSession } from '@/lib/invitation-session';

type InviteState = 'checking' | 'ready' | 'used' | 'no-session';

function AcceptInviteContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const flow = searchParams.get('flow') === 'email-change' ? 'email-change' : 'invite';

  const [email, setEmail] = useState('');
  const [state, setState] = useState<InviteState>('checking');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const handledEmailChange = useRef(false);
  const callbackRef = useRef<AuthCallback | null>(null);
  const callbackPromiseRef = useRef<Promise<any> | null>(null);
  const flowRef = useRef(flow);

  useEffect(() => {
    if (flowRef.current !== flow) {
      flowRef.current = flow;
      callbackRef.current = null;
      callbackPromiseRef.current = null;
      handledEmailChange.current = false;
    }

    let cancelled = false;
    let subscription: { unsubscribe: () => void } | null = null;
    let handledToken: string | null = null;

    // Read and remove the callback before the first supabase.auth access.
    // createBrowserClient otherwise sees an implicit fragment while it is
    // configured for PKCE and fails before the invitation page can use it.
    // Token-hash links are also removed before the explicit verifyOtp call.
    if (!callbackRef.current) {
      const callback = readAuthCallback(window.location.href);
      callbackRef.current = callback;
      if (callback.kind !== 'none') {
        window.history.replaceState(
          window.history.state,
          '',
          withoutAuthCallback(window.location.href)
        );
      }
    }
    const callback = callbackRef.current;
    // Do not let a stale pre-invitation session replace a failed callback.
    let allowAuthEvents = !callback || callback.kind === 'none';

    const handleSession = async (session: any) => {
      if (cancelled || !session?.user) return;
      const sessionToken = typeof session.access_token === 'string' ? session.access_token : '';
      if (sessionToken && handledToken === sessionToken) return;
      if (sessionToken) handledToken = sessionToken;
      setError('');
      setEmail(session.user.email || '');

      if (flow === 'email-change') {
        if (handledEmailChange.current) return;
        handledEmailChange.current = true;
        try {
          const res = await fetch('/api/admin/account/security', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: session.access_token, action: 'sync_email' }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Could not confirm the email change.');
          if (!cancelled) {
            const confirmedEmail = data.email || session.user.email || '';
            setEmail(confirmedEmail);
            // With Supabase's secure email change, links may have to be opened
            // from both the old and new inboxes. Do not claim the address has
            // changed until Auth itself reports the new email on the user.
            const pendingEmail = typeof session.user.new_email === 'string'
              ? session.user.new_email
              : '';
            setNotice(
              pendingEmail && pendingEmail.toLowerCase() !== confirmedEmail.toLowerCase()
                ? `One confirmation is recorded. Follow the remaining email link to finish changing your sign-in address to ${pendingEmail}.`
                : 'Your sign-in email has been confirmed and updated.'
            );
            setState('ready');
          }
        } catch (err: any) {
          handledToken = null;
          handledEmailChange.current = false;
          if (!cancelled) {
            setError(err.message || 'Could not confirm the email change.');
            setState('ready');
          }
        }
        return;
      }

      try {
        // Use the session just returned by the callback redemption or getSession.
        // A second getSession could otherwise read a stale cookie session.
        const res = await fetch('/api/admin/account/complete-invite', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: session.access_token, action: 'status' }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || 'Could not verify this staff invitation.');
        }

        if (cancelled) return;
        if (data.pending) {
          setState('ready');
        } else {
          setState('used');
        }
      } catch (err: any) {
        handledToken = null;
        if (!cancelled) {
          setError(err.message || 'Could not verify this staff invitation. Ask your administrator to resend it.');
          setState('used');
        }
      }
    };

    const timeout = setTimeout(() => {
      if (!cancelled) {
        setState((current) => {
          if (current === 'checking') {
            setError('This invitation link is invalid or has expired. Ask your SACCO administrator to invite you again.');
            return 'no-session';
          }
          return current;
        });
      }
    }, 5000);

    const start = async () => {
      try {
        let session: any = null;
        if (callback && callback.kind !== 'none') {
          // StrictMode can run this effect twice. Share the one-time redemption
          // promise so a PKCE code or invitation token is never exchanged twice.
          if (!callbackPromiseRef.current) {
            callbackPromiseRef.current = redeemAuthCallback(supabase.auth, callback);
          }
          session = await callbackPromiseRef.current;
          allowAuthEvents = true;
        } else {
          const result = await supabase.auth.getSession();
          session = result.data.session;
        }
        if (cancelled) return;
        if (session) await handleSession(session);
      } catch (err: any) {
        if (!cancelled) {
          handledToken = null;
          setError(err.message || 'Could not verify this secure link. Ask your administrator for a new one.');
          setState(callback && callback.kind !== 'none' ? 'no-session' : 'used');
        }
      } finally {
        if (!cancelled && !subscription) {
          const { data } = supabase.auth.onAuthStateChange((_event: string, session: any) => {
            if (!allowAuthEvents) return;
            if (session) void handleSession(session);
            else handledToken = null;
          });
          subscription = data.subscription;
        }
      }
    };
    void start();

    return () => {
      cancelled = true;
      clearTimeout(timeout);
      subscription?.unsubscribe();
      // A StrictMode effect replay must be able to finish the email-change
      // request if the first effect was cancelled before its response arrived.
      if (flow === 'email-change') handledEmailChange.current = false;
    };
  }, [flow]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (password.length < 12) {
      setError('Use a password of at least 12 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('The passwords do not match.');
      return;
    }

    setBusy(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('Your invitation session has expired. Open your invitation link again or ask your administrator for a new one.');

      const res = await fetch('/api/admin/account/complete-invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: session.access_token, newPassword: password }),
      });
      const data = await res.json().catch(() => ({}));
      // A password update can succeed even when the marker or logout fails.
      // In that case we must still establish a fresh session rather than leaving
      // the browser holding a revoked invitation session.
      if (!data.passwordSet) {
        throw new Error(data.error || 'Could not finish setting up your account.');
      }
      if (data.passwordSet) {
        setPassword('');
        setConfirmPassword('');
      }

      const sessionResult = await establishFreshInvitationSession(
        supabase.auth,
        email,
        password,
        { previousSessionsRevoked: data.sessionRevocationConfirmed === true }
      );
      const previousSessionsRevoked =
        data.sessionRevocationConfirmed === true || sessionResult.previousSessionsRevoked;

      if (!res.ok || !sessionResult.signedIn || !previousSessionsRevoked) {
        const messages = [
          !res.ok ? data.error : '',
          sessionResult.error || '',
        ].filter(Boolean);
        setError(messages.join(' ') || 'Could not finish setting up your account.');
        setState('used');
        return;
      }

      setNotice('Your staff account is ready. Opening your workspace…');
      router.refresh();
      setTimeout(() => router.push('/admin'), 500);
    } catch (err: any) {
      setError(err.message || 'Could not finish setting up your account.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main style={{
      minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: 20, background: '#F3F5F9', fontFamily: 'system-ui, sans-serif',
    }}>
      <section style={{
        width: '100%', maxWidth: 440, background: '#fff', borderRadius: 24,
        border: '1px solid #E5EAF2', padding: 30, boxShadow: '0 16px 50px rgba(15,23,42,0.08)',
      }}>
        <div style={{
          width: 48, height: 48, borderRadius: 15, background: '#EDF4FF',
          display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 18,
        }}>
          <ShieldCheck color="#1677FF" />
        </div>
        <h1 style={{ margin: 0, color: '#182235', fontSize: 23 }}>
          {flow === 'email-change' ? 'Confirm your email change' : 'Accept your staff invitation'}
        </h1>
        <p style={{ color: '#68758A', fontSize: 13, lineHeight: 1.55 }}>
          {flow === 'email-change'
            ? 'We are confirming the new sign-in address with Supabase Auth.'
            : 'Set your own password. Your administrator cannot see or choose it.'}
        </p>

        {error && (
          <p role="alert" style={{ padding: 12, borderRadius: 12, background: '#FEE2E2', color: '#B91C1C', fontSize: 13, lineHeight: 1.5 }}>
            {error}
          </p>
        )}
        {notice && (
          <p role="status" style={{ padding: 12, borderRadius: 12, background: '#D1FAE5', color: '#047857', fontSize: 13, lineHeight: 1.5 }}>
            {notice}
          </p>
        )}

        {state === 'checking' && (
          <p style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#68758A', fontSize: 13 }}>
            <Loader2 size={16} className="animate-spin" /> Verifying your secure link…
          </p>
        )}

        {state === 'ready' && flow === 'invite' && !notice && (
          <form onSubmit={submit} style={{ display: 'grid', gap: 13 }}>
            <div>
              <label htmlFor="invite-email" style={{ display: 'block', fontSize: 11, fontWeight: 800, color: '#68758A', marginBottom: 5 }}>
                Staff email
              </label>
              <input id="invite-email" value={email} readOnly style={{
                width: '100%', padding: '11px 12px', borderRadius: 12, border: '1px solid #E5EAF2',
                background: '#F8FAFD', color: '#68758A', boxSizing: 'border-box',
              }} />
            </div>
            <div>
              <label htmlFor="invite-password" style={{ display: 'block', fontSize: 11, fontWeight: 800, color: '#68758A', marginBottom: 5 }}>
                New password (12+ characters)
              </label>
              <input
                id="invite-password"
                type="password"
                autoComplete="new-password"
                required
                minLength={12}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                style={{ width: '100%', padding: '11px 12px', borderRadius: 12, border: '1px solid #E5EAF2', boxSizing: 'border-box' }}
              />
            </div>
            <div>
              <label htmlFor="invite-confirm" style={{ display: 'block', fontSize: 11, fontWeight: 800, color: '#68758A', marginBottom: 5 }}>
                Confirm password
              </label>
              <input
                id="invite-confirm"
                type="password"
                autoComplete="new-password"
                required
                minLength={12}
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                style={{ width: '100%', padding: '11px 12px', borderRadius: 12, border: '1px solid #E5EAF2', boxSizing: 'border-box' }}
              />
            </div>
            <button type="submit" disabled={busy} style={{
              padding: '12px 16px', borderRadius: 12, border: 0, background: '#1677FF',
              color: '#fff', fontWeight: 800, cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.7 : 1,
            }}>
              {busy ? 'Setting up…' : 'Set password & open workspace'}
            </button>
          </form>
        )}

        {(state === 'used' || (state === 'ready' && flow === 'email-change')) && (
          <button
            type="button"
            onClick={() => router.push(flow === 'email-change' ? '/admin/settings' : '/auth')}
            style={{
              marginTop: 8, padding: '11px 16px', borderRadius: 12, border: 0,
              background: '#1677FF', color: '#fff', fontWeight: 800, cursor: 'pointer',
            }}
          >
            {flow === 'email-change' ? 'Back to account settings' : 'Go to sign in'}
          </button>
        )}

        {state === 'no-session' && (
          <button
            type="button"
            onClick={() => router.push('/auth')}
            style={{
              marginTop: 8, padding: '11px 16px', borderRadius: 12, border: '1px solid #E5EAF2',
              background: '#fff', color: '#182235', fontWeight: 800, cursor: 'pointer',
            }}
          >
            Back to sign in
          </button>
        )}
      </section>
    </main>
  );
}

export default function AcceptInvitePage() {
  return (
    <Suspense fallback={
      <main style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Loader2 className="animate-spin" />
      </main>
    }>
      <AcceptInviteContent />
    </Suspense>
  );
}
