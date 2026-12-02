// lib/sms-templates.ts

export const SMS_EVENTS = {
  WELCOME: 'WELCOME',
  DEPOSIT_ALERT: 'DEPOSIT_ALERT',
  ACTIVATION_RECEIPT: 'ACTIVATION_RECEIPT',
  WITHDRAWAL_REQUESTED: 'WITHDRAWAL_REQUESTED',
  LOAN_APPLICATION: 'LOAN_APPLICATION',
  LOAN_APPROVED: 'LOAN_APPROVED',
  LOAN_DISBURSED: 'LOAN_DISBURSED',
  LOAN_REJECTED: 'LOAN_REJECTED',
  LOAN_REPAYMENT_RECEIPT: 'LOAN_REPAYMENT_RECEIPT',
  REPAYMENT_RECEIPT: 'REPAYMENT_RECEIPT',
  LOAN_COMPLETED: 'LOAN_COMPLETED',
  LOAN_DUE_SOON: 'LOAN_DUE_SOON',
  LOAN_OVERDUE: 'LOAN_OVERDUE',
  SAVINGS_REMINDER: 'SAVINGS_REMINDER',
  BROADCAST: 'BROADCAST',
} as const;

export type SmsEventType = keyof typeof SMS_EVENTS;

// Only expose values actually supplied by each dispatch path. A template with
// an unavailable variable would otherwise be delivered with literal braces.
export const EVENT_PLACEHOLDERS: Record<SmsEventType, string[]> = {
  WELCOME: ['{{first_name}}', '{{member_id}}', '{{sacco_name}}'],
  DEPOSIT_ALERT: ['{{first_name}}', '{{amount}}', '{{tx_ref}}', '{{payment_type}}'],
  ACTIVATION_RECEIPT: ['{{first_name}}', '{{amount}}', '{{tx_ref}}'],
  WITHDRAWAL_REQUESTED: ['{{first_name}}', '{{amount}}', '{{new_balance}}', '{{tx_ref}}'],
  LOAN_APPLICATION: ['{{first_name}}', '{{loan_amount}}'],
  LOAN_APPROVED: ['{{first_name}}', '{{loan_amount}}'],
  LOAN_DISBURSED: ['{{first_name}}', '{{loan_amount}}'],
  LOAN_REJECTED: ['{{first_name}}', '{{loan_amount}}', '{{reason}}'],
  LOAN_REPAYMENT_RECEIPT: ['{{first_name}}', '{{amount}}', '{{tx_ref}}', '{{payment_type}}'],
  REPAYMENT_RECEIPT: ['{{first_name}}', '{{amount}}', '{{principal}}', '{{interest}}', '{{new_balance}}', '{{tx_ref}}'],
  LOAN_COMPLETED: ['{{first_name}}', '{{amount}}', '{{principal}}', '{{interest}}', '{{new_balance}}', '{{tx_ref}}'],
  LOAN_DUE_SOON: ['{{first_name}}', '{{amount}}', '{{due_date}}', '{{days_overdue}}'],
  LOAN_OVERDUE: ['{{first_name}}', '{{amount}}', '{{due_date}}', '{{days_overdue}}'],
  // Reserved for the future scheduler; never enables sending by itself.
  SAVINGS_REMINDER: ['{{first_name}}', '{{amount}}', '{{plan_name}}', '{{period}}', '{{sacco_name}}'],
  BROADCAST: ['{{first_name}}', '{{sacco_name}}'],
};

/**
 * Validates a template string against the allowed placeholders for its event type.
 * Returns an array of invalid placeholders found.
 */
export function validateTemplatePlaceholders(eventType: SmsEventType, template: string): string[] {
  const allowedPlaceholders = EVENT_PLACEHOLDERS[eventType] || [];
  
  // Find all placeholders in the template matching {{anything}}
  const foundPlaceholdersMatch = template.match(/\{\{([^}]+)\}\}/g) || [];
  
  const invalidPlaceholders: string[] = [];

  for (const placeholder of foundPlaceholdersMatch) {
    if (!allowedPlaceholders.includes(placeholder)) {
      invalidPlaceholders.push(placeholder);
    }
  }

  return invalidPlaceholders;
}

/**
 * Helper to replace placeholders in a template with actual data values safely.
 * Supports both snake_case and camelCase forms (e.g. {{first_name}} and {{firstName}}).
 */
export function interpolateTemplate(template: string, data: Record<string, string | number>): string {
  let result = template;
  
  // Expand data to have both camelCase and snake_case equivalents
  const normalizedData: Record<string, string | number> = { ...data };
  for (const [key, value] of Object.entries(data)) {
    // snake_case to camelCase
    const camelKey = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
    if (!(camelKey in normalizedData)) {
      normalizedData[camelKey] = value;
    }
    // camelCase to snake_case
    const snakeKey = key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
    if (!(snakeKey in normalizedData)) {
      normalizedData[snakeKey] = value;
    }
  }

  // SECURITY (pentest 2026-10-13): substitute in ONE pass. The old per-key replacement
  // re-expanded placeholders that came from values, so a name such as "{{tx_ref}}" was
  // filled in with another field's value.
  return result.replace(/\{\{([^{}]+)\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(normalizedData, key)
      ? String(normalizedData[key] ?? '')
      : match
  );
}
