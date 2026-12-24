import { readFileSync } from 'node:fs';
import { matchesGlob, resolve } from 'node:path';
import { assert, test } from 'vitest';
import {
  FDP_BOOTSTRAP_QUALIFIER,
  FDP_MIGRATION_RUNNER_BOUNDARY_NAME,
  FDP_SERVICE_BOUNDARY_NAME,
  deploymentRoleName,
} from '../src/deployment.js';

const root = resolve(import.meta.dirname, '..');

test('only the test APP verifier and Device API can read pinned versions under the OTA upload prefix', () => {
  const policy = JSON.parse(readFileSync(resolve(root, 'iam/FDP-ServiceBoundary.json'), 'utf8'));
  const grants = policy.Statement.filter(
    (s: { Effect: string; Action: string | string[] }) =>
      s.Effect === 'Allow' &&
      [s.Action].flat().some((action) => matchesGlob('s3:getobjectversion', action.toLowerCase())),
  );
  const expected = [
    ['AllowTestAppVerifierReadUploadedApkVersion', 'fdp-test-app-verifier-role'],
    ['AllowTestDeviceApiReadUploadedApkVersion', 'fdp-test-device-api-role'],
  ].map(([Sid, role]) => ({
    Sid,
    Effect: 'Allow',
    Action: ['s3:GetObjectVersion'],
    Resource: ['arn:aws:s3:::fdp-test-ota-065986019555/firmware-packages/*/APP/uploads/*'],
    Condition: { ArnEquals: { 'aws:PrincipalArn': `arn:aws:iam::065986019555:role/${role}` } },
  }));
  assert.sameDeepMembers(grants, expected);
});

test('the independent test IoT stack enables INFO only for the OTA client and reuses the existing log group', () => {
  const { Resources, Parameters } = JSON.parse(
    readFileSync(resolve(root, 'ota/fdp-test-ota-iot-logging.template.json'), 'utf8'),
  );
  assert.deepEqual(Object.keys(Parameters), ['OtaLogClientId']);
  const input = Parameters.OtaLogClientId;
  assert.equal(input.Type, 'String');
  assert.equal(input.NoEcho, true);
  assert.notProperty(input, 'Default');
  assert.include(input.Description, '/fdp/test/ota/log-client-id');
  const pattern = new RegExp(input.AllowedPattern);
  const sample = ['a'.repeat(8), 'aaaa', '4aaa', '8aaa', 'a'.repeat(12)].join('-');
  assert.match(sample, pattern);
  for (const invalid of ['', '*', 'device-test', ' ' + sample, sample + ',' + sample])
    assert.notMatch(invalid, pattern);
  const retention = JSON.parse(readFileSync(resolve(root, 'ota/fdp-test-ota-iot-retention.json'), 'utf8'));
  assert.deepEqual(retention, { logGroupName: 'AWSIotLogsV2', retentionInDays: 7 });
  assert.sameMembers(Object.keys(Resources), ['DeliveryLogRole', 'IoTLogging', 'CanaryClientLogging']);
  assert.deepEqual(Resources.IoTLogging, {
    Type: 'AWS::IoT::Logging',
    Properties: {
      AccountId: { Ref: 'AWS::AccountId' },
      DefaultLogLevel: 'DISABLED',
      RoleArn: { 'Fn::GetAtt': ['DeliveryLogRole', 'Arn'] },
    },
  });
  assert.deepEqual(Resources.CanaryClientLogging, {
    Type: 'AWS::IoT::ResourceSpecificLogging',
    DependsOn: 'IoTLogging',
    Properties: { TargetType: 'CLIENT_ID', TargetName: { Ref: 'OtaLogClientId' }, LogLevel: 'INFO' },
  });

  const role = Resources.DeliveryLogRole;
  assert.equal(role.Type, 'AWS::IAM::Role');
  assert.equal(role.Properties.RoleName, 'fdp-test-iot-ota-logging');
  assert.equal(role.Properties.PermissionsBoundary, `arn:aws:iam::065986019555:policy/${FDP_SERVICE_BOUNDARY_NAME}`);
  assert.deepEqual(role.Properties.AssumeRolePolicyDocument.Statement, [
    {
      Effect: 'Allow',
      Principal: { Service: 'iot.amazonaws.com' },
      Action: 'sts:AssumeRole',
      Condition: { StringEquals: { 'aws:SourceAccount': '065986019555' } },
    },
  ]);
  assert.isUndefined(role.Properties.ManagedPolicyArns);
  const group = `arn:aws:logs:ap-southeast-1:065986019555:log-group:${retention.logGroupName}`;
  assert.lengthOf(role.Properties.Policies, 1);
  const [policy] = role.Properties.Policies;
  assert.equal(policy.PolicyName, 'IoTDeliveryLogsOnly');
  assert.sameDeepMembers(policy.PolicyDocument.Statement, [
    {
      Effect: 'Allow',
      Action: ['logs:CreateLogGroup', 'logs:PutMetricFilter', 'logs:PutRetentionPolicy'],
      Resource: group,
    },
    { Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: `${group}:log-stream:*` },
  ]);
});

