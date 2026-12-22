// @vitest-environment jsdom
/**
 * FE-18 耗材状态与更换申请页测试：
 * - 按申请时归属筛选和汇总耗材需求，联系人按设备独立查询。
 * - 联系方式：有权时按需请求；无权时展示静态说明；
 * - 申请：三段状态流程（PENDING→PROCESSING→COMPLETED/CANCELLED）；操作携带 version + 备注
 *   （complete/cancel 强制）；跳级不渲染按钮；重复创建幂等（replayed 提示）。
 */
import { afterEach, assert, test } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { ApiClientError } from '../src/api/errors.js';
import type { ApiClient, ApiRequestOptions } from '../src/api/http-client.js';
import { ConsumablesPage } from '../src/pages/consumables/ConsumablesPage.js';
import type { ConsumablesPageProps } from '../src/pages/consumables/ConsumablesPage.js';
import {
  completeConsumableRequest,
  createConsumableRequest,
  getConsumableContact,
  listConsumableStatus,
  listConsumableRequests,
  processConsumableRequest,
} from '../src/pages/consumables/consumables-api.js';
import { gateRequestAction, validateRequestNote } from '../src/pages/consumables/consumable-state.js';
import type {
  ConsumableRequestCreateResult,
  ConsumableRequestView,
  ConsumableStatusView,
  ConsumableValueView,
} from '../src/pages/consumables/types.js';

afterEach(cleanup);

function makeValue(overrides: Partial<ConsumableValueView> = {}): ConsumableValueView {
  return {
    remainingPercent: 45,
    remainingDisplay: '45%',
    stale: false,
    observedAt: '2026-09-06T03:00:00Z',
    sourceMessageId: 'msg-1',
    ...overrides,
  };
}

function makeStatus(overrides: Partial<ConsumableStatusView> = {}): ConsumableStatusView {
  return {
    deviceId: 'dev-001',
    serialNumber: 'SN-001',
    model: 'FD-100',
    alias: '厨房一号',
    lifecycleStatus: 'Active',
    site: { siteId: 'site-1', name: '总店', region: '华东', subregion: '上海' },
    connectivity: 'ONLINE',
    consumables: {
      CARBON_FILTER: makeValue({ remainingPercent: 8, remainingDisplay: '8%' }),
      BIO_ADDITIVE: makeValue({ remainingPercent: null, remainingDisplay: 'unknown', stale: true, observedAt: null }),
    },
    ...overrides,
  };
}

function makeRequest(overrides: Partial<ConsumableRequestView> = {}): ConsumableRequestView {
  return {
    requestId: 'req-001',
    serialNumber: 'SN-001',
    customerId: 'cust-1',
    deviceId: 'dev-001',
    consumableType: 'CARBON_FILTER',
    status: 'PENDING',
    source: 'ADMIN',
    requestedBy: 'admin@example.com',
    requestedAt: '2026-09-06T02:00:00Z',
    processedBy: null,
    processNote: null,
    completedAt: null,
    version: 2,
    createdAt: '2026-09-06T02:00:00Z',
    updatedAt: '2026-09-06T02:00:00Z',
    ...overrides,
  };
}

