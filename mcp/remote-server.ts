import express, { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const app = express();
app.use(express.json());

const API_ENDPOINT = process.env.LEXARA_ADMIN_API_ENDPOINT || '';
const API_KEY = process.env.LEXARA_ADMIN_API_KEY || '';

if (!API_ENDPOINT || !API_KEY) {
  console.error('Set LEXARA_ADMIN_API_ENDPOINT and LEXARA_ADMIN_API_KEY');
  process.exit(1);
}

const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || '';

async function api(path: string, options: RequestInit = {}) {
  const url = `${API_ENDPOINT}${path}`;
  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      ...options.headers,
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
  const provided = fromHeader || fromQuery;
  if (provided !== AUTH_TOKEN) {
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
    case 'get_batch_metrics': {
      const { campaign_id, batch_id } = args as { campaign_id: string; batch_id: string };
      return api(`/campaigns/${campaign_id}/batches/${batch_id}`);
    }
    case 'get_contact_journey': {
      const { contact_id } = args as { contact_id: string };
      return api(`/contacts/${contact_id}`);
    }
    case 'add_recipients': {
      const { campaign_id, recipients } = args as { campaign_id: string; recipients: Record<string, unknown>[] };
      return api(`/campaigns/${campaign_id}/recipients`, { method: 'POST', body: JSON.stringify({ recipients }) });
    }
    default:
      return { status: 400, body: { error: `Unknown tool: ${name}` } };
  }
}

interface ActiveSession {
  transport: StreamableHTTPServerTransport;
  server: Server;
  lastUsed: number;
}

const sessions: Map<string, ActiveSession> = new Map();

async function createSession(sessionId: string): Promise<ActiveSession> {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => sessionId,
  });

  const server = new Server(
    { name: 'lexara-admin-remote', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      const result = await handleToolCall(name, args as Record<string, unknown>);
      return { content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
    }
  });

  const session: ActiveSession = { transport, server, lastUsed: Date.now() };

  transport.onclose = () => {
    const sid = transport.sessionId;
    if (sid) sessions.delete(sid);
  };

  await server.connect(transport);
  return session;
}

app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'lexara-admin-mcp', sessions: sessions.size });
});

app.get('/', (_req: Request, res: Response) => {
  res.json({ service: 'lexara-admin-mcp', endpoint: '/mcp' });
});

app.all('/mcp', async (req: Request, res: Response) => {
  if (!checkAuth(req, res)) return;

  const sessionId =
    (Array.isArray(req.headers['mcp-session-id']) ? req.headers['mcp-session-id'][0] : req.headers['mcp-session-id']) ||
    (typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined);

  console.log(`[MCP] ${req.method} sessionId=${sessionId || 'none'} active=${sessions.size}`);
  let session: ActiveSession;
  if (sessionId && sessions.has(sessionId)) {
    session = sessions.get(sessionId)!;
    session.lastUsed = Date.now();
    console.log(`[MCP] reusing session ${sessionId}`);
  } else {
    const newId = randomUUID();
    session = await createSession(newId);
    sessions.set(newId, session);
    console.log(`[MCP] created session ${newId}`);
  }

  await session.transport.handleRequest(req, res, req.body);
});

// Clean up stale sessions every 5 minutes
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, session] of sessions) {
    if (session.lastUsed < cutoff) {
      sessions.delete(id);
      void session.transport.close();
    }
  }
}, 5 * 60 * 1000);

const PORT = parseInt(process.env.PORT || '3000', 10);
app.listen(PORT, () => {
  console.log(`Lexara remote MCP server listening on port ${PORT}`);
});
