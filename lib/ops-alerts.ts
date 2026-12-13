import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Operational alerting for money that needs a human.
 *
 * WHY
 *
 *   Round 25 made refused settlements and stuck payouts *visible*
 *   (kunity.v_payouts_needing_review, money.payout_settlement_refused rows in
 *   audit_events). Visible in a table nobody reads is still invisible. This is
 *   the piece that says out loud "someone must look at this".
 *
 * HOW, AND WHY IT IS DELIBERATELY DUMB
 *
 *   Two sinks, both optional:
 *     1. A structured console line prefixed `[ALERT]`. Every log collector
 *        (Vercel, Cloud Run, Fly, journald) picks this up and it needs no
 *        configuration to work at all.
 *     2. An HTTPS webhook (OPS_ALERT_WEBHOOK) for Slack/Discord/anything that
 *        accepts a JSON POST. This is what actually pages a person.
 *
 *   There is no retry, no queue and no dependency. An alerting failure must
 *   never fail the operation that raised it — a cron run that already moved
 *   money must not roll back because Slack was down. Every path here swallows
 *   its own errors, like lib/audit-logger.
 *
 * DELIBERATELY NOT INCLUDED
 *
 *   No email, no SMS. SMS costs the SACCO real money per message and an alert
 *   loop that fails can bill for its own failure. A webhook plus a log line is
 *   enough to page someone, and it cannot run up a bill.
 */

/**
 * Re-alert an unresolved condition, but not on every tick.
 *
 * WHY THIS IS NEEDED
 *
 *   checkMoneyHealth runs every few minutes. A condition that needs a human —
 *   an unreconcilable payout, say — used to be reported once per invocation and
 *   therefore every few minutes, which trains people to ignore it. Worse, on a
 *   deployment where the scheduler is not wired the check never ran at all and
 *   nothing was said for 18 hours.
 *
 *   This throttles by code so a standing problem is repeated on a human cadence
 *   (hours), not a machine one (minutes), and the FIRST occurrence always
 *   pages. In-process state only: a cold start re-pages, which is correct for
 *   something that still needs a human.
 */
const ALERT_REPEAT_MS = 6 * 60 * 60 * 1000;
const lastAlertedAt = new Map<string, number>();

/** Exposed for tests: forget which alerts have fired. */
export function resetAlertThrottle(): void {
  lastAlertedAt.clear();
}

function shouldAlertNow(code: string, now: number): boolean {
  const last = lastAlertedAt.get(code);
  if (last !== undefined && now - last < ALERT_REPEAT_MS) return false;
  if (lastAlertedAt.size > 500) lastAlertedAt.clear();
  lastAlertedAt.set(code, now);
  return true;
}

export type AlertSeverity = 'info' | 'warning' | 'critical';

export interface OpsAlert {
  severity: AlertSeverity;
  /** Short machine-ish code, e.g. 'payouts_need_review'. */
  code: string;
  /** One line a human can act on. */
  message: string;
  /** Optional structured context. Must not contain secrets. */
  details?: Record<string, unknown>;
}

