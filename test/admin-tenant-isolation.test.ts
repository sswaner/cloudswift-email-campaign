import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const send = jest.fn();
  const command = (kind: string) => jest.fn((input: unknown) => ({ kind, input }));
  return {
    DynamoDBDocumentClient: { from: () => ({ send }) },
    GetCommand: command('Get'),
    QueryCommand: command('Query'),
    ScanCommand: command('Scan'),
    PutCommand: command('Put'),
    UpdateCommand: command('Update'),
    BatchWriteCommand: command('BatchWrite'),
    __send: send,
  };
});

jest.mock('@aws-sdk/client-sesv2', () => {
  const send = jest.fn();
  return {
    SESv2Client: jest.fn(() => ({ send })),
    SendEmailCommand: jest.fn((input: unknown) => ({ kind: 'SendEmail', input })),
    __send: send,
  };
});

jest.mock('@aws-sdk/client-secrets-manager', () => {
  const send = jest.fn();
  return {
    SecretsManagerClient: jest.fn(() => ({ send })),
    GetSecretValueCommand: jest.fn((input: unknown) => ({ kind: 'GetSecret', input })),
    __send: send,
  };
});

import * as ddb from '@aws-sdk/lib-dynamodb';
import * as ses from '@aws-sdk/client-sesv2';
import * as secrets from '@aws-sdk/client-secrets-manager';
import { handler, resetAuthCacheForTests } from '../lambda/admin/index';

const ddbSend = (ddb as unknown as { __send: jest.Mock }).__send;
const sesSend = (ses as unknown as { __send: jest.Mock }).__send;
const secretsSend = (secrets as unknown as { __send: jest.Mock }).__send;

interface Cmd {
  kind: string;
  input: {
    TableName?: string;
    IndexName?: string;
    Key?: Record<string, string>;
    Item?: Record<string, unknown>;
    UpdateExpression?: string;
    ConditionExpression?: string;
    FilterExpression?: string;
    ExpressionAttributeValues?: Record<string, unknown>;
    RequestItems?: Record<string, { PutRequest?: { Item?: Record<string, unknown> } }[]>;
  };
}

const calls: Cmd[] = [];
let lists: Record<string, Record<string, unknown>> = {};
let recipientQueryItems: Record<string, unknown>[] = [];
let scanItems: Record<string, unknown>[] = [];
let returnAllCampaigns = false;

function campaign(id: string, tenant: string | undefined, name: string): Record<string, unknown> {
  return {
    campaign_id: id,
    ...(tenant ? { tenant_id: tenant } : {}),
    name,
    status: 'DRAFT',
    paused: false,
    send_rate_per_minute: 60,
    from_address: 'Sender <sender@example.com>',
    reply_to: 'reply@example.com',
    configuration_set_name: 'example-bulk',
    template: { subject: 'Hello', text: 'Body', html: '<p>Body</p>' },
  };
}

const campaigns: Record<string, Record<string, unknown>> = {
  'camp-a': campaign('camp-a', 'tenant-a', 'Ours'),
  'camp-b': campaign('camp-b', 'tenant-b', 'Theirs'),
  'camp-legacy': campaign('camp-legacy', undefined, 'Legacy'),
};

function request(options: {
  method: string;
  path: string;
  tenant?: string | null;
  apiKey?: string | null;
  headerName?: string;
  body?: unknown;
  query?: Record<string, string>;
}): APIGatewayProxyEventV2 {
  const headers: Record<string, string> = {};
  if (options.apiKey !== null) headers['x-api-key'] = options.apiKey ?? 'test-key';
  if (options.tenant !== null && options.tenant !== undefined) {
    headers[options.headerName || 'x-cloudswift-tenant-id'] = options.tenant;
  }
  return {
    headers,
    rawPath: options.path,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    isBase64Encoded: false,
    queryStringParameters: options.query,
    requestContext: { http: { method: options.method } },
  } as unknown as APIGatewayProxyEventV2;
}

async function call(options: Parameters<typeof request>[0]) {
  const result = (await handler(request(options))) as { statusCode?: number; body?: string };
  return {
    status: result.statusCode,
    body: result.body ? (JSON.parse(result.body) as Record<string, unknown>) : {},
    raw: result as APIGatewayProxyResultV2,
  };
}

