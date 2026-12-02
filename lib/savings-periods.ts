/** Pure reminder calculations. This does not schedule, debit or send SMS.
 * Periods use Uganda time (UTC+3). The SACCO supplies the weekly start day
 * (0=Sunday) or monthly start day (1–31, clamped to the month's last day).
 */
export type SavingsSchedule =
  | { frequency: 'weekly'; startDay: number }
  | { frequency: 'monthly'; startDay: number };

const UGANDA_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function monthlyAnchor(year: number, month: number, day: number): number {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(day, lastDay));
}

/** Half-open interval [start, end); returned Date values represent UTC instants. */
export function savingsPeriod(now: Date, schedule: SavingsSchedule): { start: Date; end: Date } {
  const time = now.getTime();
  if (!Number.isFinite(time)) throw new Error('Invalid date');
  const startDay = schedule.startDay;
  if (!Number.isInteger(startDay)) throw new Error('Invalid period start day');
  const local = new Date(time + UGANDA_OFFSET_MS);
  const today = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  let start: number;
  let end: number;
  if (schedule.frequency === 'weekly') {
    if (startDay < 0 || startDay > 6) throw new Error('Invalid weekly start day');
    const elapsed = (local.getUTCDay() - startDay + 7) % 7;
    start = today - elapsed * DAY_MS;
    end = start + 7 * DAY_MS;
  } else if (schedule.frequency === 'monthly') {
    if (startDay < 1 || startDay > 31) throw new Error('Invalid monthly start day');
    let year = local.getUTCFullYear();
    let month = local.getUTCMonth();
    const currentAnchor = monthlyAnchor(year, month, startDay);
    if (today < currentAnchor) {
      month--;
      if (month < 0) { month = 11; year--; }
    }
    start = monthlyAnchor(year, month, startDay);
    end = monthlyAnchor(year, month + 1, startDay);
  } else {
    throw new Error('Unsupported savings frequency');
  }
  return { start: new Date(start - UGANDA_OFFSET_MS), end: new Date(end - UGANDA_OFFSET_MS) };
}

/** Monetary amounts represented exactly in hundredths of UGX; do not use floats. */
export function savingsMinorUnits(value: string): bigint {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,2})?$/.test(value)) throw new Error('Invalid amount');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * BigInt(100) + BigInt((fraction + '00').slice(0, 2));
}

/**
 * Total only confirmed, posted credits for the specific plan/account supplied
 * by the caller. `credits` MUST be sourced from trusted, deduplicated ledger
 * entries, not pending requests or gross provider amounts. This function does
 * not infer an account from a member or verify database ownership.
 */
export function savingsShortfall(required: string, creditedAmounts: string[]): bigint {
  const target = savingsMinorUnits(required);
  if (target <= BigInt(0)) throw new Error('Contribution must be positive');
  const total = creditedAmounts.reduce((sum, amount) => sum + savingsMinorUnits(amount), BigInt(0));
  return total >= target ? BigInt(0) : target - total;
}
