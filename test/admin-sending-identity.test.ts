import { mockClient } from 'aws-sdk-client-mock';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import {
  CreateEmailIdentityCommand,
  DeleteEmailIdentityCommand,
  GetEmailIdentityCommand,
  SESv2Client,
} from '@aws-sdk/client-sesv2';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { handler } from '../lambda/admin/index';

const ddbMock = mockClient(DynamoDBDocumentClient);
const secretsMock = mockClient(SecretsManagerClient);
const sesMock = mockClient(SESv2Client);

const API_KEY = 'test-admin-key';

function event(props: { method: string; path: string; tenantId: string; body?: string }): APIGatewayProxyEventV2 {
  return {
    routeKey: `${props.method} ${props.path}`,
    rawPath: props.path,
    rawQueryString: '',
    headers: {
      'x-api-key': API_KEY,
      'x-cloudswift-tenant-id': props.tenantId,
    },
    requestContext: {
      domainName: 'test.example.com',
      http: { method: props.method, path: props.path, protocol: 'HTTP/1.1', sourceIp: '127.0.0.1', userAgent: 'test' },
      requestId: 'req-1',
      routeKey: `${props.method} ${props.path}`,
      time: '01/Jan/2024:00:00:00 +0000',
      timeEpoch: 1704067200000,
      accountId: '',
      apiId: '',
      domainPrefix: '',
      stage: '$default',
    },
    body: props.body || undefined,
    isBase64Encoded: false,
    version: '2.0',
  } as APIGatewayProxyEventV2;
}

function json(event: APIGatewayProxyEventV2): Promise<{ statusCode: number; body: string }> {
  return handler(event) as Promise<{ statusCode: number; body: string }>;
}

beforeEach(() => {
  ddbMock.reset();
  secretsMock.reset();
  sesMock.reset();
  process.env.ADMIN_API_KEY_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:test';
  process.env.SENDING_IDENTITIES_TABLE = 'sending-identities';
  process.env.CAMPAIGNS_TABLE = 'campaigns';
  process.env.RECIPIENTS_TABLE = 'recipients';
  process.env.CONTACTS_TABLE = 'contacts';
  process.env.LISTS_TABLE = 'lists';
  process.env.SUPPRESSION_TABLE = 'suppression';
  process.env.SUBSCRIPTION_LEDGER_TABLE = 'subscription-ledger';
  process.env.CONFIGURATION_SET_NAME = 'test-bulk';

  secretsMock.on(GetSecretValueCommand).resolves({ SecretString: API_KEY });

  ddbMock.on(QueryCommand).callsFake((input) => {
    if (input.TableName === 'sending-identities') {
      return {
        Items: [
          {
            tenant_id: input.ExpressionAttributeValues?.[':t'],
            identity_id: 'domain#example.com',
            kind: 'domain',
            value: 'example.com',
            verification_status: 'SUCCESS',
            dkim_tokens: ['token1', 'token2'],
          },
          {
            tenant_id: input.ExpressionAttributeValues?.[':t'],
            identity_id: 'domain#deleted.test',
            kind: 'domain',
            value: 'deleted.test',
            verification_status: 'DELETED',
          },
        ],
      };
    }
    return { Items: [] };
  });
});

afterEach(() => {
  delete process.env.ADMIN_API_KEY_SECRET_ARN;
});

describe('GET /sending-identities', () => {
  it('returns verification_status and dkim_tokens and filters deleted identities', async () => {
    const response = await json(event({ method: 'GET', path: '/sending-identities', tenantId: 'tenant-a' }));
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.senders).toHaveLength(1);
    expect(body.senders[0].value).toBe('example.com');
    expect(body.senders[0].verification_status).toBe('SUCCESS');
    expect(body.senders[0].dkim_tokens).toEqual(['token1', 'token2']);
  });
});

describe('POST /sending-identities', () => {
  it('creates a domain identity and returns 201 with dkim tokens', async () => {
    sesMock.on(CreateEmailIdentityCommand).resolves({});
    sesMock.on(GetEmailIdentityCommand).resolves({
      DkimAttributes: { Tokens: ['abc123', 'def456'] },
    });
    ddbMock.on(PutCommand).resolves({});

    const response = await json(
      event({ method: 'POST', path: '/sending-identities', tenantId: 'tenant-a', body: JSON.stringify({ kind: 'domain', value: 'new.example.com' }) }),
    );
    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.identity.value).toBe('new.example.com');
    expect(body.identity.verification_status).toBe('PENDING');
    expect(body.identity.dkim_tokens).toEqual(['abc123', 'def456']);
  });

  it('can re-create a previously soft-deleted identity', async () => {
    sesMock.on(CreateEmailIdentityCommand).resolves({});
    sesMock.on(GetEmailIdentityCommand).resolves({
      DkimAttributes: { Tokens: ['new-token'] },
    });
    ddbMock.on(PutCommand).resolves({});

    const response = await json(
      event({ method: 'POST', path: '/sending-identities', tenantId: 'tenant-a', body: JSON.stringify({ kind: 'domain', value: 'deleted.test' }) }),
    );
    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.identity.value).toBe('deleted.test');
    expect(body.identity.verification_status).toBe('PENDING');
  });

  it('returns 409 when the identity already exists', async () => {
    const err = new Error('The conditional request failed');
    err.name = 'ConditionalCheckFailedException';
    sesMock.on(CreateEmailIdentityCommand).resolves({});
    ddbMock.on(PutCommand).rejects(err);

    const response = await json(
      event({ method: 'POST', path: '/sending-identities', tenantId: 'tenant-a', body: JSON.stringify({ kind: 'address', value: 'exists@example.com' }) }),
    );
    expect(response.statusCode).toBe(409);
  });
});

describe('DELETE /sending-identities/{kind}/{value}', () => {
  it('deletes the SES identity and marks the record deleted', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { tenant_id: 'tenant-a', identity_id: 'domain#example.com', value: 'example.com' },
    });
    sesMock.on(DeleteEmailIdentityCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});

    const response = await json(event({ method: 'DELETE', path: '/sending-identities/domain/example.com', tenantId: 'tenant-a' }));
    expect(response.statusCode).toBe(200);
    const calls = ddbMock.commandCalls(UpdateCommand);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0].args[0].input.UpdateExpression).toContain('verification_status');
  });

  it('rejects cross-tenant deletion', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { tenant_id: 'tenant-b', identity_id: 'domain#example.com', value: 'example.com' },
    });

    const response = await json(event({ method: 'DELETE', path: '/sending-identities/domain/example.com', tenantId: 'tenant-a' }));
    expect(response.statusCode).toBe(404);
  });
});

describe('GET /sending-identities/{kind}/{value}/verification', () => {
  it('polls SES and updates the stored verification status', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { tenant_id: 'tenant-a', identity_id: 'domain#example.com', value: 'example.com' },
    });
    sesMock.on(GetEmailIdentityCommand).resolves({
      DkimAttributes: { Status: 'SUCCESS', Tokens: ['tok1'] },
    });
    ddbMock.on(UpdateCommand).resolves({});

    const response = await json(event({ method: 'GET', path: '/sending-identities/domain/example.com/verification', tenantId: 'tenant-a' }));
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.identity.verification_status).toBe('SUCCESS');
  });

  it('rejects cross-tenant verification poll', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { tenant_id: 'tenant-b', identity_id: 'domain#example.com', value: 'example.com' },
    });

    const response = await json(event({ method: 'GET', path: '/sending-identities/domain/example.com/verification', tenantId: 'tenant-a' }));
    expect(response.statusCode).toBe(404);
  });
});
