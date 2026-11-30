import { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createHash } from 'crypto';
import { ulid } from 'ulidx';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secretsClient = new SecretsManagerClient({});

interface Context {
  campaignsTable: string;
  recipientsTable: string;
  contactsTable: string;
  listsTable: string;
  suppressionTable: string;
  subscriptionLedgerTable: string;
}

function getContext(): Context {
  return {
    campaignsTable: requireEnv('CAMPAIGNS_TABLE'),
    recipientsTable: requireEnv('RECIPIENTS_TABLE'),
    contactsTable: requireEnv('CONTACTS_TABLE'),
    listsTable: requireEnv('LISTS_TABLE'),
    suppressionTable: requireEnv('SUPPRESSION_TABLE'),
    subscriptionLedgerTable: requireEnv('SUBSCRIPTION_LEDGER_TABLE'),
  };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
}

function jsonResponse(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

let cachedKey: string | undefined;
let cacheTime = 0;
const CACHE_TTL_MS = 5 * 60 * 1000;

async function getExpectedApiKey(): Promise<string> {
  const secretArn = process.env.ADMIN_API_KEY_SECRET_ARN;
  if (!secretArn) throw new Error('ADMIN_API_KEY_SECRET_ARN not set');
  const now = Date.now();
  if (cachedKey && now - cacheTime < CACHE_TTL_MS) return cachedKey;
  const response = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretArn }));
  if (!response.SecretString) throw new Error('Admin API key secret is empty');
  cachedKey = response.SecretString;
  cacheTime = now;
  return cachedKey;
}

async function authorize(event: APIGatewayProxyEventV2): Promise<boolean> {
  const provided = event.headers?.['x-api-key'] || event.headers?.['X-API-Key'];
  if (!provided) return false;
  try {
    return provided === await getExpectedApiKey();
  } catch (err) {
    console.error('Auth error:', err);
    return false;
  }
}

function hashEmail(email: string): string {
  return createHash('sha256').update(email.toLowerCase().trim()).digest('hex');
}

async function createCampaign(ctx: Context, body: Record<string, unknown>) {
  const campaignId = (body.campaign_id as string) || ulid();
  const now = new Date().toISOString();
  const item = {
    campaign_id: campaignId,
    name: body.name || 'Untitled campaign',
    description: body.description || '',
    from_address: body.from_address || process.env.DEFAULT_FROM_ADDRESS || 'Amy, Lexara <amy@lexara.vip>',
    reply_to: body.reply_to || process.env.DEFAULT_REPLY_TO || 'amy@lexara.com',
    configuration_set_name: body.configuration_set_name || process.env.DEFAULT_CONFIG_SET || 'lexara-bulk',
    status: 'DRAFT',
    send_rate_per_minute: body.send_rate_per_minute || 60,
    paused: false,
    template: body.template || {
      subject: 'A message from Lexara',
      text: 'Hello,\n\nThis is a message from Lexara.\n\nUnsubscribe: {{unsubscribe_url}}',
      html: '<p>Hello,</p><p>This is a message from Lexara.</p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>',
    },
    created_at: now,
    updated_at: now,
  };
  await docClient.send(new PutCommand({ TableName: ctx.campaignsTable, Item: item }));
  return jsonResponse(201, { campaign_id: campaignId, status: 'created' });
}

async function getCampaign(ctx: Context, campaignId: string) {
  const result = await docClient.send(
    new GetCommand({ TableName: ctx.campaignsTable, Key: { campaign_id: campaignId } }),
  );
  if (!result.Item) return jsonResponse(404, { error: 'Campaign not found' });
  const metrics = await getCampaignMetrics(ctx, campaignId);
  return jsonResponse(200, { ...result.Item, metrics });
}

async function listCampaigns(ctx: Context) {
  const result = await docClient.send(new ScanCommand({ TableName: ctx.campaignsTable }));
  return jsonResponse(200, { campaigns: result.Items || [] });
}

async function updateCampaignState(ctx: Context, campaignId: string, body: Record<string, unknown>) {
  const updates: string[] = [];
  const values: Record<string, unknown> = {};
  const names: Record<string, string> = {};

  if (typeof body.status === 'string') {
    updates.push('#status = :status');
    names['#status'] = 'status';
    values[':status'] = body.status;
  }
  if (typeof body.paused === 'boolean') {
    updates.push('paused = :paused');
    values[':paused'] = body.paused;
  }
  if (typeof body.send_rate_per_minute === 'number') {
    updates.push('send_rate_per_minute = :rate');
    values[':rate'] = body.send_rate_per_minute;
  }

  if (updates.length === 0) {
    return jsonResponse(400, { error: 'No valid fields to update' });
  }

  values[':now'] = new Date().toISOString();
  updates.push('updated_at = :now');

  const updateInput: any = {
    TableName: ctx.campaignsTable,
    Key: { campaign_id: campaignId },
    UpdateExpression: 'SET ' + updates.join(', '),
    ExpressionAttributeValues: values,
  };
  if (Object.keys(names).length > 0) {
    updateInput.ExpressionAttributeNames = names;
  }

  await docClient.send(new UpdateCommand(updateInput));
  return jsonResponse(200, { campaign_id: campaignId, updated: true });
}

