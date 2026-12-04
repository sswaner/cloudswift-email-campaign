import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { isValidTenantId } from '../lib/tenant-ownership';

const region = process.env.AWS_REGION || 'us-east-1';
const campaignsTable = process.env.CAMPAIGNS_TABLE || '';
const tenantId = (process.env.TENANT_ID || '').trim();

if (!campaignsTable || !isValidTenantId(tenantId)) {
  console.error('Set CAMPAIGNS_TABLE and TENANT_ID (trimmed whoami tenant id)');
  process.exit(1);
}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

async function main() {
  const campaignId = process.env.CAMPAIGN_ID || 'michigan-bar-2026';
  const now = new Date().toISOString();

  await ddb.send(
    new PutCommand({
      TableName: campaignsTable,
      Item: {
        campaign_id: campaignId,
        tenant_id: tenantId,
        name: 'Michigan Bar Outreach',
        description: 'Initial outreach to Michigan Bar attorneys',
        from_address: 'Amy, Lexara <amy@lexara.vip>',
        reply_to: 'amy@lexara.com',
        configuration_set_name: 'lexara-bulk',
        status: 'RUNNING',
        created_at: now,
        updated_at: now,
        template: {
          subject: 'A quick question for {{first_name|there}} at {{company|your firm}}',
          text: `Hi {{first_name|there}},

I'm Amy with Lexara. We help law firms streamline client intake and case management.

I noticed {{company|your firm}} practices in Michigan and wanted to ask: what's your biggest operational headache right now?

If you're open to a brief conversation, just reply to this email or give me a call.

Thanks,
Amy

---
Lexara
500 W. Hickman #318, Waukee, IA 50263
Unsubscribe: {{unsubscribe_url}}
`,
          html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Lexara</title>
  <style>
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.6; color: #1a1a1a; max-width: 600px; margin: 0 auto; padding: 24px; }
    .logo { font-size: 24px; font-weight: 700; color: #111; margin-bottom: 24px; }
    .signature { margin-top: 32px; color: #555; font-size: 14px; }
    .footer { margin-top: 48px; padding-top: 24px; border-top: 1px solid #e5e5e5; font-size: 12px; color: #777; }
    a { color: #0066cc; }
  </style>
</head>
<body>
  <div class="logo">Lexara</div>
  <p>Hi {{first_name|there}},</p>
  <p>I'm Amy with Lexara. We help law firms streamline client intake and case management.</p>
  <p>I noticed {{company|your firm}} practices in Michigan and wanted to ask: <strong>what's your biggest operational headache right now?</strong></p>
  <p>If you're open to a brief conversation, just reply to this email or give me a call.</p>
  <div class="signature">
    <p>Thanks,<br>Amy</p>
    <p>Lexara<br>500 W. Hickman #318, Waukee, IA 50263</p>
  </div>
  <div class="footer">
    <p><a href="{{unsubscribe_url}}">Unsubscribe</a> · <a href="mailto:{{mailto_unsubscribe}}">Unsubscribe by email</a></p>
  </div>
</body>
</html>`,
        },
      },
    }),
  );

  console.log(`Campaign ${campaignId} created with templates.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
