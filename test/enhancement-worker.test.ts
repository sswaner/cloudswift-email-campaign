import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { handler } from '../lambda/enhancement-worker';
import { SQSEvent } from 'aws-lambda';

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
  expect(input.ExpressionAttributeValues[':completed']).toBe('COMPLETED');
});

it('throws when contact is missing so the message can retry', async () => {
  ddbMock.on(GetCommand).resolves({ Item: undefined });

  await expect(handler(sqsEvent({ contact_id: 'missing' }))).rejects.toThrow('not found');
});
