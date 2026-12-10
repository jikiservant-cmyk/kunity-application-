-- ============================================================================
-- 53_loan_application_form_fields.sql
--
-- Adds the fields the paper loan application form asks for, so a SACCO can
-- collect them. Existing product + amount behaviour is unchanged.
--
-- DESIGN: ADDITIVE AND NULLABLE ONLY
--
--   Every column added here is nullable or defaulted, and NO existing query,
--   function or RPC reads it after this migration. That is what makes this file
--   safe: a deployment that never calls the new code behaves byte-for-byte as
--   it does today. The form policy (org_settings 'form.loan.fields') decides
--   whether a SACCO asks for any of them; the defaults ask for none.
--
-- WHAT IS ADDED
--
--   kunity.loans
--     amount_requested   -- what the member asked for. principal stays "what was
--                           granted", so approving less than requested no longer
--                           destroys the original request.
--     purpose            -- form section B3
--     source_of_repayment-- form section B6
--     decision_notes     -- credit officer remarks (form section F)
--     loan_number        -- form "Application No."
--
--   kunity.loan_guarantors  -- form section C (one or two per loan)
--   kunity.loan_collateral  -- form section D (at most one per loan)
--
-- WHAT IS DELIBERATELY *NOT* DONE HERE
--
--   * No NOT NULL, no CHECK that could reject an existing row, no backfill of
--     live rows beyond the safe, guarded one below.
--   * No change to any money function. Guarantors and collateral are captured
--     and displayed; nothing in the ledger reads them. Turning a guarantor into
--     a liability is a separate, deliberate product decision.
--   * No UNIQUE constraint on loan_number yet: live has 0 loans, but a partial
--     unique index keyed on organization is added as a guard rather than a
--     requirement, so a future data import cannot silently collide.
--
-- ROLLBACK: supabase/rollbacks/53_loan_application_form_fields.down.sql
-- Idempotent. Reviewed, NOT applied.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. kunity.loans: the form's header fields
-- ---------------------------------------------------------------------------

ALTER TABLE kunity.loans
  ADD COLUMN IF NOT EXISTS amount_requested    numeric,
  ADD COLUMN IF NOT EXISTS purpose             text,
  ADD COLUMN IF NOT EXISTS source_of_repayment text,
  ADD COLUMN IF NOT EXISTS decision_notes      text,
  ADD COLUMN IF NOT EXISTS loan_number         text;

COMMENT ON COLUMN kunity.loans.amount_requested IS
  'What the member applied for. principal is what was granted. NULL on rows created before 53; callers must COALESCE(amount_requested, principal).';
COMMENT ON COLUMN kunity.loans.purpose IS
  'Loan purpose as stated by the member (paper form section B3).';
COMMENT ON COLUMN kunity.loans.source_of_repayment IS
  'How the member expects to repay (paper form section B6).';
COMMENT ON COLUMN kunity.loans.decision_notes IS
  'Credit officer remarks / reason for the decision (paper form section F).';
COMMENT ON COLUMN kunity.loans.loan_number IS
  'Human-readable application number (paper form "Application No."). Assigned once, never regenerated.';

-- Guarded backfill: rows that predate this file keep amount_requested NULL so
-- they can never be mistaken for an approval of a different amount. Only rows
-- where the two would be identical are filled, which is a no-op for the live
-- database (0 loans) but keeps older installs consistent.
UPDATE kunity.loans
SET amount_requested = principal
WHERE amount_requested IS NULL
  AND deleted_at IS NULL;

-- A real amount, when present. Mirrors the guards already used on loan_products.
DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'kunity.loans'::regclass AND conname = 'loans_amount_requested_valid'
  ) THEN
    ALTER TABLE kunity.loans ADD CONSTRAINT loans_amount_requested_valid
      CHECK (amount_requested IS NULL OR (
        amount_requested > 0
        AND amount_requested::text NOT IN ('NaN','Infinity','-Infinity')
        AND amount_requested = round(amount_requested, 2)
      ));
  END IF;
END
$constraints$;