/** Emit one alert. Never throws. Returns whether the webhook accepted it. */
export async function raiseAlert(alert: OpsAlert): Promise<boolean> {
  const line = `[ALERT] ${alert.severity.toUpperCase()} ${alert.code}: ${alert.message}`;

  // 1. Always log. If severity is critical use console.error so it is not lost
  //    behind an info-level log filter.
  try {
    const log = alert.severity === 'critical' ? console.error : console.warn;
    log(line, alert.details ?? '');
  } catch {
    /* a broken console must not break the caller */
  }

  // 2. Optional webhook.
  const url = (process.env.OPS_ALERT_WEBHOOK || '').trim();
  if (!url) return false;
  // Only https: an http webhook would put operational detail on the wire in
  // clear text. Refuse rather than silently downgrade.
  if (!/^https:\/\//i.test(url)) {
    console.warn('[ALERT] OPS_ALERT_WEBHOOK is not https; refusing to send.');
    return false;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: line,
        severity: alert.severity,
        code: alert.code,
        message: alert.message,
        details: alert.details ?? {},
        at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface MoneyWatchResult {
  needsReview: number;
  oldestPendingAgeSeconds: number | null;
  /** Rows nothing will ever resolve on its own. A human must act. */
  unreconcilable: number;
  /** Provider paid but the row could not be written. Must never be re-sent. */
  unrecorded: number;
  staleClaimed: number;
  oldestUnreconcilableAgeSeconds: number | null;
  /** Alerts raised by this check, for the cron response. */
  raised: string[];
}

/**
 * Read kunity.payout_queue_health() and alert on anything a human must act on.
 *
 * Thresholds are deliberately conservative: a payout that has sat pending for
 * more than 15 minutes is already abnormal (the withdrawal route dispatches
 * inline, and a scheduler — where one is configured — runs every few minutes),
 * and any needs_review row is by definition money that did not go out cleanly.
 */
export async function checkMoneyHealth(
  db: SupabaseClient,
  opts: { ageThresholdSeconds?: number } = {}
): Promise<MoneyWatchResult> {
  const threshold = opts.ageThresholdSeconds ?? 15 * 60;
  const result: MoneyWatchResult = {
    needsReview: 0,
    oldestPendingAgeSeconds: null,
    unreconcilable: 0,
    unrecorded: 0,
    staleClaimed: 0,
    oldestUnreconcilableAgeSeconds: null,
    raised: [],
  };

  let health: any = null;
  try {
    const { data, error } = await db.schema('kunity').rpc('payout_queue_health');
    if (error) throw new Error(error.message);
    health = typeof data === 'string' ? JSON.parse(data) : data;
  } catch (err) {
    // Not being able to read health is itself worth a warning, but it is not
    // proof that money is stuck.
    await raiseAlert({
      severity: 'warning',
      code: 'payout_health_unavailable',
      message: 'Could not read kunity.payout_queue_health(). Stuck payouts are unmonitored.',
      details: { error: (err as Error)?.message ?? String(err) },
    });
    result.raised.push('payout_health_unavailable');
    return result;
  }

  if (!health || typeof health !== 'object') return result;

  const needsReview = Number(health.needs_review ?? 0) || 0;
  const age = health.oldest_pending_age_seconds;
  result.needsReview = needsReview;
  result.oldestPendingAgeSeconds = age === null || age === undefined ? null : Number(age);

  // An unreconcilable payout gets its own, louder alert. It is not "delayed";
  // no amount of waiting fixes it, and the member may be debited and unpaid.
  // Reporting it only inside the needs_review total let it sit unnoticed behind
  // rows that were about to resolve themselves.
  const unreconcilable = Number(health.unreconcilable ?? 0) || 0;
  const unrecorded = Number(health.unrecorded ?? 0) || 0;
  result.unrecorded = unrecorded;
  result.staleClaimed = Number(health.stale_claimed ?? 0) || 0;
  const unreconcilableAge = health.oldest_unreconcilable_age_seconds;
  result.unreconcilable = unreconcilable;
  result.oldestUnreconcilableAgeSeconds =
    unreconcilableAge === null || unreconcilableAge === undefined ? null : Number(unreconcilableAge);

  if (unreconcilable > 0) {
    // This state is terminal: no waiting, retrying or polling resolves it. Only
    // a human comparing NaJiki's record with the member's phone can. So it keeps
    // alerting until the row leaves the view, at a cadence that stays noticeable
    // (see shouldAlertNow) instead of one that is ignored.
    const ageHours =
      result.oldestUnreconcilableAgeSeconds === null
        ? null
        : Math.round((result.oldestUnreconcilableAgeSeconds / 3600) * 10) / 10;

    if (shouldAlertNow('payouts_unreconcilable', Date.now())) {
      await raiseAlert({
        severity: 'critical',
        code: 'payouts_unreconcilable',
        message:
          `${unreconcilable} payout(s) have no provider reference and can never be reconciled ` +
          `automatically. The member may have been debited without being paid` +
          `${ageHours !== null ? ` (oldest: ${ageHours}h ago)` : ''}. ` +
          `Check each member's phone and NaJiki's record, then reverse deliberately if unpaid.`,
        details: {
          unreconcilable,
          oldest_age_seconds: result.oldestUnreconcilableAgeSeconds,
          oldest_age_hours: ageHours,
          view: 'kunity.v_payouts_needing_review',
          // A standing alarm that has been ignored is not just stale information,
          // it is money that has been missing for a day. Say so.
          overdue: ageHours !== null && ageHours >= 24,
        },
      });
      result.raised.push('payouts_unreconcilable');
    }
  }

  if (result.staleClaimed > 0) {
    await raiseAlert({
      severity: 'critical',
      code: 'payouts_stale_claimed',
      message: `${result.staleClaimed} payout(s) were claimed over 15 minutes ago without a recorded outcome. Do not resend or reverse until the provider confirms the outcome.`,
      details: { stale_claimed: result.staleClaimed, view: 'kunity.v_payouts_needing_review' },
    });
    result.raised.push('payouts_stale_claimed');
  }

  if (unrecorded > 0) {
    await raiseAlert({
      severity: 'critical',
      code: 'payouts_paid_but_unrecorded',
      message:
        `${unrecorded} payout(s) were PAID by the provider but the record could not be written. ` +
        `Do NOT re-send these: the member already has the money. Correct each row by hand ` +
        `against its provider reference, then mark it sent.`,
      details: { unrecorded, view: 'kunity.v_payouts_needing_review' },
    });
    result.raised.push('payouts_paid_but_unrecorded');
  }

  if (needsReview > 0) {
    await raiseAlert({
      severity: 'critical',
      code: 'payouts_need_review',
      message:
        `${needsReview} payout(s) need a human: either a refusal that arrived after ` +
        `settlement, or a send whose outcome is unknown. Money may be stranded.`,
      details: { needs_review: needsReview, health },
    });
    result.raised.push('payouts_need_review');
  }

  if (result.oldestPendingAgeSeconds !== null && result.oldestPendingAgeSeconds > threshold) {
    await raiseAlert({
      severity: 'warning',
      code: 'payouts_pending_too_long',
      // Do not claim the dispatcher "runs every minute". On 2026-12-03 it did
      // not run at all: no scheduler was ever wired to /api/cron/tick, so a
      // real withdrawal sat pending with attempts = 0 and this text would have
      // sent an operator looking for a failing job that did not exist. State
      // what is actually observed — the row is old and unclaimed — and let the
      // attempts count say whether anything ever tried.
      message:
        `Oldest pending payout is ${Math.round(result.oldestPendingAgeSeconds / 60)} minute(s) old. ` +
        `A pending payout means the member has been debited and not paid. Check ` +
        `kunity.withdrawal_payouts.attempts: 0 means nothing has ever tried to send it ` +
        `(no scheduler on /api/cron/tick, or the withdrawal predates inline dispatch); ` +
        `a non-zero count means a send is failing.`,
      details: { oldest_pending_age_seconds: result.oldestPendingAgeSeconds, threshold },
    });
    result.raised.push('payouts_pending_too_long');
  }

  return result;
}