test('live-image deployment grants and boundaries permit only the two test tables', () => {
  const tables = [
    'arn:aws:dynamodb:ap-southeast-1:065986019555:table/fdp-test-live-image-control',
    'arn:aws:dynamodb:ap-southeast-1:065986019555:table/fdp-test-live-image-payload',
  ];
  // Includes the provider's read handler, which runs even when optional features are absent.
  const managementActions = [
    'CreateTable',
    'DeleteTable',
    'DescribeTable',
    'UpdateTable',
    'DescribeContinuousBackups',
    'UpdateContinuousBackups',
    'DescribeContributorInsights',
    'DescribeKinesisStreamingDestination',
    'DescribeTimeToLive',
    'UpdateTimeToLive',
    'GetResourcePolicy',
    'ListTagsOfResource',
    'TagResource',
    'UntagResource',
  ].map((action) => `dynamodb:${action}`);
  for (const name of ['FDP-CloudFormationExecutionPolicy', 'FDP-DeploymentBoundary', 'FDP-ServiceBoundary']) {
    const policy = JSON.parse(readFileSync(resolve(root, `iam/${name}.json`), 'utf8'));
    const statements = policy.Statement.filter(
      (statement: { Effect: string; Action: string | string[] }) =>
        statement.Effect === 'Allow' &&
        [statement.Action].flat().some((action) => action === '*' || action.startsWith('dynamodb:')),
    );
    assert.lengthOf(statements, 1, `${name} must have a scoped DynamoDB allow`);
    assert.sameMembers(statements[0].Resource, tables);
    assert.sameMembers(
      statements[0].Action,
      name === 'FDP-ServiceBoundary' ? ['dynamodb:GetItem', 'dynamodb:PutItem'] : managementActions,
    );
  }
});

test('deployment naming matches the account-specific bootstrap contract', () => {
  assert.equal(FDP_BOOTSTRAP_QUALIFIER, 'fdptest01');
  assert.equal(FDP_SERVICE_BOUNDARY_NAME, 'FDP-ServiceBoundary');
  assert.equal(FDP_MIGRATION_RUNNER_BOUNDARY_NAME, 'FDP-MigrationRunnerBoundary');
  assert.equal(deploymentRoleName('test', 'cdk-deploy-role'), 'fdp-test-cdk-deploy-role');
  const template = readFileSync(resolve(root, 'bootstrap/fdp-test-bootstrap-template.yaml'), 'utf8');
  for (const expected of [
    'Default: fdptest01',
    'Default: FDP-DeploymentBoundary',
    'fdp-test-cdk-deploy-role',
    'fdp-test-cloudformation-execution-role',
    'fdp-test-cdk-file-publishing-role',
    'fdp-test-cdk-image-publishing-role',
    'fdp-test-cdk-lookup-role',
    'FDP-CloudFormationExecutionPolicy',
  ])
    assert.include(template, expected);
  assert.notInclude(template, 'policy/AdministratorAccess');
  assert.equal(template.match(/^ {6}PermissionsBoundary:$/gmu)?.length, 5);
});