function renderPage(overrides: Partial<ConsumablesPageProps> = {}) {
  const calls = {
    statusFilters: [] as unknown[],
    requestFilters: [] as unknown[],
    created: [] as { deviceId: string; type: string; note?: string }[],
    processed: [] as { id: string; note: string | null; version: number }[],
    completed: [] as { id: string; note: string; version: number }[],
    cancelled: [] as { id: string; note: string; version: number }[],
    refreshed: 0,
  };
  const props: ConsumablesPageProps = {
    role: 'PlatformSuperAdmin',
    status: { rows: [makeStatus()] },
    statusFilter: {},
    onApplyStatusFilter: (f) => calls.statusFilters.push(f),
    onNextStatusPage: () => undefined,
    onPrevStatusPage: () => undefined,
    canReadContact: true,
    onLoadContact: async () => ({ name: '张经理', phone: '138****0000', email: 'zhang@example.com' }),
    requests: {
      rows: [
        makeRequest(),
        makeRequest({ requestId: 'req-002', status: 'PROCESSING', processedBy: 'op@example.com', version: 3 }),
        makeRequest({
          requestId: 'req-003',
          status: 'COMPLETED',
          completedAt: '2026-09-06T05:00:00Z',
          processNote: '已更换',
        }),
      ],
    },
    requestFilter: {},
    onApplyRequestFilter: (f) => calls.requestFilters.push(f),
    onLoadRequestDevices: async () => [{ value: 'dev-001', label: '设备甲（XJ-001）', serialNumber: 'XJ-001' }],
    onCreateRequest: async (deviceId, consumableType, note) => {
      calls.created.push({ deviceId, type: consumableType, ...(note !== undefined ? { note } : {}) });
      const result: ConsumableRequestCreateResult = {
        request: makeRequest({ requestId: 'req-new', deviceId }),
        replayed: false,
      };
      return result;
    },
    onProcess: async (id, note, version) => {
      calls.processed.push({ id, note, version });
      return makeRequest({ requestId: id, status: 'PROCESSING' });
    },
    onComplete: async (id, note, version) => {
      calls.completed.push({ id, note, version });
      return makeRequest({ requestId: id, status: 'COMPLETED' });
    },
    onCancel: async (id, note, version) => {
      calls.cancelled.push({ id, note, version });
      return makeRequest({ requestId: id, status: 'CANCELLED' });
    },
    onRefresh: () => {
      calls.refreshed += 1;
    },
    requestPage: 1,
    onNextRequestPage: () => undefined,
    onPrevRequestPage: () => undefined,
    onDirectoryToggle: () => undefined,
    ...overrides,
  };
  const utils = render(<ConsumablesPage {...props} />);
  return { calls, unmount: utils.unmount };
}

// ---------- 耗材列表 ----------

test('设备联系人目录保留位置、连接和硬件 ID 筛选', async () => {
  const user = userEvent.setup();
  const { calls } = renderPage();
  await user.click(screen.getByTestId('consumable-directory-toggle'));
  assert.ok(screen.getByText('华东'));
  assert.ok(screen.getByText('上海'));
  assert.ok(screen.getByText('总店'));
  // 两个表格都以入网序列号显示关联设备。
  assert.ok(within(screen.getByTestId('consumable-table')).getByText('SN-001'));
  assert.ok(within(screen.getByTestId('consumable-requests-table')).getAllByText('SN-001').length > 0);
  assert.equal(screen.queryByText('dev-001'), null);
  assert.ok(screen.getByText('厨房一号'));

  await user.type(screen.getByTestId('consumable-filter-region'), '华东');
  await user.type(screen.getByTestId('consumable-filter-subregion'), '上海');
  await user.type(screen.getByTestId('consumable-filter-site'), 'site-1');
  await user.selectOptions(screen.getByTestId('consumable-filter-connectivity'), 'OFFLINE');
  await user.type(screen.getByTestId('consumable-filter-keyword'), 'SN-001');
  assert.equal(screen.queryByTestId('consumable-filter-max'), null);
  assert.equal(document.querySelector('.consumable-bar'), null);
  assert.notMatch(screen.getByTestId('consumables-page').textContent ?? '', /%|阈值/);
  await user.type(screen.getByTestId('consumable-filter-customer'), 'cust-1');
  await user.click(screen.getByTestId('consumable-search'));
  assert.deepEqual(calls.statusFilters[0], {
    region: '华东',
    subregion: '上海',
    siteId: 'site-1',
    connectivity: 'OFFLINE',
    serialNumber: 'SN-001',
    customerId: 'cust-1',
  });

  // 重置
  await user.click(screen.getByTestId('consumable-reset'));
  assert.deepEqual(calls.statusFilters[1], {});
});