beforeAll(() => {
  process.env.ADMIN_API_KEY_SECRET_ARN = 'test-admin-api-key';
  process.env.CAMPAIGNS_TABLE = 'campaigns';
  process.env.RECIPIENTS_TABLE = 'recipients';
  process.env.CONTACTS_TABLE = 'contacts';
  process.env.LISTS_TABLE = 'lists';
  process.env.SUPPRESSION_TABLE = 'suppression';
  process.env.SUBSCRIPTION_LEDGER_TABLE = 'ledger';
  process.env.TEST_SENDS_TABLE = 'test-sends';
  process.env.DEFAULT_CONFIG_SET = 'example-bulk';
});

beforeEach(() => {
  calls.length = 0;
  lists = {};
  recipientQueryItems = [];
  scanItems = [];
  returnAllCampaigns = false;
  resetAuthCacheForTests();
  secretsSend.mockReset();
  secretsSend.mockResolvedValue({ SecretString: 'test-key' });
  sesSend.mockReset();
  sesSend.mockResolvedValue({});
  ddbSend.mockReset();
  ddbSend.mockImplementation(async (cmd: Cmd) => {
    calls.push(cmd);
    if (cmd.kind === 'Get' && cmd.input.TableName === 'campaigns') {
      return { Item: campaigns[cmd.input.Key?.campaign_id || ''] };
    }
    if (cmd.kind === 'Get' && cmd.input.TableName === 'lists') {
      return { Item: lists[cmd.input.Key?.list_id || ''] };
    }
    if (cmd.kind === 'Get' && cmd.input.TableName === 'suppression') return {};
    if (cmd.kind === 'Get' && cmd.input.TableName === 'contacts') {
      return { Item: { contact_id: cmd.input.Key?.contact_id, email_hash: 'abc' } };
    }
    if (cmd.kind === 'Query' && cmd.input.IndexName === 'by-tenant') {
      const tenant = cmd.input.ExpressionAttributeValues?.[':tenant'];
      const items = Object.values(campaigns).filter((item) => returnAllCampaigns || item.tenant_id === tenant);
      return { Items: items };
    }
    if (cmd.kind === 'Query' && cmd.input.IndexName === 'by-status') {
      return { Items: recipientQueryItems, Count: recipientQueryItems.length };
    }
    if (cmd.kind === 'Query') return { Items: [], Count: 0 };
    if (cmd.kind === 'Scan') return { Items: scanItems };
    if (cmd.kind === 'Put' || cmd.kind === 'Update' || cmd.kind === 'BatchWrite') return {};
    throw new Error(`unhandled ${cmd.kind} ${cmd.input.TableName || ''}`);
  });
});

const authedRoutes: { method: string; path: string; body?: unknown }[] = [
  { method: 'GET', path: '/campaigns' },
  { method: 'POST', path: '/campaigns', body: { name: 'New' } },
  { method: 'GET', path: '/campaigns/camp-a' },
  { method: 'PATCH', path: '/campaigns/camp-a', body: { status: 'RUNNING' } },
  { method: 'PATCH', path: '/campaigns/camp-a', body: { send_rate_per_minute: 5 } },
  { method: 'POST', path: '/campaigns/camp-a/test-send', body: { email: 'person@example.com' } },
  { method: 'GET', path: '/campaigns/camp-a/recipients' },
  { method: 'POST', path: '/campaigns/camp-a/recipients', body: { recipients: [{ email: 'person@example.com' }] } },
  { method: 'GET', path: '/campaigns/camp-a/batches/batch-1' },
  { method: 'GET', path: '/contacts/contact-1' },
];

test('a valid key with no tenant header is rejected on every route', async () => {
  for (const route of authedRoutes) {
    calls.length = 0;
    sesSend.mockClear();
    const response = await call({ ...route, tenant: null });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'X-Cloudswift-Tenant-Id header is required' });
    expect(calls).toHaveLength(0);
    expect(sesSend).not.toHaveBeenCalled();
  }
});

test('blank, whitespace, and over-long tenant headers are rejected', async () => {
  for (const tenant of ['', '   ', 'tenant a', 'x'.repeat(129)]) {
    const response = await call({ method: 'GET', path: '/campaigns', tenant });
    expect(response.status).toBe(400);
    expect(ddbSend).not.toHaveBeenCalled();
  }
});

