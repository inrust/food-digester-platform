/** FE-18 从 BE-SET-01 读取耗材阈值。 */
import type { ApiClient } from '../../api/http-client.js';
import type { SettingKey, SettingView } from './types.js';

export async function getSetting(api: ApiClient, key: SettingKey): Promise<SettingView> {
  const response = await api.request<{ data: SettingView }>(`/admin/settings/${encodeURIComponent(key)}`);
  return response.data;
}
