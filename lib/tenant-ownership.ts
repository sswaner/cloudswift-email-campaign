/**
 * Customer tenant ownership for the admin API.
 *
 * `tenant_id` is the signed-in Cloudswift tenant (whoami `tenant_id`,
 * trimmed). It is not the stack namespace in `config.tenantName`.
 *
 * Stored ids are trimmed. CHAR(26) padding spaces are not part of the id.
 */

export const TENANT_HEADER_NAME = 'x-cloudswift-tenant-id';

/** Campaigns GSI. Partition key `tenant_id`, sort key `campaign_id`. */
export const CAMPAIGNS_BY_TENANT_INDEX = 'by-tenant';

const TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isValidTenantId(value: string): boolean {
  return TENANT_ID_PATTERN.test(value);
}

export function requireTenantId(
  headers: Record<string, string | undefined> | null | undefined,
): { ok: true; tenantId: string } | { ok: false; error: string } {
  const raw = headerValue(headers, TENANT_HEADER_NAME);
  if (raw === undefined || raw.trim() === '') {
    return { ok: false, error: 'X-Cloudswift-Tenant-Id header is required' };
  }
  const tenantId = raw.trim();
  if (!isValidTenantId(tenantId)) {
    return { ok: false, error: 'X-Cloudswift-Tenant-Id header is invalid' };
  }
  return { ok: true, tenantId };
}

export function headerValue(
  headers: Record<string, string | undefined> | null | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

export function storedTenantId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function withTenantId<T extends Record<string, unknown>>(item: T, tenantId: string | undefined): T {
  if (!tenantId) return item;
  return { ...item, tenant_id: tenantId };
}

export interface TestSendRecord {
  test_send_id?: string;
  tenant_id?: string;
  [key: string]: unknown;
}

export interface PlannedUpdate {
  kind: 'campaign' | 'recipient' | 'batch';
  key: Record<string, string>;
  /** Rewritten campaign test-send list, present only when a send needed an owner. */
  testSends?: TestSendRecord[];
}

export interface BackfillPlan {
  tenantId: string;
  updates: PlannedUpdate[];
  summary: {
    campaignsToAssign: string[];
    campaignsAlreadyAssigned: string[];
    campaignsSkippedOtherTenant: { campaignId: string; tenantId: string }[];
    recipientsToAssign: number;
    recipientsAlreadyAssigned: number;
    recipientsSkippedOtherTenant: number;
    recipientsSkippedOtherCampaign: number;
    batchesToAssign: number;
    batchesAlreadyAssigned: number;
    batchesSkippedOtherTenant: number;
    batchesSkippedOtherCampaign: number;
    testSendsToAssign: number;
    testSendsAlreadyAssigned: number;
    testSendsSkippedOtherTenant: number;
  };
}

export function parseBackfillArgs(argv: string[]): { tenantId: string; apply: boolean } | { error: string } {
  const args = argv.slice(2);
  let apply = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply') {
      apply = true;
      continue;
    }
    if (arg === '--dry-run') {
      apply = false;
      continue;
    }
    if (arg === '--tenant-id') {
      const value = args[i + 1];
      i += 1;
      if (value === undefined) return { error: 'Missing value for --tenant-id' };
      positional.push(value.trim());
      continue;
    }
    if (arg.startsWith('--')) return { error: `Unknown argument ${arg}` };
    positional.push(arg.trim());
  }
  if (positional.length !== 1) {
    return { error: 'Pass exactly one tenant id argument.' };
  }
  const tenantId = positional[0];
  if (!isValidTenantId(tenantId)) {
    return { error: 'Tenant id is invalid. Pass the trimmed whoami tenant id, with no padding spaces.' };
  }
  return { tenantId, apply };
}

