import { mockClient } from 'aws-sdk-client-mock';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { handler } from '../lambda/admin/index';

const ddbMock = mockClient(DynamoDBDocumentClient);
const secretsMock = mockClient(SecretsManagerClient);
const sesMock = mockClient(SESv2Client);

const API_KEY = 'test-admin-key';

interface Row {
  [key: string]: unknown;
}

const store = {
  campaigns: [] as Row[],
  recipients: [] as Row[],
  lists: [] as Row[],
  contacts: [] as Row[],
  senders: [] as Row[],
  poisonList: false,
  poisonSenders: false,
  pageBreak: false,
};

function conditionalFailed(): Error {
  const err = new Error('The conditional request failed');
  err.name = 'ConditionalCheckFailedException';
  return err;
}

function resetStore() {
  store.campaigns = [
    {
      campaign_id: 'camp-a',
      tenant_id: 'tenant-a',
      name: 'Alpha',
      status: 'DRAFT',
      paused: false,
      send_rate_per_minute: 60,
      from_address: 'Amy <amy@example.com>',
      reply_to: 'reply@example.com',
      configuration_set_name: 'example-bulk',
      template: { subject: 'Alpha subject', text: 'Alpha text', html: '<p>Alpha</p>' },
    },
    {
      campaign_id: 'camp-a2',
      tenant_id: 'tenant-a',
      name: 'Alpha Two',
      status: 'DRAFT',
      paused: false,
      send_rate_per_minute: 10,
      from_address: 'Amy <amy@example.com>',
      template: { subject: 'Second', text: 'Second', html: '<p>Second</p>' },
    },
    {
      campaign_id: 'camp-b',
      tenant_id: 'tenant-b',
      name: 'Beta',
      status: 'RUNNING',
      paused: false,
      send_rate_per_minute: 30,
      from_address: 'Other <other@example.com>',
      reply_to: 'other@example.com',
      configuration_set_name: 'example-bulk',
      template: { subject: 'Beta subject', text: 'Beta text', html: '<p>Beta</p>' },
    },
    {
      campaign_id: 'camp-legacy',
      name: 'Legacy',
      status: 'DRAFT',
      template: { subject: 'Legacy subject', text: 'Legacy text', html: '<p>Legacy</p>' },
    },
  ];
  store.recipients = [
    {
      campaign_id: 'camp-a',
      recipient_id: 'rec-a',
      tenant_id: 'tenant-a',
      email: 'a@example.com',
      status: 'QUEUED',
      list_id: 'batch-a',
    },
    {
      campaign_id: 'camp-b',
      recipient_id: 'rec-b',
      tenant_id: 'tenant-b',
      email: 'b@example.com',
      status: 'SENT',
      list_id: 'batch-b',
    },
  ];
  store.lists = [
    { list_id: 'batch-a', campaign_id: 'camp-a', tenant_id: 'tenant-a' },
    { list_id: 'batch-b', campaign_id: 'camp-b', tenant_id: 'tenant-b' },
  ];
  store.contacts = [
    { contact_id: 'contact-1', email: 'a@example.com', email_hash: 'hash' },
  ];
  store.senders = [
    {
      tenant_id: 'tenant-a',
      identity_id: 'domain#example.com',
      kind: 'domain',
      value: 'example.com',
      configuration_set_name: 'example-bulk',
    },
    {
      tenant_id: 'tenant-b',
      identity_id: 'domain#other.example',
      kind: 'domain',
      value: 'other.example',
      configuration_set_name: 'other-bulk',
    },
  ];
  store.poisonList = false;
  store.poisonSenders = false;
  store.pageBreak = false;
}

