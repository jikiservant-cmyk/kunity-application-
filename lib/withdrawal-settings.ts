// Validation and defaults for per-SACCO withdrawal settings.
//
// Pure functions: no I/O, no Supabase import. Used by
// app/api/admin/withdrawals/route.ts and asserted directly in
// test/withdrawal-settings-tests.mjs, so the limits the console promises are
// the limits the SQL enforces.
//
// The keys match exactly what kunity.member_withdraw_atomic reads out of
// kunity.org_settings (see supabase/migrations/live-2026-11-30/06_withdrawal_settings.sql).
// If you rename a key here, rename it there too or the console will silently
// write settings the database never looks at.

export const WITHDRAWAL_KEYS = {
  enabled: 'withdraw.enabled',
  maxPerTxn: 'withdraw.max_per_txn',
  maxPerDay: 'withdraw.max_per_day',
  maxPerDayCount: 'withdraw.max_per_day_count',
  timezone: 'withdraw.timezone',
} as const;

export type WithdrawalSettingKey = (typeof WITHDRAWAL_KEYS)[keyof typeof WITHDRAWAL_KEYS];

// These MUST stay in step with the fallbacks in file 06's _setting_* helpers.
export const WITHDRAWAL_DEFAULTS = {
  enabled: false,          // a SACCO must opt IN; absence means "not offered"
  maxPerTxn: 500_000,
  maxPerDay: 2_000_000,
  maxPerDayCount: 5,
  timezone: 'Africa/Kampala',
} as const;

export interface WithdrawalSettings {
  enabled: boolean;
  maxPerTxn: number;
  maxPerDay: number;
  maxPerDayCount: number;
  timezone: string;
}

export interface ValidationOk<T> { ok: true; value: T }
export interface ValidationErr { ok: false; error: string }
export type Validation<T> = ValidationOk<T> | ValidationErr;

const fail = (error: string): ValidationErr => ({ ok: false, error });

// Upper bounds defend against a typo turning a ceiling into no ceiling at all.
// 1e12 UGX per transaction is far beyond any SACCO's real exposure and well
// inside numeric(38,2).
export const MAX_LIMIT = 1_000_000_000_000;
export const MAX_DAILY_COUNT = 100;

function toNumber(input: unknown): number | null {
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  if (typeof input === 'string' && input.trim() !== '') {
    const t = input.trim();
    // Deliberately aligned with the SQL cast in _setting_num: plain decimals and
    // scientific notation are accepted, but things a human would not mean as a
    // number ('12px', '0x10', '500000 UGX', '1,000') are rejected. If this and
    // _setting_num disagree, the console and the database disagree about what
    // was saved — test/withdrawal-settings-tests.mjs pins the shared cases.
    if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function validateAmount(
  input: unknown,
  label: string,
): Validation<number> {
  const n = toNumber(input);
  if (n === null) return fail(`${label} must be a number.`);
  if (n <= 0) return fail(`${label} must be greater than zero.`);
  if (n > MAX_LIMIT) return fail(`${label} is too large.`);
  if (n !== round2(n)) return fail(`${label} may have at most 2 decimal places.`);
  return { ok: true, value: round2(n) };
}

export function validateTimezone(input: unknown): Validation<string> {
  const tz = typeof input === 'string' ? input.trim() : '';
  if (!tz) return fail('Timezone is required.');
  try {
    // Throws RangeError for an unknown zone in every supported runtime.
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
  } catch {
    return fail('Timezone is not a valid IANA name (for example Africa/Kampala).');
  }
  return { ok: true, value: tz };
}

/**
 * Validate a full settings payload from the console.
 *
 * `enabled` is deliberately NOT accepted here — the switch is written through
 * the separate `set_enabled` action so a bulk save can never flip it.
 */
export function validateWithdrawalSettings(input: unknown): Validation<Omit<WithdrawalSettings, 'enabled'>> {
  const raw = (input ?? {}) as Record<string, unknown>;

  const txn = validateAmount(raw.maxPerTxn, 'Per-transaction limit');
  if (!txn.ok) return txn;

  const day = validateAmount(raw.maxPerDay, 'Daily limit');
  if (!day.ok) return day;

  const countNum = toNumber(raw.maxPerDayCount);
  if (countNum === null) return fail('Daily withdrawal count must be a number.');
  if (countNum < 1) return fail('Daily withdrawal count must be at least 1.');
  if (countNum > MAX_DAILY_COUNT) return fail(`Daily withdrawal count may not exceed ${MAX_DAILY_COUNT}.`);
  if (!Number.isInteger(countNum)) return fail('Daily withdrawal count must be a whole number.');

  const tz = validateTimezone(raw.timezone ?? WITHDRAWAL_DEFAULTS.timezone);
  if (!tz.ok) return tz;

  // The daily ceiling below the per-transaction ceiling is almost always a
  // mistake: it makes the per-transaction limit unreachable. Warn by refusing.
  if (day.value < txn.value) {
    return fail('The daily limit cannot be lower than the per-transaction limit.');
  }

  return {
    ok: true,
    value: {
      maxPerTxn: txn.value,
      maxPerDay: day.value,
      maxPerDayCount: countNum,
      timezone: tz.value,
    },
  };
}
