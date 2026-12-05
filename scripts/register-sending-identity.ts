/**
 * Register one SES sender for a tenant.
 *
 * Dry-run by default. Does not write unless --apply is passed.
 * Do not run this against AWS until the domain is verified in SES and Shawn approves.
 *
 * Usage:
 *   npx tsx scripts/register-sending-identity.ts --tenant-id <tenant-id> --domain example.com --configuration-set <name>
 *   npx tsx scripts/register-sending-identity.ts --tenant-id <tenant-id> --address amy@example.com --configuration-set <name> --apply
 *
 * Requires SENDING_IDENTITIES_TABLE. The configuration set is the tenant's own set,
 * or the neutral shared set. Do not pass another customer's configuration set.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { isValidTenantId } from '../lib/tenant-ownership';
import { identityIdFor, isValidConfigurationSetName, type SendingIdentityKind } from '../lib/sending-identity';

const region = process.env.AWS_REGION || 'us-east-1';
const tableName = process.env.SENDING_IDENTITIES_TABLE || '';

function parseArgs(argv: string[]): {
  tenantId: string;
  kind: SendingIdentityKind;
  value: string;
  configurationSetName: string;
  apply: boolean;
} | { error: string } {
  const args = argv.slice(2);
  let apply = false;
  let tenantId = '';
  let domain = '';
  let address = '';
  let configurationSetName = '';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];
    if (arg === '--apply') {
      apply = true;
      continue;
    }
    if (arg === '--dry-run') {
      apply = false;
      continue;
    }
    if (arg === '--tenant-id' && next) {
      tenantId = next.trim();
      i += 1;
      continue;
    }
    if (arg === '--domain' && next) {
      domain = next.trim().toLowerCase();
      i += 1;
      continue;
    }
    if (arg === '--address' && next) {
      address = next.trim().toLowerCase();
      i += 1;
      continue;
    }
    if (arg === '--configuration-set' && next) {
      configurationSetName = next.trim();
      i += 1;
      continue;
    }
    return { error: `Unknown argument ${arg}` };
  }
  if (!isValidTenantId(tenantId)) return { error: 'Pass --tenant-id with the trimmed whoami tenant id.' };
  if (domain && address) return { error: 'Pass either --domain or --address.' };
  if (!domain && !address) return { error: 'Pass --domain or --address.' };
  if (!isValidConfigurationSetName(configurationSetName)) {
    return { error: 'Pass --configuration-set with the SES configuration set registered for this tenant.' };
  }
  if (address && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return { error: 'Address is not a valid email.' };
  if (domain && domain.includes('@')) return { error: 'Domain must not include an @.' };
  const kind: SendingIdentityKind = address ? 'address' : 'domain';
  return { tenantId, kind, value: address || domain, configurationSetName, apply };
}

async function main() {
  const parsed = parseArgs(process.argv);
  if ('error' in parsed) {
    console.error(parsed.error);
    process.exit(1);
  }
  if (!tableName) {
    console.error('Set SENDING_IDENTITIES_TABLE');
    process.exit(1);
  }
  const item = {
    tenant_id: parsed.tenantId,
    identity_id: identityIdFor(parsed.kind, parsed.value),
    kind: parsed.kind,
    value: parsed.value,
    configuration_set_name: parsed.configurationSetName,
    updated_at: new Date().toISOString(),
  };
  console.log(parsed.apply ? 'APPLY. Writing one sending identity.' : 'DRY RUN. No items will be written.');
  console.log(JSON.stringify({ ...item, updated_at: undefined }, null, 2));
  if (!parsed.apply) return;

  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  await ddb.send(new PutCommand({
    TableName: tableName,
    Item: item,
  }));
  console.log('Registered.');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
