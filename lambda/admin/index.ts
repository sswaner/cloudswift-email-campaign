import { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand, PutCommand, UpdateCommand, BatchWriteCommand, BatchGetCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SESv2Client, SendEmailCommand, CreateEmailIdentityCommand, DeleteEmailIdentityCommand, GetEmailIdentityCommand, GetAccountCommand } from '@aws-sdk/client-sesv2';
import { SQSClient, SendMessageCommand, SendMessageBatchCommand, type SendMessageBatchRequestEntry } from '@aws-sdk/client-sqs';
import { createHash } from 'crypto';
import { ulid } from 'ulidx';
import {
  CAMPAIGNS_BY_TENANT_INDEX,
  requireTenantId,
  storedTenantId,
  withTenantId,
  type TestSendRecord,
} from '../../lib/tenant-ownership';
import { resolveSending, identityIdFor, type SendingIdentity, type SendingIdentityKind } from '../../lib/sending-identity';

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
  sendingIdentitiesTable: string;
}

function getContext(): Context {
  return {
    campaignsTable: requireEnv('CAMPAIGNS_TABLE'),
    recipientsTable: requireEnv('RECIPIENTS_TABLE'),
    contactsTable: requireEnv('CONTACTS_TABLE'),
    listsTable: requireEnv('LISTS_TABLE'),
    suppressionTable: requireEnv('SUPPRESSION_TABLE'),
    subscriptionLedgerTable: requireEnv('SUBSCRIPTION_LEDGER_TABLE'),
    sendingIdentitiesTable: requireEnv('SENDING_IDENTITIES_TABLE'),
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

const CLICK_SESSION_GAP_MS = 5000;

function dedupeClickSessions<T extends { contact_id?: string; created_at?: string }>(clicks: T[]): T[] {
  const sorted = [...clicks].sort((a, b) => {
    const cida = a.contact_id || '';
    const cidb = b.contact_id || '';
    if (cida !== cidb) return cida.localeCompare(cidb);
    return (a.created_at || '').localeCompare(b.created_at || '');
  });
  const result: T[] = [];
  let lastContact = '';
  let lastTime = 0;
  for (const click of sorted) {
    const cid = click.contact_id || '';
    const time = new Date(click.created_at || 0).getTime();
    if (cid !== lastContact || Number.isNaN(time) || time - lastTime > CLICK_SESSION_GAP_MS) {
      result.push(click);
      lastContact = cid;
      lastTime = time;
    }
  }
  return result;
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

function notFound(): APIGatewayProxyResultV2 {
  return jsonResponse(404, { error: 'Campaign not found' });
}

function isConditionalCheckFailed(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: string }).name === 'ConditionalCheckFailedException';
}

function visibleCampaign(item: Record<string, unknown>, tenantId: string): Record<string, unknown> {
  const copy = { ...item };
  if (Array.isArray(copy.test_sends)) {
    copy.test_sends = copy.test_sends.filter((send) => {
      if (!send || typeof send !== 'object') return false;
      const owner = storedTenantId((send as TestSendRecord).tenant_id);
      return !owner || owner === tenantId;
    });
  }
  return copy;
}

async function loadOwnedCampaign(
  ctx: Context,
  campaignId: string,
  tenantId: string,
): Promise<{ ok: true; item: Record<string, unknown> } | { ok: false; response: APIGatewayProxyResultV2 }> {
  const result = await docClient.send(
    new GetCommand({ TableName: ctx.campaignsTable, Key: { campaign_id: campaignId } }),
  );
  if (storedTenantId(result.Item?.tenant_id) !== tenantId) {
    return { ok: false, response: notFound() };
  }
  return { ok: true, item: result.Item as Record<string, unknown> };
}

function neutralConfigurationSet(): string | undefined {
  const value = process.env.NEUTRAL_CONFIGURATION_SET?.trim();
  return value || undefined;
}

async function loadSendingIdentities(ctx: Context, tenantId: string): Promise<SendingIdentity[]> {
  const identities: SendingIdentity[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const result = await docClient.send(new QueryCommand({
      TableName: ctx.sendingIdentitiesTable,
      KeyConditionExpression: 'tenant_id = :t',
      ExpressionAttributeValues: { ':t': tenantId },
      ExclusiveStartKey: exclusiveStartKey,
    }));
    for (const item of result.Items || []) {
      if (storedTenantId(item.tenant_id) !== tenantId) continue;
      if (item.kind !== 'domain' && item.kind !== 'address') continue;
      if (typeof item.value !== 'string' || !item.value.trim()) continue;
      if (item.verification_status === 'DELETED') continue;
      identities.push({
        tenant_id: tenantId,
        identity_id: typeof item.identity_id === 'string' ? item.identity_id : '',
        kind: item.kind,
        value: item.value.trim().toLowerCase(),
        configuration_set_name: typeof item.configuration_set_name === 'string' ? item.configuration_set_name.trim() : undefined,
        verification_status: typeof item.verification_status === 'string' ? item.verification_status.trim() : undefined,
        dkim_tokens: Array.isArray(item.dkim_tokens) ? (item.dkim_tokens as string[]).filter((t) => typeof t === 'string' && t) : undefined,
      });
    }
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return identities;
}

async function listSendingIdentities(ctx: Context, tenantId: string) {
  const identities = await loadSendingIdentities(ctx, tenantId);
  return jsonResponse(200, {
    senders: identities.map((identity) => ({
      kind: identity.kind,
      value: identity.value,
      configuration_set_name: identity.configuration_set_name || null,
      verification_status: identity.verification_status || 'UNKNOWN',
      dkim_tokens: identity.dkim_tokens || undefined,
    })),
  });
}

async function getAccount(ctx: Context, _tenantId: string) {
  try {
    const account = await sesClient.send(new GetAccountCommand({}));
    return jsonResponse(200, {
      account: {
        sending_enabled: account.SendingEnabled,
        production_access_enabled: account.ProductionAccessEnabled,
        enforcement_status: account.EnforcementStatus,
        send_quota: account.SendQuota
          ? {
              max_sends_24_hours: account.SendQuota.Max24HourSend,
              max_send_rate: account.SendQuota.MaxSendRate,
              sent_last_24_hours: account.SendQuota.SentLast24Hours,
            }
          : undefined,

      },
    });
  } catch (err: any) {
    console.error('SES GetAccount failed:', err);
    return jsonResponse(502, { error: err.message || 'Could not fetch SES account' });
  }
}

async function createSendingIdentity(ctx: Context, tenantId: string, body: Record<string, unknown>) {
  const kind = body.kind === 'domain' || body.kind === 'address' ? body.kind : undefined;
  const value = typeof body.value === 'string' ? body.value.trim().toLowerCase() : '';
  if (!kind || !value) {
    return jsonResponse(400, { error: 'kind and value are required' });
  }
  if (kind === 'address' && !isValidEmail(value)) {
    return jsonResponse(400, { error: 'value must be a valid email address' });
  }
  if (kind === 'domain' && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value)) {
    return jsonResponse(400, { error: 'value must be a valid domain' });
  }

  const identityId = identityIdFor(kind as SendingIdentityKind, value);

  // Create in SES
  try {
    const input: any = { EmailIdentity: value };
    if (kind === 'domain') {
      input.DkimSigningAttributes = { NextSigningKeyLength: 'RSA_2048' };
    }
    await sesClient.send(new CreateEmailIdentityCommand(input));
  } catch (err: any) {
    console.error('SES CreateEmailIdentity failed:', err);
    return jsonResponse(502, { error: err.message || 'SES identity creation failed' });
  }

  // Retrieve DKIM tokens for domains
  let dkimTokens: string[] | undefined;
  if (kind === 'domain') {
    try {
      const result = await sesClient.send(new GetEmailIdentityCommand({ EmailIdentity: value }));
      dkimTokens = (result.DkimAttributes?.Tokens || []) as string[];
    } catch (err: any) {
      console.error('SES GetEmailIdentity failed:', err);
    }
  }

  const now = new Date().toISOString();
  const item: Record<string, unknown> = {
    tenant_id: tenantId,
    identity_id: identityId,
    kind,
    value,
    configuration_set_name: undefined,
    verification_status: 'PENDING',
    dkim_tokens: dkimTokens,
    created_at: now,
    updated_at: now,
  };

  try {
    await docClient.send(new PutCommand({
      TableName: ctx.sendingIdentitiesTable,
      Item: item,
      ConditionExpression: 'attribute_not_exists(identity_id) OR verification_status = :deleted',
      ExpressionAttributeValues: { ':deleted': 'DELETED' },
    }));
  } catch (err: any) {
    if (err.name === 'ConditionalCheckFailedException') {
      return jsonResponse(409, { error: 'Identity already exists' });
    }
    console.error('DynamoDB PutCommand failed:', err);
    return jsonResponse(502, { error: err.message || 'Could not store identity' });
  }

  return jsonResponse(201, {
    identity: { kind, value, identity_id: identityId, verification_status: 'PENDING', dkim_tokens: dkimTokens },
  });
}

async function deleteSendingIdentity(ctx: Context, tenantId: string, identityId: string) {
  const result = await docClient.send(
    new GetCommand({ TableName: ctx.sendingIdentitiesTable, Key: { tenant_id: tenantId, identity_id: identityId } }),
  );
  if (!result.Item || storedTenantId(result.Item.tenant_id) !== tenantId) {
    return jsonResponse(404, { error: 'Identity not found' });
  }
  const value = (result.Item.value as string) || '';
  try {
    await sesClient.send(new DeleteEmailIdentityCommand({ EmailIdentity: value }));
  } catch (err: any) {
    console.error('SES DeleteEmailIdentity failed:', err);
    return jsonResponse(502, { error: err.message || 'SES identity deletion failed' });
  }
  await docClient.send(
    new UpdateCommand({
      TableName: ctx.sendingIdentitiesTable,
      Key: { tenant_id: tenantId, identity_id: identityId },
      UpdateExpression: 'SET verification_status = :deleted, updated_at = :now',
      ExpressionAttributeValues: { ':deleted': 'DELETED', ':now': new Date().toISOString() },
    }),
  );
  return jsonResponse(200, { identity_id: identityId, deleted: true });
}

async function getSendingIdentityVerification(ctx: Context, tenantId: string, identityId: string) {
  const result = await docClient.send(
    new GetCommand({ TableName: ctx.sendingIdentitiesTable, Key: { tenant_id: tenantId, identity_id: identityId } }),
  );
  if (!result.Item || storedTenantId(result.Item.tenant_id) !== tenantId) {
    return jsonResponse(404, { error: 'Identity not found' });
  }
  const value = (result.Item.value as string) || '';
  let status = 'UNKNOWN';
  let dkimTokens: string[] | undefined;
  try {
    const identity = await sesClient.send(new GetEmailIdentityCommand({ EmailIdentity: value }));
    status = (identity.VerificationStatus as string) || (identity.DkimAttributes?.Status as string) || 'UNKNOWN';
    dkimTokens = (identity.DkimAttributes?.Tokens || []) as string[];
  } catch (err: any) {
    console.error('SES GetEmailIdentity failed:', err);
    return jsonResponse(502, { error: err.message || 'Could not fetch verification status' });
  }

  await docClient.send(
    new UpdateCommand({
      TableName: ctx.sendingIdentitiesTable,
      Key: { tenant_id: tenantId, identity_id: identityId },
      UpdateExpression: 'SET verification_status = :status, dkim_tokens = :tokens, updated_at = :now',
      ExpressionAttributeValues: { ':status': status, ':tokens': dkimTokens, ':now': new Date().toISOString() },
    }),
  );

  const kind = (result.Item.kind as 'domain' | 'address') || 'domain';
  return jsonResponse(200, {
    identity: {
      identity_id: identityId,
      kind,
      value,
      verification_status: status,
      dkim_tokens: dkimTokens,
    },
  });
}

async function resolveTenantSending(
  ctx: Context,
  tenantId: string,
  fromAddress: string,
  configurationSetName?: string,
) {
  const identities = await loadSendingIdentities(ctx, tenantId);
  return resolveSending({
    fromAddress,
    configurationSetName,
    identities,
    neutralConfigurationSet: neutralConfigurationSet(),
  });
}

async function createCampaign(ctx: Context, tenantId: string, body: Record<string, unknown>) {
  if (typeof body.tenant_id === 'string' && body.tenant_id.trim() !== tenantId) {
    return jsonResponse(400, { error: 'tenant_id does not match X-Cloudswift-Tenant-Id' });
  }
  if (typeof body.from_address !== 'string' || !body.from_address.trim()) {
    return jsonResponse(400, { error: 'from_address is required' });
  }
  const requestedSet = typeof body.configuration_set_name === 'string' ? body.configuration_set_name : undefined;
  const resolved = await resolveTenantSending(ctx, tenantId, body.from_address, requestedSet);
  if (!resolved.ok) return jsonResponse(400, { error: resolved.error });
  const campaignId = (body.campaign_id as string) || ulid();
  const now = new Date().toISOString();
  const item: Record<string, unknown> = {
    campaign_id: campaignId,
    tenant_id: tenantId,
    name: body.name || 'Untitled campaign',
    description: body.description || '',
    from_address: resolved.sending.fromAddress,
    configuration_set_name: resolved.sending.configurationSetName,
    status: 'DRAFT',
    send_rate_per_minute: body.send_rate_per_minute || 60,
    paused: false,
    ...(typeof body.reply_to === 'string' && body.reply_to.trim() ? { reply_to: body.reply_to.trim() } : {}),
    template: body.template || {
      subject: body.subject || 'A message from Lexara',
      text: body.content_text || body.text || 'Hello,\n\nThis is a message from Lexara.\n\nUnsubscribe: {{unsubscribe_url}}',
      html: body.content_html || body.html || '<p>Hello,</p><p>This is a message from Lexara.</p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>',
    },
    created_at: now,
    updated_at: now,
  };
  try {
    await docClient.send(new PutCommand({
      TableName: ctx.campaignsTable,
      Item: item,
      ConditionExpression: 'attribute_not_exists(campaign_id)',
    }));
  } catch (err) {
    if (isConditionalCheckFailed(err)) {
      return jsonResponse(409, { error: 'Campaign id is not available' });
    }
    throw err;
  }
  return jsonResponse(201, {
    campaign_id: campaignId,
    tenant_id: tenantId,
    from_address: resolved.sending.fromAddress,
    configuration_set_name: resolved.sending.configurationSetName,
    status: 'created',
  });
}

async function getCampaign(ctx: Context, tenantId: string, campaignId: string) {
  const owned = await loadOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;
  const metrics = await getCampaignMetrics(ctx, campaignId, tenantId);
  return jsonResponse(200, { ...visibleCampaign(owned.item, tenantId), metrics });
}

async function listCampaigns(ctx: Context, tenantId: string) {
  // Query the tenant index. Do not scan the table; a scan reads every tenant.
  const campaigns: Record<string, unknown>[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const result = await docClient.send(new QueryCommand({
      TableName: ctx.campaignsTable,
      IndexName: CAMPAIGNS_BY_TENANT_INDEX,
      KeyConditionExpression: 'tenant_id = :t',
      ExpressionAttributeValues: { ':t': tenantId },
      ExclusiveStartKey: exclusiveStartKey,
    }));
    for (const item of result.Items || []) {
      if (storedTenantId(item.tenant_id) === tenantId) {
        campaigns.push(visibleCampaign(item, tenantId));
      }
    }
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);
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

async function sendTestCampaign(ctx: Context, tenantId: string, campaignId: string, body: Record<string, unknown>) {
  const owned = await loadOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;
  const campaign = owned.item;

  const to = (body.email as string || '').toLowerCase().trim();
  if (!to || !isValidEmail(to)) {
    return jsonResponse(400, { error: 'A valid test email address is required' });
  }
  const resolved = await resolveTenantSending(
    ctx,
    tenantId,
    typeof campaign.from_address === 'string' ? campaign.from_address : '',
    typeof campaign.configuration_set_name === 'string' ? campaign.configuration_set_name : undefined,
  );
  if (!resolved.ok) return jsonResponse(400, { error: resolved.error });

  const template = (campaign.template || {}) as Record<string, string>;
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
        FromEmailAddress: resolved.sending.fromAddress,
        ReplyToAddresses: campaign.reply_to ? [(campaign.reply_to as string)] : undefined,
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
        ConfigurationSetName: resolved.sending.configurationSetName,
      }),
    );
  } catch (err: any) {
    return jsonResponse(502, { error: err.message || 'SES send failed' });
  }

  const testSend: TestSendRecord = {
    test_send_id: ulid(),
    tenant_id: tenantId,
    to,
    created_at: new Date().toISOString(),
    sent: true,
  };
  try {
    await docClient.send(new UpdateCommand({
      TableName: ctx.campaignsTable,
      Key: { campaign_id: campaignId },
      UpdateExpression: 'SET test_sends = list_append(if_not_exists(test_sends, :empty), :send), updated_at = :now',
      ConditionExpression: 'tenant_id = :tenant',
      ExpressionAttributeValues: {
        ':empty': [],
        ':send': [testSend],
        ':now': testSend.created_at,
        ':tenant': tenantId,
      },
    }));
  } catch (err) {
    if (isConditionalCheckFailed(err)) return notFound();
    console.error('Test send record failed');
    return jsonResponse(500, { error: 'Test email was sent but the test send record could not be saved' });
  }
  return jsonResponse(200, { campaign_id: campaignId, tenant_id: tenantId, sent: true, to, test_send_id: testSend.test_send_id });
}

