import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { EmailCampaignConfig } from '../config';

export interface EventPipelineProps {
  config: EmailCampaignConfig;
  eventTopic: sns.ITopic;
  eventBucket: s3.IBucket;
  recipientsTable: dynamodb.ITable;
  suppressionTable: dynamodb.ITable;
  subscriptionLedgerTable: dynamodb.ITable;
}

export class EventPipeline extends Construct {
  constructor(scope: Construct, id: string, props: EventPipelineProps) {
    super(scope, id);
    const { config, eventTopic, eventBucket, recipientsTable, suppressionTable, subscriptionLedgerTable } = props;

    // Lambda: process SES events from SNS, update recipient status, write event lake
    const eventProcessor = new lambda.NodejsFunction(this, 'EventProcessorFunction', {
      entry: 'lambda/events/index.ts',
      handler: 'handler',
      runtime: cdk.aws_lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
      environment: {
        SUPPRESSION_TABLE: suppressionTable.tableName,
        RECIPIENTS_TABLE: recipientsTable.tableName,
        SUBSCRIPTION_LEDGER_TABLE: subscriptionLedgerTable.tableName,
        EVENT_BUCKET: eventBucket.bucketName,
        TENANT_NAME: config.tenantName,
      },
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'es2022',
      },
    });

    suppressionTable.grantWriteData(eventProcessor);
    recipientsTable.grantReadWriteData(eventProcessor);
    subscriptionLedgerTable.grantWriteData(eventProcessor);
    eventBucket.grantWrite(eventProcessor);

    eventTopic.addSubscription(new snsSubscriptions.LambdaSubscription(eventProcessor));
  }
}
