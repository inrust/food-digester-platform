// @vitest-environment jsdom
import { afterEach, assert, test } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { ForbiddenError } from '../src/api/errors.js';
import { DeviceCommandActions } from '../src/components/DeviceCommandActions.js';
import { createDashboardCommandSubmitter } from '../src/pages/dashboard/dashboard-api.js';
import { DashboardPage } from '../src/pages/dashboard/DashboardPage.js';
import type { DashboardPageState } from '../src/pages/dashboard/DashboardPage.js';
import { licenseDistributionText, quickActionsOf, signalText } from '../src/pages/dashboard/dashboard-state.js';
import type { CommandActionView, DashboardOverviewView, DeviceCardView } from '../src/pages/dashboard/types.js';

afterEach(cleanup);

const ALL_ALLOWED: CommandActionView[] = [
  { command: 'START', allowed: true, denyReason: null },
  { command: 'STOP', allowed: true, denyReason: null },
  { command: 'REBOOT', allowed: true, denyReason: null },
];

function makeCard(index: number, overrides: Partial<DeviceCardView> = {}): DeviceCardView {
  const id = `dev-${String(index).padStart(3, '0')}`;
  return {
    deviceId: id,
    serialNumber: `SN-2026-${String(index).padStart(3, '0')}`,
    alias: index % 2 === 0 ? null : `门店${index}号机`,
    model: 'FD-100',
    lifecycleStatus: 'Active',
    operationalStatus: 'Active',
    connectivity: index % 3 === 0 ? 'OFFLINE' : 'ONLINE',
    licenseStatus: 'Active',
    firmwareVersion: `v2.3.${index}`,
    signalStrength: -60 - index,
    networkType: '4G',
    consumableDemand:
      index === 1
        ? [
            { consumableType: 'CARBON_FILTER', status: 'PENDING' },
            { consumableType: 'BIO_ADDITIVE', status: 'PROCESSING' },
          ]
        : [],
    consumables: [
      { consumableType: 'CARBON_FILTER', remainingPercent: 90 - index, stale: false },
      { consumableType: 'BIO_ADDITIVE', remainingPercent: index === 2 ? null : 50 + index, stale: index === 2 },
    ],
    capabilities: {
      schemaVersion: '1.0',
      commands: ALL_ALLOWED,
      ota: { allowed: true, denyReason: null },
    },
    ...overrides,
  };
}

function makeOverview(): DashboardOverviewView {
  return {
    generatedAt: '2026-09-06T04:00:00Z',
    sections: {
      summary: { status: 'READY', errorCode: null, requestId: 'req-dashboard', dataUpdatedAt: '2026-09-06T04:00:00Z' },
      latestAlarms: {
        status: 'READY',
        errorCode: null,
        requestId: 'req-dashboard',
        dataUpdatedAt: '2026-09-06T04:00:00Z',
      },
      deviceCards: {
        status: 'READY',
        errorCode: null,
        requestId: 'req-dashboard',
        dataUpdatedAt: '2026-09-06T04:00:00Z',
      },
    },
    contracts: { effectiveTotal: 3 },
    devices: {
      total: 10,
      online: 7,
      onlineRatePct: 70,
      licenseDistribution: { Active: 8, Expired: 1, NONE: 1 },
    },
    esgToday: { summaryDate: '2026-09-06', carbonReductionKg: 238.5, powerConsumptionKwh: 342, feedingWeightKg: 1240 },
    latestAlarms: [
      {
        alarmId: 'alm-1',
        deviceId: 'dev-002',
        customerId: 'cust-1',
        code: 'CONSUMABLE_LOW',
        severity: 'WARNING',
        status: 'ACTIVE',
        detectedTime: '2026-09-06T03:00:00Z',
      },
    ],
    deviceCards: Array.from({ length: 10 }, (_, i) => makeCard(i + 1)),
    deviceCardPage: { pageNumber: 1, pageSize: 10, totalPages: 1, totalDevices: 10 },
  };
}

function renderPage(state: DashboardPageState) {
  const submitted: [string, string][] = [];
  const navigated: string[] = [];
  const utils = render(
    <DashboardPage
      state={state}
      customerId={null}
      deviceListPath="/devices/groups"
      onRefresh={() => {}}
      onDevicePageChange={() => {}}
      onSubmitCommand={async (deviceId, command) => {
        submitted.push([deviceId, command]);
        return { commandId: 'cmd-1', status: 'AUTHORIZED' };
      }}
      onNavigate={(path) => navigated.push(path)}
    />,
  );
  return { ...utils, submitted, navigated };
}