async function updateCampaignState(ctx: Context, tenantId: string, campaignId: string, body: Record<string, unknown>) {
  const owned = await loadOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;
  if (typeof body.tenant_id === 'string' && body.tenant_id.trim() !== tenantId) {
    return jsonResponse(400, { error: 'tenant_id does not match X-Cloudswift-Tenant-Id' });
  }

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
  if (typeof body.from_address === 'string' || typeof body.configuration_set_name === 'string') {
    const fromAddress = typeof body.from_address === 'string'
      ? body.from_address
      : (typeof owned.item.from_address === 'string' ? owned.item.from_address : '');
    const requestedSet = typeof body.configuration_set_name === 'string' ? body.configuration_set_name : undefined;
    const resolved = await resolveTenantSending(ctx, tenantId, fromAddress, requestedSet);
    if (!resolved.ok) return jsonResponse(400, { error: resolved.error });
    if (typeof body.from_address === 'string') {
      updates.push('from_address = :from_address');
      values[':from_address'] = resolved.sending.fromAddress;
    }
    updates.push('configuration_set_name = :configuration_set_name');
    values[':configuration_set_name'] = resolved.sending.configurationSetName;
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

  values[':tenant'] = tenantId;
  const updateInput: any = {
    TableName: ctx.campaignsTable,
    Key: { campaign_id: campaignId },
    UpdateExpression: 'SET ' + updates.join(', '),
    ConditionExpression: 'attribute_exists(campaign_id) AND tenant_id = :tenant',
    ExpressionAttributeValues: values,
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
  return jsonResponse(200, { campaign_id: campaignId, tenant_id: tenantId, updated: true });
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
      const pending = result.UnprocessedKeys?.[ctx.contactsTable] as { Keys?: Record<string, unknown>[] } | undefined;
      unprocessedKeys = pending?.Keys;
    }
    if (unprocessedKeys && unprocessedKeys.length > 0) {
      throw new Error(`Failed to fetch ${unprocessedKeys.length} contacts`);
    }
  }
  return contacts;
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

async function listRecipients(
  ctx: Context,
  tenantId: string,
  campaignId: string,
  query: APIGatewayProxyEventV2['queryStringParameters'],
) {
  const owned = await loadOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;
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
  if (safeQuery.start_key) {
    try {
      params.ExclusiveStartKey = JSON.parse(Buffer.from(safeQuery.start_key, 'base64').toString('utf-8'));
    } catch {
      return jsonResponse(400, { error: 'Invalid start_key' });
    }
  }
  const result = await docClient.send(new QueryCommand(params));
  const recipients = (result.Items || []).filter((item) => {
    const owner = storedTenantId(item.tenant_id);
    return !owner || owner === tenantId;
  });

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

  const response: Record<string, unknown> = { recipients, count: recipients.length };
  if (result.LastEvaluatedKey) {
    response.next_key = Buffer.from(JSON.stringify(result.LastEvaluatedKey), 'utf-8').toString('base64');
  }
  return jsonResponse(200, response);
}

async function getContactJourney(ctx: Context, contactId: string, tenantId: string, campaignId?: string) {
  const contactResult = await docClient.send(
    new GetCommand({ TableName: ctx.contactsTable, Key: { contact_id: contactId } }),
  );
  if (!contactResult.Item) {
    return jsonResponse(404, { error: 'Contact not found' });
  }

  let recipient: Record<string, unknown> | undefined;
  let clicks: Array<Record<string, unknown>> = [];
  if (campaignId) {
    const owned = await loadOwnedCampaign(ctx, campaignId, tenantId);
    if (!owned.ok) return owned.response;

    const recipientResult = await docClient.send(
      new QueryCommand({
        TableName: ctx.recipientsTable,
        IndexName: 'by-status',
        KeyConditionExpression: 'campaign_id = :c',
        ExpressionAttributeValues: { ':c': campaignId, ':contact': contactId },
        FilterExpression: 'contact_id = :contact',
      }),
    );
    recipient = recipientResult.Items?.find((item) => item.contact_id === contactId);

    const linkClicksTable = process.env.LINK_CLICKS_TABLE;
    if (linkClicksTable) {
      let clickLastKey: Record<string, unknown> | undefined;
      do {
        const clickResult = await docClient.send(
          new QueryCommand({
            TableName: linkClicksTable,
            IndexName: 'by-campaign',
            KeyConditionExpression: 'tenant_campaign = :tc',
            ExpressionAttributeValues: { ':tc': `${tenantId}#${campaignId}`, ':contact': contactId },
            FilterExpression: 'contact_id = :contact',
            ScanIndexForward: false,
            ExclusiveStartKey: clickLastKey,
          }),
        );
        for (const item of clickResult.Items || []) {
          if (item.contact_id !== contactId) continue;
          clicks.push({
            path: item.path,
            rid: item.rid,
            ip: item.ip,
            user_agent: item.user_agent,
            created_at: item.created_at,
          });
        }
        clickLastKey = clickResult.LastEvaluatedKey as Record<string, unknown> | undefined;
      } while (clickLastKey);
      clicks = dedupeClickSessions(clicks);
    }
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
  return jsonResponse(200, { contact: contactResult.Item, events: eventsResult.Items || [], recipient, clicks });
}

async function countStatus(
  tableName: string,
  campaignId: string,
  status: string,
  tenantId: string,
): Promise<number> {
  let total = 0;
  let lastKey: Record<string, unknown> | undefined;
  do {
    const result = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: 'by-status',
        KeyConditionExpression: 'campaign_id = :c AND #status = :s',
        FilterExpression: 'attribute_not_exists(tenant_id) OR tenant_id = :tenant',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':c': campaignId, ':s': status, ':tenant': tenantId },
        Select: 'COUNT',
        ExclusiveStartKey: lastKey,
      }),
    );
    total += result.Count || 0;
    lastKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);
  return total;
}

