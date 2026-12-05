import { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand, PutCommand, UpdateCommand, BatchWriteCommand, BatchGetCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { SQSClient, SendMessageCommand, SendMessageBatchCommand, type SendMessageBatchRequestEntry } from '@aws-sdk/client-sqs';
import { createHash } from 'crypto';
import { ulid } from 'ulidx';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sesClient = new SESv2Client({});
const secretsClient = new SecretsManagerClient({});
const sqsClient = new SQSClient({});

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
      subject: body.subject || 'A message from Lexara',
      text: body.content_text || body.text || 'Hello,\n\nThis is a message from Lexara.\n\nUnsubscribe: {{unsubscribe_url}}',
      html: body.content_html || body.html || '<p>Hello,</p><p>This is a message from Lexara.</p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>',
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

function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)(?:\|([^}]+))?\}\}/g, (_match, key: string, fallback: string) => {
    const value = vars[key];
    if (value !== undefined && value !== null && value !== '') return value;
    if (fallback !== undefined) return fallback;
    return '';
  });
}

async function sendTestCampaign(ctx: Context, campaignId: string, body: Record<string, unknown>) {
  const campaign = await docClient.send(
    new GetCommand({ TableName: ctx.campaignsTable, Key: { campaign_id: campaignId } }),
  );
  if (!campaign.Item) return jsonResponse(404, { error: 'Campaign not found' });

  const to = (body.email as string || '').toLowerCase().trim();
  if (!to || !isValidEmail(to)) {
    return jsonResponse(400, { error: 'A valid test email address is required' });
  }

  const template = (campaign.Item.template || {}) as Record<string, string>;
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
        FromEmailAddress: campaign.Item.from_address as string,
        ReplyToAddresses: campaign.Item.reply_to ? [(campaign.Item.reply_to as string)] : undefined,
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
        ConfigurationSetName: (campaign.Item.configuration_set_name as string) || process.env.DEFAULT_CONFIG_SET || 'lexara-bulk',
      }),
    );
    return jsonResponse(200, { campaign_id: campaignId, sent: true, to });
  } catch (err: any) {
    return jsonResponse(502, { error: err.message || 'SES send failed' });
  }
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
  const requestedLimit = parseInt(safeQuery.limit || '100', 10);
  const limit = Math.min(Math.max(requestedLimit, 1), 100);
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
  const recipients = (result.Items || []) as Record<string, unknown>[];

  // Merge enhancement status from contacts
  const contactIds = [...new Set(recipients.map((r) => r.contact_id as string).filter(Boolean))];
  if (contactIds.length > 0) {
    const contacts = await batchGetContacts(ctx, contactIds);
    const contactsById = new Map(contacts.map((c) => [c.contact_id as string, c]));
    for (const recipient of recipients) {
      const contact = contactsById.get(recipient.contact_id as string);
      if (contact) {
        recipient.enhancement_status = contact.enhancement_status;
        recipient.enhancement_queued_at = contact.enhancement_queued_at;
        recipient.enhancement_completed_at = contact.enhancement_completed_at;
      }
    }
  }

  return jsonResponse(200, { recipients, count: result.Count });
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

interface EnhancementResult {
  contact_id: string;
  email?: string;
  enhancement_status: string;
  enhancement_queued_at?: string;
  enhancement_started_at?: string;
  enhancement_completed_at?: string;
  enhancement_results?: Record<string, unknown>;
  enhancement_error?: string;
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function batchGetContacts(
  ctx: Context,
  contactIds: string[],
): Promise<Record<string, unknown>[]> {
  const contacts: Record<string, unknown>[] = [];
  for (const ids of chunk(contactIds, 100)) {
    let unprocessedKeys: Record<string, unknown>[] | undefined = ids.map((id) => ({ contact_id: id }));
    for (let attempt = 0; attempt < 5 && unprocessedKeys && unprocessedKeys.length > 0; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** attempt, 8000)));
      }
      const result = await docClient.send(
        new BatchGetCommand({
          RequestItems: { [ctx.contactsTable]: { Keys: unprocessedKeys } },
        }),
      );
      const items = (result.Responses?.[ctx.contactsTable] || []) as Record<string, unknown>[];
      contacts.push(...items);
      unprocessedKeys = result.UnprocessedKeys?.[ctx.contactsTable] as Record<string, unknown>[] | undefined;
    }
    if (unprocessedKeys && unprocessedKeys.length > 0) {
      throw new Error(`Failed to fetch ${unprocessedKeys.length} contacts`);
    }
  }
  return contacts;
}