test('missing or wrong API key is unauthorized before the tenant header is considered', async () => {
  const missing = await call({ method: 'GET', path: '/campaigns/camp-b', apiKey: null, tenant: null });
  expect(missing.status).toBe(401);
  const wrong = await call({ method: 'PATCH', path: '/campaigns/camp-b', apiKey: 'nope', tenant: 'tenant-a', body: { status: 'RUNNING' } });
  expect(wrong.status).toBe(401);
  expect(ddbSend).not.toHaveBeenCalled();
  expect(sesSend).not.toHaveBeenCalled();
});

test('list returns only the caller tenant even if the index result is mixed', async () => {
  const listed = await call({ method: 'GET', path: '/campaigns', tenant: 'tenant-a' });
  expect(listed.status).toBe(200);
  const names = (listed.body.campaigns as { name: string; tenant_id: string }[]).map((item) => item.name);
  expect(names).toEqual(['Ours']);
  const query = calls.find((cmd) => cmd.kind === 'Query');
  expect(query?.input.IndexName).toBe('by-tenant');
  expect(query?.input.ExpressionAttributeValues?.[':tenant']).toBe('tenant-a');
  expect(calls.some((cmd) => cmd.kind === 'Scan')).toBe(false);

  calls.length = 0;
  returnAllCampaigns = true;
  const poisoned = await call({ method: 'GET', path: '/campaigns', tenant: 'tenant-a' });
  const poisonedNames = (poisoned.body.campaigns as { name: string }[]).map((item) => item.name);
  expect(poisonedNames).toEqual(['Ours']);
  expect(JSON.stringify(poisoned.body)).not.toContain('Theirs');
  expect(JSON.stringify(poisoned.body)).not.toContain('tenant-b');

  returnAllCampaigns = false;
  const other = await call({ method: 'GET', path: '/campaigns', tenant: 'tenant-b', headerName: 'X-Cloudswift-Tenant-Id' });
  const otherNames = (other.body.campaigns as { campaign_id: string }[]).map((item) => item.campaign_id);
  expect(otherNames).toEqual(['camp-b']);
});

test('get, update, status, rate, test-send, recipients, and batch metrics hide another tenant', async () => {
  const routes: { method: string; path: string; body?: unknown }[] = [
    { method: 'GET', path: '/campaigns/camp-b' },
    { method: 'PATCH', path: '/campaigns/camp-b', body: { status: 'RUNNING' } },
    { method: 'PATCH', path: '/campaigns/camp-b', body: { send_rate_per_minute: 9 } },
    { method: 'PATCH', path: '/campaigns/camp-b', body: { paused: true } },
    { method: 'PATCH', path: '/campaigns/camp-b', body: { name: 'Stolen' } },
    { method: 'POST', path: '/campaigns/camp-b/test-send', body: { email: 'not-an-email' } },
    { method: 'GET', path: '/campaigns/camp-b/recipients' },
    { method: 'POST', path: '/campaigns/camp-b/recipients', body: { recipients: [] } },
    { method: 'GET', path: '/campaigns/camp-b/batches/batch-1' },
    { method: 'GET', path: '/campaigns/missing' },
    { method: 'GET', path: '/campaigns/camp-legacy' },
    { method: 'PATCH', path: '/campaigns/camp-legacy', body: { status: 'RUNNING' } },
  ];
  for (const route of routes) {
    calls.length = 0;
    sesSend.mockClear();
    const response = await call({ ...route, tenant: 'tenant-a' });
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'Campaign not found' });
    expect(JSON.stringify(response.body)).not.toContain('tenant-b');
    expect(JSON.stringify(response.body)).not.toContain('Theirs');
    expect(calls.map((cmd) => cmd.kind)).toEqual(['Get']);
    expect(sesSend).not.toHaveBeenCalled();
  }
});

test('the owner can read a campaign and cannot read one with no owner', async () => {
  const owned = await call({ method: 'GET', path: '/campaigns/camp-a', tenant: 'tenant-a' });
  expect(owned.status).toBe(200);
  expect(owned.body.name).toBe('Ours');
  expect(owned.body.tenant_id).toBe('tenant-a');
  expect(owned.body.metrics).toBeDefined();

  const legacy = await call({ method: 'GET', path: '/campaigns/camp-legacy', tenant: 'tenant-a' });
  expect(legacy.status).toBe(404);
});