async function getCampaignMetrics(ctx: Context, campaignId: string, tenantId: string) {
  // Count by status using by-status GSI. Filter keeps a mis-stamped row out of the totals.
  const statuses = ['QUEUED', 'SENT', 'DELIVERED', 'BOUNCED', 'BOUNCE_TEMP', 'COMPLAINED', 'UNSUBSCRIBED'];
  const counts: Record<string, number> = {};
  await Promise.all(
    statuses.map(async (status) => {
      counts[status] = await countStatus(ctx.recipientsTable, campaignId, status, tenantId);
    }),
  );
  return counts;
}

async function getLinkClicks(ctx: Context, tenantId: string, campaignId: string): Promise<APIGatewayProxyResultV2> {
  const tableName = process.env.LINK_CLICKS_TABLE;
  if (!tableName) {
    return jsonResponse(503, { error: 'Link clicks table is not configured' });
  }
  const owned = await loadOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;

  const clicks: Array<Record<string, unknown>> = [];
  const contactIds = new Set<string>();
  let lastKey: Record<string, unknown> | undefined;
  const maxClicks = 20000;
  do {
    const result = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: 'by-campaign',
        KeyConditionExpression: 'tenant_campaign = :tc',
        ExpressionAttributeValues: { ':tc': `${tenantId}#${campaignId}` },
        ScanIndexForward: false,
        Limit: 1000,
        ExclusiveStartKey: lastKey,
      }),
    );
    for (const item of result.Items || []) {
      const contactId = item.contact_id as string;
      clicks.push({
        contact_id: contactId,
        path: item.path,
        rid: item.rid,
        ip: item.ip,
        user_agent: item.user_agent,
        created_at: item.created_at,
      });
      if (clicks.length >= maxClicks) break;
    }
    lastKey = result.LastEvaluatedKey;
  } while (lastKey && clicks.length < maxClicks);

  const dedupedClicks = dedupeClickSessions(clicks);
  for (const c of dedupedClicks) {
    const contactId = c.contact_id as string;
    if (contactId && contactId !== 'unknown') contactIds.add(contactId);
  }

  const contactMap = await loadContactNames(ctx.contactsTable, Array.from(contactIds));
  const enrichedClicks = dedupedClicks.map((c) => {
    const contact = contactMap.get(c.contact_id as string);
    return { ...c, email: contact?.email, first_name: contact?.first_name, last_name: contact?.last_name };
  });

  return jsonResponse(200, { campaign_id: campaignId, count: enrichedClicks.length, clicks: enrichedClicks });
}

