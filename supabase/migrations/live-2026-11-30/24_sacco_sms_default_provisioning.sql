-- Install defaults only for a tenant that also has a matching Kunity SACCO.
-- The two insert triggers cover either creation order. No existing templates
-- are overwritten and the savings reminder remains disabled. No SMS is sent.
BEGIN;
CREATE OR REPLACE FUNCTION kunity.provision_sacco_sms_defaults(p_tenant_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, kunity, public, pg_temp AS $fn$
BEGIN
  -- Serialize the two provisioning paths for the same identity. The second
  -- trigger can then observe the first transaction under READ COMMITTED.
  PERFORM pg_advisory_xact_lock(hashtextextended('kunity-sms-defaults:' || p_tenant_id, 0));
  IF NOT EXISTS (SELECT 1 FROM kunity.organizations o WHERE o.id::text = p_tenant_id)
     OR NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant_id) THEN
    RETURN;
  END IF;
  INSERT INTO public.sms_templates (tenant_id, event_code, body, is_active)
  SELECT p_tenant_id, v.event_code, v.body, v.is_active FROM (VALUES
    ('WELCOME', 'Hello {{first_name}}, welcome to {{sacco_name}}. Your membership application has been received. Member ID: {{member_id}}.', true),
    ('ACTIVATION_RECEIPT', 'Dear {{first_name}}, we received your membership activation fee of UGX {{amount}}. Ref: {{tx_ref}}. Thank you.', true),
    ('DEPOSIT_ALERT', 'UGX {{amount}} has been deposited into your SACCO account. Transaction ID: {{tx_ref}}.', true),
    ('WITHDRAWAL_REQUESTED', 'Dear {{first_name}}, your withdrawal request of UGX {{amount}} was recorded. Mobile money payout is pending. Ref: {{tx_ref}}.', true),
    ('LOAN_APPLICATION', 'Dear {{first_name}}, we received your loan application for UGX {{loan_amount}}. Your SACCO will review it.', true),
    ('LOAN_APPROVED', 'Dear {{first_name}}, your loan application for UGX {{loan_amount}} has been approved. Disbursement is a separate step.', true),
    ('LOAN_DISBURSED', 'Dear {{first_name}}, your SACCO has credited UGX {{loan_amount}} to your account as your loan.', true),
    ('LOAN_REJECTED', 'Dear {{first_name}}, your loan application for UGX {{loan_amount}} was not approved. Please contact your SACCO for details.', true),
    ('LOAN_REPAYMENT_RECEIPT', 'Dear {{first_name}}, your loan repayment of UGX {{amount}} has been received and applied to your loan. Ref: {{tx_ref}}.', true),
    ('REPAYMENT_RECEIPT', 'Dear {{first_name}}, your loan repayment of UGX {{amount}} was received. Ref: {{tx_ref}}. Thank you.', true),
    ('LOAN_COMPLETED', 'Dear {{first_name}}, your final loan repayment of UGX {{amount}} was received. Your loan is fully paid. Thank you.', true),
    ('LOAN_DUE_SOON', 'Dear {{first_name}}, your loan repayment of UGX {{amount}} is due on {{due_date}}. Please prepare funds in your SACCO account.', true),
    ('LOAN_OVERDUE', 'Dear {{first_name}}, your loan repayment of UGX {{amount}} was due on {{due_date}}. Please contact your SACCO.', true),
    ('SAVINGS_REMINDER', 'Dear {{first_name}}, this is a reminder to save with your SACCO. Please contact your SACCO for details.', false)
  ) AS v(event_code, body, is_active)
  ON CONFLICT (tenant_id, event_code) DO NOTHING;
END;
$fn$;
REVOKE ALL ON FUNCTION kunity.provision_sacco_sms_defaults(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION kunity.on_sacco_sms_identity_created()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, kunity, public, pg_temp AS $fn$
BEGIN
  PERFORM kunity.provision_sacco_sms_defaults(NEW.id::text);
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION kunity.on_sacco_sms_identity_created() FROM PUBLIC;
DROP TRIGGER IF EXISTS sacco_sms_defaults_on_organization ON kunity.organizations;
CREATE TRIGGER sacco_sms_defaults_on_organization AFTER INSERT ON kunity.organizations
FOR EACH ROW EXECUTE FUNCTION kunity.on_sacco_sms_identity_created();
DROP TRIGGER IF EXISTS sacco_sms_defaults_on_tenant ON public.tenants;
CREATE TRIGGER sacco_sms_defaults_on_tenant AFTER INSERT ON public.tenants
FOR EACH ROW EXECUTE FUNCTION kunity.on_sacco_sms_identity_created();
COMMIT;
