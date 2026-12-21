// @vitest-environment jsdom
import { afterEach, assert, test } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { ApiClientError } from '../src/api/errors.js';
import type { ApiClient } from '../src/api/http-client.js';
import { DeviceGroupsController } from '../src/app/controllers.js';
import { OnboardingReviewPanel } from '../src/pages/onboarding/OnboardingReviewPanel.js';
import type { OnboardingReviewPanelProps } from '../src/pages/onboarding/OnboardingReviewPanel.js';
import { isReviewable } from '../src/pages/onboarding/onboarding-state.js';
import type { OnboardingRequestView } from '../src/pages/onboarding/types.js';

afterEach(cleanup);

function makeRequest(overrides: Partial<OnboardingRequestView> = {}): OnboardingRequestView {
  return {
    requestId: 'req-1',
    serialNumber: 'SN-2026-001',
    submittedBy: 'DEVICE:SN-2026-001',
    model: 'FD-100',
    hardwareVersion: 'HW-1.2',
    manufacturer: 'BioNexa',
    manufactureDate: '2026-08-01',
    status: 'PENDING',
    rejectReason: null,
    reviewedBy: null,
    reviewedAt: null,
    version: 1,
    createdAt: '2026-09-05T02:00:00Z',
    certificateProvisioningStatus: 'NOT_STARTED',
    ...overrides,
  };
}

function renderPanel(overrides: Partial<OnboardingReviewPanelProps> = {}) {
  const calls = {
    approved: [] as OnboardingRequestView[],
    rejected: [] as { request: OnboardingRequestView; reason: string }[],
    navigated: [] as string[],
  };
  const props: OnboardingReviewPanelProps = {
    activeStatus: 'PENDING',
    onFilterStatus: () => {},
    list: { rows: [makeRequest()], nextCursor: null },
    onLoadMore: () => {},
    onRefresh: () => {},
    detail: { kind: 'ready', request: makeRequest() },
    onSelect: () => {},
    onCloseDetail: () => {},
    canReview: true,
    onApprove: async (request) => {
      calls.approved.push(request);
      return { ...request, status: 'APPROVED' };
    },
    onReject: async (request, reason) => {
      calls.rejected.push({ request, reason });
      return { ...request, status: 'REJECTED', rejectReason: reason };
    },
    onReset: async () => {},
    onNavigate: (path) => calls.navigated.push(path),
    ...overrides,
  };
  const utils = render(<OnboardingReviewPanel {...props} />);
  return { ...calls, unmount: utils.unmount };
}

test('列表与状态筛选：PENDING/APPROVED/REJECTED/TIMED_OUT 标签与状态列', () => {
  renderPanel({
    list: {
      rows: [
        makeRequest(),
        makeRequest({ requestId: 'req-2', status: 'APPROVED' }),
        makeRequest({ requestId: 'req-3', status: 'REJECTED' }),
        makeRequest({ requestId: 'req-4', status: 'TIMED_OUT' }),
      ],
      nextCursor: null,
    },
  });
  assert.equal(screen.getByTestId('tab-PENDING').textContent, '待审批');
  assert.equal(screen.getByTestId('tab-APPROVED').textContent, '已通过');
  assert.equal(screen.getByTestId('tab-REJECTED').textContent, '已拒绝');
  assert.equal(screen.getByTestId('tab-TIMED_OUT').textContent, '已超时');
  assert.equal(screen.getByTestId('status-req-1').textContent, '待审批');
  assert.equal(screen.getByTestId('status-req-2').textContent, '已通过');
  assert.equal(screen.getByTestId('status-req-3').textContent, '已拒绝');
  assert.equal(screen.getByTestId('status-req-4').textContent, '已超时');
});

test('详情：设备资料与申请信息完整；REJECTED 显示拒绝原因', () => {
  renderPanel({
    detail: {
      kind: 'ready',
      request: makeRequest({
        status: 'REJECTED',
        rejectReason: '资料不符',
        reviewedBy: 'admin-1',
        reviewedAt: '2026-09-05T03:00:00Z',
      }),
    },
  });
  const detail = screen.getByTestId('request-detail');
  for (const text of ['SN-2026-001', 'FD-100', 'HW-1.2', 'BioNexa', '2026-08-01']) {
    assert.ok(detail.textContent?.includes(text), `详情缺少 ${text}`);
  }
  assert.equal(screen.getByTestId('detail-status').textContent, '已拒绝');
  assert.equal(screen.getByTestId('detail-reject-reason').textContent, '资料不符');
});

