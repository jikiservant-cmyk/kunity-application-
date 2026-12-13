import { redirect } from 'next/navigation';

/**
 * /admin/settings is now a directory of five groups rather than one long page.
 *
 * The bare path redirects rather than rendering everything: keeping the old
 * all-in-one view here would put the seven-panel scroll back as the default
 * landing experience, which is the thing that made settings hard to search.
 * `AdminConsole` still supports rendering every section at once (it is what
 * `settingsSection === undefined` does), so nothing is lost — this route simply
 * is not the place for it.
 *
 * Money is the default because it is the group an admin most often opens and
 * the one where a wrong assumption costs money.
 */
export default function AdminSettingsIndexPage() {
  redirect('/admin/settings/money');
}
