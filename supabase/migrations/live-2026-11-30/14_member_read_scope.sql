-- ============================================================================
-- 14. Two read leaks reachable by any member with a login
--
-- Rounds 21-23 attacked `anon`, because that is the role with no login. This
-- round attacked `authenticated` — a real member, which anyone gets by signing
-- up. That is the more dangerous role: the RLS policies are written FOR it, so
-- the policies are the attack surface rather than the grant list.
--
-- I also have to correct something I said while investigating: the first draft of
-- this round's notes claimed a member could read every other member's ledger and
-- balances. That was wrong. `accounts` and `journal_lines` scope correctly to
-- auth.uid(), verified by counting rows as the member. Two tables really do leak,
-- and only two. The wrong claim is called out here so it is not rediscovered.
--
-- ----------------------------------------------------------------------------
-- HOLE 1 (HIGH): payment_configs exposes plaintext provider credentials to every
--               member of the organization.
--
--   The table stores, in plaintext:
--     api_key, secret_key, webhook_secret
--
--   and the only SELECT policy is:
--
--     payment_configs_select_member_org
--       USING (EXISTS (SELECT 1 FROM kunity.members m
--                      WHERE m.organization_id = payment_configs.organization_id
--                        AND m.id = auth.uid()))
--
--   That is "any member of this SACCO may read the SACCO's payment credentials".
--   Proven live by planting a canary row and reading it back AS A MEMBER:
--
--     SET LOCAL ROLE authenticated;
--     set_config('request.jwt.claims', '{"sub":"<member>"}', true);
--     SELECT api_key, secret_key, webhook_secret FROM kunity.payment_configs;
--     -> CANARY-API-KEY-R24 / CANARY-SECRET-R24 / CANARY-WEBHOOK-R24
--
--   The table holds zero rows in production today, which is why this is a loaded
--   gun rather than a fired one: the moment an operator configures a provider
--   through this table, every member of the SACCO can read the API key and the
--   webhook secret, and the webhook secret is exactly what signs payment
--   notifications. Forging a "member has paid" notification becomes trivial.
--
--   Nothing in the app reads this table — grep finds no .from('payment_configs')
--   anywhere in app/ or lib/. Payment configuration is env-driven
--   (NAJIKI_WEBHOOK_SECRET, NAJIKI_API_KEY). So the member-facing role has no
--   business reading it at all.
--
--   Fix: no SELECT for anon or authenticated. service_role keeps full access,
--   because that is how an admin surface would read it if one is ever built.
--   Every existing policy on the table is dropped too, so a future GRANT cannot
--   silently re-open it through a policy nobody re-read.
--
-- ----------------------------------------------------------------------------
-- HOLE 2 (MEDIUM): journal_entries is scoped to the whole organization, so a
--                  member sees the header of every other member's transactions.
--
--   journal_entries_select_member_org:
--     USING (EXISTS (SELECT 1 FROM kunity.members m
--                    WHERE m.organization_id = journal_entries.organization_id
--                      AND m.id = auth.uid()))
--
--   `journal_entries` has no member_id column — it is the header — so the policy
--   was scoped as tightly as that table alone allows. But the table it heads
--   carries the ownership information:
--
--   journal_lines is correctly member-scoped (journal_lines_select_own,
--   member_id = auth.uid()). So the header visibility should be "I have a line in
--   this entry", not "this entry is in my SACCO".
--
--   Proven live: as the member, 17 journal_entries visible; only 14 of them have
--   a line belonging to that member. Three other members' transaction headers
--   (description, dates, references) are readable.
--
--   That matters beyond tidiness: the descriptions carry free text an operator
--   typed ("Payout reversal (payout ...)", member reference notes), and the
--   reference column links to payout/loans. Enumerating a SACCO's whole
--   transaction history by date is a real disclosure.
--
--   Fix: EXISTS a journal_lines row for this entry owned by auth.uid(). The
--   member's own client-side query (app/member/page.tsx) already filters by
--   account_id in their own accounts, so it keeps working and gets stricter.
--
-- WHAT IS NOT CHANGED
--
--   The 61 write policies that have no matching GRANT are left alone. They are
--   dead but harmless: RLS cannot grant a privilege, only restrict one, and
--   `authenticated` has no INSERT/UPDATE/DELETE on any kunity table. Verified:
--   every member write I attempted returned "permission denied for table".
--   Deleting them would be cosmetic churn on live money tables.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. payment_configs: credentials are not member-readable.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS payment_configs_select_member_org ON kunity.payment_configs;
DROP POLICY IF EXISTS payment_configs_insert_member_org ON kunity.payment_configs;
DROP POLICY IF EXISTS payment_configs_update_member_org ON kunity.payment_configs;
DROP POLICY IF EXISTS payment_configs_delete_member_org ON kunity.payment_configs;

REVOKE ALL ON TABLE kunity.payment_configs FROM PUBLIC, anon, authenticated;

-- service_role is what a future admin screen would use. Grant it explicitly
-- rather than relying on a table owner's implicit rights, so the intent is
-- written down.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE kunity.payment_configs TO service_role;

-- ---------------------------------------------------------------------------
-- 2. journal_entries: visible only if this member has a line in the entry.
--
--    Replaces the organization-wide policy. The member's own client query reads
--    journal_lines and joins journal_entries, so anything it can legitimately
--    reach still resolves.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS journal_entries_select_member_org ON kunity.journal_entries;
DROP POLICY IF EXISTS journal_entries_select_own_lines ON kunity.journal_entries;

CREATE POLICY journal_entries_select_own_lines
  ON kunity.journal_entries
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM kunity.journal_lines jl
      WHERE jl.journal_entry_id = journal_entries.id
        AND jl.member_id = auth.uid()
    )
  );

COMMIT;