export function buildBackfillPlan(input: {
  tenantId: string;
  campaigns: Array<Record<string, unknown>>;
  recipients: Array<Record<string, unknown>>;
  batches: Array<Record<string, unknown>>;
}): BackfillPlan {
  if (!isValidTenantId(input.tenantId)) {
    throw new Error('Tenant id is invalid. Pass the trimmed whoami tenant id, with no padding spaces.');
  }
  const tenantId = input.tenantId;
  const updates: PlannedUpdate[] = [];
  const summary: BackfillPlan['summary'] = {
    campaignsToAssign: [],
    campaignsAlreadyAssigned: [],
    campaignsSkippedOtherTenant: [],
    recipientsToAssign: 0,
    recipientsAlreadyAssigned: 0,
    recipientsSkippedOtherTenant: 0,
    recipientsSkippedOtherCampaign: 0,
    batchesToAssign: 0,
    batchesAlreadyAssigned: 0,
    batchesSkippedOtherTenant: 0,
    batchesSkippedOtherCampaign: 0,
    testSendsToAssign: 0,
    testSendsAlreadyAssigned: 0,
    testSendsSkippedOtherTenant: 0,
  };

  const inScope = new Set<string>();

  for (const campaign of input.campaigns) {
    const campaignId = stringField(campaign, 'campaign_id');
    if (!campaignId) continue;
    const owner = storedTenantId(campaign.tenant_id);
    if (!owner) {
      summary.campaignsToAssign.push(campaignId);
      inScope.add(campaignId);
    } else if (owner === tenantId) {
      summary.campaignsAlreadyAssigned.push(campaignId);
      inScope.add(campaignId);
    } else {
      summary.campaignsSkippedOtherTenant.push({ campaignId, tenantId: owner });
      continue;
    }

    const rewritten = rewriteTestSends(campaign.test_sends, tenantId, summary);
    const needsCampaignWrite = !owner;
    if (needsCampaignWrite || rewritten.changed) {
      updates.push({
        kind: 'campaign',
        key: { campaign_id: campaignId },
        ...(rewritten.changed ? { testSends: rewritten.sends } : {}),
      });
    }
  }

  for (const recipient of input.recipients) {
    const campaignId = stringField(recipient, 'campaign_id');
    const recipientId = stringField(recipient, 'recipient_id');
    if (!campaignId || !recipientId || !inScope.has(campaignId)) {
      summary.recipientsSkippedOtherCampaign += 1;
      continue;
    }
    const owner = storedTenantId(recipient.tenant_id);
    if (!owner) {
      summary.recipientsToAssign += 1;
      updates.push({ kind: 'recipient', key: { campaign_id: campaignId, recipient_id: recipientId } });
    } else if (owner === tenantId) {
      summary.recipientsAlreadyAssigned += 1;
    } else {
      summary.recipientsSkippedOtherTenant += 1;
    }
  }

  for (const batch of input.batches) {
    const listId = stringField(batch, 'list_id');
    const campaignId = stringField(batch, 'campaign_id');
    if (!listId || !campaignId || !inScope.has(campaignId)) {
      summary.batchesSkippedOtherCampaign += 1;
      continue;
    }
    const owner = storedTenantId(batch.tenant_id);
    if (!owner) {
      summary.batchesToAssign += 1;
      updates.push({ kind: 'batch', key: { list_id: listId } });
    } else if (owner === tenantId) {
      summary.batchesAlreadyAssigned += 1;
    } else {
      summary.batchesSkippedOtherTenant += 1;
    }
  }

  return { tenantId, updates, summary };
}

function rewriteTestSends(
  value: unknown,
  tenantId: string,
  summary: BackfillPlan['summary'],
): { changed: boolean; sends: TestSendRecord[] } {
  if (!Array.isArray(value)) return { changed: false, sends: [] };
  let changed = false;
  const sends = value.map((entry) => {
    const send: TestSendRecord = entry && typeof entry === 'object' ? { ...(entry as TestSendRecord) } : {};
    const owner = storedTenantId(send.tenant_id);
    if (!owner) {
      send.tenant_id = tenantId;
      changed = true;
      summary.testSendsToAssign += 1;
    } else if (owner === tenantId) {
      summary.testSendsAlreadyAssigned += 1;
    } else {
      summary.testSendsSkippedOtherTenant += 1;
    }
    return send;
  });
  return { changed, sends };
}

function stringField(item: Record<string, unknown>, name: string): string | undefined {
  const value = item[name];
  return typeof value === 'string' && value.trim() ? value : undefined;
}
