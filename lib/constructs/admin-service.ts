import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2int from 'aws-cdk-lib/aws-apigatewayv2-integrations';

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
}

export class AdminService extends Construct {
  public readonly api: apigwv2.HttpApi;
  public readonly function: lambda.NodejsFunction;

  constructor(scope: Construct, id: string, props: AdminServiceProps) {
    super(scope, id);
    const { config, campaignsTable, recipientsTable, contactsTable, listsTable, suppressionTable, subscriptionLedgerTable } = props;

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
        DEFAULT_FROM_ADDRESS: `${config.fromDisplayName} <${config.fromLocalPart}@${config.domain}>`,
        DEFAULT_REPLY_TO: config.replyToAddress,
        DEFAULT_CONFIG_SET: config.configurationSetName,
      },
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'es2022',
      },
    });

    campaignsTable.grantReadWriteData(this.function);
    recipientsTable.grantReadData(this.function);
    contactsTable.grantReadData(this.function);
    listsTable.grantReadData(this.function);
    suppressionTable.grantReadData(this.function);
    subscriptionLedgerTable.grantReadData(this.function);

    this.api = new apigwv2.HttpApi(this, 'AdminApi', {
      apiName: `${config.tenantName}-admin-api`,
      defaultIntegration: new apigwv2int.HttpLambdaIntegration('AdminIntegration', this.function),
    });

    // TODO: add Lambda authorizer or API key auth before production use

    new cdk.CfnOutput(this, 'AdminApiEndpoint', { value: this.api.apiEndpoint });
    new cdk.CfnOutput(this, 'AdminApiKeyNote', { value: 'Create an API key in API Gateway and share it with the Claude app' });
  }
}