async function loadContactNames(contactsTable: string, contactIds: string[]): Promise<Map<string, { email?: string; first_name?: string; last_name?: string }>> {
  const map = new Map<string, { email?: string; first_name?: string; last_name?: string }>();
  for (let i = 0; i < contactIds.length; i += 100) {
    const chunk = contactIds.slice(i, i + 100);
    const result = await docClient.send(
      new BatchGetCommand({
        RequestItems: {
          [contactsTable]: {
            Keys: chunk.map((id) => ({ contact_id: id })),
            ProjectionExpression: 'contact_id, email, first_name, last_name',
          },
        },
      }),
    );
    for (const item of result.Responses?.[contactsTable] || []) {
      map.set(item.contact_id as string, {
        email: item.email as string | undefined,
        first_name: item.first_name as string | undefined,
        last_name: item.last_name as string | undefined,
      });
    }
  }
  return map;
}

async function queueContactEnhancement(ctx: Context, tenantId: string, contactId: string) {
  const contactResult = await docClient.send(
    new GetCommand({ TableName: ctx.contactsTable, Key: { contact_id: contactId } }),
  );
  if (!contactResult.Item) return jsonResponse(404, { error: 'Contact not found' });

  const owner = storedTenantId(contactResult.Item.tenant_id);
  if (owner && owner !== tenantId) {
    return jsonResponse(404, { error: 'Contact not found' });
  }

  const status = (contactResult.Item.enhancement_status as string) || 'NOT_QUEUED';
  if (status === 'QUEUED' || status === 'PROCESSING') {
    return jsonResponse(200, toEnhancementResult(contactResult.Item));
  }

  const now = new Date().toISOString();
  const queueUrl = process.env.CONTACT_ENHANCEMENT_QUEUE_URL;
  if (!queueUrl) {
    return jsonResponse(503, { error: 'Enhancement queue is not configured' });
  }

  // Send SQS first; only mark QUEUED after the message is accepted.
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

  return jsonResponse(200, toEnhancementResult(updated));
}

