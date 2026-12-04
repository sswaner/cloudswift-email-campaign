import { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand, PutCommand, UpdateCommand, BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { createHash } from 'crypto';
import { ulid } from 'ulidx';
import { TENANT_INDEX, tenantIdFromHeaders, visibleToTenant } from '../lib/tenant';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sesClient = new SESv2Client({});
const secretsClient = new SecretsManagerClient({});

interface Context {
  campaignsTable: string;
  recipientsTable: string;
  contactsTable: string;
  listsTable: string;
  suppressionTable: string;
  subscriptionLedgerTable: string;
  testSendsTable: string;
}

function getContext(): Context {
  return {
    campaignsTable: requireEnv('CAMPAIGNS_TABLE'),
    recipientsTable: requireEnv('RECIPIENTS_TABLE'),
    contactsTable: requireEnv('CONTACTS_TABLE'),
    listsTable: requireEnv('LISTS_TABLE'),
    suppressionTable: requireEnv('SUPPRESSION_TABLE'),
    subscriptionLedgerTable: requireEnv('SUBSCRIPTION_LEDGER_TABLE'),
    testSendsTable: requireEnv('TEST_SENDS_TABLE'),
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

function notFound(): APIGatewayProxyResultV2 {
  return jsonResponse(404, { error: 'Campaign not found' });
}

let cachedKey: string | undefined;
let cacheTime = 0;
const CACHE_TTL_MS = 5 * 60 * 1000;

/** Test hook. Production callers never reset the key cache. */
export function resetAuthCacheForTests(): void {
  cachedKey = undefined;
  cacheTime = 0;
}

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
  const provided = headerValue(event.headers, 'x-api-key');
  if (!provided) return false;
  try {
    return provided === await getExpectedApiKey();
  } catch (err) {
    console.error('Auth error:', err);
    return false;
  }
}

function headerValue(
  headers: APIGatewayProxyEventV2['headers'] | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === 'string') return value;
  }
  return undefined;
}

function hashEmail(email: string): string {
  return createHash('sha256').update(email.toLowerCase().trim()).digest('hex');
}

function getDomain(email: string): string {
  return email.split('@')[1]?.toLowerCase() || '';
}

function detectProvider(domain: string): string {
  if (/gmail\.com$/.test(domain)) return 'google';
  if (/outlook\.com$|hotmail\.com$|live\.com$|msn\.com$/.test(domain)) return 'microsoft';
  if (/yahoo\.com$|aol\.com$|verizon\.net$/.test(domain)) return 'yahoo';
  if (/icloud\.com$|me\.com$|mac\.com$/.test(domain)) return 'apple';
  return 'other';
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isConditionalCheckFailed(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: string }).name === 'ConditionalCheckFailedException';
}

type OwnedCampaign =
  | { ok: true; item: Record<string, unknown> }
  | { ok: false; response: APIGatewayProxyResultV2 };

async function requireOwnedCampaign(ctx: Context, campaignId: string, tenantId: string): Promise<OwnedCampaign> {
  const result = await docClient.send(
    new GetCommand({ TableName: ctx.campaignsTable, Key: { campaign_id: campaignId } }),
  );
  const item = result.Item as Record<string, unknown> | undefined;
  if (!item || item.tenant_id !== tenantId) {
    return { ok: false, response: notFound() };
  }
  return { ok: true, item };
}

async function isSuppressed(ctx: Context, emailHash: string): Promise<boolean> {
  const result = await docClient.send(new GetCommand({ TableName: ctx.suppressionTable, Key: { email_hash: emailHash } }));
  return !!result.Item;
}

async function existingContactByEmail(ctx: Context, emailHash: string): Promise<{ contact_id: string } | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: ctx.contactsTable,
      IndexName: 'by-email-hash',
      KeyConditionExpression: 'email_hash = :h',
      ExpressionAttributeValues: { ':h': emailHash },
      Limit: 1,
    }),
  );
  const item = result.Items?.[0];
  return item ? { contact_id: item.contact_id as string } : null;
}