test('CSR 申请详情展示公钥指纹供管理员线下核验', () => {
  const fingerprint = 'a'.repeat(64);
  renderPanel({ detail: { kind: 'ready', request: makeRequest({ publicKeyFingerprint: fingerprint }) } });
  assert.equal(screen.getByTestId('detail-csr-fingerprint').textContent, fingerprint);
});

test('主板复用审批显示原整机和本次申请指纹，仅旧版放行展示生产记录', () => {
  const fingerprint = 'b'.repeat(64);
  for (const productionRecord of [null, 'BUILD-B-01']) {
    const request = makeRequest({
      publicKeyFingerprint: fingerprint,
      boardReuse: { sourceDeviceId: 'previous-unit', productionRecord },
    });
    const { unmount } = renderPanel({ detail: { kind: 'ready', request } });
    assert.ok(screen.getByText('previous-unit'));
    assert.equal(screen.getByTestId('detail-csr-fingerprint').textContent, fingerprint);
    assert.ok(screen.getByTestId('approve-button'));
    if (productionRecord) assert.ok(screen.getByText(productionRecord));
    else assert.isNull(screen.queryByText('新整机生产记录编号'));
    unmount();
  }
});

test('详情：TIMED_OUT 显示超时状态与原因且不可审批', () => {
  renderPanel({
    detail: {
      kind: 'ready',
      request: makeRequest({ status: 'TIMED_OUT', rejectReason: '审批等待超过 30 分钟' }),
    },
  });
  assert.equal(screen.getByTestId('detail-status').textContent, '已超时');
  assert.equal(screen.getByTestId('detail-reject-reason').textContent, '审批等待超过 30 分钟');
  assert.equal(screen.queryByTestId('approve-button'), null);
  assert.equal(screen.queryByTestId('reject-button'), null);
});

test('权限门控：仅 canReview（SuperAdmin）且 PENDING 显示审批操作', () => {
  const { unmount } = renderPanel({ canReview: false });
  assert.equal(screen.queryByTestId('approve-button'), null);
  assert.equal(screen.queryByTestId('reject-button'), null);
  unmount();

  renderPanel({ canReview: true, detail: { kind: 'ready', request: makeRequest({ status: 'APPROVED' }) } });
  assert.equal(screen.queryByTestId('approve-button'), null);
  assert.equal(screen.queryByTestId('reject-button'), null);
});

test('批准：确认后提交并跳转设备详情（携带序列号，不伪造设备记录）', async () => {
  const user = userEvent.setup();
  const calls = renderPanel();
  await user.click(screen.getByTestId('approve-button'));
  await user.click(screen.getByRole('button', { name: '确认批准' }));
  await waitFor(() => {
    assert.equal(calls.approved.length, 1);
  });
  assert.equal(calls.approved[0]?.version, 1);
  assert.deepEqual(calls.navigated, ['/devices/manage?serialNumber=SN-2026-001']);
});

test('主板复用批准后和从已批准记录进入业务分配时，均定位本次申请的整机 ID', async () => {
  const user = userEvent.setup();
  const pending = makeRequest({ boardReuse: { sourceDeviceId: 'old-unit', productionRecord: null } });
  const approved = { ...pending, status: 'APPROVED' as const, deviceId: 'new-unit' };
  const path = '/devices/manage?serialNumber=SN-2026-001&deviceId=new-unit';
  const first = renderPanel({
    detail: { kind: 'ready', request: pending },
    onApprove: async () => approved,
  });
  await user.click(screen.getByTestId('approve-button'));
  await user.click(screen.getByRole('button', { name: '确认批准' }));
  await waitFor(() => assert.deepEqual(first.navigated, [path]));
  first.unmount();
  const history = renderPanel({ detail: { kind: 'ready', request: approved } });
  await user.click(screen.getByTestId('onboarding-business-assignment'));
  assert.deepEqual(history.navigated, [path]);
});

