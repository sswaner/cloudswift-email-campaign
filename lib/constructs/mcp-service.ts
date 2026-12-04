import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53targets from 'aws-cdk-lib/aws-route53-targets';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { EmailCampaignConfig } from '../config';

export interface McpServiceProps {
  config: EmailCampaignConfig;
  adminApiEndpoint: string;
  adminApiKeySecret: secretsmanager.ISecret;
  mcpDomain?: string;
}

export class McpService extends Construct {
  public readonly service: ecsPatterns.ApplicationLoadBalancedFargateService;
  public readonly loadBalancerDns: string;

  constructor(scope: Construct, id: string, props: McpServiceProps) {
    super(scope, id);
    const { config, adminApiEndpoint, adminApiKeySecret, mcpDomain } = props;

    const vpc = new ec2.Vpc(this, 'McpVpc', {
      maxAzs: 2,
      natGateways: 1,
    });

    const cluster = new ecs.Cluster(this, 'McpCluster', {
      vpc,
      clusterName: `${config.tenantName}-mcp-cluster`,
    });

    const mcpAuthToken = new secretsmanager.Secret(this, 'McpAuthToken', {
      description: 'Bearer token for remote MCP server authentication',
      generateSecretString: {
        excludePunctuation: true,
        includeSpace: false,
        passwordLength: 48,
      },
    });

    const image = ecs.ContainerImage.fromAsset('.', {
      file: 'Dockerfile.mcp',
    });

    this.service = new ecsPatterns.ApplicationLoadBalancedFargateService(this, 'McpService', {
      cluster,
      serviceName: `${config.tenantName}-mcp-service`,
      desiredCount: 1,
      taskImageOptions: {
        image,
        containerPort: 3000,
        environment: {
          LEXARA_ADMIN_API_ENDPOINT: adminApiEndpoint,
          PORT: '3000',
          // Set in the deploy environment. Not a value checked into the repo.
          // The container exits until this is the Cloudswift tenant the operator MCP may see.
          ...(process.env.CLOUDSWIFT_TENANT_ID
            ? { CLOUDSWIFT_TENANT_ID: process.env.CLOUDSWIFT_TENANT_ID }
            : {}),
        },
        secrets: {
          LEXARA_ADMIN_API_KEY: ecs.Secret.fromSecretsManager(adminApiKeySecret),
          MCP_AUTH_TOKEN: ecs.Secret.fromSecretsManager(mcpAuthToken),
        },
      },
      memoryLimitMiB: 512,
      cpu: 256,
      publicLoadBalancer: true,
      healthCheckGracePeriod: cdk.Duration.seconds(60),
      taskSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    });

    this.service.targetGroup.configureHealthCheck({
      path: '/health',
      port: '3000',
      healthyThresholdCount: 2,
      unhealthyThresholdCount: 3,
      interval: cdk.Duration.seconds(30),
    });

    this.loadBalancerDns = this.service.loadBalancer.loadBalancerDnsName;

    if (mcpDomain) {
      const certificate = new acm.Certificate(this, 'McpCertificate', {
        domainName: mcpDomain,
        validation: acm.CertificateValidation.fromDns(),
      });
      const httpsListener = this.service.loadBalancer.addListener('HttpsListener', {
        port: 443,
        certificates: [certificate],
      });
      httpsListener.addTargetGroups('HttpsTarget', {
        targetGroups: [this.service.targetGroup],
      });

      // Optional Route53 alias if zone exists in same AWS account
      try {
        const hostedZone = route53.HostedZone.fromLookup(this, 'McpZone', {
          domainName: mcpDomain.split('.').slice(-2).join('.'),
        });
        new route53.ARecord(this, 'McpAliasRecord', {
          zone: hostedZone,
          recordName: mcpDomain,
          target: route53.RecordTarget.fromAlias(new route53targets.LoadBalancerTarget(this.service.loadBalancer)),
        });
      } catch {
        // Domain not in Route53; user must add DNS record manually.
      }

      new cdk.CfnOutput(this, 'McpCertificateValidation', {
        value: `Add ACM validation CNAME records from AWS console for ${certificate.certificateArn}`,
      });
      new cdk.CfnOutput(this, 'McpUrl', { value: `https://${mcpDomain}/mcp` });
    } else {
      new cdk.CfnOutput(this, 'McpLoadBalancerDns', { value: this.loadBalancerDns });
      new cdk.CfnOutput(this, 'McpUrl', { value: `http://${this.loadBalancerDns}/mcp` });
    }

    new cdk.CfnOutput(this, 'McpAuthTokenSecretArn', { value: mcpAuthToken.secretArn });
  }
}