function installFakes() {
  ddbMock.on(GetCommand).callsFake((input: any) => {
    if (input.TableName === 'campaigns') {
      const item = store.campaigns.find((row) => row.campaign_id === input.Key?.campaign_id);
      return item ? { Item: item } : {};
    }
    if (input.TableName === 'lists') {
      const item = store.lists.find((row) => row.list_id === input.Key?.list_id);
      return item ? { Item: item } : {};
    }
    if (input.TableName === 'contacts') {
      const item = store.contacts.find((row) => row.contact_id === input.Key?.contact_id);
      return item ? { Item: item } : {};
    }
    return {};
  });
  ddbMock.on(QueryCommand).callsFake((input: any) => {
    if (input.TableName === 'sending-identities') {
      const tenant = input.ExpressionAttributeValues?.[':t'];
      const items = store.poisonSenders ? store.senders : store.senders.filter((row) => row.tenant_id === tenant);
      return { Items: items };
    }
    if (input.IndexName === 'by-tenant') {
      const tenant = input.ExpressionAttributeValues?.[':t'];
      const matches = store.campaigns.filter((row) => row.tenant_id === tenant);
      if (store.poisonList) {
        return { Items: store.campaigns };
      }
      if (store.pageBreak && !input.ExclusiveStartKey) {
        return {
          Items: matches.slice(0, 1),
          LastEvaluatedKey: { tenant_id: tenant, campaign_id: matches[0]?.campaign_id },
        };
      }
      if (store.pageBreak && input.ExclusiveStartKey) {
        const foreign = store.campaigns.find((row) => row.tenant_id && row.tenant_id !== tenant);
        return { Items: [...matches.slice(1), foreign].filter(Boolean) };
      }
      return { Items: matches };
    }
    if (input.IndexName === 'by-status') {
      const campaignId = input.ExpressionAttributeValues?.[':c'];
      const status = input.ExpressionAttributeValues?.[':s'];
      const tenant = input.ExpressionAttributeValues?.[':tenant'];
      let items = store.recipients.filter((row) => row.campaign_id === campaignId);
      if (status) items = items.filter((row) => row.status === status);
      if (tenant) items = items.filter((row) => !row.tenant_id || row.tenant_id === tenant);
      return { Items: items, Count: items.length };
    }
    return { Items: [], Count: 0 };
  });
  ddbMock.on(ScanCommand).callsFake((input: any) => {
    if (input.TableName === 'campaigns') return { Items: store.campaigns };
    if (input.TableName === 'recipients') {
      const campaignId = input.ExpressionAttributeValues?.[':c'];
      const batchId = input.ExpressionAttributeValues?.[':b'];
      return {
        Items: store.recipients.filter((row) => row.campaign_id === campaignId && row.list_id === batchId),
      };
    }
    return { Items: [] };
  });
  ddbMock.on(PutCommand).callsFake((input: any) => {
    const item = input.Item as Row;
    if (input.TableName === 'campaigns') {
      const exists = store.campaigns.some((row) => row.campaign_id === item.campaign_id);
      if (exists && String(input.ConditionExpression).includes('attribute_not_exists')) throw conditionalFailed();
      store.campaigns = store.campaigns.filter((row) => row.campaign_id !== item.campaign_id);
      store.campaigns.push(item);
      return {};
    }
    if (input.TableName === 'lists') {
      const existing = store.lists.find((row) => row.list_id === item.list_id);
      if (existing) {
        const sameOwner = existing.tenant_id === input.ExpressionAttributeValues?.[':tenant']
          && existing.campaign_id === input.ExpressionAttributeValues?.[':campaign'];
        if (!sameOwner) throw conditionalFailed();
      }
      store.lists = store.lists.filter((row) => row.list_id !== item.list_id);
      store.lists.push(item);
      return {};
    }
    return {};
  });
  ddbMock.on(UpdateCommand).callsFake((input: any) => {
    const current = store.campaigns.find((row) => row.campaign_id === input.Key?.campaign_id);
    const tenant = input.ExpressionAttributeValues?.[':tenant'];
    if (!current || current.tenant_id !== tenant) throw conditionalFailed();
    const values = input.ExpressionAttributeValues || {};
    if (':status' in values) current.status = values[':status'];
    if (':paused' in values) current.paused = values[':paused'];
    if (':rate' in values) current.send_rate_per_minute = values[':rate'];
    if (':name' in values) current.name = values[':name'];
    if (':from_address' in values) current.from_address = values[':from_address'];
    if (':configuration_set_name' in values) current.configuration_set_name = values[':configuration_set_name'];
    if (Array.isArray(values[':send'])) {
      const existing = Array.isArray(current.test_sends) ? current.test_sends : [];
      current.test_sends = [...existing, ...values[':send']];
    }
    return {};
  });
  ddbMock.on(BatchWriteCommand).callsFake((input: any) => {
    const requestItems = input.RequestItems || {};
    for (const table of Object.keys(requestItems)) {
      const requests = requestItems[table] as Array<{ PutRequest?: { Item?: Row } }>;
      const items = requests.map((request) => request.PutRequest?.Item).filter((item): item is Row => !!item);
      if (table === 'recipients') store.recipients.push(...items);
      if (table === 'contacts') store.contacts.push(...items);
    }
    return {};
  });
  sesMock.on(SendEmailCommand).resolves({ MessageId: 'msg-test' });
}

