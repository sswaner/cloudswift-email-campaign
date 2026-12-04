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

Before uploading a list, `GET /campaigns/{id}` for that session. Upload only when that call returns the campaign. Import copies `tenant_id` from the campaign onto new recipients and the batch record. It does not know which session uploaded the file.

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

The dispatcher still sends every `RUNNING` campaign. It is not an admin caller.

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
