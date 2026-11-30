// Pure rules for the activation-sync route. Kept free of I/O so they can be
// tested directly (test/activation-sync-tests.mjs).
//
// Why these exist at all: this route is a SECOND write path that unlocks a
// member's accounts, independent of kunity.process_najiki_webhook(). Migration
// 39 fixed the engine's version of these two bugs; the route still had both.

export type PlanRow = {
  id: string;
  savings_product_id: string | null;
  status: string | null;
  created_at: string;
  account_id?: string | null;
};

// A membership in one of these states must never be handed a working wallet,
// even if it holds a historical successful activation payment. Paying the fee
// was what made it active in the first place; being suspended or closed later
// has to win.
export const NON_ACTIVATABLE_STATUSES = ['suspended', 'closed', 'rejected'] as const;

export function syncBlockReason(memberStatus: string | null | undefined): string | null {
  const s = (memberStatus ?? '').toLowerCase();
  if ((NON_ACTIVATABLE_STATUSES as readonly string[]).includes(s)) {
    return `This membership is ${s} and cannot be activated. Please contact your SACCO.`;
  }
  return null;
}

/**
 * Which savings plans to promote to 'active'.
 *
 * The database has a partial unique index:
 *   member_savings_one_active_per_product
 *     ON (organization_id, member_id, savings_product_id)
 *     WHERE deleted_at IS NULL AND status = 'active'
 *
 * So a blanket "set every row for this member to active" raises a unique
 * violation as soon as the member holds an active row plus a frozen duplicate
 * for the same product — which is a perfectly normal state. That exception
 * surfaced to the browser as a 500 and left the member locked.
 *
 * Rules:
 *   - never touch a row that is already active;
 *   - for each product, do nothing if that product already has an active row;
 *   - otherwise activate exactly the oldest non-active row for that product.
 * NULL savings_product_id is treated as its own group.
 */
export function plansToActivate(plans: PlanRow[]): string[] {
  const groups = new Map<string, PlanRow[]>();
  for (const p of plans) {
    const key = p.savings_product_id ?? '__none__';
    const list = groups.get(key);
    if (list) list.push(p);
    else groups.set(key, [p]);
  }

  const ids: string[] = [];
  for (const list of groups.values()) {
    if (list.some((p) => p.status === 'active')) continue;
    const candidates = list
      .filter((p) => p.status !== 'active')
      .sort((a, b) => {
        const ta = Date.parse(a.created_at);
        const tb = Date.parse(b.created_at);
        if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb;
        return a.id.localeCompare(b.id);
      });
    if (candidates.length) ids.push(candidates[0].id);
  }
  return ids;
}

/**
 * Which accounts to unlock, mirroring kunity.process_najiki_webhook() exactly.
 *
 * The engine unlocks only accounts that are LINKED TO A PLAN IT JUST ACTIVATED
 * (or to an already-active plan). The route used to unlock every account the
 * member owns, which means the two paths disagreed: an account with no plan row
 * behind it was usable through the route and locked through the engine. One
 * definition is better than two, and the engine's is the audited one.
 *
 * Accounts with no plan are deliberately left alone - they are not part of the
 * activation gate the member paid for.
 */
export function accountsToUnlock(plans: PlanRow[], activatedPlanIds: string[]): string[] {
  const activated = new Set(activatedPlanIds);
  const ids = new Set<string>();
  for (const p of plans) {
    if (!p.account_id) continue;
    if (p.status === 'active' || activated.has(p.id)) ids.add(p.account_id);
  }
  return [...ids];
}
