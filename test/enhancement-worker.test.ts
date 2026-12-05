import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { handler } from '../lambda/enhancement-worker';
import { SQSEvent, SQSBatchResponse } from 'aws-lambda';

const ddbMock = mockClient(DynamoDBDocumentClient);

process.env.CONTACTS_TABLE = 'contacts';

beforeEach(() => {
  ddbMock.reset();
});

function sqsEvent(body: unknown): SQSEvent {
  return {
    Records: [
      {
        messageId: 'msg-1',
        receiptHandle: 'receipt-1',
        body: JSON.stringify(body),
        attributes: {} as any,
        messageAttributes: {},
        md5OfBody: 'md5',
        eventSource: 'aws:sqs',
        eventSourceARN: 'arn:aws:sqs:us-east-1:123456789012:queue',
        awsRegion: 'us-east-1',
      },
    ],
  };
}

it('marks a contact as completed with enrichment results', async () => {
  ddbMock.on(GetCommand).resolves({
    Item: { contact_id: 'c1', email: 'amy@example.com', email_hash: 'h1' },
  });
  ddbMock.on(UpdateCommand).resolves({});

  await expect(handler(sqsEvent({ contact_id: 'c1', email: 'amy@example.com' }))).resolves.not.toThrow();

  const updateCalls = ddbMock.commandCalls(UpdateCommand);
  expect(updateCalls.length).toBeGreaterThan(0);
  const updateCall = updateCalls[0];
  const input = updateCall.args[0].input;
  expect(input.TableName).toBe('contacts');
  expect(input.Key).toEqual({ contact_id: 'c1' });
  expect(input.ExpressionAttributeValues?.[':completed']).toBe('COMPLETED');
});

it('returns no failures when contact is missing but marks it failed', async () => {
  ddbMock.on(GetCommand).resolves({ Item: undefined });

  const result = await handler(sqsEvent({ contact_id: 'missing' }));
  expect(result.batchItemFailures).toHaveLength(1);
  expect(result.batchItemFailures[0].itemIdentifier).toBe('msg-1');
});

it('returns only failed records in a mixed batch', async () => {
  ddbMock
    .on(GetCommand, { TableName: 'contacts', Key: { contact_id: 'good' } })
    .resolves({ Item: { contact_id: 'good', email: 'good@example.com' } })
    .on(GetCommand, { TableName: 'contacts', Key: { contact_id: 'bad' } })
    .resolves({ Item: undefined });

  const event: SQSEvent = {
    Records: [
      {
        messageId: 'msg-good',
        receiptHandle: 'r1',
        body: JSON.stringify({ contact_id: 'good' }),
        attributes: {} as any,
        messageAttributes: {},
        md5OfBody: 'md5',
        eventSource: 'aws:sqs',
        eventSourceARN: 'arn:aws:sqs:us-east-1:123456789012:queue',
        awsRegion: 'us-east-1',
      },
      {
        messageId: 'msg-bad',
        receiptHandle: 'r2',
        body: JSON.stringify({ contact_id: 'bad' }),
        attributes: {} as any,
        messageAttributes: {},
        md5OfBody: 'md5',
        eventSource: 'aws:sqs',
        eventSourceARN: 'arn:aws:sqs:us-east-1:123456789012:queue',
        awsRegion: 'us-east-1',
      },
    ],
  };

  const result = await handler(event);
  expect(result.batchItemFailures).toHaveLength(1);
  expect(result.batchItemFailures[0].itemIdentifier).toBe('msg-bad');
});
