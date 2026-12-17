// GitHub repo permission levels, lowest to highest.
// The array index is the rank, so comparing two permissions is comparing two numbers.
export const PERMISSION_LEVELS = ["read", "triage", "write", "maintain", "admin"] as const;

export type Permission = (typeof PERMISSION_LEVELS)[number];

export function permissionRank(permission: Permission): number {
  return PERMISSION_LEVELS.indexOf(permission);
}

// True if `actual` is more access than `allowed`.
export function exceeds(actual: Permission, allowed: Permission): boolean {
  return permissionRank(actual) > permissionRank(allowed);
}
