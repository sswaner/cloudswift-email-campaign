import { SQSEvent, SQSBatchHandler, SQSBatchResponse } from 'aws-lambda';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

interface Context {
  contactsTable: string;
}

interface EnhancementJob {
  contact_id: string;
  email?: string;
  email_hash?: string;
  campaign_id?: string;
  requested_at?: string;
}

function getContext(): Context {
  return {
    contactsTable: requireEnv('CONTACTS_TABLE'),
  };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
}

function parseJob(body: string): EnhancementJob {
  const parsed = JSON.parse(body);
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid message body');
  if (typeof parsed.contact_id !== 'string') throw new Error('Missing contact_id');
  return parsed as EnhancementJob;
}

async function enhanceContact(ctx: Context, job: EnhancementJob): Promise<void> {
  const contactResult = await docClient.send(
    new GetCommand({ TableName: ctx.contactsTable, Key: { contact_id: job.contact_id } }),
  );
  if (!contactResult.Item) {
    throw new Error(`Contact ${job.contact_id} not found`);
  }

  const now = new Date().toISOString();

  // Placeholder enhancement: derive basic domain metadata and mark complete.
  // Replace this with a real enrichment service (email verification, web research, etc.).
  const email = (job.email || contactResult.Item.email || '') as string;
  const domain = email.includes('@') ? email.split('@')[1].toLowerCase() : '';
  const result: Record<string, unknown> = {
    email,
    domain,
    verified_at: now,
    source: 'placeholder-enhancer-v1',
  };

  await docClient.send(
    new UpdateCommand({
      TableName: ctx.contactsTable,
      Key: { contact_id: job.contact_id },
      UpdateExpression:
        'SET enhancement_status = :completed, enhancement_started_at = if_not_exists(enhancement_started_at, :started), enhancement_completed_at = :completed_at, enhancement_results = :results REMOVE enhancement_error',
      ExpressionAttributeValues: {
        ':completed': 'COMPLETED',
        ':started': now,
        ':completed_at': now,
        ':results': result,
      },
    }),
  );
}

async function markFailed(ctx: Context, contactId: string, error: string): Promise<void> {
  const now = new Date().toISOString();
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: ctx.contactsTable,
        Key: { contact_id: contactId },
        UpdateExpression:
          'SET enhancement_status = :failed, enhancement_completed_at = :completed_at, enhancement_error = :error',
        ExpressionAttributeValues: {
          ':failed': 'FAILED',
          ':completed_at': now,
          ':error': error,
        },
      }),
    );
  } catch (err) {
    console.error(`Failed to mark contact ${contactId} failed:`, err);
  }
}

export const handler: SQSBatchHandler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const ctx = getContext();
  const batchItemFailures: { itemIdentifier: string }[] = [];
  for (const record of event.Records) {
    try {
      const job = parseJob(record.body);
      await enhanceContact(ctx, job);
      console.log(`Enhanced contact ${job.contact_id}`);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error('Enhancement failed:', errorMessage);
      try {
        const job = parseJob(record.body);
        await markFailed(ctx, job.contact_id, errorMessage);
      } catch (parseErr) {
        console.error('Could not parse failed job:', parseErr);
      }
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
};