function apiEvent(options: {
  method: string;
  path: string;
  tenantId?: string;
  apiKey?: string | null;
  body?: unknown;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  omitTenant?: boolean;
}): APIGatewayProxyEventV2 {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(options.headers || {}) };
  if (options.apiKey !== null) headers['x-api-key'] = options.apiKey ?? API_KEY;
  if (!options.omitTenant && options.tenantId !== undefined) headers['x-cloudswift-tenant-id'] = options.tenantId;
  return {
    headers,
    rawPath: options.path,
    rawQueryString: '',
    requestContext: { http: { method: options.method, path: options.path, protocol: 'HTTP/1.1', sourceIp: '127.0.0.1', userAgent: 'test' } },
    isBase64Encoded: false,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    queryStringParameters: options.query,
    routeKey: '$default',
    version: '2.0',
  } as APIGatewayProxyEventV2;
}

async function call(options: Parameters<typeof apiEvent>[0]) {
  const result = await handler(apiEvent(options)) as Exclude<APIGatewayProxyResultV2, string>;
  return {
    statusCode: result.statusCode,
    body: result.body ? JSON.parse(result.body) as Record<string, unknown> : undefined,
    raw: result.body || '',
  };
}

function campaign(id: string): Row {
  const found = store.campaigns.find((row) => row.campaign_id === id);
  if (!found) throw new Error(`missing ${id}`);
  return found;
}

beforeAll(() => {
  process.env.CAMPAIGNS_TABLE = 'campaigns';
  process.env.RECIPIENTS_TABLE = 'recipients';
  process.env.CONTACTS_TABLE = 'contacts';
  process.env.LISTS_TABLE = 'lists';
  process.env.SUPPRESSION_TABLE = 'suppression';
  process.env.SUBSCRIPTION_LEDGER_TABLE = 'ledger';
  process.env.ADMIN_API_KEY_SECRET_ARN = 'test-admin-secret';
  process.env.DEFAULT_FROM_ADDRESS = 'Amy <amy@example.com>';
  process.env.DEFAULT_REPLY_TO = 'reply@example.com';
  process.env.DEFAULT_CONFIG_SET = 'lexara-bulk';
  process.env.SENDING_IDENTITIES_TABLE = 'sending-identities';
  delete process.env.NEUTRAL_CONFIGURATION_SET;
  secretsMock.on(GetSecretValueCommand).resolves({ SecretString: API_KEY });
  installFakes();
});

beforeEach(() => {
  resetStore();
  delete process.env.NEUTRAL_CONFIGURATION_SET;
  ddbMock.resetHistory();
  sesMock.resetHistory();
});

