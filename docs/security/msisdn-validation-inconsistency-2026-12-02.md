# Phone validation disagrees between the admin console and the member app

**Status:** recorded, not changed. Needs a product decision.
**Date:** 2026-12-02

## The disagreement

Two different rules decide whether a Ugandan mobile-money number is valid.

| Where | Rule | Accepts |
|---|---|---|
| Member app, auth, member API (`isLocalUgandanMsisdn`) | `^0[0-9]{9}$` | any network prefix: 070…, 074…, 076… |
| Admin console SMS purchase (`isValidMomo`) | `^(?:\+?256|0)7\d{8}$` | **07 only** |

Both live in the same product. A member can register a 074 number and withdraw
to it, but the admin cannot buy SMS credit from that same number.

The error message is identical in both places — "must be exactly 10 digits
starting with 0 (e.g. 0772123456)" — so an admin with a 074 number is told a
number that looks fine is invalid.

## Why this was not silently "fixed"

The obvious move is to make them agree. Both directions are wrong to apply
without a decision:

- **Relax the console to 0-9** — matches the member rule, and matches what the
  server route already mirror-validates. But if the SMS top-up path genuinely
  cannot pay out to a 074 number, this would let admins past a check that
  exists for a reason, and they would find out after the money moved.
- **Tighten the member rule to 07** — would reject numbers that work today,
  for existing members, on a live money path.

## What to check before changing anything

1. Whether NaJiki accepts non-07 Ugandan MSISDNs for collections and payouts.
   The console comment claims 07-only; the member path has been running on the
   looser rule.
2. Whether any live member or admin actually has a non-07 number:

```sql
select count(*) from kunity.members
 where phone is not null and phone !~ '^0?7';

select count(*) from sacco.profiles
 where phone is not null and phone !~ '^0?7';
```

3. Which rule the payout dispatcher applies downstream
   (`lib/payments/payout-dispatcher.ts`).

## Recommendation

If NaJiki accepts 0-prefixed numbers generally, relax `isValidMomo` to use
`isLocalUgandanMsisdn` and delete the duplicate regex — that removes the
disagreement and the second copy at the same time.

If NaJiki really is 07-only, the member path is the one that is wrong, and that
is a bigger change: it would need a migration-safe rollout, because existing
members may already hold numbers that would become invalid.

Do not change one side without the other.
