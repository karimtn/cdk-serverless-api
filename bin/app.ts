#!/usr/bin/env node
import { App, Tags, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { NotesApiStack } from '../lib/notes-api-stack';

const app = new App();
const stage: string = app.node.tryGetContext('stage') ?? 'dev';

new NotesApiStack(app, `NotesApi-${stage}`, {
  stage,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'eu-west-3',
  },
  description: `Secure serverless notes API (${stage})`,
});

Tags.of(app).add('project', 'cdk-serverless-api');
Tags.of(app).add('stage', stage);

// Security and best-practice checks on every synth (AWS Solutions rule pack).
Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
