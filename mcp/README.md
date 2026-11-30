# Lexara Admin MCP Server

MCP server that lets Claude Desktop manage Lexara email campaigns.

## Setup

1. Install dependencies:
```bash
npm install
```

2. Set environment variables:
```bash
export LEXARA_ADMIN_API_ENDPOINT="https://YOUR-API.execute-api.us-east-1.amazonaws.com"
export LEXARA_ADMIN_API_KEY="YOUR-API-KEY"
```

3. Add to Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, or `%APPDATA%\Claude\claude_desktop_config.json` on Windows):

```json
{
  "mcpServers": {
    "lexara-admin": {
      "command": "npx",
      "args": ["tsx", "/path/to/cloudswift-email-campaign/mcp/admin-server.ts"],
      "env": {
        "LEXARA_ADMIN_API_ENDPOINT": "https://YOUR-API.execute-api.us-east-1.amazonaws.com",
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

## Getting the API key

The API key is stored in AWS Secrets Manager. Retrieve it with:

```bash
AWS_PROFILE=deploy_super_prod aws secretsmanager get-secret-value \
  --region us-east-1 \
  --secret-id "CloudswiftEmailCampaignStack/AdminService/AdminApiKey" \
  --query 'SecretString' --output text
```
