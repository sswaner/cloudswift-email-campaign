# Tenant ownership

The admin API is one shared key used by the cloudswift.com Reach dashboard. Campaign data is owned by the signed-in Cloudswift tenant. The stack namespace (`tenantName` in config) is not a customer tenant.

Nothing in this change is applied to AWS. Deploy and the backfill both wait for Shawn.

## What the website proxy must send

On every admin API request, after the caller has a valid session:

| Header | Value |
|---|---|
| `x-api-key` | The existing shared admin API key. The browser must not see it. |
| `X-Cloudswift-Tenant-Id` | `whoami.tenant_id` with surrounding whitespace removed. |

Take the tenant from the signed-in session (`whoami`), not from a header, query parameter, or body the browser supplied. The admin API trusts this header because the proxy holds the key. A caller who has the key can name any tenant, so the proxy is the isolation boundary.

Send the trimmed id. Database storage pads `tenant_id` to 26 characters; those padding spaces are not part of the id. The API trims the header before it stores or compares it.

Accepted ids match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`. A missing or blank header is `400`. An id outside that pattern is `400`. A bad or missing API key is still `401`. There is no operator bypass: the unused Lambda authorizer is not attached to the HTTP API, and it is not a second key.

There is no separate operator path. MCP tools are not one. They send the same header from `CLOUDSWIFT_TENANT_ID` on that process, and they fail the tool call when that variable is unset. The hosted MCP task does not set it; set it to one tenant before relying on MCP again. Do not let an MCP client choose the tenant per call.

Before uploading a list, `GET /campaigns/{id}` for that session. Upload only when that call returns the campaign. Put the object at `tenants/{tenant_id}/uploads/{campaign_id}/{filename}` in the shared list bucket. Import copies `tenant_id` from the path onto new recipients and the batch record, and skips the object when that tenant is not the campaign owner. `GET /sending-identities` returns the From addresses and domains the session tenant may use.

## API behavior

`GET /campaigns` queries the `by-tenant` index and returns only that tenant's campaigns.

These routes return `404` with `{ "error": "Campaign not found" }` when the campaign is missing, has no `tenant_id`, or belongs to another tenant. The body does not include the other campaign.

- `GET /campaigns/{id}`
- `PATCH /campaigns/{id}` (name, template, status, paused, send rate)
- `POST /campaigns/{id}/test-send`
- `GET` and `POST /campaigns/{id}/recipients`
- `GET /campaigns/{id}/batches/{batchId}`

`POST /campaigns` stores `tenant_id` from the header. A body `tenant_id` that disagrees with the header is `400`. Reusing an existing campaign id does not overwrite that row (`409`). `PATCH` cannot move a campaign to another tenant.

`POST /campaigns/{id}/test-send` checks ownership before it calls SES. A successful send appends a `test_sends` entry on the campaign: `test_send_id`, `tenant_id`, `to`, `created_at`, `sent`.

`POST /campaigns/{id}/recipients` writes each recipient with `tenant_id` and writes a batch row (`list_id`, `campaign_id`, `tenant_id`) in the lists table. A batch id already owned by another tenant or another campaign is `409`.

`GET /contacts/{id}` requires the header and is otherwise unchanged. Contacts stay a shared table. Contact journey is not campaign isolation.

The dispatcher still sends every `RUNNING` campaign. It uses that campaign's `from_address` and `configuration_set_name`. It does not fall back to another tenant's identity. A campaign missing either field is not sent.

`GET /sending-identities` returns `{ senders: [{ kind, value, configuration_set_name }] }` for the header tenant only.

`POST /campaigns` requires `from_address`. The address must match a sender registered to the header tenant: an exact address, or any address at a registered domain (subdomains of that domain count). `configuration_set_name`, when sent, must be one of that tenant's registered sets or the neutral set from config. When it is omitted, the matched identity's set is stored. There is no fallback to another tenant's configuration set. The same check runs on `PATCH` when `from_address` or `configuration_set_name` is present, and on `POST /campaigns/{id}/test-send` before SES is called. A failure is `400` and SES is not called.

## Configuration sets

Each tenant needs its own SES configuration set (event destinations, reputation, suppression). This stack still defines one set for the original sending domain. That set is not the default for new campaigns.

`EmailCampaignConfig.neutralConfigurationSetName` is optional. Leave it unset. When it is set, the admin function receives `NEUTRAL_CONFIGURATION_SET` and may use that name only if the matched identity does not name a set. Do not set it to a customer's configuration set.

Infra required before a tenant can send, and not created by this change:

1. Create an SES configuration set for the tenant and point its event destination at this stack's event topic, or accept that tenant's events will not enter the pipeline until that destination exists.
2. Verify the tenant's domain (or address) in SES in this account. SES rejects `SendEmail` for an identity that is not verified.
3. Register the identity and the configuration set name with `scripts/register-sending-identity.ts` (dry-run unless `--apply`).
4. Grant the admin function `ses:SendEmail` on that identity ARN and on the configuration set ARN. The function role today allows `SendEmail` only for the stack's original identity. This change does not widen that policy.

The dispatcher role already allows `ses:SendEmail` on `*`. It still sends only the From and configuration set stored on the campaign.

## Sending identities

New table `sending-identities`. Partition key `tenant_id`, sort key `identity_id` (`domain#example.com` or `address#amy@example.com`). Attributes: `kind` (`domain` or `address`), `value`, `configuration_set_name`. No other table key changes.

