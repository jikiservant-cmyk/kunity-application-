# Round 24 — the `authenticated` role, attacked like a hacker

**Verdict: three rounds of pentesting all attacked `anon` — the role that cannot
log in. The dangerous role is `authenticated`: it is what a real member holds,
anyone gets one by signing up, and the RLS policies are written *for* it, so the
policies are the attack surface. It had never been tested.**

Two real read leaks, both proven live. One is a loaded gun sitting in the schema.

---

## 1. HIGH — plaintext provider credentials readable by any member

`kunity.payment_configs` stores, in plaintext:

```
api_key          text
secret_key       text
webhook_secret   text
```

and its only SELECT policy was:

```sql
payment_configs_select_member_org
  USING (EXISTS (SELECT 1 FROM kunity.members m
                 WHERE m.organization_id = payment_configs.organization_id
                   AND m.id = auth.uid()))
```

That is *"any member of this SACCO may read the SACCO's payment credentials."*

**Proven live** by planting a canary row and reading it back as a plain member:

```sql
SET LOCAL ROLE authenticated;
set_config('request.jwt.claims', '{"sub":"<member>","role":"authenticated"}', true);
SELECT api_key, secret_key, webhook_secret FROM kunity.payment_configs;
-> CANARY-API-KEY-R24 / CANARY-SECRET-R24 / CANARY-WEBHOOK-R24
```

**Why this is worse than a data leak.** `webhook_secret` is exactly what signs
payment notifications. A member holding it can forge a *"this member has paid"*
callback — the one boundary the whole deposit path trusts. That turns a free
signup into the ability to credit arbitrary balances.

**Why it is a loaded gun, not a fired one.** The table holds **zero rows** in
production today. The moment an operator configures a provider through it, every
member of the SACCO can read the keys. That is a latent critical.

**Fix.** Nothing in the app reads this table (no `.from('payment_configs')`
anywhere in `app/` or `lib/`; provider config is env-driven). So:

```sql
REVOKE ALL ON TABLE kunity.payment_configs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE kunity.payment_configs TO service_role;
```

All four policies dropped as well — so a future `GRANT` cannot silently re-open
the table through a policy nobody re-read.

---

## 2. MEDIUM — `journal_entries` was scoped to the whole organization

`journal_entries` has no `member_id` column; it is the header row. The policy was
scoped as tightly as that table alone allowed — which left it org-wide.

**Proven live:** as a member, **17** journal entries visible; only **14** have a
line belonging to that member. Three other members' transaction headers
(descriptions, dates, references) were readable. Descriptions carry operator free
text and `reference` links to payouts and loans, so this is a real enumeration of
a SACCO's transaction history by date.

**Fix** — scope the header by ownership of a line, which is where the member
information actually lives:

```sql
CREATE POLICY journal_entries_select_own_lines ON kunity.journal_entries
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM kunity.journal_lines jl
                 WHERE jl.journal_entry_id = journal_entries.id
                   AND jl.member_id = auth.uid()));
```

Verified: **17 → 14**, exactly the member's own, and the member's real client-side
join in `app/member/page.tsx` still returns all 14 of their rows.

---

## 3. A correction I owe

My first pass this round reported that a member could read **every other member's
ledger lines and balances**. That was **wrong**.

My verification block wrapped the read in `RAISE EXCEPTION`, which rolls the
transaction back — so the read never actually returned rows and I inferred from an
error message instead of a result set. Re-checked properly, as the member:

| Table | Foreign rows visible | Verdict |
|---|---|---|
| `accounts` | 0 of 25 | correctly scoped |
| `journal_lines` | 14, 1 distinct member | correctly scoped |
| `journal_entries` | 17 visible vs 14 owned | **leaks** |

Only the two tables above leak. The retraction is written into the migration file
so it does not get rediscovered as a new finding.

---

## 4. Also checked, which held

| Check | Result |
|---|---|
| Member sets own `cached_balance` to 999999 | `permission denied for table` |
| Member inserts/updates `journal_lines`, `journal_entries` | `permission denied for table` |
| 61 write policies with no matching GRANT | dead but harmless — RLS can only restrict, never grant |
| Triggers sanitising `organization_id` | none exist, but grants stop the write first |
| Views (`v_balance_drift`, `v_account_ledger_balance`, …) | all `security_invoker`, inherit RLS |
| 34 `SECURITY DEFINER` functions | `anon=false`, `authenticated=false` except the allowlisted caller-scoped helper |

---

## 5. Tests

- **`test/member-role-pentest-tests.mjs`** — the first suite that attacks
  `authenticated`. Runs the attacks live via `psql` or the Management API, and
  degrades to source assertions rather than exiting 0 silently.
- **`live-pack-verify` 280/280** — new section 25 asserts the `payment_configs`
  privilege is gone and the `journal_entries` policy keys on `journal_lines`
  ownership rather than organization.
- Also fixed: file 14 was not idempotent (bare `CREATE POLICY` on re-apply),
  caught by the pack's own re-apply check. A migration that fails on second
  application is a migration that blocks a disaster recovery.
- pentest 17/17 · dispatcher 60/60 · e2e 30/30 · contract 65/65 · withdrawal 47/47
  · migrations 8/8 · round10 91/91 · attack 68/68 · money-pentest 27/27 · rls 19/19
  · `tsc` clean.

Database: canary removed, savings 4000, no payouts, zero `anon`-exposed definer
functions.

---

## 6. The pattern, five rounds in

| Round | Role attacked | Found |
|---|---|---|
| 21 | `anon` | forged settlement via a missing REVOKE |
| 22 | `anon` + flow | a fix that stranded money |
| 23 | `anon` + state space | two terminal states overwritable |
| 24 | **`authenticated`** | plaintext credentials + org-wide ledger headers |

Every round until this one tested the role with **no privileges**. Moving to the
role that actually holds a session — the one an attacker gets for free by signing
up — immediately produced a critical.

The uncomfortable generalisation: **I had been testing the perimeter and calling
it the system.** The policies written for real users were never the target.

What I still would not claim:

1. No scheduler on `/api/cron/payouts`, so no live transfer reaches NaJiki.
2. `needs_review` returns still alert nobody.
3. `search_path` on the four `public`-first functions is still unhardened.
4. **`payment_configs` is now unreachable by members, but it still stores
   secrets in plaintext.** If that table is ever used, the right answer is to
   encrypt at rest or store only a reference, not to rely on the policy. Fixing
   the access control does not fix the design.
