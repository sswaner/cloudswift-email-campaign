import { EventBridgeHandler } from 'aws-lambda';
import { DynamoDBDocumentClient, UpdateCommand, QueryCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createHash } from 'crypto';
import { ulid } from 'ulidx';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

interface SESEvent {
  eventType: 'Bounce' | 'Complaint' | 'Delivery' | 'Send' | 'Open' | 'Click' | 'RenderingFailure';
  mail: {
    messageId: string;
    source: string;
    destination: string[];
    headers?: { name: string; value: string }[];
    commonHeaders?: {
      from?: string[];
      to?: string[];
      messageId?: string;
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
}

interface Context {
  suppressionTable: string;
  recipientsTable: string;
  subscriptionLedgerTable: string;
}

function getContext(): Context {
  return {
    suppressionTable: requireEnv('SUPPRESSION_TABLE'),
    recipientsTable: requireEnv('RECIPIENTS_TABLE'),
    subscriptionLedgerTable: requireEnv('SUBSCRIPTION_LEDGER_TABLE'),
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

async function findRecipient(ctx: Context, email: string, messageId: string): Promise<{ campaign_id: string; recipient_id: string; email_hash: string } | null> {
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
    };
  }
  return null;
}

async function markRecipientStatus(
  ctx: Context,
  campaignId: string,
  recipientId: string,
  status: string,
  reason: string,
  messageId: string,
  timestamp: string,
) {
  await docClient.send(
    new UpdateCommand({
      TableName: ctx.recipientsTable,
      Key: { campaign_id: campaignId, recipient_id: recipientId },
      UpdateExpression: 'SET #status = :s, event_status = :es, event_reason = :er, event_at = :ea, ses_message_id = :mid',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':s': status,
        ':es': reason,
        ':er': reason,
        ':ea': timestamp,
        ':mid': messageId,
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
      UpdateExpression: 'SET last_at = :now, contact_id = if_not_exists(contact_id, :unknown), scope = :scope, method = :method, reason = :reason, source_campaign_id = if_not_exists(source_campaign_id, :source) ADD #count :one',
      ExpressionAttributeNames: { '#count': 'count' },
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

export const handler: EventBridgeHandler<'SES Email Event', SESEvent, void> = async (event) => {
  const ctx = getContext();
  const detail = event.detail;
  const messageId = detail.mail.messageId;
  const eventType = detail.eventType;
  const timestamp = detail.bounce?.timestamp || detail.complaint?.timestamp || new Date().toISOString();

  if (eventType === 'Bounce' && detail.bounce) {
    const bounceType = detail.bounce.bounceType;
    const reason = `bounce_${detail.bounce.bounceSubType}`;
    for (const recipient of detail.bounce.bouncedRecipients) {
      const email = recipient.emailAddress.toLowerCase();
      const found = await findRecipient(ctx, email, messageId);
      const emailHash = found?.email_hash || hashEmail(email);
      const sourceCampaignId = found?.campaign_id || 'unknown';
      await recordSuppression(ctx, email, emailHash, reason, sourceCampaignId, timestamp);
      if (found) {
        await markRecipientStatus(ctx, found.campaign_id, found.recipient_id, bounceType === 'Permanent' ? 'BOUNCED' : 'BOUNCE_TEMP', reason, messageId, timestamp);
      }
    }
  }

  if (eventType === 'Complaint' && detail.complaint) {
    const reason = `complaint_${detail.complaint.complaintSubType || 'other'}`;
    for (const recipient of detail.complaint.complainedRecipients) {
      const email = recipient.emailAddress.toLowerCase();
      const found = await findRecipient(ctx, email, messageId);
      const emailHash = found?.email_hash || hashEmail(email);
      const sourceCampaignId = found?.campaign_id || 'unknown';
      await recordSuppression(ctx, email, emailHash, reason, sourceCampaignId, timestamp);
      if (found) {
        await markRecipientStatus(ctx, found.campaign_id, found.recipient_id, 'COMPLAINED', reason, messageId, timestamp);
      }
    }
  }

  if (eventType === 'Delivery' && detail.delivery) {
    for (const email of detail.delivery.recipients) {
      const found = await findRecipient(ctx, email, messageId);
      if (found) {
        await markRecipientStatus(ctx, found.campaign_id, found.recipient_id, 'DELIVERED', 'delivery', messageId, detail.delivery.timestamp);
      }
    }
  }
};