async function listRecipients(ctx: Context, campaignId: string, query: APIGatewayProxyEventV2['queryStringParameters']) {
  const safeQuery = query || {};
  const status = safeQuery.status;
  const limit = parseInt(safeQuery.limit || '100', 10);
  const params: any = {
    TableName: ctx.recipientsTable,
    IndexName: 'by-status',
    KeyConditionExpression: 'campaign_id = :c',
    ExpressionAttributeValues: { ':c': campaignId },
    Limit: limit,
  };
  if (status) {
    params.KeyConditionExpression += ' AND #status = :s';
    params.ExpressionAttributeNames = { '#status': 'status' };
    params.ExpressionAttributeValues[':s'] = status;
  }
  const result = await docClient.send(new QueryCommand(params));
  return jsonResponse(200, { recipients: result.Items || [], count: result.Count });
}

async function getContactJourney(ctx: Context, contactId: string) {
  const [contactResult, eventsResult] = await Promise.all([
    docClient.send(new GetCommand({ TableName: ctx.contactsTable, Key: { contact_id: contactId } })),
    docClient.send(
      new QueryCommand({
        TableName: ctx.subscriptionLedgerTable,
        KeyConditionExpression: 'email_hash = :h',
        ExpressionAttributeValues: { ':h': contactId }, // placeholder; would need email hash
      }),
    ),
  ]);
  return jsonResponse(200, { contact: contactResult.Item, events: eventsResult.Items || [] });
}

async function getCampaignMetrics(ctx: Context, campaignId: string) {
  // Count by status using by-status GSI
  const statuses = ['QUEUED', 'SENT', 'DELIVERED', 'BOUNCED', 'BOUNCE_TEMP', 'COMPLAINED', 'UNSUBSCRIBED'];
  const counts: Record<string, number> = {};
  await Promise.all(
    statuses.map(async (status) => {
      const result = await docClient.send(
        new QueryCommand({
          TableName: ctx.recipientsTable,
          IndexName: 'by-status',
          KeyConditionExpression: 'campaign_id = :c AND #status = :s',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':c': campaignId, ':s': status },
          Select: 'COUNT',
        }),
      );
      counts[status] = result.Count || 0;
    }),
  );
  return counts;
}

async function getBatchMetrics(ctx: Context, campaignId: string, batchId: string) {
  const result = await docClient.send(
    new ScanCommand({
      TableName: ctx.recipientsTable,
      FilterExpression: 'campaign_id = :c AND list_id = :b',
      ExpressionAttributeValues: { ':c': campaignId, ':b': batchId },
    }),
  );
  const recipients = result.Items || [];
  const metrics: Record<string, number> = {};
  for (const r of recipients) {
    const status = (r.status as string) || 'UNKNOWN';
    metrics[status] = (metrics[status] || 0) + 1;
  }
  return jsonResponse(200, { campaign_id: campaignId, batch_id: batchId, metrics, total: recipients.length });
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  if (!await authorize(event)) {
    return jsonResponse(401, { error: 'Unauthorized' });
  }

  const ctx = getContext();
  const method = event.requestContext.http.method;
  const path = event.rawPath || '';
  const body = event.body ? JSON.parse(Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf-8').toString('utf-8')) : {};
  const query = event.queryStringParameters || {};

  try {
    if (path === '/campaigns' && method === 'POST') return await createCampaign(ctx, body);
    if (path === '/campaigns' && method === 'GET') return await listCampaigns(ctx);
    if (path.match(/^\/campaigns\/[^/]+$/) && method === 'GET') return await getCampaign(ctx, path.split('/')[2]);
    if (path.match(/^\/campaigns\/[^/]+$/) && method === 'PATCH') return await updateCampaignState(ctx, path.split('/')[2], body);
    if (path.match(/^\/campaigns\/[^/]+\/recipients$/) && method === 'GET') return await listRecipients(ctx, path.split('/')[2], query);
    if (path.match(/^\/campaigns\/[^/]+\/batches\/[^/]+$/) && method === 'GET') return await getBatchMetrics(ctx, path.split('/')[2], path.split('/')[4]);
    if (path.match(/^\/contacts\/[^/]+$/) && method === 'GET') return await getContactJourney(ctx, path.split('/')[2]);

    return jsonResponse(404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
  }
}
