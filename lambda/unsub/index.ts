import { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { verifySecureToken, generateMailtoToken } from '../../lib/tokens';
import { loadTokenKeys } from '../lib/keys';
import { recordUnsubscribe, recordSubscribe, isSuppressed, resolveContactByEmailHash } from '../lib/unsubscribe';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

interface Context {
  contactsTable: string;
  unsubTokensTable: string;
  recipientsTable: string;
  domainId: string;
}

function getContext(): Context {
  return {
    contactsTable: requireEnv('CONTACTS_TABLE'),
    unsubTokensTable: requireEnv('UNSUB_TOKENS_TABLE'),
    recipientsTable: requireEnv('RECIPIENTS_TABLE'),
    domainId: requireEnv('DOMAIN_ID'),
  };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
}

function htmlResponse(statusCode: number, body: string): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
    body,
  };
}

function jsonResponse(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  const maskedLocal = local.length <= 2 ? '*'.repeat(local.length) : local[0] + '*'.repeat(local.length - 2) + local[local.length - 1];
  return `${maskedLocal}@${domain}`;
}

interface ResolvedContact {
  contactId: string;
  emailHash: string;
  campaignId: string;
  recipientId: string;
  email?: string;
}

async function resolveSecureToken(ctx: Context, token: string): Promise<ResolvedContact | null> {
  const keys = await loadTokenKeys();
  let payload;
  try {
    payload = verifySecureToken(keys, token);
  } catch {
    return null;
  }
  const recipient = await docClient.send(
    new GetCommand({
      TableName: ctx.recipientsTable,
      Key: { campaign_id: payload.campaignId, recipient_id: payload.recipientId },
    }),
  );
  if (!recipient.Item) return null;
  return {
    contactId: payload.contactId,
    emailHash: recipient.Item.email_hash as string,
    campaignId: payload.campaignId,
    recipientId: payload.recipientId,
    email: recipient.Item.email as string,
  };
}

