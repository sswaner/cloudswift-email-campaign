import * as cdk from 'aws-cdk-lib/core';
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs';
import * as lambdaRuntime from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import { Construct } from 'constructs';
import { lexaraConfig } from './config';
import { DataLayer } from './constructs/data-layer';
import { SesFoundation } from './constructs/ses-foundation';
import { UnsubscribeService } from './constructs/unsubscribe-service';
import { Dispatcher } from './constructs/dispatcher';
import { ImportService } from './constructs/import-service';
import { EventPipeline } from './constructs/event-pipeline';
import { AdminService } from './constructs/admin-service';
import { McpService } from './constructs/mcp-service';
import { Monitoring } from './constructs/monitoring';

export class CloudswiftEmailCampaignStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const config = lexaraConfig;

    // Data layer: S3, DynamoDB, Glue/Athena
    const dataLayer = new DataLayer(this, 'DataLayer', {
      config,
      existingSendingIdentitiesTableName: `${config.tenantName}-sending-identities`,
    });

    // SES foundation: identity, config set, event destinations
    const sesFoundation = new SesFoundation(this, 'SesFoundation', {
      config,
      eventBucket: dataLayer.eventBucket,
    });

    // Unsubscribe service: API, mailto parsing, suppression ledger
    const unsubscribeService = new UnsubscribeService(this, 'UnsubscribeService', {
      config,
      eventBucket: dataLayer.eventBucket,
      listBucket: dataLayer.listBucket,
      inboundBucket: dataLayer.inboundBucket,
      contactsTable: dataLayer.contactsTable,
      recipientsTable: dataLayer.recipientsTable,
      suppressionTable: dataLayer.suppressionTable,
      subscriptionLedgerTable: dataLayer.subscriptionLedgerTable,
    });

    // Import service: CSV upload → contacts + recipients
    new ImportService(this, 'ImportService', {
      config,
      listBucket: dataLayer.listBucket,
      campaignsTable: dataLayer.campaignsTable,
      contactsTable: dataLayer.contactsTable,
      recipientsTable: dataLayer.recipientsTable,
      suppressionTable: dataLayer.suppressionTable,
      listsTable: dataLayer.listsTable,
      defaultCampaignId: 'michigan-bar-2026',
    });

    // Dispatcher: paced sending
    const dispatcher = new Dispatcher(this, 'Dispatcher', {
      config,
      recipientsTable: dataLayer.recipientsTable,
      unsubTokensTable: unsubscribeService.unsubTokensTable,
      contactsTable: dataLayer.contactsTable,
      campaignsTable: dataLayer.campaignsTable,
      usageTable: dataLayer.usageTable,
      tokenKeysSecretArn: unsubscribeService.tokenKeysSecret.secretArn,
      domainId: 'michigan-bar-2026', // TODO: make dynamic per campaign
    });

    // Event pipeline: SES events → SNS → Lambda → S3 event lake + status updates
    new EventPipeline(this, 'EventPipeline', {
      config,
      eventTopic: sesFoundation.eventTopic,
      eventBucket: dataLayer.eventBucket,
      recipientsTable: dataLayer.recipientsTable,
      suppressionTable: dataLayer.suppressionTable,
      subscriptionLedgerTable: dataLayer.subscriptionLedgerTable,
    });

    // Admin API for Claude / external management
    const adminService = new AdminService(this, 'AdminService', {
      config,
      campaignsTable: dataLayer.campaignsTable,
      recipientsTable: dataLayer.recipientsTable,
      contactsTable: dataLayer.contactsTable,
      listsTable: dataLayer.listsTable,
      suppressionTable: dataLayer.suppressionTable,
      subscriptionLedgerTable: dataLayer.subscriptionLedgerTable,
      sendingIdentitiesTable: dataLayer.sendingIdentitiesTable,
      emailIdentity: sesFoundation.emailIdentity,
      trackingIdentity: sesFoundation.trackingIdentity,
      contactEnhancementQueue: dataLayer.contactEnhancementQueue,
      linkClicksTableName: 'cloudswift-link-clicks',
    });

    // Contact enhancement worker: SQS → Lambda → DynamoDB
    const enhancementWorker = new lambda.NodejsFunction(this, 'EnhancementWorker', {
      entry: 'lambda/enhancement-worker/index.ts',
      handler: 'handler',
      runtime: lambdaRuntime.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(1),
      memorySize: 256,
      reservedConcurrentExecutions: 10,
      environment: {
        CONTACTS_TABLE: dataLayer.contactsTable.tableName,
      },
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'es2022',
      },
    });
    enhancementWorker.addEventSource(
      new lambdaEventSources.SqsEventSource(dataLayer.contactEnhancementQueue, {
        batchSize: 10,
        maxBatchingWindow: cdk.Duration.seconds(5),
        reportBatchItemFailures: true,
      }),
    );
    dataLayer.contactsTable.grantReadWriteData(enhancementWorker);
    dataLayer.contactEnhancementQueue.grantConsumeMessages(enhancementWorker);

    // CloudWatch alarms for operational health
    new Monitoring(this, 'Monitoring', {
      dispatcherFunction: dispatcher.function,
      adminFunction: adminService.function,
      enhancementDlq: dataLayer.contactEnhancementQueue.deadLetterQueue?.queue,
      alertEmail: config.alertEmail,
    });

    // Remote MCP server for Claude Custom Connectors
    new McpService(this, 'McpService', {
      config,
      adminApiEndpoint: adminService.api.apiEndpoint,
      adminApiKeySecret: adminService.apiKeySecret,
      mcpDomain: config.mcpDomain,
    });

    // Tags
    cdk.Tags.of(this).add('Project', 'cloudswift-email-campaign');
    cdk.Tags.of(this).add('Tenant', config.tenantName);
  }
}
