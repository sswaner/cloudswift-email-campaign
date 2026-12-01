# Lexara Admin MCP Server

MCP server that lets Claude manage Lexara email campaigns.

Two deployment modes are supported:

- **Local stdio** — runs on your machine, configured in Claude Desktop's `claude_desktop_config.json`.
- **Remote HTTP/SSE** — hosted on AWS ECS/Fargate, consumed as a Claude for Work **Custom Connector** URL.

## Remote MCP server (recommended for sharing)

The remote server is deployed as part of `CloudswiftEmailCampaignStack`.

### Current endpoint

```
http://Clouds-McpSe-4EGZkNU7Tfxt-821399720.us-east-1.elb.amazonaws.com/mcp
```

This is HTTP. For Claude Custom Connectors you need HTTPS. Choose one:

### Option A: Cloudflare proxy (fastest)

Add a CNAME in your Cloudflare DNS for `cloudswift.com`:

| Type  | Name | Target                                          | Proxy |
|-------|------|-------------------------------------------------|-------|
| CNAME | mcp  | `Clouds-McpSe-4EGZkNU7Tfxt-821399720.us-east-1.elb.amazonaws.com` | On    |

Then use this URL in Claude Custom Connector:

```
https://mcp.cloudswift.com/mcp?token=TOKEN
```

Use SSL/TLS mode **Full** or **Flexible**.

### Option B: ACM certificate on the ALB

1. Edit `lib/config.ts` and set:
   ```ts
   mcpDomain: 'mcp.cloudswift.com',
   ```
2. Redeploy:
   ```bash
   AWS_PROFILE=deploy_super_prod npx cdk deploy
   ```
3. Add the ACM validation CNAME records shown in the CloudFormation outputs (or AWS ACM console) to Cloudflare.
4. Add a CNAME `mcp.cloudswift.com` → the ALB DNS name.
5. Use `https://mcp.cloudswift.com/mcp?token=TOKEN` in Claude.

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
        "LEXARA_ADMIN_API_KEY": "YOUR-API-KEY"
      }
    }
  }
}
```

4. Restart Claude Desktop.

## Available Tools

- `list_campaigns`
- `get_campaign`
- `create_campaign`
- `start_campaign`
- `pause_campaign`
- `set_send_rate`
- `list_recipients`
- `get_batch_metrics`
- `get_contact_journey`