async function existingRecipientByEmailCampaign(ctx: Context, emailHash: string, campaignId: string): Promise<{ recipient_id: string } | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: ctx.recipientsTable,
      IndexName: 'by-email-hash-campaign',
      KeyConditionExpression: 'email_hash = :h AND campaign_id = :c',
      ExpressionAttributeValues: { ':h': emailHash, ':c': campaignId },
      Limit: 1,
    }),
  );
  const item = result.Items?.[0];
  return item ? { recipient_id: item.recipient_id as string } : null;
}

async function createCampaign(ctx: Context, tenantId: string, body: Record<string, unknown>) {
  const campaignId = (body.campaign_id as string) || ulid();
  const now = new Date().toISOString();
  const item = {
    campaign_id: campaignId,
    tenant_id: tenantId,
    name: body.name || 'Untitled campaign',
    description: body.description || '',
    from_address: body.from_address || process.env.DEFAULT_FROM_ADDRESS || 'Amy, Lexara <amy@lexara.vip>',
    reply_to: body.reply_to || process.env.DEFAULT_REPLY_TO || 'amy@lexara.com',
    configuration_set_name: body.configuration_set_name || process.env.DEFAULT_CONFIG_SET || 'lexara-bulk',
    status: 'DRAFT',
    send_rate_per_minute: body.send_rate_per_minute || 60,
    paused: false,
    template: body.template || {
      subject: body.subject || 'A message from Lexara',
      text: body.content_text || body.text || 'Hello,\n\nThis is a message from Lexara.\n\nUnsubscribe: {{unsubscribe_url}}',
      html: body.content_html || body.html || '<p>Hello,</p><p>This is a message from Lexara.</p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>',
    },
    created_at: now,
    updated_at: now,
  };
  try {
    await docClient.send(
      new PutCommand({
        TableName: ctx.campaignsTable,
        Item: item,
        ConditionExpression: 'attribute_not_exists(campaign_id)',
      }),
    );
  } catch (err) {
    if (isConditionalCheckFailed(err)) {
      return jsonResponse(409, { error: 'Campaign id already exists' });
    }
    throw err;
  }
  return jsonResponse(201, { campaign_id: campaignId, status: 'created' });
}

async function getCampaign(ctx: Context, tenantId: string, campaignId: string) {
  const owned = await requireOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;
  const metrics = await getCampaignMetrics(ctx, campaignId);
  return jsonResponse(200, { ...owned.item, metrics });
}

async function listCampaigns(ctx: Context, tenantId: string) {
  const campaigns: Record<string, unknown>[] = [];
  let startKey: Record<string, unknown> | undefined;
  for (let page = 0; page < 50; page++) {
    const result = await docClient.send(
      new QueryCommand({
        TableName: ctx.campaignsTable,
        IndexName: TENANT_INDEX,
        KeyConditionExpression: 'tenant_id = :tenant',
        ExpressionAttributeValues: { ':tenant': tenantId },
        ExclusiveStartKey: startKey,
      }),
    );
    // The GSI partition key already limits this page to :tenant. The check
    // below drops a mixed page so another tenant cannot leak through.
    for (const item of result.Items || []) {
      if (item.tenant_id === tenantId) campaigns.push(item);
    }
    startKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (!startKey) break;
  }
  return jsonResponse(200, { campaigns });
}

function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)(?:\|([^}]+))?\}\}/g, (_match, key: string, fallback: string) => {
    const value = vars[key];
    if (value !== undefined && value !== null && value !== '') return value;
    if (fallback !== undefined) return fallback;
    return '';
  });
}

async function recordTestSend(ctx: Context, tenantId: string, campaignId: string, to: string) {
  const now = new Date().toISOString();
  await docClient.send(
    new PutCommand({
      TableName: ctx.testSendsTable,
      Item: {
        campaign_id: campaignId,
        test_send_id: ulid(),
        tenant_id: tenantId,
        to,
        created_at: now,
      },
    }),
  );
}

