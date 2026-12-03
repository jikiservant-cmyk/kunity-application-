// ============================================================================
// Classifying a failed provider lookup.
// ============================================================================
//
// WHY THIS EXISTS
//
//   /api/payments/[intentId] asks NaJiki what happened to a payment. That call can
//   fail in two very different ways, and conflating them is a user-visible bug:
//
//     a) the PROVIDER did not answer — timeout, TLS reset, DNS blip
//     b) WE are broken — a bug, a bad URL, a missing key
//
//   The route caught everything in one try/catch and answered
//   `500 Internal server error`. Then a timeout was added to the provider fetch,
//   which turned a slow provider into that same 500 — so a provider hiccup now
//   renders as the app being broken, on a screen the member is staring at while
//   their money is in flight.
//
//   (a) is not an internal error. It means "we do not know yet", and the member's
//   screen is already polling every three seconds. The honest answer is
//   `processing`, with 200, so it keeps polling instead of showing a failure.
//
// This module holds the classification so it can be tested directly: the route
// itself needs auth and a database, which is why this distinction went untested.
// ============================================================================

/** Did this error come from the provider call rather than from our own code? */
export function isProviderTransportFailure(error: unknown): boolean {
  const err = error as { name?: string; message?: string; cause?: unknown } | null | undefined;
  const name = String(err?.name ?? '');
  const message = String(err?.message ?? '');

  // AbortSignal.timeout() rejects with a DOMException named TimeoutError.
  if (name === 'TimeoutError' || name === 'AbortError') return true;

  // undici surfaces an aborted signal as a TypeError wrapping a cause.
  if (/(aborted|timed out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|network)/i.test(message)) {
    return true;
  }

  const cause = err?.cause as { code?: string; message?: string } | undefined;
  if (cause) {
    const code = String(cause.code ?? '');
    if (/^(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|UND_ERR_)/i.test(code)) return true;
    if (/(timed out|timeout|socket hang up|network)/i.test(String(cause.message ?? ''))) return true;
  }

  return false;
}

/** A user-facing note that is honest about what we do and do not know. */
export const PROVIDER_SLOW_NOTE =
  'The payment provider has not answered yet, so this payment is still being confirmed. ' +
  'It is safe to keep this page open; the status will update when the provider responds.';
