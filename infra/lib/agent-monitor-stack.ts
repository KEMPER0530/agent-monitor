import * as path from "path";
import * as cdk from "aws-cdk-lib";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as s3n from "aws-cdk-lib/aws-s3-notifications";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";

export class AgentMonitorStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // LocalStackでは削除しやすさを優先し、AWS本番ではデータ保持を優先します。
    const isLocalStack = this.node.tryGetContext("localstack") === "true";
    const configValue = (contextName: string, envName: string, fallback?: string): string | undefined => {
      const contextValue = this.node.tryGetContext(contextName);
      const value = contextValue ?? process.env[envName] ?? fallback;
      return typeof value === "string" && value.trim() !== "" ? value : undefined;
    };
    const requiredConfigValue = (contextName: string, envName: string, fallback?: string): string => {
      const value = configValue(contextName, envName, fallback);
      if (!value) {
        throw new Error(`${contextName} is required. Pass -c ${contextName}=... or set ${envName}.`);
      }
      return value;
    };
    const zoneName = requiredConfigValue("zoneName", "AGENT_MONITOR_ZONE_NAME", isLocalStack ? "example.local" : undefined);
    const dashboardDomain = requiredConfigValue(
      "dashboardDomain",
      "AGENT_MONITOR_DASHBOARD_DOMAIN",
      isLocalStack ? "agent-monitor.example.local" : undefined,
    );
    const userPoolId = requiredConfigValue(
      "userPoolId",
      "AGENT_MONITOR_COGNITO_USER_POOL_ID",
      isLocalStack ? "local_user_pool" : undefined,
    );
    const codexEventsTableName = configValue("codexEventsTableName", "AGENT_MONITOR_CODEX_EVENTS_TABLE_NAME");
    const claudeEventsTableName = configValue("claudeEventsTableName", "AGENT_MONITOR_CLAUDE_EVENTS_TABLE_NAME");
    const ingestFunctionName = configValue("ingestFunctionName", "AGENT_MONITOR_INGEST_FUNCTION_NAME");
    const ingestApiKeyName = configValue("ingestApiKeyName", "AGENT_MONITOR_INGEST_API_KEY_NAME");
    const ingestUsagePlanName = configValue("ingestUsagePlanName", "AGENT_MONITOR_INGEST_USAGE_PLAN_NAME");
    const cacheUpdateFunctionName = configValue(
      "cacheUpdateFunctionName",
      "AGENT_MONITOR_CACHE_UPDATE_FUNCTION_NAME",
      isLocalStack ? undefined : "cloudfront_cache_update",
    );

    // CodexとClaudeのイベントは別テーブルに分け、誤混在を防ぎます。
    const codexTable = new dynamodb.Table(this, "CodexEventsTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      ...(codexEventsTableName ? { tableName: codexEventsTableName } : {}),
      removalPolicy: isLocalStack ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });
    const claudeTable = new dynamodb.Table(this, "ClaudeEventsTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      ...(claudeEventsTableName ? { tableName: claudeEventsTableName } : {}),
      removalPolicy: isLocalStack ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });

    // Lambdaはイベント登録とスナップショット取得の両方を担当する薄いAPI層です。
    // CloudFrontで取得したIPヘッダーの出所を検証する共有値はAWS側で生成します。
    const originSecret = new secretsmanager.Secret(this, "ApiOriginSecret");
    const ingest = new lambda.Function(this, "IngestFunction", {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "app.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda/ingest")),
      timeout: Duration.seconds(10),
      ...(ingestFunctionName ? { functionName: ingestFunctionName } : {}),
      environment: {
        CLOUDFRONT_ORIGIN_SECRET: originSecret.secretValue.unsafeUnwrap(),
        CODEX_EVENTS_TABLE_NAME: codexTable.tableName,
        CLAUDE_EVENTS_TABLE_NAME: claudeTable.tableName,
        CODEX_MONITOR_ENABLED: "true",
        CLAUDE_MONITOR_ENABLED: "true",
        DEFAULT_AGENT: "codex",
        // 実行中タスクを強制終了扱いにするまでの無更新時間（分）。0で無効です。
        RUNNING_TIMEOUT_MINUTES: configValue("runningTimeoutMinutes", "AGENT_MONITOR_RUNNING_TIMEOUT_MINUTES", "120")!,
        LOCALSTACK_ENDPOINT: isLocalStack ? "http://host.docker.internal:4566" : "",
      },
    });
    codexTable.grantReadWriteData(ingest);
    claudeTable.grantReadWriteData(ingest);

    // 既存User Poolを使い、ダッシュボードとAPIの認証境界にします。
    const userPool = cognito.UserPool.fromUserPoolId(this, "DashboardUserPool", userPoolId);
    const userPoolClient = new cognito.CfnUserPoolClient(this, "DashboardUserPoolClient", {
      userPoolId,
      clientName: "agent-monitor-dashboard",
      generateSecret: false,
      explicitAuthFlows: ["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
      supportedIdentityProviders: ["COGNITO"],
      preventUserExistenceErrors: "ENABLED",
    });
    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(this, "DashboardApiAuthorizer", {
      cognitoUserPools: [userPool],
    });

    // API Gatewayは参照系をCognito、登録系をAPI Keyで保護してLambdaへプロキシします。
    const api = new apigateway.RestApi(this, "AgentMonitorApi", {
      deployOptions: { stageName: "v1" },
      defaultCorsPreflightOptions: {
        allowOrigins: [`https://${dashboardDomain}`],
        allowMethods: apigateway.Cors.ALL_METHODS,
        allowHeaders: ["Content-Type", "Authorization", "x-api-key", "X-Api-Key", "X-Amz-Date", "X-Amz-Security-Token"],
      },
    });
    const apiResource = api.root.addResource("api");
    const events = apiResource.addResource("events");
    const postEventMethod = events.addMethod("POST", new apigateway.LambdaIntegration(ingest), {
      apiKeyRequired: true,
    });
    const snapshot = apiResource.addResource("snapshot");
    // 履歴削除は登録用APIキーでは許可せず、画面ログインの認証を必須にします。
    events.addMethod("DELETE", new apigateway.LambdaIntegration(ingest), {
      authorizationType: apigateway.AuthorizationType.COGNITO,
      authorizer,
    });
    snapshot.addMethod("GET", new apigateway.LambdaIntegration(ingest), {
      authorizationType: apigateway.AuthorizationType.COGNITO,
      authorizer,
    });

    // エージェントからの自動送信は会社PCでも使えるように、CognitoではなくAPI Keyで保護します。
    const ingestApiKey = api.addApiKey("IngestApiKey", {
      ...(ingestApiKeyName ? { apiKeyName: ingestApiKeyName } : {}),
    });
    const ingestUsagePlan = api.addUsagePlan("IngestUsagePlan", {
      ...(ingestUsagePlanName ? { name: ingestUsagePlanName } : {}),
      throttle: {
        rateLimit: 5,
        burstLimit: 10,
      },
    });
    ingestUsagePlan.addApiKey(ingestApiKey);
    ingestUsagePlan.addApiStage({
      stage: api.deploymentStage,
      throttle: [
        {
          method: postEventMethod,
          throttle: {
            rateLimit: 5,
            burstLimit: 10,
          },
        },
      ],
    });

    // ダッシュボードはS3に置き、公開はCloudFront経由に限定します。
    const siteBucket = new s3.Bucket(this, "DashboardBucket", {
      bucketName: isLocalStack ? undefined : dashboardDomain,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: !isLocalStack,
      removalPolicy: isLocalStack ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      autoDeleteObjects: isLocalStack,
    });

    // 無料の料金プランはOAI非対応のため、OACでS3へ接続します（バケットポリシーは自動付与）。
    // LocalStackはOAC未対応の場合があるため、従来の接続のままにします。
    const siteOrigin = isLocalStack
      ? new origins.S3Origin(siteBucket)
      : origins.S3BucketOrigin.withOriginAccessControl(siteBucket);

    // CloudFrontの独自ドメインにはus-east-1のACM証明書が必要です。
    const hostedZone = isLocalStack ? undefined : route53.HostedZone.fromLookup(this, "HostedZone", { domainName: zoneName });
    const certificate = hostedZone
      ? new acm.DnsValidatedCertificate(this, "DashboardCertificate", {
          domainName: dashboardDomain,
          hostedZone,
          region: "us-east-1",
        })
      : undefined;

    // CloudFrontは静的UIとAPIを同一オリジン風に見せる入口です。
    const viewerIp = new cloudfront.Function(this, "ViewerIpFunction", {
      code: cloudfront.FunctionCode.fromInline(`function handler(event) {
        var request = event.request;
        request.headers['x-agent-source-ip'] = { value: event.viewer.ip };
        return request;
      }`),
    });
    const distribution = new cloudfront.Distribution(this, "DashboardDistribution", {
      ...(certificate
        ? {
            domainNames: [dashboardDomain],
            certificate,
          }
        : {}),
      // CloudFront無料プランに紐づくWAFです。外すとデプロイに失敗します。
      ...(isLocalStack
        ? {}
        : {
            webAclId: `arn:aws:wafv2:us-east-1:${cdk.Aws.ACCOUNT_ID}:global/webacl/s3-agent-monitor-free-acl/32ed2bb5-c4e1-4e40-aafe-804863beead7`,
          }),
      defaultBehavior: {
        origin: siteOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
      additionalBehaviors: {
        "/api/*": {
          origin: new origins.RestApiOrigin(api, {
            customHeaders: { "x-agent-origin-secret": originSecret.secretValue.unsafeUnwrap() },
          }),
          functionAssociations: [{ function: viewerIp, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
      },
      defaultRootObject: "index.html",
    });

    // S3のオブジェクト更新を契機に、該当パスのCloudFrontキャッシュを削除します。
    const cacheUpdate = new lambda.Function(this, "CloudFrontCacheUpdateFunction", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "index.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda/cloudfront-cache-update")),
      timeout: Duration.seconds(30),
      ...(cacheUpdateFunctionName ? { functionName: cacheUpdateFunctionName } : {}),
      environment: {
        DIST_ID: distribution.distributionId,
      },
    });
    cacheUpdate.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["cloudfront:CreateInvalidation"],
        resources: ["*"],
      }),
    );
    siteBucket.addEventNotification(s3.EventType.OBJECT_CREATED, new s3n.LambdaDestination(cacheUpdate));

    if (hostedZone) {
      // 指定された公開ドメインをCloudFrontへ向けます。
      const recordName = dashboardDomain.replace(`.${zoneName}`, "");
      new route53.ARecord(this, "DashboardAliasRecord", {
        zone: hostedZone,
        recordName,
        target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution)),
      });
      new route53.AaaaRecord(this, "DashboardAliasIpv6Record", {
        zone: hostedZone,
        recordName,
        target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution)),
      });
    }

    // web/配下をそのままS3へ同期し、配信キャッシュも更新します。
    new s3deploy.BucketDeployment(this, "DeployDashboard", {
      destinationBucket: siteBucket,
      sources: [
        s3deploy.Source.asset(path.join(__dirname, "../../web")),
        s3deploy.Source.data(
          "auth-config.js",
          [
            "window.AGENT_MONITOR_AUTH = {",
            `  region: "${this.region}",`,
            `  clientId: "${userPoolClient.ref}",`,
            "};",
          ].join("\n"),
        ),
      ],
      distribution,
      distributionPaths: ["/*"],
    });

    new cdk.CfnOutput(this, "DashboardUrl", {
      value: certificate ? `https://${dashboardDomain}` : `https://${distribution.distributionDomainName}`,
    });
    new cdk.CfnOutput(this, "ApiUrl", {
      value: api.url,
    });
    new cdk.CfnOutput(this, "DashboardBucketName", {
      value: siteBucket.bucketName,
    });
    new cdk.CfnOutput(this, "IngestFunctionName", {
      value: ingest.functionName,
    });
    new cdk.CfnOutput(this, "DistributionId", {
      value: distribution.distributionId,
    });
    new cdk.CfnOutput(this, "CloudFrontCacheUpdateFunctionName", {
      value: cacheUpdate.functionName,
    });
    new cdk.CfnOutput(this, "CognitoClientId", {
      value: userPoolClient.ref,
    });
    new cdk.CfnOutput(this, "IngestApiKeyId", {
      value: ingestApiKey.keyId,
    });
  }
}