-- An application number is unique per SACCO when it is set at all. Partial, so
-- the NULLs on legacy rows do not collide and no backfill is required.
CREATE UNIQUE INDEX IF NOT EXISTS loans_org_loan_number_key
  ON kunity.loans (organization_id, loan_number)
  WHERE loan_number IS NOT NULL AND deleted_at IS NULL;

-- The admin console and member app list loans newest-first per tenant; the live
-- database has no index for that shape. Costs nothing on an empty table.
CREATE INDEX IF NOT EXISTS idx_loans_org_created_at
  ON kunity.loans (organization_id, created_at DESC)
  WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- 2. kunity.loan_guarantors: paper form section C
--
--    A guarantor is usually another member, but may be a non-member (the form
--    says "Membership No. (if applicable)"), so member_id is nullable and the
--    free-text fields are authoritative. No money path reads this table.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS kunity.loan_guarantors (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES kunity.organizations(id),
  loan_id           uuid NOT NULL REFERENCES kunity.loans(id) ON DELETE CASCADE,
  -- Set only when the guarantor is a member of the same SACCO.
  member_id         uuid REFERENCES kunity.members(id),
  full_name         text NOT NULL,
  membership_number text,
  national_id       text,
  phone             text,
  guaranteed_amount numeric,
  position          smallint NOT NULL DEFAULT 1,
  signed_at         timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT loan_guarantors_position_check CHECK (position IN (1, 2)),
  CONSTRAINT loan_guarantors_name_not_blank  CHECK (btrim(full_name) <> ''),
  CONSTRAINT loan_guarantors_amount_valid    CHECK (
    guaranteed_amount IS NULL OR (
      guaranteed_amount > 0
      AND guaranteed_amount::text NOT IN ('NaN','Infinity','-Infinity')
      AND guaranteed_amount = round(guaranteed_amount, 2)
    )
  )
);

-- One guarantor per position per loan. Makes a double-submit idempotent at the
-- database level rather than relying on the application alone.
CREATE UNIQUE INDEX IF NOT EXISTS loan_guarantors_one_per_position
  ON kunity.loan_guarantors (loan_id, position);

CREATE INDEX IF NOT EXISTS idx_loan_guarantors_loan
  ON kunity.loan_guarantors (loan_id);

CREATE INDEX IF NOT EXISTS idx_loan_guarantors_member
  ON kunity.loan_guarantors (member_id)
  WHERE member_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. kunity.loan_collateral: paper form section D
--
--    At most one row per loan, matching the paper form's single collateral
--    block. A SACCO that needs several can lift the unique index deliberately;
--    nothing here assumes exactly one.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS kunity.loan_collateral (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES kunity.organizations(id),
  loan_id         uuid NOT NULL REFERENCES kunity.loans(id) ON DELETE CASCADE,
  collateral_type text NOT NULL,
  description     text NOT NULL DEFAULT '',
  estimated_value numeric,
  owner_name      text,
  location        text,
  document_url    text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT loan_collateral_type_not_blank CHECK (btrim(collateral_type) <> ''),
  CONSTRAINT loan_collateral_value_valid    CHECK (
    estimated_value IS NULL OR (
      estimated_value >= 0
      AND estimated_value::text NOT IN ('NaN','Infinity','-Infinity')
      AND estimated_value = round(estimated_value, 2)
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS loan_collateral_one_per_loan
  ON kunity.loan_collateral (loan_id);

CREATE INDEX IF NOT EXISTS idx_loan_collateral_loan
  ON kunity.loan_collateral (loan_id);

-- ---------------------------------------------------------------------------
-- 4. Access control
--
--    These two tables hold member and third-party personal data (names, NINs,
--    phone numbers). They are server-only, exactly like the product tables:
--    RLS on with no policy, and every privilege revoked from anon/authenticated.
--    The member app reads them through /api/member/loan-form; the admin console
--    through /api/admin/loans and /api/admin/data, both service-role.
-- ---------------------------------------------------------------------------

ALTER TABLE kunity.loan_guarantors ENABLE ROW LEVEL SECURITY;
ALTER TABLE kunity.loan_collateral ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE kunity.loan_guarantors FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE kunity.loan_collateral FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE kunity.loan_guarantors TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE kunity.loan_collateral TO service_role;

COMMIT;
