'use client';

import React from 'react';
import Link from 'next/link';
import {
  Wallet,
  BanknoteArrowDown,
  Users,
  Building2,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react';
import styles from './SettingsTabs.module.css';

/**
 * Settings is split into five tabs.
 *
 * WHY IT WAS ONE PAGE
 *   /admin/settings used to render every panel in a single scroll: account
 *   security, staff, savings products, loan form, withdrawals, join link and
 *   tenant identifiers. Seven unrelated concerns with no navigation, so finding
 *   one of them meant scrolling until you recognised it.
 *
 * WHY THESE FIVE
 *   Grouped by the question an admin is answering, not by which component
 *   renders the panel:
 *
 *     Money     — what this SACCO may move, and who may move it
 *     Lending   — the loan form and the savings products behind it
 *     People    — staff accounts and permissions
 *     SACCO     — identity, join link, and the NaJiki API credentials
 *     Security  — your own sign-in
 *
 *   Real routes, not client-side tabs, so a page can be bookmarked and linked
 *   ("send the admin the Lending page"). Each route renders ONE group, which is
 *   what makes the page short enough to scan.
 */
export type SettingsTabKey = 'money' | 'lending' | 'people' | 'sacco' | 'security';

export const SETTINGS_TABS: {
  key: SettingsTabKey;
  label: string;
  href: string;
  Icon: LucideIcon;
}[] = [
  { key: 'money', label: 'Money', href: '/admin/settings/money', Icon: BanknoteArrowDown },
  { key: 'lending', label: 'Lending', href: '/admin/settings/lending', Icon: Wallet },
  { key: 'people', label: 'People', href: '/admin/settings/people', Icon: Users },
  { key: 'sacco', label: 'SACCO', href: '/admin/settings/sacco', Icon: Building2 },
  { key: 'security', label: 'Security', href: '/admin/settings/security', Icon: ShieldCheck },
];

export function SettingsTabs({ current }: { current: SettingsTabKey }) {
  return (
    <nav aria-label="Settings sections" className={styles.nav}>
      {SETTINGS_TABS.map(({ key, label, href, Icon }) => {
        const active = key === current;
        return (
          <Link
            key={key}
            href={href}
            aria-current={active ? 'page' : undefined}
            className={active ? `${styles.tab} ${styles.tabActive}` : styles.tab}
          >
            <Icon size={16} strokeWidth={1.9} aria-hidden="true" />
            <span>{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}

export default SettingsTabs;