async function sendTestCampaign(ctx: Context, tenantId: string, campaignId: string, body: Record<string, unknown>) {
  const owned = await requireOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;

  const to = ((body.email as string) || '').toLowerCase().trim();
  if (!to || !isValidEmail(to)) {
    return jsonResponse(400, { error: 'A valid test email address is required' });
  }

  const template = (owned.item.template || {}) as Record<string, string>;
  const vars: Record<string, string> = {
    contact_id: 'test-contact',
    recipient_id: 'test-recipient',
    first_name: (body.first_name as string) || 'there',
    last_name: 'Doe',
    company: (body.company as string) || 'your firm',
    title: '',
    city: '',
    state: '',
    phone: '',
    unsubscribe_url: 'https://unsub.lexara.vip/test',
    oneclick_url: 'https://unsub.lexara.vip/test',
    mailto_unsubscribe: 'unsubscribe@optout.lexara.vip',
  };

  const subject = renderTemplate(template.subject || 'Test', vars);
  const textBody = renderTemplate(template.text || '', vars);
  const htmlBody = renderTemplate(template.html || '', vars);

  try {
    await sesClient.send(
      new SendEmailCommand({
        FromEmailAddress: owned.item.from_address as string,
        ReplyToAddresses: owned.item.reply_to ? [(owned.item.reply_to as string)] : undefined,
        Destination: { ToAddresses: [to] },
        Content: {
          Simple: {
            Subject: { Data: subject, Charset: 'UTF-8' },
            Body: {
              Text: { Data: textBody, Charset: 'UTF-8' },
              Html: htmlBody ? { Data: htmlBody, Charset: 'UTF-8' } : undefined,
            },
          },
        },
        ConfigurationSetName: (owned.item.configuration_set_name as string) || process.env.DEFAULT_CONFIG_SET || 'lexara-bulk',
      }),
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'SES send failed';
    return jsonResponse(502, { error: message });
  }

  try {
    await recordTestSend(ctx, tenantId, campaignId, to);
  } catch (err) {
    console.error('Test send record failed:', err);
    return jsonResponse(500, { error: 'Test email was sent but the send record could not be saved' });
  }
  return jsonResponse(200, { campaign_id: campaignId, sent: true, to });
}

async function updateCampaignState(ctx: Context, tenantId: string, campaignId: string, body: Record<string, unknown>) {
  const owned = await requireOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;

  const updates: string[] = [];
  const values: Record<string, unknown> = { ':owner': tenantId };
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
  if (typeof body.name === 'string') {
    updates.push('#name = :name');
    names['#name'] = 'name';
    values[':name'] = body.name;
  }
  if (typeof body.description === 'string') {
    updates.push('#description = :description');
    names['#description'] = 'description';
    values[':description'] = body.description;
  }
  if (typeof body.from_address === 'string') {
    updates.push('from_address = :from_address');
    values[':from_address'] = body.from_address;
  }
  if (typeof body.reply_to === 'string') {
    updates.push('reply_to = :reply_to');
    values[':reply_to'] = body.reply_to;
  }
  if (body.template && typeof body.template === 'object') {
    updates.push('#template = :template');
    names['#template'] = 'template';
    values[':template'] = body.template;
  }

  if (updates.length === 0) {
    return jsonResponse(400, { error: 'No valid fields to update' });
  }

  values[':now'] = new Date().toISOString();
  updates.push('updated_at = :now');

  const updateInput: {
    TableName: string;
    Key: { campaign_id: string };
    UpdateExpression: string;
    ExpressionAttributeValues: Record<string, unknown>;
    ExpressionAttributeNames?: Record<string, string>;
    ConditionExpression: string;
  } = {
    TableName: ctx.campaignsTable,
    Key: { campaign_id: campaignId },
    UpdateExpression: 'SET ' + updates.join(', '),
    ExpressionAttributeValues: values,
    ConditionExpression: 'tenant_id = :owner',
  };
  if (Object.keys(names).length > 0) {
    updateInput.ExpressionAttributeNames = names;
  }

  try {
    await docClient.send(new UpdateCommand(updateInput));
  } catch (err) {
    if (isConditionalCheckFailed(err)) return notFound();
    throw err;
  }
  return jsonResponse(200, { campaign_id: campaignId, updated: true });
}

async function listRecipients(ctx: Context, tenantId: string, campaignId: string, query: APIGatewayProxyEventV2['queryStringParameters']) {
  const owned = await requireOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;

  const safeQuery = query || {};
  const status = safeQuery.status;
  const limit = parseInt(safeQuery.limit || '100', 10);
  const params: {
    TableName: string;
    IndexName: string;
    KeyConditionExpression: string;
    ExpressionAttributeValues: Record<string, unknown>;
    ExpressionAttributeNames?: Record<string, string>;
    FilterExpression: string;
    Limit: number;
  } = {
    TableName: ctx.recipientsTable,
    IndexName: 'by-status',
    KeyConditionExpression: 'campaign_id = :c',
    FilterExpression: 'attribute_not_exists(tenant_id) OR tenant_id = :empty OR tenant_id = :tenant',
    ExpressionAttributeValues: { ':c': campaignId, ':empty': '', ':tenant': tenantId },
    Limit: limit,
  };
  if (status) {
    params.KeyConditionExpression += ' AND #status = :s';
    params.ExpressionAttributeNames = { '#status': 'status' };
    params.ExpressionAttributeValues[':s'] = status;
  }
  const result = await docClient.send(new QueryCommand(params));
  const recipients = (result.Items || []).filter((item) => visibleToTenant(item, tenantId));
  return jsonResponse(200, { recipients, count: recipients.length });
}

async function getContactJourney(ctx: Context, contactId: string) {
  const contactResult = await docClient.send(
    new GetCommand({ TableName: ctx.contactsTable, Key: { contact_id: contactId } }),
  );
  if (!contactResult.Item) {
    return jsonResponse(404, { error: 'Contact not found' });
  }
  const emailHash = contactResult.Item.email_hash as string | undefined;
  const eventsResult = emailHash
    ? await docClient.send(
        new QueryCommand({
          TableName: ctx.subscriptionLedgerTable,
          KeyConditionExpression: 'email_hash = :h',
          ExpressionAttributeValues: { ':h': emailHash },
        }),
      )
    : { Items: [] };
  return jsonResponse(200, { contact: contactResult.Item, events: eventsResult.Items || [] });
}

async function getCampaignMetrics(ctx: Context, campaignId: string) {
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

const KNOWN_FIELDS = new Set(['email', 'first_name', 'last_name', 'company', 'title', 'phone', 'city', 'state']);

interface RecipientInput {
  email: string;
  first_name?: string;
  last_name?: string;
  company?: string;
  title?: string;
  phone?: string;
  city?: string;
  state?: string;
  [key: string]: unknown;
}

function extractAttributes(raw: Record<string, unknown>): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_FIELDS.has(key) && typeof value === 'string' && value.trim()) {
      attributes[key] = value.trim();
    }
  }
  return attributes;
}