test('10 设备 Fixture：全部指标与卡片值一致', () => {
  const overview = makeOverview();
  renderPage({ status: 'ready', overview });

  assert.equal(screen.getByTestId('metric-contracts').textContent?.includes('3'), true);
  const devices = screen.getByTestId('metric-devices');
  assert.ok(devices.textContent?.includes('10'));
  assert.ok(devices.textContent?.includes('授权有效 8'));
  assert.ok(devices.textContent?.includes('已到期 1'));
  assert.ok(devices.textContent?.includes('无状态 1'));
  assert.ok(screen.getByTestId('metric-online').textContent?.includes('在线率 70%'));
  assert.ok(screen.getByTestId('metric-carbon').textContent?.includes('238.500千克'));
  assert.ok(screen.getByTestId('metric-energy').textContent?.includes('342.000 kWh'));
  assert.ok(screen.getByTestId('metric-feeding').textContent?.includes('1,240.000千克'));
  // 时间窗口/单位/数据时间可见
  assert.ok(screen.getByTestId('dashboard-baseline').textContent?.includes('2026-09-06'));

  // 10 张卡片，字段与 fixture 一致
  assert.equal(document.querySelectorAll('.device-card').length, 10);
  const card1 = screen.getByTestId('device-card-dev-001');
  assert.ok(card1.textContent?.includes('门店1号机'));
  assert.ok(card1.textContent?.includes('SN-2026-001'));
  assert.ok(card1.textContent?.includes('v2.3.1'));
  assert.equal(card1.querySelector('[data-axis="license"]')?.getAttribute('data-value'), 'unknown');
  assert.ok(card1.textContent?.includes('4G · 信号 -61'));
  const demand = within(card1).getByTestId('consumable-demand');
  assert.match(demand.textContent ?? '', /碳包待处理.*活性菌处理中/);
  assert.notMatch(demand.textContent ?? '', /%/);
  assert.equal(card1.querySelector('[role="progressbar"]'), null);

  // 无别名卡片回退 SN 显示
  const card4 = screen.getByTestId('device-card-dev-004');
  assert.ok(card4.querySelector('.name')?.textContent?.includes('SN-2026-004'));
});

test('CP-03 空申请与取数失败分别提示，不按历史余量推算', () => {
  const overview = makeOverview();
  const { consumableDemand: ignored, ...missing } = makeCard(3);
  assert.deepEqual(ignored, []);
  renderPage({ status: 'ready', overview: { ...overview, deviceCards: [makeCard(2), missing] } });
  assert.equal(
    within(screen.getByTestId('device-card-dev-002')).getByTestId('consumable-demand').textContent,
    '无待处理需求',
  );
  assert.equal(
    within(screen.getByTestId('device-card-dev-003')).getByTestId('consumable-demand').textContent,
    '需求暂不可用',
  );
});

test('denyReason 展示：状态门拒绝的动作禁用且原因可见', () => {
  const overview = makeOverview();
  const denied: CommandActionView[] = [
    { command: 'START', allowed: false, denyReason: 'DEVICE_SUSPENDED_RESTRICTED' },
    { command: 'STOP', allowed: true, denyReason: null },
    { command: 'REBOOT', allowed: false, denyReason: 'FORBIDDEN' },
  ];
  const modified: DashboardOverviewView = {
    ...overview,
    deviceCards: overview.deviceCards.map((card, i) =>
      i === 2 ? { ...card, capabilities: { ...card.capabilities, commands: denied } } : card,
    ),
  };
  renderPage({ status: 'ready', overview: modified });

  const startButton = screen.getByTestId('action-START-dev-003') as HTMLButtonElement;
  assert.ok(startButton.disabled);
  assert.equal(screen.getByTestId('deny-START-dev-003').textContent, '设备已停用（受限）');
  assert.equal(screen.getByTestId('deny-REBOOT-dev-003').textContent, '无操作权限');
  assert.ok(!(screen.getByTestId('action-STOP-dev-003') as HTMLButtonElement).disabled);
});

test('命令提交：确认后调用提交器并显示 Pending（非“成功”）', async () => {
  const user = userEvent.setup();
  const { submitted } = renderPage({ status: 'ready', overview: makeOverview() });

  await user.click(screen.getByTestId('action-START-dev-001'));
  // 确认对话框出现（非原生 confirm）
  const dialog = screen.getByRole('dialog', { name: '确认启动' });
  assert.ok(dialog.textContent?.includes('不代表设备已执行成功'));
  await user.click(screen.getByRole('button', { name: '确认下发' }));

  await waitFor(() => {
    assert.deepEqual(submitted, [['dev-001', 'START']]);
  });
  const result = screen.getByTestId('command-result-dev-001');
  assert.ok(result.textContent?.includes('Pending'));
  assert.ok(!result.textContent?.includes('成功'));
});

test('OTA 升级入口跳转 /ota/campaigns（不直接推送单设备）', async () => {
  const user = userEvent.setup();
  const { navigated } = renderPage({ status: 'ready', overview: makeOverview() });
  await user.click(screen.getByTestId('action-upgrade-dev-001'));
  assert.deepEqual(navigated, ['/ota/campaigns']);
});

