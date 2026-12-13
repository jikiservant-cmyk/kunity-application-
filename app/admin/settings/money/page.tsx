'use client';

import AdminConsole from '../../AdminConsole';

/**
 * Admin Settings > Money
 *
 * What members may withdraw, and the per-transaction and per-day ceilings that apply.
 *
 * Renders through AdminConsole with `initialTab="tenant"` and a settingsSection,
 * so this page reuses the console's session, permission and organization
 * loading instead of duplicating that logic in a second place. Only the panels
 * belonging to this group render, which is what makes the page short enough to
 * scan.
 */
export default function AdminSettingsMoneyPage() {
  return <AdminConsole initialTab="tenant" settingsSection="money" />;
}
