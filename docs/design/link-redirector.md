# Link Redirector Design Note

## Goal
Give Cloudswift Reach customers a way to collect click-tracking data for links in
their email campaigns without relying on the destination site having its own
analytics.

## Customer options

1. **Use Cloudswift’s shared redirector**
   - Hosted on a Cloudswift-controlled domain, e.g. `go.cloudswift.com` or
     `link.cloudswift.com`.
   - Cloudswift manages the Worker, DNS, and certificates.
   - Customer selects this option in the Reach dashboard / MCP; we generate the
     tracked links automatically.
   - Must **not** use a tenant-specific domain such as `go.lexara.vip` for the
     shared service.

2. **Bring their own redirector domain**
   - Customer provides a subdomain they control, e.g. `go.example.com`.
   - Cloudswift deploys a Worker instance under their Cloudflare zone (or gives
     them the Worker code to self-host).
   - We add the required DNS records and certificates.

3. **No redirector / destination analytics**
   - Links point directly to the destination URL.
   - Customer relies on destination-site analytics or SES event tracking only.

## Implementation sketch

- A Cloudflare Worker looks up a redirect config by `hostname` +
  `campaign_id#path` (see `cloudswift-link-redirects` table).
- It logs the click to `cloudswift-link-clicks` with `tenant_id`,
  `campaign_id`, `contact_id`, path, `rid`, IP, and user-agent.
- It renders the destination URL template using variables such as
  `{{contact_id}}`, `{{rid}}`, `{{campaign_id}}`, then redirects.
- Admin API endpoints and Reach dashboard UI are needed to create/update/delete
  redirect configs per campaign.

## Lexara-specific note

For the initial `michigan-bar-2026` send, Lexara should either:
- rely on Cloudflare logs on `lexara.app` because the links already carry
  `?ref={{contact_id}}`, or
- explicitly opt in to option 2 and provide their own redirector subdomain.

The shared Cloudswift redirector must not be deployed on `go.lexara.vip`.
