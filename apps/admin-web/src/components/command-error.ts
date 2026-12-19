import { translate } from '../i18n/i18n.js';
import { ApiClientError } from '../api/errors.js';

/** 命令操作独有的建议。仅信任状态码和稳定错误码，不解析服务端文案。 */
export function commandRejectionMessage(error: unknown): string | null {
  if (!(error instanceof ApiClientError)) return null;
  if (error.status === 409 && error.code === 'DEVICE_STATE_NOT_ALLOWED') return translate('command.error.state');
  if (error.status !== 403) return null;
  switch (error.code) {
    case 'REAUTHENTICATION_REQUIRED':
      return translate('command.error.reauthenticate');
    case 'REMOTE_CONTROL_ENTITLEMENT_REQUIRED':
      return translate('command.error.entitlement');
    case 'COMMAND_CONFIRMATION_POLICY_UNAVAILABLE':
      return translate('command.error.policy');
    case 'FORBIDDEN':
      return translate('command.error.role');
    default:
      return null;
  }
}
