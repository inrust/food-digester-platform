import type { ApiClient } from '../../api/http-client.js';
import type {
  ConfigurationPublishResultView,
  ConfigurationSyncStatusView,
  ConfigurationVersionView,
  ConfigurationPayloadView,
  DeviceConfigurationEditorView,
} from './types.js';

const deviceConfigurationPath = (deviceId: string) => `/admin/devices/${encodeURIComponent(deviceId)}/configuration`;

export async function fetchDeviceConfigurationEditor(
  api: ApiClient,
  deviceId: string,
  signal: AbortSignal,
): Promise<DeviceConfigurationEditorView> {
  const response = await api.request<{ data: DeviceConfigurationEditorView }>(deviceConfigurationPath(deviceId), {
    signal,
  });
  return response.data;
}

export async function createDeviceConfigurationVersion(
  api: ApiClient,
  deviceId: string,
  payload: ConfigurationPayloadView,
): Promise<ConfigurationVersionView> {
  const response = await api.request<{ data: ConfigurationVersionView }>(
    `${deviceConfigurationPath(deviceId)}/versions`,
    {
      method: 'POST',
      body: { payload },
    },
  );
  return response.data;
}

export async function publishDeviceConfigurationVersion(
  api: ApiClient,
  deviceId: string,
  versionId: string,
  input: { effectiveAt?: string; reason: string },
): Promise<ConfigurationPublishResultView> {
  const response = await api.request<{ data: ConfigurationPublishResultView }>(
    `${deviceConfigurationPath(deviceId)}/versions/${encodeURIComponent(versionId)}/publish`,
    { method: 'POST', body: input },
  );
  return response.data;
}

export async function fetchConfigurationVersionStatus(
  api: ApiClient,
  version: Pick<ConfigurationVersionView, 'configurationId' | 'version'>,
  signal: AbortSignal,
): Promise<ConfigurationSyncStatusView> {
  const response = await api.request<{ data: ConfigurationSyncStatusView }>(
    `/admin/configurations/${encodeURIComponent(version.configurationId)}/versions/${version.version}/status`,
    { signal },
  );
  return response.data;
}