test('create stamps the header tenant and ignores a body tenant', async () => {
  const created = await call({
    method: 'POST',
    path: '/campaigns',
    tenant: 'tenant-a',
    body: { campaign_id: 'camp-new', name: 'New', tenant_id: 'tenant-b' },
  });
  expect(created.status).toBe(201);
  const put = calls.find((cmd) => cmd.kind === 'Put');
  expect(put?.input.Item?.tenant_id).toBe('tenant-a');
  expect(put?.input.Item?.campaign_id).toBe('camp-new');
  expect(put?.input.ConditionExpression).toBe('attribute_not_exists(campaign_id)');
  expect(JSON.stringify(put?.input.Item)).not.toContain('tenant-b');

  ddbSend.mockImplementation(async (cmd: Cmd) => {
    calls.push(cmd);
    if (cmd.kind === 'Put') {
      const error = new Error('exists');
      error.name = 'ConditionalCheckFailedException';
      throw error;
    }
    return {};
  });
  const stolen = await call({
    method: 'POST',
    path: '/campaigns',
    tenant: 'tenant-a',
    body: { campaign_id: 'camp-b', name: 'Stolen', tenant_id: 'tenant-a' },
  });
  expect(stolen.status).toBe(409);
  expect(stolen.body).toEqual({ error: 'Campaign id already exists' });
  expect(JSON.stringify(stolen.body)).not.toContain('Theirs');
});

test('status and rate updates are conditional on the caller tenant', async () => {
  const status = await call({
    method: 'PATCH',
    path: '/campaigns/camp-a',
    tenant: 'tenant-a',
    body: { status: 'RUNNING', tenant_id: 'tenant-b' },
  });
  expect(status.status).toBe(200);
  const statusUpdate = calls.find((cmd) => cmd.kind === 'Update');
  expect(statusUpdate?.input.UpdateExpression).toContain('#status');
  expect(statusUpdate?.input.UpdateExpression).not.toContain('tenant_id');
  expect(statusUpdate?.input.ConditionExpression).toBe('tenant_id = :owner');
  expect(statusUpdate?.input.ExpressionAttributeValues?.[':owner']).toBe('tenant-a');
  expect(statusUpdate?.input.ExpressionAttributeValues?.[':status']).toBe('RUNNING');
  expect(JSON.stringify(statusUpdate?.input.ExpressionAttributeValues)).not.toContain('tenant-b');

  calls.length = 0;
  const rate = await call({
    method: 'PATCH',
    path: '/campaigns/camp-a',
    tenant: 'tenant-a',
    body: { send_rate_per_minute: 12 },
  });
  expect(rate.status).toBe(200);
  const rateUpdate = calls.find((cmd) => cmd.kind === 'Update');
  expect(rateUpdate?.input.ExpressionAttributeValues?.[':rate']).toBe(12);
  expect(rateUpdate?.input.ConditionExpression).toBe('tenant_id = :owner');
});

test('test send records the owner and does not send for another tenant', async () => {
  const sent = await call({
    method: 'POST',
    path: '/campaigns/camp-a/test-send',
    tenant: 'tenant-a',
    body: { email: 'person@example.com' },
  });
  expect(sent.status).toBe(200);
  expect(sesSend).toHaveBeenCalledTimes(1);
  const record = calls.find((cmd) => cmd.kind === 'Put' && cmd.input.TableName === 'test-sends');
  expect(record?.input.Item?.tenant_id).toBe('tenant-a');
  expect(record?.input.Item?.campaign_id).toBe('camp-a');

  calls.length = 0;
  sesSend.mockClear();
  const hidden = await call({
    method: 'POST',
    path: '/campaigns/camp-b/test-send',
    tenant: 'tenant-a',
    body: { email: 'person@example.com' },
  });
  expect(hidden.status).toBe(404);
  expect(sesSend).not.toHaveBeenCalled();
  expect(calls.some((cmd) => cmd.kind === 'Put')).toBe(false);
});