async function getContactEnhancement(ctx: Context, tenantId: string, contactId: string) {
  const contactResult = await docClient.send(
    new GetCommand({ TableName: ctx.contactsTable, Key: { contact_id: contactId } }),
  );
  if (!contactResult.Item) return jsonResponse(404, { error: 'Contact not found' });

  const owner = storedTenantId(contactResult.Item.tenant_id);
  if (owner && owner !== tenantId) {
    return jsonResponse(404, { error: 'Contact not found' });
  }

  return jsonResponse(200, toEnhancementResult(contactResult.Item));
}

async function queueCampaignEnhancements(ctx: Context, tenantId: string, campaignId: string) {
  const owned = await loadOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;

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

      // Send SQS messages first so a failure does not leave contacts stuck in QUEUED.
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
          return jsonResponse(503, { error: `Failed to enqueue ${unprocessed.length} enhancement messages` });
        }
      }

      const updates = eligible.map((contact) => ({
        ...contact,
        enhancement_status: 'QUEUED',
        enhancement_queued_at: now,
        enhancement_error: undefined,
      }));
      await writeBatch(ctx.contactsTable, updates);

      queued += eligible.length;
    }

    lastKey = result.LastEvaluatedKey;
  } while (lastKey && scanned < 100000);

  return jsonResponse(200, { campaign_id: campaignId, queued, scanned });
}

