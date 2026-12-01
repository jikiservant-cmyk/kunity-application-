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
