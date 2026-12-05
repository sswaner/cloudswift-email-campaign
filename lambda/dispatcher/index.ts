import { DynamoDBDocumentClient, QueryCommand, UpdateCommand, GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SESv2Client, SendEmailCommand, SendEmailCommandInput } from '@aws-sdk/client-sesv2';
import { createSecureToken, generateMailtoToken } from '../../lib/tokens';
import { loadTokenKeys } from '../lib/keys';
import { sendingEnvelope } from '../../lib/sending-identity';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sesClient = new SESv2Client({});

interface Context {
  fromAddress: string;
  replyToAddress: string;
  configurationSetName: string;
  recipientsTable: string;
  unsubTokensTable: string;
  contactsTable: string;
  campaignsTable: string;
  usageTable: string;
  domainId: string;
  maxPerInvocation: number;
  sendWindowTimezone: string;
  sendWindowStart: string;
  sendWindowEnd: string;
  sendWindowDays: number[];
}

interface CampaignTemplate {
  subject: string;
  text: string;
  html: string;
  from_address?: string;
  reply_to?: string;
  configuration_set_name?: string;
}

interface CampaignState {
  status: string;
  paused: boolean;
  send_rate_per_minute: number;
  template: CampaignTemplate;
  fromAddress?: string;
  configurationSetName?: string;
  replyTo?: string;
  tenantId?: string;
}

function getContext(): Context {
  return {
    fromAddress: requireEnv('FROM_ADDRESS'),
    replyToAddress: requireEnv('REPLY_TO_ADDRESS'),
    configurationSetName: requireEnv('CONFIGURATION_SET_NAME'),
    recipientsTable: requireEnv('RECIPIENTS_TABLE'),
    unsubTokensTable: requireEnv('UNSUB_TOKENS_TABLE'),
    contactsTable: requireEnv('CONTACTS_TABLE'),
    campaignsTable: requireEnv('CAMPAIGNS_TABLE'),
    usageTable: requireEnv('USAGE_TABLE'),
    domainId: requireEnv('DOMAIN_ID'),
    maxPerInvocation: parseInt(process.env.MAX_PER_INVOCATION || '1', 10),
    sendWindowTimezone: process.env.SEND_WINDOW_TIMEZONE || 'America/Detroit',
    sendWindowStart: process.env.SEND_WINDOW_START || '08:00',
    sendWindowEnd: process.env.SEND_WINDOW_END || '17:00',
    sendWindowDays: (process.env.SEND_WINDOW_DAYS || '1,2,3,4,5').split(',').map((d) => parseInt(d, 10)),
  };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
}

function isInSendWindow(ctx: Context): boolean {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: ctx.sendWindowTimezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = fmt.formatToParts(now);
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.find((p) => p.type === 'weekday')?.value || 'Sun');
  const hourMin = `${parts.find((p) => p.type === 'hour')?.value}:${parts.find((p) => p.type === 'minute')?.value}`;
  if (!ctx.sendWindowDays.includes(day)) return false;
  return hourMin >= ctx.sendWindowStart && hourMin <= ctx.sendWindowEnd;
}

async function fetchQueuedRecipients(ctx: Context, campaignId: string, limit: number) {
  const result = await docClient.send(
    new QueryCommand({
      TableName: ctx.recipientsTable,
      IndexName: 'by-status',
      KeyConditionExpression: 'campaign_id = :c AND #status = :s',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':c': campaignId, ':s': 'QUEUED' },
      Limit: limit,
    }),
  );
  return result.Items || [];
}

async function fetchRunningCampaigns(ctx: Context): Promise<{ campaign_id: string; state: CampaignState }[]> {
  const result = await docClient.send(new ScanCommand({ TableName: ctx.campaignsTable }));
  const campaigns: { campaign_id: string; state: CampaignState }[] = [];
  for (const item of result.Items || []) {
    const envelope = sendingEnvelope(item);
    const state: CampaignState = {
      status: (item.status as string) || 'DRAFT',
      paused: (item.paused as boolean) ?? false,
      send_rate_per_minute: (item.send_rate_per_minute as number) || 60,
      fromAddress: envelope.fromAddress,
      configurationSetName: envelope.configurationSetName,
      replyTo: envelope.replyTo,
      tenantId: (item.tenant_id as string) || '',
      template: (item.template as CampaignTemplate) || {
        subject: 'A quick question from Lexara',
        text: `Hi there,\n\nThis is a message from Lexara.\n\nUnsubscribe: {{unsubscribe_url}}\n`,
        html: `<p>Hi there,</p><p>This is a message from Lexara.</p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>`,
      },
    };
    if (state.status === 'RUNNING' && !state.paused) {
      campaigns.push({ campaign_id: item.campaign_id as string, state });
    }
  }
  return campaigns;
}