async function getCampaignEnhancements(ctx: Context, tenantId: string, campaignId: string) {
  const owned = await loadOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;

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

async function addRecipients(ctx: Context, tenantId: string, campaignId: string, body: Record<string, unknown>) {
  const owned = await loadOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;
  const inputs = body.recipients as RecipientInput[] | undefined;
  if (!Array.isArray(inputs) || inputs.length === 0) {
    return jsonResponse(400, { error: 'recipients must be a non-empty array' });
  }

  const listId = (body.list_id as string) || `manual-${Date.now()}`;
  const now = new Date().toISOString();
  try {
    await docClient.send(new PutCommand({
      TableName: ctx.listsTable,
      Item: {
        list_id: listId,
        campaign_id: campaignId,
        tenant_id: tenantId,
        source: 'admin-api',
        created_at: now,
      },
      ConditionExpression: 'attribute_not_exists(list_id) OR (tenant_id = :tenant AND campaign_id = :campaign)',
      ExpressionAttributeValues: { ':tenant': tenantId, ':campaign': campaignId },
    }));
  } catch (err) {
    if (isConditionalCheckFailed(err)) {
      return jsonResponse(409, { error: 'Batch id is not available' });
    }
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

    recipientsBatch.push(withTenantId({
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
    }, tenantId));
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
  const owned = await loadOwnedCampaign(ctx, campaignId, tenantId);
  if (!owned.ok) return owned.response;

  const list = await docClient.send(new GetCommand({
    TableName: ctx.listsTable,
    Key: { list_id: batchId },
  }));
  if (list.Item) {
    const listTenant = storedTenantId(list.Item.tenant_id);
    const listCampaign = typeof list.Item.campaign_id === 'string' ? list.Item.campaign_id : undefined;
    if ((listTenant && listTenant !== tenantId) || (listCampaign && listCampaign !== campaignId)) {
      return notFound();
    }
  }

  const result = await docClient.send(
    new ScanCommand({
      TableName: ctx.recipientsTable,
      FilterExpression: 'campaign_id = :c AND list_id = :b',
      ExpressionAttributeValues: { ':c': campaignId, ':b': batchId },
    }),
  );
  const recipients = (result.Items || []).filter((item) => {
    const owner = storedTenantId(item.tenant_id);
    return !owner || owner === tenantId;
  });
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

  const tenant = requireTenantId(event.headers);
  if (!tenant.ok) {
    return jsonResponse(400, { error: tenant.error });
  }
  const tenantId = tenant.tenantId;

  const ctx = getContext();
  const method = event.requestContext.http.method;
  const path = event.rawPath || '';
  let body: Record<string, unknown> = {};
  if (event.body) {
    const parsed = JSON.parse(Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf-8').toString('utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse(400, { error: 'JSON object body is required' });
    }
    body = parsed as Record<string, unknown>;
  }
  const query = event.queryStringParameters || {};

  try {
    if (path === '/sending-identities' && method === 'GET') return await listSendingIdentities(ctx, tenantId);
    if (path === '/sending-identities' && method === 'POST') return await createSendingIdentity(ctx, tenantId, body);
    if (path === '/account' && method === 'GET') return await getAccount(ctx, tenantId);
    if (path.match(/^\/sending-identities\/[^/]+\/[^/]+\/verification$/) && method === 'GET') {
      const parts = path.split('/');
      return await getSendingIdentityVerification(ctx, tenantId, identityIdFor(parts[2] as 'domain' | 'address', decodeURIComponent(parts[3])));
    }
    if (path.match(/^\/sending-identities\/[^/]+\/[^/]+$/) && method === 'DELETE') {
      const parts = path.split('/');
      return await deleteSendingIdentity(ctx, tenantId, identityIdFor(parts[2] as 'domain' | 'address', decodeURIComponent(parts[3])));
    }
    if (path === '/campaigns' && method === 'POST') return await createCampaign(ctx, tenantId, body);
    if (path === '/campaigns' && method === 'GET') return await listCampaigns(ctx, tenantId);
    if (path.match(/^\/campaigns\/[^/]+$/) && method === 'GET') return await getCampaign(ctx, tenantId, path.split('/')[2]);
    if (path.match(/^\/campaigns\/[^/]+$/) && method === 'PATCH') return await updateCampaignState(ctx, tenantId, path.split('/')[2], body);
    if (path.match(/^\/campaigns\/[^/]+\/recipients$/) && method === 'GET') return await listRecipients(ctx, tenantId, path.split('/')[2], query);
    if (path.match(/^\/campaigns\/[^/]+\/recipients$/) && method === 'POST') return await addRecipients(ctx, tenantId, path.split('/')[2], body);
    if (path.match(/^\/campaigns\/[^/]+\/link-clicks$/) && method === 'GET') return await getLinkClicks(ctx, tenantId, path.split('/')[2]);
    if (path.match(/^\/campaigns\/[^/]+\/test-send$/) && method === 'POST') return await sendTestCampaign(ctx, tenantId, path.split('/')[2], body);
    if (path.match(/^\/campaigns\/[^/]+\/batches\/[^/]+$/) && method === 'GET') return await getBatchMetrics(ctx, tenantId, path.split('/')[2], path.split('/')[4]);
    if (path.match(/^\/campaigns\/[^/]+\/enhancements$/) && method === 'POST') return await queueCampaignEnhancements(ctx, tenantId, path.split('/')[2]);
    if (path.match(/^\/campaigns\/[^/]+\/enhancements$/) && method === 'GET') return await getCampaignEnhancements(ctx, tenantId, path.split('/')[2]);
    if (path.match(/^\/contacts\/[^/]+\/enhancement$/) && method === 'POST') return await queueContactEnhancement(ctx, tenantId, path.split('/')[2]);
    if (path.match(/^\/contacts\/[^/]+\/enhancement$/) && method === 'GET') return await getContactEnhancement(ctx, tenantId, path.split('/')[2]);
    if (path.match(/^\/contacts\/[^/]+$/) && method === 'GET') {
      const contactCampaignId = typeof query.campaign_id === 'string' && query.campaign_id ? query.campaign_id : undefined;
      return await getContactJourney(ctx, path.split('/')[2], tenantId, contactCampaignId);
    }

    return jsonResponse(404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
  }
}
