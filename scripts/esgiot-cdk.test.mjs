import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deploymentAuthArgs,
  deploymentContextArgs,
  parseOperationArgs,
  runWorkspaceBuild,
  WORKSPACE_BUILD_ARGS,
} from './esgiot-cdk.mjs';

test('CP-02 passes only the pinned reference to CDK and rejects inline targets before spawning a process', () => {
  const config = {
    envName: 'test',
    enableDeviceConsumableRequests: true,
    deviceConsumableRequestParameterName: '/fdp/test/cp02/device-ids',
    deviceConsumableRequestParameterVersion: 7,
  };
  assert.deepEqual(deploymentContextArgs(config), [
    '-c',
    'envName=test',
    '-c',
    'enableDeviceConsumableRequests=true',
    '-c',
    'deviceConsumableRequestParameterName=/fdp/test/cp02/device-ids',
    '-c',
    'deviceConsumableRequestParameterVersion=7',
  ]);
  assert.deepEqual(deploymentContextArgs({ envName: 'test' }), ['-c', 'envName=test']);
  for (const key of ['deviceConsumableRequestTargets', 'DEVICE_CONSUMABLE_REQUEST_TARGETS']) {
    for (const value of [['device-test-01'], { 'device-test-01': 'legacy' }, '["device-test-01"]']) {
      assert.throws(() => deploymentContextArgs({ ...config, [key]: value }), /^Error: CP02_INLINE_TARGETS_FORBIDDEN$/);
    }
  }
  assert.throws(() => deploymentContextArgs({ ...config, deviceConsumableRequestParameterVersion: 0 }));
  assert.throws(() => deploymentContextArgs({ ...config, deviceConsumableRequestParameterName: 'device-test-01' }));
});

test('CDK wrapper accepts synth/diff and requires explicit deploy stack', () => {
  assert.deepEqual(parseOperationArgs([]), { operation: 'synth', stacks: [] });
  assert.deepEqual(parseOperationArgs(['diff', 'AppDependencies']), {
    operation: 'diff',
    stacks: ['AppDependencies'],
  });
  assert.deepEqual(parseOperationArgs(['deploy', 'AppDependencies', 'fdp-test-app']), {
    operation: 'deploy',
    stacks: ['AppDependencies', 'fdp-test-app'],
  });
  assert.throws(() => parseOperationArgs(['deploy']), /explicit stack/u);
  assert.throws(() => parseOperationArgs(['destroy', 'fdp-test-app']), /synth\/diff\/deploy/u);
  assert.throws(() => parseOperationArgs(['diff', '--context']), /Stack names/u);
});

test('CDK wrapper builds the whole workspace and fails closed on build errors', () => {
  const calls = [];
  runWorkspaceBuild((command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0 };
  });
  assert.deepEqual(WORKSPACE_BUILD_ARGS, ['build']);
  assert.deepEqual(calls, [{ command: 'pnpm', args: ['build'], options: { stdio: 'inherit' } }]);
  assert.throws(() => runWorkspaceBuild(() => ({ status: 2 })), /Workspace build failed/u);
  assert.throws(() => runWorkspaceBuild(() => ({ status: null })), /Workspace build failed/u);
});

test('CDK wrapper uses local SSO but requires OIDC credentials in GitHub Actions', () => {
  assert.deepEqual(deploymentAuthArgs({}), ['--profile', 'esgiot-infra']);
  assert.deepEqual(deploymentAuthArgs({ GITHUB_ACTIONS: 'true' }), []);
  assert.throws(() => deploymentAuthArgs({ GITHUB_ACTIONS: 'true', AWS_PROFILE: 'esgiot-infra' }), /OIDC/u);
});
