/**
 * FE-03 总览页 API 装配：getDashboardOverview 与 createDeviceCommand 提交器。
 *
 * 走 FE-01 createApiClient（Bearer/401 清会话/403 无权）；写操作携 CT-05 Idempotency-Key。
 * 命令创建不携带 confirmation（START/STOP/REBOOT 均非高风险，CT-04 目录）。
 */
import type { ApiClient } from '../../api/http-client.js';
import type { CommandSubmitResult } from '../../components/DeviceCommandActions.js';
import type { DashboardOverviewView } from './types.js';

export const DASHBOARD_COMMAND_TIMEOUT_SEC = 300;

export async function fetchDashboardOverview(api: ApiClient, devicePage = 1): Promise<DashboardOverviewView> {
  const path = devicePage === 1 ? '/admin/dashboard/overview' : `/admin/dashboard/overview?devicePage=${devicePage}`;
  const response = await api.request<{ data: DashboardOverviewView }>(path);
  return response.data;
}

export function createDashboardCommandSubmitter(
  api: ApiClient,
  options?: { timeoutSec?: number; newIdempotencyKey?: () => string },
): (deviceId: string, command: string) => Promise<CommandSubmitResult> {
  const timeoutSec = options?.timeoutSec ?? DASHBOARD_COMMAND_TIMEOUT_SEC;
  const newKey = options?.newIdempotencyKey ?? (() => crypto.randomUUID());
  return async (deviceId, command) => {
    const key = newKey();
    const response = await api.request<{ data: { commandId: string; status: string } }>(
      `/admin/devices/${encodeURIComponent(deviceId)}/commands`,
      {
        method: 'POST',
        body: { command, timeoutSec, commandId: key.toUpperCase() },
        idempotencyKey: key,
      },
    );
    return { commandId: response.data.commandId, status: response.data.status };
  };
}
