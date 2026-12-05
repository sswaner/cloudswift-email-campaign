import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import { Construct } from 'constructs';
import { EmailCampaignConfig } from '../config';

export interface ImportServiceProps {
  config: EmailCampaignConfig;
  listBucket: s3.IBucket;
  contactsTable: dynamodb.ITable;
  recipientsTable: dynamodb.ITable;
  suppressionTable: dynamodb.ITable;
  listsTable: dynamodb.ITable;
  campaignsTable: dynamodb.ITable;
  defaultCampaignId?: string;
}

export class ImportService extends Construct {
  public readonly function: lambda.NodejsFunction;

  constructor(scope: Construct, id: string, props: ImportServiceProps) {
    super(scope, id);
    const { config, listBucket, contactsTable, recipientsTable, suppressionTable, listsTable, campaignsTable, defaultCampaignId } = props;

    this.function = new lambda.NodejsFunction(this, 'ImportFunction', {
      entry: 'lambda/import/index.ts',
      handler: 'handler',
      runtime: cdk.aws_lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(15),
      memorySize: 1024,
      environment: {
        CONTACTS_TABLE: contactsTable.tableName,
        RECIPIENTS_TABLE: recipientsTable.tableName,
        SUPPRESSION_TABLE: suppressionTable.tableName,
        LISTS_TABLE: listsTable.tableName,
        CAMPAIGNS_TABLE: campaignsTable.tableName,
        DEFAULT_CAMPAIGN_ID: defaultCampaignId || 'michigan-bar-2026',
      },
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'es2022',
      },
    });

    contactsTable.grantReadWriteData(this.function);
    recipientsTable.grantReadWriteData(this.function);
    suppressionTable.grantReadData(this.function);
    listsTable.grantWriteData(this.function);
    campaignsTable.grantReadData(this.function);
    listBucket.grantRead(this.function);

    listBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(this.function),
      { prefix: 'tenants/' },
    );
  }
}