async function fetchContact(ctx: Context, contactId: string): Promise<Record<string, unknown> | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: ctx.contactsTable,
      Key: { contact_id: contactId },
    }),
  );
  return result.Item || null;
}

async function fetchCampaign(ctx: Context, campaignId: string): Promise<CampaignState> {
  const result = await docClient.send(
    new GetCommand({
      TableName: ctx.campaignsTable,
      Key: { campaign_id: campaignId },
    }),
  );
  const item = result.Item;
  const template = (item?.template as CampaignTemplate) || {
    subject: 'A quick question from Lexara',
    text: `Hi there,\n\nThis is a message from Lexara.\n\nUnsubscribe: {{unsubscribe_url}}\n`,
    html: `<p>Hi there,</p><p>This is a message from Lexara.</p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>`,
  };
  const envelope = sendingEnvelope(item);
  return {
    status: (item?.status as string) || 'DRAFT',
    paused: (item?.paused as boolean) ?? false,
    send_rate_per_minute: (item?.send_rate_per_minute as number) || 60,
    fromAddress: envelope.fromAddress,
    configurationSetName: envelope.configurationSetName,
    replyTo: envelope.replyTo,
    template,
  };
}

function renderTemplate(template: string, vars: Record<string, string>): string {
  // Support {{key|fallback}} syntax
  return template.replace(/\{\{(\w+)(?:\|([^}]+))?\}\}/g, (_match, key, fallback) => {
    return vars[key] ?? fallback ?? '';
  });
}

function buildEmailBody(
  template: CampaignTemplate,
  contact: Record<string, unknown> | null,
  recipient: Record<string, unknown>,
  token: string,
  mailtoToken: string,
): { subject: string; text: string; html: string } {
  const unsubUrl = `https://${process.env.UNSUB_DOMAIN || 'unsub.lexara.vip'}/p/${token}`;
  const oneClickUrl = `https://${process.env.UNSUB_DOMAIN || 'unsub.lexara.vip'}/u/${token}`;
  const mailtoAddr = `u-${mailtoToken}@${process.env.OPTOUT_DOMAIN || 'optout.lexara.vip'}`;

  const vars: Record<string, string> = {
    email: (recipient.email as string) || '',
    contact_id: (contact?.contact_id as string) || '',
    recipient_id: (recipient.recipient_id as string) || '',
    first_name: (contact?.first_name as string) || '',
    last_name: (contact?.last_name as string) || '',
    company: (contact?.company as string) || '',
    title: (contact?.title as string) || '',
    city: (contact?.city as string) || '',
    state: (contact?.state as string) || '',
    phone: (contact?.phone as string) || '',
    unsubscribe_url: unsubUrl,
    oneclick_url: oneClickUrl,
    mailto_unsubscribe: mailtoAddr,
    ...(contact?.attributes as Record<string, string> || {}),
  };

  return {
    subject: renderTemplate(template.subject, vars),
    text: renderTemplate(template.text, vars),
    html: renderTemplate(template.html, vars),
  };
}