async function loadBatch(ctx: Context, listId: string): Promise<Record<string, unknown> | undefined> {
  const existing = await docClient.send(new GetCommand({ TableName: ctx.listsTable, Key: { list_id: listId } }));
  return existing.Item as Record<string, unknown> | undefined;
}

function batchConflict(
  existing: Record<string, unknown> | undefined,
  tenantId: string,
  campaignId: string,
): APIGatewayProxyResultV2 | null {
  if (!existing) return null;
  const owner = existing.tenant_id;
  if (typeof owner === 'string' && owner && owner !== tenantId) return notFound();
  const campaign = existing.campaign_id;
  if (typeof campaign === 'string' && campaign && campaign !== campaignId) {
    return jsonResponse(409, { error: 'Batch id is already in use' });
  }
  return null;
}

async function saveBatch(
  ctx: Context,
  listId: string,
  tenantId: string,
  campaignId: string,
  now: string,
  existing: Record<string, unknown> | undefined,
) {
  if (!existing) {
    await docClient.send(
      new PutCommand({
        TableName: ctx.listsTable,
        Item: {
          list_id: listId,
          campaign_id: campaignId,
          tenant_id: tenantId,
          source: 'admin-recipients',
          created_at: now,
          updated_at: now,
        },
        ConditionExpression: 'attribute_not_exists(list_id)',
      }),
    );
    return;
  }
  await docClient.send(
    new UpdateCommand({
      TableName: ctx.listsTable,
      Key: { list_id: listId },
      UpdateExpression: 'SET tenant_id = :tenant, campaign_id = :campaign, updated_at = :now',
      ConditionExpression: 'attribute_not_exists(tenant_id) OR tenant_id = :empty OR tenant_id = :tenant',
      ExpressionAttributeValues: {
        ':tenant': tenantId,
        ':empty': '',
        ':campaign': campaignId,
        ':now': now,
      },
    }),
  );
}

