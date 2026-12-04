/**
 * Assign tenant_id to campaigns that have no owner, and to the recipients,
 * list batches, and test sends that belong to those campaigns.
 *
 * Dry-run by default. This script does not write unless --apply is passed.
 * Do not run it against production until Shawn approves a dry-run.
 *
 * Usage:
 *   CAMPAIGNS_TABLE=... RECIPIENTS_TABLE=... LISTS_TABLE=... \
 *     npx tsx scripts/backfill-campaign-tenant.ts <tenant-id>
 *   npx tsx scripts/backfill-campaign-tenant.ts <tenant-id> --apply
 *
 * TEST_SENDS_TABLE is optional. When it is unset, or the table does not
 * exist yet, test-send rows are reported as skipped and campaigns still
 * proceed.
 *
 * The script prints campaign ids and counts. It does not print addresses,
 * templates, or message bodies.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { decideTenantAssignment, normalizeTenantId, type TenantAssignment } from '../lambda/lib/tenant';

export interface BackfillArgs {
  tenantId: string;
  /** False unless --apply was passed. Dry-run is the default. */
  apply: boolean;
}

export function parseBackfillArgs(argv: string[]): BackfillArgs {
  const tokens = argv.filter((arg) => arg !== '--');
  const apply = tokens.includes('--apply');
  const positional = tokens.filter((arg) => !arg.startsWith('--'));
  if (positional.length !== 1) {
    throw new Error('Usage: backfill-campaign-tenant.ts <tenant-id> [--apply]');
  }
  const tenantId = normalizeTenantId(positional[0]);
  if (!tenantId) {
    throw new Error('tenant-id must be a single non-empty token of at most 128 characters');
  }
  return { tenantId, apply };
}

interface TableConfig {
  campaignsTable: string;
  recipientsTable: string;
  listsTable: string;
  testSendsTable?: string;
}

function requireTableEnv(): TableConfig {
  const campaignsTable = process.env.CAMPAIGNS_TABLE || '';
  const recipientsTable = process.env.RECIPIENTS_TABLE || '';
  const listsTable = process.env.LISTS_TABLE || '';
  if (!campaignsTable || !recipientsTable || !listsTable) {
    throw new Error('Set CAMPAIGNS_TABLE, RECIPIENTS_TABLE, and LISTS_TABLE');
  }
  const testSendsTable = process.env.TEST_SENDS_TABLE || undefined;
  return { campaignsTable, recipientsTable, listsTable, testSendsTable };
}

interface CountBucket {
  set: number;
  already: number;
  skipOther: number;
}

function emptyBucket(): CountBucket {
  return { set: 0, already: 0, skipOther: 0 };
}

function tally(bucket: CountBucket, decision: TenantAssignment): void {
  if (decision === 'set') bucket.set += 1;
  else if (decision === 'already') bucket.already += 1;
  else bucket.skipOther += 1;
}

async function scanAll(
  doc: DynamoDBDocumentClient,
  tableName: string,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new ScanCommand({
        TableName: tableName,
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((page.Items as Record<string, unknown>[]) || []));
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return items;
}

async function queryByPartition(
  doc: DynamoDBDocumentClient,
  tableName: string,
  keyName: string,
  keyValue: string,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: '#k = :v',
        ExpressionAttributeNames: { '#k': keyName },
        ExpressionAttributeValues: { ':v': keyValue },
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((page.Items as Record<string, unknown>[]) || []));
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return items;
}

function isMissingTable(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: string }).name === 'ResourceNotFoundException';
}

function isConditionFailed(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: string }).name === 'ConditionalCheckFailedException';
}

async function assignTenant(
  doc: DynamoDBDocumentClient,
  tableName: string,
  key: Record<string, string>,
  tenantId: string,
  apply: boolean,
): Promise<'set' | 'skip-other'> {
  if (!apply) return 'set';
  try {
    await doc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: key,
        UpdateExpression: 'SET tenant_id = :tenant',
        ConditionExpression: 'attribute_not_exists(tenant_id) OR tenant_id = :empty',
        ExpressionAttributeValues: { ':tenant': tenantId, ':empty': '' },
      }),
    );
    return 'set';
  } catch (err) {
    if (isConditionFailed(err)) return 'skip-other';
    throw err;
  }
}

async function repairPartitionChildren(
  doc: DynamoDBDocumentClient,
  tableName: string,
  keyName: string,
  campaignId: string,
  tenantId: string,
  apply: boolean,
  bucket: CountBucket,
): Promise<void> {
  const rows = await queryByPartition(doc, tableName, 'campaign_id', campaignId);
  for (const row of rows) {
    const decision = decideTenantAssignment(row.tenant_id, tenantId);
    if (decision !== 'set') {
      tally(bucket, decision);
      continue;
    }
    const sortId = row[keyName];
    if (typeof sortId !== 'string' || !sortId) {
      bucket.skipOther += 1;
      continue;
    }
    const wrote = await assignTenant(
      doc,
      tableName,
      { campaign_id: campaignId, [keyName]: sortId },
      tenantId,
      apply,
    );
    tally(bucket, wrote);
  }
}

