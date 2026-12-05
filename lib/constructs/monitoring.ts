import * as cdk from 'aws-cdk-lib/core';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';

export interface MonitoringProps {
  dispatcherFunction: lambda.IFunction;
  adminFunction: lambda.IFunction;
  enhancementDlq?: sqs.IQueue;
  alertEmail?: string;
}

export class Monitoring extends Construct {
  public readonly alarmTopic: sns.ITopic;

  constructor(scope: Construct, id: string, props: MonitoringProps) {
    super(scope, id);

    this.alarmTopic = new sns.Topic(this, 'AlarmTopic', {
      displayName: 'Cloudswift Email Campaign Alarms',
    });

    if (props.alertEmail) {
      this.alarmTopic.addSubscription(new snsSubscriptions.EmailSubscription(props.alertEmail));
    }

    const alarmDefaults = {
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    };

    const dispatcherErrors = new cloudwatch.Alarm(this, 'DispatcherErrors', {
      metric: props.dispatcherFunction.metricErrors({ period: cdk.Duration.minutes(1) }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      ...alarmDefaults,
    });
    dispatcherErrors.addAlarmAction(new cloudwatchActions.SnsAction(this.alarmTopic));

    const adminErrors = new cloudwatch.Alarm(this, 'AdminErrors', {
      metric: props.adminFunction.metricErrors({ period: cdk.Duration.minutes(1) }),
      threshold: 5,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      ...alarmDefaults,
    });
    adminErrors.addAlarmAction(new cloudwatchActions.SnsAction(this.alarmTopic));

    if (props.enhancementDlq) {
      const dlqAlarm = new cloudwatch.Alarm(this, 'EnhancementDlqNotEmpty', {
        metric: props.enhancementDlq.metricApproximateNumberOfMessagesVisible({
          period: cdk.Duration.minutes(1),
        }),
        threshold: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        ...alarmDefaults,
      });
      dlqAlarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alarmTopic));
    }

    // SES account-level reputation alarms
    const bounceRate = new cloudwatch.Alarm(this, 'BounceRateHigh', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/SES',
        metricName: 'BounceRate',
        statistic: 'Average',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 0.05,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    bounceRate.addAlarmAction(new cloudwatchActions.SnsAction(this.alarmTopic));

    const complaintRate = new cloudwatch.Alarm(this, 'ComplaintRateHigh', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/SES',
        metricName: 'ComplaintRate',
        statistic: 'Average',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 0.001,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    complaintRate.addAlarmAction(new cloudwatchActions.SnsAction(this.alarmTopic));

    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: 'CloudswiftEmailCampaign',
      widgets: [
        [
          new cloudwatch.GraphWidget({
            title: 'Dispatcher invocations & errors',
            left: [
              props.dispatcherFunction.metricInvocations({ period: cdk.Duration.minutes(1) }),
              props.dispatcherFunction.metricErrors({ period: cdk.Duration.minutes(1) }),
            ],
          }),
          new cloudwatch.GraphWidget({
            title: 'Admin API invocations & errors',
            left: [
              props.adminFunction.metricInvocations({ period: cdk.Duration.minutes(1) }),
              props.adminFunction.metricErrors({ period: cdk.Duration.minutes(1) }),
            ],
          }),
        ],
        [
          props.enhancementDlq
            ? new cloudwatch.GraphWidget({
                title: 'Enhancement DLQ depth',
                left: [
                  props.enhancementDlq.metricApproximateNumberOfMessagesVisible({
                    period: cdk.Duration.minutes(1),
                  }),
                ],
              })
            : new cloudwatch.TextWidget({ markdown: 'No enhancement DLQ configured.', width: 6, height: 3 }),
          new cloudwatch.GraphWidget({
            title: 'SES bounce & complaint rate',
            left: [
              new cloudwatch.Metric({ namespace: 'AWS/SES', metricName: 'BounceRate', statistic: 'Average', period: cdk.Duration.minutes(5) }),
              new cloudwatch.Metric({ namespace: 'AWS/SES', metricName: 'ComplaintRate', statistic: 'Average', period: cdk.Duration.minutes(5) }),
            ],
          }),
        ],
      ],
    });
  }
}