function toEnhancementResult(item: Record<string, unknown>): EnhancementResult {
  return {
    contact_id: (item.contact_id as string) || '',
    email: (item.email as string) || undefined,
    enhancement_status: (item.enhancement_status as string) || 'NOT_QUEUED',
    enhancement_queued_at: (item.enhancement_queued_at as string) || undefined,
    enhancement_started_at: (item.enhancement_started_at as string) || undefined,
    enhancement_completed_at: (item.enhancement_completed_at as string) || undefined,
    enhancement_results: item.enhancement_results as Record<string, unknown> | undefined,
    enhancement_error: (item.enhancement_error as string) || undefined,
  };
}

async function queueContactEnhancement(ctx: Context, contactId: string) {
  const contactResult = await docClient.send(
    new GetCommand({ TableName: ctx.contactsTable, Key: { contact_id: contactId } }),
  );
  if (!contactResult.Item) return jsonResponse(404, { error: 'Contact not found' });

  const status = (contactResult.Item.enhancement_status as string) || 'NOT_QUEUED';
  if (status === 'QUEUED' || status === 'PROCESSING') {
    return jsonResponse(200, toEnhancementResult(contactResult.Item));
  }

  const now = new Date().toISOString();
  const updated: Record<string, unknown> = {
    ...contactResult.Item,
    enhancement_status: 'QUEUED',
    enhancement_queued_at: now,
    enhancement_error: undefined,
  };

  await docClient.send(
    new PutCommand({
      TableName: ctx.contactsTable,
      Item: updated,
    }),
  );

  const queueUrl = process.env.CONTACT_ENHANCEMENT_QUEUE_URL;
  if (queueUrl) {
    await sqsClient.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify({
          contact_id: contactId,
          email: contactResult.Item.email,
          email_hash: contactResult.Item.email_hash,
          requested_at: now,
        }),
        MessageAttributes: {
          contact_id: { DataType: 'String', StringValue: contactId },
        },
      }),
    );
  }

  return jsonResponse(200, toEnhancementResult(updated));
}

async function getContactEnhancement(ctx: Context, contactId: string) {
  const contactResult = await docClient.send(
    new GetCommand({ TableName: ctx.contactsTable, Key: { contact_id: contactId } }),
  );
  if (!contactResult.Item) return jsonResponse(404, { error: 'Contact not found' });
  return jsonResponse(200, toEnhancementResult(contactResult.Item));
}

async function queueCampaignEnhancements(ctx: Context, campaignId: string) {
  // Verify campaign exists
  const campaign = await docClient.send(
    new GetCommand({ TableName: ctx.campaignsTable, Key: { campaign_id: campaignId } }),
  );
  if (!campaign.Item) return jsonResponse(404, { error: 'Campaign not found' });

  const queueUrl = process.env.CONTACT_ENHANCEMENT_QUEUE_URL;
  if (!queueUrl) return jsonResponse(503, { error: 'Enhancement queue is not configured' });

  let queued = 0;
  let scanned = 0;
  let lastKey: Record<string, unknown> | undefined;
  const now = new Date().toISOString();

  do {
    const result = await docClient.send(
      new QueryCommand({
        TableName: ctx.recipientsTable,
        KeyConditionExpression: 'campaign_id = :c',
        ExpressionAttributeValues: { ':c': campaignId },
        Limit: 1000,
        ExclusiveStartKey: lastKey,
      }),
    );
    const recipients = result.Items || [];
    scanned += recipients.length;

    const contactIds = [...new Set(recipients.map((r) => r.contact_id as string).filter(Boolean))];
    if (contactIds.length > 0) {
      const contacts = await batchGetContacts(ctx, contactIds);
      const eligible = contacts.filter((contact) => {
        const status = (contact.enhancement_status as string) || 'NOT_QUEUED';
        return status !== 'QUEUED' && status !== 'PROCESSING' && status !== 'COMPLETED';
      });

      // Batch write contact status updates (25 per BatchWriteCommand)
      const updates = eligible.map((contact) => ({
        ...contact,
        enhancement_status: 'QUEUED',
        enhancement_queued_at: now,
        enhancement_error: undefined,
      }));
      await writeBatch(ctx.contactsTable, updates);

      // Batch send SQS messages (10 per SendMessageBatchCommand)
      const entries: SendMessageBatchRequestEntry[] = eligible.map((contact, index) => ({
        Id: String(index),
        MessageBody: JSON.stringify({
          contact_id: contact.contact_id,
          email: contact.email,
          email_hash: contact.email_hash,
          campaign_id: campaignId,
          requested_at: now,
        }),
        MessageAttributes: {
          contact_id: { DataType: 'String', StringValue: contact.contact_id as string },
        },
      }));

      for (const batch of chunk(entries, 10)) {
        let unprocessed: SendMessageBatchRequestEntry[] | undefined = batch;
        for (let attempt = 0; attempt < 5 && unprocessed && unprocessed.length > 0; attempt++) {
          if (attempt > 0) {
            await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** attempt, 8000)));
          }
          const batchResult: { Failed?: Array<{ Id?: string }>; Successful?: unknown[] } = await sqsClient.send(
            new SendMessageBatchCommand({ QueueUrl: queueUrl, Entries: unprocessed }),
          );
          const failedIds = new Set((batchResult.Failed || []).map((f: { Id?: string }) => f.Id));
          unprocessed = batch.filter((entry) => failedIds.has(entry.Id));
        }
        if (unprocessed && unprocessed.length > 0) {
          throw new Error(`Failed to enqueue ${unprocessed.length} enhancement messages`);
        }
      }

      queued += eligible.length;
    }

    lastKey = result.LastEvaluatedKey;
  } while (lastKey && scanned < 100000);

  return jsonResponse(200, { campaign_id: campaignId, queued, scanned });
}

