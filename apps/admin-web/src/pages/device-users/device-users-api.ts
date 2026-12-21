import type { ApiClient } from '../../api/http-client.js';
import type { DeviceUserDetailView, DeviceUserListItemView, DeviceUserView } from './types.js';

export interface DeviceUserListFilter {
  readonly scopeDeviceId?: string;
  readonly customerId?: string;
  readonly region?: string;
  readonly subregion?: string;
  readonly deviceId?: string;
  readonly status?: 'ACTIVE' | 'DISABLED';
  readonly keyword?: string;
}

export async function fetchDeviceUsers(
  api: ApiClient,
  filter: DeviceUserListFilter = {},
): Promise<readonly DeviceUserListItemView[]> {
  const params = new URLSearchParams();
  if (filter.scopeDeviceId) params.set('scopeDeviceId', filter.scopeDeviceId);
  if (filter.customerId !== undefined && filter.customerId !== '') params.set('customerId', filter.customerId);
  if (filter.region !== undefined && filter.region !== '') params.set('region', filter.region);
  if (filter.subregion !== undefined && filter.subregion !== '') params.set('subregion', filter.subregion);
  if (filter.deviceId !== undefined && filter.deviceId !== '') params.set('deviceId', filter.deviceId);
  if (filter.status !== undefined) params.set('status', filter.status);
  if (filter.keyword !== undefined && filter.keyword !== '') params.set('keyword', filter.keyword);
  const query = params.toString();
  const response = await api.request<{ data: DeviceUserListItemView[] }>(
    `/admin/device-users${query === '' ? '' : `?${query}`}`,
    { cache: 'no-store' },
  );
  return response.data;
}

function scopedPath(path: string, deviceId?: string): string {
  return deviceId ? `${path}?scopeDeviceId=${encodeURIComponent(deviceId)}` : path;
}

export async function fetchDeviceUser(
  api: ApiClient,
  deviceUserId: string,
  signal?: AbortSignal,
  scopeDeviceId?: string,
): Promise<DeviceUserDetailView> {
  const response = await api.request<{ data: DeviceUserDetailView }>(
    scopedPath(`/admin/device-users/${encodeURIComponent(deviceUserId)}`, scopeDeviceId),
    { cache: 'no-store', ...(signal === undefined ? {} : { signal }) },
  );
  return response.data;
}

export async function updateDeviceUser(
  api: ApiClient,
  deviceUserId: string,
  version: number,
  input: { password: string; reason: string },
  scopeDeviceId: string,
): Promise<DeviceUserView> {
  const response = await api.request<{ data: DeviceUserView }>(
    scopedPath(`/admin/device-users/${encodeURIComponent(deviceUserId)}`, scopeDeviceId),
    { method: 'PATCH', ifMatch: version, body: { password: input.password, reason: input.reason } },
  );
  return response.data;
}