```bash
npx tsx scripts/register-sending-identity.ts --tenant-id <tenant-id> --domain example.com --configuration-set <name>
npx tsx scripts/register-sending-identity.ts --tenant-id <tenant-id> --address amy@example.com --configuration-set <name> --apply
```

Set `SENDING_IDENTITIES_TABLE`. Dry-run is the default. Do not pass `--apply` until the domain is verified and Shawn approves. This change does not run the script.

## List uploads

The list bucket stays shared and KMS-encrypted. Objects must use the prefix `tenants/{tenant_id}/`. The import notification listens on `tenants/`. A key under `uploads/` with no tenant prefix is not imported. The batch id stored on the list row is the key with `tenants/{tenant_id}/` removed.

The website task role is in another account. Do not apply the following grants from this repository. Add them when Shawn approves, with the real role, bucket, and key ARNs filled in. No account id belongs in this repo.

Bucket policy on the list bucket, so the website role can write only under the tenant prefix:

```json
{
  "Effect": "Allow",
  "Principal": { "AWS": "<website-task-role-arn>" },
  "Action": ["s3:PutObject", "s3:AbortMultipartUpload"],
  "Resource": "arn:aws:s3:::<list-bucket>/tenants/*"
}
```

Key policy on the list bucket's customer-managed key, because the bucket uses that key:

```json
{
  "Effect": "Allow",
  "Principal": { "AWS": "<website-task-role-arn>" },
  "Action": ["kms:GenerateDataKey", "kms:Encrypt"],
  "Resource": "<list-bucket-kms-key-arn>"
}
```

The website chooses `{tenant_id}` from the signed-in session, the same value it sends as `X-Cloudswift-Tenant-Id`.

## Schema (additive only)

Keys are unchanged. No table is replaced. No attribute is removed.

### Campaigns table

- New attribute on items: `tenant_id` (string). Omitted until a campaign is created with the header or the backfill assigns one.
- New global secondary index `by-tenant`:
  - Partition key `tenant_id` (string)
  - Sort key `campaign_id` (string)
  - Projection `ALL`
- Billing stays on-demand, so the index does not set provisioned capacity.
- Items with no `tenant_id` remain in the base table and do not appear in the index.
- New attribute on items: `test_sends` (list). Each entry has its own `tenant_id`. Absent until a test send is recorded.

### Recipients table

- New attribute on items: `tenant_id` (string).
- Partition key stays `campaign_id`. Sort key stays `recipient_id`. Existing indexes are unchanged.

### Lists table (batches)

- New attribute on items: `tenant_id` (string), plus `campaign_id` when the admin API or import writes the row.
- Partition key stays `list_id`.

Import copies the campaign's `tenant_id` onto new recipient and batch rows. Rows imported before the campaign has an owner omit `tenant_id` until the backfill.

The admin function can write the lists table so it can record a batch. That is an added IAM action, not a key change.

A later stack deploy creates the index in place. List will fail until that index exists. Do not fall back to a table scan. Do not deploy this change from the pull request.

## Backfill

`scripts/backfill-campaign-tenant.ts` assigns existing unowned campaigns, their recipients, their batches, and recorded test sends to one tenant id.

```bash
# Read and print the plan. Writes nothing.
npx tsx scripts/backfill-campaign-tenant.ts <tenant-id>

# Write. Do not run this until Shawn approves.
npx tsx scripts/backfill-campaign-tenant.ts <tenant-id> --apply
```

Set `CAMPAIGNS_TABLE`, `RECIPIENTS_TABLE`, and `LISTS_TABLE` to the table names. Do not put those names, account ids, or campaign contents in this repo.

The plan:

1. Read campaigns, recipients, and lists.
2. Assign a campaign only when `tenant_id` is missing or blank.
3. Skip a campaign that already belongs to a different tenant. Do not take its recipients, batches, or test sends.
4. On a campaign that is already this tenant, or that this run will assign, set `tenant_id` on recipients and batches that have none. Leave a child that already names a different tenant.
5. On those same campaigns, set `tenant_id` on `test_sends` entries that have none. Leave an entry that names a different tenant.
6. Each write is conditional: the row must have no `tenant_id`, an empty one, or this same tenant. A race that gives the row to someone else skips that row.

Dry-run is the default. `--dry-run` is accepted and does not write. The script prints counts and the campaign ids it would assign. It does not print recipient addresses.

This change does not run the script.
