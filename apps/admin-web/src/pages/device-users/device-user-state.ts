import { translate } from '../../i18n/i18n.js';
/**
 * FE-09 Device User 纯逻辑：状态文案、表单预校验（后端唯一可信）、CT-06 锚点。
 *
 * DEC-004/BE-DUSR-02：密码只进入一次受控提交，不回显、不持久化于前端状态之外；
 * 任何响应/DOM 不出现 passwordHash。
 */
import { hasPermission } from '@fdp/auth/browser';
import type { Role } from '@fdp/auth/browser';
import type { FilterOption } from '../../components/ScopeFilter.js';
import type { DeviceUserReadView, DeviceUserStatus } from './types.js';
export const DEVICE_USER_STATUS_LABELS: Readonly<Record<DeviceUserStatus, string>> = {
  get ACTIVE() {
    return translate('page.f78d037abccd');
  },
  get DISABLED() {
    return translate('page.6c7dcbb73a59');
  },
};
export const DEVICE_USER_STATUS_OPTIONS: readonly DeviceUserStatus[] = ['ACTIVE', 'DISABLED'];
export const DEVICE_USER_ASSIGNMENT_STATUS_LABELS: Readonly<Record<string, string>> = {
  get ACTIVE() {
    return translate('ui.4de07ee06570');
  },
  get REVOKED() {
    return translate('ui.61063ba81b3c');
  },
};
/** Older APIs omit the name, so use only a supplied, authorized directory entry for the same ID. */
export function deviceUserCustomerLabel(
  user: Pick<DeviceUserReadView, 'customerId' | 'customerName'>,
  authorizedCustomers: readonly FilterOption[] = [],
): string {
  const name =
    user.customerName === undefined
      ? authorizedCustomers.find((customer) => customer.value === user.customerId)?.label
      : user.customerName;
  return name?.trim() || translate('detail.deviceUser.customerUnavailable');
}
export function canWriteDeviceUser(role: Role): boolean {
  return hasPermission(role, 'device-user:write');
}
// ---------- CT-06 锚点（settings 页设备用户元素由本模块承载；平台用户元素属 FE-16） ----------
export const DEVICE_USER_COVERAGE: Readonly<Record<string, string>> = {
  'settings.button.addDeviceUser': 'device-account-policy',
  'settings.button.deviceUserFilter': 'device-user-search',
  'settings.button.resetDeviceUserPassword': 'device-user-password-reset',
  'settings.button.deleteDeviceUser': 'device-account-policy',
};
