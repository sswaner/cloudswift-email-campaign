import { listObjectForCampaign, resolveSending, sendingEnvelope, type SendingIdentity } from '../lib/sending-identity';

const identities: SendingIdentity[] = [
  {
    tenant_id: 'tenant-a',
    identity_id: 'domain#example.com',
    kind: 'domain',
    value: 'example.com',
    configuration_set_name: 'example-bulk',
  },
  {
    tenant_id: 'tenant-a',
    identity_id: 'address#only@special.test',
    kind: 'address',
    value: 'only@special.test',
    configuration_set_name: 'example-bulk',
  },
];

test('resolveSending uses the tenant set and refuses another tenant set', () => {
  const allowed = resolveSending({
    fromAddress: 'Ada <ada@mail.example.com>',
    identities,
  });
  expect(allowed.ok).toBe(true);
  if (allowed.ok) expect(allowed.sending.configurationSetName).toBe('example-bulk');

  const foreign = resolveSending({
    fromAddress: 'Ada <ada@example.com>',
    configurationSetName: 'lexara-bulk',
    identities,
  });
  expect(foreign).toEqual({ ok: false, error: 'Configuration set is not registered for this tenant' });

  const otherFrom = resolveSending({
    fromAddress: 'other@other.example',
    identities,
  });
  expect(otherFrom.ok).toBe(false);
});

test('a registered address does not allow the rest of its domain', () => {
  const allowed = resolveSending({ fromAddress: 'only@special.test', identities });
  expect(allowed.ok).toBe(true);
  const rejected = resolveSending({ fromAddress: 'nope@special.test', identities });
  expect(rejected.ok).toBe(false);
});

test('the neutral set is optional and is not implied', () => {
  const bare: SendingIdentity[] = [{ ...identities[0], configuration_set_name: undefined }];
  expect(resolveSending({ fromAddress: 'ada@example.com', identities: bare }).ok).toBe(false);
  const neutral = resolveSending({
    fromAddress: 'ada@example.com',
    identities: bare,
    neutralConfigurationSet: 'shared-bulk',
  });
  expect(neutral.ok).toBe(true);
  if (neutral.ok) expect(neutral.sending.configurationSetName).toBe('shared-bulk');
});

test('list keys must carry the campaign tenant', () => {
  expect(listObjectForCampaign('uploads/camp/file.csv', 'tenant-a')).toEqual({ ok: false, reason: 'missing-tenant-prefix' });
  expect(listObjectForCampaign('tenants/tenant-b/uploads/camp/file.csv', 'tenant-a')).toEqual({
    ok: false,
    reason: 'tenant-mismatch',
  });
  expect(listObjectForCampaign('tenants/tenant-a/uploads/camp/file.csv', undefined)).toEqual({
    ok: false,
    reason: 'campaign-has-no-tenant',
  });
  expect(listObjectForCampaign('tenants/tenant-a/uploads/camp/file.csv', 'tenant-a')).toEqual({
    ok: true,
    tenantId: 'tenant-a',
    listId: 'uploads/camp/file.csv',
  });
});

test('a campaign envelope does not invent a From or configuration set', () => {
  expect(sendingEnvelope(undefined)).toEqual({});
  expect(sendingEnvelope({
    from_address: 'Amy <amy@example.com>',
    configuration_set_name: 'example-bulk',
    template: { from_address: 'Other <other@example.com>', configuration_set_name: 'other-bulk' },
  })).toEqual({
    fromAddress: 'Amy <amy@example.com>',
    configurationSetName: 'example-bulk',
    replyTo: undefined,
  });
});