async function sendOne(ctx: Context, recipient: Record<string, unknown>, keys: Record<string, Buffer>): Promise<{ messageId?: string; error?: string }> {
  const campaignId = recipient.campaign_id as string;
  const recipientId = recipient.recipient_id as string;
  const contactId = recipient.contact_id as string;
  const email = recipient.email as string;
  const emailHash = recipient.email_hash as string;

  const [contact, campaign] = await Promise.all([
    fetchContact(ctx, contactId),
    fetchCampaign(ctx, campaignId),
  ]);
  if (!campaign.fromAddress || !campaign.configurationSetName) {
    return { error: 'Campaign has no tenant sending identity' };
  }
  const template = campaign.template;

  const mailtoToken = generateMailtoToken();
  const { token: secureToken } = createSecureToken(keys, campaignId, contactId, recipientId);

  // Store token mapping
  await docClient.send(
    new UpdateCommand({
      TableName: ctx.unsubTokensTable,
      Key: { mailto_token: mailtoToken },
      UpdateExpression: 'SET secure_token = :s, contact_id = :c, email_hash = :h, campaign_id = :camp, recipient_id = :r, email = :e, created_at = :now',
      ExpressionAttributeValues: {
        ':s': secureToken,
        ':c': contactId,
        ':h': emailHash,
        ':camp': campaignId,
        ':r': recipientId,
        ':e': email,
        ':now': new Date().toISOString(),
      },
    }),
  );

  const { subject, text, html } = buildEmailBody(campaign.template, contact, recipient, secureToken, mailtoToken);

  const input: SendEmailCommandInput = {
    FromEmailAddress: campaign.fromAddress,
    ReplyToAddresses: campaign.replyTo ? [campaign.replyTo] : undefined,
    Destination: { ToAddresses: [email] },
    ConfigurationSetName: campaign.configurationSetName,
    Content: {
      Simple: {
        Subject: { Data: subject },
        Body: { Text: { Data: text }, Html: { Data: html } },
        Headers: [
          { Name: 'List-Unsubscribe', Value: `<mailto:u-${mailtoToken}@${process.env.OPTOUT_DOMAIN || 'optout.lexara.vip'}?subject=Unsubscribe>, <https://${process.env.UNSUB_DOMAIN || 'unsub.lexara.vip'}/u/${secureToken}>` },
          { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
        ],
      },
    },
  };

  try {
    const result = await sesClient.send(new SendEmailCommand(input));
    return { messageId: result.MessageId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { error: message };
  }
}

async function markSent(ctx: Context, recipient: Record<string, unknown>, messageId?: string, error?: string) {
  const status = error ? 'FAILED' : 'SENT';
  await docClient.send(
    new UpdateCommand({
      TableName: ctx.recipientsTable,
      Key: {
        campaign_id: recipient.campaign_id as string,
        recipient_id: recipient.recipient_id as string,
      },
      UpdateExpression: 'SET #status = :s, sent_at = :now, ses_message_id = :mid, last_error = :err',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':s': status,
        ':now': new Date().toISOString(),
        ':mid': messageId || null,
        ':err': error || null,
      },
    }),
  );
}

async function recordUsage(
  ctx: Context,
  tenantId: string,
  campaignId: string,
  count: number,
): Promise<void> {
  if (!tenantId || count <= 0) return;
  const now = new Date();
  const period = now.toISOString().slice(0, 7); // YYYY-MM
  const periodCampaign = `${period}#${campaignId}`;
  await docClient.send(
    new UpdateCommand({
      TableName: ctx.usageTable,
      Key: { tenant_id: tenantId, period_campaign: periodCampaign },
      UpdateExpression: 'SET sent_count = if_not_exists(sent_count, :zero) + :count, updated_at = :now',
      ExpressionAttributeValues: {
        ':count': count,
        ':zero': 0,
        ':now': now.toISOString(),
      },
    }),
  );
}

export async function handler(): Promise<{ sent: number; failed: number; skipped: number }> {
  const ctx = getContext();
  if (!isInSendWindow(ctx)) {
    console.log('Outside send window; skipping.');
    return { sent: 0, failed: 0, skipped: 0 };
  }

  const campaigns = await fetchRunningCampaigns(ctx);
  if (campaigns.length === 0) {
    console.log('No running campaigns.');
    return { sent: 0, failed: 0, skipped: 0 };
  }

  const keys = await loadTokenKeys();
  let totalSent = 0;
  let totalFailed = 0;

  for (const { campaign_id, state } of campaigns) {
    // Respect campaign send rate: scheduler runs once per minute
    const maxForCampaign = Math.max(1, Math.min(state.send_rate_per_minute, ctx.maxPerInvocation));

    const recipients = await fetchQueuedRecipients(ctx, campaign_id, maxForCampaign);
    if (recipients.length === 0) {
      console.log(`No queued recipients for ${campaign_id}.`);
      continue;
    }

    let campaignSent = 0;
    for (const recipient of recipients) {
      const result = await sendOne(ctx, recipient, keys);
      await markSent(ctx, recipient, result.messageId, result.error);
      if (result.messageId) {
        totalSent++;
        campaignSent++;
      } else {
        totalFailed++;
      }
    }

    if (campaignSent > 0 && state.tenantId) {
      try {
        await recordUsage(ctx, state.tenantId, campaign_id, campaignSent);
      } catch (usageErr) {
        console.error(`Failed to record usage for ${campaign_id}:`, usageErr);
      }
    }
  }

  console.log(`Dispatcher done: sent=${totalSent}, failed=${totalFailed}`);
  return { sent: totalSent, failed: totalFailed, skipped: 0 };
}
