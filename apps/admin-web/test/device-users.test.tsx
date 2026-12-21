// @vitest-environment jsdom
import { afterEach, assert, test } from 'vitest';
import { act, cleanup, render, renderHook, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import type { ApiClient, ApiRequestOptions } from '../src/api/http-client.js';
import { p0Device } from '../e2e/qa05-api-fixtures.js';
import { DeviceUsersController } from '../src/app/feature-controllers.js';
import { DeviceUsersPage, EMPTY_DEVICE_USER_FILTER } from '../src/pages/device-users/DeviceUsersPage.js';
import type { DeviceUsersPageProps } from '../src/pages/device-users/DeviceUsersPage.js';
import { updateDeviceUser } from '../src/pages/device-users/device-users-api.js';
import { useDeviceUserDetail } from '../src/pages/device-users/use-device-user-detail.js';
import type { DeviceUserDetailView, DeviceUserListItemView } from '../src/pages/device-users/types.js';

afterEach(cleanup);

const LIST_ITEM: DeviceUserListItemView = {
  deviceUserId: 'du-001',
  customerId: 'cust-1',
  username: 'operator01',
  displayName: '一号操作员',
  status: 'ACTIVE',
  version: 3,
  createdAt: '2026-09-01T02:00:00Z',
  updatedAt: '2026-09-05T02:00:00Z',
  activeDeviceCount: 2,
};

const DETAIL: DeviceUserDetailView = {
  ...LIST_ITEM,
  assignments: [
    {
      assignmentId: 'dua-1',
      deviceId: 'dev-001',
      status: 'ACTIVE',
      assignedAt: '2026-09-02T02:00:00Z',
      revokedAt: null,
    },
    {
      assignmentId: 'dua-2',
      deviceId: 'dev-002',
      status: 'REVOKED',
      assignedAt: '2026-09-01T02:00:00Z',
      revokedAt: '2026-09-03T02:00:00Z',
    },
  ],
  syncStates: [
    {
      deviceId: 'dev-001',
      entityVersion: 3,
      notificationStatus: 'PUBLISHED',
      notificationPublishedAt: '2026-09-05T02:01:00Z',
      deliveredEntityVersion: 3,
      snapshotStatus: 'ACKNOWLEDGED',
      snapshotServedAt: '2026-09-05T02:05:00Z',
      deviceReportedLastSyncAt: '2026-09-05T02:05:00Z',
      deviceApplyStatus: 'NOT_REPORTED',
    },
  ],
};

function renderPage(overrides: Partial<DeviceUsersPageProps> = {}) {
  const calls = {
    applied: [] as unknown[],
    refreshed: 0,
    selected: [] as string[],
    updated: [] as Record<string, unknown>[],
  };
  const props: DeviceUsersPageProps = {
    role: 'PlatformSuperAdmin',
    customerOptions: [{ value: 'cust-1', label: '示例客户' }],
    topologyOptions: [
      { deviceId: 'dev-003', label: 'XJ-2026-003', customerId: 'cust-1', region: '华东', subregion: '上海' },
      { deviceId: 'dev-004', label: 'XJ-2026-004', customerId: 'cust-1', region: '华南', subregion: '深圳' },
    ],
    list: { rows: [LIST_ITEM] },
    appliedFilter: EMPTY_DEVICE_USER_FILTER,
    onApplyFilter: (f) => calls.applied.push(f),
    onRefresh: () => {
      calls.refreshed += 1;
    },
    onRefreshDetail: () => {},
    detail: { kind: 'none' },
    onSelect: (id) => calls.selected.push(id),
    onCloseDetail: () => {},
    onUpdate: async (deviceUserId, input) => {
      calls.updated.push({ deviceUserId, ...input });
      return LIST_ITEM;
    },
    ...overrides,
  };
  const utils = render(<DeviceUsersPage {...props} />);
  return { calls, unmount: utils.unmount };
}

// ---------- 敏感字段 ----------

test('敏感字段快照为 0：任何响应与 DOM 不显示 passwordHash；密码输入不回显', async () => {
  renderPage({ detail: { kind: 'ready', detail: DETAIL } });

  // 页面任意状态下 DOM 不含 passwordHash
  assert.notMatch(screen.getByTestId('device-users-page').textContent ?? '', /passwordHash/i);
  assert.notMatch(document.body.innerHTML, /passwordHash/i);

  for (const id of ['create', 'edit', 'disable', 'assign', 'assign-existing', 'revoke', 'password-reset']) {
    assert.isNull(screen.queryByTestId('device-user-' + id));
  }
});

const fixed = {
  ...DETAIL,
  username: 'admin',
  role: 'admin' as const,
  passwordConfigured: false,
  assignedDeviceId: p0Device.id,
};
test('重置密码：仅一次受控提交 + 必填原因；提交后清空不回显', async () => {
  const user = userEvent.setup();
  const { calls } = renderPage({
    scopeDevice: { ...p0Device, operationalStatus: 'Active', connectivity: 'ONLINE', certificate: null },
    detail: { kind: 'ready', detail: fixed },
  });
  assert.equal(screen.getByTestId('device-user-password-reset').textContent, '设置密码');
  await user.click(screen.getByTestId('device-user-password-reset'));
  const form = screen.getByTestId('device-user-password-form');
  const submit = within(form).getByTestId('reset-submit') as HTMLButtonElement;
  assert.ok(submit.disabled, '密码与原因必填');
  const passwordInput = within(form).getByTestId('reset-password') as HTMLInputElement;
  assert.equal(passwordInput.type, 'password');
  await user.type(passwordInput, 'NewSecret#1');
  await user.type(within(form).getByTestId('reset-reason'), '定期轮换');
  await user.click(submit);
  await screen.findByTestId('action-notice');
  assert.deepEqual(calls.updated, [{ deviceUserId: 'du-001', password: 'NewSecret#1', reason: '定期轮换' }]);
  // 提交后表单关闭，密码值不在 DOM 任何地方（不回显）
  assert.equal(screen.queryByTestId('reset-password'), null);
  assert.notMatch(document.body.textContent ?? '', /NewSecret#1/);
  assert.notMatch(document.body.innerHTML, /NewSecret#1|passwordHash/i);
});

test('筛选：Customer/Region/Subregion/Device/status/keyword 使用权威拓扑并可重置', async () => {
  const user = userEvent.setup();
  const { calls, unmount } = renderPage();
  await user.selectOptions(screen.getByTestId('device-user-customer-filter'), 'cust-1');
  await user.selectOptions(screen.getByTestId('device-user-region-filter'), '华东');
  await user.selectOptions(screen.getByTestId('device-user-subregion-filter'), '上海');
  await user.selectOptions(screen.getByTestId('device-user-device-filter'), 'dev-003');
  await user.selectOptions(screen.getByTestId('device-user-status-filter'), 'ACTIVE');
  await user.type(screen.getByTestId('device-user-keyword'), 'operator');
  await user.click(screen.getByTestId('device-user-search'));
  assert.deepEqual(calls.applied, [
    {
      customerId: 'cust-1',
      region: '华东',
      subregion: '上海',
      deviceId: 'dev-003',
      status: 'ACTIVE',
      keyword: 'operator',
    },
  ]);
  await user.click(screen.getByTestId('device-user-filter-reset'));
  assert.deepEqual(calls.applied[1], EMPTY_DEVICE_USER_FILTER);
  unmount();

  renderPage({ role: 'CustomerAdmin', fixedCustomerId: 'cust-1' });
  assert.isNull(screen.queryByTestId('device-user-customer-filter'));
  assert.isNull(screen.queryByTestId('device-user-create'));
});

test.each(['Auditor', 'CustomerViewer'] as const)('%s 只读：可查详情，无创建/编辑/重置/停用/分配/撤销入口', (role) => {
  const { calls } = renderPage({
    role,
    scopeDevice: { ...p0Device, operationalStatus: 'Active', connectivity: 'ONLINE', certificate: null },
    detail: { kind: 'ready', detail: fixed },
  });
  assert.ok(screen.getByTestId('detail-version'));
  assert.equal(screen.queryByTestId('device-user-create'), null);
  for (const testid of [
    'device-user-edit',
    'device-user-password-reset',
    'device-user-disable',
    'device-user-assign',
    'device-user-revoke',
  ]) {
    assert.equal(screen.queryByTestId(testid), null, `${role} 不应看到 ${testid}`);
  }
  assert.deepEqual(calls.updated, []);
});

// ---------- API 装配（If-Match=version + 强制原因 + 密码仅写） ----------

function stubApi(): { api: ApiClient; calls: { path: string; options: ApiRequestOptions }[] } {
  const calls: { path: string; options: ApiRequestOptions }[] = [];
  const api: ApiClient = {
    request: async <T,>(path: string, options: ApiRequestOptions = {}) => {
      calls.push({ path, options });
      return { data: {}, meta: {} } as T;
    },
  };
  return { api, calls };
}

test('API 装配：写操作携 If-Match=version；password 仅在 PATCH 请求体', async () => {
  const { api, calls } = stubApi();

  await updateDeviceUser(api, 'du-1', 3, { password: 'new-pw', reason: '轮换' }, 'dev-001');
  assert.equal(calls[0]?.path, '/admin/device-users/du-1?scopeDeviceId=dev-001');
  assert.equal(calls[0]?.options.method, 'PATCH');
  assert.equal(calls[0]?.options.ifMatch, 3);
  assert.deepEqual(calls[0]?.options.body, { reason: '轮换', password: 'new-pw' });
});

test('R10 列表和旧版详情以客户名称展示归属，并分别展示账号和设备', () => {
  renderPage({ detail: { kind: 'ready', detail: DETAIL } });
  const row = screen.getByTestId('device-user-row-du-001');
  const detail = screen.getByTestId('device-user-detail');
  assert.ok(within(row).getByText('示例客户'));
  assert.ok(within(detail).getByText('示例客户'));
  assert.ok(within(detail).getByText('一号操作员'));
  assert.ok(within(detail).getByText('operator01'));
  const assignments = within(screen.getByTestId('device-user-assignments'));
  assert.ok(assignments.getByRole('columnheader', { name: '设备硬件 ID' }));
  assert.equal(assignments.queryByText('dev-001'), null);
  assert.equal(within(detail).queryByText('cust-1'), null);
});

test('R10 名称不可用时显示缺省提示，客户角色的旧版响应不读取平台目录', () => {
  const { unmount } = renderPage({
    detail: { kind: 'ready', detail: { ...DETAIL, customerName: null } },
    list: { rows: [{ ...LIST_ITEM, customerName: '权威客户名称' }] },
  });
  assert.equal(screen.getByTestId('detail-customer').textContent, '客户名称不可用');
  assert.ok(within(screen.getByTestId('device-user-row-du-001')).getByText('权威客户名称'));
  unmount();
  renderPage({
    role: 'CustomerViewer',
    fixedCustomerId: LIST_ITEM.customerId,
    detail: { kind: 'ready', detail: DETAIL },
  });
  assert.equal(screen.getByTestId('detail-customer').textContent, '客户名称不可用');
  assert.equal(within(screen.getByTestId('device-user-detail')).queryByText('示例客户'), null);
});

test('R10 旧详情请求在切换、刷新或关闭之后不得覆盖当前归属', async () => {
  type Pending = {
    signal?: AbortSignal | undefined;
    resolve: (view: DeviceUserDetailView) => void;
  };
  const requests: Pending[] = [];
  const api: ApiClient = {
    request: <T,>(_path: string, options?: ApiRequestOptions) =>
      new Promise<T>((resolve) =>
        requests.push({
          signal: options?.signal,
          resolve: (data) => resolve({ data } as T),
        }),
      ),
  };
  const { result } = renderHook(() => useDeviceUserDetail(api));
  act(() => {
    void result.current.openDetail('du-001');
  });
  act(() => {
    void result.current.openDetail('du-002');
  });
  assert.equal(requests[0]?.signal?.aborted, true);
  const second = { ...DETAIL, deviceUserId: 'du-002', customerId: 'cust-2', customerName: '客户 B' };
  await act(async () => requests[1]?.resolve(second));
  await act(async () => requests[0]?.resolve({ ...DETAIL, customerName: '客户 A' }));
  assert.deepEqual(result.current.detail, { kind: 'ready', detail: second });

  act(() => result.current.refreshDetail());
  act(() => result.current.refreshDetail());
  assert.equal(requests[2]?.signal?.aborted, true);
  const renamed = { ...second, customerName: '客户 B 更名' };
  await act(async () => requests[3]?.resolve(renamed));
  await act(async () => requests[2]?.resolve(second));
  assert.deepEqual(result.current.detail, { kind: 'ready', detail: renamed });

  act(() => result.current.refreshDetail());
  act(() => result.current.closeDetail());
  await act(async () => requests[4]?.resolve(second));
  assert.deepEqual(result.current.detail, { kind: 'none' });
});

test('R10 迟到的列表请求不会替换当前筛选及客户标签', async () => {
  const user = userEvent.setup();
  let finishSlow!: (result: { data: DeviceUserListItemView[] }) => void;
  const slowResponse = new Promise<{ data: DeviceUserListItemView[] }>((resolve) => {
    finishSlow = resolve;
  });
  let slowRequested = false;
  const api: ApiClient = {
    request: async <T,>(path: string) => {
      if (new URLSearchParams(path.split('?')[1]).get('keyword') === 'slow') {
        slowRequested = true;
        return (await slowResponse) as T;
      }
      if (new URLSearchParams(path.split('?')[1]).get('keyword') === 'fast') {
        return { data: [{ ...LIST_ITEM, activeDeviceCount: 1, customerName: '当前客户' }] } as T;
      }
      return { data: [], meta: { nextCursor: null } } as T;
    },
  };
  render(
    <DeviceUsersController
      api={api}
      session={{ username: 't04', roles: ['PlatformSuperAdmin'], customerId: null }}
      device={{
        ...p0Device,
        customer: { id: 'cust-1', name: '客户' },
        operationalStatus: 'Active',
        connectivity: 'ONLINE',
        certificate: null,
      }}
      linkedUserId={null}
    />,
  );
  const keyword = screen.getByTestId('device-user-keyword');
  const search = screen.getByTestId('device-user-search');
  await user.type(keyword, 'slow');
  await user.click(search);
  assert.equal(slowRequested, true);
  await user.clear(keyword);
  await user.type(keyword, 'fast');
  await user.click(search);
  await screen.findByText('当前客户');
  await act(async () => finishSlow({ data: [{ ...LIST_ITEM, activeDeviceCount: 1, customerName: '迟到的客户' }] }));
  assert.ok(screen.getByText('当前客户'));
  assert.equal(screen.queryByText('迟到的客户'), null);
});
