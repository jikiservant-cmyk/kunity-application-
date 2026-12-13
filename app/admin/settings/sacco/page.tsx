'use client';

import AdminConsole from '../../AdminConsole';

/**
 * Admin Settings > SACCO
 *
 * Who this SACCO is, the join link members use, and the NaJiki credential its payments use.
 *
 * Renders through AdminConsole with `initialTab="tenant"` and a settingsSection,
 * so this page reuses the console's session, permission and organization
 * loading instead of duplicating that logic in a second place. Only the panels
 * belonging to this group render, which is what makes the page short enough to
 * scan.
 */
export default function AdminSettingsSACCOPage() {
  return <AdminConsole initialTab="tenant" settingsSection="sacco" />;
}
