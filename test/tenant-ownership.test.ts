import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as cdk from 'aws-cdk-lib/core';
import { DataLayer } from '../lib/constructs/data-layer';
import { lexaraConfig } from '../lib/config';
import { decideTenantAssignment, normalizeTenantId, tenantIdFromHeaders, visibleToTenant } from '../lambda/lib/tenant';
import { parseBackfillArgs, runBackfill } from '../scripts/backfill-campaign-tenant';

test('tenant header is a single token', () => {
  expect(normalizeTenantId(' tenant-a ')).toBe('tenant-a');
  expect(normalizeTenantId('')).toBeNull();
  expect(normalizeTenantId('   ')).toBeNull();
  expect(normalizeTenantId('a b')).toBeNull();
  expect(normalizeTenantId('a\nb')).toBeNull();
  expect(normalizeTenantId('x'.repeat(129))).toBeNull();
  expect(tenantIdFromHeaders({ 'X-Cloudswift-Tenant-Id': 'tenant-a' })).toBe('tenant-a');
  expect(tenantIdFromHeaders({ 'x-cloudswift-tenant-id': 'tenant-a' })).toBe('tenant-a');
  expect(tenantIdFromHeaders({})).toBeNull();
});

test('backfill never reassigns a different owner and is dry-run by default', () => {
  expect(decideTenantAssignment(undefined, 'tenant-a')).toBe('set');
  expect(decideTenantAssignment('', 'tenant-a')).toBe('set');
  expect(decideTenantAssignment('tenant-a', 'tenant-a')).toBe('already');
  expect(decideTenantAssignment('tenant-b', 'tenant-a')).toBe('skip-other');
  expect(parseBackfillArgs(['tenant-a'])).toEqual({ tenantId: 'tenant-a', apply: false });
  expect(parseBackfillArgs(['--apply', 'tenant-a'])).toEqual({ tenantId: 'tenant-a', apply: true });
  expect(() => parseBackfillArgs([])).toThrow(/Usage/);
  expect(() => parseBackfillArgs(['--apply'])).toThrow(/Usage/);
  expect(() => parseBackfillArgs(['tenant-a', 'tenant-b'])).toThrow(/Usage/);
});

test('child rows without an owner stay visible only as unstamped rows', () => {
  expect(visibleToTenant({ status: 'QUEUED' }, 'tenant-a')).toBe(true);
  expect(visibleToTenant({ tenant_id: 'tenant-a' }, 'tenant-a')).toBe(true);
  expect(visibleToTenant({ tenant_id: 'tenant-b' }, 'tenant-a')).toBe(false);
});

test('backfill dry-run writes nothing and apply skips another tenant', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  const campaigns = [
    { campaign_id: 'c1' },
    { campaign_id: 'c2', tenant_id: 'tenant-b' },
    { campaign_id: 'c3', tenant_id: 'tenant-a' },
  ];
  const lists = [
    { list_id: 'b1', campaign_id: 'c1' },
    { list_id: 'b2', campaign_id: 'c2', tenant_id: 'tenant-b' },
  ];
  const recipients: Record<string, Record<string, unknown>[]> = {
    c1: [{ campaign_id: 'c1', recipient_id: 'r1' }, { campaign_id: 'c1', recipient_id: 'r-other', tenant_id: 'tenant-b' }],
    c3: [{ campaign_id: 'c3', recipient_id: 'r3', tenant_id: 'tenant-a' }],
  };
  const sends: { name: string; input: { TableName?: string; Key?: Record<string, string> } }[] = [];

  const doc = {
    send: async (cmd: { constructor: { name: string }; input: { TableName?: string; Key?: Record<string, string>; ExpressionAttributeValues?: Record<string, string> } }) => {
      sends.push({ name: cmd.constructor.name, input: cmd.input });
      if (cmd.constructor.name === 'ScanCommand' && cmd.input.TableName === 'campaigns') return { Items: campaigns };
      if (cmd.constructor.name === 'ScanCommand' && cmd.input.TableName === 'lists') return { Items: lists };
      if (cmd.constructor.name === 'QueryCommand') {
        const id = cmd.input.ExpressionAttributeValues?.[':v'] || '';
        return { Items: recipients[id] || [] };
      }
      return {};
    },
  } as unknown as DynamoDBDocumentClient;

  const tables = { campaignsTable: 'campaigns', recipientsTable: 'recipients', listsTable: 'lists', testSendsTable: 'test-sends' };

  sends.length = 0;
  await runBackfill(doc, tables, { tenantId: 'tenant-a', apply: false });
  expect(sends.some((call) => call.name === 'UpdateCommand')).toBe(false);
  expect(log.mock.calls.map((args) => args.join(' ')).join('\n')).toContain('Dry run only');

  sends.length = 0;
  await runBackfill(doc, tables, { tenantId: 'tenant-a', apply: true });
  const updates = sends.filter((call) => call.name === 'UpdateCommand').map((call) => call.input.Key);
  expect(updates).toEqual([
    { campaign_id: 'c1' },
    { campaign_id: 'c1', recipient_id: 'r1' },
    { list_id: 'b1' },
  ]);
  expect(JSON.stringify(updates)).not.toContain('c2');
  expect(JSON.stringify(updates)).not.toContain('tenant-b');
  expect(JSON.stringify(updates)).not.toContain('r-other');
  expect(JSON.stringify(updates)).not.toContain('b2');
  log.mockRestore();
});

test('campaign ownership schema adds an index and a new table without changing keys', () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'Schema', {
    env: { account: '000000000000', region: 'us-east-1' },
  });
  new DataLayer(stack, 'Data', { config: lexaraConfig });
  const template = Template.fromStack(stack);

  const tables = template.findResources('AWS::DynamoDB::Table');
  const campaigns = Object.values(tables).find(
    (resource) => (resource as { Properties: { TableName: string } }).Properties.TableName === 'lexara-campaigns',
  ) as { Properties: { KeySchema: unknown; GlobalSecondaryIndexes: { IndexName: string; KeySchema: unknown; Projection: { ProjectionType: string } }[] } };
  expect(campaigns.Properties.KeySchema).toEqual([{ AttributeName: 'campaign_id', KeyType: 'HASH' }]);
  const index = campaigns.Properties.GlobalSecondaryIndexes.find((entry) => entry.IndexName === 'by-tenant');
  expect(index?.KeySchema).toEqual([
    { AttributeName: 'tenant_id', KeyType: 'HASH' },
    { AttributeName: 'campaign_id', KeyType: 'RANGE' },
  ]);
  expect(index?.Projection.ProjectionType).toBe('ALL');

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'lexara-test-sends',
    KeySchema: [
      { AttributeName: 'campaign_id', KeyType: 'HASH' },
      { AttributeName: 'test_send_id', KeyType: 'RANGE' },
    ],
    GlobalSecondaryIndexes: Match.arrayWith([Match.objectLike({ IndexName: 'by-tenant' })]),
  });

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'lexara-recipients',
    KeySchema: [
      { AttributeName: 'campaign_id', KeyType: 'HASH' },
      { AttributeName: 'recipient_id', KeyType: 'RANGE' },
    ],
  });
});
