import type { Dispatch, SetStateAction } from 'react';
import { Phone, Loader2, CheckCircle2 } from 'lucide-react';

export type TopupPrompt = {
  credits: number;
  price: number;
  phone: string;
  status: 'pending' | 'success' | 'failed';
  message?: string;
};

/** Formatting used by the checkout overlay's price lines. */
const UGX = (n: number | string) => `UGX ${Number(n || 0).toLocaleString("en-UG")}`;

/**
 * The Mobile Money checkout overlay for admin SMS bundle purchases.
 *
 * WHY IT LIVES HERE
 *
 *   AdminConsole.tsx was ~1,960 lines. This block alone was ~210 of them, and
 *   it is a pure function of one state value: it reads `topupPrompt`, calls
 *   `setTopupPrompt(null)`, and formats prices. Nothing else in the console
 *   reaches into it.
 *
 *   Pulling it out does not change any behaviour: the component is rendered
 *   from the same place, with the same props, and shows the same markup.
 */
export default function TopupOverlay({
  topupPrompt,
  setTopupPrompt,
  onRefreshData,
  onRetryWithPhone,
}: {
  topupPrompt: TopupPrompt | null;
  setTopupPrompt: Dispatch<SetStateAction<TopupPrompt | null>>;
  /** Re-fetch console data after a successful top-up. */
  onRefreshData: () => void;
  /**
   * Re-open the buy sheet with the amount that was attempted.
   *
   * Takes UGX, not SMS credits. The old inline code passed
   * `topupPrompt.credits` here while `openBuySheet` feeds the value straight
   * into `buyAmount` as money — so "Try Again" pre-filled a credit count as a
   * shilling amount. We now pass the price, which is what the field expects.
   */
  onRetryWithPhone: (ugxAmount: number, phone: string) => void;
}) {
  const renderTopupOverlay = () => {
    if (!topupPrompt) return null;

    const dismiss = () => setTopupPrompt(null);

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
          {topupPrompt.status !== 'pending' && (
            <button
              onClick={dismiss}
              aria-label="Close"
              style={{
                position: 'absolute', top: 20, right: 20,
                background: 'none', border: 'none', color: '#887563',
                fontSize: 24, cursor: 'pointer', padding: 4
              }}
            >
              &times;
            </button>
          )}

          {topupPrompt.status === 'pending' && (
            <>
              <div style={{ position: 'relative', width: 100, height: 100, marginBottom: 28 }}>
                <div style={{
                  position: 'absolute', top: 0, left: 0, width: '100%', height: '100%',
                  borderRadius: '50%', background: '#F973161A',
                  animation: 'kunitySmsPulse 2s infinite ease-in-out'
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
                A secure push notification has been sent to your mobile phone at <strong style={{ color: '#1C1917' }}>{topupPrompt.phone}</strong>.
                <br />
                Please unlock your phone and enter your <strong style={{ color: '#F97316' }}>Mobile Money PIN</strong> to authorize the payment of <strong style={{ color: '#1C1917' }}>{UGX(topupPrompt.price)}</strong> for {topupPrompt.credits.toLocaleString()} SMS credits.
              </p>

              <div style={{ width: '100%', background: '#FFFBF7', border: '1px dashed #EAE0CC', borderRadius: 16, padding: '16px 20px', marginBottom: 24 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, textAlign: 'left' }}>
                  <div style={{ width: 8, height: 8, borderRadius: '50%', background: '#3D9970' }} />
                  <span style={{ fontSize: 13, fontWeight: 600, color: '#1C1917' }}>Payment request dispatched</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, textAlign: 'left' }}>
                  <Loader2 size={16} style={{ color: '#F97316', animation: 'kunitySmsSpin 1s linear infinite' }} />
                  <span style={{ fontSize: 13, fontWeight: 600, color: '#F97316' }}>Waiting for SIM PIN authentication...</span>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#A5927D', fontSize: 12 }}>
                <span>Do not close this page while processing</span>
              </div>
            </>
          )}

          {topupPrompt.status === 'success' && (
            <>
              <div style={{
                width: 90, height: 90, borderRadius: '50%',
                background: '#ECFDF5', display: 'flex',
                alignItems: 'center', justifyContent: 'center',
                border: '3px solid #10B981', marginBottom: 24
              }}>
                <CheckCircle2 size={52} color="#10B981" />
              </div>

              <h3 style={{ fontSize: 24, fontWeight: 800, color: '#1C1917', margin: '0 0 12px 0' }}>
                Payment Successful!
              </h3>

              <p style={{ fontSize: 15, color: '#57534E', lineHeight: 1.6, margin: '0 0 28px' }}>
                Awesome! We received your payment of <strong style={{ color: '#1C1917' }}>{UGX(topupPrompt.price)}</strong> via Mobile Money.
                <br />
                {topupPrompt.message || `${topupPrompt.credits.toLocaleString()} SMS credits were added to your wallet.`}
              </p>

              <button
                onClick={() => { dismiss(); onRefreshData(); }}
                style={{
                  width: '100%', height: 54, borderRadius: 16,
                  background: '#3D9970', color: 'white', fontWeight: 700,
                  border: 'none', cursor: 'pointer', fontSize: 16,
                  boxShadow: '0 6px 20px rgba(16,185,129,0.3)'
                }}
              >
                Back to SMS Dashboard
              </button>
            </>
          )}

          {topupPrompt.status === 'failed' && (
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
                Top-up Not Completed
              </h3>

              <p style={{ fontSize: 15, color: '#57534E', lineHeight: 1.6, margin: '0 0 28px' }}>
                {topupPrompt.message || 'The mobile money PIN request timed out or was rejected on your phone.'}
                <br />
                <span style={{ fontSize: 13, color: '#991B1B', marginTop: 8, display: 'block' }}>
                  Ensure your phone is near you, unlocked, has sufficient Mobile Money balance, and you entered the correct PIN.
                </span>
              </p>

              <div style={{ display: 'flex', gap: 12, width: '100%' }}>
                <button
                  onClick={dismiss}
                  style={{
                    flex: 1, height: 50, borderRadius: 14,
                    background: '#F5F5F4', color: '#57534E', fontWeight: 700,
                    border: 'none', cursor: 'pointer', fontSize: 14
                  }}
                >
                  Close
                </button>
                <button
                  onClick={() => {
                    const { price, phone } = topupPrompt;
                    dismiss();
                    onRetryWithPhone(price, phone);
                  }}
                  style={{
                    flex: 1, height: 50, borderRadius: 14,
                    background: '#F97316', color: 'white', fontWeight: 700,
                    border: 'none', cursor: 'pointer', fontSize: 14,
                    boxShadow: '0 6px 18px rgba(249,115,22,0.3)'
                  }}
                >
                  Try Again
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  };
  return renderTopupOverlay();
}
