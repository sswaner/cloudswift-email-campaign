/** Header the Reach website proxy sends: the signed-in session's tenant id. */
export const TENANT_HEADER = 'x-cloudswift-tenant-id';

/** Campaigns GSI. Items with no tenant_id are absent from this index. */
export const TENANT_INDEX = 'by-tenant';

export const MAX_TENANT_ID_LENGTH = 128;

/**
 * Accept a single tenant token. Reject blank, over-long, and whitespace or
 * control characters so a header cannot smuggle a second value.
 */
export function normalizeTenantId(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TENANT_ID_LENGTH) return null;
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  if (/\s/.test(trimmed)) return null;
  return trimmed;
}

export function tenantIdFromHeaders(
  headers: Record<string, string | undefined> | null | undefined,
): string | null {
  if (!headers) return null;
  let raw: string | undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === TENANT_HEADER && typeof value === 'string') {
      raw = value;
      break;
    }
  }
  return normalizeTenantId(raw);
}

export type TenantAssignment = 'set' | 'already' | 'skip-other';

/**
 * Backfill decision for one item. Never overwrite an owner that is already
 * a different tenant.
 */
export function decideTenantAssignment(current: unknown, target: string): TenantAssignment {
  if (current === undefined || current === null || current === '') return 'set';
  if (current === target) return 'already';
  return 'skip-other';
}

/**
 * Child rows written before backfill have no tenant_id. Those stay visible
 * to the campaign owner. A row stamped for someone else is hidden.
 */
export function visibleToTenant(item: Record<string, unknown>, tenantId: string): boolean {
  const owner = item.tenant_id;
  if (owner === undefined || owner === null || owner === '') return true;
  return owner === tenantId;
}
