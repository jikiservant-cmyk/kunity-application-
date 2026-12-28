import crypto from 'crypto';
import type { NextRequest } from 'next/server';

/**
 * Shared CRON_SECRET check for every scheduled route.
 *
 * WHY THIS IS ONE FUNCTION
 *
 *   /api/cron/payouts and /api/cron/loan-reminders each carried their own copy.
 *   A third copy in /api/cron/tick would mean three places to get the constant
 *   time comparison wrong. These routes move money and send SMS, so they must
 *   not be publicly triggerable.
 *
 * FAIL CLOSED: no secret configured means every call is rejected. An unset
 * secret must never be treated as "no auth required".
 *
 * Constant-time comparison over fixed-length digests: comparing the raw strings
 * would leak length, and timingSafeEqual throws on unequal buffer lengths, so
 * both sides are hashed first and always compare the same number of bytes.
 */
export function cronAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const header = req.headers.get('authorization') || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';

  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Body returned when the secret is missing or wrong. Never says which. */
export const CRON_UNAUTHORIZED = { error: 'Unauthorized' } as const;

// ---------------------------------------------------------------------------
// QStash
// ---------------------------------------------------------------------------
//
// QStash is the scheduler we deploy with. It signs every delivery with a JWT in
// the `Upstash-Signature` header, signed by a *different* signing key than
// CRON_SECRET — so it needs its own verifier, not a bearer comparison.
//
// Two modes, and the choice matters for money:
//
//   require  (STRICT)  — the request must verify as QStash. Use this once QStash
//                        is the only thing calling the route.
//   allow    (TRANSITION) — accept a valid QStash signature OR a valid bearer
//                        CRON_SECRET. Use this while a scheduler is being
//                        migrated, so payouts keep flowing during the switch.
//
// Both are safe. What must NEVER happen is "verification failed, but we ran it
// anyway" — a payout trigger that runs on an unverified request is a public
// button that moves members' money.
//
// `QSTASH_VERIFY` picks the mode. It defaults to TRANSITION, because a hard cut
// to STRICT on deploy day silently stops every payout the moment the old
// scheduler is switched off but the new one is not yet live. Nobody sees that
// failure until a member complains they were debited and not paid.

export type CronAuthMode = 'qstash' | 'transition' | 'bearer';

export function cronAuthMode(): CronAuthMode {
  const raw = (process.env.QSTASH_VERIFY || '').trim().toLowerCase();
  if (raw === 'require' || raw === 'strict' || raw === 'qstash') return 'qstash';
  if (raw === 'off' || raw === 'bearer') return 'bearer';
  return 'transition';
}

/**
 * The public URL QStash was told to call.
 *
 * QStash signs the destination URL into the JWT (`sub` claim), so the verifier
 * must be given the *exact* URL QStash used. Getting this wrong is the most
 * common integration failure — it looks like a bad signature.
 */
export function publicUrlFor(req: NextRequest): string | null {
  // QStash signs the complete destination, including a query string. A targeted
  // payout delivery (for example ?organizationId=...&payoutId=...) must verify
  // against that exact URL, not just its pathname.
  const path = `${req.nextUrl.pathname}${req.nextUrl.search || ''}`;
  const configured = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return `${configured}${path}`;

  // Fall back to the request's own origin behind a proxy (Vercel, Cloudflare).
  // Both headers are attacker-controllable when there is no proxy, which is
  // exactly why they are only a fallback and the strict mode requires the
  // configured value.
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  if (!host) return null;
  const proto =
    req.headers.get('x-forwarded-proto') ||
    (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');
  return `${proto}://${host}${path}`;
}

export interface CronAuthResult {
  ok: boolean;
  /** How the request proved itself. Useful in logs and tests. */
  via?: 'qstash' | 'bearer';
  /** Why it was rejected. Never returned to the caller — only logged. */
  reason?: string;
}

/**
 * Verify a scheduled request against whichever modes are configured.
 *
 * `rawBody` must be the UNTOUCHED request body: QStash signs a SHA-256 of it,
 * so anything that re-serializes the JSON (even key order) breaks the hash.
 */
export async function verifyCronRequest(
  req: NextRequest,
  rawBody: string
): Promise<CronAuthResult> {
  const mode = cronAuthMode();

  // QStash path. Tried first in qstash/transition modes.
  //
  // THE FALL-THROUGH IS THE POINT OF TRANSITION MODE.
  //
  //   An earlier version returned a hard 401 the moment a `upstash-signature`
  //   header was present but did not verify. That made transition mode behave
  //   exactly like require mode, and the bearer check below became unreachable
  //   for any signed request.
  //
  //   Production showed the cost: the SAME endpoint answered 200 once and 401
  //   five times over 30 seconds. The operator's CRON_SECRET matched perfectly,
  //   but it was never compared — the signature failed first and killed the
  //   request. Transition mode exists precisely so a broken or rotated signing
  //   key cannot stop payouts while QStash is being wired up.
  //
  //   So every QStash failure below is a *reason to keep going*, never a
  //   verdict. Only qstash mode (strict) is allowed to refuse outright.
  if (mode !== 'bearer') {
    const signature = req.headers.get('upstash-signature');
    if (signature) {
      const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
      const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;

      // Each branch records why QStash verification did not succeed. In strict
      // mode that reason is returned; in transition mode it is carried into the
      // bearer fallback so the caller's log still shows BOTH attempts.
      let qstashReason: string | null = null;

      if (!currentSigningKey) {
        // Misconfigured, not unauthorized. Distinct reason so an operator can
        // tell "keys missing" from "someone is forging requests".
        qstashReason = 'qstash_signing_key_not_configured';
      } else {
        const url = publicUrlFor(req);
        if (!url) {
          qstashReason = 'qstash_destination_url_unknown';
        } else {
          try {
            // Imported lazily so this module stays loadable in tests and in the
            // bearer-only paths without the SDK present.
            const { Receiver } = await import('@upstash/qstash');
            const receiver = new Receiver({
              currentSigningKey,
              nextSigningKey: nextSigningKey || currentSigningKey,
            });
            const valid = await receiver.verify({ signature, body: rawBody, url });
            if (valid) return { ok: true, via: 'qstash' };
            qstashReason = 'qstash_signature_invalid';
          } catch (err: any) {
            qstashReason = `qstash_signature_invalid: ${err?.message ?? err}`;
          }
        }
      }

      // Strict mode: a signed request that does not verify is refused, full
      // stop. No signature, no entry.
      if (mode === 'qstash') {
        return { ok: false, reason: qstashReason ?? 'qstash_signature_invalid' };
      }

      // Transition mode: fall through to the bearer check, but keep the QStash
      // failure visible in the log so a genuine misconfiguration is diagnosable
      // rather than silently masked by a working secret.
      if (cronAuthorized(req)) {
        return { ok: true, via: 'bearer', reason: `qstash_unverified:${qstashReason}` };
      }
      return { ok: false, reason: `bearer_invalid (qstash: ${qstashReason})` };
    }

    // A QStash-only route refuses everything else. No signature, no entry.
    if (mode === 'qstash') {
      return { ok: false, reason: 'qstash_signature_missing' };
    }
  }

  // Bearer path (transition + bearer modes).
  if (cronAuthorized(req)) return { ok: true, via: 'bearer' };
  return { ok: false, reason: 'bearer_invalid' };
}
