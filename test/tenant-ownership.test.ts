import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DataLayer } from '../lib/constructs/data-layer';
import { lexaraConfig } from '../lib/config';
import { buildBackfillPlan, parseBackfillArgs, requireTenantId } from '../lib/tenant-ownership';

test('campaign table gains a tenant index without changing keys', () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'TenantSchema');
  new DataLayer(stack, 'Data', { config: lexaraConfig });
  const template = Template.fromStack(stack);

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    KeySchema: [{ AttributeName: 'campaign_id', KeyType: 'HASH' }],
    GlobalSecondaryIndexes: Match.arrayWith([
      Match.objectLike({
        IndexName: 'by-tenant',
        KeySchema: [
          { AttributeName: 'tenant_id', KeyType: 'HASH' },
          { AttributeName: 'campaign_id', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      }),
    ]),
  });

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    KeySchema: [
      { AttributeName: 'campaign_id', KeyType: 'HASH' },
      { AttributeName: 'recipient_id', KeyType: 'RANGE' },
    ],
  });

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    KeySchema: [{ AttributeName: 'list_id', KeyType: 'HASH' }],
  });

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    KeySchema: [
      { AttributeName: 'tenant_id', KeyType: 'HASH' },
      { AttributeName: 'identity_id', KeyType: 'RANGE' },
    ],
  });

  const tables = template.findResources('AWS::DynamoDB::Table');
  const campaigns = Object.values(tables).find((resource) =>
    (resource as { Properties: { KeySchema: { AttributeName: string }[] } }).Properties.KeySchema.some(
      (key) => key.AttributeName === 'campaign_id',
    ) &&
    (resource as { Properties: { KeySchema: { AttributeName: string }[] } }).Properties.KeySchema.length === 1,
  ) as { Properties: { KeySchema: unknown[]; GlobalSecondaryIndexes: { IndexName: string }[] } };
  expect(campaigns.Properties.KeySchema).toEqual([{ AttributeName: 'campaign_id', KeyType: 'HASH' }]);
  expect(campaigns.Properties.GlobalSecondaryIndexes.map((index) => index.IndexName)).toEqual(['by-tenant']);
});

test('tenant header is required, trimmed, and not taken from anywhere else', () => {
  expect(requireTenantId(undefined)).toEqual({
    ok: false,
    error: 'X-Cloudswift-Tenant-Id header is required',
  });
  expect(requireTenantId({ 'x-api-key': 'secret' })).toEqual({
    ok: false,
    error: 'X-Cloudswift-Tenant-Id header is required',
  });
  expect(requireTenantId({ 'X-Cloudswift-Tenant-Id': '   ' })).toEqual({
    ok: false,
    error: 'X-Cloudswift-Tenant-Id header is required',
  });
  expect(requireTenantId({ 'x-cloudswift-tenant-id': 'tenant/a' })).toEqual({
    ok: false,
    error: 'X-Cloudswift-Tenant-Id header is invalid',
  });
  expect(requireTenantId({ 'X-Cloudswift-Tenant-Id': '  tenant-a  ' })).toEqual({
    ok: true,
    tenantId: 'tenant-a',
  });
  expect(requireTenantId({ 'x-cloudswift-tenant-id': '01ARZ3NDEKTSV4RRFFQ69G5FAV' })).toEqual({
    ok: true,
    tenantId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  });
});

test('backfill args stay dry-run unless apply is explicit', () => {
  expect(parseBackfillArgs(['node', 'script', 'tenant-a'])).toEqual({ tenantId: 'tenant-a', apply: false });
  expect(parseBackfillArgs(['node', 'script', '--tenant-id', 'tenant-a', '--dry-run'])).toEqual({
    tenantId: 'tenant-a',
    apply: false,
  });
  expect(parseBackfillArgs(['node', 'script', '  tenant-a  ', '--apply'])).toEqual({
    tenantId: 'tenant-a',
    apply: true,
  });
  expect(parseBackfillArgs(['node', 'script'])).toMatchObject({ error: expect.any(String) });
  expect(parseBackfillArgs(['node', 'script', 'tenant a'])).toMatchObject({ error: expect.any(String) });
  expect(parseBackfillArgs(['node', 'script', '--apply'])).toMatchObject({ error: expect.any(String) });
});

