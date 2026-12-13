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
  /**
   * Kunity organization this payout belongs to, used ONLY to select which NaJiki
   * credential sends it (lib/payments/tenant-credentials.ts).
   *
   * Optional on purpose. Callers that have not been updated, and every unit test
   * that builds a request by hand, keep working unchanged: absent means "no
   * per-SACCO key lookup", which sends the shared application key — exactly the
   * behaviour before per-SACCO credentials existed. Optional also means this is
   * not a new requirement on a money path; getting it wrong can only select a
   * credential, never bypass a validation.
   */
  organizationId?: string | null;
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
  /**
   * Whether a request was actually put on the wire.
   *
   * This is the distinction whose absence cost real money. A send that never
   * left the process (missing URL/key, failed local validation) is DEFINITELY
   * unpaid, so it can be reversed immediately. A send that reached NaJiki and
   * never answered might have paid the member, so it must be reconciled.
   *
   * Before this flag both looked identical — `status: 'unknown'` — and the
   * catch-all in mapPayoutStatus parked config errors as "the money may have
   * moved". Two production withdrawals sat as unreconcilable for hours because
   * of it, and nothing was logged to explain why.
   *
   * undefined means "unknown, assume attempted" so older callers stay safe.
   */
  attempted?: boolean;
}

export interface PaymentProvider {
  name: string;
  createPaymentIntent(
    amount: number,
    currency: string,
    metadata?: any,
    /**
     * Optional SACCO-scoped credential. Resolved by the CALLER (route), because
     * resolving it needs a service-role client and a provider module must not own
     * database access. Omitted => shared NAJIKI_API_KEY, unchanged behaviour.
     */
    credentials?: { apiKey?: string | null }
  ): Promise<PaymentIntent>;
  /**
   * Send money out. Optional because a provider may not support withdrawals;
   * callers must treat its absence as "cannot pay out", never as "paid".
   */
  createPayout?(request: PayoutRequest): Promise<PayoutResult>;
  confirmPayment?(intentId: string, metadata?: any): Promise<PaymentIntent>;
  verifyWebhook?(payload: any, signature: string): boolean;
}
