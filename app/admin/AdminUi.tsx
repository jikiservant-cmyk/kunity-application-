'use client';

import type { ButtonHTMLAttributes, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import styles from './AdminUi.module.css';

export { styles as adminUiStyles };

type AdminPageHeaderProps = {
  eyebrow: string;
  title: string;
  description: string;
  children?: ReactNode;
};

export function AdminPageHeader({ eyebrow, title, description, children }: AdminPageHeaderProps) {
  return (
    <header className={styles.pageHeader}>
      <div className={styles.pageTitle}>
        <div className={styles.eyebrow}>
          <span className={styles.eyebrowDot} aria-hidden="true" />
          {eyebrow}
        </div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {children && <div className={styles.headerActions}>{children}</div>}
    </header>
  );
}

type AdminPanelProps = {
  title: string;
  description?: string;
  eyebrow?: string;
  icon?: LucideIcon;
  action?: ReactNode;
  children: ReactNode;
  body?: 'padded' | 'flush';
  footer?: ReactNode;
  ariaLabel?: string;
};

export function AdminPanel({
  title,
  description,
  eyebrow,
  icon: Icon,
  action,
  children,
  body = 'padded',
  footer,
  ariaLabel,
}: AdminPanelProps) {
  return (
    <section className={styles.panel} aria-label={ariaLabel}>
      <div className={styles.panelHeader}>
        {Icon && (
          <span className={styles.panelIcon} aria-hidden="true">
            <Icon size={19} strokeWidth={1.8} />
          </span>
        )}
        <div className={styles.panelHeading}>
          {eyebrow && <div className={styles.panelEyebrow}>{eyebrow}</div>}
          <h2>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        {action && <div className={styles.panelHeaderAction}>{action}</div>}
      </div>
      <div className={body === 'flush' ? styles.panelBodyCompact : styles.panelBody}>
        {children}
      </div>
      {footer && <div className={styles.panelFooter}>{footer}</div>}
    </section>
  );
}

type AdminButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'dangerSolid' | 'success' | 'ghost';
  size?: 'default' | 'small';
};

export function AdminButton({
  variant = 'primary',
  size = 'default',
  className = '',
  type = 'button',
  ...props
}: AdminButtonProps) {
  const variantClass = {
    primary: styles.buttonPrimary,
    secondary: styles.buttonSecondary,
    danger: styles.buttonDanger,
    dangerSolid: styles.buttonDangerSolid,
    success: styles.buttonSuccess,
    ghost: styles.buttonGhost,
  }[variant];
  return (
    <button
      type={type}
      className={`${styles.button} ${variantClass} ${size === 'small' ? styles.buttonSmall : ''} ${className}`}
      {...props}
    />
  );
}

type BadgeTone = 'info' | 'success' | 'warning' | 'danger' | 'neutral';

export function AdminBadge({
  tone = 'neutral',
  dot = false,
  children,
}: {
  tone?: BadgeTone;
  dot?: boolean;
  children: ReactNode;
}) {
  const toneClass = {
    info: styles.badgeInfo,
    success: styles.badgeSuccess,
    warning: styles.badgeWarning,
    danger: styles.badgeDanger,
    neutral: styles.badgeNeutral,
  }[tone];
  return (
    <span className={`${styles.badge} ${toneClass}`}>
      {dot && <span className={styles.badgeDot} aria-hidden="true" />}
      {children}
    </span>
  );
}