import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2int from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as sqs from 'aws-cdk-lib/aws-sqs';

import { Construct } from 'constructs';
import { EmailCampaignConfig } from '../config';

export interface AdminServiceProps {
  config: EmailCampaignConfig;
  campaignsTable: dynamodb.ITable;
  recipientsTable: dynamodb.ITable;
  contactsTable: dynamodb.ITable;
  listsTable: dynamodb.ITable;
  suppressionTable: dynamodb.ITable;
  subscriptionLedgerTable: dynamodb.ITable;
  sendingIdentitiesTable: dynamodb.ITable;
  emailIdentity: ses.IEmailIdentity;
  trackingIdentity?: ses.IEmailIdentity;
  contactEnhancementQueue?: sqs.IQueue;
  linkClicksTableName?: string;
}

export class AdminService extends Construct {
  public readonly api: apigwv2.HttpApi;
  public readonly function: lambda.NodejsFunction;
  public readonly apiKeySecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: AdminServiceProps) {
    super(scope, id);
    const { config, campaignsTable, recipientsTable, contactsTable, listsTable, suppressionTable, subscriptionLedgerTable, sendingIdentitiesTable, linkClicksTableName } = props;

    this.apiKeySecret = new secretsmanager.Secret(this, 'AdminApiKey', {
      description: 'API key for Lexara admin API',
      generateSecretString: {
        excludePunctuation: true,
        includeSpace: false,
        passwordLength: 48,
      },
    });

    this.function = new lambda.NodejsFunction(this, 'AdminFunction', {
      entry: 'lambda/admin/index.ts',
      handler: 'handler',
      runtime: cdk.aws_lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
      environment: {
        CAMPAIGNS_TABLE: campaignsTable.tableName,
        RECIPIENTS_TABLE: recipientsTable.tableName,
        CONTACTS_TABLE: contactsTable.tableName,
        LISTS_TABLE: listsTable.tableName,
        SUPPRESSION_TABLE: suppressionTable.tableName,
        SUBSCRIPTION_LEDGER_TABLE: subscriptionLedgerTable.tableName,
        SENDING_IDENTITIES_TABLE: sendingIdentitiesTable.tableName,
        DEFAULT_FROM_ADDRESS: `"${config.fromDisplayName}" <${config.fromLocalPart}@${config.domain}>`,
        DEFAULT_REPLY_TO: config.replyToAddress,
        DEFAULT_CONFIG_SET: config.configurationSetName,
        ADMIN_API_KEY_SECRET_ARN: this.apiKeySecret.secretArn,
        CONTACT_ENHANCEMENT_QUEUE_URL: props.contactEnhancementQueue?.queueUrl ?? '',
        LINK_CLICKS_TABLE: linkClicksTableName ?? '',
      },
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'es2022',
      },
    });

    campaignsTable.grantReadWriteData(this.function);
    recipientsTable.grantReadWriteData(this.function);
    contactsTable.grantReadWriteData(this.function);
    listsTable.grantReadWriteData(this.function);
    suppressionTable.grantReadData(this.function);
    subscriptionLedgerTable.grantReadData(this.function);
    sendingIdentitiesTable.grantReadWriteData(this.function);

    this.apiKeySecret.grantRead(this.function);

    if (props.contactEnhancementQueue) {
      props.contactEnhancementQueue.grantSendMessages(this.function);
    }

    if (linkClicksTableName) {
      this.function.addToRolePolicy(
        new cdk.aws_iam.PolicyStatement({
          actions: ['dynamodb:Query'],
          resources: [`arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/${linkClicksTableName}`],
        }),
      );
      this.function.addToRolePolicy(
        new cdk.aws_iam.PolicyStatement({
          actions: ['dynamodb:Query'],
          resources: [`arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/${linkClicksTableName}/index/*`],
        }),
      );
    }

    const sendEmailIdentities = [props.emailIdentity.emailIdentityArn];
    if (props.trackingIdentity) {
      sendEmailIdentities.push(props.trackingIdentity.emailIdentityArn);
    }
    this.function.addToRolePolicy(
      new cdk.aws_iam.PolicyStatement({
        actions: ['ses:SendEmail'],
        resources: sendEmailIdentities,
      }),
    );
    this.function.addToRolePolicy(
      new cdk.aws_iam.PolicyStatement({
        actions: ['ses:SendEmail'],
        resources: [
          `arn:aws:ses:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:configuration-set/${props.config.configurationSetName}`,
        ],
      }),
    );
    this.function.addToRolePolicy(
      new cdk.aws_iam.PolicyStatement({
        actions: [
          'ses:CreateEmailIdentity',
          'ses:DeleteEmailIdentity',
          'ses:GetEmailIdentity',
          'ses:GetAccount',
        ],
        resources: ['*'],
      }),
    );

    this.api = new apigwv2.HttpApi(this, 'AdminApi', {
      apiName: `${config.tenantName}-admin-api`,
      defaultIntegration: new apigwv2int.HttpLambdaIntegration('AdminIntegration', this.function),
    });

    new cdk.CfnOutput(this, 'AdminApiEndpoint', { value: this.api.apiEndpoint });
    new cdk.CfnOutput(this, 'AdminApiKeySecretArn', { value: this.apiKeySecret.secretArn });
  }
}