test('CP-03 汇总采用全部匹配工单，按建单位置展示，历史缺失不取当前设备站点', async () => {
  const user = userEvent.setup();
  const { calls } = renderPage({
    requestFilter: { status: 'OPEN' },
    requests: {
      rows: [
        makeRequest({ region: '华南', subregion: '深圳', siteName: '旧店' }),
        makeRequest({ requestId: 'req-unknown', consumableType: 'BIO_ADDITIVE' }),
      ],
      nextCursor: 'next',
      openCounts: { CARBON_FILTER: 37, BIO_ADDITIVE: 15 },
    },
  });
  assert.match(
    screen.getByTestId('consumable-demand-summary').textContent ?? '',
    /当前需求\s*52.*活性碳包\s*37.*特制活性菌\s*15/,
  );
  const list = within(screen.getByTestId('consumable-requests-table'));
  assert.ok(list.getByRole('row', { name: /华南.*深圳.*旧店.*SN-001/ }));
  assert.ok(list.getByText('活性碳包'));
  assert.ok(list.getByText('特制活性菌'));
  assert.equal(list.getAllByText('未知').length, 3);
  assert.equal(list.queryByText('总店'), null);
  await user.type(screen.getByTestId('request-filter-region'), ' 华南 ');
  await user.type(screen.getByTestId('request-filter-device'), 'SN');
  await user.selectOptions(screen.getByTestId('request-filter-type'), 'CARBON_FILTER');
  await user.click(screen.getByTestId('request-filter-search'));
  assert.deepEqual(calls.requestFilters[0], {
    region: '华南',
    subregion: null,
    siteId: null,
    serialNumber: 'SN',
    consumableType: 'CARBON_FILTER',
    status: 'OPEN',
  });
  await user.click(screen.getByTestId('request-filter-reset'));
  assert.deepEqual(calls.requestFilters[1], { status: 'OPEN' });
});

test('联系方式：列表零 PII，点击后才请求独立端点；403 不显示号码', async () => {
  const user = userEvent.setup();
  const requested: string[] = [];
  const { unmount } = renderPage({
    onLoadContact: async (deviceId) => {
      requested.push(deviceId);
      return { name: '张经理', phone: '138****0000', email: 'zhang@example.com' };
    },
  });
  // 初始不显示号码
  assert.ok(!(document.body.textContent ?? '').includes('138****0000'));
  assert.deepEqual(requested, []);
  await user.click(screen.getByTestId('consumable-directory-toggle'));
  await user.click(screen.getByTestId('consumable-contact-dev-001'));
  assert.ok((await screen.findByTestId('consumable-contact-info-dev-001')).textContent?.includes('138****0000'));
  assert.deepEqual(requested, ['dev-001']);
  unmount();

  renderPage({
    role: 'PlatformOperator',
    onLoadContact: async () => {
      throw new ApiClientError(403, 'FORBIDDEN', 'forbidden', 'req-contact');
    },
  });
  await user.click(screen.getByTestId('consumable-directory-toggle'));
  await user.click(screen.getByTestId('consumable-contact-dev-001'));
  assert.ok(await screen.findByTestId('error-forbidden'));
  assert.ok(!(document.body.textContent ?? '').includes('138****0000'));
});

test('无联系方式读取权限时显示静态说明且不请求', async () => {
  const requested: string[] = [];
  renderPage({
    role: 'CustomerViewer',
    canReadContact: false,
    onLoadContact: async (deviceId) => {
      requested.push(deviceId);
      return { name: 'Fixture contact', phone: null, email: null };
    },
  });
  await userEvent.setup().click(screen.getByTestId('consumable-directory-toggle'));
  const row = within(screen.getByTestId('consumable-table')).getByRole('row', { name: /SN-001/ });
  assert.ok(within(row).getByText('无权限查看联系方式'));
  assert.equal(within(row).queryByRole('button', { name: '联系方式' }), null);
  assert.equal(within(row).queryByTestId('consumable-contact-info-dev-001'), null);
  assert.deepEqual(requested, []);
});

test('CP-03 无待处理需求时不从低余量生成工单，历史查询独立', async () => {
  const user = userEvent.setup();
  const { calls } = renderPage({
    requestFilter: { status: 'OPEN' },
    requests: { rows: [], openCounts: { CARBON_FILTER: 0, BIO_ADDITIVE: 0 } },
  });
  assert.ok(screen.getByText('无待处理需求'));
  await user.selectOptions(screen.getByTestId('request-filter-status'), '');
  await user.click(screen.getByTestId('request-filter-search'));
  assert.equal((calls.requestFilters[0] as { status: null }).status, null);
});