async function repairBatches(
  rows: Record<string, unknown>[],
  doc: DynamoDBDocumentClient,
  tableName: string,
  campaignId: string,
  tenantId: string,
  apply: boolean,
  bucket: CountBucket,
): Promise<void> {
  for (const row of rows) {
    if (row.campaign_id !== campaignId) continue;
    const decision = decideTenantAssignment(row.tenant_id, tenantId);
    if (decision !== 'set') {
      tally(bucket, decision);
      continue;
    }
    const listId = row.list_id;
    if (typeof listId !== 'string' || !listId) {
      bucket.skipOther += 1;
      continue;
    }
    const wrote = await assignTenant(doc, tableName, { list_id: listId }, tenantId, apply);
    tally(bucket, wrote);
  }
}

export async function runBackfill(doc: DynamoDBDocumentClient, tables: TableConfig, args: BackfillArgs): Promise<void> {
  const campaigns = emptyBucket();
  const recipients = emptyBucket();
  const batches = emptyBucket();
  const testSends = emptyBucket();
  const assignedIds: string[] = [];
  const skippedOtherIds: string[] = [];

  const campaignRows = await scanAll(doc, tables.campaignsTable);
  const listRows = await scanAll(doc, tables.listsTable);
  let testSendTableMissing = false;
  for (const row of campaignRows) {
    const campaignId = row.campaign_id;
    if (typeof campaignId !== 'string' || !campaignId) {
      campaigns.skipOther += 1;
      continue;
    }
    const decision = decideTenantAssignment(row.tenant_id, args.tenantId);
    if (decision === 'skip-other') {
      campaigns.skipOther += 1;
      skippedOtherIds.push(campaignId);
      continue;
    }
    if (decision === 'set') {
      const wrote = await assignTenant(
        doc,
        tables.campaignsTable,
        { campaign_id: campaignId },
        args.tenantId,
        args.apply,
      );
      tally(campaigns, wrote);
      if (wrote === 'set') assignedIds.push(campaignId);
      else skippedOtherIds.push(campaignId);
      if (wrote === 'skip-other') continue;
    } else {
      tally(campaigns, 'already');
    }
    await repairPartitionChildren(
      doc,
      tables.recipientsTable,
      'recipient_id',
      campaignId,
      args.tenantId,
      args.apply,
      recipients,
    );
    await repairBatches(listRows, doc, tables.listsTable, campaignId, args.tenantId, args.apply, batches);
    if (tables.testSendsTable && !testSendTableMissing) {
      try {
        await repairPartitionChildren(
          doc,
          tables.testSendsTable,
          'test_send_id',
          campaignId,
          args.tenantId,
          args.apply,
          testSends,
        );
      } catch (err) {
        if (!isMissingTable(err)) throw err;
        testSendTableMissing = true;
      }
    }
  }

  const mode = args.apply ? 'apply' : 'dry-run';
  console.log(`mode: ${mode}`);
  console.log(`tenant_id: ${args.tenantId}`);
  console.log(
    `campaigns: set=${campaigns.set} already=${campaigns.already} skip_other=${campaigns.skipOther}`,
  );
  console.log(`campaigns_to_assign: ${assignedIds.join(' ') || '(none)'}`);
  console.log(`campaigns_left_alone: ${skippedOtherIds.join(' ') || '(none)'}`);
  console.log(
    `recipients: set=${recipients.set} already=${recipients.already} skip_other=${recipients.skipOther}`,
  );
  console.log(`batches: set=${batches.set} already=${batches.already} skip_other=${batches.skipOther}`);
  console.log(
    `test_sends: set=${testSends.set} already=${testSends.already} skip_other=${testSends.skipOther}`,
  );
  if (!tables.testSendsTable || testSendTableMissing) {
    console.log('test_sends_table: not configured, skipped');
  }
  if (!args.apply) {
    console.log('Dry run only. No items were written. Re-run with --apply after Shawn approves.');
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1] || '';
  return entry.endsWith('backfill-campaign-tenant.ts') || entry.endsWith('backfill-campaign-tenant.js');
}

async function main(): Promise<void> {
  const args = parseBackfillArgs(process.argv.slice(2));
  const tables = requireTableEnv();
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' }));
  await runBackfill(doc, tables, args);
}

if (isDirectRun()) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