test('reviewed IAM documents parse and keep migration execution out of standing access', () => {
  for (const name of [
    'FDP-ServiceBoundary.json',
    'FDP-MigrationRunnerBoundary.json',
    'FDP-DeploymentBoundary.json',
    'FDP-CloudFormationExecutionPolicy.json',
    'FDP-InfraSetup-bootstrap-additions.json',
    'FDP-AppDeploy-additions.json',
    'FDP-MigrationOperator-one-shot.json',
  ])
    JSON.parse(readFileSync(resolve(root, `iam/${name}`), 'utf8'));
  const appDeploy = JSON.parse(readFileSync(resolve(root, 'iam/FDP-AppDeploy-additions.json'), 'utf8'));
  assert.isFalse(
    appDeploy.Statement.some((statement: { Action: string | string[] }) =>
      (Array.isArray(statement.Action) ? statement.Action : [statement.Action]).includes('codebuild:StartBuild'),
    ),
  );
  const sourceObjects = appDeploy.Statement.find(
    (statement: { Sid: string }) => statement.Sid === 'OneShotSourceObjectVersions',
  ).Resource;
  assert.sameMembers(sourceObjects, [
    'arn:aws:s3:::fdp-test-migration-source-065986019555-ap-southeast-1/migration/source.zip',
    'arn:aws:s3:::fdp-test-migration-source-065986019555-ap-southeast-1/bootstrap/source.zip',
  ]);
  const observedProjects = appDeploy.Statement.find(
    (statement: { Sid: string }) => statement.Sid === 'ObserveOneShotRunners',
  ).Resource;
  assert.include(
    observedProjects,
    'arn:aws:codebuild:ap-southeast-1:065986019555:project/fdp-test-admin-bootstrap-runner',
  );
  const oneShot = JSON.parse(readFileSync(resolve(root, 'iam/FDP-MigrationOperator-one-shot.json'), 'utf8'));
  assert.isTrue(oneShot.Statement.some((statement: { Sid: string }) => statement.Sid === 'StartApprovedMigration'));
  assert.isTrue(
    oneShot.Statement.some((statement: { Sid: string }) => statement.Sid === 'DenyMigrationBuildspecOverride'),
  );
  assert.isTrue(
    oneShot.Statement.some((statement: { Sid: string }) => statement.Sid === 'DenyUnexpectedMigrationVariables'),
  );
  const migrationBoundary = JSON.parse(readFileSync(resolve(root, 'iam/FDP-MigrationRunnerBoundary.json'), 'utf8'));
  const migrationActions = migrationBoundary.Statement.find(
    (statement: { Sid: string }) => statement.Sid === 'AllowMigrationRunner',
  ).Action;
  for (const action of [
    'codebuild:StartBuild',
    'cognito-idp:ListUsers',
    'cognito-idp:GetGroup',
    'cognito-idp:AdminCreateUser',
    'cognito-idp:AdminAddUserToGroup',
    'cognito-idp:AdminDeleteUser',
    'kms:Decrypt',
    'ec2:CreateNetworkInterfacePermission',
    'ec2:DescribeSubnets',
    'ec2:DescribeSecurityGroups',
    'ec2:DescribeDhcpOptions',
    'ec2:DescribeVpcs',
  ])
    assert.include(migrationActions, action);
  for (const name of ['FDP-DeploymentBoundary.json', 'FDP-CloudFormationExecutionPolicy.json']) {
    const policy = JSON.parse(readFileSync(resolve(root, `iam/${name}`), 'utf8'));
    const roleManagement = policy.Statement.find(
      (statement: { Sid: string }) => statement.Sid === 'AllowFDPServiceRoleManagement',
    );
    for (const action of [
      'iam:UpdateRole',
      'iam:GetRolePolicy',
      'iam:ListRolePolicies',
      'iam:ListAttachedRolePolicies',
    ])
      assert.include(roleManagement.Action, action);
    const infrastructure = policy.Statement.find(
      (statement: { Sid: string }) =>
        statement.Sid === 'AllowFDPInfrastructureServices' || statement.Sid === 'AllowFDPStackServices',
    );
    for (const action of ['secretsmanager:GetRandomPassword', 'secretsmanager:UpdateSecret'])
      assert.include(infrastructure.Action, action);
    assert.include(infrastructure.Action, 'secretsmanager:GetSecretValue');
    const migrationBoundaryManagement = policy.Statement.find(
      (statement: { Sid: string }) => statement.Sid === 'ManageMigrationRunnerBoundary',
    );
    assert.include(migrationBoundaryManagement.Action, 'iam:CreatePolicy');
    assert.include(migrationBoundaryManagement.Action, 'iam:DeletePolicy');
    assert.equal(migrationBoundaryManagement.Resource, 'arn:aws:iam::065986019555:policy/FDP-MigrationRunnerBoundary');
    const denySecretRead = policy.Statement.find(
      (statement: { Sid: string }) => statement.Sid === 'DenyNonDatabaseSecretReads',
    );
    assert.equal(denySecretRead.Action, 'secretsmanager:GetSecretValue');
    assert.equal(
      denySecretRead.NotResource,
      'arn:aws:secretsmanager:ap-southeast-1:065986019555:secret:fdp-test-rds-credentials-*',
    );
    const denyWrongBoundary = policy.Statement.find(
      (statement: { Sid: string }) => statement.Sid === 'DenyWrongServiceBoundary',
    );
    assert.sameMembers(denyWrongBoundary.Condition.StringNotEquals['iam:PermissionsBoundary'], [
      'arn:aws:iam::065986019555:policy/FDP-ServiceBoundary',
      'arn:aws:iam::065986019555:policy/FDP-MigrationRunnerBoundary',
    ]);
    const serviceLinkedRole = policy.Statement.find(
      (statement: { Sid: string }) => statement.Sid === 'CreateApiGatewayServiceLinkedRole',
    );
    assert.equal(serviceLinkedRole.Action, 'iam:CreateServiceLinkedRole');
    assert.equal(serviceLinkedRole.Condition.StringEquals['iam:AWSServiceName'], 'ops.apigateway.amazonaws.com');
    assert.equal(
      serviceLinkedRole.Resource,
      'arn:aws:iam::065986019555:role/aws-service-role/ops.apigateway.amazonaws.com/AWSServiceRoleForAPIGateway',
    );
    const rdsServiceLinkedRole = policy.Statement.find(
      (statement: { Sid: string }) => statement.Sid === 'CreateRdsServiceLinkedRole',
    );
    assert.equal(rdsServiceLinkedRole.Action, 'iam:CreateServiceLinkedRole');
    assert.equal(rdsServiceLinkedRole.Condition.StringEquals['iam:AWSServiceName'], 'rds.amazonaws.com');
    assert.equal(
      rdsServiceLinkedRole.Resource,
      'arn:aws:iam::065986019555:role/aws-service-role/rds.amazonaws.com/AWSServiceRoleForRDS',
    );
  }
});