test('空数据可读：0 指标与空列表均有明确空态', () => {
  const empty: DashboardOverviewView = {
    generatedAt: '2026-09-06T04:00:00Z',
    sections: makeOverview().sections,
    contracts: { effectiveTotal: 0 },
    devices: { total: 0, online: 0, onlineRatePct: 0, licenseDistribution: {} },
    esgToday: { summaryDate: '2026-09-06', carbonReductionKg: 0, powerConsumptionKwh: 0, feedingWeightKg: 0 },
    latestAlarms: [],
    deviceCards: [],
    deviceCardPage: { pageNumber: 1, pageSize: 10, totalPages: 1, totalDevices: 0 },
  };
  renderPage({ status: 'ready', overview: empty });
  assert.ok(screen.getByTestId('metric-contracts').textContent?.includes('0'));
  assert.ok(screen.getByTestId('metric-devices').textContent?.includes('—'));
  assert.equal(screen.getByTestId('alarms-empty').textContent, '暂无活动告警');
  assert.equal(screen.getByTestId('devices-empty').textContent, '暂无设备');
  assert.equal(screen.queryByRole('navigation', { name: '设备预览' }), null);
});

test('区块部分失败独立降级，不遮蔽仍可用告警与设备卡片', () => {
  const overview = makeOverview();
  renderPage({
    status: 'ready',
    overview: {
      ...overview,
      sections: {
        ...overview.sections,
        summary: {
          status: 'ERROR',
          errorCode: 'DASHBOARD_SECTION_UNAVAILABLE',
          requestId: 'req-partial',
          dataUpdatedAt: null,
        },
      },
    },
  });
  assert.equal(screen.queryByTestId('metric-contracts'), null);
  assert.ok(screen.getByRole('alert').textContent?.includes('req-partial'));
  assert.ok(screen.getByTestId('alarm-alm-1'));
  assert.equal(screen.getByTestId('device-preview-count').textContent, '已显示 10 台。');
  assert.equal(document.querySelectorAll('.device-card').length, 10);
});

test('离线或无 OTA entitlement 时升级入口失败关闭', () => {
  const overview = makeOverview();
  const first = overview.deviceCards[0]!;
  renderPage({
    status: 'ready',
    overview: {
      ...overview,
      deviceCards: [
        {
          ...first,
          connectivity: 'OFFLINE',
          capabilities: { ...first.capabilities, ota: { allowed: false, denyReason: 'DEVICE_OFFLINE' } },
        },
      ],
    },
  });
  assert.ok((screen.getByTestId('action-upgrade-dev-001') as HTMLButtonElement).disabled);
});

test('加载态与错误态（403 无权）', () => {
  const { unmount } = renderPage({ status: 'loading' });
  assert.equal(screen.getByRole('status').textContent, '加载中…');
  unmount();

  renderPage({ status: 'error', error: new ForbiddenError('FORBIDDEN', 'denied', 'req-1') });
  assert.ok(screen.getByTestId('error-forbidden').textContent?.includes('无权访问'));
});

// ---------- 纯逻辑 ----------

test('quickActionsOf：服务端目录缺失按 UNKNOWN_COMMAND 失败关闭', () => {
  const models = quickActionsOf([{ command: 'START', allowed: true, denyReason: null }]);
  assert.deepEqual(
    models.map((m) => [m.command, m.allowed, m.denyReason]),
    [
      ['START', true, null],
      ['STOP', false, 'UNKNOWN_COMMAND'],
      ['REBOOT', false, 'UNKNOWN_COMMAND'],
    ],
  );
});

test('licenseDistributionText / signalText', () => {
  assert.equal(licenseDistributionText({ Active: 2, NONE: 1 }), '授权有效 2 · 无状态 1');
  assert.equal(licenseDistributionText({}), '—');
  assert.equal(signalText('4G', -75), '4G · 信号 -75');
  assert.equal(signalText(null, null), '— · 信号 —');
});

test('CP-07 总览区分缺少授权和角色限制，提交失败显示请求编号', async () => {
  const user = userEvent.setup();
  const submit = createDashboardCommandSubmitter(
    {
      async request(_path, options) {
        assert.equal(options?.idempotencyKey, 'cp07-12');
        assert.deepEqual(options?.body, { command: 'START', timeoutSec: 300, commandId: 'CP07-12' });
        throw new ForbiddenError('REMOTE_CONTROL_ENTITLEMENT_REQUIRED', 'masked', 'req-dashboard-07');
      },
    },
    { newIdempotencyKey: () => 'cp07-12' },
  );
  render(
    <DeviceCommandActions
      deviceId="device"
      serialNumber="SN07"
      actions={[
        { command: 'START', allowed: true, denyReason: null },
        { command: 'STOP', allowed: false, denyReason: 'REMOTE_CONTROL_ENTITLEMENT_REQUIRED' },
        { command: 'REBOOT', allowed: false, denyReason: 'FORBIDDEN' },
      ]}
      onSubmit={submit}
    />,
  );
  assert.include(screen.getByTestId('deny-STOP-device').textContent!, '远程控制授权');
  assert.equal(screen.getByTestId('deny-REBOOT-device').textContent, '无操作权限');
  await user.click(screen.getByTestId('action-START-device'));
  await user.click(screen.getByRole('button', { name: '确认下发' }));
  const failure = await screen.findByTestId('command-error-device');
  assert.include(failure.textContent!, '远程控制授权');
  assert.include(failure.textContent!, 'req-dashboard-07');
});
