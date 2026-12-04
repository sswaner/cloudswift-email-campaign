import crypto from 'crypto';
import express, { Request, Response } from 'express';

const app = express();
app.use(express.json({ limit: '10mb' }));

const API_ENDPOINT = process.env.LEXARA_ADMIN_API_ENDPOINT || '';
const API_KEY = process.env.LEXARA_ADMIN_API_KEY || '';

if (!API_ENDPOINT || !API_KEY) {
  console.error('Set LEXARA_ADMIN_API_ENDPOINT and LEXARA_ADMIN_API_KEY');
  process.exit(1);
}

const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || '';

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

function checkAuth(req: Request, res: Response): boolean {
  if (!AUTH_TOKEN) return true;
  const fromHeader = req.headers.authorization?.replace('Bearer ', '');
  const fromQuery = typeof req.query.token === 'string' ? req.query.token : undefined;
  const provided = fromHeader || fromQuery || '';
  if (provided.length !== AUTH_TOKEN.length) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  if (!crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(AUTH_TOKEN))) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

const tools = [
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
      properties: { campaign_id: { type: 'string', description: 'Campaign ID' } },
      required: ['campaign_id'],
    },
  },
  {
    name: 'create_campaign',
    description: 'Create a new email campaign',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string', description: 'Optional campaign ID' },
        name: { type: 'string' },
        description: { type: 'string' },
        from_address: { type: 'string' },
        reply_to: { type: 'string' },
        send_rate_per_minute: { type: 'number' },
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
      properties: { campaign_id: { type: 'string' } },
      required: ['campaign_id'],
    },
  },
  {
    name: 'pause_campaign',
    description: 'Pause a running campaign',
    inputSchema: {
      type: 'object',
      properties: { campaign_id: { type: 'string' } },
      required: ['campaign_id'],
    },
  },
  {
    name: 'set_send_rate',
    description: 'Change campaign send rate',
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
    description: 'List recipients for a campaign',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['campaign_id'],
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
  {
    name: 'get_batch_metrics',
    description: 'Get status breakdown for a batch',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string' },
        batch_id: { type: 'string' },
      },
      required: ['campaign_id', 'batch_id'],
    },
  },
  {
    name: 'get_contact_journey',
    description: 'Get history for a contact',
    inputSchema: {
      type: 'object',
      properties: { contact_id: { type: 'string' } },
      required: ['contact_id'],
    },
  },
];

async function handleToolCall(name: string, args: Record<string, unknown>) {
  switch (name) {
    case 'list_campaigns':
      return api('/campaigns');
    case 'get_campaign': {
      const { campaign_id } = args as { campaign_id: string };
      return api(`/campaigns/${campaign_id}`);
    }
    case 'create_campaign':
      return api('/campaigns', { method: 'POST', body: JSON.stringify(args) });
    case 'start_campaign': {
      const { campaign_id } = args as { campaign_id: string };
      return api(`/campaigns/${campaign_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'RUNNING', paused: false }),
      });
    }
    case 'pause_campaign': {
      const { campaign_id } = args as { campaign_id: string };
      return api(`/campaigns/${campaign_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ paused: true }),
      });
    }
    case 'set_send_rate': {
      const { campaign_id, send_rate_per_minute } = args as { campaign_id: string; send_rate_per_minute: number };
      return api(`/campaigns/${campaign_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ send_rate_per_minute }),
      });
    }
    case 'list_recipients': {
      const { campaign_id, status, limit } = args as { campaign_id: string; status?: string; limit?: number };
      const params = new URLSearchParams();
      if (status) params.set('status', status);
      if (limit) params.set('limit', String(limit));
      return api(`/campaigns/${campaign_id}/recipients?${params.toString()}`);
    }
    case 'add_recipients': {
      const { campaign_id, recipients } = args as { campaign_id: string; recipients: Record<string, unknown>[] };
      return api(`/campaigns/${campaign_id}/recipients`, { method: 'POST', body: JSON.stringify({ recipients }) });
    }
    case 'get_batch_metrics': {
      const { campaign_id, batch_id } = args as { campaign_id: string; batch_id: string };
      return api(`/campaigns/${campaign_id}/batches/${batch_id}`);
    }
    case 'get_contact_journey': {
      const { contact_id } = args as { contact_id: string };
      return api(`/contacts/${contact_id}`);
    }
    default:
      return { status: 400, body: { error: `Unknown tool: ${name}` } };
  }
}

function jsonrpcResponse(id: string | number | null, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function jsonrpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'lexara-admin-mcp' });
});

app.get('/', (_req: Request, res: Response) => {
  res.json({ service: 'lexara-admin-mcp', endpoint: '/mcp' });
});

app.post('/mcp', async (req: Request, res: Response) => {
  if (!checkAuth(req, res)) return;

  const body = req.body;
  const id = body?.id ?? null;
  const method = body?.method;
  const params = body?.params || {};

  if (!method) {
    res.status(400).json(jsonrpcError(id, -32600, 'Invalid Request'));
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        res.json(
          jsonrpcResponse(id, {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'lexara-admin-remote', version: '0.1.0' },
          }),
        );
        return;
      }
      case 'tools/list': {
        res.json(jsonrpcResponse(id, { tools }));
        return;
      }
      case 'tools/call': {
        const { name, arguments: args } = params;
        const result = await handleToolCall(name, args as Record<string, unknown>);
        res.json(jsonrpcResponse(id, { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] }));
        return;
      }
      default:
        res.status(400).json(jsonrpcError(id, -32601, `Method not found: ${method}`));
        return;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json(jsonrpcError(id, -32603, message));
  }
});

const PORT = parseInt(process.env.PORT || '3000', 10);
app.listen(PORT, () => {
  console.log(`Lexara remote MCP server listening on port ${PORT}`);
});
