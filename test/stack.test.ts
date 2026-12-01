import { App, Validations } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { NotesApiStack } from '../lib/notes-api-stack';

const build = (stage = 'dev') => {
  const app = new App();
  const stack = new NotesApiStack(app, `Test-${stage}`, { stage });
  return { app, stack, template: Template.fromStack(stack) };
};

describe('NotesApiStack', () => {
  const { template } = build();

  test('table is encrypted, on demand, with point-in-time recovery', () => {
    template.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      BillingMode: 'PAY_PER_REQUEST',
      SSESpecification: { SSEEnabled: true },
      Replicas: [Match.objectLike({ PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } })],
    });
  });

  test('production keeps its data when the stack is deleted', () => {
    const prod = build('prod').template;
    prod.hasResource('AWS::DynamoDB::GlobalTable', { DeletionPolicy: 'Retain' });
    prod.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      Replicas: [Match.objectLike({ DeletionProtectionEnabled: true })],
    });
  });

  test('function runs on ARM64 with X-Ray tracing and knows its table', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Architectures: ['arm64'],
      TracingConfig: { Mode: 'Active' },
      Environment: { Variables: Match.objectLike({ TABLE_NAME: Match.anyValue() }) },
    });
  });

  test('function role has no managed policies and no wildcard actions', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: [Match.objectLike({ Principal: { Service: 'lambda.amazonaws.com' } })],
      }),
      ManagedPolicyArns: Match.absent(),
    });
    const policies = template.findResources('AWS::IAM::Policy');
    for (const policy of Object.values(policies)) {
      for (const statement of policy.Properties.PolicyDocument.Statement) {
        const actions: string[] = [].concat(statement.Action);
        expect(actions.some((a) => a === '*' || a.endsWith(':*'))).toBe(false);
      }
    }
  });

  test('function can only get, put, delete and query (no scan, no table admin)', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    const actions = Object.values(policies)
      .flatMap((p) => p.Properties.PolicyDocument.Statement)
      .flatMap((s: { Action: string | string[] }) => [].concat(s.Action as never))
      .filter((a: string) => a.startsWith('dynamodb:'));
    expect(actions.sort()).toEqual(
      ['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'].sort(),
    );
  });

  test('every business method requires a Cognito token', () => {
    const methods = template.findResources('AWS::ApiGateway::Method');
    const business = Object.values(methods).filter((m) => m.Properties.HttpMethod !== 'OPTIONS');
    expect(business).toHaveLength(4);
    for (const m of business) {
      expect(m.Properties.AuthorizationType).toBe('COGNITO_USER_POOLS');
    }
  });

  test('API stage is throttled, traced and access-logged', () => {
    template.hasResourceProperties('AWS::ApiGateway::Stage', {
      TracingEnabled: true,
      AccessLogSetting: Match.objectLike({ DestinationArn: Match.anyValue() }),
      MethodSettings: Match.arrayWith([
        Match.objectLike({ ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 }),
      ]),
    });
  });

  test('log groups expire after a month', () => {
    template.allResourcesProperties('AWS::Logs::LogGroup', { RetentionInDays: 30 });
  });

  test('user pool enforces a strong password policy', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      Policies: {
        PasswordPolicy: Match.objectLike({
          MinimumLength: 12,
          RequireLowercase: true,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
        }),
      },
    });
  });

  test('passes the cdk-nag AWS Solutions checks (findings acknowledged with reasons only)', () => {
    const app = new App();
    new NotesApiStack(app, 'NagCheck', { stage: 'dev' });
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
    expect(() => app.synth()).not.toThrow();
  });
});