async function getCampaignEnhancements(ctx: Context, campaignId: string) {
  // Verify campaign exists
  const campaign = await docClient.send(
    new GetCommand({ TableName: ctx.campaignsTable, Key: { campaign_id: campaignId } }),
  );
  if (!campaign.Item) return jsonResponse(404, { error: 'Campaign not found' });

  const counts: Record<string, number> = {
    NOT_QUEUED: 0,
    QUEUED: 0,
    PROCESSING: 0,
    COMPLETED: 0,
    FAILED: 0,
  };
  const sample: EnhancementResult[] = [];
  let scanned = 0;
  let lastKey: Record<string, unknown> | undefined;

  do {
    const result = await docClient.send(
      new QueryCommand({
        TableName: ctx.recipientsTable,
        KeyConditionExpression: 'campaign_id = :c',
        ExpressionAttributeValues: { ':c': campaignId },
        Limit: 1000,
        ExclusiveStartKey: lastKey,
      }),
    );
    const recipients = result.Items || [];
    scanned += recipients.length;

    const contactIds = [...new Set(recipients.map((r) => r.contact_id as string).filter(Boolean))];
    if (contactIds.length > 0) {
      const contacts = await batchGetContacts(ctx, contactIds);
      for (const contact of contacts) {
        const status = (contact.enhancement_status as string) || 'NOT_QUEUED';
        counts[status] = (counts[status] || 0) + 1;
        if (sample.length < 10) sample.push(toEnhancementResult(contact));
      }
    }

    lastKey = result.LastEvaluatedKey;
  } while (lastKey && scanned < 100000);

  return jsonResponse(200, { campaign_id: campaignId, counts, sample, scanned });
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

async function addRecipients(ctx: Context, campaignId: string, body: Record<string, unknown>) {
  const inputs = body.recipients as RecipientInput[] | undefined;
  if (!Array.isArray(inputs) || inputs.length === 0) {
    return jsonResponse(400, { error: 'recipients must be a non-empty array' });
  }

  const listId = (body.list_id as string) || `manual-${Date.now()}`;
  const now = new Date().toISOString();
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
    if (path.match(/^\/campaigns\/[^/]+\/recipients$/) && method === 'POST') return await addRecipients(ctx, path.split('/')[2], body);
    if (path.match(/^\/campaigns\/[^/]+\/test-send$/) && method === 'POST') return await sendTestCampaign(ctx, path.split('/')[2], body);
    if (path.match(/^\/campaigns\/[^/]+\/batches\/[^/]+$/) && method === 'GET') return await getBatchMetrics(ctx, path.split('/')[2], path.split('/')[4]);
    if (path.match(/^\/campaigns\/[^/]+\/enhancements$/) && method === 'POST') return await queueCampaignEnhancements(ctx, path.split('/')[2]);
    if (path.match(/^\/campaigns\/[^/]+\/enhancements$/) && method === 'GET') return await getCampaignEnhancements(ctx, path.split('/')[2]);
    if (path.match(/^\/contacts\/[^/]+\/enhancement$/) && method === 'POST') return await queueContactEnhancement(ctx, path.split('/')[2]);
    if (path.match(/^\/contacts\/[^/]+\/enhancement$/) && method === 'GET') return await getContactEnhancement(ctx, path.split('/')[2]);
    if (path.match(/^\/contacts\/[^/]+$/) && method === 'GET') return await getContactJourney(ctx, path.split('/')[2]);

    return jsonResponse(404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
  }
}
