import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDeviceParameters } from './check-device-parameters.mjs';

const config = JSON.parse(readFileSync(new URL('../infra/environments/esgiot-test.json', import.meta.url), 'utf8'));
const id = ['a'.repeat(8), 'bbbb', '4ccc', '8ddd', 'e'.repeat(12)].join('-');
function parameter(name, version, value) {
  return {
    Name: name,
    Version: version,
    Value: value,
    Type: 'String',
    ARN: `arn:aws:ssm:${config.deploymentRegion}:${config.deploymentAccount}:parameter${name}`,
  };
}
const cp = parameter('/fdp/test/cp02/device-ids', config.deviceConsumableRequestParameterVersion, JSON.stringify([id]));
const ota = parameter('/fdp/test/ota/log-client-id', 4, id);
const response = { Parameters: [ota, cp], InvalidParameters: [] };

test('private preflight requires the two exact paths, versions, account, region and one matching device', () => {
  assert.deepEqual(checkDeviceParameters(config, response, 4), {
    cp02Version: cp.Version,
    otaVersion: 4,
    deviceCount: 1,
    sameClient: true,
  });
  assert.throws(() => checkDeviceParameters(config, response, 5));
  assert.throws(() => checkDeviceParameters(config, { ...response, InvalidParameters: ['missing'] }, 4));
  for (const Parameters of [
    [],
    [cp],
    [cp, cp],
    [ota, cp, cp],
    [ota, { ...cp, Name: '/fdp/test/other' }],
    [ota, { ...cp, Version: cp.Version + 1 }],
    [ota, { ...cp, Type: 'StringList' }],
    [ota, { ...cp, ARN: 'wrong' }],
    [{ ...ota, Value: '*' }, cp],
    [{ ...ota, Value: id.toUpperCase() }, cp],
  ])
    assert.throws(() => checkDeviceParameters(config, { Parameters }, 4));
  for (const Value of [
    'invalid',
    '{}',
    '[]',
    '["*"]',
    JSON.stringify([id, id]),
    JSON.stringify([id, 'second']),
    JSON.stringify({ [id]: 'build' }),
  ])
    assert.throws(() => checkDeviceParameters(config, { Parameters: [ota, { ...cp, Value }] }, 4));
});

test('stdin preflight never echoes values, including invalid JSON', () => {
  const script = fileURLToPath(new URL('./check-device-parameters.mjs', import.meta.url));
  for (const input of [JSON.stringify(response), id, JSON.stringify({ Parameters: [ota, { ...cp, Value: id }] })]) {
    const run = spawnSync(process.execPath, [script, '4'], { encoding: 'utf8', input });
    assert.equal(run.status, input === JSON.stringify(response) ? 0 : 1);
    assert.equal((run.stdout + run.stderr).includes(id), false);
    if (run.status) assert.equal(run.stderr.trim(), 'DEVICE_PARAMETER_CHECK_FAILED');
  }
});
