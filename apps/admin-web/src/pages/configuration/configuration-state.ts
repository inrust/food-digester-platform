import { CONFIGURATION_V1_POLICY } from '@fdp/contracts/configuration/configuration-v1-policy.js';
import { translate } from '../../i18n/i18n.js';
import type { ConfigurationPayloadView } from './types.js';

export function parseConfigurationJson(
  source: string,
): { payload: ConfigurationPayloadView; error?: never } | { payload?: never; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return { error: translate('configuration.editor.invalidJson') };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: translate('configuration.editor.expectedObject') };
  }
  const input = value as Record<string, unknown>;
  const fields = CONFIGURATION_V1_POLICY.fields;
  const extra = Object.keys(input).find((key) => !Object.hasOwn(fields, key));
  if (extra !== undefined) return { error: translate('configuration.editor.unknownField', { field: extra }) };
  for (const [key, rule] of Object.entries(fields)) {
    const field = input[key];
    if (
      typeof field !== 'number' ||
      !Number.isFinite(field) ||
      (rule.type === 'integer' && !Number.isInteger(field)) ||
      field < rule.minimum ||
      field > rule.maximum
    ) {
      return {
        error: translate(
          rule.type === 'integer' ? 'configuration.editor.integerRange' : 'configuration.editor.numberRange',
          { field: key, min: rule.minimum, max: rule.maximum },
        ),
      };
    }
  }
  return { payload: input as unknown as ConfigurationPayloadView };
}

export const CONFIG_SYNC_STATUS_LABELS: Readonly<Record<string, string>> = {
  get NOT_QUEUED() {
    return translate('configuration.delivery.noNotification');
  },
  get PENDING() {
    return translate('ui.f3467c698268');
  },
  get PUBLISHED() {
    return translate('ui.a6d18436d479');
  },
  get FAILED() {
    return translate('ui.513b043d9348');
  },
};

export const CONFIG_COVERAGE: Readonly<Record<string, string>> = {
  'device-manage.button.viewConfig': 'config-detail',
  'device-manage.button.updateConfig': 'config-version-create',
  'device-manage.button.confirm': 'config-publish',
};
