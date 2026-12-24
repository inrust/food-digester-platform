// Private preflight only. Consume GetParameters JSON on stdin without logging values or contacting AWS.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { consumableParameter, OTA_LOG_PARAMETER } from '../infra/src/device-parameters.ts';

export function checkDeviceParameters(config, response, otaVersion) {
  const cp02 = consumableParameter(config);
  if (!cp02 || !Number.isSafeInteger(otaVersion) || otaVersion < 1) throw new Error('INVALID_PARAMETER_PIN');
  if (!Array.isArray(response?.Parameters) || response.Parameters.length !== 2 || response.InvalidParameters?.length)
    throw new Error('INCOMPLETE_PARAMETER_SET');
  function value(name, version) {
    const entry = response.Parameters.find((p) => p?.Name === name);
    const arn = `arn:aws:ssm:${config.deploymentRegion}:${config.deploymentAccount}:parameter${name}`;
    if (entry?.ARN !== arn || entry.Version !== version || entry.Type !== 'String' || typeof entry.Value !== 'string')
      throw new Error('PARAMETER_METADATA_MISMATCH');
    return entry.Value;
  }
  const raw = value(cp02.name, cp02.version);
  const client = value(OTA_LOG_PARAMETER, otaVersion);
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    // JSON.parse errors can contain the original input.
    throw new Error('INVALID_CP02_LIST');
  }
  // This initial test release authorizes one device in both independently versioned settings.
  if (
    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(client) ||
    !Array.isArray(list) ||
    list.length !== 1 ||
    list[0] !== client
  )
    throw new Error('SINGLE_TEST_DEVICE_REQUIRED');
  return { cp02Version: cp02.version, otaVersion, deviceCount: list.length, sameClient: true };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3 || !/^[1-9][0-9]*$/.test(process.argv[2])) throw new Error('INVALID_VERSION');
    const config = JSON.parse(readFileSync(new URL('../infra/environments/esgiot-test.json', import.meta.url), 'utf8'));
    console.log(
      JSON.stringify(checkDeviceParameters(config, JSON.parse(readFileSync(0, 'utf8')), Number(process.argv[2]))),
    );
  } catch {
    console.error('DEVICE_PARAMETER_CHECK_FAILED');
    process.exitCode = 1;
  }
}