test('联系人 API 仅在显式调用时访问单设备端点', async () => {
  const calls: string[] = [];
  const api = {
    request: async (path: string) => {
      calls.push(path);
      return { data: { name: 'N', phone: 'P', email: 'E' } };
    },
  } as unknown as ApiClient;
  assert.deepEqual(calls, []);
  assert.equal((await getConsumableContact(api, 'dev/1')).phone, 'P');
  assert.deepEqual(calls, ['/admin/consumables/dev%2F1/contact']);
});

// ---------- 更换申请 ----------

test('申请列表：申请时间/状态列；三段状态流程动作按矩阵渲染（终态无按钮）', () => {
  renderPage();
  assert.ok(screen.getByTestId('consumable-request-status-req-001').textContent?.includes('待处理'));
  assert.ok(screen.getByTestId('consumable-request-status-req-002').textContent?.includes('处理中'));
  assert.ok(screen.getByTestId('consumable-request-status-req-003').textContent?.includes('已完成'));
  // PENDING：处理/取消（无完成——跳级不渲染）
  assert.ok(screen.getByTestId('consumable-process-req-001'));
  assert.equal(screen.queryByTestId('consumable-complete-req-001'), null);
  // PROCESSING：完成/取消
  assert.ok(screen.getByTestId('consumable-complete-req-002'));
  assert.equal(screen.queryByTestId('consumable-process-req-002'), null);
  // COMPLETED：终态无动作
  assert.equal(screen.queryByTestId('consumable-process-req-003'), null);
  assert.equal(screen.queryByTestId('consumable-complete-req-003'), null);
  assert.equal(screen.queryByTestId('consumable-cancel-req-003'), null);
  assert.ok(gateRequestAction('complete', 'PENDING', 'PlatformOperator')?.includes('不允许'));
});

test('处理→完成全流程：操作携带 version + 备注（complete 强制备注）', async () => {
  const user = userEvent.setup();
  const { calls } = renderPage();
  // 处理（备注可选）
  await user.click(screen.getByTestId('consumable-process-req-001'));
  await user.click(screen.getByTestId('consumable-action-submit'));
  assert.deepEqual(calls.processed, [{ id: 'req-001', note: null, version: 2 }]);

  // 完成（备注强制）
  await user.click(screen.getByTestId('consumable-complete-req-002'));
  const submit = screen.getByTestId('consumable-action-submit') as HTMLButtonElement;
  assert.equal(submit.disabled, true);
  assert.ok(screen.getByTestId('consumable-action-note-error').textContent?.includes('必填'));
  await user.type(screen.getByTestId('consumable-action-note'), '已更换碳包');
  await user.click(screen.getByTestId('consumable-action-submit'));
  assert.deepEqual(calls.completed, [{ id: 'req-002', note: '已更换碳包', version: 3 }]);
  assert.equal(validateRequestNote('', true)?.includes('必填'), true);
  assert.equal(validateRequestNote('ok', false), null);
});

test('R20 阶段备注分别标记，审计恢复与未确认历史文本可辨认', () => {
  renderPage({
    requests: {
      rows: [
        makeRequest({
          requestId: 'cancelled-with-notes',
          status: 'CANCELLED',
          processNote: '取消详情',
          stageNotes: {
            request: { note: '申请详情', source: 'AUDIT', auditId: 'audit-request' },
            processing: { note: '处理详情', source: 'RECORDED' },
            cancellation: { note: '取消详情', source: 'RECORDED' },
            legacy: ['无法确认阶段的旧值'],
          },
        }),
        makeRequest({ requestId: 'old-response', status: 'COMPLETED', processNote: '旧 API 文本' }),
      ],
    },
  });
  const notes = screen.getByTestId('consumable-request-notes-cancelled-with-notes');
  assert.deepEqual(
    [...notes.querySelectorAll('dt')].map((label) => label.textContent),
    ['申请备注 (审计恢复)', '处理备注', '取消备注', '历史备注（阶段未确认）'],
  );
  assert.deepEqual(
    [...notes.querySelectorAll('dd')].map((note) => note.textContent),
    ['申请详情', '处理详情', '取消详情', '无法确认阶段的旧值'],
  );
  const old = screen.getByTestId('consumable-request-notes-old-response');
  assert.ok(old.textContent?.includes('历史备注（阶段未确认）'));
  assert.ok(old.textContent?.includes('旧 API 文本'));
  assert.equal(screen.queryByTestId('consumable-cancel-cancelled-with-notes'), null);
});

