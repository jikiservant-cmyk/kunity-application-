'use client';

import AdminConsole from '../../AdminConsole';

/**
 * Admin Settings > Lending
 *
 * The loan application form members fill in, and the savings products behind it.
 *
 * Renders through AdminConsole with `initialTab="tenant"` and a settingsSection,
 * so this page reuses the console's session, permission and organization
 * loading instead of duplicating that logic in a second place. Only the panels
 * belonging to this group render, which is what makes the page short enough to
 * scan.
 */
export default function AdminSettingsLendingPage() {
  return <AdminConsole initialTab="tenant" settingsSection="lending" />;
}
