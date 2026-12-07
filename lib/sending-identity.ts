/**
 * Per-tenant SES sender identities and configuration sets.
 *
 * A tenant may send only from an address or domain registered to that tenant.
 * The configuration set is the one on that identity, or the neutral set from
 * config when an identity does not name one. Another tenant's set is never
 * a fallback.
 */

export type SendingIdentityKind = 'domain' | 'address';

export interface SendingIdentity {
  tenant_id: string;
  identity_id: string;
  kind: SendingIdentityKind;
  value: string;
  configuration_set_name?: string;
  verification_status?: string;
  dkim_tokens?: string[];
  created_at?: string;
  updated_at?: string;
}

export interface ResolvedSending {
  fromAddress: string;
  email: string;
  domain: string;
  configurationSetName: string;
  identity: SendingIdentity;
}

const CONFIGURATION_SET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isValidConfigurationSetName(value: string): boolean {
  return CONFIGURATION_SET_PATTERN.test(value);
}

export function identityIdFor(kind: SendingIdentityKind, value: string): string {
  return `${kind}#${value.trim().toLowerCase()}`;
}

export function parseFromAddress(fromAddress: string): { email: string; domain: string; display: string } | undefined {
  const display = fromAddress.trim();
  const wrapped = display.match(/<([^<>]+)>/);
  const email = (wrapped ? wrapped[1] : display).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return undefined;
  const domain = email.slice(email.lastIndexOf('@') + 1);
  if (!domain) return undefined;
  return { email, domain, display };
}

export function domainCovers(registeredDomain: string, emailDomain: string): boolean {
  const registered = registeredDomain.trim().toLowerCase();
  const email = emailDomain.trim().toLowerCase();
  return email === registered || email.endsWith(`.${registered}`);
}

export function resolveSending(input: {
  fromAddress: string;
  configurationSetName?: string;
  identities: SendingIdentity[];
  neutralConfigurationSet?: string;
}): { ok: true; sending: ResolvedSending } | { ok: false; error: string } {
  const parsed = parseFromAddress(input.fromAddress);
  if (!parsed) {
    return { ok: false, error: 'from_address is required' };
  }
  const identity = matchIdentity(parsed, input.identities);
  if (!identity) {
    return { ok: false, error: 'From address is not an allowed sender for this tenant' };
  }

  const requested = input.configurationSetName?.trim();
  if (requested && !isValidConfigurationSetName(requested)) {
    return { ok: false, error: 'Configuration set is not registered for this tenant' };
  }
  const allowed = allowedConfigurationSets(input.identities, input.neutralConfigurationSet);
  if (requested) {
    if (!allowed.has(requested)) {
      return { ok: false, error: 'Configuration set is not registered for this tenant' };
    }
    return {
      ok: true,
      sending: {
        fromAddress: parsed.display,
        email: parsed.email,
        domain: parsed.domain,
        configurationSetName: requested,
        identity,
      },
    };
  }

  const identitySet = identity.configuration_set_name?.trim();
  if (identitySet && allowed.has(identitySet)) {
    return {
      ok: true,
      sending: {
        fromAddress: parsed.display,
        email: parsed.email,
        domain: parsed.domain,
        configurationSetName: identitySet,
        identity,
      },
    };
  }
  const neutral = input.neutralConfigurationSet?.trim();
  if (neutral && allowed.has(neutral)) {
    return {
      ok: true,
      sending: {
        fromAddress: parsed.display,
        email: parsed.email,
        domain: parsed.domain,
        configurationSetName: neutral,
        identity,
      },
    };
  }
  return { ok: false, error: 'No configuration set is registered for this From address' };
}

export function allowedConfigurationSets(identities: SendingIdentity[], neutralConfigurationSet?: string): Set<string> {
  const allowed = new Set<string>();
  for (const identity of identities) {
    const name = identity.configuration_set_name?.trim();
    if (name && isValidConfigurationSetName(name)) allowed.add(name);
  }
  const neutral = neutralConfigurationSet?.trim();
  if (neutral && isValidConfigurationSetName(neutral)) allowed.add(neutral);
  return allowed;
}

function matchIdentity(
  parsed: { email: string; domain: string },
  identities: SendingIdentity[],
): SendingIdentity | undefined {
  const address = identities.find((identity) => identity.kind === 'address' && identity.value.trim().toLowerCase() === parsed.email);
  if (address) return address;
  const domains = identities
    .filter((identity) => identity.kind === 'domain' && domainCovers(identity.value, parsed.domain))
    .sort((a, b) => b.value.length - a.value.length);
  return domains[0];
}

/** List objects live at tenants/{tenant_id}/... in the shared list bucket. */
export function parseTenantListKey(key: string): { tenantId: string; listId: string } | undefined {
  const parts = key.split('/').filter((part) => part.length > 0);
  if (parts.length < 3 || parts[0] !== 'tenants') return undefined;
  const tenantId = parts[1];
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(tenantId)) return undefined;
  const listId = parts.slice(2).join('/');
  if (!listId) return undefined;
  return { tenantId, listId };
}

export function listObjectForCampaign(
  key: string,
  campaignTenantId: string | undefined,
): { ok: true; tenantId: string; listId: string } | { ok: false; reason: 'missing-tenant-prefix' | 'tenant-mismatch' | 'campaign-has-no-tenant' } {
  const parsed = parseTenantListKey(key);
  if (!parsed) return { ok: false, reason: 'missing-tenant-prefix' };
  if (!campaignTenantId) return { ok: false, reason: 'campaign-has-no-tenant' };
  if (parsed.tenantId !== campaignTenantId) return { ok: false, reason: 'tenant-mismatch' };
  return { ok: true, tenantId: parsed.tenantId, listId: parsed.listId };
}

export function sendingEnvelope(item: Record<string, unknown> | undefined): {
  fromAddress?: string;
  configurationSetName?: string;
  replyTo?: string;
} {
  const template = item?.template && typeof item.template === 'object'
    ? item.template as Record<string, unknown>
    : {};
  return {
    fromAddress: firstString(item?.from_address, template.from_address),
    configurationSetName: firstString(item?.configuration_set_name, template.configuration_set_name),
    replyTo: firstString(item?.reply_to, template.reply_to),
  };
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}