test.each(['VERSION_CONFLICT', 'CONFLICT'])('R20 工单确认对话框遇到 %s 后可刷新回源', async (code) => {
  const user = userEvent.setup();
  let calls = 0;
  const { calls: pageCalls } = renderPage({
    onComplete: async () => {
      calls += 1;
      throw new ApiClientError(409, code, 'version changed', 't05-version');
    },
  });
  await user.click(screen.getByTestId('consumable-complete-req-002'));
  const dialog = screen.getByTestId('consumable-action-form');
  await user.type(within(dialog).getByTestId('consumable-action-note'), '完成说明');
  const submit = within(dialog).getByTestId('consumable-action-submit') as HTMLButtonElement;
  await user.click(submit);
  const refresh = await within(dialog).findByRole('button', { name: '刷新' });
  assert.equal(submit.disabled, true);
  await user.click(refresh);
  assert.equal(calls, 1);
  assert.equal(pageCalls.refreshed, 1);
  assert.equal(screen.queryByTestId('consumable-action-form'), null);
});

test('R20 取消确认要求独立原因，成功后说明已取消', async () => {
  const user = userEvent.setup();
  const { calls } = renderPage();
  await user.click(screen.getByTestId('consumable-cancel-req-002'));
  const dialog = screen.getByTestId('consumable-action-form');
  const submit = within(dialog).getByTestId('consumable-action-submit') as HTMLButtonElement;
  assert.equal(submit.disabled, true);
  assert.ok(dialog.textContent?.includes('工单将关闭'));
  await user.type(within(dialog).getByLabelText('取消原因（必填）'), '重复申请转为取消');
  await user.click(submit);
  assert.deepEqual(calls.cancelled, [{ id: 'req-002', note: '重复申请转为取消', version: 3 }]);
  assert.ok((await screen.findByTestId('action-notice')).textContent?.includes('取消原因已保存'));
});

test('创建申请：成功提示；开放申请重复创建幂等（replayed 提示）', async () => {
  const user = userEvent.setup();
  let replay = false;
  const { calls } = renderPage({
    onCreateRequest: async (deviceId, consumableType, note) => {
      calls.created.push({ deviceId, type: consumableType, ...(note !== undefined ? { note } : {}) });
      return { request: makeRequest({ requestId: 'req-open', deviceId }), replayed: replay };
    },
  });
  await user.click(screen.getByTestId('consumable-request-create-open'));
  await user.selectOptions(screen.getByTestId('consumable-create-device'), 'dev-001');
  await user.selectOptions(screen.getByTestId('consumable-create-type'), 'CARBON_FILTER');
  await user.click(screen.getByTestId('consumable-create-submit'));
  let notice = await screen.findByTestId('action-notice');
  assert.ok(notice.textContent?.includes('已创建'));

  replay = true;
  await user.click(screen.getByTestId('consumable-request-create-open'));
  await user.selectOptions(screen.getByTestId('consumable-create-device'), 'dev-001');
  await user.selectOptions(screen.getByTestId('consumable-create-type'), 'CARBON_FILTER');
  await user.click(screen.getByTestId('consumable-create-submit'));
  notice = await screen.findByTestId('action-notice');
  assert.ok(notice.textContent?.includes('幂等返回现有记录'));
});

