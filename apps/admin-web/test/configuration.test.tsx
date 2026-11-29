// @vitest-environment jsdom
import { afterEach, assert, test } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import type { ApiClient, ApiRequestOptions } from '../src/api/http-client.js';
import { ConfigurationsPage } from '../src/pages/configuration/ConfigurationsPage.js';
import type { DeviceConfigurationEditorView } from '../src/pages/configuration/types.js';

afterEach(cleanup);
const device = { id: 'device-synthetic', alias: 'Fixture', serialNumber: 'HW-EXAMPLE' };
const defaultPayload = {
  heartbeatInterval: 60,
  telemetryInterval: 30,
  cameraRefreshInterval: 1,
  temperatureThreshold: 80,
};
const baseline: DeviceConfigurationEditorView = {
  deviceId: device.id,
  canEdit: true,
  initial: { source: 'ONBOARDING', payload: defaultPayload },
  effective: null,
  versions: [],
  derivedContext: { alias: device.alias, site: null, region: null, subregion: null, contract: null },
};

function renderEditor(editor = baseline, canPublish = true) {
  const requests: { path: string; options?: ApiRequestOptions }[] = [];
  const api: ApiClient = {
    async request<T>(path: string, options?: ApiRequestOptions): Promise<T> {
      requests.push({ path, ...(options ? { options } : {}) });
      if (path.endsWith('/status'))
        return {
          data: {
            configurationId: editor.effective?.configurationId,
            version: editor.effective?.version,
            targets: [
              {
                deviceId: 'another-device',
                notificationStatus: 'PUBLISHED',
                delivery: { appliedAt: '2026-09-01T00:00:00Z' },
              },
            ],
          },
        } as T;
      if (options?.method === 'POST') return { data: { version: 1 } } as T;
      return { data: editor } as T;
    },
  };
  render(<ConfigurationsPage api={api} device={device} canPublish={canPublish} onChoose={() => {}} />);
  return requests;
}

test('loads the onboarding JSON directly and saves only valid settings for the route device', async () => {
  const requests = renderEditor();
  const editor = (await screen.findByTestId('config-json')) as HTMLTextAreaElement;
  assert.deepEqual(JSON.parse(editor.value), defaultPayload);
  assert.match(screen.getByTestId('config-scope-device').textContent ?? '', /HW-EXAMPLE/);
  assert.isNull(screen.queryByTestId('config-create'));
  const save = screen.getByTestId('config-version-create') as HTMLButtonElement;
  fireEvent.change(editor, { target: { value: '[1]' } });
  assert.isTrue(save.disabled);
  fireEvent.change(editor, { target: { value: JSON.stringify({ ...defaultPayload, heartbeatInterval: '60' }) } });
  assert.isTrue(save.disabled);
  assert.equal(requests.length, 1);
  const updated = { ...defaultPayload, temperatureThreshold: 72.5 };
  fireEvent.change(editor, { target: { value: JSON.stringify(updated) } });
  await userEvent.setup().click(save);
  await screen.findByTestId('action-notice');
  const write = requests.find(({ options }) => options?.method === 'POST');
  assert.equal(write?.path, '/admin/devices/device-synthetic/configuration/versions');
  assert.deepEqual(write?.options?.body, { payload: updated });
});

test('reads the cloud-effective settings and keeps mismatched device receipts out of the status panel', async () => {
  renderEditor(
    {
      ...baseline,
      effective: {
        source: 'MODEL',
        configurationId: 'model',
        version: 4,
        versionId: 'model-4',
        status: 'PUBLISHED',
        payload: { ...defaultPayload, telemetryInterval: 120 },
        changeNote: null,
        createdAt: '2026-09-01T01:00:00Z',
        effectiveAt: '2026-09-01T01:00:00Z',
      },
    },
    false,
  );
  const editor = (await screen.findByTestId('config-json')) as HTMLTextAreaElement;
  assert.equal(JSON.parse(editor.value).telemetryInterval, 120);
  assert.isTrue(editor.readOnly);
  assert.isNull(screen.queryByTestId('config-version-create'));
  await waitFor(() => assert.equal(screen.getByTestId('config-status-applied').textContent, '未知'));
  assert.equal(screen.getByTestId('config-status-received').textContent, '未知');
});

test('a device that has not completed onboarding displays its fallback settings read-only', async () => {
  renderEditor({ ...baseline, canEdit: false, initial: { source: 'POLICY_DEFAULT', payload: defaultPayload } });
  const editor = (await screen.findByTestId('config-json')) as HTMLTextAreaElement;
  assert.isTrue(editor.readOnly);
  assert.match(screen.getByTestId('config-baseline-source').textContent ?? '', /DEC-018/);
  assert.isNull(screen.queryByTestId('config-version-create'));
});
