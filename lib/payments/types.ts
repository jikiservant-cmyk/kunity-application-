export type PaymentStatus = "pending" | "processing" | "completed" | "failed" | "expired" | "cancelled" | "refunded";

export interface PaymentIntent {
  id: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  clientSecret?: string;
  providerInfo?: any;
}

/** A withdrawal. Money leaves a specific tenant wallet, so tenantCode is required. */
export interface PayoutRequest {
  tenantCode: string;
  amount: number;
  currency: string;
  /** Destination mobile-money number. */
  phoneNumber: string;
  /** Stable per attempt; a retry with the same key replays, it does not resend. */
  idempotencyKey: string;
  externalEntityId?: string | null;
  reasonCode?: string;
  description?: string;
  providerCode?: string;
  metadata?: Record<string, unknown>;
}

export interface PayoutResult {
  /** true only when the provider confirmed the money left. */
  ok: boolean;
  /**
   * The money may or may not have moved (transport failure, or the provider
   * said so). MUST NOT be retried blindly — reconcile instead.
   */
  ambiguous: boolean;
  status: 'pending' | 'processing' | 'success' | 'failed' | 'unknown';
  payoutId: string | null;
  reference: string | null;
  providerPayoutId: string | null;
  amount: number;
  currency: string;
  failureReason: string | null;
  fundingStatus: string | null;
  httpStatus: number;
  raw: unknown;
  error?: string;
  /**
   * NaJiki-reported duplicate: this idempotencyKey has been seen before and is
   * being resolved to its existing payout instead of sending new money.
   *
   * `code` is NaJiki's own discriminator, and the two values mean opposite
   * things to us:
   *   PAYOUT_IDEMPOTENCY_AMBIGUOUS — the earlier attempt may already have paid
   *     the member. TERMINAL: reconcile, never send again.
   *   PAYOUT_IDEMPOTENCY_SPENT — the earlier attempt definitively failed and its
   *     debit was reversed. A genuine retry needs a NEW key; this one is spent.
   */
  duplicate?: boolean;
  duplicateCode?: string | null;
}

export interface PaymentProvider {
  name: string;
  createPaymentIntent(amount: number, currency: string, metadata?: any): Promise<PaymentIntent>;
  /**
   * Send money out. Optional because a provider may not support withdrawals;
   * callers must treat its absence as "cannot pay out", never as "paid".
   */
  createPayout?(request: PayoutRequest): Promise<PayoutResult>;
  confirmPayment?(intentId: string, metadata?: any): Promise<PaymentIntent>;
  verifyWebhook?(payload: any, signature: string): boolean;
}