test.each([
  [404, 'NOT_FOUND'],
  [409, 'CONFLICT'],
  [403, 'FORBIDDEN'],
] as const)('CMP-19 服务端拒绝设备（%s）时，提示在字段旁并阻止原选项重提', async (status, code) => {
  const user = userEvent.setup();
  let writes = 0;
  renderPage({
    onCreateRequest: async () => {
      writes += 1;
      throw new ApiClientError(status, code, 'fixture rejection');
    },
  });
  await user.click(screen.getByTestId('consumable-request-create-open'));
  const select = screen.getByTestId('consumable-create-device') as HTMLSelectElement;
  const submit = screen.getByTestId('consumable-create-submit') as HTMLButtonElement;
  await user.selectOptions(screen.getByTestId('consumable-create-type'), 'CARBON_FILTER');
  assert.ok(submit.disabled);
  await user.selectOptions(select, 'dev-001');
  await user.click(submit);
  assert.ok(await screen.findByTestId('consumable-device-error'));
  assert.equal(select.getAttribute('aria-invalid'), 'true');
  assert.equal(select.value, '');
  assert.equal(select.querySelector('option[value="dev-001"]'), null);
  assert.ok(submit.disabled);
  assert.equal(writes, 1);
});

test('非法跳级/漂移：409 错误呈现；写权限门控（Viewer 按钮禁用）', async () => {
  const user = userEvent.setup();
  const { unmount } = renderPage({
    onProcess: async () => {
      throw new ApiClientError(409, 'CONFLICT', '非法状态迁移（跳级/重复处理）', 'req-x');
    },
  });
  await user.click(screen.getByTestId('consumable-process-req-001'));
  await user.click(screen.getByTestId('consumable-action-submit'));
  const error = await screen.findByTestId('error-generic');
  assert.ok(error.textContent?.includes('非法状态迁移'));
  unmount();

  renderPage({ role: 'CustomerViewer' });
  const button = screen.getByTestId('consumable-process-req-001') as HTMLButtonElement;
  assert.equal(button.disabled, true);
  assert.ok(button.title.includes('device:write'));
});

// ---------- API 装配 ----------

function stubApi(): { api: ApiClient; calls: { path: string; options: ApiRequestOptions }[] } {
  const calls: { path: string; options: ApiRequestOptions }[] = [];
  const api: ApiClient = {
    request: async <T,>(path: string, options: ApiRequestOptions = {}) => {
      calls.push({ path, options });
      return { data: { replayed: true }, meta: { nextCursor: 'cursor-2' } } as T;
    },
  };
  return { api, calls };
}

test('API 装配：查询串；状态迁移 If-Match 与请求体', async () => {
  const { api, calls } = stubApi();
  const page = await listConsumableStatus(
    api,
    {
      region: '华东',
      connectivity: 'ONLINE',
    },
    { cursor: 'cursor-1', limit: 25 },
  );
  assert.equal(
    calls[0]?.path,
    '/admin/consumables?region=%E5%8D%8E%E4%B8%9C&connectivity=ONLINE&cursor=cursor-1&limit=25',
  );
  assert.equal(page.nextCursor, 'cursor-2');

  await createConsumableRequest(api, 'dev-1', 'BIO_ADDITIVE', '备注');
  assert.equal(calls[1]?.path, '/admin/consumable-requests');
  assert.deepEqual(calls[1]?.options.body, { deviceId: 'dev-1', consumableType: 'BIO_ADDITIVE', note: '备注' });

  await processConsumableRequest(api, 'req-1', null, 2);
  assert.equal(calls[2]?.path, '/admin/consumable-requests/req-1/process');
  assert.equal(calls[2]?.options.ifMatch, 2);
  assert.deepEqual(calls[2]?.options.body, {});

  await completeConsumableRequest(api, 'req-1', '已更换', 3);
  const result = await listConsumableRequests(
    api,
    { status: 'OPEN', region: 'Z', consumableType: 'BIO_ADDITIVE' },
    { cursor: 'after', limit: 50 },
  );
  assert.equal(
    calls[4]?.path,
    '/admin/consumable-requests?status=OPEN&region=Z&consumableType=BIO_ADDITIVE&cursor=after&limit=50',
  );
  assert.equal(result.nextCursor, 'cursor-2');
  assert.equal(calls[3]?.options.ifMatch, 3);
  assert.deepEqual(calls[3]?.options.body, { note: '已更换' });
});
