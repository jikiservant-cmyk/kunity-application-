/**
 * Central input validation for monetary amounts, phone numbers, and references.
 */

export interface AmountValidationResult {
  valid: boolean;
  amount: number;
  error?: string;
}

export function validateAmount(
  rawAmount: unknown,
  options: {
    min?: number;
    max?: number;
    allowDecimals?: boolean;
  } = {}
): AmountValidationResult {
  const { min = 100, max = 100_000_000, allowDecimals = true } = options;

  if (rawAmount === null || rawAmount === undefined || rawAmount === '') {
    return { valid: false, amount: 0, error: 'Amount is required' };
  }

  const num = typeof rawAmount === 'number' ? rawAmount : Number(rawAmount);

  if (!Number.isFinite(num)) {
    return { valid: false, amount: 0, error: 'Amount must be a finite number' };
  }

  if (num <= 0) {
    return { valid: false, amount: 0, error: 'Amount must be greater than zero' };
  }

  if (num < min) {
    return { valid: false, amount: num, error: `Amount must be at least ${min.toLocaleString()}` };
  }

  if (num > max) {
    return { valid: false, amount: num, error: `Amount cannot exceed ${max.toLocaleString()}` };
  }

  if (!allowDecimals && !Number.isInteger(num)) {
    return { valid: false, amount: num, error: 'Amount must be an integer' };
  }

  // Round to 2 decimal places to prevent floating point inaccuracies
  const sanitizedAmount = Math.round(num * 100) / 100;

  return { valid: true, amount: sanitizedAmount };
}

export interface PhoneValidationResult {
  valid: boolean;
  phone: string;
  error?: string;
}

export function normalizeUgandanPhone(rawPhone: unknown): PhoneValidationResult {
  if (!rawPhone || typeof rawPhone !== 'string') {
    return { valid: false, phone: '', error: 'Phone number is required' };
  }

  // Strip spaces, dashes, parentheses
  let cleaned = rawPhone.replace(/[\s\-\(\)]/g, '').trim();

  // Convert 07XXXXXXXX to +2567XXXXXXXX
  if (/^0[7][0-9]{8}$/.test(cleaned)) {
    cleaned = `+256${cleaned.slice(1)}`;
  } else if (/^256[7][0-9]{8}$/.test(cleaned)) {
    cleaned = `+${cleaned}`;
  } else if (/^\+256[7][0-9]{8}$/.test(cleaned)) {
    // Already valid E.164 Ugandan format
  } else if (/^\+[1-9]\d{8,14}$/.test(cleaned)) {
    // Valid generic international E.164
  } else {
    return {
      valid: false,
      phone: cleaned,
      error: 'Invalid phone number format. Expected Ugandan format (e.g. 07XXXXXXXX or +2567XXXXXXXX)',
    };
  }

  return { valid: true, phone: cleaned };
}

/**
 * Uganda mobile-money MSISDN normaliser used by the SMS top-up checkout.
 * Accepts 07XXXXXXXX, 2567XXXXXXXX or +2567XXXXXXXX (spaces/dashes allowed)
 * and returns E.164, or null.
 */
export function normalizeUgMomo(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.replace(/[\s-]/g, '');
  const m = /^(?:\+?256|0)(7\d{8})$/.exec(s);
  return m ? `+256${m[1]}` : null;
}

/**
 * True when the value is a Ugandan mobile-money number in LOCAL form:
 * exactly 10 digits starting with 0, e.g. 0772123456.
 *
 * WHY THIS IS SEPARATE FROM normalizeUgandanPhone
 *
 *   normalizeUgandanPhone() converts to E.164 (+2567...). Several places need
 *   the opposite: to confirm the member typed a number the way the payout
 *   dispatcher expects it, and to reject anything else BEFORE a balance is
 *   debited. Those call sites each carried their own copy of
 *   /^0[0-9]{9}$/ - five of them. They had already started to drift in their
 *   error messages, and a change to one would not have reached the others.
 *
 *   The digit range is deliberately 0-9, not 7 only: the previous inline
 *   checks accepted any network prefix (07, 03, 04...), and tightening that
 *   would reject numbers that work today. This function preserves that
 *   behaviour exactly; changing the accepted range is a product decision, and
 *   the server route (app/api/member/transactions) mirrors it, so both must
 *   change together.
 *
 * Accepts surrounding whitespace (callers pass raw input), rejects anything
 * else, including the +256 form.
 */
export function isLocalUgandanMsisdn(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return /^0[0-9]{9}$/.test(value.trim());
}

/** The single wording used wherever a local number is required. */
export const LOCAL_MSISDN_ERROR =
  'Phone number must be exactly 10 digits starting with 0 (e.g. 0772123456) for Ugandan networks.';
