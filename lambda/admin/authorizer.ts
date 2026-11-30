import { APIGatewaySimpleAuthorizerResult, APIGatewayRequestSimpleAuthorizerHandlerV2 } from 'aws-lambda';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';

const secretsClient = new SecretsManagerClient({});

let cachedKey: string | undefined;
let cacheTime = 0;
const CACHE_TTL_MS = 5 * 60 * 1000;

async function getExpectedKey(secretArn: string): Promise<string> {
  const now = Date.now();
  if (cachedKey && now - cacheTime < CACHE_TTL_MS) {
    return cachedKey;
  }
  const response = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretArn }));
  const key = response.SecretString;
  if (!key) throw new Error('Admin API key secret is empty');
  cachedKey = key;
  cacheTime = now;
  return key;
}

export const handler: APIGatewayRequestSimpleAuthorizerHandlerV2 = async (event) => {
  const secretArn = process.env.ADMIN_API_KEY_SECRET_ARN;
  if (!secretArn) {
    console.error('ADMIN_API_KEY_SECRET_ARN not set');
    return { isAuthorized: false } as APIGatewaySimpleAuthorizerResult;
  }

  const providedKey = event.headers?.['x-api-key'] || event.headers?.['X-API-Key'];
  if (!providedKey) {
    return { isAuthorized: false } as APIGatewaySimpleAuthorizerResult;
  }

  try {
    const expectedKey = await getExpectedKey(secretArn);
    const isAuthorized = providedKey === expectedKey;
    if (!isAuthorized) {
      console.log('Invalid API key attempt');
    }
    return { isAuthorized } as APIGatewaySimpleAuthorizerResult;
  } catch (err) {
    console.error('Authorizer error:', err);
    return { isAuthorized: false } as APIGatewaySimpleAuthorizerResult;
  }
};
