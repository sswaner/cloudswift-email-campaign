#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';

const API_ENDPOINT = process.env.LEXARA_ADMIN_API_ENDPOINT || '';
const API_KEY = process.env.LEXARA_ADMIN_API_KEY || '';

if (!API_ENDPOINT || !API_KEY) {
  console.error('Set LEXARA_ADMIN_API_ENDPOINT and LEXARA_ADMIN_API_KEY');
  process.exit(1);
}

function configuredTenantId(): string {
  const tenantId = process.env.CLOUDSWIFT_TENANT_ID?.trim() ?? '';
  if (!tenantId) {
    throw new Error('CLOUDSWIFT_TENANT_ID is not set');
  }
  return tenantId;
}

async function api(path: string, options: RequestInit = {}) {
  const tenantId = configuredTenantId();
  const url = `${API_ENDPOINT}${path}`;
  const response = await fetch(url, {
    ...options,
    headers: {
      ...options.headers,
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      'X-Cloudswift-Tenant-Id': tenantId,
    },
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

const tools: Tool[] = [
  {
    name: 'list_campaigns',
    description: 'List all email campaigns in the Lexara account',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_campaign',
    description: 'Get campaign details and current metrics',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string', description: 'Campaign ID' },
      },
      required: ['campaign_id'],
    },
  },
  {
    name: 'create_campaign',
    description: 'Create a new email campaign',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string', description: 'Optional campaign ID (ulid generated if omitted)' },
        name: { type: 'string' },
        description: { type: 'string' },
        from_address: { type: 'string' },
        reply_to: { type: 'string' },
        send_rate_per_minute: { type: 'number', description: 'Max emails to send per minute' },
        template: {
          type: 'object',
          properties: {
            subject: { type: 'string' },
            text: { type: 'string' },
            html: { type: 'string' },
          },
          required: ['subject'],
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'start_campaign',
    description: 'Start sending a campaign',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string' },
      },
      required: ['campaign_id'],
    },
  },
  {
    name: 'pause_campaign',
    description: 'Pause a running campaign',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string' },
      },
      required: ['campaign_id'],
    },
  },
  {
    name: 'set_send_rate',
    description: 'Change how many emails per minute a campaign sends',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string' },
        send_rate_per_minute: { type: 'number' },
      },
      required: ['campaign_id', 'send_rate_per_minute'],
    },
  },
  {
    name: 'list_recipients',
    description: 'List recipients for a campaign, optionally filtered by status',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string' },
        status: { type: 'string', description: 'QUEUED, SENT, DELIVERED, BOUNCED, COMPLAINED, UNSUBSCRIBED' },
        limit: { type: 'number' },
      },
      required: ['campaign_id'],
    },
  },
  {
    name: 'get_batch_metrics',
    description: 'Get status breakdown for a specific batch/list',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string' },
        batch_id: { type: 'string', description: 'Usually the S3 prefix, e.g. uploads' },
      },
      required: ['campaign_id', 'batch_id'],
    },
  },
  {
    name: 'get_contact_journey',
    description: 'Get the history for a contact by contact_id',
    inputSchema: {
      type: 'object',
      properties: {
        contact_id: { type: 'string' },
      },
      required: ['contact_id'],
    },
  },
  {
    name: 'add_recipients',
    description: 'Add recipients to a campaign',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string' },
        recipients: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              email: { type: 'string' },
              first_name: { type: 'string' },
              last_name: { type: 'string' },
              company: { type: 'string' },
              title: { type: 'string' },
              phone: { type: 'string' },
              city: { type: 'string' },
              state: { type: 'string' },
            },
            required: ['email'],
          },
        },
      },
      required: ['campaign_id', 'recipients'],
    },
  },
];

const server = new Server(
  { name: 'lexara-admin', version: '0.1.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case 'list_campaigns': {
        const result = await api('/campaigns');
        return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
      }
      case 'get_campaign': {
        const { campaign_id } = args as { campaign_id: string };
        const result = await api(`/campaigns/${campaign_id}`);
        return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
      }
      case 'create_campaign': {
        const result = await api('/campaigns', {
          method: 'POST',
          body: JSON.stringify(args),
        });
        return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
      }
      case 'start_campaign': {
        const { campaign_id } = args as { campaign_id: string };
        const result = await api(`/campaigns/${campaign_id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'RUNNING', paused: false }),
        });
        return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
      }
      case 'pause_campaign': {
        const { campaign_id } = args as { campaign_id: string };
        const result = await api(`/campaigns/${campaign_id}`, {
          method: 'PATCH',
          body: JSON.stringify({ paused: true }),
        });
        return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
      }
      case 'set_send_rate': {
        const { campaign_id, send_rate_per_minute } = args as { campaign_id: string; send_rate_per_minute: number };
        const result = await api(`/campaigns/${campaign_id}`, {
          method: 'PATCH',
          body: JSON.stringify({ send_rate_per_minute }),
        });
        return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
      }
      case 'list_recipients': {
        const { campaign_id, status, limit } = args as { campaign_id: string; status?: string; limit?: number };
        const params = new URLSearchParams();
        if (status) params.set('status', status);
        if (limit) params.set('limit', String(limit));
        const result = await api(`/campaigns/${campaign_id}/recipients?${params.toString()}`);
        return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
      }
      case 'get_batch_metrics': {
        const { campaign_id, batch_id } = args as { campaign_id: string; batch_id: string };
        const result = await api(`/campaigns/${campaign_id}/batches/${batch_id}`);
        return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
      }
      case 'get_contact_journey': {
        const { contact_id } = args as { contact_id: string };
        const result = await api(`/contacts/${contact_id}`);
        return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
      }
      case 'add_recipients': {
        const { campaign_id, recipients } = args as { campaign_id: string; recipients: Record<string, unknown>[] };
        const result = await api(`/campaigns/${campaign_id}/recipients`, {
          method: 'POST',
          body: JSON.stringify({ recipients }),
        });
        return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
      }
      default:
        return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