test('backfill plan assigns only unowned rows and leaves other tenants alone', () => {
  const plan = buildBackfillPlan({
    tenantId: 'tenant-a',
    campaigns: [
      {
        campaign_id: 'owned-none',
        name: 'Legacy',
        test_sends: [{ test_send_id: 'ts-1', to: 'person@example.com' }],
      },
      {
        campaign_id: 'owned-a',
        tenant_id: 'tenant-a',
        test_sends: [{ test_send_id: 'ts-2', tenant_id: 'tenant-a' }],
      },
      {
        campaign_id: 'owned-b',
        tenant_id: 'tenant-b',
        test_sends: [{ test_send_id: 'ts-3', to: 'other@example.com' }],
      },
      { campaign_id: 'blank', tenant_id: '   ' },
    ],
    recipients: [
      { campaign_id: 'owned-none', recipient_id: 'r1', email: 'a@example.com' },
      { campaign_id: 'owned-none', recipient_id: 'r2', tenant_id: 'tenant-b', email: 'b@example.com' },
      { campaign_id: 'owned-a', recipient_id: 'r3' },
      { campaign_id: 'owned-b', recipient_id: 'r4', email: 'c@example.com' },
      { campaign_id: 'owned-a', recipient_id: 'r5', tenant_id: 'tenant-a' },
    ],
    batches: [
      { list_id: 'batch-none', campaign_id: 'owned-none' },
      { list_id: 'batch-b', campaign_id: 'owned-b', tenant_id: 'tenant-b' },
      { list_id: 'batch-a', campaign_id: 'owned-a', tenant_id: 'tenant-a' },
      { list_id: 'orphan' },
    ],
  });

  expect(plan.summary.campaignsToAssign).toEqual(['owned-none', 'blank']);
  expect(plan.summary.campaignsAlreadyAssigned).toEqual(['owned-a']);
  expect(plan.summary.campaignsSkippedOtherTenant).toEqual([{ campaignId: 'owned-b', tenantId: 'tenant-b' }]);
  expect(plan.summary.recipientsToAssign).toBe(2);
  expect(plan.summary.recipientsSkippedOtherTenant).toBe(1);
  expect(plan.summary.recipientsAlreadyAssigned).toBe(1);
  expect(plan.summary.batchesToAssign).toBe(1);
  expect(plan.summary.batchesAlreadyAssigned).toBe(1);
  expect(plan.summary.testSendsToAssign).toBe(1);
  expect(plan.summary.testSendsAlreadyAssigned).toBe(1);
  expect(plan.summary.testSendsSkippedOtherTenant).toBe(0);

  const campaignIds = plan.updates.filter((update) => update.kind === 'campaign').map((update) => update.key.campaign_id);
  expect(campaignIds).toEqual(['owned-none', 'blank']);
  expect(plan.updates.find((update) => update.key.campaign_id === 'owned-none')?.testSends).toEqual([
    { test_send_id: 'ts-1', to: 'person@example.com', tenant_id: 'tenant-a' },
  ]);
  expect(plan.updates.filter((update) => update.kind === 'recipient').map((update) => update.key.recipient_id)).toEqual(['r1', 'r3']);
  expect(plan.updates.filter((update) => update.kind === 'batch').map((update) => update.key.list_id)).toEqual(['batch-none']);
  expect(JSON.stringify(plan.updates)).not.toContain('owned-b');
  expect(JSON.stringify(plan.updates)).not.toContain('r2');
  expect(JSON.stringify(plan.updates)).not.toContain('r4');
  expect(JSON.stringify(plan.summary)).not.toContain('person@example.com');
});
