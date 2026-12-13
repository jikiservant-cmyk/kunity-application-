'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { supabase } from '@/lib/supabase';
import { getAdminAccessToken } from './admin-session';
import TopupOverlay, { type TopupPrompt } from './TopupOverlay';
import InlineNotice from '@/components/InlineNotice';
import ProductsSettings from './ProductsSettings';
import LoanFormSettings from './LoanFormSettings';
import WithdrawalSettings from './WithdrawalSettings';
import AdminOverview, { type AdminConsoleTab } from './AdminOverview';
import AdminSmsWorkspace, { type AdminSmsRecipientType } from './AdminSmsWorkspace';
import AccountSecuritySettings from './AccountSecuritySettings';
import StaffSettings from './StaffSettings';
import NajikiCredentialSettings from './NajikiCredentialSettings';
import SettingsTabs, { SETTINGS_TABS, type SettingsTabKey } from './SettingsTabs';
import { AdminBadge, AdminButton, AdminPageHeader, AdminPanel, adminUiStyles as ui } from './AdminUi';
import { hasAdminPermission, type AdminPermission } from '@/lib/admin-roles';
import styles from './AdminConsole.module.css';
import { 
  Building2, Users, CreditCard, Send, Shield, RefreshCw, LogOut, 
  ArrowUpRight, ArrowDownLeft, CheckCircle2, XCircle, AlertCircle, 
  Search, TrendingUp, Sparkles, ChevronRight,
  Filter, Check, UserCheck, UserX, Clock, Calendar, Phone, Mail, 
  FileText, Coins, Award, HelpCircle, Layers, ArrowRight, ExternalLink,
  ChevronDown, Bell, MessageSquare, Plus, Loader2, Download, FileSpreadsheet
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import {
  normalizeSmsAmount,
  smsAmountBounds,
  smsTopupForAmount,
} from '@/lib/sms-bundles';

const UGX = (n: number | string) => `UGX ${Number(n || 0).toLocaleString("en-UG")}`;

// Uganda mobile money: 07XXXXXXXX, 2567XXXXXXXX or +2567XXXXXXXX (spaces/dashes allowed).
const isValidMomo = (value: string) =>
  /^(?:\+?256|0)7\d{8}$/.test(value.replace(/[\s-]/g, ''));

type AdminNavigationItem = {
  key: AdminConsoleTab;
  label: string;
  href: string;
  Icon: LucideIcon;
};

const ADMIN_NAV_ITEMS: AdminNavigationItem[] = [
  { key: 'overview', label: 'Overview', href: '/admin', Icon: TrendingUp },
  { key: 'approvals', label: 'Approvals', href: '/admin/approvals', Icon: UserCheck },
  { key: 'members', label: 'Members', href: '/admin/members', Icon: Users },
  { key: 'loans', label: 'Loans', href: '/admin/loans', Icon: CreditCard },
  { key: 'books', label: 'Books', href: '/admin/books', Icon: FileSpreadsheet },
  { key: 'sms', label: 'SMS', href: '/admin/sms', Icon: Send },
  { key: 'tenant', label: 'Settings', href: '/admin/settings', Icon: Shield },
];

/* ── SACCO Books: the six downloadable reports (GET /api/admin/export) ── */
const BOOK_REPORTS: { key: string; label: string; description: string; Icon: LucideIcon }[] = [
  { key: 'ledger', label: 'General Ledger', description: 'The complete double-entry journal — every debit and credit with references, accounts and members.', Icon: Layers },
  { key: 'deposits', label: 'Deposits & Payments', description: 'Every deposit and activation fee with member, phone, status, provider and reference.', Icon: ArrowDownLeft },
  { key: 'members', label: 'Member Register', description: 'The full membership roll — member numbers, names, phones, national IDs and statuses.', Icon: Users },
  { key: 'loans', label: 'Loans Book', description: 'Principal, interest and status per loan, with repaid and outstanding computed from installments.', Icon: CreditCard },
  { key: 'savings', label: 'Savings Accounts', description: 'Per-member savings products, interest rates, account codes and balances.', Icon: TrendingUp },
  { key: 'sms', label: 'SMS Message Log', description: 'Every message sent by this SACCO with its event type, delivery status and cost.', Icon: MessageSquare },
];

export default function AdminConsole({
  initialTab = 'overview',
  settingsSection,
}: {
  initialTab?: AdminConsoleTab;
  /**
   * Which settings group to render on the 'tenant' tab.
   *
   * Settings used to be one long scroll of seven panels. Each /admin/settings/*
   * route passes one section here so it renders a single group, while sharing
   * this component's session, permission and organization loading rather than
   * reimplementing it. `undefined` (the legacy /admin/settings route) renders
   * every section, so nothing that links to the old path breaks.
   */
  settingsSection?: SettingsTabKey;
}) {
  const router = useRouter();

  // State Management
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [sessionUser, setSessionUser] = useState<any>(null);
  const [adminProfile, setAdminProfile] = useState<any>(null);
  const [activeTab, setActiveTab] = useState<AdminConsoleTab>(initialTab);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  // Tenant / Sacco Information
  const [saccoName, setSaccoName] = useState('K-Unity SACCO');
  const [tenantCode, setTenantCode] = useState('k-unity-sac');
  const [orgId, setOrgId] = useState('');
  const [allOrganizations, setAllOrganizations] = useState<any[]>([]);
  const [showOrgDropdown, setShowOrgDropdown] = useState(false);
  const [joinCode, setJoinCode] = useState('');
  const [joinLink, setJoinLink] = useState('');
  const [joinCodeBusy, setJoinCodeBusy] = useState(false);
  const [confirmJoinRotation, setConfirmJoinRotation] = useState(false);

  // Tenant-Scoped Metrics
  const [stats, setStats] = useState({
    totalMembers: 0,
    activeMembers: 0,
    pendingMembers: 0,
    suspendedMembers: 0,
    rejectedMembers: 0,
    totalLiquidity: 0,
    avgSavingsPerMember: 0,
    totalLoansRequestedAmount: 0,
    totalLoansDisbursedAmount: 0,
    pendingLoansAmount: 0,
    pendingLoansCount: 0,
    activeLoansCount: 0,
    completedLoansCount: 0,
    totalLoansCount: 0,
    saccoWalletBalance: 0,
    totalDepositsVolume: 0,
  });

  // Collections
  const [members, setMembers] = useState<any[]>([]);
  const [pendingLoans, setPendingLoans] = useState<any[]>([]);
  const [allLoans, setAllLoans] = useState<any[]>([]);
  const [confirmDisburseId, setConfirmDisburseId] = useState<string | null>(null);
  const [savingsProducts, setSavingsProducts] = useState<any[]>([]);
  const [recentTransactions, setRecentTransactions] = useState<any[]>([]);
  const [smsBalance, setSmsBalance] = useState(0);
  const smsRequestIdRef = useRef<string | null>(null);
  const [smsLowBalance, setSmsLowBalance] = useState(false);
  const [smsRate, setSmsRate] = useState(50);
  const [smsHistory, setSmsHistory] = useState<any[]>([]);
  const [exportingReport, setExportingReport] = useState<string | null>(null);

  // UI Controls
  const [hideBalances, setHideBalances] = useState(false);
  const [overviewSearchQuery, setOverviewSearchQuery] = useState('');
  const [searchMemberQuery, setSearchMemberQuery] = useState('');
  const [memberStatusFilter, setMemberStatusFilter] = useState<'all' | 'active' | 'pending' | 'suspended'>('all');
  const [selectedMemberModal, setSelectedMemberModal] = useState<any>(null);
  const [processingMemberId, setProcessingMemberId] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<{ type: 'success' | 'error', text: string } | null>(null);

  // SMS Broadcast State
  const [smsRecipientType, setSmsRecipientType] = useState<AdminSmsRecipientType>('all');
  const [singleRecipientPhone, setSingleRecipientPhone] = useState('');
  const [customPhoneList, setCustomPhoneList] = useState('');
  const [smsMessageText, setSmsMessageText] = useState('');
  const [isSendingSms, setIsSendingSms] = useState(false);

  // Buy SMS State
  const [showBuyModal, setShowBuyModal] = useState(false);
  const [buyError, setBuyError] = useState('');
  const [buyAmount, setBuyAmount] = useState('25000');
  const [momoNumber, setMomoNumber] = useState('');
  const [isProcessingBuy, setIsProcessingBuy] = useState(false);
  // Immersive checkout overlay — same pending → success → failed sequence as the
  // member portal's mobile-money deposit.
  const [topupPrompt, setTopupPrompt] = useState<TopupPrompt | null>(null);

  // No hardcoded packs: the admin types the amount to spend and the server
  // derives the SMS count from this SACCO's DB-stored rate (wallets.sms_rate).
  const parsedBuyAmount = normalizeSmsAmount(Number(buyAmount));
  const buyBounds = smsAmountBounds(smsRate);
  const buyQuote = parsedBuyAmount === null
    ? null
    : smsTopupForAmount(parsedBuyAmount, smsRate);
  const quotedBuyCredits = buyQuote?.credits ?? null;
  const quotedBuyCharge = buyQuote?.amount ?? null;

  // Loan Underwriting Processing
  const [processingLoanId, setProcessingLoanId] = useState<string | null>(null);

  // Toast auto-clear
  useEffect(() => {
    if (toastMessage) {
      const timer = setTimeout(() => setToastMessage(null), 4500);
      return () => clearTimeout(timer);
    }
  }, [toastMessage]);

  // Greeting helper
  const greeting = useMemo(() => {
    const hour = new Date().getHours();
    if (hour < 12) return 'Good morning';
    if (hour < 17) return 'Good afternoon';
    return 'Good evening';
  }, []);

  // Member join link (Settings tab). action: 'get' | 'regenerate'.
  const loadJoinCode = async (action: 'get' | 'regenerate' = 'get') => {
    try {
      setJoinCodeBusy(true);
      const accessToken = await getAdminAccessToken();
      if (!accessToken) return;
      const res = await fetch('/api/admin/join-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: accessToken, action, organizationId: orgId || undefined }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setJoinCode(data.joinCode);
        setJoinLink(`${window.location.origin}/auth?sacco=${data.joinCode}`);
        if (action === 'regenerate') {
          setToastMessage({ type: 'success', text: 'New join link created. The old link no longer works.' });
        }
      } else {
        setToastMessage({ type: 'error', text: data.error || 'Could not load the join link' });
      }
    } catch {
      setToastMessage({ type: 'error', text: 'Could not load the join link' });
    } finally {
      setJoinCodeBusy(false);
    }
  };

  // ── Download SACCO Books ──────────────────────────────────────────
  // Fetches the CSV with the admin's session token and hands the browser a
  // file download (the API audit-logs every export).
  const downloadReport = async (report: string) => {
    try {
      const accessToken = await getAdminAccessToken();
      if (!accessToken) {
        setToastMessage({ type: 'error', text: 'Your session has expired. Please sign in again.' });
        return;
      }
      setExportingReport(report);
      const res = await fetch(`/api/admin/export?report=${encodeURIComponent(report)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setToastMessage({ type: 'error', text: data.error || 'Could not prepare the download.' });
        return;
      }
      const blob = await res.blob();
      const disposition = res.headers.get('content-disposition') || '';
      const filename = /filename="([^"]+)"/.exec(disposition)?.[1] || `${report}.csv`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      const count = res.headers.get('x-rows-count');
      setToastMessage({ type: 'success', text: `${filename} downloaded${count ? ` (${count} rows)` : ''}.` });
    } catch {
      setToastMessage({ type: 'error', text: 'Could not prepare the download.' });
    } finally {
      setExportingReport(null);
    }
  };

  const copyJoinLink = async () => {
    try {
      await navigator.clipboard.writeText(joinLink);
      setToastMessage({ type: 'success', text: 'Join link copied. Share it with your members.' });
    } catch {
      setToastMessage({ type: 'error', text: 'Could not copy. Select the link and copy it manually.' });
    }
  };

  // Fetch Admin Data from Tenant-Scoped API
  useEffect(() => {
    if (
      activeTab === 'tenant' &&
      orgId &&
      hasAdminPermission(
        typeof adminProfile?.role === 'string' ? adminProfile.role : null,
        'settings:manage'
      )
    ) {
      queueMicrotask(() => loadJoinCode('get'));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, orgId, adminProfile?.role]);

  const fetchAdminData = async () => {
    try {
      setRefreshing(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        router.push('/auth');
        return;
      }
      setSessionUser(session.user);

      const res = await fetch('/api/admin/data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          token: session.access_token
        })
      });

      const data = await res.json();
      if (res.ok && data.success) {
        setOrgId(data.orgId);
        setSaccoName(data.saccoName || 'K-Unity SACCO');
        setTenantCode(data.tenantCode || 'kunity');
        setAllOrganizations(data.allOrganizations || []);
        setStats(data.stats || {});
        setMembers(data.members || []);
        setPendingLoans(data.pendingLoans || []);
        setAllLoans(data.allLoans || []);
        setSavingsProducts(data.savingsProducts || []);
        setRecentTransactions(data.recentTransactions || []);
        setSmsBalance(data.smsBalance || 0);
        setSmsLowBalance(!!data.smsLowBalance);
        setSmsRate(data.smsRate || 50);
        setSmsHistory(data.smsHistory || []);
        setAdminProfile(data.adminProfile || {});
      } else {
        console.error('Failed to load admin data:', data.error);
        if (res.status === 403 || res.status === 401) {
          router.push('/member');
        }
      }
    } catch (err) {
      console.error('Error fetching admin data:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    fetchAdminData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Member Approval Action Handler
  const handleMemberAction = async (memberId: string, action: 'reject' | 'suspend' | 'set_pending') => {
    try {
      setProcessingMemberId(memberId);
      const accessToken = await getAdminAccessToken();
      if (!accessToken) return;

      const res = await fetch('/api/admin/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: accessToken,
          memberId,
          action,
          organizationId: orgId
        })
      });

      const data = await res.json();
      if (res.ok && data.success) {
        setToastMessage({ type: 'success', text: data.message });
        if (selectedMemberModal?.id === memberId) {
          setSelectedMemberModal((prev: any) => prev ? { ...prev, status: action === 'reject' ? 'rejected' : 'suspended' } : null);
        }
        await fetchAdminData();
      } else {
        setToastMessage({ type: 'error', text: data.error || 'Failed to update member status' });
      }
    } catch (err: any) {
      setToastMessage({ type: 'error', text: err.message });
    } finally {
      setProcessingMemberId(null);
    }
  };

  // Loan Underwriting Action Handler
  const handleLoanAction = async (loanId: string, status: 'approved' | 'rejected' | 'disbursed', memberId: string, amount: number) => {
    try {
      setProcessingLoanId(loanId);
      const accessToken = await getAdminAccessToken();
      if (!accessToken) return;

      const res = await fetch('/api/admin/loans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: accessToken,
          loanId,
          status,
          memberId,
          amount,
          organizationId: orgId
        })
      });

      const data = await res.json();
      if (res.ok && data.success) {
        setConfirmDisburseId(null);
        setToastMessage({ type: 'success', text: data.message || `Loan request was successfully ${status}` });
        await fetchAdminData();
      } else {
        setToastMessage({ type: 'error', text: data.error || 'Loan action failed' });
      }
    } catch (err: any) {
      setToastMessage({ type: 'error', text: err.message });
    } finally {
      setProcessingLoanId(null);
    }
  };

  // SMS Broadcast Dispatcher
  const handleSendBroadcast = async () => {
    if (!smsMessageText.trim()) {
      setToastMessage({ type: 'error', text: 'Please enter message content to broadcast' });
      return;
    }

    try {
      setIsSendingSms(true);
      const accessToken = await getAdminAccessToken();
      if (!accessToken) return;

      // "All members" is resolved on the server from the database, so every member is included.
      let recipients: string[] = [];
      if (smsRecipientType === 'all') {
        recipients = [];
      } else if (smsRecipientType === 'single') {
        if (!singleRecipientPhone.trim()) {
          setToastMessage({ type: 'error', text: 'Enter recipient phone number' });
          setIsSendingSms(false);
          return;
        }
        recipients = [singleRecipientPhone.trim()];
      } else {
        recipients = customPhoneList.split(/[\n,]+/).map(p => p.trim()).filter(Boolean);
      }

      if (smsRecipientType !== 'all' && recipients.length === 0) {
        setToastMessage({ type: 'error', text: 'No valid phone recipients selected' });
        setIsSendingSms(false);
        return;
      }

      // One request ID per draft: a retry after a lost response is refused by the server
      // instead of broadcasting twice. A new draft gets a new ID.
      if (!smsRequestIdRef.current) {
        smsRequestIdRef.current = `bc-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
      }
      const res = await fetch('/api/admin/sms/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: accessToken,
          recipientType: smsRecipientType === 'all' ? 'all' : undefined,
          recipients,
          message: smsMessageText,
          organizationId: orgId,
          requestId: smsRequestIdRef.current
        })
      });

      const data = await res.json();
      if (res.ok && data.success) {
        smsRequestIdRef.current = null;
        const sent = data.recipientsCount ?? recipients.length;
        const skipped = data.skippedInvalid ? ` (${data.skippedInvalid} member record(s) had no valid number and were skipped)` : '';
        setToastMessage({ type: 'success', text: `Broadcast dispatched to ${sent} recipients!${skipped}` });
        setSmsMessageText('');
        await fetchAdminData();
      } else {
        // A dispatch that sent nothing (e.g. gateway down) is retryable: drop
        // the draft's request ID so the next attempt is not refused as a repeat.
        if (typeof data.sentCount === 'number' && data.sentCount === 0) {
          smsRequestIdRef.current = null;
        }
        setToastMessage({ type: 'error', text: data.error || 'Failed to dispatch SMS' });
      }
    } catch (err: any) {
      setToastMessage({ type: 'error', text: err.message });
    } finally {
      setIsSendingSms(false);
    }
  };

  // Buy SMS Bundle Handler — mirrors the member portal checkout:
  // sheet → PIN overlay (pending) → success / failed, no toast-and-close.
  const openBuySheet = (amount?: number) => {
    setBuyError('');
    if (typeof amount === 'number') setBuyAmount(String(amount));
    setShowBuyModal(true);
  };

  const closeBuySheet = () => {
    if (isProcessingBuy) return;
    setShowBuyModal(false);
    setBuyError('');
  };

  const handleBuySms = async () => {
    setBuyError('');
    if (buyQuote === null || parsedBuyAmount === null) {
      setBuyError(buyBounds
        ? `Enter an amount between ${UGX(buyBounds.min)} and ${UGX(buyBounds.max)}.`
        : 'SMS pricing is unavailable right now. Please contact support.');
      return;
    }

    if (!momoNumber.trim()) {
      setBuyError('Please provide a phone number');
      return;
    }
    if (!isValidMomo(momoNumber)) {
      setBuyError('Phone number must be exactly 10 digits starting with 0 (e.g. 0772123456) for Ugandan networks.');
      return;
    }

    setIsProcessingBuy(true);

    // Show the waiting screen NOW, not after the network round trip.
    //
    // This is the whole difference between "the app hangs on the form" and "the
    // app is visibly working". The topup request can take several seconds (it
    // calls NaJiki synchronously), and until the response arrived this sheet
    // stayed on screen with only a disabled button — so a purchase that had
    // already moved money and credited the wallet looked like it had done
    // nothing. The purchase was fine; only the feedback was missing.
    //
    // The overlay is replaced or dismissed once the response lands, so this is a
    // pending state, never a claim that it succeeded.
    setShowBuyModal(false);
    setTopupPrompt({
      credits: buyQuote.credits,
      price: buyQuote.amount,
      phone: momoNumber.trim(),
      status: 'pending',
    });

    try {
      const accessToken = await getAdminAccessToken();
      if (!accessToken) {
        setToastMessage({ type: 'error', text: 'Your session has expired. Please log in again.' });
        // Do not leave a "confirm on your phone" screen up when nothing was sent.
        setTopupPrompt(null);
        return;
      }

      const res = await fetch('/api/admin/sms/topup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: accessToken,
          momoNumber: momoNumber,
          amount: parsedBuyAmount,
          phone: momoNumber,
          organizationId: orgId
        })
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        // Hand over to the immersive overlay. The sheet closes; the overlay owns
        // the rest of the journey so the admin can see exactly what is happening.
        setTopupPrompt({
          // Prefer the server's authoritative numbers; fall back to the local
          // estimate only if the response omits them.
          credits: Number(data.credits) || buyQuote.credits,
          price: Number(data.amount) || buyQuote.amount,
          phone: momoNumber.trim(),
          status: 'pending',
        });
        setShowBuyModal(false);
        setMomoNumber('');
        void waitForTopupConfirmation(accessToken, data.intentId || data.intent?.id);
      } else {
        // Same surface as the success/heartbeat states: the overlay the admin is
        // already looking at, rather than a browser alert on top of it.
        setTopupPrompt({
          credits: buyQuote.credits,
          price: buyQuote.amount,
          phone: momoNumber.trim(),
          status: 'failed',
          message: data.error || 'Mobile money prompt failed',
        });
      }
    } catch (err: any) {
      setTopupPrompt({
        credits: buyQuote.credits,
        price: buyQuote.amount,
        phone: momoNumber.trim(),
        status: 'failed',
        message: err?.message ? String(err.message) : 'The purchase could not be started.',
      });
    } finally {
      setIsProcessingBuy(false);
    }
  };

  // Polls the server until the NaJiki payment is confirmed and the credits are added.
  // The confirm route checks NaJiki and credits idempotently, so repeated polls are safe.
  // Drives the checkout overlay instead of a toast, matching the member portal.
  const waitForTopupConfirmation = async (accessToken: string, intentId?: string) => {
    if (!intentId) {
      setTopupPrompt((prev) => prev ? {
        ...prev,
        status: 'failed',
        message: 'The payment request did not return a reference. If you were charged, your credits will still be applied automatically.',
      } : prev);
      return;
    }

    for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise((r) => setTimeout(r, 5000));
      try {
        const res = await fetch('/api/admin/sms/topup/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: accessToken, intentId })
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
          const credits = data.addedCredits ?? data.newBalanceCredits;
          setTopupPrompt((prev) => prev ? {
            ...prev,
            status: 'success',
            message: data.message === 'Already processed'
              ? 'This top-up was already credited to your SMS wallet.'
              : credits
                ? `${credits.toLocaleString()} SMS credits were added to your wallet.`
                : 'Your SMS credits were added to your wallet.',
          } : prev);
          await fetchAdminData();
          return;
        }
        // Still waiting on the mobile money PIN, or NaJiki is briefly unreachable: keep polling.
        const pending = res.status === 400 && /not yet successful|Failed to verify/i.test(String(data.error || ''));
        if (!pending) {
          setTopupPrompt((prev) => prev ? {
            ...prev,
            status: 'failed',
            message: data.error || 'The top-up could not be confirmed.',
          } : prev);
          return;
        }
      } catch {
        // Network blip: keep polling.
      }
    }

    setTopupPrompt((prev) => prev ? {
      ...prev,
      status: 'failed',
      message: 'The top-up is not confirmed yet. If you paid, the credits are added automatically once NaJiki confirms it.',
    } : prev);
  };


  // Immersive Mobile Money checkout overlay — the member portal's PIN prompt,
  // reused for admin SMS bundle purchases so both flows feel identical.

  // Filtered members list
  const filteredMembers = useMemo(() => {
    return members.filter(m => {
      const fullName = `${m.first_name || ''} ${m.last_name || ''}`.toLowerCase();
      const phone = (m.phone || '').toLowerCase();
      const email = (m.email || '').toLowerCase();
      const query = searchMemberQuery.toLowerCase();
      const matchesQuery = fullName.includes(query) || phone.includes(query) || email.includes(query);

      if (!matchesQuery) return false;
      if (memberStatusFilter === 'all') return true;
      if (memberStatusFilter === 'active') return m.status === 'active';
      if (memberStatusFilter === 'pending') return m.status === 'pending' || m.status === 'pending_approval' || !m.status;
      if (memberStatusFilter === 'suspended') return m.status === 'suspended';
      return true;
    });
  }, [members, searchMemberQuery, memberStatusFilter]);

  // Pending members specifically
  const pendingMembersList = useMemo(() => {
    return members.filter(m => m.status === 'pending' || m.status === 'pending_approval' || !m.status);
  }, [members]);

  const adminDisplayName = adminProfile?.full_name || sessionUser?.email?.split('@')[0] || 'Admin Officer';
  const adminInitials = adminDisplayName.split(/\s+/).slice(0, 2).map((part: string) => part[0]).join('').toUpperCase() || 'AD';
  const currentRole = typeof adminProfile?.role === 'string' ? adminProfile.role : null;
  const can = (permission: AdminPermission) => hasAdminPermission(currentRole, permission);

  // Which settings group is on screen. With no `settingsSection` every group is
  // visible, which is the legacy all-in-one /admin/settings page.
  const show = (section: SettingsTabKey) => !settingsSection || settingsSection === section;
  const visibleNavItems = ADMIN_NAV_ITEMS.filter((item) => {
    if (item.key === 'overview' || item.key === 'members' || item.key === 'tenant') return can('console:view');
    if (item.key === 'approvals') return can('members:manage');
    if (item.key === 'loans') return can('loans:review') || can('loans:disburse');
    if (item.key === 'books') return can('reports:export');
    if (item.key === 'sms') return can('sms:manage');
    return false;
  });
  const activeNavItem = ADMIN_NAV_ITEMS.find((item) => item.key === activeTab) || ADMIN_NAV_ITEMS[0];

  useEffect(() => {
    if (!adminProfile) return;
    if (!visibleNavItems.some((item) => item.key === activeTab)) {
      setActiveTab('overview');
      if (window.location.pathname !== '/admin') router.replace('/admin');
    }
    // visibleNavItems is derived from the authoritative profile role.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminProfile, activeTab]);

  const navigateAdmin = (tab: AdminConsoleTab) => {
    const destination = visibleNavItems.find((item) => item.key === tab);
    if (!destination) {
      setToastMessage({ type: 'error', text: 'Your staff role does not have access to that workspace.' });
      return;
    }
    setActiveTab(tab);
    if (window.location.pathname !== destination.href) router.push(destination.href);
  };

  const renderAdminNavItem = (item: AdminNavigationItem, mobile = false) => {
    const Icon = item.Icon;
    const isActive = activeTab === item.key;
    const badge = item.key === 'approvals' ? pendingMembersList.length
      : item.key === 'loans' ? pendingLoans.length
      : 0;

    return (
      <button
        key={`${mobile ? 'mobile-' : ''}${item.key}`}
        type="button"
        className={`${mobile ? styles.mobileNavButton : styles.navButton} ${isActive ? (mobile ? styles.mobileNavButtonActive : styles.navButtonActive) : ''}`}
        onClick={() => navigateAdmin(item.key)}
        aria-current={isActive ? 'page' : undefined}
      >
        <span className={styles.navIcon}><Icon size={16} strokeWidth={1.9} /></span>
        <span className={styles.navText}>{item.label}</span>
        {badge > 0 && <span className={styles.navBadge}>{badge}</span>}
      </button>
    );
  };

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f3f5f9', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14, fontFamily: 'var(--font-sans), -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' }}>
        <div style={{ width: 42, height: 42, borderRadius: 11, background: '#2563eb', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 6px 16px rgba(37,99,235,0.2)' }}>
          <Building2 size={21} color="white" strokeWidth={2} />
        </div>
        <div style={{ textAlign: 'center' }}>
          <p style={{ fontWeight: 730, fontSize: 16, letterSpacing: '-0.025em', color: '#172338', margin: 0 }}>
            Loading SACCO Console…
          </p>
          <p style={{ fontSize: 11, color: '#748197', marginTop: 5 }}>Securing tenant-isolated ledgers & permissions</p>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.appShell}>
      <aside className={styles.sidebar} aria-label="Admin workspace navigation">
        <div className={styles.brand}>
          <span className={styles.brandMark}><Building2 size={18} strokeWidth={2.2} /></span>
          <span>Kunity</span>
          <span className={styles.brandTag}>ADMIN</span>
        </div>
        <div className={styles.navLabel}>WORKSPACE</div>
        <nav className={styles.nav}>
          {visibleNavItems.map((item) => renderAdminNavItem(item))}
        </nav>
        <div className={styles.sidebarOrg} title={`${saccoName} · ${tenantCode}`}>
          <span className={styles.orgMark}><Building2 size={15} /></span>
          <div className={styles.orgText}>
            <strong>{saccoName}</strong>
            <small><i className={styles.statusDot} /> Active workspace</small>
          </div>
        </div>
      </aside>

      <div className={styles.mainShell}>
        <header className={styles.topbar}>
          <div className={styles.breadcrumb}>
            <span>Workspace</span>
            <span aria-hidden="true">/</span>
            <strong>{activeNavItem.label}</strong>
          </div>
          <div className={styles.topbarActions}>
            {activeTab === 'overview' && (
              <label className={styles.searchBox}>
                <Search size={15} aria-hidden="true" />
                <input
                  aria-label="Search recent activity"
                  placeholder="Search activity..."
                  value={overviewSearchQuery}
                  onChange={(event) => setOverviewSearchQuery(event.target.value)}
                />
              </label>
            )}
            {activeTab === 'members' && (
              <label className={styles.searchBox}>
                <Search size={15} aria-hidden="true" />
                <input
                  aria-label="Search members"
                  placeholder="Search members..."
                  value={searchMemberQuery}
                  onChange={(event) => setSearchMemberQuery(event.target.value)}
                />
              </label>
            )}
            <button
              type="button"
              className={styles.iconButton}
              onClick={() => fetchAdminData()}
              title="Refresh live tenant data"
              aria-label="Refresh dashboard data"
            >
              <RefreshCw size={16} style={refreshing ? { animation: 'kunitySmsSpin 1s linear infinite' } : undefined} />
            </button>
            <button
              type="button"
              className={`${styles.iconButton} ${styles.signOutButton}`}
              onClick={async () => {
                await supabase.auth.signOut();
                router.push('/auth');
              }}
              title="Sign out"
              aria-label="Sign out"
            >
              <LogOut size={16} />
            </button>
            <span className={styles.profileAvatar} title={adminDisplayName} aria-label={`Signed in as ${adminDisplayName}`}>
              {adminInitials}
            </span>
          </div>
        </header>

        <nav className={styles.mobileNav} aria-label="Admin workspace navigation">
          {visibleNavItems.map((item) => renderAdminNavItem(item, true))}
        </nav>

        <main className={`${styles.pageContent} ${activeTab === 'sms' ? styles.pageContentSms : ''}`}>
        {/* Toast Alert */}
        {toastMessage && (
          <div className={`${ui.toast} ${toastMessage.type === 'error' ? ui.toastError : ''}`} role="status">
            {toastMessage.type === 'success' ? <CheckCircle2 size={17} color="#86EFAC" /> : <AlertCircle size={17} color="white" />}
            <span>{toastMessage.text}</span>
          </div>
        )}

        {/* ─────────────────────────────────────────────────────────────
            MAIN TABBED CONTENT
        ───────────────────────────────────────────────────────────── */}

        {activeTab === 'overview' && (
          <AdminOverview
            saccoName={saccoName}
            greeting={greeting}
            stats={stats}
            pendingMemberCount={pendingMembersList.length}
            recentTransactions={recentTransactions}
            savingsProductCount={savingsProducts.length}
            smsBalance={smsBalance}
            smsLowBalance={smsLowBalance}
            activitySearch={overviewSearchQuery}
            hideBalances={hideBalances}
            onToggleBalances={() => setHideBalances((current) => !current)}
            onNavigate={navigateAdmin}
            canAccessTab={(tab) => visibleNavItems.some((item) => item.key === tab)}
          />
        )}

        {/* ───────────────────────────────────────────────────────────
            TAB 2: DEDICATED MEMBER APPROVALS WORKFLOW
        ─────────────────────────────────────────────────────────── */}
        {activeTab === 'approvals' && (
          <div className={ui.page}>
            <AdminPageHeader
              eyebrow="Cooperative Governance & Compliance"
              title="New Members Awaiting Activation"
              description="New members become active automatically when they pay the activation fee. Decline blocks an applicant, so a later payment will not activate them."
            >
              <div className={ui.statCard}>
                <span className={ui.statIcon}><UserCheck size={19} strokeWidth={1.8} /></span>
                <div className={ui.statCopy}>
                  <span className={ui.statLabel}>Awaiting review</span>
                  <strong className={ui.statValue}>{pendingMembersList.length}</strong>
                  <span className={ui.statHint}>Membership applications</span>
                </div>
              </div>
            </AdminPageHeader>

            <div className={ui.stack}>
              {pendingMembersList.length > 0 ? (
                pendingMembersList.map((member) => (
                  <section key={member.id} className={ui.panel}>
                    <div className={ui.panelHeader} style={{ borderBottom: 'none', paddingBottom: 12 }}>
                      <span className={ui.avatar} style={{ width: 42, height: 42 }}>
                        {member.first_name?.charAt(0) || 'M'}
                      </span>
                      <div className={ui.panelHeading}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <h2>{member.first_name} {member.last_name}</h2>
                          <AdminBadge tone="info">Pending Approval</AdminBadge>
                        </div>
                        <p>
                          Application submitted: {new Date(member.created_at || "2026-01-01").toLocaleDateString()} · Member ID: {member.id.substring(0, 8)}
                        </p>
                      </div>
                      <div className={ui.panelHeaderAction}>
                        <AdminButton variant="secondary" size="small" onClick={() => setSelectedMemberModal(member)}>
                          View Full Dossier
                        </AdminButton>
                        <AdminButton
                          variant="danger"
                          size="small"
                          onClick={() => handleMemberAction(member.id, 'reject')}
                          disabled={processingMemberId === member.id}
                        >
                          Decline
                        </AdminButton>
                      </div>
                    </div>
                    <div style={{ padding: '0 22px 20px' }}>
                      <div className={ui.detailGrid}>
                        <div className={ui.detailItem}>
                          <span className={ui.detailLabel}>Phone Contact</span>
                          <div className={ui.detailValue}>{member.phone || 'Not provided'}</div>
                        </div>
                        <div className={ui.detailItem}>
                          <span className={ui.detailLabel}>Email Address</span>
                          <div className={ui.detailValue}>{member.email || 'N/A'}</div>
                        </div>
                        <div className={ui.detailItem}>
                          <span className={ui.detailLabel}>National ID (NIN)</span>
                          <div className={ui.detailValue}>{member.national_id || 'Verification required'}</div>
                        </div>
                        <div className={ui.detailItem}>
                          <span className={ui.detailLabel}>Next of Kin</span>
                          <div className={ui.detailValue}>
                            {member.next_of_kin_name || 'None listed'} {member.next_of_kin_phone ? `(${member.next_of_kin_phone})` : ''}
                          </div>
                        </div>
                      </div>
                    </div>
                  </section>
                ))
              ) : (
                <section className={ui.panel}>
                  <div className={ui.emptyState}>
                    <div className={ui.emptyIcon}><CheckCircle2 size={25} /></div>
                    <h3>Member Queue is Clear</h3>
                    <p>
                      All applicants for <strong>{saccoName}</strong> have been reviewed. When new members sign up, they will appear here.
                    </p>
                  </div>
                </section>
              )}
            </div>
          </div>
        )}

        {/* ───────────────────────────────────────────────────────────
            TAB 3: MEMBER DIRECTORY (FULL ROSTER & STATUS TOGGLE)
        ─────────────────────────────────────────────────────────── */}
        {activeTab === 'members' && (
          <div className={ui.page}>
            <AdminPageHeader
              eyebrow="Membership"
              title="Member Directory"
              description={`Active cooperative members and account balances scoped to ${saccoName}.`}
            >
              <div className={ui.statCard}>
                <span className={ui.statIcon}><Users size={19} strokeWidth={1.8} /></span>
                <div className={ui.statCopy}>
                  <span className={ui.statLabel}>Total members</span>
                  <strong className={ui.statValue}>{members.length}</strong>
                  <span className={ui.statHint}>{filteredMembers.length} in current view</span>
                </div>
              </div>
            </AdminPageHeader>

            <section className={ui.panel}>
              <div className={ui.panelHeader}>
                <span className={ui.panelIcon}><Users size={19} strokeWidth={1.8} /></span>
                <div className={ui.panelHeading}>
                  <div className={ui.panelEyebrow}>Member records</div>
                  <h2>All members ({members.length})</h2>
                  <p>Search the register, filter by status, or open a member dossier.</p>
                </div>
                <div className={ui.panelHeaderAction}>
                  <div className={ui.segmented} role="group" aria-label="Filter members by status">
                    {[
                      { id: 'all', label: 'All' },
                      { id: 'active', label: 'Active' },
                      { id: 'pending', label: 'Pending' },
                      { id: 'suspended', label: 'Suspended' },
                    ].map((filter) => (
                      <button
                        key={filter.id}
                        type="button"
                        onClick={() => setMemberStatusFilter(filter.id as any)}
                        className={`${ui.segment} ${memberStatusFilter === filter.id ? ui.segmentActive : ''}`}
                        aria-pressed={memberStatusFilter === filter.id}
                      >
                        {filter.label}
                      </button>
                    ))}
                  </div>
                  <div className={ui.searchField}>
                    <Search size={15} aria-hidden="true" />
                    <input
                      type="text"
                      className={ui.input}
                      aria-label="Search the member register"
                      placeholder="Search by name, phone, or NIN..."
                      value={searchMemberQuery}
                      onChange={(e) => setSearchMemberQuery(e.target.value)}
                    />
                  </div>
                </div>
              </div>

              <div className={ui.tableWrap}>
                <table className={ui.table}>
                  <thead>
                    <tr>
                      <th>Member</th>
                      <th>Contact</th>
                      <th>Status</th>
                      <th>Savings Balance</th>
                      <th style={{ textAlign: 'right' }}>{can('members:manage') ? 'Actions' : 'View'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMembers.length > 0 ? (
                      filteredMembers.map((m) => {
                        const balance = m.accounts?.reduce((sum: number, a: any) => sum + parseFloat(a.cached_balance || '0'), 0) || 0;
                        const isPending = m.status === 'pending' || m.status === 'pending_approval' || !m.status;
                        const isActive = m.status === 'active';
                        const tone = isActive ? 'success' : isPending ? 'info' : 'danger';

                        return (
                          <tr key={m.id}>
                            <td>
                              <div className={ui.personCell}>
                                <span className={ui.avatar}>{m.first_name?.charAt(0) || 'M'}</span>
                                <div>
                                  <div className={ui.personName}>{m.first_name} {m.last_name}</div>
                                  <div className={ui.personMeta}>ID: {m.id.substring(0, 8)}</div>
                                </div>
                              </div>
                            </td>
                            <td>
                              <div className={ui.cellStrong}>{m.phone || 'No phone'}</div>
                              <div className={ui.personMeta}>{m.email || 'No email'}</div>
                            </td>
                            <td>
                              <AdminBadge tone={tone} dot>
                                {isActive ? 'Active' : isPending ? 'Pending Approval' : 'Suspended'}
                              </AdminBadge>
                            </td>
                            <td>
                              <div className={ui.cellStrong}>{UGX(balance)}</div>
                              <div className={ui.personMeta}>
                                {m.accounts?.length || 0} Account{m.accounts?.length !== 1 ? 's' : ''}
                              </div>
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <div className={ui.formActions} style={{ justifyContent: 'flex-end' }}>
                                <AdminButton
                                  variant="secondary"
                                  size="small"
                                  onClick={() => setSelectedMemberModal(m)}
                                  title="View Member Dossier"
                                >
                                  Dossier
                                </AdminButton>
                                {isActive && can('members:manage') && (
                                  <AdminButton
                                    variant="danger"
                                    size="small"
                                    onClick={() => handleMemberAction(m.id, 'suspend')}
                                    disabled={processingMemberId === m.id}
                                  >
                                    Suspend
                                  </AdminButton>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    ) : (
                      <tr>
                        <td colSpan={5} style={{ padding: 42, textAlign: 'center', color: '#98a3b5' }}>
                          No members found matching your filter criteria.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {/* ───────────────────────────────────────────────────────────
            TAB 4: PENDING LOAN UNDERWRITING
        ─────────────────────────────────────────────────────────── */}
        {activeTab === 'loans' && (
          <div className={ui.page}>
            <AdminPageHeader
              eyebrow="Credit operations"
              title="Loan applications"
              description="Review applications first. Approved loans are disbursed in a separate step, preserving maker-checker separation."
            >
              <div className={ui.statCard}>
                <span className={ui.statIcon}><CreditCard size={19} strokeWidth={1.8} /></span>
                <div className={ui.statCopy}>
                  <span className={ui.statLabel}>Action queue</span>
                  <strong className={ui.statValue}>{pendingLoans.length + allLoans.filter((l: any) => l.status === 'approved').length}</strong>
                  <span className={ui.statHint}>{pendingLoans.length} pending · {allLoans.filter((l: any) => l.status === 'approved').length} approved</span>
                </div>
              </div>
            </AdminPageHeader>

            {(pendingLoans.length > 0 || allLoans.some((l: any) => l.status === 'approved')) ? (
              <div className={ui.grid} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))' }}>
                {[...pendingLoans, ...allLoans.filter((l: any) => l.status === 'approved')].map((loan) => (
                  <section key={loan.id} className={ui.panel} style={{ display: 'flex', flexDirection: 'column' }}>
                    <div className={ui.panelBody} style={{ display: 'flex', flex: 1, flexDirection: 'column', gap: 15 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                        <div>
                          <h3 className={ui.sectionTitle} style={{ fontSize: 15 }}>
                            {loan.members?.first_name} {loan.members?.last_name}
                          </h3>
                          <div className={ui.personMeta} style={{ marginTop: 4 }}>Phone: {loan.members?.phone || 'N/A'}</div>
                        </div>
                        <AdminBadge tone={loan.status === 'approved' ? 'success' : 'info'}>
                          {loan.status === 'approved' ? 'Approved · not disbursed' : 'Pending review'}
                        </AdminBadge>
                      </div>

                      <div className={ui.detailGrid} style={{ display: 'block' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}>
                          <span className={ui.detailLabel} style={{ marginBottom: 0 }}>Requested Principal</span>
                          <strong style={{ color: '#172338', fontSize: 18, fontWeight: 760, letterSpacing: '-0.03em' }}>
                            {UGX(loan.principal)}
                          </strong>
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, color: '#748197', fontSize: 11, marginTop: 10 }}>
                          <span>Duration: {loan.term_months != null && Number(loan.term_months) > 0 ? `${loan.term_months} months` : 'Not set'}</span>
                          <span>Interest: {loan.interest_rate != null ? `${loan.interest_rate}%` : 'Not set'}</span>
                        </div>
                      </div>

                      {(loan.term_months == null || Number(loan.term_months) <= 0) && (
                        <p role="alert" className={`${ui.notice} ${ui.noticeDanger}`} style={{ margin: 0 }}>
                          This application has no repayment term. It cannot be disbursed until its terms are reviewed and corrected through an authorized process. Changing the product does not change this application.
                        </p>
                      )}

                      <div style={{ marginTop: 'auto' }}>
                        {loan.status === 'pending' ? (
                          can('loans:review') ? (
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 9, paddingTop: 14, borderTop: '1px solid #edf0f5' }}>
                              <AdminButton type="button" variant="danger" onClick={() => handleLoanAction(loan.id, 'rejected', loan.member_id, parseFloat(loan.principal))} disabled={processingLoanId === loan.id}>Decline</AdminButton>
                              <AdminButton type="button" variant="success" onClick={() => handleLoanAction(loan.id, 'approved', loan.member_id, parseFloat(loan.principal))} disabled={processingLoanId === loan.id || loan.term_months == null || Number(loan.term_months) <= 0}>{processingLoanId === loan.id ? 'Processing…' : 'Approve'}</AdminButton>
                            </div>
                          ) : (
                            <p style={{ margin: 0, paddingTop: 14, borderTop: '1px solid #edf0f5', color: '#748197', fontSize: 11 }}>
                              Awaiting review by a loan officer.
                            </p>
                          )
                        ) : can('loans:disburse') ? (
                          confirmDisburseId === loan.id ? (
                            <div role="group" aria-label="Confirm loan disbursement" className={ui.notice} style={{ color: '#202d42', background: '#f8fafd', borderColor: '#e5eaf2' }}>
                              <div className={ui.section} style={{ gap: 10 }}>
                                <p style={{ margin: 0, fontSize: 12, lineHeight: 1.55 }}>Credit {UGX(loan.principal)} to this member’s account? This moves money.</p>
                                <div className={ui.formActions}>
                                  <AdminButton type="button" variant="success" size="small" disabled={processingLoanId === loan.id} onClick={() => handleLoanAction(loan.id, 'disbursed', loan.member_id, parseFloat(loan.principal))}>{processingLoanId === loan.id ? 'Disbursing…' : 'Confirm disbursement'}</AdminButton>
                                  <AdminButton type="button" variant="secondary" size="small" disabled={processingLoanId === loan.id} onClick={() => setConfirmDisburseId(null)}>Cancel</AdminButton>
                                </div>
                              </div>
                            </div>
                          ) : (
                            <AdminButton type="button" variant="success" disabled={processingLoanId === loan.id || loan.term_months == null || Number(loan.term_months) <= 0} onClick={() => setConfirmDisburseId(loan.id)} style={{ width: '100%' }}>Disburse to member account</AdminButton>
                          )
                        ) : (
                          <p style={{ margin: 0, paddingTop: 14, borderTop: '1px solid #edf0f5', color: '#748197', fontSize: 11 }}>
                            Approved · awaiting cashier disbursement.
                          </p>
                        )}
                      </div>
                    </div>
                  </section>
                ))}
              </div>
            ) : (
              <section className={ui.panel}>
                <div className={ui.emptyState}>
                  <div className={ui.emptyIcon}><CheckCircle2 size={25} /></div>
                  <h3>No loans awaiting action</h3>
                  <p>There are no applications to review or approved loans awaiting disbursement.</p>
                </div>
              </section>
            )}
          </div>
        )}

        {/* ───────────────────────────────────────────────────────────
            TAB 5: SMS BROADCAST & COMMUNICATION
        ─────────────────────────────────────────────────────────── */}
        {/* ─────────────────────────────────────────────────────────────
            TAB: SACCO BOOKS — dedicated full-page document downloads
        ───────────────────────────────────────────────────────────── */}
        {activeTab === 'books' && (
          <div className={ui.page}>
            <AdminPageHeader
              eyebrow="Records & Compliance"
              title="SACCO Books"
              description="Full exports of this SACCO's records as CSV for Excel or Google Sheets — ledgers, deposits, members, loans, savings and the SMS log."
            >
              <div className={ui.statCard}>
                <span className={ui.statIcon}><FileSpreadsheet size={19} strokeWidth={1.8} /></span>
                <div className={ui.statCopy}>
                  <span className={ui.statLabel}>Available books</span>
                  <strong className={ui.statValue}>{BOOK_REPORTS.length}</strong>
                  <span className={ui.statHint}>Audit-logged CSV exports</span>
                </div>
              </div>
            </AdminPageHeader>

            <div className={ui.grid}>
              {BOOK_REPORTS.map(({ key, label, description, Icon }) => (
                <section key={key} className={ui.recordCard}>
                  <div className={ui.recordCardTop}>
                    <span className={ui.iconTile} style={{ width: 40, height: 40 }}>
                      <Icon size={19} strokeWidth={1.8} />
                    </span>
                    <h3>{label}</h3>
                  </div>
                  <p style={{ flex: 1 }}>{description}</p>
                  <AdminButton
                    type="button"
                    onClick={() => downloadReport(key)}
                    disabled={exportingReport !== null}
                    style={{ width: '100%' }}
                  >
                    {exportingReport === key
                      ? <Loader2 size={14} style={{ animation: 'kunitySmsSpin 1s linear infinite' }} />
                      : <Download size={14} />}
                    {exportingReport === key ? 'Preparing…' : 'Download CSV'}
                  </AdminButton>
                </section>
              ))}
            </div>

            <p className={ui.help} style={{ textAlign: 'center', margin: 0 }}>
              CSV opens directly in Excel and Google Sheets · every download is audit-logged
            </p>
          </div>
        )}

        {activeTab === 'sms' && (
          <AdminSmsWorkspace
            saccoName={saccoName}
            membersCount={members.length}
            smsBalance={smsBalance}
            smsLowBalance={smsLowBalance}
            smsRate={smsRate}
            smsHistory={smsHistory}
            smsRecipientType={smsRecipientType}
            onRecipientTypeChange={setSmsRecipientType}
            singleRecipientPhone={singleRecipientPhone}
            onSingleRecipientPhoneChange={setSingleRecipientPhone}
            customPhoneList={customPhoneList}
            onCustomPhoneListChange={setCustomPhoneList}
            smsMessageText={smsMessageText}
            onSmsMessageTextChange={setSmsMessageText}
            isSendingSms={isSendingSms}
            onSendBroadcast={handleSendBroadcast}
            onBuyAmount={openBuySheet}
          />
        )}

        {/* ───────────────────────────────────────────────────────────
            TAB 6: TENANT CONFIGURATION & MEMBER JOIN
        ─────────────────────────────────────────────────────────── */}
        {activeTab === 'tenant' && (
          <div className={ui.page}>
            <AdminPageHeader
              eyebrow="Workspace administration"
              title={
                settingsSection
                  ? SETTINGS_TABS.find((t) => t.key === settingsSection)?.label || 'Settings'
                  : can('settings:manage')
                    ? 'Tenant Isolation & Cooperative Settings'
                    : 'Account & Team Settings'
              }
              description={
                settingsSection
                  ? settingsSection === 'sacco'
                    ? 'Who this SACCO is, the link members join with, and the NaJiki credential its money movements use.'
                    : settingsSection === 'money'
                      ? 'What members may withdraw, and the ceilings that apply per transaction and per day.'
                      : settingsSection === 'lending'
                        ? 'The loan application form members fill in, and the savings products behind it.'
                        : settingsSection === 'people'
                          ? 'Staff accounts for this SACCO and exactly what each person is allowed to do.'
                          : 'Your own sign-in details and password.'
                  : can('settings:manage')
                    ? 'Account security, staff roles, product configuration, withdrawal controls, and the member join link.'
                    : 'Manage your sign-in credentials and review your staff access.'
              }
            >
              <div className={ui.statCard}>
                <span className={ui.statIcon}><Shield size={19} strokeWidth={1.8} /></span>
                <div className={ui.statCopy}>
                  <span className={ui.statLabel}>Active tenant</span>
                  <strong className={ui.statValue} style={{ fontSize: 15, letterSpacing: '-0.02em', overflowWrap: 'anywhere' }}>{saccoName}</strong>
                  <span className={ui.statHint}>{tenantCode}</span>
                </div>
              </div>
            </AdminPageHeader>

            {/* Section navigation. Hidden on the legacy all-in-one route so that
                path keeps behaving exactly as it did. */}
            {settingsSection && <SettingsTabs current={settingsSection} />}

            <div className={ui.stack}>
              {/* show() renders a panel only when its group is active. With no
                  settingsSection every group is active, which is the old page. */}
              {show('security') && (
                <AccountSecuritySettings
                  email={adminProfile?.email || sessionUser?.email || ''}
                  onToast={setToastMessage}
                />
              )}

              {show('people') && can('staff:manage') && (
                <StaffSettings
                  orgId={orgId}
                  currentUserId={adminProfile?.id || sessionUser?.id || ''}
                  onToast={setToastMessage}
                />
              )}

              {show('lending') && can('settings:manage') && (
                <ProductsSettings orgId={orgId} onToast={setToastMessage} />
              )}

              {show('lending') && can('settings:manage') && (
                <LoanFormSettings orgId={orgId} onToast={setToastMessage} />
              )}

              {show('money') && can('settings:manage') && (
                <WithdrawalSettings orgId={orgId} onToast={setToastMessage} />
              )}

              {show('sacco') && can('settings:manage') && (<>
                <NajikiCredentialSettings onToast={setToastMessage} />

                <AdminPanel
                  eyebrow="Membership growth"
                  title="Member Join Link"
                  description="Send this link to members. Anyone who signs up with it joins your SACCO and waits for your approval. Regenerating it stops the old link from working. Members already registered are not affected."
                  icon={ExternalLink}
                >
                  <div className={ui.section}>
                    <div className={ui.toolbar}>
                      <code className={ui.linkValue}>
                        {joinLink || (joinCodeBusy ? 'Loading…' : 'Not available')}
                      </code>
                      <AdminButton onClick={copyJoinLink} disabled={!joinLink || joinCodeBusy}>
                        Copy link
                      </AdminButton>
                      <AdminButton type="button" variant="secondary" onClick={() => setConfirmJoinRotation(true)} disabled={!joinLink || joinCodeBusy || confirmJoinRotation}>
                        Regenerate
                      </AdminButton>
                    </div>
                    {confirmJoinRotation && (
                      <div role="group" aria-labelledby="rotate-join-link-title" className={ui.notice}>
                        <div className={ui.section} style={{ gap: 9 }}>
                          <strong id="rotate-join-link-title" style={{ color: '#202d42', fontSize: 12 }}>Create a new join link?</strong>
                          <p style={{ margin: 0 }}>The current link will stop working immediately. Members already registered won’t be affected.</p>
                          <div className={ui.formActions}>
                            <AdminButton type="button" size="small" disabled={joinCodeBusy} onClick={() => { setConfirmJoinRotation(false); void loadJoinCode('regenerate'); }}>Yes, create new link</AdminButton>
                            <AdminButton type="button" size="small" variant="secondary" onClick={() => setConfirmJoinRotation(false)}>Keep current link</AdminButton>
                          </div>
                        </div>
                      </div>
                    )}
                    {joinCode && <span className={ui.help}>Join code: {joinCode}</span>}
                  </div>
                </AdminPanel>

                <AdminPanel
                  eyebrow="Tenant isolation"
                  title="Cooperative identifiers"
                  description="These read-only identifiers scope this workspace and its database records."
                  icon={Building2}
                >
                  <div className={ui.detailGrid}>
                    <div className={ui.detailItem}>
                      <span className={ui.detailLabel}>Tenant Name</span>
                      <div className={ui.detailValue} style={{ fontSize: 14 }}>{saccoName}</div>
                      <span className={ui.help}>Organization ID: {orgId}</span>
                    </div>
                    <div className={ui.detailItem}>
                      <span className={ui.detailLabel}>Tenant Code</span>
                      <div className={ui.detailValue} style={{ fontSize: 14 }}>{tenantCode}</div>
                      <span className={ui.help}>Scoped database prefix</span>
                    </div>
                    <div className={ui.detailItem}>
                      <span className={ui.detailLabel}>Currency Standard</span>
                      <div className={ui.detailValue} style={{ fontSize: 14 }}>UGX (Ugandan Shillings)</div>
                      <span className={ui.help} style={{ color: '#12a779' }}>Mobile money integrated</span>
                    </div>
                  </div>
                </AdminPanel>
              </>)}
            </div>
          </div>
        )}

      {/* ─────────────────────────────────────────────────────────────
          MODAL: MEMBER FULL DOSSIER
      ───────────────────────────────────────────────────────────── */}
      {selectedMemberModal && (
        <div className={ui.modalScrim}>
          <div className={ui.modal} role="dialog" aria-modal="true" aria-labelledby="member-dossier-title">
            <div className={ui.modalHeader}>
              <div>
                <div className={ui.eyebrow}>
                  <span className={ui.eyebrowDot} aria-hidden="true" />
                  Member Compliance Dossier
                </div>
                <h3 id="member-dossier-title">{selectedMemberModal.first_name} {selectedMemberModal.last_name}</h3>
              </div>
              <AdminButton variant="secondary" size="small" onClick={() => setSelectedMemberModal(null)} aria-label="Close member dossier">
                Close
              </AdminButton>
            </div>

            <div className={ui.modalBody}>
              <div className={ui.detailGrid}>
                <div className={ui.detailItem}>
                  <span className={ui.detailLabel}>Phone</span>
                  <div className={ui.detailValue}>{selectedMemberModal.phone || 'N/A'}</div>
                </div>
                <div className={ui.detailItem}>
                  <span className={ui.detailLabel}>Email</span>
                  <div className={ui.detailValue}>{selectedMemberModal.email || 'N/A'}</div>
                </div>
                <div className={ui.detailItem}>
                  <span className={ui.detailLabel}>National ID (NIN)</span>
                  <div className={ui.detailValue}>{selectedMemberModal.national_id || 'Not specified'}</div>
                </div>
                <div className={ui.detailItem}>
                  <span className={ui.detailLabel}>Date of Birth</span>
                  <div className={ui.detailValue}>{selectedMemberModal.date_of_birth || 'N/A'}</div>
                </div>
              </div>

              <div className={ui.detailGrid} style={{ display: 'block' }}>
                <span className={ui.detailLabel}>Next of Kin</span>
                <div className={ui.detailValue}>
                  {selectedMemberModal.next_of_kin_name || 'None'} {selectedMemberModal.next_of_kin_phone ? `(${selectedMemberModal.next_of_kin_phone})` : ''}
                </div>
              </div>

              <div className={ui.detailGrid} style={{ display: 'block' }}>
                <span className={ui.detailLabel}>Current Status</span>
                <div style={{ marginTop: 6 }}>
                  <AdminBadge tone={selectedMemberModal.status === 'active' ? 'success' : 'info'} dot>
                    {selectedMemberModal.status || 'Pending'}
                  </AdminBadge>
                </div>
              </div>

              <div className={ui.modalActions} style={{ marginTop: 2 }}>
                {selectedMemberModal.status === 'active' && can('members:manage') && (
                  <AdminButton
                    variant="danger"
                    onClick={() => handleMemberAction(selectedMemberModal.id, 'suspend')}
                    disabled={processingMemberId === selectedMemberModal.id}
                  >
                    Suspend Member
                  </AdminButton>
                )}
                <AdminButton variant="secondary" onClick={() => setSelectedMemberModal(null)}>
                  Close Dossier
                </AdminButton>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ─────────────────────────────────────────────────────────────
          SHEET: MOBILE MONEY SMS CHECKOUT
          Pixel-for-pixel copy of the member portal's deposit sheet
          (app/member/page.tsx, activeModal === 'deposit'): same cream
          surface, 36px top radius, tile + serif heading, phone field,
          2×2 amount grid, CONFIRM & PAY, CANCEL and info line.
          Only the labels and the bundle content differ.
      ───────────────────────────────────────────────────────────── */}
      {showBuyModal && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'rgba(0,0,0,0.5)', zIndex: 100,
          display: 'flex', alignItems: 'flex-end', justifyContent: 'center'
        }}>
          <div style={{
            background: '#F3E8D5', width: '100%', maxWidth: 400,
            borderTopLeftRadius: 36, borderTopRightRadius: 36,
            padding: '36px 28px 24px', animation: 'kunitySmsSheetUp 0.3s ease-out',
            display: 'flex', flexDirection: 'column', maxHeight: '90dvh', overflowY: 'auto',
            boxShadow: '0 -10px 40px rgba(0,0,0,0.2)'
          }}>
            <div style={{ textAlign: 'center', marginBottom: 28, position: 'relative' }}>
              <button onClick={closeBuySheet} aria-label="Close" style={{ position: 'absolute', top: -16, right: -4, background: 'none', border: 'none', color: '#978673', fontSize: 24, cursor: 'pointer' }}>&times;</button>
              <div style={{
                width: 52, height: 42, background: '#EAE0CC', borderRadius: 12, margin: '0 auto 16px',
                display: 'flex', alignItems: 'center', justifyContent: 'center'
              }}>
                <CreditCard size={22} color="#A76C47" />
              </div>
              <h3 style={{ fontSize: 22, fontWeight: 700, color: '#3A271C', margin: '0 0 6px 0', fontFamily: 'serif' }}>
                Buy SMS Credits
              </h3>
              <p style={{ fontSize: 13, color: '#887563', margin: 0 }}>
                Add SMS credits via Mobile Money
              </p>
            </div>

            <form
              onSubmit={(e) => { e.preventDefault(); handleBuySms(); }}
              style={{ display: 'flex', flexDirection: 'column', gap: 20 }}
            >
              {buyError && <InlineNotice message={buyError} onDismiss={() => setBuyError('')} />}
              <div>
                <label style={{ fontSize: 11, fontWeight: 800, color: '#A5927D', letterSpacing: '0.05em', marginBottom: 8, display: 'block', textTransform: 'uppercase' }}>
                  Mobile Money Number
                </label>
                <div style={{
                  display: 'flex', alignItems: 'center', background: '#FCFAEE', borderRadius: 14,
                  padding: '0 16px', height: 54, border: '1px solid #EAE0CC'
                }}>
                  <Phone size={18} color="#A5927D" />
                  <input
                    type="tel"
                    required
                    value={momoNumber}
                    onChange={e => setMomoNumber(e.target.value)}
                    placeholder="07..."
                    disabled={isProcessingBuy}
                    style={{
                      background: 'transparent', border: 'none', outline: 'none',
                      width: '100%', padding: '0 12px', fontSize: 16, color: '#3A271C', fontWeight: 600
                    }}
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="buy-sms-amount"
                  style={{ fontSize: 11, fontWeight: 800, color: '#A5927D', letterSpacing: '0.05em', marginBottom: 8, display: 'block', textTransform: 'uppercase' }}
                >
                  Amount (UGX)
                </label>
                <div style={{
                  display: 'flex', alignItems: 'center', background: '#FCFAEE', borderRadius: 14,
                  padding: '0 16px', height: 54, border: '1px solid #EAE0CC'
                }}>
                  <input
                    id="buy-sms-amount"
                    type="number"
                    inputMode="numeric"
                    min={buyBounds?.min}
                    max={buyBounds?.max}
                    step={1}
                    required
                    value={buyAmount}
                    onChange={e => setBuyAmount(e.target.value)}
                    disabled={isProcessingBuy}
                    aria-describedby="buy-sms-total"
                    style={{
                      background: 'transparent', border: 'none', outline: 'none',
                      width: '100%', padding: '4px 0', fontSize: 16, color: '#3A271C', fontWeight: 700
                    }}
                  />
                </div>
                <p id="buy-sms-total" style={{ margin: '8px 2px 0', fontSize: 12, fontWeight: 700, color: '#887563' }}>
                  {UGX(smsRate)} per SMS
                  {quotedBuyCredits !== null ? ` · You get ${quotedBuyCredits.toLocaleString('en-UG')} SMS` : ''}
                  {quotedBuyCharge !== null && quotedBuyCharge !== parsedBuyAmount
                    ? ` · Charged ${UGX(quotedBuyCharge)}`
                    : ''}
                </p>
              </div>

              <div style={{ marginTop: 8 }}>
                <button disabled={isProcessingBuy} type="submit" style={{
                  width: '100%', height: 56, borderRadius: 16, background: '#2B1A11', color: '#FCFAEE',
                  fontSize: 14, fontWeight: 800, border: 'none', cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                  letterSpacing: '0.05em', opacity: isProcessingBuy ? 0.7 : 1,
                  boxShadow: '0 8px 16px rgba(43,26,17,0.2)'
                }}>
                  {isProcessingBuy ? 'PROCESSING...' : 'CONFIRM & PAY'} <CheckCircle2 size={16} />
                </button>
                <button type="button" onClick={closeBuySheet} style={{
                  width: '100%', padding: '16px 0', background: 'none', border: 'none',
                  fontSize: 12, fontWeight: 800, color: '#A5927D', cursor: 'pointer',
                  letterSpacing: '0.05em', marginTop: 4
                }}>
                  CANCEL
                </button>
              </div>

              <div style={{ textAlign: 'center', fontSize: 11, color: '#A5927D', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
                <span style={{ width: 14, height: 14, borderRadius: '50%', border: '1px solid #A5927D', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 9 }}>i</span>
                You will receive a PIN prompt on your phone.
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ─────────────────────────────────────────────────────────────
          OVERLAY: IMMERSIVE MOBILE MONEY PIN PROMPT
          Same pending → success → failed journey as the member portal.
      ───────────────────────────────────────────────────────────── */}
      <TopupOverlay
        topupPrompt={topupPrompt}
        setTopupPrompt={setTopupPrompt}
        onRefreshData={fetchAdminData}
        onRetryWithPhone={(ugxAmount, phone) => {
          setMomoNumber(phone);
          openBuySheet(ugxAmount);
        }}
      />

      <style>{`
        @keyframes kunitySmsSheetUp {
          from { transform: translateY(100%); }
          to { transform: translateY(0); }
        }
        @keyframes kunitySmsSpin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
        @keyframes kunitySmsPulse {
          0% { transform: scale(0.9); opacity: 0.8; }
          50% { transform: scale(1.2); opacity: 0.2; }
          100% { transform: scale(0.9); opacity: 0.8; }
        }
      `}</style>

        </main>
      </div>
    </div>
  );
}
