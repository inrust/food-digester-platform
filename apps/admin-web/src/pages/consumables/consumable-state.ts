import { translate } from '../../i18n/i18n.js';
import { hasPermission } from '@fdp/auth/browser';
import type { Role } from '@fdp/auth/browser';
import type { ConsumableRequestStatus, ConsumableType } from './types.js';
export const CONSUMABLE_TYPES: readonly ConsumableType[] = ['CARBON_FILTER', 'BIO_ADDITIVE'];
/** CP-04 所有耗材展示共用，读取时按当前语言解析。 */
export const CONSUMABLE_TYPE_LABELS: Readonly<Record<ConsumableType, string>> = {
  get CARBON_FILTER() {
    return translate('consumables.carbonFilter');
  },
  get BIO_ADDITIVE() {
    return translate('consumables.bioAdditive');
  },
};
export const REQUEST_STATUS_OPTIONS: readonly ConsumableRequestStatus[] = [
  'PENDING',
  'PROCESSING',
  'COMPLETED',
  'CANCELLED',
];
export const REQUEST_STATUS_LABELS: Readonly<Record<ConsumableRequestStatus, string>> = {
  get PENDING() {
    return translate('ui.59a9eb4e6574');
  },
  get PROCESSING() {
    return translate('ui.fcb979ef0b91');
  },
  get COMPLETED() {
    return translate('page.e99b48a29bdf');
  },
  get CANCELLED() {
    return translate('page.a5ffdc95eeb0');
  },
};
export type RequestAction = 'process' | 'complete' | 'cancel';
export const REQUEST_ACTION_LABELS: Readonly<Record<RequestAction, string>> = {
  get process() {
    return translate('ui.9263e46a0109');
  },
  get complete() {
    return translate('page.33246f6a5e5b');
  },
  get cancel() {
    return translate('page.4d0b4688c787');
  },
};
/** 申请状态机矩阵（PENDING→PROCESSING→COMPLETED/CANCELLED；终态无动作）。 */
export const REQUEST_ACTION_MATRIX: Readonly<Record<ConsumableRequestStatus, readonly RequestAction[]>> = {
  PENDING: ['process', 'cancel'],
  PROCESSING: ['complete', 'cancel'],
  COMPLETED: [],
  CANCELLED: [],
};
export function canWriteDevices(role: Role): boolean {
  return hasPermission(role, 'device:write');
}
/** 动作门控：状态机矩阵 ∩ device:write（SuperAdmin/Operator）。 */
export function gateRequestAction(action: RequestAction, status: ConsumableRequestStatus, role: Role): string | null {
  if (!REQUEST_ACTION_MATRIX[status].includes(action)) {
    return (
      translate('page.62e951a692ff') +
      ' ' +
      REQUEST_STATUS_LABELS[status] +
      (' ' + translate('page.41cd13289ce7')) +
      REQUEST_ACTION_LABELS[action] +
      translate('ui.467633d30779')
    );
  }
  if (!canWriteDevices(role)) return translate('page.250fd887db71');
  return null;
}
/** 处理备注校验：complete/cancel 强制（1~500）；process 可选（≤500）。 */
export function validateRequestNote(note: string, required: boolean): string | null {
  const trimmed = note.trim();
  if (required && trimmed.length === 0) return translate('ui.ded1a116e924');
  if (trimmed.length > 500) return translate('ui.8ad13ce5f48c');
  return null;
}
// ---------- CT-06 锚点（device-consumable 页全部 Adopt/Adapt 元素） ----------
export const CONSUMABLE_COVERAGE: Readonly<Record<string, string>> = {
  'device-consumable.button.search': 'consumable-search',
  'device-consumable.button.reset': 'consumable-reset',
  'device-consumable.column.region': 'consumable-table',
  'device-consumable.column.subregion': 'consumable-table',
  'device-consumable.column.deviceId': 'consumable-table',
  'device-consumable.column.alias': 'consumable-table',
  'device-consumable.column.carbonFilterPct': 'consumable-demand-CARBON_FILTER',
  'device-consumable.column.bioAdditivePct': 'consumable-demand-BIO_ADDITIVE',
  'device-consumable.button.contact': 'consumable-contact-<deviceId>',
  'device-consumable.req.column.requestTime': 'consumable-requests-table',
  'device-consumable.req.column.status': 'consumable-requests-table',
  'device-consumable.req.button.process': 'consumable-process-<requestId>',
  'device-consumable.req.button.complete': 'consumable-complete-<requestId>',
};
