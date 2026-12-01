import * as path from 'path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps, Validations } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface NotesApiStackProps extends StackProps {
  /** Deployment stage, e.g. "dev" or "prod". Production keeps data on stack deletion. */
  readonly stage: string;
}

/**
 * A secure serverless REST API for personal notes.
 *
 * Cognito (sign-in) -> API Gateway (REST, throttled, logged, validated)
 *   -> Lambda (Node.js, ARM64, X-Ray) -> DynamoDB (encrypted, point-in-time recovery)
 *
 * Each user only ever reads and writes their own notes: the Lambda takes the user id
 * from the verified Cognito token, never from the request.
 */
export class NotesApiStack extends Stack {
  constructor(scope: Construct, id: string, props: NotesApiStackProps) {
    super(scope, id, props);

    const isProd = props.stage === 'prod';

    // ---------- Data ----------
    const table = new dynamodb.TableV2(this, 'NotesTable', {
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'noteId', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      encryption: dynamodb.TableEncryptionV2.awsManagedKey(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: isProd,
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    // ---------- Identity ----------
    const userPool = new cognito.UserPool(this, 'UserPool', {
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { sms: false, otp: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    const userPoolClient = userPool.addClient('WebClient', {
      authFlows: { userSrp: true },
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
    });

    // ---------- Compute ----------
    // A dedicated role with only the CloudWatch Logs permissions the function needs,
    // instead of the broad AWSLambdaBasicExecutionRole managed policy.
    const logGroup = new logs.LogGroup(this, 'NotesFunctionLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, 'NotesFunctionRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Least-privilege role for the notes API function',
    });
    logGroup.grantWrite(role);

    const fn = new nodejs.NodejsFunction(this, 'NotesFunction', {
      entry: path.join(__dirname, '../src/handlers/notes.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(10),
      role,
      logGroup,
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        TABLE_NAME: table.tableName,
        NODE_OPTIONS: '--enable-source-maps',
      },
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'node22',
        // The AWS SDK v3 is provided by the Lambda runtime.
        externalModules: ['@aws-sdk/*'],
      },
    });

    // Least privilege: only the item-level actions the handler uses, on this table only.
    table.grant(fn, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:Query');

    // ---------- API ----------
    const accessLogs = new logs.LogGroup(this, 'ApiAccessLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const api = new apigw.RestApi(this, 'NotesApi', {
      restApiName: `notes-api-${props.stage}`,
      description: 'Notes API: each user reads and writes only their own notes',
      // Account-level role that lets API Gateway write execution logs to CloudWatch.
      cloudWatchRole: true,
      deployOptions: {
        stageName: props.stage,
        tracingEnabled: true,
        loggingLevel: apigw.MethodLoggingLevel.ERROR,
        dataTraceEnabled: false,
        throttlingRateLimit: 20,
        throttlingBurstLimit: 40,
        accessLogDestination: new apigw.LogGroupLogDestination(accessLogs),
        accessLogFormat: apigw.AccessLogFormat.jsonWithStandardFields(),
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigw.Cors.ALL_ORIGINS,
        allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
        allowHeaders: ['Authorization', 'Content-Type'],
      },
    });

    const authorizer = new apigw.CognitoUserPoolsAuthorizer(this, 'Authorizer', {
      cognitoUserPools: [userPool],
    });
    const integration = new apigw.LambdaIntegration(fn);
    const validator = api.addRequestValidator('RequestValidator', {
      validateRequestBody: true,
      validateRequestParameters: true,
    });
    const noteModel = api.addModel('NoteInput', {
      contentType: 'application/json',
      schema: {
        type: apigw.JsonSchemaType.OBJECT,
        required: ['title'],
        additionalProperties: false,
        properties: {
          title: { type: apigw.JsonSchemaType.STRING, minLength: 1, maxLength: 200 },
          content: { type: apigw.JsonSchemaType.STRING, maxLength: 10000 },
        },
      },
    });

    const secured: apigw.MethodOptions = {
      authorizer,
      authorizationType: apigw.AuthorizationType.COGNITO,
      requestValidator: validator,
    };

    const notes = api.root.addResource('notes');
    notes.addMethod('GET', integration, secured);
    notes.addMethod('POST', integration, {
      ...secured,
      requestModels: { 'application/json': noteModel },
    });
    const note = notes.addResource('{noteId}');
    note.addMethod('GET', integration, secured);
    note.addMethod('DELETE', integration, secured);

    // ---------- Acknowledged cdk-nag findings (each with a reason) ----------
    Validations.of(this).acknowledge(
      {
        id: 'AwsSolutions-APIG3',
        reason: 'Demo API: no AWS WAF web ACL to keep costs at zero. Throttling and Cognito auth are in place.',
      },
      {
        id: 'AwsSolutions-COG3',
        reason: 'Cognito advanced security is a paid feature; not needed for this demo.',
      },
      {
        id: 'AwsSolutions-COG8',
        reason: 'The Cognito Plus feature plan is paid; the Essentials plan is enough for this demo.',
      },
      {
        id: 'AwsSolutions-COG2',
        reason: 'MFA is optional (TOTP) so the demo stays easy to try; set Mfa.REQUIRED for real users.',
      },
      {
        id: 'AwsSolutions-APIG4',
        reason: 'CORS preflight (OPTIONS) methods must stay unauthenticated; every business method uses Cognito.',
      },
      {
        id: 'AwsSolutions-COG4',
        reason: 'CORS preflight (OPTIONS) methods cannot use a Cognito authorizer; every business method does.',
      },
    );
    Validations.of(api).acknowledge({
      id: 'AwsSolutions-IAM4',
      reason:
        'The API Gateway CloudWatch role uses the AWS-managed AmazonAPIGatewayPushToCloudWatchLogs policy, the standard setup for execution logs.',
    });
    Validations.of(role).acknowledge({
      id: 'AwsSolutions-IAM5',
      reason:
        'Log-stream ARNs are only known at runtime (log-group:*), and table.grant scopes actions to this table and its indexes.',
    });

    // ---------- Outputs ----------
    new CfnOutput(this, 'ApiUrl', { value: api.url });
    new CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new CfnOutput(this, 'TableName', { value: table.tableName });
  }
}
