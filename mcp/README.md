# Lexara Admin MCP Server

MCP server that lets Claude manage Lexara email campaigns.

Two deployment modes are supported:

- **Local stdio** — runs on your machine, configured in Claude Desktop's `claude_desktop_config.json`.
- **Remote HTTP/SSE** — hosted on AWS ECS/Fargate, consumed as a Claude for Work **Custom Connector** URL.

## Remote MCP server (recommended for sharing)

The remote server is deployed as part of `CloudswiftEmailCampaignStack`.

### Current endpoint

```
https://mcp.cloudswift.com/mcp?token=TOKEN
```

The record is a Cloudflare-proxied CNAME pointing to the AWS ALB:

| Type  | Name | Target                                          | Proxy |
|-------|------|-------------------------------------------------|-------|
| CNAME | mcp  | `Clouds-McpSe-4EGZkNU7Tfxt-821399720.us-east-1.elb.amazonaws.com` | On    |

### Authentication token

Retrieve the MCP auth token:

```bash
AWS_PROFILE=deploy_super_prod aws secretsmanager get-secret-value \
  --region us-east-1 \
  --secret-id arn:aws:secretsmanager:us-east-1:474741569542:secret:McpServiceMcpAuthToken2292D-YBqYKV2zb0Wd-yDCien \
  --query SecretString --output text
```

The server accepts the token as either:
- Header: `Authorization: Bearer <token>`
- Query parameter: `?token=<token>`

The query parameter form is easiest for Claude Custom Connector URLs.

## Local stdio MCP server

Use this if you prefer not to host a remote server.

1. Install dependencies:
```bash
npm install
```

2. Set environment variables:
```bash
export LEXARA_ADMIN_API_ENDPOINT="https://34fljbxxe2.execute-api.us-east-1.amazonaws.com"
export LEXARA_ADMIN_API_KEY="YOUR-API-KEY"
export CLOUDSWIFT_TENANT_ID="the Cloudswift tenant this client may see"
```

3. Add to Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS):

```json
{
  "mcpServers": {
    "lexara-admin": {
      "command": "npx",
      "args": ["tsx", "/path/to/cloudswift-email-campaign/mcp/admin-server.ts"],
      "env": {
        "LEXARA_ADMIN_API_ENDPOINT": "https://34fljbxxe2.execute-api.us-east-1.amazonaws.com",
        "LEXARA_ADMIN_API_KEY": "YOUR-API-KEY",
        "CLOUDSWIFT_TENANT_ID": "the Cloudswift tenant this client may see"
      }
    }
  }
}
```

4. Restart Claude Desktop.

The admin API calls from this server include `X-Cloudswift-Tenant-Id`. Set `CLOUDSWIFT_TENANT_ID` to the Cloudswift tenant this operator client may see. The remote task receives that variable only when it is present in the deploy environment. Do not commit the value.

## Available Tools

- `list_campaigns`
- `get_campaign`
- `create_campaign`
- `start_campaign`
- `pause_campaign`
- `set_send_rate`
- `list_recipients`
- `add_recipients`
- `get_batch_metrics`
- `get_contact_journey`
