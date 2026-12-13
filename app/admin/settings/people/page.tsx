'use client';

import AdminConsole from '../../AdminConsole';

/**
 * Admin Settings > People
 *
 * Staff accounts for this SACCO and exactly what each person is allowed to do.
 *
 * Renders through AdminConsole with `initialTab="tenant"` and a settingsSection,
 * so this page reuses the console's session, permission and organization
 * loading instead of duplicating that logic in a second place. Only the panels
 * belonging to this group render, which is what makes the page short enough to
 * scan.
 */
export default function AdminSettingsPeoplePage() {
  return <AdminConsole initialTab="tenant" settingsSection="people" />;
}
