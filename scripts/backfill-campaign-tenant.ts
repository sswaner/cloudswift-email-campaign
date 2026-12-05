/**
 * Assign existing campaigns, recipients, batches, and recorded test sends
 * to one tenant.
 *
 * Dry-run by default. This script does not write unless --apply is passed.
 * Do not pass --apply until Shawn approves the data change.
 *
 * Usage:
 *   npx tsx scripts/backfill-campaign-tenant.ts <tenant-id>
 *   npx tsx scripts/backfill-campaign-tenant.ts <tenant-id> --apply
 *
 * <tenant-id> is the trimmed whoami tenant id (no CHAR(26) padding spaces).
 *
 * Requires CAMPAIGNS_TABLE, RECIPIENTS_TABLE, and LISTS_TABLE.
 * Reads those tables in both modes. --apply updates only rows with no owner,
 * or rows already owned by this same tenant that still have unowned test sends.
 * Rows owned by a different tenant are left unchanged.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { buildBackfillPlan, parseBackfillArgs, type PlannedUpdate } from '../lib/tenant-ownership';

const region = process.env.AWS_REGION || 'us-east-1';
const campaignsTable = process.env.CAMPAIGNS_TABLE || '';
const recipientsTable = process.env.RECIPIENTS_TABLE || '';
const listsTable = process.env.LISTS_TABLE || '';

function isConditionalCheckFailed(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: string }).name === 'ConditionalCheckFailedException';
}

async function scanAll(
  ddb: DynamoDBDocumentClient,
  tableName: string,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const result = await ddb.send(new ScanCommand({
      TableName: tableName,
      ExclusiveStartKey: startKey,
    }));
    items.push(...(result.Items ?? []));
    startKey = result.LastEvaluatedKey;
  } while (startKey);
  return items;
}

async function applyUpdate(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  update: PlannedUpdate,
  tenantId: string,
): Promise<'updated' | 'skipped'> {
  const values: Record<string, unknown> = {
    ':t': tenantId,
    ':empty': '',
    ':now': new Date().toISOString(),
  };
  let updateExpression = 'SET tenant_id = :t, updated_at = :now';
  if (update.testSends) {
    updateExpression += ', test_sends = :sends';
    values[':sends'] = update.testSends;
  }
  try {
    await ddb.send(new UpdateCommand({
      TableName: tableName,
      Key: update.key,
      UpdateExpression: updateExpression,
      ConditionExpression: 'attribute_not_exists(tenant_id) OR tenant_id = :empty OR tenant_id = :t',
      ExpressionAttributeValues: values,
    }));
    return 'updated';
  } catch (err) {
    if (isConditionalCheckFailed(err)) return 'skipped';
    throw err;
  }
}

function tableFor(update: PlannedUpdate): string {
  if (update.kind === 'campaign') return campaignsTable;
  if (update.kind === 'recipient') return recipientsTable;
  return listsTable;
}

async function main() {
  const parsed = parseBackfillArgs(process.argv);
  if ('error' in parsed) {
    console.error(parsed.error);
    console.error('Usage: npx tsx scripts/backfill-campaign-tenant.ts <tenant-id> [--apply]');
    process.exit(1);
  }
  if (!campaignsTable || !recipientsTable || !listsTable) {
    console.error('Set CAMPAIGNS_TABLE, RECIPIENTS_TABLE, and LISTS_TABLE');
    process.exit(1);
  }

  const mode = parsed.apply ? 'APPLY' : 'DRY RUN';
  console.log(`${mode}. Tenant ${parsed.tenantId}.`);
  if (!parsed.apply) {
    console.log('No items will be written. Pass --apply only after Shawn approves.');
  } else {
    console.log('Writing tenant ownership for unowned rows.');
  }

  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const [campaigns, recipients, batches] = await Promise.all([
    scanAll(ddb, campaignsTable),
    scanAll(ddb, recipientsTable),
    scanAll(ddb, listsTable),
  ]);
  const plan = buildBackfillPlan({
    tenantId: parsed.tenantId,
    campaigns,
    recipients,
    batches,
  });
  const { summary } = plan;
  console.log(JSON.stringify({
    campaignsToAssign: summary.campaignsToAssign.length,
    campaignIdsToAssign: summary.campaignsToAssign,
    campaignsAlreadyAssigned: summary.campaignsAlreadyAssigned.length,
    campaignsSkippedOtherTenant: summary.campaignsSkippedOtherTenant.length,
    recipientsToAssign: summary.recipientsToAssign,
    recipientsAlreadyAssigned: summary.recipientsAlreadyAssigned,
    recipientsSkippedOtherTenant: summary.recipientsSkippedOtherTenant,
    recipientsSkippedOtherCampaign: summary.recipientsSkippedOtherCampaign,
    batchesToAssign: summary.batchesToAssign,
    batchesAlreadyAssigned: summary.batchesAlreadyAssigned,
    batchesSkippedOtherTenant: summary.batchesSkippedOtherTenant,
    batchesSkippedOtherCampaign: summary.batchesSkippedOtherCampaign,
    testSendsToAssign: summary.testSendsToAssign,
    testSendsAlreadyAssigned: summary.testSendsAlreadyAssigned,
    testSendsSkippedOtherTenant: summary.testSendsSkippedOtherTenant,
    writes: plan.updates.length,
  }, null, 2));

  if (!parsed.apply) {
    console.log('Dry run complete. No writes.');
    return;
  }

  let updated = 0;
  let skipped = 0;
  for (const update of plan.updates) {
    const result = await applyUpdate(ddb, tableFor(update), update, parsed.tenantId);
    if (result === 'updated') updated += 1;
    else skipped += 1;
  }
  console.log(JSON.stringify({ updated, skipped }, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