test('recipients and batches are stamped and another tenant batch is not written', async () => {
  const added = await call({
    method: 'POST',
    path: '/campaigns/camp-a/recipients',
    tenant: 'tenant-a',
    body: { recipients: [{ email: 'person@example.com' }], list_id: 'batch-1' },
  });
  expect(added.status).toBe(201);
  const recipientWrite = calls.find((cmd) => cmd.kind === 'BatchWrite' && cmd.input.RequestItems?.recipients);
  const recipient = recipientWrite?.input.RequestItems?.recipients?.[0]?.PutRequest?.Item;
  expect(recipient?.tenant_id).toBe('tenant-a');
  expect(recipient?.campaign_id).toBe('camp-a');
  const batchIndex = calls.findIndex((cmd) => cmd.kind === 'Put' && cmd.input.TableName === 'lists');
  const recipientIndex = calls.findIndex((cmd) => cmd.kind === 'BatchWrite' && cmd.input.RequestItems?.recipients);
  const batch = calls[batchIndex];
  expect(batch?.input.Item).toMatchObject({
    list_id: 'batch-1',
    campaign_id: 'camp-a',
    tenant_id: 'tenant-a',
  });
  expect(recipientIndex).toBeGreaterThan(batchIndex);

  calls.length = 0;
  lists['taken'] = { list_id: 'taken', tenant_id: 'tenant-b', campaign_id: 'camp-b' };
  const stolen = await call({
    method: 'POST',
    path: '/campaigns/camp-a/recipients',
    tenant: 'tenant-a',
    body: { recipients: [{ email: 'other@example.com' }], list_id: 'taken' },
  });
  expect(stolen.status).toBe(404);
  expect(calls.some((cmd) => cmd.kind === 'BatchWrite' || cmd.kind === 'Put' || cmd.kind === 'Update')).toBe(false);
});

test('a lost batch claim writes no recipients', async () => {
  ddbSend.mockImplementation(async (cmd: Cmd) => {
    calls.push(cmd);
    if (cmd.kind === 'Get' && cmd.input.TableName === 'campaigns') {
      return { Item: campaigns['camp-a'] };
    }
    if (cmd.kind === 'Get') return {};
    if (cmd.kind === 'Put' && cmd.input.TableName === 'lists') {
      const error = new Error('exists');
      error.name = 'ConditionalCheckFailedException';
      throw error;
    }
    return {};
  });
  const response = await call({
    method: 'POST',
    path: '/campaigns/camp-a/recipients',
    tenant: 'tenant-a',
    body: { recipients: [{ email: 'person@example.com' }], list_id: 'batch-1' },
  });
  expect(response.status).toBe(404);
  expect(response.body).toEqual({ error: 'Campaign not found' });
  expect(calls.some((cmd) => cmd.kind === 'BatchWrite')).toBe(false);
});

test('recipient list and batch metrics omit another tenant inside the campaign', async () => {
  recipientQueryItems = [
    { recipient_id: 'r1', tenant_id: 'tenant-a', status: 'QUEUED', email: 'a@example.com' },
    { recipient_id: 'r2', tenant_id: 'tenant-b', status: 'SENT', email: 'b@example.com' },
    { recipient_id: 'r3', status: 'DELIVERED', email: 'legacy@example.com' },
    { recipient_id: 'r4', tenant_id: '', status: 'BOUNCED', email: 'blank@example.com' },
  ];
  const listed = await call({ method: 'GET', path: '/campaigns/camp-a/recipients', tenant: 'tenant-a' });
  expect(listed.status).toBe(200);
  const ids = (listed.body.recipients as { recipient_id: string }[]).map((item) => item.recipient_id);
  expect(ids).toEqual(['r1', 'r3', 'r4']);
  expect(JSON.stringify(listed.body)).not.toContain('b@example.com');
  const recipientQuery = calls.find((cmd) => cmd.kind === 'Query' && cmd.input.IndexName === 'by-status');
  expect(recipientQuery?.input.FilterExpression).toBe(
    'attribute_not_exists(tenant_id) OR tenant_id = :empty OR tenant_id = :tenant',
  );
  expect(recipientQuery?.input.ExpressionAttributeValues?.[':empty']).toBe('');

  scanItems = recipientQueryItems;
  const metrics = await call({ method: 'GET', path: '/campaigns/camp-a/batches/batch-1', tenant: 'tenant-a' });
  expect(metrics.status).toBe(200);
  expect(metrics.body.total).toBe(3);
  expect(metrics.body.metrics).toEqual({ QUEUED: 1, DELIVERED: 1, BOUNCED: 1 });
  const scan = calls.find((cmd) => cmd.kind === 'Scan');
  expect(scan?.input.FilterExpression).toContain('tenant_id = :empty');
  expect(scan?.input.ExpressionAttributeValues?.[':empty']).toBe('');
});

test('contact reads still require the tenant header', async () => {
  const missing = await call({ method: 'GET', path: '/contacts/contact-1', tenant: null });
  expect(missing.status).toBe(400);
  const found = await call({ method: 'GET', path: '/contacts/contact-1', tenant: 'tenant-a' });
  expect(found.status).toBe(200);
  expect((found.body.contact as { contact_id: string }).contact_id).toBe('contact-1');
});
