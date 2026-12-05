import { S3Handler, S3Event } from 'aws-lambda';
import { S3Client, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, BatchWriteCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createHash } from 'crypto';
import { parse } from 'csv-parse/sync';
import { ulid } from 'ulidx';
import { storedTenantId, withTenantId } from '../../lib/tenant-ownership';
import { listObjectForCampaign } from '../../lib/sending-identity';

const s3Client = new S3Client({});
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

interface Context {
  contactsTable: string;
  recipientsTable: string;
  suppressionTable: string;
  listsTable: string;
  campaignsTable: string;
  defaultCampaignId: string;
  defaultProvider: string;
}

function getContext(campaignId?: string): Context {
  return {
    contactsTable: requireEnv('CONTACTS_TABLE'),
    recipientsTable: requireEnv('RECIPIENTS_TABLE'),
    suppressionTable: requireEnv('SUPPRESSION_TABLE'),
    listsTable: requireEnv('LISTS_TABLE'),
    campaignsTable: requireEnv('CAMPAIGNS_TABLE'),
    defaultCampaignId: campaignId || process.env.DEFAULT_CAMPAIGN_ID || 'michigan-bar-2026',
    defaultProvider: process.env.DEFAULT_PROVIDER || 'unknown',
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

interface ParsedRow {
  email: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  title?: string;
  phone?: string;
  city?: string;
  state?: string;
  attributes?: Record<string, string>;
  [key: string]: string | Record<string, string> | undefined;
}

const KNOWN_COLUMNS = new Set([
  'email', 'e-mail', 'email address', 'email_address', 'mail',
  'first_name', 'firstname', 'first name', 'first', 'fname',
  'last_name', 'lastname', 'last name', 'last', 'lname',
  'company', 'organization', 'firm', 'employer', 'company_name',
  'title', 'job_title', 'job title', 'position',
  'phone', 'phone_number', 'phone number', 'telephone',
  'city', 'state', 'province',
]);

function normalizeRow(record: Record<string, string>): ParsedRow {
  const find = (names: string[]): string | undefined => {
    for (const name of names) {
      const key = Object.keys(record).find((k) => k.toLowerCase().trim() === name);
      if (key && record[key]?.trim()) return record[key].trim();
    }
    return undefined;
  };

  const attributes: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    const normalizedKey = key.toLowerCase().trim();
    if (!KNOWN_COLUMNS.has(normalizedKey) && value.trim()) {
      attributes[normalizedKey] = value.trim();
    }
  }

  return {
    email: find(['email', 'e-mail', 'email address', 'email_address', 'mail']) || '',
    firstName: find(['first_name', 'firstname', 'first name', 'first', 'fname']),
    lastName: find(['last_name', 'lastname', 'last name', 'last', 'lname']),
    company: find(['company', 'organization', 'firm', 'employer', 'company_name']),
    title: find(['title', 'job_title', 'job title', 'position']),
    phone: find(['phone', 'phone_number', 'phone number', 'telephone']),
    city: find(['city']),
    state: find(['state', 'province']),
    attributes,
    ...record,
  };
}

async function isSuppressed(ctx: Context, emailHash: string): Promise<boolean> {
  const result = await docClient.send(
    new GetCommand({
      TableName: ctx.suppressionTable,
      Key: { email_hash: emailHash },
    }),
  );
  return !!result.Item;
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

async function campaignTenantId(ctx: Context, campaignId: string): Promise<string | undefined> {
  const result = await docClient.send(new GetCommand({
    TableName: ctx.campaignsTable,
    Key: { campaign_id: campaignId },
  }));
  return storedTenantId(result.Item?.tenant_id);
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



export const handler: S3Handler = async (event: S3Event) => {
  const now = new Date().toISOString();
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

  for (const record of event.Records) {
    const bucket = record.s3.bucket.name;
    const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, ' '));

    console.log(`Importing s3://${bucket}/${key}`);

    const head = await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    const campaignId = head.Metadata?.['campaign-id'] || head.Metadata?.['campaign_id'];
    const ctx = getContext(campaignId);
    const campaignOwner = await campaignTenantId(ctx, ctx.defaultCampaignId);
    const located = listObjectForCampaign(key, campaignOwner);
    if (!located.ok) {
      console.log(`Skipping ${key}: ${located.reason}`);
      continue;
    }
    const tenantId = located.tenantId;
    const listId = located.listId;
    console.log(`Campaign: ${ctx.defaultCampaignId}`);

    const obj = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const csvText = await obj.Body?.transformToString('utf-8');
    if (!csvText) {
      results.errors.push(`Empty body for ${key}`);
      continue;
    }

    const records = parse(csvText, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    }) as Record<string, string>[];

    const seenEmails = new Set<string>();
    const contactsBatch: Record<string, unknown>[] = [];
    const recipientsBatch: Record<string, unknown>[] = [];

    for (const [idx, raw] of records.entries()) {
      results.processed++;
      const row = normalizeRow(raw);
      const email = row.email.toLowerCase().trim();

      if (!email || !isValidEmail(email)) {
        results.invalid++;
        console.log(`Row ${idx + 1}: invalid email "${email}"`);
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

      // Campaign-level recipient deduplication: skip if this email already has a recipient in this campaign
      const existingRecipient = await existingRecipientByEmailCampaign(ctx, emailHash, ctx.defaultCampaignId);
      if (existingRecipient) {
        results.duplicates++;
        console.log(`Row ${idx + 1}: duplicate recipient for campaign ${ctx.defaultCampaignId}: ${email}`);
        continue;
      }

      // Cross-batch contact deduplication: reuse existing contact by email hash
      let existingContact = await existingContactByEmail(ctx, emailHash);
      let contactId: string;
      if (!existingContact) {
        contactId = ulid();
        contactsBatch.push({
          contact_id: contactId,
          email_hash: emailHash,
          email,
          first_name: row.firstName || null,
          last_name: row.lastName || null,
          company: row.company || null,
          title: row.title || null,
          phone: row.phone || null,
          city: row.city || null,
          state: row.state || null,
          attributes: row.attributes || {},
          provider,
          first_seen_at: now,
          updated_at: now,
        });
        results.contactsCreated++;
      } else {
        contactId = existingContact.contact_id;
      }

      recipientsBatch.push(withTenantId({
        campaign_id: ctx.defaultCampaignId,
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

      // DynamoDB BatchWrite has a 25-item limit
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

    // Record list metadata
    await docClient.send(
      new BatchWriteCommand({
        RequestItems: {
          [ctx.listsTable]: [
            {
              PutRequest: {
                Item: withTenantId({
                  list_id: listId,
                  s3_key: key,
                  s3_bucket: bucket,
                  imported_at: now,
                  campaign_id: ctx.defaultCampaignId,
                  stats: {
                    processed: results.processed,
                    valid: results.valid,
                    invalid: results.invalid,
                    suppressed: results.suppressed,
                    duplicates: results.duplicates,
                    contacts_created: results.contactsCreated,
                    recipients_created: results.recipientsCreated,
                  },
                }, tenantId),
              },
            },
          ],
        },
      }),
    );
  }

  console.log('Import complete:', JSON.stringify(results));
};

function providerPriority(provider: string): number {
  // Lower number = higher priority for warm-up / placement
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
  const chunks = [];
  for (let i = 0; i < items.length; i += 25) {
    chunks.push(items.slice(i, i + 25));
  }
  for (const chunk of chunks) {
    await docClient.send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName]: chunk.map((item) => ({ PutRequest: { Item: item } })),
        },
      }),
    );
  }
}
