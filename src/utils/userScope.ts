import type { User } from '../store/useStore';

/**
 * Devuelve todos los identificadores (username e id en minúsculas) que pertenecen
 * a la red independiente de Sub-Administradores (los propios Sub-Admins y sus vendedores asignados).
 */
export function getSubAdminNetworkIds(users: User[]): Set<string> {
  const subAdmins = users.filter((u) => u.isSubAdmin);
  const subAdminNames = new Set(
    subAdmins.map((u) => (u.username || '').trim().toLowerCase()).filter(Boolean)
  );

  const networkIds = new Set<string>();
  users.forEach((u) => {
    const uname = (u.username || '').trim().toLowerCase();
    const uid = String(u.id || '').trim().toLowerCase();
    const parent = (u.parentAdminId || '').trim().toLowerCase();
    const belongsToSubAdmin = Boolean(u.isSubAdmin) || (Boolean(parent) && subAdminNames.has(parent));
    if (belongsToSubAdmin) {
      if (uname) networkIds.add(uname);
      if (uid) networkIds.add(uid);
    }
  });

  return networkIds;
}

export function isVendorInSet(vendorId: string | null | undefined, idSet: Set<string>): boolean {
  const clean = (vendorId || '').trim().toLowerCase();
  return Boolean(clean && idSet.has(clean));
}
