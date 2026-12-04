# Tenant ownership

The admin API is called with one shared key. That key is not a tenant. Ownership is the `tenant_id` stored on each campaign, and the `X-Cloudswift-Tenant-Id` header on every authenticated request.

There is no separately keyed operator route. A request with a valid API key and no tenant header is rejected with 400. A request with no or an invalid API key is rejected with 401 before the header is considered.

## Schema changes

These changes are additive. They do not replace a table, change a primary key, or delete data. Nothing in this change is applied to AWS.

### Campaigns table

Physical name prefix is unchanged (`{stack namespace}-campaigns`).

- New attribute `tenant_id` (string). DynamoDB does not require a migration to store a new attribute.
- New global secondary index `by-tenant`:
  - partition key `tenant_id` (string)
  - sort key `campaign_id` (string)
  - projection `ALL`
- The table partition key remains `campaign_id`.
- Items with no `tenant_id` are not in the index. Listing by tenant cannot see them until the backfill sets the attribute.

### Recipients table

- New attribute `tenant_id` (string) on each recipient item.
- Primary key is unchanged (`campaign_id`, `recipient_id`). No new index. The admin API reads recipients only after the parent campaign matches the caller’s tenant.

### Lists table (batches)

A batch is a list row (`list_id`) plus the recipients that carry that `list_id`.

- New attribute `tenant_id` (string).
- Primary key is unchanged (`list_id`). No new index.

### Test sends table

Test sends were not stored before. They are a new table, `{stack namespace}-test-sends`. Creating it does not modify an existing table.

- Partition key `campaign_id` (string)
- Sort key `test_send_id` (string)
- Attribute `tenant_id` (string), plus `to` and `created_at`
- Global secondary index `by-tenant`: partition key `tenant_id`, sort key `created_at`, projection `ALL`

The stack namespace in the physical name (today `lexara`) is the existing resource prefix. It is not the Cloudswift customer tenant id stored in `tenant_id`.

## Admin API

Header name: `X-Cloudswift-Tenant-Id`. API Gateway delivers it as `x-cloudswift-tenant-id`. The value is one token, trimmed, at most 128 characters, with no whitespace or control characters.

| Call | Other tenant, or a campaign with no owner | Missing or blank header |
|---|---|---|
| `GET /campaigns` | Returns only the caller’s campaigns | 400 |
| `POST /campaigns` | Stores `tenant_id` from the header. A `tenant_id` in the body is ignored | 400 |
| `GET /campaigns/{id}` | 404 | 400 |
| `PATCH /campaigns/{id}` (including status, pause, and send rate) | 404. `tenant_id` cannot be changed | 400 |
| `POST /campaigns/{id}/test-send` | 404, and no email is sent | 400 |
| `GET` or `POST /campaigns/{id}/recipients` | 404 | 400 |
| `GET /campaigns/{id}/batches/{batchId}` | 404 | 400 |

404 is the same body for a missing campaign and for a campaign owned by someone else: `{ "error": "Campaign not found" }`. Validation errors (for example an invalid test address) are returned only after the campaign is owned by the caller.

New recipient rows and the list row for that batch are stamped with the caller’s `tenant_id`. A successful test send writes a row in the test-sends table with the same `tenant_id`.

CSV import copies `tenant_id` from the campaign onto new recipients and the list row. A campaign that has not been backfilled yet still imports; those rows get an owner when the backfill runs.

Contacts stay a shared email-hash identity. `GET /contacts/{id}` requires the tenant header and is not partitioned by tenant in this change. The Reach proxy does not call that route.

## What the website proxy must send

The Reach proxy holds the admin key. The browser does not. On every admin API call it must send both:

```
x-api-key: <the existing shared admin key>
X-Cloudswift-Tenant-Id: <the signed-in session's tenant_id>
```

The tenant value must be the `tenant_id` already taken from the whoami profile (`_whoami_to_tenant` in `server/app/reach_view.py`). It must not be copied from the browser request. Today `_admin_headers()` sends `x-api-key` and `Content-Type` only.

An extra header is ignored by the API that is deployed now, so the proxy can start sending it before this API is deployed. After this API is deployed, a proxy that omits the header receives 400 on every call.

The operator MCP in this repo sends the same header from `CLOUDSWIFT_TENANT_ID`. That variable is not committed. The next image of the remote MCP will not boot until the deploy environment supplies it.

## Backfill

Existing campaigns have no `tenant_id`. After this API is deployed they are absent from `GET /campaigns` and return 404 on every campaign route until they are assigned.

Script: `scripts/backfill-campaign-tenant.ts`.

It is dry-run by default. It was not run. It does not write unless `--apply` is passed. Data changes need Shawn’s go.

```bash
CAMPAIGNS_TABLE=... RECIPIENTS_TABLE=... LISTS_TABLE=... TEST_SENDS_TABLE=... \
  npx tsx scripts/backfill-campaign-tenant.ts <tenant-id>
```

`--apply` performs the writes. `TEST_SENDS_TABLE` may be omitted until that table exists.

The script:

- sets `tenant_id` on campaigns that do not already have one
- sets it on recipients, list batches, and test sends that belong to those campaigns
- leaves an item alone when it already has a different `tenant_id`
- prints campaign ids and counts, not addresses, templates, or message bodies

Suggested order, none of which is done here:

1. Ship the website proxy header. The current API ignores it.
2. Read a dry-run. Shawn approves or stops.
3. Deploy this stack so the index, the test-sends table, and the lambda exist. Do not deploy from this change.
4. Run the script with `--apply` for the tenant that owns the existing campaigns. Until that write, those campaigns stay hidden.