async function addRecipients(ctx: Context, tenantId: string, campaignId: string, body: Record<string, unknown>) {
  const owned = await requireOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;

  const inputs = body.recipients as RecipientInput[] | undefined;
  if (!Array.isArray(inputs) || inputs.length === 0) {
    return jsonResponse(400, { error: 'recipients must be a non-empty array' });
  }

  const listId = (body.list_id as string) || `manual-${Date.now()}`;
  const existingBatch = await loadBatch(ctx, listId);
  const conflict = batchConflict(existingBatch, tenantId, campaignId);
  if (conflict) return conflict;

  const now = new Date().toISOString();
  // Claim the batch before any recipient write. A lost race returns 404
  // with no recipient rows left behind.
  try {
    await saveBatch(ctx, listId, tenantId, campaignId, now, existingBatch);
  } catch (err) {
    if (isConditionalCheckFailed(err)) return notFound();
    throw err;
  }
  const seenEmails = new Set<string>();
  const contactsBatch: Record<string, unknown>[] = [];
  const recipientsBatch: Record<string, unknown>[] = [];
  const results = {
    processed: 0,
    valid: 0,
    invalid: 0,
    suppressed: 0,
    duplicates: 0,
    contactsCreated: 0,
    recipientsCreated: 0,
    errors: [] as string[],
  };

  for (const [idx, raw] of inputs.entries()) {
    results.processed++;
    const email = (raw.email || '').toString().toLowerCase().trim();
    if (!email || !isValidEmail(email)) {
      results.invalid++;
      results.errors.push(`Row ${idx + 1}: invalid email "${email}"`);
      continue;
    }
    if (seenEmails.has(email)) {
      results.duplicates++;
      continue;
    }
    seenEmails.add(email);

    const emailHash = hashEmail(email);
    const domain = getDomain(email);
    const provider = detectProvider(domain);

    if (await isSuppressed(ctx, emailHash)) {
      results.suppressed++;
      continue;
    }

    const existingRecipient = await existingRecipientByEmailCampaign(ctx, emailHash, campaignId);
    if (existingRecipient) {
      results.duplicates++;
      continue;
    }

    let existingContact = await existingContactByEmail(ctx, emailHash);
    let contactId: string;
    if (!existingContact) {
      contactId = ulid();
      contactsBatch.push({
        contact_id: contactId,
        email_hash: emailHash,
        email,
        first_name: raw.first_name || null,
        last_name: raw.last_name || null,
        company: raw.company || null,
        title: raw.title || null,
        phone: raw.phone || null,
        city: raw.city || null,
        state: raw.state || null,
        attributes: extractAttributes(raw),
        provider,
        first_seen_at: now,
        updated_at: now,
      });
      results.contactsCreated++;
    } else {
      contactId = existingContact.contact_id;
    }

    recipientsBatch.push({
      campaign_id: campaignId,
      recipient_id: ulid(),
      contact_id: contactId,
      email,
      email_hash: emailHash,
      domain,
      provider,
      priority: providerPriority(provider),
      status: 'QUEUED',
      list_id: listId,
      tenant_id: tenantId,
      created_at: now,
    });
    results.recipientsCreated++;
    results.valid++;

    if (contactsBatch.length >= 25) {
      await writeBatch(ctx.contactsTable, contactsBatch);
      contactsBatch.length = 0;
    }
    if (recipientsBatch.length >= 25) {
      await writeBatch(ctx.recipientsTable, recipientsBatch);
      recipientsBatch.length = 0;
    }
  }

  if (contactsBatch.length > 0) await writeBatch(ctx.contactsTable, contactsBatch);
  if (recipientsBatch.length > 0) await writeBatch(ctx.recipientsTable, recipientsBatch);

  return jsonResponse(201, { campaign_id: campaignId, list_id: listId, results });
}

function providerPriority(provider: string): number {
  switch (provider) {
    case 'google':
      return 1;
    case 'microsoft':
      return 2;
    case 'yahoo':
      return 3;
    case 'apple':
      return 4;
    default:
      return 5;
  }
}

