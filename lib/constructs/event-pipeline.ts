import * as cdk from 'aws-cdk-lib';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';
import { EmailCampaignConfig } from '../config';

export interface EventPipelineProps {
  config: EmailCampaignConfig;
  deliveryStream: firehose.CfnDeliveryStream;
  recipientsTable: dynamodb.ITable;
  suppressionTable: dynamodb.ITable;
  subscriptionLedgerTable: dynamodb.ITable;
}

export class EventPipeline extends Construct {
  constructor(scope: Construct, id: string, props: EventPipelineProps) {
    super(scope, id);
    const { config, deliveryStream, recipientsTable, suppressionTable, subscriptionLedgerTable } = props;

    // EventBridge rule: all SES events → Firehose
    new events.Rule(this, 'SesEventsToFirehoseRule', {
      ruleName: `${config.tenantName}-ses-events-to-firehose`,
      description: 'Route SES send/bounce/complaint/delivery events to Firehose',
      eventPattern: {
        source: ['aws.ses'],
        detailType: ['SES Email Event'],
      },
      targets: [new targets.KinesisFirehoseStream(deliveryStream)],
    });

    // Lambda: auto-suppress on bounce/complaint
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

    // EventBridge rule: bounces and complaints → Lambda
    new events.Rule(this, 'BounceComplaintRule', {
      ruleName: `${config.tenantName}-bounce-complaint-suppression`,
      description: 'Auto-suppress recipients on bounce or complaint',
      eventPattern: {
        source: ['aws.ses'],
        detailType: ['SES Email Event'],
        detail: {
          eventType: ['Bounce', 'Complaint'],
        },
      },
      targets: [new targets.LambdaFunction(eventProcessor)],
    });
  }
}
