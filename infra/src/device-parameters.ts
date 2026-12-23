// Used before invoking CDK and again inside CDK. Do not read SSM during synthesis.
export const CP02_PARAMETER = '/fdp/test/cp02/device-ids';
export const OTA_LOG_PARAMETER = '/fdp/test/ota/log-client-id';

export interface ConsumableParameter {
  readonly name: typeof CP02_PARAMETER;
  readonly version: number;
}

export function consumableParameter(context: Readonly<Record<string, unknown>>): ConsumableParameter | undefined {
  if ('deviceConsumableRequestTargets' in context || 'DEVICE_CONSUMABLE_REQUEST_TARGETS' in context) {
    throw new Error('CP02_INLINE_TARGETS_FORBIDDEN');
  }
  const {
    enableDeviceConsumableRequests: enabled,
    deviceConsumableRequestParameterName: name,
    deviceConsumableRequestParameterVersion: version,
  } = context;
  if (enabled === undefined || enabled === false || enabled === 'false') {
    if (name !== undefined || version !== undefined) throw new Error('CP02_DISABLED_WITH_PARAMETER');
    return undefined;
  }
  if (enabled !== true && enabled !== 'true') throw new Error('CP02_INVALID_SWITCH');
  if (context.envName !== 'test' || name !== CP02_PARAMETER) throw new Error('CP02_INVALID_PARAMETER');
  // CDK -c values arrive as strings. Never accept labels, unversioned references or coercible objects.
  if (
    (typeof version !== 'string' && typeof version !== 'number') ||
    !/^[1-9][0-9]*$/.test(String(version)) ||
    !Number.isSafeInteger(Number(version))
  ) {
    throw new Error('CP02_INVALID_PARAMETER_VERSION');
  }
  return { name, version: Number(version) };
}
