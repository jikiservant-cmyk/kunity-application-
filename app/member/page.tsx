'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { supabase } from '@/lib/supabase';
import InlineNotice from '@/components/InlineNotice';
import { isLocalUgandanMsisdn, LOCAL_MSISDN_ERROR } from '@/lib/validators';
import { csrfFetch } from '@/lib/client-csrf';
import { 
  Home, PiggyBank, CreditCard, Clock, User,
  Eye, EyeOff, Bell, ChevronRight,
  ArrowUpRight, ArrowDownRight,
  Plus, Send, Download, Upload, Shield, Phone, TrendingUp, CheckCircle, LogOut,
  Loader2, PieChart as PieChartIcon, AlertCircle
} from 'lucide-react';
import { BarChart, Bar as RechartsBar, XAxis, Tooltip, ResponsiveContainer, Cell } from 'recharts';

/* ── Design Tokens ────────────────────────────── */
const T = {
  cDeep:   "#7C2D12",
  cRich:   "#B45309",
  cMid:    "#F97316",
  gold:    "#D97706",
  goldLt:  "#FDE047",
  blue:    "#818CF8",
  sky:     "#A5B4FC",
  green:   "#3D9970",
  greenLt: "#86EFAC",
  red:     "#F43F5E",
  purple:  "#7C3AED",
  amber:   "#F59E0B",
  bg:      "#FEF6EE",
  card:    "#FFFFFF",
  text:    "#1C1917",
  med:     "#57534E",
  sub:     "#78716C",
  ghost:   "#A8A29E",
  border:  "#F0E8DF",
  navBg:   "#7C2D12",
  navAct:  "#F97316",
};

// Shared styles for the per-SACCO loan form fields, so the block below stays
// readable. Declared once rather than repeated on every input.
const LOAN_FIELD_LABEL: React.CSSProperties = {
  fontSize: 11, fontWeight: 800, color: '#A5927D', letterSpacing: '0.05em',
  marginBottom: 6, display: 'block', textTransform: 'uppercase',
};
const LOAN_FIELD_INPUT: React.CSSProperties = {
  width: '100%', padding: '12px 14px', borderRadius: 12, border: `1px solid ${T.border}`,
  fontSize: 14, background: '#FCFAEE', color: '#3A271C', outline: 'none',
};

// A dashboard query that never resolves used to leave the page on its spinner
// forever. Bound the whole load so the member always gets an actionable screen.
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}

/**
 * Turn a failed payment-intent response into something a member can act on.
 *
 * The provider's own words ("NaJiki Error (503): Service temporarily
 * unavailable") mean nothing to a payer, and a hosting layer can answer with an
 * HTML page, which used to surface as "Unexpected token '<'". Read the body
 * defensively and never show raw upstream text.
 */
async function paymentFailureMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  if (text) {
    try {
      const body = JSON.parse(text);
      const message = typeof body?.error === 'string' ? body.error.trim() : '';
      if (message) return message;
    } catch {
      // Not JSON (an HTML error page from a proxy, for instance) — fall through.
    }
  }
  if (res.status === 429) {
    return 'Too many payment attempts. Please wait a minute and try again — no money was taken.';
  }
  // A 502 is ambiguous by definition: it is what the gateway returns when the
  // outcome is not proven. Telling the member "please try again shortly" here
  // could invite a second charge, so this fallback stays cautious. When the
  // server knows the request was never sent it returns a full JSON body with a
  // definite message, and the branch above uses it instead.
  if (res.status === 502) {
    return 'We could not confirm whether your payment request started. Please check your mobile money before trying again, then contact your SACCO.';
  }
  if (res.status === 503 || res.status >= 500) {
    return 'The payment service is temporarily unavailable. No money has been taken from your phone — please try again shortly.';
  }
  return 'We could not start that payment. No money was taken from your phone — please try again.';
}

const UGX  = (n: number | string) => `UGX ${Number(n).toLocaleString("en-UG")}`;
const UGXM = (n: number | string) => {
  const num = Number(n);
  return num >= 1_000_000
    ? `UGX ${(num / 1_000_000).toFixed(2)}M`
    : `UGX ${(num / 1_000).toFixed(0)}K`;
};

function Card({ children, style={} }: any) {
  return (
    <div style={{
      background:T.card, borderRadius:22,
      padding:"18px",
      boxShadow:"0 4px 28px rgba(5,7,26,0.08), 0 1px 6px rgba(5,7,26,0.04)",
      ...style,
    }}>{children}</div>
  );
}

function Bar({ pct, gradient }: any) {
  return (
    <div style={{ height:8, borderRadius:99, background:"#EAEEFC", overflow:"hidden" }}>
      <div style={{
        height:"100%", width:`${Math.min(pct,100)}%`, borderRadius:99,
        background:gradient,
        transition:"width 0.7s cubic-bezier(0.4,0,0.2,1)",
      }} />
    </div>
  );
}

const iconMeta = (cat: string, type: string) => {
  if (type==="cr") {
    if (cat==="earn")    return { bg:"#FEF3C7", color:T.amber  };
    if (cat==="loan_disbursement") return { bg:"#EEF2FF", color:T.blue   };
    return                      { bg:"#D1FAE5", color:T.green  };
  }
  if (cat==="repayment_principal")      return { bg:"#EEF2FF", color:T.blue   };
  if (cat==="withdrawal")      return { bg:"#FEE2E2", color:T.red    };
  return                        { bg:"#FEE2E2", color:T.red    };
};