test('CMP-12 拒绝提交包含必填原因和当前版本', async () => {
  const user = userEvent.setup();
  const calls = renderPanel();
  await user.click(screen.getByTestId('reject-button'));
  const confirm = screen.getByRole('button', { name: '确认拒绝' }) as HTMLButtonElement;
  assert.ok(confirm.disabled);
  await user.type(screen.getByLabelText('拒绝原因'), '序列号与库存不符');
  await user.click(screen.getByRole('button', { name: '确认拒绝' }));
  await waitFor(() => {
    assert.equal(calls.rejected.length, 1);
  });
  assert.equal(calls.rejected[0]?.reason, '序列号与库存不符');
  assert.equal(calls.rejected[0]?.request.version, 1);
});

test('超级管理员核验新公钥后提交重置并刷新待审批列表', async () => {
  const user = userEvent.setup();
  const originalFingerprint = 'a'.repeat(64);
  const newFingerprint = 'B'.repeat(64);
  const request = makeRequest({ publicKeyFingerprint: originalFingerprint, version: 7 });
  const writes: unknown[] = [];
  const api: ApiClient = {
    request: async <T,>(path: string, options?: Parameters<ApiClient['request']>[1]) => {
      if (path.includes('status=PENDING'))
        return { data: writes.length ? [] : [request], meta: { nextCursor: null } } as T;
      if (path === '/admin/onboarding/requests/req-1') return { data: request } as T;
      if (path === '/admin/onboarding/requests/req-1/reset') {
        writes.push(options);
        return { data: { ...request, status: 'RESET', version: 8 } } as T;
      }
      return { data: [], meta: { nextCursor: null } } as T;
    },
  };
  render(
    <DeviceGroupsController
      api={api}
      session={{ username: 'fixture', roles: ['PlatformSuperAdmin'], customerId: null }}
      toasts={{ toasts: [], push: () => 0, dismiss: () => {} }}
      onNavigate={() => {}}
    />,
  );
  await user.click(await screen.findByTestId('detail-req-1'));
  await user.click(await screen.findByTestId('reset-onboarding-button'));
  const confirm = screen.getByRole<HTMLButtonElement>('button', { name: '确认重置' });
  const fingerprint = screen.getByLabelText('上位机当前 CSR 公钥指纹');
  assert.ok(confirm.disabled);
  await user.type(screen.getByLabelText('核验情况及重置原因'), '核验实物，原私钥遗失');
  fireEvent.change(fingerprint, { target: { value: originalFingerprint } });
  assert.ok(confirm.disabled);
  fireEvent.change(fingerprint, { target: { value: newFingerprint } });
  await user.click(confirm);
  await waitFor(() => assert.equal(screen.queryByTestId('detail-req-1'), null));
  assert.equal(screen.queryByTestId('onboarding-detail-modal'), null);
  assert.deepEqual(writes, [
    {
      method: 'POST',
      ifMatch: 7,
      body: { reason: '核验实物，原私钥遗失', newPublicKeyFingerprint: newFingerprint.toLowerCase() },
    },
  ]);
});

test('只读用户及已批准的申请隐藏重置入口', () => {
  const { unmount } = renderPanel({ canReview: false });
  assert.equal(screen.queryByTestId('reset-onboarding-button'), null);
  unmount();
  renderPanel({ detail: { kind: 'ready', request: makeRequest({ status: 'APPROVED' }) } });
  assert.equal(screen.queryByTestId('reset-onboarding-button'), null);
});