async function writeBatch(tableName: string, items: Record<string, unknown>[]) {
  const chunks: Record<string, unknown>[][] = [];
  for (let i = 0; i < items.length; i += 25) {
    chunks.push(items.slice(i, i + 25));
  }
  for (const chunk of chunks) {
    let unprocessed: Record<string, unknown>[] | undefined = chunk;
    for (let attempt = 0; attempt < 5 && unprocessed && unprocessed.length > 0; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** attempt, 8000)));
      }
      const result: { UnprocessedItems?: Record<string, { PutRequest?: { Item?: Record<string, unknown> } }[]> } = await docClient.send(
        new BatchWriteCommand({
          RequestItems: { [tableName]: unprocessed.map((item) => ({ PutRequest: { Item: item } })) },
        }),
      );
      const returned = result.UnprocessedItems?.[tableName];
      unprocessed = returned
        ?.map((req) => req.PutRequest?.Item)
        .filter((item): item is Record<string, unknown> => !!item);
    }
    if (unprocessed && unprocessed.length > 0) {
      throw new Error(`Failed to write ${unprocessed.length} items to ${tableName}`);
    }
  }
}

async function getBatchMetrics(ctx: Context, tenantId: string, campaignId: string, batchId: string) {
  const owned = await requireOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;

  const result = await docClient.send(
    new ScanCommand({
      TableName: ctx.recipientsTable,
      FilterExpression: 'campaign_id = :c AND list_id = :b AND (attribute_not_exists(tenant_id) OR tenant_id = :empty OR tenant_id = :tenant)',
      ExpressionAttributeValues: { ':c': campaignId, ':b': batchId, ':empty': '', ':tenant': tenantId },
    }),
  );
  const recipients = (result.Items || []).filter((item) => visibleToTenant(item, tenantId));
  const metrics: Record<string, number> = {};
  for (const r of recipients) {
    const status = (r.status as string) || 'UNKNOWN';
    metrics[status] = (metrics[status] || 0) + 1;
  }
  return jsonResponse(200, { campaign_id: campaignId, batch_id: batchId, metrics, total: recipients.length });
}

function parseBody(event: APIGatewayProxyEventV2): { ok: true; body: Record<string, unknown> } | { ok: false; response: APIGatewayProxyResultV2 } {
  if (!event.body) return { ok: true, body: {} };
  try {
    const text = Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf-8').toString('utf-8');
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, response: jsonResponse(400, { error: 'Request body must be a JSON object' }) };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, response: jsonResponse(400, { error: 'Request body must be JSON' }) };
  }
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  // One shared admin key. There is no separately keyed operator route that
  // may omit the tenant header.
  if (!(await authorize(event))) {
    return jsonResponse(401, { error: 'Unauthorized' });
  }

  const tenantId = tenantIdFromHeaders(event.headers);
  if (!tenantId) {
    return jsonResponse(400, { error: 'X-Cloudswift-Tenant-Id header is required' });
  }

  const method = event.requestContext.http.method;
  const path = event.rawPath || '';
  const parsed = parseBody(event);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const query = event.queryStringParameters || {};

  try {
    const ctx = getContext();
    if (path === '/campaigns' && method === 'POST') return await createCampaign(ctx, tenantId, body);
    if (path === '/campaigns' && method === 'GET') return await listCampaigns(ctx, tenantId);
    if (path.match(/^\/campaigns\/[^/]+$/) && method === 'GET') return await getCampaign(ctx, tenantId, path.split('/')[2]);
    if (path.match(/^\/campaigns\/[^/]+$/) && method === 'PATCH') return await updateCampaignState(ctx, tenantId, path.split('/')[2], body);
    if (path.match(/^\/campaigns\/[^/]+\/recipients$/) && method === 'GET') return await listRecipients(ctx, tenantId, path.split('/')[2], query);
    if (path.match(/^\/campaigns\/[^/]+\/recipients$/) && method === 'POST') return await addRecipients(ctx, tenantId, path.split('/')[2], body);
    if (path.match(/^\/campaigns\/[^/]+\/test-send$/) && method === 'POST') return await sendTestCampaign(ctx, tenantId, path.split('/')[2], body);
    if (path.match(/^\/campaigns\/[^/]+\/batches\/[^/]+$/) && method === 'GET') {
      return await getBatchMetrics(ctx, tenantId, path.split('/')[2], path.split('/')[4]);
    }
    if (path.match(/^\/contacts\/[^/]+$/) && method === 'GET') return await getContactJourney(ctx, path.split('/')[2]);

    return jsonResponse(404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
  }
}
