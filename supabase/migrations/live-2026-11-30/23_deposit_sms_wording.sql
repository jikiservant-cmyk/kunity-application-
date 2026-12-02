-- Replace only the exact default previously seeded for Kunity SACCOs.
-- Preserve custom messages and disabled state. Does not send any SMS.
BEGIN;
UPDATE public.sms_templates AS t
SET body = 'UGX {{amount}} has been deposited into your SACCO account. Transaction ID: {{tx_ref}}.',
    updated_at = now()
WHERE t.event_code = 'DEPOSIT_ALERT'
  AND t.body = 'Dear {{first_name}}, your savings deposit of UGX {{amount}} has been credited to your SACCO account. Ref: {{tx_ref}}.'
  AND EXISTS (SELECT 1 FROM kunity.organizations AS o WHERE o.id::text = t.tenant_id);
COMMIT;
