// Kunity staff roles and their server-enforced capabilities.
//
// IMPORTANT: public.admin_profiles.role is the only authoritative role source.
// User metadata is client-writable and must never be used for authorization.
//
// Existing admin routes call verifyAdminAndTenant() without a permission and
// therefore remain full-admin-only. A route must opt in to a narrower staff
// permission explicitly, which keeps adding a role from silently opening every
// admin endpoint.

export const FULL_ADMIN_ROLES = ['sacco_admin', 'super_admin', 'system_admin'] as const;

// Roles that may enter /admin. `sacco_admin` is the SACCO owner/administrator;
// the others are staff positions created by that administrator.
export const STAFF_ROLES = [
  'sacco_admin',
  'super_admin',
  'system_admin',
  'loan_officer',
  'cashier',
  'auditor',
] as const;

// Roles a SACCO administrator may assign through the staff-management API.
// Deliberately excludes every full-admin role.
export const INVITABLE_STAFF_ROLES = ['loan_officer', 'cashier', 'auditor'] as const;

export type StaffRole = (typeof STAFF_ROLES)[number];
export type InvitableStaffRole = (typeof INVITABLE_STAFF_ROLES)[number];

export type AdminPermission =
  | 'console:view'
  | 'account:security'
  | 'members:manage'
  | 'loans:review'
  | 'loans:disburse'
  | 'reports:export'
  | 'settings:manage'
  | 'staff:manage'
  | 'sms:manage';

const FULL_ADMIN_PERMISSIONS: readonly AdminPermission[] = [
  'console:view',
  'account:security',
  'members:manage',
  'loans:review',
  'loans:disburse',
  'reports:export',
  'settings:manage',
  'staff:manage',
  'sms:manage',
];

const ROLE_PERMISSIONS: Record<string, readonly AdminPermission[]> = {
  sacco_admin: FULL_ADMIN_PERMISSIONS,
  super_admin: FULL_ADMIN_PERMISSIONS,
  system_admin: FULL_ADMIN_PERMISSIONS,
  loan_officer: ['console:view', 'account:security', 'loans:review', 'reports:export'],
  cashier: ['console:view', 'account:security', 'loans:disburse', 'reports:export'],
  auditor: ['console:view', 'account:security', 'reports:export'],
};

export const STAFF_ROLE_LABELS: Record<InvitableStaffRole, string> = {
  loan_officer: 'Loan Officer',
  cashier: 'Cashier',
  auditor: 'Auditor',
};

export function isFullAdminRole(role: string | null | undefined): boolean {
  return !!role && (FULL_ADMIN_ROLES as readonly string[]).includes(role);
}

export function isStaffRole(role: string | null | undefined): role is StaffRole {
  return !!role && (STAFF_ROLES as readonly string[]).includes(role);
}

export function isInvitableStaffRole(role: string | null | undefined): role is InvitableStaffRole {
  return !!role && (INVITABLE_STAFF_ROLES as readonly string[]).includes(role);
}

export function hasAdminPermission(
  role: string | null | undefined,
  permission: AdminPermission
): boolean {
  if (!role) return false;
  return (ROLE_PERMISSIONS[role] || []).includes(permission);
}

export function permissionsForRole(role: string | null | undefined): AdminPermission[] {
  if (!role) return [];
  return [...(ROLE_PERMISSIONS[role] || [])];
}

/** The workspace a successfully authenticated account belongs in. */
export function landingPathForRole(role: string | null | undefined): '/admin' | '/member' {
  return isStaffRole(role) ? '/admin' : '/member';
}