function TxnRow({ t, last }: any) {
  const isCr = t.type==="cr";
  const { bg, color } = iconMeta(t.cat, t.type);
  return (
    <div style={{
      display:"flex", alignItems:"center", gap:14,
      padding:"14px 0",
      borderBottom:last ? "none" : `1px solid ${T.border}`,
    }}>
      <div style={{
        width:46, height:46, borderRadius:15, flexShrink:0,
        background:bg,
        display:"flex", alignItems:"center", justifyContent:"center",
      }}>
        {isCr
          ? <ArrowDownRight size={20} color={color} />
          : <ArrowUpRight   size={20} color={color} />}
      </div>
      <div style={{ flex:1, minWidth:0 }}>
        <div style={{ fontWeight:600, fontSize:14, color:T.text, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap", textTransform: 'capitalize' }}>
          {t.label}
        </div>
        <div style={{ fontSize:12, color:T.sub, marginTop:3 }}>{t.date}</div>
      </div>
      <div style={{ fontWeight:700, fontSize:14, color:isCr?T.green:T.text, flexShrink:0, fontVariantNumeric:"tabular-nums" }}>
        {isCr?"+":"−"}{UGX(t.amount)}
      </div>
    </div>
  );
}

export default function MemberDashboard() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState("home");
  const [showBal, setShowBal] = useState(true);
  
  const [profile, setProfile] = useState<any>(null);
  const [member, setMember] = useState<any>(null);
  const [wallet, setWallet] = useState<any>(null);
  const [allAccounts, setAllAccounts] = useState<any[]>([]);
  const [savingProducts, setSavingProducts] = useState<any[]>([]);
  const [transactions, setTransactions] = useState<any[]>([]);
  const [loans, setLoans] = useState<any[]>([]);

  // Action states & Modals
  const [notice, setNotice] = useState<{ text: string; tone: 'error' | 'success' } | null>(null);
  const showError = (text: string) => setNotice({ text, tone: 'error' });
  const noticeView = notice && <InlineNotice message={notice.text} tone={notice.tone} onDismiss={() => setNotice(null)} />;
  const [actionLoading, setActionLoading] = useState(false);
  const [activeModal, setActiveModal] = useState<string | null>(null);
  const [amountInput, setAmountInput] = useState('');
  const [depositMembershipId, setDepositMembershipId] = useState('');
  const [loanProducts, setLoanProducts] = useState<any[]>([]);
  const [selectedLoanProductId, setSelectedLoanProductId] = useState('');
  const [loanProductsError, setLoanProductsError] = useState('');

  // ---- loan application form (per-SACCO fields) ---------------------------
  // `loanForm` is the shape the SACCO's admin saved; when it is null or
  // `minimal`, the sheet renders exactly as it always has (product + amount).
  // The server re-enforces every rule, so these fields are for presentation only.
  const [loanForm, setLoanForm] = useState<{
    minimal: boolean;
    fields: { purpose: boolean; sourceOfRepayment: boolean; guarantors: boolean; guarantorCount: 1 | 2; collateral: boolean; declaration: boolean };
    labels: Record<string, { label: string; hint: string }>;
  } | null>(null);
  const [loanPurpose, setLoanPurpose] = useState('');
  const [loanSource, setLoanSource] = useState('');
  const [loanGuarantors, setLoanGuarantors] = useState([
    { full_name: '', membership_number: '', national_id: '', phone: '' },
    { full_name: '', membership_number: '', national_id: '', phone: '' },
  ]);
  const [loanCollateral, setLoanCollateral] = useState({
    collateral_type: '', description: '', estimated_value: '', owner_name: '', location: '',
  });
  const [loanDeclaration, setLoanDeclaration] = useState(false);

  // Reset the form fields whenever the sheet opens, so a previous application's
  // values can never leak into the next one.
  useEffect(() => {
    if (activeModal !== 'loan') return;
    setLoanPurpose('');
    setLoanSource('');
    setLoanGuarantors([
      { full_name: '', membership_number: '', national_id: '', phone: '' },
      { full_name: '', membership_number: '', national_id: '', phone: '' },
    ]);
    setLoanCollateral({ collateral_type: '', description: '', estimated_value: '', owner_name: '', location: '' });
    setLoanDeclaration(false);
  }, [activeModal]);

  // Loan products are defined by the SACCO admin. Load them when the loan form opens.
  useEffect(() => {
    if (activeModal !== 'loan') return;
    let cancelled = false;
    setLoanProductsError('');
    (async () => {
      try {
        const res = await fetch('/api/member/loan-products');
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) {
          setLoanProducts([]);
          setLoanProductsError(data.error || 'Could not load loan products.');
          return;
        }
        const list = data.loanProducts || [];
        setLoanProducts(list);
        setSelectedLoanProductId(list.length === 1 ? list[0].id : '');
      } catch {
        if (!cancelled) setLoanProductsError('Could not load loan products.');
      }
    })();
    return () => { cancelled = true; };
  }, [activeModal]);

  // Which extra fields this SACCO asks for. Loaded alongside the products.
  //
  // A failure here deliberately leaves loanForm as null, which renders the
  // minimal form rather than blocking the sheet. That is only acceptable because
  // the submit path re-fetches (see performAction): if the policy was missing,
  // a rejection brings the real fields on screen instead of leaving the member
  // stuck with the same form and the same refusal for ever.
  const loadLoanForm = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch('/api/member/loan-form');
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.fields) return false;
      setLoanForm({
        minimal: Boolean(data.minimal),
        fields: data.fields,
        labels: data.labels || {},
      });
      return true;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    if (activeModal !== 'loan') return;
    void loadLoanForm();
  }, [activeModal, loadLoanForm]);
  const [phoneInput, setPhoneInput] = useState('');
  // Withdrawals pay the number registered with the SACCO by default. This is
  // the opt-in for "pay a different number instead".
  const [useCustomPayoutPhone, setUseCustomPayoutPhone] = useState(false);
  const [promptPayment, setPromptPayment] = useState<{
    id: string;
    amount: number;
    phone: string;
    status: 'pending' | 'success' | 'failed';
    type: 'account_activation' | 'deposit';
  } | null>(null);

  // Payment watcher: while the "Confirm on your phone" overlay is up, poll our
  // own status endpoint so the screen reflects the webhook's verdict. The
  // gateway webhook can land within seconds (success OR failure — e.g. the
  // member's mobile-money account had insufficient funds); without this poll
  // the overlay stayed on "waiting" forever even after the payment failed.
  // The endpoint reports 'success' only once our ledger has credited the money
  // (FIN-35), so a gateway-success while the webhook is still in flight comes
  // back as 'processing' and we keep waiting.
  useEffect(() => {
    if (!promptPayment || promptPayment.status !== 'pending') return;
    let cancelled = false;
    let consecutiveErrors = 0;
    const FAILURE_STATUSES = ['failed', 'failure', 'cancelled', 'canceled', 'expired', 'rejected'];
    // Hard cap: if no verdict arrives (lost webhook, member walked away), the
    // overlay must not spin forever. Closing is safe — no failure charges money,
    // and a late success still lands in the wallet.
    const deadline = Date.now() + 5 * 60 * 1000;

    const settle = (status: 'success' | 'failed') => {
      if (cancelled) return;
      cancelled = true;
      clearInterval(timer);
      setPromptPayment((p) => (p && p.status === 'pending' ? { ...p, status } : p));
    };

    const pollOnce = async () => {
      if (cancelled) return;
      if (Date.now() > deadline) {
        settle('failed');
        return;
      }
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          cancelled = true;
          clearInterval(timer);
          router.push('/auth?expired=1');
          return;
        }
        const res = await fetch(`/api/payments/${encodeURIComponent(promptPayment.id)}`, {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        // Our own API refused the poll: stop instead of hammering it. A 403 here
        // means the intent no longer maps to this member — show the failure
        // screen rather than an eternal spinner.
        if (res.status === 403) {
          settle('failed');
          return;
        }
        if (!res.ok) {
          consecutiveErrors++;
          if (consecutiveErrors >= 10) settle('failed');
          return;
        }
        const json = await res.json();
        const s = String(json?.status || '').toLowerCase();
        consecutiveErrors = 0;
        if (s === 'success' || s === 'successful') {
          settle('success');
        } else if (FAILURE_STATUSES.includes(s)) {
          settle('failed');
        }
        // 'pending' / 'processing' / anything unknown: keep waiting.
      } catch {
        consecutiveErrors++;
        if (consecutiveErrors >= 10) settle('failed');
      }
    };

    const timer = setInterval(pollOnce, 3000);
    pollOnce();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // Re-arm only when a NEW payment starts; terminal statuses exit above.
  }, [promptPayment?.id, promptPayment?.status]);

  const renderPinOverlay = () => {
    if (!promptPayment) return null;
    return (
      <div style={{
        position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
        background: 'rgba(28, 25, 23, 0.95)', zIndex: 200,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 24,
        backdropFilter: 'blur(8px)',
        fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif"
      }}>
        <div style={{
          background: '#FFFFFF', width: '100%', maxWidth: 440,
          borderRadius: 28, padding: '36px 24px 28px',
          textAlign: 'center', boxShadow: '0 20px 50px rgba(0,0,0,0.3)',
          display: 'flex', flexDirection: 'column', alignItems: 'center',
          position: 'relative'
        }}>
          {/* Close button if failed or success */}
          {promptPayment.status !== 'pending' && (
            <button 
              onClick={() => setPromptPayment(null)} 
              style={{
                position: 'absolute', top: 20, right: 20,
                background: 'none', border: 'none', color: '#887563',
                fontSize: 24, cursor: 'pointer', padding: 4
              }}
            >
              &times;
            </button>
          )}

          {promptPayment.status === 'pending' && (
            <>
              {/* Pulsing SIM/Phone Illustration */}
              <div style={{ position: 'relative', width: 100, height: 100, marginBottom: 28 }}>
                <div style={{
                  position: 'absolute', top: 0, left: 0, width: '100%', height: '100%',
                  borderRadius: '50%', background: '#F973161A',
                  animation: 'pulseRing 2s infinite ease-in-out'
                }} />
                <div style={{
                  width: 100, height: 100, borderRadius: '50%',
                  background: '#F973161F', display: 'flex',
                  alignItems: 'center', justifyContent: 'center',
                  border: '2px solid #F97316'
                }}>
                  <Phone size={44} color="#F97316" />
                </div>
              </div>

              <h3 style={{ fontSize: 24, fontWeight: 800, color: '#1C1917', margin: '0 0 12px 0' }}>
                Confirm on Your Phone
              </h3>
              
              <p style={{ fontSize: 15, color: '#57534E', lineHeight: 1.6, margin: '0 0 24px' }}>
                A secure push notification has been sent to your mobile phone at <strong style={{ color: '#1C1917' }}>{promptPayment.phone}</strong>.
                <br />
                Please unlock your phone and enter your <strong style={{ color: '#F97316' }}>Mobile Money PIN</strong> to authorize the payment of <strong style={{ color: '#1C1917' }}>UGX {promptPayment.amount.toLocaleString()}</strong>.
              </p>

              {/* Animated progress indicators */}
              <div style={{ width: '100%', background: '#FFFBF7', border: '1px dashed #EAE0CC', borderRadius: 16, padding: '16px 20px', marginBottom: 24 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, textAlign: 'left' }}>
                  <div style={{ width: 8, height: 8, borderRadius: '50%', background: '#3D9970' }} />
                  <span style={{ fontSize: 13, fontWeight: 600, color: '#1C1917' }}>Payment request dispatched</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, textAlign: 'left' }}>
                  <Loader2 size={16} style={{ color: '#F97316', animation: 'kunitySpin 1s linear infinite' }} />
                  <span style={{ fontSize: 13, fontWeight: 600, color: '#F97316' }}>Waiting for SIM PIN authentication...</span>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#A5927D', fontSize: 12 }}>
                <span>Do not close this page while processing</span>
              </div>
            </>
          )}

          {promptPayment.status === 'success' && (
            <>
              <div style={{
                width: 90, height: 90, borderRadius: '50%',
                background: '#ECFDF5', display: 'flex',
                alignItems: 'center', justifyContent: 'center',
                border: '3px solid #10B981', marginBottom: 24
              }}>
                <CheckCircle size={52} color="#10B981" />
              </div>

              <h3 style={{ fontSize: 24, fontWeight: 800, color: '#1C1917', margin: '0 0 12px 0' }}>
                Payment Successful!
              </h3>
              
              <p style={{ fontSize: 15, color: '#57534E', lineHeight: 1.6, margin: '0 0 28px' }}>
                Awesome! We received your payment of <strong style={{ color: '#1C1917' }}>UGX {promptPayment.amount.toLocaleString()}</strong> via Mobile Money.
                <br />
                {promptPayment.type === 'account_activation' 
                  ? "Your SaccoOs account and Virtual Account Card are now fully activated!" 
                  : "Your wallet has been topped up successfully!"}
              </p>

              <button 
                onClick={() => {
                  setPromptPayment(null);
                  fetchData();
                }}
                style={{
                  width: '100%', height: 54, borderRadius: 16,
                  background: '#3D9970', color: 'white', fontWeight: 700,
                  border: 'none', cursor: 'pointer', fontSize: 16,
                  boxShadow: '0 6px 20px rgba(16,185,129,0.3)'
                }}
              >
                Go to Wallet Dashboard
              </button>
            </>
          )}

          {promptPayment.status === 'failed' && (
            <>
              <div style={{
                width: 90, height: 90, borderRadius: '50%',
                background: '#FEF2F2', display: 'flex',
                alignItems: 'center', justifyContent: 'center',
                border: '3px solid #EF4444', marginBottom: 24
              }}>
                <div style={{ fontSize: 44, color: '#EF4444', fontWeight: 'bold' }}>&times;</div>
              </div>

              <h3 style={{ fontSize: 24, fontWeight: 800, color: '#1C1917', margin: '0 0 12px 0' }}>
                Transaction Failed
              </h3>
              
              <p style={{ fontSize: 15, color: '#57534E', lineHeight: 1.6, margin: '0 0 28px' }}>
                The mobile money PIN request timed out or was rejected on your phone.
                <br />
                <span style={{ fontSize: 13, color: '#991B1B', marginTop: 8, display: 'block' }}>
                  Reason: Ensure your phone is near you, unlocked, has sufficient Mobile Money balance, and you entered the correct PIN.
                </span>
              </p>

              <div style={{ display: 'flex', gap: 12, width: '100%' }}>
                <button 
                  onClick={() => setPromptPayment(null)}
                  style={{
                    flex: 1, height: 50, borderRadius: 14,
                    background: '#F5F5F4', color: '#57534E', fontWeight: 700,
                    border: 'none', cursor: 'pointer', fontSize: 14
                  }}
                >
                  Close
                </button>
              </div>
            </>
          )}
        </div>
        <style>{`
          @keyframes kunitySpin {
            from { transform: rotate(0deg); }
            to { transform: rotate(360deg); }
          }
          @keyframes pulseRing {
            0% { transform: scale(0.9); opacity: 0.8; }
            50% { transform: scale(1.2); opacity: 0.2; }
            100% { transform: scale(0.9); opacity: 0.8; }
          }
        `}</style>
      </div>
    );
  };

  const loadDashboard = async () => {
    let { data: { session } } = await supabase.auth.getSession();

    // The browser client reads `document.cookie`. A *partitioned* sb-* cookie is
    // stored in a separate jar that document.cookie cannot see, so a member who
    // is genuinely signed in could still land here with no session. Older
    // middleware wrote exactly such a cookie (see lib/supabase-middleware.ts),
    // which is why "sign out and in again" did not help: every sign-in recreated
    // the unreadable copy.
    //
    // Retrieving the session from the server refreshes the cookies through the
    // @supabase/ssr path that the middleware and the route handlers both read, so
    // an already-affected member recovers without an admin touching anything.
    if (!session?.user) {
      try {
        await supabase.auth.refreshSession();
        const retried = await supabase.auth.getSession();
        session = retried.data.session;
      } catch {
        // Fall through to the signed-out state below.
      }
    }

    if (!session?.user) {
      setLoadError('Your session has expired. Please sign in again.');
      // Send them to the login screen rather than leaving the error card up: a
      // dead end with only "Try again" is what made this feel unrecoverable.
      router.replace('/auth');
      return;
    }

    // Skip profiles table for now, just use member data
    setProfile(null);

    const { data: memberData, error: memberError } = await supabase
      .schema('kunity')
      .from('members')
      .select('*, organization:organizations(name)')
      .eq('id', session.user.id)
      .single();

    if (memberError) {
      // A login without a member row is a real state, not a transient failure:
      // tell the member what to do instead of rendering an empty dashboard.
      if (memberError.code === 'PGRST116' || /0 rows/i.test(memberError.message || '')) {
        setMember(null);
        setLoadError('Your member profile was not found for this SACCO. Please contact your SACCO admin or register again.');
        return;
      }
      throw new Error(memberError.message || 'Could not load your member profile.');
    }

    if (!memberData) {
      setMember(null);
      setLoadError('Your member profile was not found for this SACCO. Please contact your SACCO admin or register again.');
      return;
    }

    setMember(memberData);

    if (memberData) {
      const { data: msData } = await supabase.schema('kunity')
        .from('member_savings')
        .select('*, account:accounts(*), savings_product:savings_products(name, interest_rate)')
        .eq('member_id', memberData.id);
        
      let accountsData = msData?.map((ms: any) => ({
        ...ms.account,
        savings_membership_id: ms.id,
        savings_product: ms.savings_product,
        savings_product_id: ms.savings_product_id,
        status: ms.status
      })) || [];
      
      // Check #1: Check if there are any active accounts AND active member_savings
      let isActivated = accountsData.some((a: any) => a.is_active === true && a.status === 'active');
      
      // Check #2: Failsafe - check if there's a successful account_activation payment
      if (!isActivated) {
        const { data: paymentData } = await supabase.schema('kunity')
          .from('payment_requests')
          .select('*')
          .eq('member_id', memberData.id)
          .eq('organization_id', memberData.organization_id)
          .eq('status', 'success')
          .or('payment_type.eq.account_activation,internal_reference.like.PAY-ACT-%')
          .limit(1);
          
        isActivated = paymentData !== null && paymentData.length > 0;
        
        // FIN-34: if a successful activation payment exists, ask the server to
        // reconcile the accounts (service role). The browser can no longer write
        // member_savings / accounts directly.
        if (isActivated) {
          try {
            const { data: { session: s2 } } = await supabase.auth.getSession();
            if (s2) {
              await fetch('/api/member/activation-sync', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${s2.access_token}` }
              });
            }
          } catch (e) {
            console.error('Activation sync failed:', e);
          }

          const { data: msDataReloaded } = await supabase.schema('kunity')
            .from('member_savings')
            .select('*, account:accounts(*), savings_product:savings_products(name, interest_rate)')
            .eq('member_id', memberData.id);

          accountsData = msDataReloaded?.map((ms: any) => ({
            ...ms.account,
            savings_membership_id: ms.id,
            savings_product: ms.savings_product,
            savings_product_id: ms.savings_product_id,
            status: ms.status
          })) || [];
          isActivated = accountsData.some((a: any) => a.is_active === true && a.status === 'active');
        }
      }
      
      // Filter only active accounts for normal operation
      const activeAccounts = accountsData.filter((a: any) => a.is_active === true && a.status === 'active');
      const inactiveAccounts = accountsData.filter((a: any) => a.is_active === false || a.status !== 'active');
      
      // Member accounts are 'liability' (see /api/member/open-account). Prefer a
      // liability account as the wallet, then any active one, then any at all.
      const mainWallet = activeAccounts?.find((a: any) => a.account_category === 'liability') || activeAccounts?.[0] || inactiveAccounts?.[0];
      setWallet(mainWallet);
      setAllAccounts(activeAccounts || []);

      console.log('🔍 Loading saving products for org:', memberData.organization_id);
      let { data: productsData } = await supabase.schema('kunity').from('savings_products').select('*').eq('organization_id', memberData.organization_id);
      console.log('✅ Products loaded:', productsData);

      if (!productsData || productsData.length === 0) {
        console.log('🆕 No saving products found — calling setup');
        try {
          await csrfFetch('/api/member/setup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          });
          const { data: pData } = await supabase.schema('kunity').from('savings_products').select('*').eq('organization_id', memberData.organization_id);
          productsData = pData || [];
        } catch (e) {
          console.error(e);
        }
      }
      
      setSavingProducts(productsData || []);

      const accountIds = accountsData.map((a: any) => a.id);
      if (accountIds.length > 0) {
        const { data: txData } = await supabase.schema('kunity').from('journal_lines').select('*, journal_entries(description, created_at)').in('account_id', accountIds).order('created_at', { ascending: false }).limit(30);
        setTransactions(txData || []);
      }

      const { data: loanData } = await supabase.schema('kunity').from('loans').select('*, loan_installments(paid_principal, paid_interest)').eq('member_id', memberData.id).order('created_at', { ascending: false });
      setLoans(loanData || []);
    }
  };

  const fetchData = async () => {
    try {
      setLoadError(null);
      await withTimeout(loadDashboard(), 30_000, 'Loading your dashboard took too long. Please try again.');
    } catch (error) {
      console.error('Failed to load the member dashboard:', error);
      setLoadError(
        error instanceof Error && error.message.includes('took too long')
          ? error.message
          : 'We could not load your dashboard. Check your connection and try again.'
      );
    } finally {
      setLoading(false);
    }
  };

  // Load the dashboard once on mount. This effect was missing: loading started
  // as true and fetchData was only called after an action, so members stayed on
  // the orange spinner forever.
  useEffect(() => {
    void fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleOpenAccount = async (productId: string, productName: string) => {
    setNotice(null);
    setActionLoading(true);
    try {
      // FIN-33: accounts are created by the server (service role). The browser
      // cannot INSERT into kunity.accounts / member_savings (lockdown revokes it).
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        router.push('/auth?expired=1');
        return;
      }
      const res = await fetch('/api/member/open-account', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ productId, productName })
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Could not open this plan.');
      }

      await fetchData();
      setNotice({ tone: 'success', text: json.alreadyOpen
        ? `You already have a ${productName} account.`
        : `Account created: ${productName}. To activate this plan and unlock your dashboard, please purchase a Virtual Account Card.` });
    } catch (e: any) {
      showError(e.message || 'Something went wrong. Please try again.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleSignOut = async () => {
    await supabase.auth.signOut();
    router.push('/');
  };

  const activeLoan = loans.find(l => l.status === 'active' || l.status === 'approved' || l.status === 'disbursed');
  const loanTotal = activeLoan ? parseFloat(activeLoan.principal) : 0;
  const loanPaid = activeLoan?.loan_installments?.reduce((sum: number, inst: any) => sum + parseFloat(inst.paid_principal || "0"), 0) || 0;

  const performAction = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    if (!amountInput || !wallet || !member) return;
    
    const amount = parseFloat(amountInput);
    if (amount <= 0) return;

    setActionLoading(true);

    if (activeModal === 'deposit') {
      const selectedSavings = allAccounts.find((account: any) => account.savings_membership_id === depositMembershipId);
      if (!selectedSavings) {
        showError('Please choose the savings plan for this deposit.');
        setActionLoading(false);
        return;
      }
      const targetPhone = phoneInput || member?.phone;
      if (!targetPhone) {
        showError("Please provide a phone number");
        setActionLoading(false);
        return;
      }
      if (!isLocalUgandanMsisdn(targetPhone)) {
        showError(LOCAL_MSISDN_ERROR);
        setActionLoading(false);
        return;
      }
      try {
        // SECURITY/FIX: /api/payments/intent requires a Bearer session token.
        // Previously this call omitted the Authorization header and always failed with 401.
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          router.push('/auth?expired=1');
          setActionLoading(false);
          return;
        }
        const res = await fetch('/api/payments/intent', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`
          },
          body: JSON.stringify({
            amount,
            currency: 'UGX',
            memberId: member.id,
            organizationId: member.organization_id,
            phoneNumber: targetPhone,
            paymentTypeCode: 'deposit',
            savingsMembershipId: depositMembershipId
          })
        });
        if (!res.ok) {
          throw new Error(await paymentFailureMessage(res));
        }
        const json = await res.json();
        if (json.success) {
          const intentId = json.intent.id;
          setPromptPayment({
            id: intentId,
            amount,
            phone: targetPhone,
            status: 'pending',
            type: 'deposit'
          });
          setActiveModal(null);
          setAmountInput('');
          setPhoneInput('');
          setDepositMembershipId('');
        } else {
          throw new Error(json.error || 'We could not confirm whether your payment started. Do not retry yet; check your mobile money and contact your SACCO.');
        }
      } catch (e: any) {
        showError(e.message || 'We could not confirm whether your payment started. Do not retry yet; check your mobile money and contact your SACCO.');
      }
    } else if (activeModal === 'withdraw') {
      if (amount > parseFloat(wallet.cached_balance || "0")) {
        showError("Insufficient funds!");
        setActionLoading(false);
        return;
      }
      
      try {
        // Omit payoutPhone entirely unless the member opted in, so the server
        // falls back to the registered number.
        const chosenPhone = useCustomPayoutPhone ? phoneInput.trim() : null;
        if (useCustomPayoutPhone && !isLocalUgandanMsisdn(chosenPhone)) {
          showError("The payout number must be exactly 10 digits starting with 0 (e.g. 0772123456).");
          setActionLoading(false);
          return;
        }
        const res = await csrfFetch('/api/member/transactions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'withdraw', amount, accountId: wallet.id, payoutPhone: chosenPhone })
        });
        if (!res.ok) { const err = await res.json(); throw new Error(err.error); }

        // The wallet is debited first and the money is sent separately, so say
        // which of the two actually happened. Silently closing the sheet let a
        // member believe they had been paid when the payout had never left —
        // the exact confusion behind "wallet deducted but money never arrived".
        const body = await res.json().catch(() => null);
        const payoutState = body?.payout?.status;
        // A payout that was reversed must never be described as sent, even if a
        // stale read reported 'sent': the reversal is the fact that matters.
        const wasReversed = body?.result?.reversed === true;
        if (wasReversed || payoutState === 'failed') {
          // The server reverses the debit on a definite failure, so say so.
          setNotice({
            tone: 'error',
            text: 'That payout could not be sent, so the amount has been returned to your wallet. Please contact your SACCO if it does not appear shortly.'
          });
        } else if (payoutState === 'sent') {
          setNotice({
            tone: 'success',
            text: 'Withdrawal sent. The money is on its way to your Mobile Money — you will get a confirmation SMS.'
          });
        } else {
          setNotice({
            tone: 'success',
            text: 'Withdrawal received and your payout is being processed. You will get a confirmation SMS as soon as the money is sent.'
          });
        }
      } catch(e:any) {
        showError(e.message || 'Something went wrong. Please try again.');
      }
    } else if (activeModal === 'loan') {
      try {
        if (!selectedLoanProductId) {
          showError("Choose a loan product first.");
          setActionLoading(false);
          return;
        }
        // Only send what this SACCO's form asks for. Hidden fields are omitted
        // entirely rather than sent empty, so the payload shape matches the form
        // the member is looking at.
        const payload: Record<string, unknown> = { action: 'loan', amount, productId: selectedLoanProductId };
        if (loanForm?.fields.purpose) payload.purpose = loanPurpose.trim();
        if (loanForm?.fields.sourceOfRepayment) payload.source_of_repayment = loanSource.trim();
        if (loanForm?.fields.guarantors) {
          payload.guarantors = loanGuarantors
            .slice(0, loanForm.fields.guarantorCount)
            .filter((g) => g.full_name.trim() !== '');
        }
        if (loanForm?.fields.collateral) payload.collateral = loanCollateral;
        if (loanForm?.fields.declaration) payload.declaration = loanDeclaration;

        const res = await csrfFetch('/api/member/transactions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          // If we never managed to load this SACCO's form, the refusal is almost
          // certainly about a field the member was never shown. Reload the form
          // so the next attempt can actually satisfy it, rather than repeating
          // the same refusal against a form that cannot express it.
          const suffix = (await loadLoanForm())
            ? ' The form has now been updated — please fill in the fields shown and submit again.'
            : '';
          throw new Error((err.error || 'Something went wrong. Please try again.') + suffix);
        }
      } catch(e:any) {
        showError(e.message || 'Something went wrong. Please try again.');
      }
    } else if (activeModal === 'repay' && activeLoan) {
      if (amount > parseFloat(wallet.cached_balance || "0")) {
        showError("Insufficient wallet balance for loan repayment!");
        setActionLoading(false);
        return;
      }

      if (amount > (loanTotal - loanPaid)) {
        showError("Amount exceeds remaining loan balance!");
        setActionLoading(false);
        return;
      }
      
      try {
        const res = await csrfFetch('/api/member/transactions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'repay', amount, accountId: wallet.id, loanId: activeLoan.id }) });
        if (!res.ok) { const err = await res.json(); throw new Error(err.error); }
      } catch(e:any) {
        showError(e.message || 'Something went wrong. Please try again.');
      }
    }
    setAmountInput('');
    setActiveModal(null);
    await fetchData();
    setActionLoading(false);
  };

  if (loading) {
    return (
      <div className="h-screen flex items-center justify-center" style={{ backgroundColor: T.bg }}>
        <Loader2 className="w-8 h-8" style={{ color: T.cMid, animation: 'kunitySpin 1s linear infinite' }} />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="h-screen flex items-center justify-center" style={{ backgroundColor: T.bg, padding: 24 }}>
        <div style={{
          width: '100%', maxWidth: 420, textAlign: 'center', background: T.card,
          borderRadius: 22, padding: 28,
          boxShadow: '0 4px 28px rgba(5,7,26,0.08), 0 1px 6px rgba(5,7,26,0.04)'
        }}>
          <div style={{
            width: 64, height: 64, borderRadius: '50%', background: '#FEF2F2',
            display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 18px'
          }}>
            <AlertCircle size={30} color={T.red} />
          </div>
          <h1 style={{ fontSize: 20, fontWeight: 800, color: T.text, margin: '0 0 10px' }}>
            Dashboard could not load
          </h1>
          <p style={{ fontSize: 14, color: T.sub, lineHeight: 1.6, margin: '0 0 22px' }}>
            {loadError}
          </p>
          <button
            type="button"
            onClick={() => { setLoading(true); void fetchData(); }}
            style={{
              width: '100%', height: 52, borderRadius: 14, background: T.cMid,
              color: 'white', fontWeight: 800, border: 'none', cursor: 'pointer', fontSize: 15
            }}
          >
            Try again
          </button>
          <button
            type="button"
            onClick={async () => { await supabase.auth.signOut(); router.replace('/auth'); }}
            style={{
              width: '100%', padding: '14px 0 0', background: 'none', border: 'none',
              color: T.sub, fontWeight: 700, fontSize: 13, cursor: 'pointer'
            }}
          >
            Sign out
          </button>
        </div>
      </div>
    );
  }

  if (wallet && (!wallet.is_active || wallet.status !== 'active')) {
    return (
      <>
        <div style={{
          maxWidth:600, margin:"0 auto", height:"100vh", position: 'relative',
          background:T.bg, display:"flex", flexDirection:"column",
          fontFamily:"-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif",
          overflow:"hidden", WebkitFontSmoothing:"antialiased"
        }}>
          <div style={{ flex:1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 24, textAlign: 'center' }}>
            <div style={{ width: 80, height: 80, borderRadius: 20, background: `linear-gradient(135deg, ${T.gold}, ${T.cRich})`, display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 24, boxShadow: `0 12px 32px ${T.cRich}60` }}>
              <CreditCard size={36} color="white" />
            </div>
            <h1 style={{ fontSize: 26, fontWeight: 800, color: T.text, marginBottom: 12 }}>Virtual Account Card</h1>
            <p style={{ fontSize: 15, color: T.sub, marginBottom: 32, lineHeight: 1.5 }}>
              To activate your SaccoOs account and unlock all features, please purchase a virtual account card for <strong>UGX 5,000</strong>.
            </p>
            
            <div style={{ width: '100%', maxWidth: 400, background: '#FFF8F0', padding: 24, borderRadius: 24, border: '1px solid #EAE0CC', textAlign: 'left', marginBottom: 24, boxShadow: '0 4px 12px rgba(0,0,0,0.05)' }}>
              <div style={{ marginBottom: 16 }}>
                <label style={{ fontSize: 11, fontWeight: 800, color: '#A5927D', letterSpacing: '0.05em', marginBottom: 8, display: 'block', textTransform: 'uppercase' }}>
                  Payment Amount (Min 5,000 UGX)
                </label>
                <div style={{
                  display: 'flex', alignItems: 'center', background: '#FCFAEE', borderRadius: 14,
                  padding: '0 16px', height: 54, border: '1px solid #EAE0CC'
                }}>
                  <span style={{ fontWeight: 700, color: '#3A271C', marginRight: 8 }}>UGX</span>
                  <input
                    type="number"
                    value={amountInput || '5000'}
                    onChange={(e) => setAmountInput(e.target.value)}
                    placeholder="5000"
                    style={{
                      border: 'none', background: 'transparent', outline: 'none', 
                      flex: 1, fontSize: 16, fontWeight: 700, color: '#3A271C'
                    }}
                  />
                </div>
              </div>
              
              <div style={{ marginBottom: 24 }}>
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
                    value={phoneInput || member?.phone || profile?.phone || ''}
                    onChange={(e) => setPhoneInput(e.target.value)}
                    placeholder="07..."
                    style={{
                      border: 'none', background: 'transparent', outline: 'none', 
                      flex: 1, fontSize: 16, fontWeight: 700, color: '#3A271C', marginLeft: 12
                    }}
                  />
                </div>
              </div>

              {noticeView}
              <button onClick={async () => {
                setNotice(null);
                setActionLoading(true);
                try {
                  const finalPhone = phoneInput || member?.phone || profile?.phone;
                  const finalAmount = parseFloat(amountInput) || 5000;
                  
                  if (finalAmount < 5000) {
                    showError("Minimum activation fee is UGX 5,000");
                    setActionLoading(false);
                    return;
                  }
                  if (!finalPhone) {
                    showError("Please provide a valid phone number");
                    setActionLoading(false);
                    return;
                  }
                  if (!isLocalUgandanMsisdn(finalPhone)) {
                    showError(LOCAL_MSISDN_ERROR);
                    setActionLoading(false);
                    return;
                  }

                  // SECURITY/FIX: supply the required Bearer session token.
                  const { data: { session } } = await supabase.auth.getSession();
                  if (!session) {
                    router.push('/auth?expired=1');
                    setActionLoading(false);
                    return;
                  }
                  const res = await fetch('/api/payments/intent', {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      'Authorization': `Bearer ${session.access_token}`
                    },
                    body: JSON.stringify({
                      amount: finalAmount,
                      currency: 'UGX',
                      memberId: member.id,
                      organizationId: member.organization_id,
                      phoneNumber: finalPhone,
                      paymentTypeCode: 'account_activation'
                    })
                  });
                  if (!res.ok) {
                    throw new Error(await paymentFailureMessage(res));
                  }
                  const json = await res.json();
                  if (json.success) {
                    const intentId = json.intent.id;
                    setPromptPayment({
                      id: intentId,
                      amount: finalAmount,
                      phone: finalPhone,
                      status: 'pending',
                      type: 'account_activation'
                    });
                    setPhoneInput('');
                    setAmountInput('');
                  } else {
                    throw new Error(json.error || 'We could not start that payment. No money was taken — please try again.');
                  }
                } catch (e: any) {
                  showError(e.message || 'We could not start that payment. No money was taken — please try again.');
                } finally {
                  setActionLoading(false);
                }
              }} disabled={actionLoading} style={{
                width: "100%", padding: "18px", borderRadius: 18, border: "none", cursor: actionLoading ? "not-allowed" : "pointer",
                background: `linear-gradient(135deg, #022C22 0%, ${T.green} 100%)`,
                color: "white", fontWeight: 700, fontSize: 16, display: "flex", alignItems: "center", justifyContent: "center", gap: 10,
                boxShadow: `0 10px 28px ${T.green}50`, letterSpacing: "-0.01em"
              }}>
                {actionLoading ? <Loader2 size={20} style={{ animation: 'kunitySpin 1s linear infinite' }} /> : <><Shield size={20} /> Purchase Card Now</>}
              </button>
            </div>

            
            <button onClick={handleSignOut} style={{ marginTop: 24, fontSize: 14, color: T.sub, background: 'none', border: 'none', cursor: 'pointer', fontWeight: 600 }}>
              Sign Out
            </button>
          </div>
        </div>
        {renderPinOverlay()}
      </>
    );
  }

  // Derived Data
  const memberObj = {
    name: member?.first_name ? `${member.first_name} ${member.last_name || ''}`.trim() : (profile?.full_name || 'Member'),
    id: `SCO-${member?.id?.toString().slice(0, 4) || '0000'}`,
    initials: (member?.first_name ? `${member.first_name} ${member.last_name || ''}` : (profile?.full_name || 'M')).split(' ').map((n: string) => n[0]).join('').substring(0, 2).toUpperCase(),
    phone: member?.phone || profile?.phone || 'N/A',
    since: member?.created_at ? new Date(member.created_at).toLocaleDateString('en-US', { month: 'short', year: 'numeric' }) : 'Unknown',
    branch: 'Main Branch'
  };

  // Virtual account card (debit-card design): the SACCO is the brand, the
  // member is the cardholder, and the member number is the card number.
  const saccoName = (member?.organization?.name || 'Kunity').trim() || 'Kunity';
  const saccoBrandMark = (saccoName[0] || 'K').toUpperCase();
  const memberNumberRaw = String(member?.member_number || member?.id || '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
    .padEnd(8, '0');
  const cardNumber = `**** **** ${memberNumberRaw.slice(0, 4)} ${memberNumberRaw.slice(4, 8)}`;
  const memberSince = member?.created_at
    ? `${String(new Date(member.created_at).getMonth() + 1).padStart(2, '0')}/${String(new Date(member.created_at).getFullYear()).slice(-2)}`
    : '--/--';

  const totalWallet = allAccounts.reduce((sum, acc) => sum + parseFloat(acc.cached_balance || '0'), 0);

  const balances = {
    wallet: totalWallet,
    savings: 0,
    shares: 0,
    loan: loanTotal - loanPaid
  };

  const analyticsData = [
    { name: 'Assets', value: totalWallet, color: T.greenLt },
    { name: 'Loans', value: balances.loan, color: T.red },
  ];

  const parsedTxns = transactions.map(tx => {
    const isDeposit = tx.line_type === 'deposit' || tx.line_type === 'loan_disbursement';
    return {
      id: tx.id,
      type: isDeposit ? 'cr' : 'dr',
      label: tx.journal_entries?.description || tx.line_type.replace('_', ' '),
      sub: isDeposit ? 'Received' : 'Sent',
      amount: parseFloat(tx.debit || "0") || parseFloat(tx.credit || "0"),
      date: new Date(tx.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
      cat: tx.line_type
    };
  });

  return (
    <div style={{
      maxWidth:600, margin:"0 auto", height:"100vh", position: 'relative',
      background:T.bg, display:"flex", flexDirection:"column",
      fontFamily:"-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif",
      overflow:"hidden",
      WebkitFontSmoothing:"antialiased",
      MozOsxFontSmoothing:"grayscale",
    }}>
      <div style={{ flex:1, overflowY:"auto", overflowX:"hidden", paddingBottom: 80 }}>
        {!activeModal && notice && <div style={{ padding: "16px 18px 0" }}>{noticeView}</div>}
        
        {activeTab === "home" && (
          <div style={{ padding:"24px 18px 0" }}>
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:28 }}>
              <div>
                <div style={{ fontSize:13, color:T.sub, marginBottom:3 }}>Good morning 👋</div>
                <div style={{ fontSize:23, fontWeight:800, color:T.text, letterSpacing:"-0.02em" }}>
                  {member?.first_name || memberObj.name.split(" ")[0]}
                </div>
              </div>
              <div style={{ display:"flex", gap:10, alignItems:"center" }}>
                <div style={{ position:"relative" }}>
                  <button onClick={handleSignOut} style={{
                    width:44, height:44, borderRadius:14,
                    background:T.card, border:`1px solid ${T.border}`, cursor:"pointer",
                    display:"flex", alignItems:"center", justifyContent:"center",
                    boxShadow:"0 2px 12px rgba(5,7,26,0.08)",
                  }}>
                    <LogOut size={19} color={T.red} />
                  </button>
                </div>
                <div style={{
                  width:44, height:44, borderRadius:14,
                  background:`linear-gradient(135deg, ${T.cDeep}, ${T.cMid})`,
                  display:"flex", alignItems:"center", justifyContent:"center",
                  fontWeight:800, fontSize:15, color:"white",
                  boxShadow:`0 6px 18px ${T.blue}50`,
                }}>
                  {memberObj.initials}
                </div>
              </div>
            </div>

            {/* Virtual Account Card — debit-card design. The SACCO's name is
                the brand, the member is the cardholder, the member number is
                the card number, and MEMBER SINCE is the join date.

                Small screens, take 3 — why the clamp version still clipped on
                phones: clamps scaled against the VIEWPORT with minimum sizes
                that were proportionally too large for a 360px card, and the
                browser chose line-heights (taller on many Androids, taller
                still with accessibility font scaling), so the text stack
                outgrew the fixed-ratio card and overflow:hidden cropped the
                bottom rows. Now:
                  - the card is a CSS SIZE CONTAINER (containerType) and every
                    interior metric is in cqw — % of the card's own width — so
                    the card is an EXACT scale model of the approved 460px
                    reference at every size, phone or desktop;
                  - every text element pins lineHeight in cqw too, so the
                    interior stack height is deterministic (49.3cqw of the
                    50.85cqw available = 1.55cqw guaranteed slack at every
                    width) regardless of font metrics or OS font scaling.
                Dimensions, gradient and decorations are unchanged. */}
            <div style={{
              position: "relative", isolation: "isolate", overflow: "hidden",
              containerType: "inline-size",
              width: "min(100%, 460px)", aspectRatio: "1.586 / 1",
              padding: "6.1cqw 6.5cqw", borderRadius: "4.6cqw", color: "#fff",
              background: "linear-gradient(135deg, #252a30, #11151a 65%, #20252b)",
              boxShadow: "0 22px 50px rgba(16, 24, 40, .19)",
              margin: "0 auto 16px", boxSizing: "border-box",
            }}>
              {/* rotated ellipse decorations (scaled with the card) */}
              <div style={{ position: "absolute", zIndex: 0, width: "80.4cqw", height: "117.4cqw", top: "-45.7cqw", right: "-18.5cqw", borderRadius: "50%", transform: "rotate(-35deg)", border: "1px solid rgba(255,255,255,.035)", boxShadow: "0 0 0 7cqw rgba(255,255,255,.018), 0 0 0 13.9cqw rgba(255,255,255,.015)" }} />
              <div style={{ position: "absolute", zIndex: 0, width: "41.3cqw", height: "87cqw", bottom: "-50cqw", left: "21.7cqw", borderRadius: "50%", transform: "rotate(-35deg)", border: "1px solid rgba(255,255,255,.035)", boxShadow: "0 0 0 7.6cqw rgba(255,255,255,.018)" }} />

              <div style={{ position: "relative", zIndex: 1, display: "flex", flexDirection: "column", height: "100%" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "2cqw", fontSize: "5cqw", lineHeight: "6.4cqw", fontWeight: 650, letterSpacing: "-0.8px", minWidth: 0 }}>
                    <span style={{ fontSize: "6.7cqw", lineHeight: "8.2cqw", fontWeight: 800, fontStyle: "italic", flexShrink: 0 }}>{saccoBrandMark}</span>
                    <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{saccoName}</span>
                  </div>
                  <span style={{ fontSize: "2.2cqw", lineHeight: "2.8cqw", letterSpacing: "2.4px", color: "#d8dbe0", flexShrink: 0 }}>DEBIT CARD</span>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "4.3cqw", marginTop: "5.6cqw" }}>
                  <div style={{ width: "12.2cqw", height: "9.1cqw", borderRadius: "1.74cqw", background: "linear-gradient(135deg, #ffe9a1, #d7ae48)", border: "1px solid rgba(255,255,255,.25)", position: "relative", overflow: "hidden", flexShrink: 0 }}>
                    <div style={{ position: "absolute", top: 0, bottom: 0, left: "32%", right: "32%", borderLeft: "1px solid #9e803c", borderRight: "1px solid #9e803c" }} />
                    <div style={{ position: "absolute", left: 0, right: 0, top: "31%", height: "33%", borderTop: "1px solid #9e803c", borderBottom: "1px solid #9e803c" }} />
                  </div>
                  <div style={{ fontSize: "6.7cqw", lineHeight: "8.2cqw", transform: "rotate(90deg)", color: "#f1f2f4" }}>)))</div>
                </div>

                <div style={{ marginTop: "3.4cqw", fontSize: "5cqw", lineHeight: "6.4cqw", letterSpacing: "0.55cqw", whiteSpace: "nowrap", fontWeight: 450 }}>
                  {cardNumber}
                </div>

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", marginTop: "3.4cqw" }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: "1.96cqw", lineHeight: "2.5cqw", letterSpacing: "1.6px", color: "#aeb4bd", marginBottom: "1cqw" }}>CARDHOLDER</div>
                    <div style={{ fontSize: "2.83cqw", lineHeight: "3.6cqw", letterSpacing: "0.4cqw", fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {memberObj.name.toUpperCase()}
                    </div>
                    <div style={{ marginTop: "2.5cqw", fontSize: "2.83cqw", lineHeight: "3.6cqw", letterSpacing: "1px" }}>
                      <small style={{ fontSize: "1.5cqw", letterSpacing: "1px", marginRight: "1.74cqw", color: "#c5c9d0" }}>MEMBER SINCE</small>{memberSince}
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", marginBottom: "0.2cqw", paddingRight: "0.43cqw", flexShrink: 0 }}>
                    <div style={{ width: "9.35cqw", height: "9.35cqw", borderRadius: "50%", background: "#eb202d" }} />
                    <div style={{ width: "9.35cqw", height: "9.35cqw", borderRadius: "50%", background: "#ff9f0a", marginLeft: "-3.7cqw", opacity: .96 }} />
                  </div>
                </div>
              </div>
            </div>

            {/* Balance strip — the wallet figures that lived on the old card,
                kept directly beneath the virtual account card. */}
            <div style={{
              borderRadius: 18, padding: "16px 18px", marginBottom: 28,
              background: T.card, border: `1px solid ${T.border}`,
              boxShadow: "0 2px 12px rgba(5,7,26,0.06)",
              width: "min(100%, 460px)", margin: "0 auto 28px", boxSizing: "border-box",
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
                <div>
                  <div style={{ fontSize: 10, color: T.sub, textTransform: "uppercase", letterSpacing: "0.14em", marginBottom: 6 }}>
                    Wallet Balance
                  </div>
                  <div style={{ fontSize: 26, fontWeight: 800, color: T.text, letterSpacing: "-0.02em", fontVariantNumeric: "tabular-nums", lineHeight: 1 }}>
                    {showBal ? UGX(balances.wallet) : "••••••••••••"}
                  </div>
                </div>
                <button onClick={()=>setShowBal(!showBal)} style={{ background: "none", border: "none", cursor: "pointer", padding: 6, display: "flex", flexShrink: 0 }}>
                  {showBal ? <EyeOff size={18} color={T.ghost} /> : <Eye size={18} color={T.ghost} />}
                </button>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 10 }}>
                {[
                  { label:"Main Savings", val:balances.wallet },
                  { label:"Active Loan",  val:balances.loan    },
                ].map(item=>(
                  <div key={item.label} style={{
                    background: "#FAFAF9", border: `1px solid ${T.border}`,
                    borderRadius: 14, padding: "11px 12px",
                  }}>
                    <div style={{ fontSize: 10, color: T.sub, marginBottom: 6, letterSpacing: "0.08em", textTransform: "uppercase" }}>
                      {item.label}
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: T.text, fontVariantNumeric: "tabular-nums" }}>
                      {showBal ? UGXM(item.val) : "•••"}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Quick Actions */}
            <div style={{ marginBottom:28 }}>
              <div style={{ fontSize:17, fontWeight:800, color:T.text, marginBottom:16, letterSpacing:"-0.01em" }}>Quick Actions</div>
              <div style={{ display:"grid", gridTemplateColumns:"repeat(4,1fr)", gap:12 }}>
                {[
                  { label:"Deposit",  Icon:Download,   grad:`linear-gradient(145deg,#1540A0,${T.blue})`, sh:`${T.blue}45`, id: 'deposit'  },
                  { label:"Withdraw", Icon:Upload,     grad:`linear-gradient(145deg,#4C1D95,${T.purple})`,sh:`${T.purple}45`, id: 'withdraw'},
                  { label:"Get Loan", Icon:Plus,       grad:`linear-gradient(145deg,#064E3B,${T.green})`, sh:`${T.green}45`, id: 'loan' },
                  { label:"Pay Loan", Icon:CreditCard, grad:`linear-gradient(145deg,#78350F,${T.amber})`, sh:`${T.amber}45`, id: 'repay' },
                ].map(({ label, Icon, grad, sh, id })=>(
                  <button key={label} onClick={() => { setNotice(null); setActiveModal(id); }} style={{ background:"none", border:"none", cursor:"pointer", padding:0 }}>
                    <div style={{ display:"flex", flexDirection:"column", alignItems:"center", gap:9 }}>
                      <div style={{
                        width:56, height:56, borderRadius:18,
                        background:grad,
                        display:"flex", alignItems:"center", justifyContent:"center",
                        boxShadow:`0 8px 20px ${sh}`,
                      }}>
                        <Icon size={22} color="white" />
                      </div>
                      <span style={{ fontSize:11, fontWeight:600, color:T.sub }}>{label}</span>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Financial Analytics */}
            <Card style={{ marginBottom:28 }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:16 }}>
                <div style={{ fontSize:16, fontWeight:700, color:T.text }}>Financial Summary</div>
                <PieChartIcon size={20} color={T.blue} />
              </div>
              <div style={{ height: 180, width: '100%' }}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={analyticsData}>
                    <XAxis dataKey="name" tick={{ fontSize: 12, fill: T.sub }} axisLine={false} tickLine={false} />
                    <Tooltip cursor={{ fill: 'rgba(0,0,0,0.04)' }} contentStyle={{ borderRadius: 12, border: `1px solid ${T.border}`, boxShadow: '0 4px 12px rgba(0,0,0,0.05)' }} />
                    <RechartsBar dataKey="value" radius={[6, 6, 0, 0]}>
                      {analyticsData.map((entry, index) => (
                        <Cell key={`cell-${index}`} fill={entry.color} />
                      ))}
                    </RechartsBar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <div style={{ display: 'flex', gap: 12, marginTop: 8 }}>
                <div style={{ flex: 1, padding: 12, background: '#F8FAFC', borderRadius: 12 }}>
                  <div style={{ fontSize: 11, color: T.sub, textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>Net Position</div>
                  <div style={{ fontSize: 15, fontWeight: 800, color: balances.wallet - balances.loan >= 0 ? T.green : T.red }}>
                    {UGXM(balances.wallet - balances.loan)}
                  </div>
                </div>
                <div style={{ flex: 1, padding: 12, background: '#F8FAFC', borderRadius: 12 }}>
                  <div style={{ fontSize: 11, color: T.sub, textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>Accounts</div>
                  <div style={{ fontSize: 15, fontWeight: 800, color: T.text }}>
                    {allAccounts.length} Active
                  </div>
                </div>
              </div>
            </Card>

            {/* Recent Activity */}
            <Card style={{ marginBottom:24 }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:4 }}>
                <div style={{ fontSize:16, fontWeight:700, color:T.text }}>Recent Activity</div>
                <button onClick={()=>setActiveTab("history")} style={{ background:"none", border:"none", cursor:"pointer", fontSize:13, color:T.blue, fontWeight:700 }}>
                  See all &rarr;
                </button>
              </div>
              {parsedTxns.slice(0,4).map((t,i)=>(
                <TxnRow key={t.id} t={t} last={i===(Math.min(parsedTxns.length, 4)-1)} />
              ))}
              {parsedTxns.length === 0 && (
                <div style={{ textAlign:"center", padding:"24px 0", color:T.ghost, fontSize:14 }}>No activity yet</div>
              )}
            </Card>
          </div>
        )}

        {activeTab === "savings" && (
          <div style={{ padding:"24px 18px 0" }}>
            <div style={{ fontSize:22, fontWeight:800, color:T.text, marginBottom:22, letterSpacing:"-0.02em" }}>My Savings</div>
            <div style={{
              borderRadius:26, padding:"28px 24px", marginBottom:22,
              background:`linear-gradient(145deg, #022C22 0%, #065F46 50%, ${T.green} 100%)`,
              position:"relative", overflow:"hidden",
              boxShadow:`0 24px 56px rgba(2,44,34,0.55), 0 8px 24px rgba(2,44,34,0.35)`,
            }}>
              <div style={{ position:"absolute", top:-50, right:-30, width:170, height:170, borderRadius:"50%", background:"rgba(255,255,255,0.05)", pointerEvents:"none" }} />
              <div style={{ position:"absolute", top:0, left:0, right:0, height:2, background:`linear-gradient(90deg, transparent, ${T.greenLt}, transparent)`, opacity:0.5 }} />
              <div style={{ fontSize:10, color:"rgba(255,255,255,0.45)", textTransform:"uppercase", letterSpacing:"0.14em", marginBottom:10 }}>Main Wallet Total Savings</div>
              <div style={{ fontSize:36, fontWeight:800, color:"white", letterSpacing:"-0.03em", fontVariantNumeric:"tabular-nums", lineHeight:1, marginBottom:14 }}>
                {UGX(balances.wallet)}
              </div>
            </div>

            <Card style={{ marginBottom:14 }}>
              <div style={{ fontSize:14, fontWeight:700, color:T.text, marginBottom:14 }}>My Saving Accounts</div>
              {allAccounts.length > 0 ? allAccounts.map((acc: any, i: number, arr: any[]) => (
                <div key={acc.id} style={{
                  display:"flex", justifyContent:"space-between", alignItems:"center",
                  padding:"12px 0", borderBottom:i<arr.length-1?`1px solid ${T.border}`:"none"
                }}>
                  <div>
                    <div style={{ fontSize:14, fontWeight:600, color:T.text }}>{acc.name}</div>
                    <div style={{ fontSize:12, color:T.sub }}>{acc.code}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize:14, fontWeight:700, color:T.green }}>{UGXM(acc.cached_balance || 0)}</div>
                    <div style={{ fontSize:11, color:T.sub }}>{acc.savings_product?.interest_rate || 0}% APY</div>
                  </div>
                </div>
              )) : <div style={{ fontSize: 13, color: T.sub }}>No accounts found.</div>}
            </Card>

            <Card style={{ marginBottom:14 }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:4 }}>
                <div style={{ fontSize:14, fontWeight:700, color:T.text }}>Saving Transactions</div>
                <button onClick={()=>setActiveTab("history")} style={{ background:"none", border:"none", cursor:"pointer", fontSize:13, color:T.blue, fontWeight:700 }}>
                  See all
                </button>
              </div>
              {parsedTxns.slice(0,5).map((t,i)=>(
                <TxnRow key={t.id} t={t} last={i===(Math.min(parsedTxns.length, 5)-1)} />
              ))}
              {parsedTxns.length === 0 && (
                <div style={{ textAlign:"center", padding:"16px 0", color:T.ghost, fontSize:13 }}>No activity yet</div>
              )}
            </Card>

            <button onClick={() => { setNotice(null); setActiveModal('deposit'); }} style={{
              width:"100%", padding:"18px", borderRadius:18, border:"none", cursor:"pointer",
              background:`linear-gradient(135deg, #022C22 0%, ${T.green} 100%)`,
              color:"white", fontWeight:700, fontSize:16, marginTop:8, marginBottom:8,
              display:"flex", alignItems:"center", justifyContent:"center", gap:10,
              boxShadow:`0 10px 28px ${T.green}50`, letterSpacing:"-0.01em"
            }}>
              <Download size={20} /> Deposit Funds
            </button>
          </div>
        )}

        {activeTab === "loans" && (
          <div style={{ padding:"24px 18px 0" }}>
            <div style={{ fontSize:22, fontWeight:800, color:T.text, marginBottom:22, letterSpacing:"-0.02em" }}>My Loans</div>

            <div style={{
              borderRadius:26, padding:"28px 24px", marginBottom:22,
              background:`linear-gradient(145deg, #07104A 0%, #0E1E80 50%, ${T.cMid} 100%)`,
              position:"relative", overflow:"hidden",
              boxShadow:`0 24px 56px rgba(7,16,74,0.55), 0 8px 24px rgba(7,16,74,0.35)`,
            }}>
              <div style={{ position:"absolute", top:-50, right:-30, width:170, height:170, borderRadius:"50%", background:"rgba(255,255,255,0.05)", pointerEvents:"none" }} />
              <div style={{ position:"absolute", top:0, left:0, right:0, height:2, background:`linear-gradient(90deg, transparent, ${T.sky}, transparent)`, opacity:0.45 }} />
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start" }}>
                <div>
                  <div style={{ fontSize:10, color:"rgba(255,255,255,0.45)", textTransform:"uppercase", letterSpacing:"0.14em", marginBottom:10 }}>Outstanding Balance</div>
                  <div style={{ fontSize:36, fontWeight:800, color:"white", letterSpacing:"-0.03em", fontVariantNumeric:"tabular-nums", lineHeight:1 }}>
                    {UGX(balances.loan)}
                  </div>
                </div>
              </div>
            </div>

            {loans.length > 0 ? loans.map(l=>{
              const currentTotal = parseFloat(l.principal);
              const currentPaid = l.loan_installments?.reduce((sum: number, inst: any) => sum + parseFloat(inst.paid_principal || "0"), 0) || 0;
              const pct = currentTotal > 0 ? Math.round((currentPaid/currentTotal)*100) : 0;
              const done = l.status==="completed" || l.status==="rejected";
              
              return (
                <Card key={l.id} style={{ marginBottom:14 }}>
                  <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", marginBottom:16 }}>
                    <div>
                      <div style={{ fontSize:15, fontWeight:700, color:T.text }}>Personal Loan</div>
                      <div style={{ fontSize:13, color:T.sub, marginTop:3, fontVariantNumeric:"tabular-nums" }}>Principal: {UGX(currentTotal)}</div>
                    </div>
                    <div style={{
                      padding:"5px 13px", borderRadius:20, fontSize:12, fontWeight:700,
                      background:l.status === 'completed' ? "#ECFDF5" : l.status === 'rejected' ? "#FEE2E2" : l.status === 'pending' ? "#FEF3C7" : "#EFF6FF",
                      color:l.status === 'completed' ? "#065F46" : l.status === 'rejected' ? "#991B1B" : l.status === 'pending' ? "#B45309" : "#1E40AF",
                      display:"flex", alignItems:"center", gap:5, textTransform: 'capitalize'
                    }}>
                      {l.status === 'completed' ? <><CheckCircle size={12} /> Cleared</> : `● ${l.status}`}
                    </div>
                  </div>
                  <div style={{ display:"flex", justifyContent:"space-between", marginBottom:10 }}>
                    <span style={{ fontSize:13, color:T.sub, fontVariantNumeric:"tabular-nums" }}>Repaid: {UGX(currentPaid)}</span>
                    <span style={{ fontSize:15, fontWeight:800, color:done?T.green:T.blue, fontVariantNumeric:"tabular-nums" }}>{pct}%</span>
                  </div>
                  <Bar pct={pct} gradient={done
                    ? `linear-gradient(90deg, ${T.green}, ${T.greenLt})`
                    : `linear-gradient(90deg, ${T.blue}, ${T.sky})`} />
                </Card>
              );
            }) : (
              <div style={{ textAlign:"center", padding:"48px 0", color:T.ghost, fontSize:14 }}>No loan history</div>
            )}

            <button onClick={() => { setNotice(null); setActiveModal('loan'); }} disabled={!!activeLoan} style={{
              width:"100%", padding:"18px", borderRadius:18, border:"none", cursor: activeLoan ? "not-allowed" : "pointer",
              background:`linear-gradient(135deg, ${T.cDeep} 0%, ${T.blue} 100%)`,
              color:"white", fontWeight:700, fontSize:16, marginTop:8, marginBottom:8,
              display:"flex", alignItems:"center", justifyContent:"center", gap:10,
              boxShadow:`0 10px 28px ${T.blue}50`, letterSpacing:"-0.01em", opacity: activeLoan ? 0.5 : 1
            }}>
              <Plus size={20} /> {activeLoan ? 'Loan Already Active' : 'Apply for Loan'}
            </button>
            <button onClick={() => { setNotice(null); setActiveModal('repay'); }} disabled={!activeLoan} style={{
              width:"100%", padding:"18px", borderRadius:18, border:`2px solid ${T.blue}`, cursor: !activeLoan ? "not-allowed" : "pointer",
              background:'transparent',
              color:T.blue, fontWeight:700, fontSize:16, marginTop:8, marginBottom:8,
              display:"flex", alignItems:"center", justifyContent:"center", gap:10,
              letterSpacing:"-0.01em", opacity: !activeLoan ? 0.5 : 1
            }}>
              <CreditCard size={20} /> Repay Loan
            </button>
          </div>
        )}

        {activeTab === "history" && (
          <div style={{ padding:"24px 18px 0" }}>
            <div style={{ fontSize:22, fontWeight:800, color:T.text, marginBottom:22, letterSpacing:"-0.02em" }}>History</div>
            <Card>
              {parsedTxns.length>0
                ? parsedTxns.map((t,i)=>(
                    <TxnRow key={t.id} t={t} last={i===parsedTxns.length-1} />
                  ))
                : <div style={{ textAlign:"center", padding:"48px 0", color:T.ghost, fontSize:14 }}>No transactions found</div>
              }
            </Card>
          </div>
        )}

        {activeTab === "profile" && (
          <div>
            <div style={{
              padding:"52px 18px 80px", textAlign:"center",
              background:`linear-gradient(145deg, ${T.cDeep} 0%, ${T.cRich} 55%, ${T.cMid} 100%)`,
              position:"relative", overflow:"hidden",
            }}>
              <div style={{ position:"absolute", top:-60, right:-40, width:180, height:180, borderRadius:"50%", background:"rgba(255,255,255,0.04)", pointerEvents:"none" }} />
              <div style={{ position:"absolute", top:0, left:0, right:0, height:2, background:`linear-gradient(90deg, transparent, ${T.gold}, transparent)`, opacity:0.6 }} />
              <div style={{
                width:84, height:84, borderRadius:"50%", margin:"0 auto 16px",
                background:`linear-gradient(135deg, ${T.cMid}, ${T.sky})`,
                display:"flex", alignItems:"center", justifyContent:"center",
                fontSize:30, fontWeight:800, color:"white",
                boxShadow:`0 0 0 5px rgba(255,255,255,0.12), 0 0 0 10px rgba(255,255,255,0.05), 0 12px 32px ${T.cDeep}80`,
              }}>
                {memberObj.initials}
              </div>
              <div style={{ fontSize:21, fontWeight:800, color:"white", letterSpacing:"-0.02em" }}>
                {memberObj.name}
              </div>
              <div style={{ fontSize:13, color:"rgba(255,255,255,0.45)", marginTop:5 }}>
                {memberObj.id} &middot; Since {memberObj.since}
              </div>
              <div style={{
                marginTop:14, display:"inline-flex", alignItems:"center", gap:7,
                padding:"7px 18px", borderRadius:22,
                background:"rgba(52,211,153,0.12)",
                border:"1px solid rgba(52,211,153,0.28)",
                fontSize:12, fontWeight:700, color:"#34D399",
              }}>
                ● Active Member
              </div>
            </div>

            <div style={{ padding:"0 18px", marginTop:-36 }}>
              <Card style={{ marginBottom:14 }}>
                <div style={{ fontSize:14, fontWeight:700, color:T.text, marginBottom:14 }}>Account Info</div>
                {[
                  { label:"Phone",     val:memberObj.phone  },
                  { label:"Member ID", val:memberObj.id     },
                  { label:"Branch",    val:memberObj.branch },
                  { label:"Joined",    val:memberObj.since  },
                  { label:"Role",      val:profile?.role    },
                ].map((row,i,arr)=>(
                  <div key={row.label} style={{
                    display:"flex", justifyContent:"space-between", alignItems:"center",
                    padding:"12px 0",
                    borderBottom:i<arr.length-1?`1px solid ${T.border}`:"none",
                  }}>
                    <span style={{ fontSize:14, color:T.sub }}>{row.label}</span>
                    <span style={{ fontSize:14, fontWeight:600, color:T.text, textTransform: 'capitalize' }}>{row.val}</span>
                  </div>
                ))}
              </Card>

              <Card style={{ marginBottom:14 }}>
                <div style={{ fontSize:14, fontWeight:700, color:T.text, marginBottom:14 }}>Available Saving Plans</div>
                {savingProducts.length > 0 ? savingProducts.map((p: any, i: number, arr: any[]) => {
                  const hasAccount = allAccounts.some(acc => acc.savings_product_id === p.id);
                  return (
                  <div key={p.id} style={{
                    display:"flex", justifyContent:"space-between", alignItems:"center",
                    padding:"12px 0", borderBottom:i<arr.length-1?`1px solid ${T.border}`:"none"
                  }}>
                    <div>
                      <div style={{ fontSize:14, fontWeight:600, color:T.text }}>{p.name}</div>
                      <div style={{ fontSize:12, color:T.sub }}>{p.interest_rate || 0}% APY{p.contribution_amount != null && Number(p.contribution_amount) > 0 ? ` · UGX ${Number(p.contribution_amount).toLocaleString()} ${p.deposit_frequency}` : ' · Contribution not yet set; contact your SACCO'}</div>
                    </div>
                    {hasAccount ? (
                      <span style={{ fontSize: 12, fontWeight: 600, color: T.green }}>Active</span>
                    ) : (
                      <button onClick={() => handleOpenAccount(p.id, p.name)} disabled={actionLoading} style={{
                        padding: "6px 12px", background: actionLoading ? T.ghost : T.cMid, color: "white", borderRadius: 8,
                        fontSize: 12, fontWeight: 700, cursor: actionLoading ? "not-allowed" : "pointer", border: "none"
                      }}>
                        {actionLoading ? "..." : "Open"}
                      </button>
                    )}
                  </div>
                )}) : <div style={{ fontSize: 13, color: T.sub }}>No available plans.</div>}
              </Card>

              <Card style={{ marginBottom:24 }}>
                <div style={{ fontSize:14, fontWeight:700, color:T.text, marginBottom:14 }}>Settings</div>
                <button onClick={handleSignOut} style={{
                  display:"flex", alignItems:"center", gap:14, width:"100%",
                  padding:"13px 0", background:"transparent", outline:"none",
                  borderTop:"none", borderLeft:"none", borderRight:"none",
                  borderBottom:"none", cursor:"pointer",
                }}>
                  <div style={{
                    width:46, height:46, borderRadius:15,
                    background:`linear-gradient(145deg, #991B1B, ${T.red})`, boxShadow:`0 6px 16px ${T.red}40`,
                    display:"flex", alignItems:"center", justifyContent:"center", flexShrink:0,
                  }}>
                    <LogOut size={19} color="white" />
                  </div>
                  <span style={{ fontSize:14, fontWeight:600, color:T.text, flex:1, textAlign: 'left' }}>Sign Out</span>
                  <ChevronRight size={16} color={T.ghost} />
                </button>
              </Card>
            </div>
          </div>
        )}

      </div>

      {/* Floating Bottom Nav */}
      <div style={{
        position: 'absolute', bottom: 0, left: 0, right: 0,
        padding:"8px 16px 16px",
        background:`linear-gradient(to top, ${T.bg} 80%, transparent)`,
        display:"flex", justifyContent:"center",
        zIndex: 40
      }}>
        <div style={{
          width:"100%", background:T.navBg, borderRadius:26,
          display:"flex", padding:"8px",
          boxShadow:`0 10px 40px ${T.cDeep}80, 0 4px 12px ${T.cDeep}50`,
          border:`1px solid rgba(255,255,255,0.06)`,
        }}>
          {[
            { key:"home",    label:"Home",    Icon:Home       },
            { key:"savings", label:"Savings", Icon:PiggyBank  },
            { key:"loans",   label:"Loans",   Icon:CreditCard },
            { key:"history", label:"History", Icon:Clock      },
            { key:"profile", label:"Profile", Icon:User       },
          ].map(({ key, label, Icon })=>{
            const on = activeTab===key;
            return (
              <button key={key} onClick={()=>setActiveTab(key)} style={{
                flex:1, background:"none", border:"none", cursor:"pointer",
                display:"flex", flexDirection:"column", alignItems:"center",
                gap:4, padding:"8px 0",
              }}>
                <div style={{
                  width:on?50:34, height:36, borderRadius:on?14:"50%",
                  background:on?T.navAct:"transparent",
                  display:"flex", alignItems:"center", justifyContent:"center",
                  transition:"all 0.25s cubic-bezier(0.4,0,0.2,1)",
                  boxShadow:on?`0 6px 18px ${T.navAct}70`:"none",
                }}>
                  <Icon size={20} color={on?"white":"rgba(255,255,255,0.3)"} />
                </div>
                <span style={{
                  fontSize:10, fontWeight:on?700:400,
                  color:on?"white":"rgba(255,255,255,0.3)",
                  transition:"all 0.2s ease",
                }}>
                  {label}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Action Modals */}
      {activeModal && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'rgba(0,0,0,0.5)', zIndex: 100,
          display: 'flex', alignItems: 'flex-end', justifyContent: 'center'
        }}>
          {activeModal === 'deposit' || activeModal === 'withdraw' ? (
            <div style={{
              background: '#F3E8D5', width: '100%', maxWidth: 400,
              borderTopLeftRadius: 36, borderTopRightRadius: 36,
              padding: '36px 28px 24px', animation: 'slideUp 0.3s ease-out',
              display: 'flex', flexDirection: 'column', maxHeight: '90dvh', overflowY: 'auto',
              boxShadow: '0 -10px 40px rgba(0,0,0,0.2)'
            }}>
              <div style={{ textAlign: 'center', marginBottom: 28, position: 'relative' }}>
                <button onClick={() => { setNotice(null); setActiveModal(null); }} style={{ position: 'absolute', top: -16, right: -4, background: 'none', border: 'none', color: '#978673', fontSize: 24, cursor: 'pointer' }}>&times;</button>
                <div style={{
                  width: 52, height: 42, background: '#EAE0CC', borderRadius: 12, margin: '0 auto 16px',
                  display: 'flex', alignItems: 'center', justifyContent: 'center'
                }}>
                  <CreditCard size={22} color="#A76C47" />
                </div>
                <h3 style={{ fontSize: 22, fontWeight: 700, color: '#3A271C', margin: '0 0 6px 0', fontFamily: 'serif' }}>
                  {activeModal === 'deposit' ? 'Wallet Top Up' : 'Wallet Withdraw'}
                </h3>
                <p style={{ fontSize: 13, color: '#887563', margin: 0 }}>
                  {activeModal === 'deposit' ? 'Add funds via Mobile Money' : 'Withdraw funds via Mobile Money'}
                </p>
              </div>

              <form onSubmit={performAction} style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
                {noticeView}
                {activeModal === 'deposit' && (
                  <div>
                    <label htmlFor="deposit-plan" style={{ fontSize: 11, fontWeight: 800, color: '#A5927D', display: 'block', marginBottom: 8, textTransform: 'uppercase' }}>Savings plan</label>
                    <select id="deposit-plan" required value={depositMembershipId} onChange={e => setDepositMembershipId(e.target.value)} style={{ width: '100%', background: '#FCFAEE', border: '1px solid #EAE0CC', borderRadius: 14, padding: 14, fontSize: 14, color: '#3A271C' }}>
                      <option value="">Choose a savings plan</option>
                      {allAccounts.map((account: any) => <option key={account.savings_membership_id} value={account.savings_membership_id}>{account.savings_product?.name || account.name || 'Savings plan'}</option>)}
                    </select>
                  </div>
                )}
                <div>
                  <label style={{ fontSize: 11, fontWeight: 800, color: '#A5927D', letterSpacing: '0.05em', marginBottom: 8, display: 'block', textTransform: 'uppercase' }}>
                    {activeModal === 'withdraw' ? 'Payout Number' : 'Mobile Money Number'}
                  </label>

                  {activeModal === 'withdraw' ? (
                    <>
                      {/* Default: the number the SACCO already has on record. The
                          member has to opt IN to using a different one, so the
                          common case cannot go wrong by accident. */}
                      <div style={{
                        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                        background: '#FCFAEE', borderRadius: 14, padding: '0 16px', minHeight: 54,
                        border: '1px solid #EAE0CC', gap: 12
                      }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                          <Phone size={18} color="#A5927D" />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 14, fontWeight: 700, color: '#3A271C', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {member?.phone || profile?.phone || 'No number on record'}
                            </div>
                            <div style={{ fontSize: 10, color: '#887563' }}>Registered with your SACCO</div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            const next = !useCustomPayoutPhone;
                            setUseCustomPayoutPhone(next);
                            if (!next) setPhoneInput('');
                          }}
                          style={{
                            flexShrink: 0, height: 34, padding: '0 14px', borderRadius: 10,
                            border: '1px solid #EAE0CC', cursor: 'pointer',
                            background: useCustomPayoutPhone ? '#A76C47' : 'white',
                            color: useCustomPayoutPhone ? 'white' : '#3A271C',
                            fontSize: 11, fontWeight: 800
                          }}
                        >
                          {useCustomPayoutPhone ? 'Use registered' : 'Change'}
                        </button>
                      </div>

                      {useCustomPayoutPhone && (
                        <div style={{
                          display: 'flex', alignItems: 'center', background: '#FCFAEE', borderRadius: 14,
                          padding: '0 16px', height: 54, border: '1px solid #EAE0CC', marginTop: 10
                        }}>
                          <Phone size={18} color="#A5927D" />
                          <input
                            type="tel"
                            required
                            autoFocus
                            value={phoneInput}
                            onChange={e => setPhoneInput(e.target.value)}
                            placeholder="07... (number to pay)"
                            style={{
                              background: 'transparent', border: 'none', outline: 'none',
                              width: '100%', padding: '0 12px', fontSize: 16, color: '#3A271C', fontWeight: 600
                            }}
                          />
                        </div>
                      )}

                      <div style={{ fontSize: 10, color: '#A5927D', marginTop: 8, lineHeight: 1.5 }}>
                        Funds are sent to this number. Make sure it is the number you can access.
                      </div>
                    </>
                  ) : (
                    <div style={{
                      display: 'flex', alignItems: 'center', background: '#FCFAEE', borderRadius: 14,
                      padding: '0 16px', height: 54, border: '1px solid #EAE0CC'
                    }}>
                      <Phone size={18} color="#A5927D" />
                      <input
                        type="tel"
                        required
                        value={phoneInput}
                        onChange={e => setPhoneInput(e.target.value)}
                        placeholder="07..."
                        style={{
                          background: 'transparent', border: 'none', outline: 'none',
                          width: '100%', padding: '0 12px', fontSize: 16, color: '#3A271C', fontWeight: 600
                        }}
                      />
                    </div>
                  )}
                </div>

                <div>
                  <label style={{ fontSize: 11, fontWeight: 800, color: '#A5927D', letterSpacing: '0.05em', marginBottom: 8, display: 'block', textTransform: 'uppercase' }}>
                    Select or Enter Amount (Min 1,000 UGX)
                  </label>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 10 }}>
                    {[5000, 10000, 20000, 50000].map(amt => (
                      <button
                        key={amt}
                        type="button"
                        onClick={() => { setAmountInput(amt.toString()); }}
                        style={{
                          height: 48, borderRadius: 12, fontSize: 15, fontWeight: 700, cursor: 'pointer',
                          background: amountInput === amt.toString() ? '#A76C47' : '#FCFAEE',
                          color: amountInput === amt.toString() ? 'white' : '#3A271C',
                          border: amountInput === amt.toString() ? 'none' : '1px solid #EAE0CC',
                          boxShadow: amountInput === amt.toString() ? '0 4px 12px rgba(167,108,71,0.3)' : 'none'
                        }}
                      >
                        {amt.toLocaleString()}
                      </button>
                    ))}
                  </div>
                  <div style={{
                    display: 'flex', alignItems: 'center', background: '#FCFAEE', borderRadius: 14,
                    padding: '0 16px', height: 54, border: '1px solid #EAE0CC'
                  }}>
                    <span style={{ fontSize: 14, fontWeight: 800, color: '#887563' }}>UGX</span>
                    <input
                      type="number"
                      min="1000"
                      required
                      value={amountInput}
                      onChange={e => setAmountInput(e.target.value)}
                      placeholder="Enter custom amount (e.g. 2500)"
                      style={{
                        background: 'transparent', border: 'none', outline: 'none', 
                        width: '100%', padding: '0 12px', fontSize: 15, color: '#3A271C', fontWeight: 600
                      }}
                    />
                  </div>
                </div>

                <div style={{ marginTop: 8 }}>
                  <button disabled={actionLoading} type="submit" style={{
                    width: '100%', height: 56, borderRadius: 16, background: '#2B1A11', color: '#FCFAEE',
                    fontSize: 14, fontWeight: 800, border: 'none', cursor: 'pointer',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                    letterSpacing: '0.05em', opacity: actionLoading ? 0.7 : 1,
                    boxShadow: '0 8px 16px rgba(43,26,17,0.2)'
                  }}>
                    {actionLoading ? 'PROCESSING...' : (activeModal === 'deposit' ? 'CONFIRM & PAY' : 'CONFIRM WITHDRAWAL')} <CheckCircle size={16} />
                  </button>
                  <button type="button" onClick={() => { setNotice(null); setActiveModal(null); }} style={{
                    width: '100%', padding: '16px 0', background: 'none', border: 'none',
                    fontSize: 12, fontWeight: 800, color: '#A5927D', cursor: 'pointer',
                    letterSpacing: '0.05em', marginTop: 4
                  }}>
                    CANCEL
                  </button>
                </div>
                
                <div style={{ textAlign: 'center', fontSize: 11, color: '#A5927D', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
                  <span style={{ width: 14, height: 14, borderRadius: '50%', border: '1px solid #A5927D', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 9 }}>i</span>
                  {activeModal === 'deposit' ? 'You will receive a PIN prompt on your phone.' : (useCustomPayoutPhone ? 'Funds will be sent to the number you entered.' : 'Funds will be sent to your registered number.')}
                </div>
              </form>
            </div>
          ) : (
            <div style={{
              background: 'white', width: '100%', maxWidth: 600,
              borderTopLeftRadius: 24, borderTopRightRadius: 24,
              padding: '24px', animation: 'slideUp 0.3s ease-out', maxHeight: '90dvh', overflowY: 'auto'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
                <h3 style={{ fontSize: 20, fontWeight: 700, color: T.text, textTransform: 'capitalize' }}>
                  {activeModal === 'loan' ? 'Request Loan' : 
                   activeModal === 'repay' ? 'Repay Loan' : activeModal}
                </h3>
                <button onClick={() => { setNotice(null); setActiveModal(null); }} style={{ background: 'none', border: 'none', color: T.sub, fontSize: 24, cursor: 'pointer' }}>&times;</button>
              </div>
              
              <form onSubmit={performAction} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                {noticeView}
                {activeModal === 'loan' && (
                  loanProductsError ? (
                    <p style={{ color: T.red, fontSize: 13, margin: 0 }}>{loanProductsError}</p>
                  ) : loanProducts.length === 0 ? (
                    <p style={{ color: T.sub, fontSize: 13, margin: 0 }}>No loan products are available yet. Ask your SACCO to add one.</p>
                  ) : (
                    <>
                      <select
                        required
                        value={selectedLoanProductId}
                        onChange={e => setSelectedLoanProductId(e.target.value)}
                        style={{
                          width: '100%', padding: '16px', borderRadius: 16, border: `1px solid ${T.border}`,
                          fontSize: 16, background: '#F9FAFB', outline: 'none'
                        }}
                      >
                        <option value="" disabled>Choose a loan product</option>
                        {loanProducts.map((lp: any) => (
                          <option key={lp.id} value={lp.id}>
                            {lp.name} · {lp.interest_rate}% · {lp.term_months} months · UGX {Number(lp.min_principal || 0).toLocaleString()}{lp.max_principal != null ? ` – ${Number(lp.max_principal).toLocaleString()}` : ' and up'}
                          </option>
                        ))}
                      </select>
                    </>
                  )
                )}
                <input
                  type="number"
                  min="1"
                  required
                  value={amountInput}
                  onChange={e => setAmountInput(e.target.value)}
                  placeholder="Amount (UGX)"
                  style={{
                    width: '100%', padding: '16px', borderRadius: 16, border: `1px solid ${T.border}`,
                    fontSize: 18, background: '#F9FAFB', outline: 'none'
                  }}
                />

                {/* Extra fields this SACCO asks for. Renders nothing at all when
                    the policy is minimal, which is the default — so a SACCO that
                    has not configured the form sees exactly the old sheet. */}
                {activeModal === 'loan' && loanForm && !loanForm.minimal && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    {loanForm.fields.purpose && (
                      <div>
                        <label htmlFor="loan-purpose" style={LOAN_FIELD_LABEL}>
                          {loanForm.labels.purpose?.label || 'Purpose of the loan'}
                        </label>
                        <textarea
                          id="loan-purpose"
                          value={loanPurpose}
                          onChange={e => setLoanPurpose(e.target.value)}
                          rows={2}
                          placeholder={loanForm.labels.purpose?.hint || ''}
                          style={LOAN_FIELD_INPUT}
                        />
                      </div>
                    )}

                    {loanForm.fields.sourceOfRepayment && (
                      <div>
                        <label htmlFor="loan-source" style={LOAN_FIELD_LABEL}>
                          {loanForm.labels.sourceOfRepayment?.label || 'Source of repayment'}
                        </label>
                        <input
                          id="loan-source"
                          value={loanSource}
                          onChange={e => setLoanSource(e.target.value)}
                          placeholder={loanForm.labels.sourceOfRepayment?.hint || ''}
                          style={LOAN_FIELD_INPUT}
                        />
                      </div>
                    )}

                    {loanForm.fields.guarantors && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <span style={LOAN_FIELD_LABEL}>
                          {loanForm.labels.guarantors?.label || 'Guarantors'}
                        </span>
                        {Array.from({ length: loanForm.fields.guarantorCount }).map((_, gi) => (
                          <div key={gi} style={{ border: `1px solid ${T.border}`, borderRadius: 14, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <span style={{ fontSize: 12, fontWeight: 700, color: T.sub }}>
                              Guarantor {gi + 1}
                            </span>
                            <input
                              aria-label={`Guarantor ${gi + 1} full name`}
                              value={loanGuarantors[gi].full_name}
                              onChange={e => setLoanGuarantors(prev => prev.map((g, i) => i === gi ? { ...g, full_name: e.target.value } : g))}
                              placeholder="Full name"
                              style={LOAN_FIELD_INPUT}
                            />
                            <input
                              aria-label={`Guarantor ${gi + 1} membership number`}
                              value={loanGuarantors[gi].membership_number}
                              onChange={e => setLoanGuarantors(prev => prev.map((g, i) => i === gi ? { ...g, membership_number: e.target.value } : g))}
                              placeholder="Membership no. (if a member)"
                              style={LOAN_FIELD_INPUT}
                            />
                            <input
                              aria-label={`Guarantor ${gi + 1} national ID`}
                              value={loanGuarantors[gi].national_id}
                              onChange={e => setLoanGuarantors(prev => prev.map((g, i) => i === gi ? { ...g, national_id: e.target.value } : g))}
                              placeholder="National ID (NIN)"
                              style={LOAN_FIELD_INPUT}
                            />
                            <input
                              aria-label={`Guarantor ${gi + 1} phone`}
                              type="tel"
                              value={loanGuarantors[gi].phone}
                              onChange={e => setLoanGuarantors(prev => prev.map((g, i) => i === gi ? { ...g, phone: e.target.value } : g))}
                              placeholder="07..."
                              style={LOAN_FIELD_INPUT}
                            />
                          </div>
                        ))}
                      </div>
                    )}

                    {loanForm.fields.collateral && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, border: `1px solid ${T.border}`, borderRadius: 14, padding: 12 }}>
                        <span style={LOAN_FIELD_LABEL}>
                          {loanForm.labels.collateral?.label || 'Collateral'}
                        </span>
                        <input
                          aria-label="Collateral type"
                          value={loanCollateral.collateral_type}
                          onChange={e => setLoanCollateral(prev => ({ ...prev, collateral_type: e.target.value }))}
                          placeholder="Type (e.g. Motorcycle, Land)"
                          style={LOAN_FIELD_INPUT}
                        />
                        <input
                          aria-label="Collateral description"
                          value={loanCollateral.description}
                          onChange={e => setLoanCollateral(prev => ({ ...prev, description: e.target.value }))}
                          placeholder="Description"
                          style={LOAN_FIELD_INPUT}
                        />
                        <input
                          aria-label="Collateral estimated value"
                          type="number"
                          value={loanCollateral.estimated_value}
                          onChange={e => setLoanCollateral(prev => ({ ...prev, estimated_value: e.target.value }))}
                          placeholder="Estimated value (UGX)"
                          style={LOAN_FIELD_INPUT}
                        />
                        <input
                          aria-label="Collateral owner"
                          value={loanCollateral.owner_name}
                          onChange={e => setLoanCollateral(prev => ({ ...prev, owner_name: e.target.value }))}
                          placeholder="Owner name"
                          style={LOAN_FIELD_INPUT}
                        />
                        <input
                          aria-label="Collateral location"
                          value={loanCollateral.location}
                          onChange={e => setLoanCollateral(prev => ({ ...prev, location: e.target.value }))}
                          placeholder="Location"
                          style={LOAN_FIELD_INPUT}
                        />
                      </div>
                    )}

                    {loanForm.fields.declaration && (
                      <label htmlFor="loan-declaration" style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
                        <input
                          id="loan-declaration"
                          type="checkbox"
                          checked={loanDeclaration}
                          onChange={e => setLoanDeclaration(e.target.checked)}
                          style={{ marginTop: 3, width: 18, height: 18, flexShrink: 0 }}
                        />
                        <span style={{ fontSize: 13, color: T.sub, lineHeight: 1.5 }}>
                          I confirm the information above is true, and I accept my SACCO&apos;s loan terms.
                        </span>
                      </label>
                    )}
                  </div>
                )}

                <button disabled={actionLoading || (activeModal === 'loan' && (loanProducts.length === 0 || !selectedLoanProductId))} type="submit" style={{
                  width: '100%', padding: '16px', borderRadius: 16, background: T.blue, color: 'white',
                  fontSize: 16, fontWeight: 700, border: 'none', cursor: 'pointer',
                  opacity: actionLoading ? 0.7 : 1
                }}>
                  {actionLoading ? 'Processing...' : 'Confirm'}
                </button>
              </form>
            </div>
          )}
        </div>
      )}

      {/* Immersive Mobile Money PIN Prompt Overlay */}
      {renderPinOverlay()}

      <style>{`
        @keyframes slideUp {
          from { transform: translateY(100%); }
          to { transform: translateY(0); }
        }
      `}</style>
    </div>
  );
}
