import { PRIV } from '@hydrooj/common';

export { PRIV };

export type PrivBit = (typeof PRIV)[keyof typeof PRIV];

export function hasPriv(userPriv: number, ...bits: PrivBit[]): boolean {
  if (!userPriv) return false;
  return bits.every((bit) => (userPriv & bit) === bit);
}

export function hasAnyPriv(userPriv: number, ...bits: PrivBit[]): boolean {
  if (!userPriv) return false;
  return bits.some((bit) => (userPriv & bit) === bit);
}

export function isSystemAdmin(userPriv: number): boolean {
  return hasPriv(userPriv, PRIV.PRIV_EDIT_SYSTEM);
}

export function canAccessDomainAdmin(userPriv: number): boolean {
  return hasAnyPriv(userPriv, PRIV.PRIV_EDIT_SYSTEM, PRIV.PRIV_MANAGE_ALL_DOMAIN);
}

/**
 * Best-effort gate for admin-ish UI affordances against the current user.
 * - `systemAdmin`: must hold PRIV_EDIT_SYSTEM.
 * - `domainAdmin`: holds PRIV_EDIT_SYSTEM, PRIV_MANAGE_ALL_DOMAIN, or the
 *   bootstrap-side `role === 'root'`. Custom roles with PERM_EDIT_DOMAIN are
 *   not represented in the bootstrap; users with those roles still see admin
 *   pages directly but won't get the entry chip — acceptable for now.
 * - omitted: visible to anyone (signed in or not).
 */
export type AdminAccessLevel = 'systemAdmin' | 'domainAdmin';

export function canSeeAdminAffordance(user: { priv: number; role?: string; signedIn?: boolean }, required?: AdminAccessLevel): boolean {
  if (!required) return true;
  if (required === 'systemAdmin') return isSystemAdmin(user.priv);
  if (required === 'domainAdmin') {
    return canAccessDomainAdmin(user.priv) || user.role === 'root';
  }
  return false;
}

/** D1：当前域的域角色是内置 teacher。 */
export function isTeacherRole(user: { role?: string | null }): boolean {
  return user.role === 'teacher';
}