test('CMP-11 后选详情、切换标签和关闭会使旧查询结果失效', async () => {
  const user = userEvent.setup();
  const first = makeRequest();
  const second = makeRequest({ requestId: 'req-2', serialNumber: 'SN-2026-002' });
  const delayed: ((response: { data: OnboardingRequestView }) => void)[] = [];
  const api: ApiClient = {
    request: async <T,>(path: string) => {
      if (path.includes('status=PENDING')) return { data: [first, second], meta: { nextCursor: null } } as T;
      if (path.endsWith('/req-2')) return { data: second } as T;
      if (path.endsWith('/req-1')) {
        return (await new Promise<{ data: OnboardingRequestView }>((resolve) => delayed.push(resolve))) as T;
      }
      return { data: [], meta: { nextCursor: null } } as T;
    },
  };
  render(
    <DeviceGroupsController
      api={api}
      session={{ username: 'fixture', roles: ['PlatformSuperAdmin'], customerId: null }}
      toasts={{ toasts: [], push: () => 0, dismiss: () => {} }}
      onNavigate={() => {}}
    />,
  );
  const modal = () => within(screen.getByTestId('onboarding-detail-modal'));
  await user.click(await screen.findByTestId('detail-req-1'));
  assert.ok(modal().getByTestId('detail-loading'));
  // 直接分发后一个选择，验证重叠回调。真实弹窗会隔离背景按钮。
  fireEvent.click(screen.getByTestId('detail-req-2'));
  assert.ok((await modal().findByTestId('request-detail')).textContent?.includes(second.serialNumber));
  await act(async () => delayed.shift()?.({ data: first }));
  assert.ok(modal().getByTestId('request-detail').textContent?.includes(second.serialNumber));
  await user.keyboard('{Escape}');

  await user.click(screen.getByTestId('detail-req-1'));
  fireEvent.click(screen.getByTestId('tab-APPROVED'));
  await act(async () => delayed.shift()?.({ data: first }));
  assert.equal(screen.getByTestId('tab-APPROVED').getAttribute('aria-selected'), 'true');
  assert.equal(screen.queryByTestId('onboarding-detail-modal'), null);

  await user.click(screen.getByTestId('tab-PENDING'));
  const trigger = await screen.findByTestId('detail-req-1');
  await user.click(trigger);
  await user.click(modal().getByRole('button', { name: '关闭' }));
  assert.equal(document.activeElement, trigger);
  await act(async () => delayed.shift()?.({ data: first }));
  assert.equal(screen.queryByTestId('onboarding-detail-modal'), null);
  assert.deepEqual(delayed, []);
});

test('重复点击不会重复审批：在途期间后续提交被忽略', async () => {
  const user = userEvent.setup();
  let release!: () => void;
  const approved: OnboardingRequestView[] = [];
  renderPanel({
    onApprove: (request) => {
      approved.push(request);
      return new Promise<OnboardingRequestView>((resolve) => {
        release = () => resolve({ ...request, status: 'APPROVED' });
      });
    },
  });
  await user.click(screen.getByTestId('approve-button'));
  await user.click(screen.getByRole('button', { name: '确认批准' }));
  // 在途：再次打开并确认（对话框已关闭，按钮 busy 禁用；直接重复触发 runAction 入口不可达）
  assert.ok((screen.getByTestId('approve-button') as HTMLButtonElement).disabled);
  release();
  await waitFor(() => assert.equal(approved.length, 1));
});

test('并发审批冲突：409 VERSION_CONFLICT 显示刷新提示', async () => {
  const user = userEvent.setup();
  renderPanel({
    onApprove: async () => {
      throw new ApiClientError(409, 'VERSION_CONFLICT', 'modified', 'req-409');
    },
  });
  await user.click(screen.getByTestId('approve-button'));
  await user.click(screen.getByRole('button', { name: '确认批准' }));
  await waitFor(() => {
    assert.ok(screen.getByTestId('error-version-conflict'));
  });
  assert.ok(screen.getByTestId('error-version-conflict').textContent?.includes('数据已被他人修改'));
});

test('私钥零泄露：页面 DOM 不含 privateKey/PEM 关键词', () => {
  renderPanel({
    detail: { kind: 'ready', request: makeRequest() },
  });
  const pageText = document.body.textContent ?? '';
  assert.notMatch(pageText, /privateKey|private_key|BEGIN [A-Z ]*PRIVATE KEY/i);
});

test('isReviewable：仅 PENDING 可审批', () => {
  assert.equal(isReviewable('PENDING'), true);
  assert.equal(isReviewable('APPROVED'), false);
  assert.equal(isReviewable('REJECTED'), false);
  assert.equal(isReviewable('TIMED_OUT'), false);
});