describe('authentication and the tenant header', () => {
  const routes: Array<[string, string, unknown?]> = [
    ['GET', '/campaigns'],
    ['POST', '/campaigns', { name: 'New' }],
    ['GET', '/campaigns/camp-a'],
    ['PATCH', '/campaigns/camp-a', { status: 'RUNNING' }],
    ['PATCH', '/campaigns/camp-a', { send_rate_per_minute: 5 }],
    ['GET', '/campaigns/camp-a/recipients'],
    ['POST', '/campaigns/camp-a/recipients', { recipients: [{ email: 'person@example.com' }] }],
    ['POST', '/campaigns/camp-a/test-send', { email: 'person@example.com' }],
    ['GET', '/campaigns/camp-a/batches/batch-a'],
    ['GET', '/contacts/contact-1'],
    ['GET', '/sending-identities'],
  ];

  test.each(routes)('%s %s without a tenant header is 400 and touches no data', async (...args: [string, string, unknown?]) => {
    const [method, path, body] = args;
    const response = await call({ method, path, body, omitTenant: true });
    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({ error: 'X-Cloudswift-Tenant-Id header is required' });
    expect(ddbMock.calls()).toHaveLength(0);
    expect(sesMock.calls()).toHaveLength(0);
  });

  test('a query parameter is not a tenant', async () => {
    const response = await call({
      method: 'GET',
      path: '/campaigns',
      omitTenant: true,
      query: { tenant_id: 'tenant-a' },
    });
    expect(response.statusCode).toBe(400);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test('an extra operator header is not a bypass', async () => {
    const response = await call({
      method: 'GET',
      path: '/campaigns',
      omitTenant: true,
      headers: { 'x-cloudswift-operator-key': 'operator-secret' },
    });
    expect(response.statusCode).toBe(400);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test.each(['', '   ', 'tenant a', 'tenant/a', 'a'.repeat(129)])('rejects invalid tenant %p', async (...args: [string]) => {
    const [tenantId] = args;
    const response = await call({ method: 'GET', path: '/campaigns', tenantId });
    expect(response.statusCode).toBe(400);
    expect(response.body?.error).toMatch(/X-Cloudswift-Tenant-Id/);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test('missing and wrong API keys are 401 before the tenant check', async () => {
    expect((await call({ method: 'GET', path: '/campaigns', apiKey: null, tenantId: 'tenant-a' })).statusCode).toBe(401);
    expect((await call({ method: 'GET', path: '/campaigns', apiKey: 'nope', tenantId: 'tenant-a' })).statusCode).toBe(401);
    expect((await call({ method: 'GET', path: '/campaigns', apiKey: null, omitTenant: true })).statusCode).toBe(401);
    expect(ddbMock.calls()).toHaveLength(0);
    expect(sesMock.calls()).toHaveLength(0);
  });

  test('the header is case-insensitive and trimmed', async () => {
    const response = await call({
      method: 'GET',
      path: '/campaigns',
      omitTenant: true,
      headers: { 'X-Cloudswift-Tenant-Id': '  tenant-a  ' },
    });
    expect(response.statusCode).toBe(200);
    const campaigns = response.body?.campaigns as Row[];
    expect(campaigns.map((row) => row.campaign_id).sort()).toEqual(['camp-a', 'camp-a2']);
  });
});

describe('list isolation', () => {
  test('list returns only the caller tenant and does not scan', async () => {
    const response = await call({ method: 'GET', path: '/campaigns', tenantId: 'tenant-a' });
    expect(response.statusCode).toBe(200);
    const campaigns = response.body?.campaigns as Row[];
    expect(campaigns.map((row) => row.campaign_id).sort()).toEqual(['camp-a', 'camp-a2']);
    expect(response.raw).not.toContain('Beta');
    expect(response.raw).not.toContain('Legacy');
    expect(response.raw).not.toContain('b@example.com');
    const queries = ddbMock.commandCalls(QueryCommand);
    expect(queries).toHaveLength(1);
    expect(queries[0].args[0].input.IndexName).toBe('by-tenant');
    expect(queries[0].args[0].input.ExpressionAttributeValues?.[':t']).toBe('tenant-a');
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
  });

  test('a poisoned index page is filtered to the caller tenant', async () => {
    store.poisonList = true;
    const response = await call({ method: 'GET', path: '/campaigns', tenantId: 'tenant-b' });
    const campaigns = response.body?.campaigns as Row[];
    expect(campaigns.map((row) => row.campaign_id)).toEqual(['camp-b']);
    expect(response.raw).not.toContain('Alpha');
  });

  test('list follows the tenant index cursor and drops foreign rows', async () => {
    store.pageBreak = true;
    const response = await call({ method: 'GET', path: '/campaigns', tenantId: 'tenant-a' });
    const campaigns = response.body?.campaigns as Row[];
    expect(campaigns.map((row) => row.campaign_id)).toEqual(['camp-a', 'camp-a2']);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(2);
    expect(response.raw).not.toContain('Beta');
  });
});

describe('cross-tenant reads and writes return 404', () => {
  const hidden = 'Beta subject';

  test('get, status, and rate of another tenant do not reveal or change the campaign', async () => {
    const got = await call({ method: 'GET', path: '/campaigns/camp-b', tenantId: 'tenant-a' });
    expect(got.statusCode).toBe(404);
    expect(got.body).toEqual({ error: 'Campaign not found' });
    expect(got.raw).not.toContain(hidden);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);

    ddbMock.resetHistory();
    const status = await call({
      method: 'PATCH',
      path: '/campaigns/camp-b',
      tenantId: 'tenant-a',
      body: { status: 'DRAFT', paused: true },
    });
    expect(status.statusCode).toBe(404);
    expect(status.body).toEqual({ error: 'Campaign not found' });
    expect(campaign('camp-b').status).toBe('RUNNING');
    expect(campaign('camp-b').paused).toBe(false);

    ddbMock.resetHistory();
    const rate = await call({
      method: 'PATCH',
      path: '/campaigns/camp-b',
      tenantId: 'tenant-a',
      body: { send_rate_per_minute: 1 },
    });
    expect(rate.statusCode).toBe(404);
    expect(campaign('camp-b').send_rate_per_minute).toBe(30);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test('a campaign with no owner is hidden from every tenant', async () => {
    expect((await call({ method: 'GET', path: '/campaigns/camp-legacy', tenantId: 'tenant-a' })).statusCode).toBe(404);
    expect((await call({ method: 'GET', path: '/campaigns/camp-legacy', tenantId: 'tenant-b' })).statusCode).toBe(404);
    expect((await call({ method: 'GET', path: '/campaigns/missing', tenantId: 'tenant-a' })).body).toEqual({
      error: 'Campaign not found',
    });
  });

  test('recipients, test send, and batch metrics of another tenant do not read or send', async () => {
    const recipients = await call({ method: 'GET', path: '/campaigns/camp-b/recipients', tenantId: 'tenant-a' });
    expect(recipients.statusCode).toBe(404);
    expect(recipients.raw).not.toContain('b@example.com');
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);

    ddbMock.resetHistory();
    const added = await call({
      method: 'POST',
      path: '/campaigns/camp-b/recipients',
      tenantId: 'tenant-a',
      body: { recipients: [{ email: 'new@example.com' }] },
    });
    expect(added.statusCode).toBe(404);
    expect(store.recipients.some((row) => row.email === 'new@example.com')).toBe(false);
    expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);

    ddbMock.resetHistory();
    sesMock.resetHistory();
    const sent = await call({
      method: 'POST',
      path: '/campaigns/camp-b/test-send',
      tenantId: 'tenant-a',
      body: { email: 'person@example.com' },
    });
    expect(sent.statusCode).toBe(404);
    expect(sent.raw).not.toContain(hidden);
    expect(sesMock.commandCalls(SendEmailCommand)).toHaveLength(0);
    expect(campaign('camp-b').test_sends).toBeUndefined();

    ddbMock.resetHistory();
    const batch = await call({ method: 'GET', path: '/campaigns/camp-b/batches/batch-b', tenantId: 'tenant-a' });
    expect(batch.statusCode).toBe(404);
    expect(batch.raw).not.toContain('b@example.com');
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
  });

  test('the other tenant cannot read or change the first tenant either', async () => {
    const got = await call({ method: 'GET', path: '/campaigns/camp-a', tenantId: 'tenant-b' });
    expect(got.statusCode).toBe(404);
    expect(got.raw).not.toContain('Alpha subject');
    const sent = await call({
      method: 'POST',
      path: '/campaigns/camp-a/test-send',
      tenantId: 'tenant-b',
      body: { email: 'person@example.com' },
    });
    expect(sent.statusCode).toBe(404);
    expect(sesMock.commandCalls(SendEmailCommand)).toHaveLength(0);
    expect(campaign('camp-a').status).toBe('DRAFT');
  });
});

describe('the owning tenant can manage its own campaign', () => {
  test('get returns the campaign and not the other tenant', async () => {
    const response = await call({ method: 'GET', path: '/campaigns/camp-a', tenantId: 'tenant-a' });
    expect(response.statusCode).toBe(200);
    expect(response.body?.name).toBe('Alpha');
    expect(response.body?.tenant_id).toBe('tenant-a');
    expect(response.body?.metrics).toMatchObject({ QUEUED: 1, SENT: 0 });
    expect(response.raw).not.toContain('Beta');
    expect(response.raw).not.toContain('b@example.com');
  });

  test('status and rate updates are conditional on the owner', async () => {
    const status = await call({
      method: 'PATCH',
      path: '/campaigns/camp-a',
      tenantId: 'tenant-a',
      body: { status: 'RUNNING', paused: false },
    });
    expect(status.statusCode).toBe(200);
    expect(campaign('camp-a').status).toBe('RUNNING');
    const rate = await call({
      method: 'PATCH',
      path: '/campaigns/camp-a',
      tenantId: 'tenant-a',
      body: { send_rate_per_minute: 15 },
    });
    expect(rate.statusCode).toBe(200);
    expect(campaign('camp-a').send_rate_per_minute).toBe(15);
    const updates = ddbMock.commandCalls(UpdateCommand);
    expect(updates.length).toBeGreaterThan(0);
    for (const update of updates) {
      expect(update.args[0].input.ConditionExpression).toContain('tenant_id = :tenant');
      expect(update.args[0].input.ExpressionAttributeValues?.[':tenant']).toBe('tenant-a');
    }
    expect(campaign('camp-b').send_rate_per_minute).toBe(30);
  });

  test('the owner cannot retarget the campaign at another tenant', async () => {
    const response = await call({
      method: 'PATCH',
      path: '/campaigns/camp-a',
      tenantId: 'tenant-a',
      body: { tenant_id: 'tenant-b', name: 'Stolen' },
    });
    expect(response.statusCode).toBe(400);
    expect(campaign('camp-a').tenant_id).toBe('tenant-a');
    expect(campaign('camp-a').name).toBe('Alpha');
  });

  test('create stamps the header tenant and does not overwrite another campaign', async () => {
    const mismatch = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Nope', tenant_id: 'tenant-b' },
    });
    expect(mismatch.statusCode).toBe(400);
    expect(store.campaigns.some((row) => row.name === 'Nope')).toBe(false);

    const created = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Gamma', campaign_id: 'camp-new', from_address: 'Gamma <gamma@example.com>' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.body).toMatchObject({
      campaign_id: 'camp-new',
      tenant_id: 'tenant-a',
      status: 'created',
      configuration_set_name: 'example-bulk',
    });
    expect(created.raw).not.toContain('lexara-bulk');
    expect(campaign('camp-new').tenant_id).toBe('tenant-a');
    expect(campaign('camp-new').configuration_set_name).toBe('example-bulk');
    const put = ddbMock.commandCalls(PutCommand).at(-1);
    expect(put?.args[0].input.ConditionExpression).toContain('attribute_not_exists(campaign_id)');

    const overwrite = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Stolen', campaign_id: 'camp-b', from_address: 'Stolen <stolen@example.com>' },
    });
    expect(overwrite.statusCode).toBe(409);
    expect(overwrite.raw).not.toContain('Beta subject');
    expect(campaign('camp-b').tenant_id).toBe('tenant-b');
    expect(campaign('camp-b').name).toBe('Beta');
  });

  test('test send uses the owned campaign and records that tenant', async () => {
    const response = await call({
      method: 'POST',
      path: '/campaigns/camp-a/test-send',
      tenantId: 'tenant-a',
      body: { email: 'person@example.com' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({ sent: true, tenant_id: 'tenant-a', to: 'person@example.com' });
    const send = sesMock.commandCalls(SendEmailCommand)[0].args[0].input;
    expect(send.FromEmailAddress).toBe('Amy <amy@example.com>');
    expect(send.ConfigurationSetName).toBe('example-bulk');
    expect(send.ConfigurationSetName).not.toBe('lexara-bulk');
    expect(send.Destination?.ToAddresses).toEqual(['person@example.com']);
    const recorded = (campaign('camp-a').test_sends as Row[])[0];
    expect(recorded.tenant_id).toBe('tenant-a');
    expect(recorded.to).toBe('person@example.com');
    expect(campaign('camp-b').test_sends).toBeUndefined();
  });

  test('recipients and batch metrics stay inside the owning tenant', async () => {
    const listed = await call({ method: 'GET', path: '/campaigns/camp-a/recipients', tenantId: 'tenant-a' });
    expect(listed.statusCode).toBe(200);
    expect(listed.raw).toContain('a@example.com');
    expect(listed.raw).not.toContain('b@example.com');

    const added = await call({
      method: 'POST',
      path: '/campaigns/camp-a/recipients',
      tenantId: 'tenant-a',
      body: { recipients: [{ email: 'new@example.com', first_name: 'Pat' }], list_id: 'batch-new' },
    });
    expect(added.statusCode).toBe(201);
    const created = store.recipients.find((row) => row.email === 'new@example.com');
    expect(created).toMatchObject({ campaign_id: 'camp-a', tenant_id: 'tenant-a', list_id: 'batch-new' });
    expect(store.lists.find((row) => row.list_id === 'batch-new')).toMatchObject({
      campaign_id: 'camp-a',
      tenant_id: 'tenant-a',
    });
    expect(store.contacts.find((row) => row.email === 'new@example.com')?.tenant_id).toBeUndefined();

    const conflict = await call({
      method: 'POST',
      path: '/campaigns/camp-a/recipients',
      tenantId: 'tenant-a',
      body: { recipients: [{ email: 'other@example.com' }], list_id: 'batch-b' },
    });
    expect(conflict.statusCode).toBe(409);
    expect(store.lists.find((row) => row.list_id === 'batch-b')?.tenant_id).toBe('tenant-b');
    expect(store.recipients.some((row) => row.email === 'other@example.com')).toBe(false);

    const metrics = await call({ method: 'GET', path: '/campaigns/camp-a/batches/batch-a', tenantId: 'tenant-a' });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body?.metrics).toEqual({ QUEUED: 1 });
    expect(metrics.raw).not.toContain('b@example.com');

    const foreignBatch = await call({ method: 'GET', path: '/campaigns/camp-a/batches/batch-b', tenantId: 'tenant-a' });
    expect(foreignBatch.statusCode).toBe(404);
    expect(foreignBatch.raw).not.toContain('b@example.com');
  });
});

test('contact journey requires the tenant header and is not a campaign listing', async () => {
  const response = await call({ method: 'GET', path: '/contacts/contact-1', tenantId: 'tenant-a' });
  expect(response.statusCode).toBe(200);
  expect(response.body?.contact).toMatchObject({ contact_id: 'contact-1' });
});

describe('sender identities and configuration sets', () => {
  test('create rejects another tenant From and another tenant configuration set', async () => {
    const foreignFrom = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Nope', from_address: 'Other <other@other.example>' },
    });
    expect(foreignFrom.statusCode).toBe(400);
    expect(foreignFrom.body?.error).toBe('From address is not an allowed sender for this tenant');
    expect(store.campaigns.some((row) => row.name === 'Nope')).toBe(false);
    expect(sesMock.calls()).toHaveLength(0);

    const foreignSet = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Nope', from_address: 'Amy <amy@example.com>', configuration_set_name: 'other-bulk' },
    });
    expect(foreignSet.statusCode).toBe(400);
    expect(foreignSet.body?.error).toBe('Configuration set is not registered for this tenant');

    const lexaraSet = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Nope', from_address: 'Amy <amy@example.com>', configuration_set_name: 'lexara-bulk' },
    });
    expect(lexaraSet.statusCode).toBe(400);
    expect(store.campaigns.some((row) => row.configuration_set_name === 'lexara-bulk')).toBe(false);
  });

  test('create without a From does not invent another tenant identity', async () => {
    const response = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Bare' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body?.error).toBe('from_address is required');
    expect(response.raw).not.toContain('lexara-bulk');
  });

  test('an exact address is allowed and an unregistered address at that domain is not', async () => {
    store.senders.push({
      tenant_id: 'tenant-a',
      identity_id: 'address#only@special.test',
      kind: 'address',
      value: 'only@special.test',
      configuration_set_name: 'example-bulk',
    });
    const allowed = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Special', campaign_id: 'camp-special', from_address: 'Only <only@special.test>' },
    });
    expect(allowed.statusCode).toBe(201);
    expect(campaign('camp-special').configuration_set_name).toBe('example-bulk');
    const rejected = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Other special', from_address: 'nope@special.test' },
    });
    expect(rejected.statusCode).toBe(400);
  });

  test('update and test-send refuse a From or configuration set the tenant does not own', async () => {
    const from = await call({
      method: 'PATCH',
      path: '/campaigns/camp-a',
      tenantId: 'tenant-a',
      body: { from_address: 'Other <other@other.example>' },
    });
    expect(from.statusCode).toBe(400);
    expect(campaign('camp-a').from_address).toBe('Amy <amy@example.com>');

    const set = await call({
      method: 'PATCH',
      path: '/campaigns/camp-a',
      tenantId: 'tenant-a',
      body: { configuration_set_name: 'other-bulk' },
    });
    expect(set.statusCode).toBe(400);
    expect(campaign('camp-a').configuration_set_name).toBe('example-bulk');

    campaign('camp-a').configuration_set_name = 'lexara-bulk';
    const sent = await call({
      method: 'POST',
      path: '/campaigns/camp-a/test-send',
      tenantId: 'tenant-a',
      body: { email: 'person@example.com' },
    });
    expect(sent.statusCode).toBe(400);
    expect(sent.body?.error).toBe('Configuration set is not registered for this tenant');
    expect(sesMock.commandCalls(SendEmailCommand)).toHaveLength(0);
  });

  test('the neutral configuration set is used only when configured, and is not another tenant set', async () => {
    store.senders = [{
      tenant_id: 'tenant-a',
      identity_id: 'domain#example.com',
      kind: 'domain',
      value: 'example.com',
    }];
    const missing = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'No set', from_address: 'Amy <amy@example.com>' },
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.body?.error).toBe('No configuration set is registered for this From address');

    process.env.NEUTRAL_CONFIGURATION_SET = 'shared-bulk';
    const created = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Shared', campaign_id: 'camp-shared', from_address: 'Amy <amy@example.com>' },
    });
    expect(created.statusCode).toBe(201);
    expect(campaign('camp-shared').configuration_set_name).toBe('shared-bulk');

    const foreign = await call({
      method: 'POST',
      path: '/campaigns',
      tenantId: 'tenant-a',
      body: { name: 'Foreign', from_address: 'Amy <amy@example.com>', configuration_set_name: 'other-bulk' },
    });
    expect(foreign.statusCode).toBe(400);
  });

  test('list senders returns only the caller tenant', async () => {
    store.poisonSenders = true;
    const response = await call({ method: 'GET', path: '/sending-identities', tenantId: 'tenant-a' });
    expect(response.statusCode).toBe(200);
    const senders = response.body?.senders as Row[];
    expect(senders.map((row) => row.value)).toEqual(['example.com']);
    expect(response.raw).not.toContain('other.example');
    expect(response.raw).not.toContain('other-bulk');
  });
});