async function resolveMailtoToken(ctx: Context, token: string): Promise<ResolvedContact | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: ctx.unsubTokensTable,
      Key: { mailto_token: token },
    }),
  );
  if (!result.Item) return null;
  return {
    contactId: result.Item.contact_id as string,
    emailHash: result.Item.email_hash as string,
    campaignId: result.Item.campaign_id as string,
    recipientId: result.Item.recipient_id as string,
    email: result.Item.email as string,
  };
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
      background: #f7f7f7;
      color: #1a1a1a;
      margin: 0;
      padding: 40px 20px;
      line-height: 1.6;
    }
    .card {
      background: #ffffff;
      max-width: 520px;
      margin: 0 auto;
      padding: 40px;
      border-radius: 16px;
      box-shadow: 0 4px 24px rgba(0,0,0,0.06);
    }
    .logo { font-size: 26px; font-weight: 800; color: #111; margin-bottom: 24px; letter-spacing: -0.5px; }
    h1 { font-size: 22px; margin: 0 0 16px; }
    p { margin: 0 0 16px; }
    p.muted { color: #666; font-size: 14px; }
    form { margin-top: 24px; }
    label { display: block; margin-bottom: 8px; font-weight: 500; }
    select, input[type="email"] {
      width: 100%;
      padding: 12px 14px;
      font-size: 15px;
      border: 1px solid #d4d4d4;
      border-radius: 8px;
      background: #fff;
      margin-bottom: 20px;
    }
    button {
      background: #111;
      color: #fff;
      border: none;
      padding: 14px 28px;
      font-size: 15px;
      font-weight: 600;
      border-radius: 8px;
      cursor: pointer;
    }
    button:hover { background: #333; }
    a { color: #0066cc; }
    .footer {
      margin-top: 32px;
      padding-top: 24px;
      border-top: 1px solid #eee;
      font-size: 13px;
      color: #777;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">Lexara</div>
    ${body}
    <div class="footer">
      Lexara · 500 W. Hickman #318, Waukee, IA 50263
    </div>
  </div>
</body>
</html>`;
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const ctx = getContext();
  const method = event.requestContext.http.method;
  const path = event.rawPath || '';
  console.log(`[unsub] ${method} ${path}`);

  // POST /u/{token} — RFC 8058 one-click unsubscribe
  const oneClickMatch = path.match(/^\/u\/([^/]+)$/);
  if (oneClickMatch && method === 'POST') {
    const token = oneClickMatch[1];
    const body = event.body ? Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf-8').toString('utf-8') : '';
    if (!body.includes('List-Unsubscribe=One-Click')) {
      return jsonResponse(400, { error: 'Invalid one-click request' });
    }
    const resolved = await resolveSecureToken(ctx, token);
    if (!resolved) {
      console.log('[unsub] one-click: invalid token');
      return { statusCode: 200, body: '' };
    }
    console.log('[unsub] one-click: resolved', resolved.emailHash, resolved.contactId);
    await recordUnsubscribe({
      emailHash: resolved.emailHash,
      contactId: resolved.contactId,
      campaignId: resolved.campaignId,
      recipientId: resolved.recipientId,
      method: 'one_click',
      scope: 'global',
      sourceCampaignId: resolved.campaignId,
      unsubscribedAt: new Date().toISOString(),
    });
    return { statusCode: 200, body: '' };
  }

  // GET /u/{token} — show landing page (never unsubscribe on GET)
  if (oneClickMatch && method === 'GET') {
    const token = oneClickMatch[1];
    const resolved = await resolveSecureToken(ctx, token);
    const email = resolved?.email;
    const masked = email ? maskEmail(email) : 'this address';
    const body = page('Unsubscribe', `
      <h1>Unsubscribe</h1>
      <p>Confirm that you want to unsubscribe <strong>${masked}</strong> from Lexara emails.</p>
      <form method="post" action="/p/${token}">
        <div class="reason">
          <label>Optional: why are you leaving?</label><br>
          <select name="reason">
            <option value="">—</option>
            <option value="no_longer_relevant">No longer relevant</option>
            <option value="too_frequent">Too frequent</option>
            <option value="did_not_sign_up">I didn't sign up</option>
            <option value="other">Other</option>
          </select>
        </div>
        <button type="submit">Unsubscribe</button>
      </form>
    `);
    return htmlResponse(200, body);
  }

  // GET /p/{token} — landing page
  const pageMatch = path.match(/^\/p\/([^/]+)$/);
  if (pageMatch && method === 'GET') {
    const token = pageMatch[1];
    const resolved = await resolveSecureToken(ctx, token);
    const email = resolved?.email;
    const masked = email ? maskEmail(email) : 'this address';
    const body = page('Unsubscribe', `
      <h1>Unsubscribe</h1>
      <p>Confirm that you want to unsubscribe <strong>${masked}</strong> from Lexara emails.</p>
      <form method="post" action="/p/${token}">
        <div class="reason">
          <label>Optional: why are you leaving?</label><br>
          <select name="reason">
            <option value="">—</option>
            <option value="no_longer_relevant">No longer relevant</option>
            <option value="too_frequent">Too frequent</option>
            <option value="did_not_sign_up">I didn't sign up</option>
            <option value="other">Other</option>
          </select>
        </div>
        <button type="submit">Unsubscribe</button>
      </form>
    `);
    return htmlResponse(200, body);
  }

  // POST /p/{token} — confirm unsubscribe
  if (pageMatch && method === 'POST') {
    const token = pageMatch[1];
    const resolved = await resolveSecureToken(ctx, token);
    if (!resolved) {
      console.log('[unsub] landing-page POST: invalid token');
      return htmlResponse(200, page('Unsubscribed', '<p>You have been unsubscribed.</p>'));
    }
    console.log('[unsub] landing-page POST: resolved', resolved.emailHash, resolved.contactId);
    const body = event.body ? Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf-8').toString('utf-8') : '';
    const params = new URLSearchParams(body);
    const reason = params.get('reason') || undefined;
    await recordUnsubscribe({
      emailHash: resolved.emailHash,
      contactId: resolved.contactId,
      campaignId: resolved.campaignId,
      recipientId: resolved.recipientId,
      method: 'landing_page',
      reason,
      scope: 'global',
      sourceCampaignId: resolved.campaignId,
      unsubscribedAt: new Date().toISOString(),
    });
    console.log('[unsub] landing-page POST: recorded unsubscribe');
    const bodyHtml = page('Unsubscribed', `
      <h1>You are unsubscribed</h1>
      <p>${resolved.email ? maskEmail(resolved.email) : 'This address'} will no longer receive Lexara emails.</p>
      <p><a href="/s">Subscribe again</a></p>
    `);
    return htmlResponse(200, bodyHtml);
  }

  // GET /s — subscribe form
  if (path === '/s' && method === 'GET') {
    const body = page('Subscribe', `
      <h1>Subscribe</h1>
      <form method="post" action="/s">
        <label>Email address<br><input type="email" name="email" required style="width:100%;padding:8px"></label>
        <br><br>
        <button type="submit">Request subscription</button>
      </form>
    `);
    return htmlResponse(200, body);
  }

  // POST /s — request subscribe (Phase 2 stub: sends confirmation email)
  if (path === '/s' && method === 'POST') {
    const body = event.body ? Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf-8').toString('utf-8') : '';
    const params = new URLSearchParams(body);
    const email = params.get('email');
    if (!email || !email.includes('@')) {
      return htmlResponse(400, page('Error', '<p>Please provide a valid email address.</p>'));
    }
    // TODO: generate contact_id, store contact, send confirmation email
    return htmlResponse(200, page('Check your email', '<p>A confirmation email has been sent. Click the link in that email to complete your subscription.</p>'));
  }

  return jsonResponse(404, { error: 'Not found' });
}
