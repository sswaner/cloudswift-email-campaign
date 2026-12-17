import { SNSEvent, SNSHandler } from 'aws-lambda';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, UpdateCommand, QueryCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createHash } from 'crypto';
import { ulid } from 'ulidx';

const s3Client = new S3Client({});
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

interface Context {
  suppressionTable: string;
  recipientsTable: string;
  subscriptionLedgerTable: string;
  eventBucket: string;
  tenantName: string;
}

interface SESEvent {
  eventType: 'Send' | 'Delivery' | 'Bounce' | 'Complaint' | 'Open' | 'Click' | 'Reject' | 'RenderingFailure' | 'Subscription';
  mail: {
    messageId: string;
    source: string;
    destination: string[];
    commonHeaders?: {
      from?: string[];
      to?: string[];
      subject?: string;
    };
    tags?: Record<string, string[]>;
  };
  bounce?: {
    bounceType: 'Permanent' | 'Transient';
    bounceSubType: string;
    bouncedRecipients: { emailAddress: string; status: string; action: string; diagnosticCode: string }[];
    timestamp: string;
  };
  complaint?: {
    complaintSubType?: string;
    complainedRecipients: { emailAddress: string }[];
    timestamp: string;
  };
  delivery?: {
    timestamp: string;
    recipients: string[];
  };
  open?: { ipAddress: string; timestamp: string };
  click?: { link: string; timestamp: string };
}

function getContext(): Context {
  return {
    suppressionTable: requireEnv('SUPPRESSION_TABLE'),
    recipientsTable: requireEnv('RECIPIENTS_TABLE'),
    subscriptionLedgerTable: requireEnv('SUBSCRIPTION_LEDGER_TABLE'),
    eventBucket: requireEnv('EVENT_BUCKET'),
    tenantName: process.env.TENANT_NAME || 'lexara',
  };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
}

function hashEmail(email: string): string {
  return createHash('sha256').update(email.toLowerCase().trim()).digest('hex');
}

async function findRecipient(ctx: Context, messageId: string): Promise<{ campaign_id: string; recipient_id: string; email_hash: string; email: string } | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: ctx.recipientsTable,
      IndexName: 'by-message-id',
      KeyConditionExpression: 'ses_message_id = :m',
      ExpressionAttributeValues: { ':m': messageId },
      Limit: 1,
    }),
  );
  const item = result.Items?.[0];
  if (item) {
    return {
      campaign_id: item.campaign_id as string,
      recipient_id: item.recipient_id as string,
      email_hash: item.email_hash as string,
      email: item.email as string,
    };
  }
  return null;
}

async function updateRecipientStatus(
  ctx: Context,
  campaignId: string,
  recipientId: string,
  status: string,
  reason: string,
  timestamp: string,
) {
  await docClient.send(
    new UpdateCommand({
      TableName: ctx.recipientsTable,
      Key: { campaign_id: campaignId, recipient_id: recipientId },
      UpdateExpression: 'SET #status = :s, event_status = :es, event_reason = :er, event_at = :ea',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':s': status,
        ':es': reason,
        ':er': reason,
        ':ea': timestamp,
      },
    }),
  );
}

async function recordSuppression(
  ctx: Context,
  email: string,
  emailHash: string,
  reason: string,
  sourceCampaignId: string,
  timestamp: string,
) {
  const now = new Date().toISOString();
  await docClient.send(
    new UpdateCommand({
      TableName: ctx.suppressionTable,
      Key: { email_hash: emailHash },
      UpdateExpression: 'SET last_at = :now, contact_id = if_not_exists(contact_id, :unknown), #scope = :scope, #method = :method, reason = :reason, source_campaign_id = if_not_exists(source_campaign_id, :source) ADD #count :one',
      ExpressionAttributeNames: { '#count': 'count', '#scope': 'scope', '#method': 'method' },
      ExpressionAttributeValues: {
        ':now': now,
        ':unknown': 'unknown',
        ':scope': 'global',
        ':method': reason,
        ':reason': reason,
        ':source': sourceCampaignId,
        ':one': 1,
      },
    }),
  );

  await docClient.send(
    new PutCommand({
      TableName: ctx.subscriptionLedgerTable,
      Item: {
        email_hash: emailHash,
        ts_event_id: `${now}#${reason}_${ulid()}`,
        event_type: 'unsubscribe',
        email,
        contact_id: 'unknown',
        campaign_id: sourceCampaignId,
        source_campaign_id: sourceCampaignId,
        recipient_id: 'unknown',
        scope: 'global',
        method: reason,
        reason,
        at: timestamp,
      },
    }),
  );
}

async function writeEventToLake(ctx: Context, event: SESEvent) {
  const now = new Date();
  const datePrefix = now.toISOString().slice(0, 10);
  const key = `raw-events/dt=${datePrefix}/${event.eventType}_${event.mail.messageId}_${ulid()}.json`;
  await s3Client.send(
    new PutObjectCommand({
      Bucket: ctx.eventBucket,
      Key: key,
      Body: JSON.stringify(event),
      ContentType: 'application/json',
    }),
  );
}

export const handler: SNSHandler = async (event: SNSEvent) => {
  const ctx = getContext();

  for (const record of event.Records) {
    const snsMessage = JSON.parse(record.Sns.Message) as SESEvent;
    const eventType = snsMessage.eventType;
    const messageId = snsMessage.mail.messageId;

    console.log(`[events] ${eventType} for ${messageId}`);

    // Write raw event to lake
    await writeEventToLake(ctx, snsMessage);

    if (eventType === 'Delivery' && snsMessage.delivery) {
      const recipient = await findRecipient(ctx, messageId);
      if (recipient) {
        await updateRecipientStatus(ctx, recipient.campaign_id, recipient.recipient_id, 'DELIVERED', 'delivery', snsMessage.delivery.timestamp);
      }
    }

    if (eventType === 'Bounce' && snsMessage.bounce) {
      const bounceType = snsMessage.bounce.bounceType;
      const reason = `bounce_${snsMessage.bounce.bounceSubType}`;
      for (const bounced of snsMessage.bounce.bouncedRecipients) {
        const email = bounced.emailAddress.toLowerCase();
        const recipient = await findRecipient(ctx, messageId);
        const emailHash = recipient?.email_hash || hashEmail(email);
        const sourceCampaignId = recipient?.campaign_id || 'unknown';
        await recordSuppression(ctx, email, emailHash, reason, sourceCampaignId, snsMessage.bounce.timestamp);
        if (recipient) {
          const status = bounceType === 'Permanent' ? 'BOUNCED' : 'BOUNCE_TEMP';
          await updateRecipientStatus(ctx, recipient.campaign_id, recipient.recipient_id, status, reason, snsMessage.bounce.timestamp);
        }
      }
    }

    if (eventType === 'Complaint' && snsMessage.complaint) {
      const reason = `complaint_${snsMessage.complaint.complaintSubType || 'other'}`;
      for (const complained of snsMessage.complaint.complainedRecipients) {
        const email = complained.emailAddress.toLowerCase();
        const recipient = await findRecipient(ctx, messageId);
        const emailHash = recipient?.email_hash || hashEmail(email);
        const sourceCampaignId = recipient?.campaign_id || 'unknown';
        await recordSuppression(ctx, email, emailHash, reason, sourceCampaignId, snsMessage.complaint.timestamp);
        if (recipient) {
          await updateRecipientStatus(ctx, recipient.campaign_id, recipient.recipient_id, 'COMPLAINED', reason, snsMessage.complaint.timestamp);
        }
      }
    }
  }
};
