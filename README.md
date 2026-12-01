# cdk-serverless-api

A secure serverless REST API on AWS, defined as code with the **AWS CDK in TypeScript** (L2 constructs).
Each signed-in user can create, list, read and delete their own notes, and only their own.

```
Client ──► Cognito (sign-in, JWT)
   │
   └──► API Gateway REST API ──► Lambda (Node.js, ARM64) ──► DynamoDB
        Cognito authorizer          least-privilege role        encrypted, PITR
        request validation          X-Ray tracing
        throttling, access logs     logs kept 30 days
```

| Endpoint | Description |
| --- | --- |
| `GET /notes` | List the caller's notes |
| `POST /notes` | Create a note: `{ "title": "…", "content": "…" }` |
| `GET /notes/{noteId}` | Read one note |
| `DELETE /notes/{noteId}` | Delete one note |

## What this project shows

**Infrastructure as Code with the CDK.** The whole stack lives in [`lib/notes-api-stack.ts`](lib/notes-api-stack.ts), built from L2 constructs (`TableV2`, `NodejsFunction`, `RestApi`, `UserPool`, `CognitoUserPoolsAuthorizer`). One parameter (`-c stage=dev|prod`) changes the behaviour per environment: production keeps its data (`RETAIN`, deletion protection), dev cleans up after itself.

**Cloud security best practices.**

- **Authentication on every business route** with a Cognito authorizer; strong password policy, optional TOTP MFA, no user-existence leaks.
- **Tenant isolation in the code**: the user id comes from the verified token (`claims.sub`), never from the request body or URL. A test checks that a body claiming another `userId` is ignored.
- **Least privilege**: a dedicated Lambda role with no managed policy, allowed only `GetItem`, `PutItem`, `DeleteItem` and `Query` on this table (no `Scan`, no table administration). Tests fail if a wildcard action appears.
- **Encryption at rest** (DynamoDB) and **point-in-time recovery**.
- **Input validation twice**: a JSON schema in API Gateway, and checks in the function.
- **No internal details in errors**: the caller gets a generic 500, operators get a structured log.
- **Throttling** (20 req/s, burst 40), **access logs**, **execution error logs**, **X-Ray tracing**, log retention of 30 days.
- **[cdk-nag](https://github.com/cdklabs/cdk-nag)** runs the AWS Solutions rule pack on every synth. The few rules that are not applied are acknowledged in code, each with its reason (for example, AWS WAF and Cognito paid plans are left out to keep the demo free).

**CI/CD and DevOps.**

- [`ci.yml`](.github/workflows/ci.yml): type check, tests and `cdk synth` on every push and pull request.
- [`deploy.yml`](.github/workflows/deploy.yml): manual deployment per stage, with `cdk diff` before `cdk deploy`. AWS credentials come from **GitHub OIDC** (short-lived, no access keys stored in GitHub), and each stage maps to a GitHub environment so production can require approval.

**Tests (21).**

- [`test/stack.test.ts`](test/stack.test.ts): CDK assertions on the generated CloudFormation (encryption, PITR, IAM actions, Cognito on every method, throttling, logs) plus the cdk-nag check.
- [`test/handler.test.ts`](test/handler.test.ts): the Lambda handler with a mocked DynamoDB client (`aws-sdk-client-mock`).

## Run it

```bash
npm ci
npm test              # 21 tests
npx cdk synth         # CloudFormation template + cdk-nag report in cdk.out/
```

Deploy to your own account (Paris region by default):

```bash
npx cdk bootstrap                      # once per account and region
npx cdk deploy -c stage=dev            # prints ApiUrl, UserPoolId, UserPoolClientId
npx cdk destroy -c stage=dev           # removes everything in dev
```

### GitHub OIDC role for `deploy.yml`

Create an IAM role trusted by GitHub for this repository only, for example:

```json
{
  "Effect": "Allow",
  "Principal": { "Federated": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com" },
  "Action": "sts:AssumeRoleWithWebIdentity",
  "Condition": {
    "StringEquals": { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
    "StringLike": { "token.actions.githubusercontent.com:sub": "repo:karimtn/cdk-serverless-api:environment:*" }
  }
}
```

Allow it to assume the CDK bootstrap roles (`cdk-*-deploy-role-*`, `cdk-*-file-publishing-role-*`, `cdk-*-lookup-role-*`), then save its ARN as the `AWS_DEPLOY_ROLE_ARN` secret.

## Project layout

```
bin/app.ts                  CDK app: stage, region, tags, cdk-nag
lib/notes-api-stack.ts      the stack (data, identity, compute, API)
src/handlers/notes.ts       Lambda handler (AWS SDK v3, DynamoDB Document Client)
test/                       Jest tests (infrastructure and handler)
.github/workflows/          CI and OIDC deployment
```

## Possible next steps

- AWS WAF in front of the API, and `Mfa.REQUIRED` for real users.
- Pagination on `GET /notes`, and an update route.
- CloudWatch alarms (5xx rate, Lambda errors, throttles) sent to SNS.

MIT licence. Author: [Med Karim Bchini](https://github.com/karimtn).
