-- Add explicit contribution amounts without inventing obligations for existing
-- members or changing any current plan. NULL means terms not configured yet.
-- Deploy before the application changes; this migration does not enable reminders.
BEGIN;
ALTER TABLE kunity.savings_products
  ADD COLUMN IF NOT EXISTS contribution_amount numeric;
ALTER TABLE kunity.savings_products
  DROP CONSTRAINT IF EXISTS savings_products_deposit_frequency_check;
ALTER TABLE kunity.savings_products
  ADD CONSTRAINT savings_products_deposit_frequency_check
    CHECK (deposit_frequency IN ('weekly', 'monthly'));
ALTER TABLE kunity.savings_products
  DROP CONSTRAINT IF EXISTS savings_products_contribution_amount_check;
ALTER TABLE kunity.savings_products
  ADD CONSTRAINT savings_products_contribution_amount_check
    CHECK (contribution_amount IS NULL OR (contribution_amount > 0 AND contribution_amount < 1000000000000000 AND contribution_amount = round(contribution_amount, 2)));
COMMENT ON COLUMN kunity.savings_products.contribution_amount IS
  'Required contribution per deposit_frequency period; NULL means not configured, never infer a legacy obligation.';
COMMIT;
