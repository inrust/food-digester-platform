import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { test } from './qa05-fixture.js';
import { json, layoutViolations, p0Device, p1License, routeP0Apis, seedSession } from './qa05-api-fixtures.js';

const deviceId = p0Device.id;
const peerId = 'dev-t07-peer';
const peerHardwareId = 'SN-T07-PEER';
const customerId = p0Device.customer.id;
const at = '2026-09-10T00:00:00Z';
const account = {
  deviceUserId: 'du-t07',
  customerId,
  customerName: 'T07 所属客户',
  username: 't07-night',
  displayName: '夜班设备账号',
  status: 'ACTIVE',
  activeDeviceCount: 1,
  version: 1,
  createdAt: at,
  updatedAt: at,
};
const fault = { error: { code: 'NOT_FOUND', message: 'fixture: unavailable' } };

const t06Contracts = ['A', 'B'].map((suffix) => ({
  contractId: `ct-t06-${suffix}`,
  contractNumber: `CT-T06-${suffix}`,
  name: '同名服务合约',
  customerId,
  contact: null,
  startAt: '2026-01-31T16:00:00Z',
  endAt: '2026-12-31T16:00:00Z',
  status: 'EFFECTIVE',
  derivedStatus: 'EFFECTIVE',
  createdBy: 'fixture',
  version: 1,
  createdAt: at,
  updatedAt: at,
}));
const t06Devices = t06Contracts.map((contract, index) => ({
  ...p0Device,
  id: `t06-device-${index}`,
  serialNumber: `SN-T06-${index}`,
  contract,
}));

async function mockGroupContracts(page: Page) {
  await routeP0Apis(page);
  await page.route('**/api/v1/admin/onboarding/requests**', (route) => json(route, { data: [], meta: {} }));
  const queries: URLSearchParams[] = [];
  const reads: string[] = [];
  let cursorInvalid = false;
  await page.route('**/api/v1/admin/devices?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    queries.push(params);
    if (params.has('cursor') && cursorInvalid)
      return json(route, { error: { code: 'CURSOR_INVALID', message: 'Old cursor' } }, 400);
    return params.get('cursor') === 't06-page-2'
      ? json(route, { data: t06Devices, meta: { nextCursor: null } })
      : json(route, { data: [p0Device, t06Devices[0]], meta: { nextCursor: 't06-page-2' } });
  });
  await page.route('**/api/v1/admin/contracts**', (route) => {
    const path = new URL(route.request().url()).pathname;
    expect(route.request().method()).toBe('GET');
    if (path.endsWith('/contracts')) return json(route, { data: t06Contracts, meta: {} });
    const contract = t06Contracts.find((entry) => path.split('/').includes(entry.contractId));
    if (!contract) return json(route, fault, 404);
    reads.push(path);
    const device = t06Devices.find((entry) => entry.contract.contractId === contract.contractId)!;
    const association = {
      associationId: `assoc-${device.id}`,
      deviceId: device.id,
      customerId,
      validFrom: '2026-05-01T16:00:00Z',
      validTo: '2026-10-31T16:00:00Z',
      status: 'ACTIVE',
      createdAt: at,
      endedAt: null,
    };
    if (path.endsWith('/associations')) return json(route, { data: [association] });
    if (path.endsWith('/devices')) {
      return json(route, {
        data: [{ association, device: { ...device, deviceId: device.id, licenseStatus: 'Active' } }],
      });
    }
    return json(route, { data: contract });
  });
  await page.route('**/api/v1/admin/licenses**', (route) => {
    const contractId = new URL(route.request().url()).searchParams.get('contractId');
    const device = t06Devices.find((entry) => entry.contract.contractId === contractId);
    return json(route, {
      data: device ? [{ ...p1License, status: 'Active', deviceId: device.id }] : [],
      meta: { nextCursor: null },
    });
  });
  return { queries, reads, invalidateCursor: () => (cursorInvalid = true) };
}

test('任务 06 按合约 ID 区分同名详情，页面返回和后退恢复设备筛选及分页', async ({ page }) => {
  await seedSession(page, 'PlatformSuperAdmin');
  const { queries, invalidateCursor } = await mockGroupContracts(page);
  await page.goto('/devices/groups');
  const table = page.getByRole('table', { name: '设备群列表' });
  const pager = page.getByTestId('cursor-table').filter({ has: table });
  const hardware = page.getByTestId('device-keyword');
  await hardware.fill('  SN  ');
  await page.getByLabel('设备区域', { exact: true }).selectOption('CN');
  await page.getByTestId('device-search').click();
  await expect(page).toHaveURL(/keyword=.*&region=CN$/);
  const groupUrl = new URL(page.url());
  await expect(pager.getByRole('button', { name: '下一页' })).toBeEnabled();
  await pager.getByRole('button', { name: '下一页' }).click();
  const rowFor = (serialNumber: string) => table.getByRole('row').filter({ hasText: serialNumber });
  const contractA = rowFor('SN-T06-0').getByRole('link', { name: '同名服务合约' });
  const contractB = rowFor('SN-T06-1').getByRole('link', { name: '同名服务合约' });
  await expect(contractA).toHaveAttribute('href', /contractId=ct-t06-A&from=device-groups/);
  await expect(contractB).toHaveAttribute('href', /contractId=ct-t06-B&from=device-groups/);
  await expect(rowFor('SN-T06-1')).toContainText('2026-02-01 ~ 2026-12-31');
  await contractB.click();
  await expect(page.getByTestId('contract-summary')).toContainText('CT-T06-B');
  const section = page.getByTestId('contract-devices-table');
  await page.getByRole('button', { name: '查看已关联设备', exact: true }).click();
  await expect(section).toBeFocused();
  await expect(section).toContainText('SN-T06-1');
  await expect(section).not.toContainText('SN-T06-0');
  await expect(section).toContainText('2026-05-02 ~ 2026-10-31');
  await expect(section.getByTestId('license-summary')).toContainText('授权有效');
  await page.reload();
  await page.getByRole('button', { name: '返回设备群', exact: true }).click();
  await expect(page).toHaveURL(groupUrl.href);
  await expect(contractB).toBeVisible();
  await expect(hardware).toHaveValue('  SN  ');
  await expect(page.getByLabel('设备区域', { exact: true })).toHaveValue('CN');
  expect(Object.fromEntries(queries.at(-1)!)).toMatchObject({ serialNumber: 'SN', cursor: 't06-page-2', region: 'CN' });

  await contractA.click();
  await expect(page.getByTestId('contract-summary')).toContainText('CT-T06-A');
  await page.getByRole('button', { name: '查看已关联设备', exact: true }).click();
  await expect(section).toContainText('SN-T06-0');
  await page.goBack();
  await expect(page).toHaveURL(groupUrl.href);
  await expect(contractB).toBeVisible();
  await pager.getByRole('button', { name: '上一页' }).click();
  await expect(rowFor('SN-P0')).toContainText('未关联合约');

  await pager.getByRole('button', { name: '下一页' }).click();
  await contractB.click();
  await expect(page.getByTestId('contract-summary')).toContainText('CT-T06-B');
  invalidateCursor();
  await page.goBack();
  await expect(rowFor('SN-P0')).toBeVisible();
  expect(queries.at(-1)?.get('cursor')).toBeNull();
  await expect(hardware).toHaveValue('  SN  ');
  await rowFor('SN-P0').getByRole('button', { name: '管理', exact: true }).click();
  await expect(page).toHaveURL(/\/devices\/manage\?deviceId=dev-p0&groupFilters=/);
  await expect(page.getByTestId('device-manage-page')).toBeVisible();
});

test('任务 06 只读审计角色可从设备群或直达链接查看合约和已关联设备', async ({ page }) => {
  await seedSession(page, 'Auditor');
  await mockGroupContracts(page);
  await page.goto('/devices/groups?keyword=T06');
  const link = page.getByRole('link', { name: '同名服务合约' });
  const copiedLink = (await link.getAttribute('href'))!;
  await link.click();
  await expect(page.getByTestId('contract-devices-table')).toContainText('SN-T06-0');
  await expect(page.getByTestId('contract-bind-open')).toBeDisabled();
  await expect(page.getByTestId('contract-unbind-open')).toBeDisabled();
  await page.goto(copiedLink);
  await page.getByRole('button', { name: '返回设备群' }).click();
  await expect(page.getByTestId('device-keyword')).toHaveValue('T06');

  await page.goto('/contracts/detail?contractId=ct-t06-B');
  await expect(page.getByTestId('contract-devices-table')).toContainText('SN-T06-1');
  await page.getByTestId('contract-detail-back').click();
  await expect(page).toHaveURL(/\/contracts$/);
  await page.getByTestId('contract-open-ct-t06-A').click();
  await expect(page.getByTestId('contract-devices-table')).toContainText('SN-T06-0');
});

test('任务 06 客户只读账号仅见静态合约摘要，直接打开详情仍被拒绝', async ({ page }) => {
  await seedSession(page, 'CustomerViewer', { customerId });
  const { reads } = await mockGroupContracts(page);
  await page.goto('/devices/groups');
  const table = page.getByRole('table', { name: '设备群列表' });
  await expect(table.getByText('同名服务合约', { exact: true })).toHaveAttribute('title', '无合约详情读取权限');
  await expect(table.getByText('未关联合约', { exact: true })).toBeVisible();
  await expect(table.getByRole('link', { name: '同名服务合约' })).toHaveCount(0);
  await page.goto('/contracts/detail?contractId=ct-t06-A');
  await expect(page.getByRole('heading', { name: '403' })).toBeVisible();
  expect(reads).toEqual([]);
});

test('B/T07 R10 R17 创建并分配可重试，解除当前设备不等于停用账号', async ({ page }) => {
  await seedSession(page, 'CustomerAdmin', { customerId });
  await page.setViewportSize({ width: 375, height: 900 });
  await routeP0Apis(page);
  const calls: { method: string; scope: string | null }[] = [];
  const assigned = new Set([peerId]);
  let created = false;
  let failCreate = true;
  let version = 1;
  let disabled = false;
  await page.route('**/api/v1/admin/devices/*', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    return json(route, {
      data: { ...p0Device, id, serialNumber: id === peerId ? peerHardwareId : p0Device.serialNumber },
    });
  });
  await page.route('**/api/v1/admin/device-users**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const scope = url.searchParams.get('scopeDeviceId');
    calls.push({ method: request.method(), scope });
    if (scope !== deviceId && scope !== peerId) return json(route, fault, 404);
    const user = { ...account, version, status: disabled ? 'DISABLED' : 'ACTIVE' };
    const assignment = { assignmentId: 't07-a', deviceId: scope, status: 'ACTIVE', assignedAt: at, revokedAt: null };
    if (url.pathname.endsWith('/assignments/revoke')) {
      expect(request.postDataJSON().deviceIds).toEqual([scope]);
      expect(request.headers()['if-match']).toBe(String(version));
      assigned.delete(scope);
      version++;
      return json(route, { data: { deviceUserId: account.deviceUserId, deviceIds: [scope] } });
    }
    if (url.pathname.endsWith('/assignments')) {
      expect(request.postDataJSON().deviceIds).toEqual([scope]);
      expect(request.headers()['if-match']).toBe(String(version));
      assigned.add(scope);
      version++;
      return json(
        route,
        { data: { deviceUserId: account.deviceUserId, deviceIds: [scope], assignments: [assignment] } },
        201,
      );
    }
    if (url.pathname.endsWith('/disable')) {
      expect(request.headers()['if-match']).toBe(String(version));
      disabled = true;
      version++;
      return json(route, { data: { ...user, status: 'DISABLED', version } });
    }
    if (request.method() === 'POST') {
      expect(created).toBe(false);
      expect(request.postDataJSON().customerId).toBe(customerId);
      if (failCreate) {
        failCreate = false;
        return json(route, { error: { code: 'CONFLICT', message: 'fixture assignment failed' } }, 409);
      }
      created = true;
      assigned.add(scope);
      return json(route, { data: { ...user, assignedDeviceId: scope } }, 201);
    }
    if (url.pathname.endsWith('/du-t07')) {
      return assigned.has(scope) && created
        ? json(route, { data: { ...user, assignments: [assignment], syncStates: [] } })
        : json(route, fault, 404);
    }
    if (url.searchParams.get('eligible') === 'true')
      return json(route, { data: created && !assigned.has(scope) ? [{ ...user, activeDeviceCount: 0 }] : [] });
    return json(route, { data: created && assigned.has(scope) ? [user] : [] });
  });

  await page.goto('/device-users');
  await expect(page.getByTestId('device-user-choose-device')).toBeVisible();
  expect(calls).toEqual([]);
  await page.goto(`/devices/manage?deviceId=${deviceId}`);
  await page.getByTestId('manage-device-users').click();
  await expect(page.getByTestId('device-user-device-scope')).toContainText(p0Device.serialNumber);
  await page.getByTestId('device-user-create').click();
  const create = page.getByTestId('device-user-create-dialog');
  await create.getByTestId('create-username').fill(account.username);
  await create.getByTestId('create-display-name').fill(account.displayName);
  await create.getByTestId('create-password').fill('device-fixture-password');
  await create.getByTestId('create-user-submit').click();
  await expect(create.getByRole('alert')).toContainText('fixture assignment failed');
  await expect(create.getByTestId('create-username')).toHaveValue(account.username);
  expect(await layoutViolations(page)).toEqual([]);
  await expect(create.getByTestId('create-password')).toHaveValue('');
  await create.getByTestId('create-password').fill('device-fixture-password');
  await create.getByTestId('create-user-submit').click();
  await expect(page.getByTestId('action-notice')).toContainText('已创建并分配');
  await page.getByTestId('device-user-detail-du-t07').click();
  await expect(page.getByTestId('detail-customer')).toHaveText(account.customerName);
  await expect(page.getByTestId('device-user-assignments')).not.toContainText(peerHardwareId);

  await page.getByTestId('device-user-revoke').click();
  const revoke = page.getByTestId('device-user-revoke-dialog');
  await expect(revoke).toContainText('解除当前设备分配');
  await expect(revoke).not.toContainText(peerHardwareId);
  await revoke.getByTestId('revoke-reason').fill('fixture removal');
  await revoke.getByTestId('revoke-submit').click();
  await expect(page.getByTestId('device-user-empty')).toBeVisible();
  expect(assigned.has(peerId)).toBe(true);
  expect(disabled).toBe(false);

  await page.getByTestId('device-user-assign-existing').click();
  await page.getByTestId('existing-device-user').selectOption(account.deviceUserId);
  await page.getByTestId('existing-device-reason').fill('fixture reassignment');
  await page.getByTestId('assign-existing-submit').click();
  await expect(page.getByTestId('device-user-row-du-t07')).toBeVisible();

  await page.goto(`/device-users?deviceId=${peerId}&deviceUserId=du-t07`);
  await expect(page.getByTestId('device-user-detail')).toBeVisible();
  await expect(page.getByTestId('device-user-assignments')).toContainText(peerHardwareId);
  await page.getByTestId('device-user-disable').click();
  const disable = page.getByTestId('confirm-dialog');
  await expect(disable).toContainText('所有已分配设备');
  await disable.getByRole('textbox').fill('fixture account disable');
  await disable.getByRole('button', { name: /停用/ }).click();
  await expect(page.getByTestId('device-user-detail')).toContainText('已停用');
  expect(calls.every((call) => call.scope === deviceId || call.scope === peerId)).toBe(true);
});

test('B/T07 R15 旧授权直达定位合约或存量设备，并拒绝迟到详情覆盖', async ({ page }) => {
  await seedSession(page, 'PlatformOperator');
  await routeP0Apis(page);
  await page.route('**/api/v1/admin/onboarding/requests**', (route) =>
    json(route, { data: [], meta: { nextCursor: null } }),
  );
  const contractId = 't07-contract';
  const bound = {
    deviceId,
    customerId,
    label: p0Device.alias,
    alias: p0Device.alias,
    serialNumber: p0Device.serialNumber,
    associationId: 'a-t07',
    canCreate: true,
  };
  const fallback = {
    deviceId: peerId,
    customerId,
    label: peerHardwareId,
    alias: null,
    serialNumber: peerHardwareId,
    associationId: null,
    canCreate: true,
  };
  const license = {
    licenseId: 'lic-t07',
    deviceId,
    customerId,
    status: 'Draft',
    validFrom: at,
    validTo: '2027-01-01T00:00:00Z',
    entitlements: [],
    signature: null,
    version: 4,
    effective: false,
    createdBy: 'fixture',
    createdAt: at,
    updatedAt: at,
  };
  const another = { ...license, licenseId: 'lic-t07-next', version: 5 };
  const legacy = { ...license, licenseId: 'lic-t07-legacy', deviceId: peerId };
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  let delayDetail = false;
  let issueAttempts = 0;
  await page.route('**/api/v1/admin/licenses**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const scopedDevice = url.searchParams.get('scopeDeviceId');
    const scopedContract = url.searchParams.get('contractId');
    if (url.pathname.endsWith('/issue')) {
      issueAttempts++;
      expect(scopedContract).toBe(contractId);
      expect(scopedDevice).toBe(deviceId);
      expect(url.searchParams.get('associationId')).toBe('a-t07');
      expect(request.headers()['if-match']).toBe('5');
      return json(route, { error: { code: 'CONFLICT', message: 'fixture association changed' } }, 409);
    }
    if (url.pathname.endsWith('/history')) {
      expect(scopedContract || scopedDevice).toBeTruthy();
      return json(route, { data: [] });
    }
    if (url.pathname.endsWith('/lic-t07') && scopedContract && delayDetail) {
      started = true;
      await delayed;
    }
    if (url.pathname.endsWith('/lic-t07-legacy')) return json(route, { data: legacy });
    if (url.pathname.endsWith('/lic-t07-next')) return json(route, { data: another });
    if (url.pathname.endsWith('/lic-t07')) return json(route, { data: license });
    if (!scopedContract && !scopedDevice) return json(route, fault, 404);
    const fallbackScope = scopedDevice === peerId;
    return json(route, {
      data: fallbackScope ? [legacy] : [license, another],
      meta: {
        nextCursor: null,
        scope: { contractId: fallbackScope ? null : contractId, devices: [fallbackScope ? fallback : bound] },
      },
    });
  });

  await page.goto('/licenses');
  await page.getByTestId('license-choose-device').click();
  await expect(page).toHaveURL(/\/devices\/groups$/);
  await page.getByTestId(`manage-${deviceId}`).click();
  await page.getByTestId('manage-licenses').click();
  await expect(page).toHaveURL(/contractId=t07-contract&deviceId=dev-p0$/);
  await page.getByTestId('license-detail-lic-t07').click();
  await expect(page.getByTestId('license-id')).toHaveText(license.licenseId);
  await expect(page.getByTestId('license-history')).toBeVisible();
  await page.goto('/licenses?licenseId=lic-t07-legacy');
  await expect(page).toHaveURL(/deviceId=dev-t07-peer&licenseId=lic-t07-legacy$/);
  await expect(page.getByTestId('license-id')).toHaveText(legacy.licenseId);
  await expect(page.getByTestId('license-workbench-scope')).toHaveText(`当前设备 ${peerHardwareId}`);
  await page.goto('/licenses?licenseId=lic-t07');
  await expect(page).toHaveURL(/contractId=t07-contract&deviceId=dev-p0&licenseId=lic-t07$/);
  await expect(page.getByTestId('license-id')).toHaveText(license.licenseId);
  await expect(
    page.getByRole('navigation', { name: '面包屑' }).getByRole('link', { name: '合约详情' }),
  ).toHaveAttribute('href', '/contracts/detail?contractId=t07-contract');

  await page.goto('/licenses?contractId=t07-contract');
  delayDetail = true;
  await page.getByTestId('license-detail-lic-t07').click();
  await expect.poll(() => started).toBe(true);
  await page.getByTestId('license-detail-lic-t07-next').click();
  await expect(page.getByTestId('license-id')).toHaveText(another.licenseId);
  release();
  await expect(page.getByTestId('license-id')).toHaveText(another.licenseId);
  await page.getByTestId('license-issue').click();
  await page.getByTestId('confirm-dialog').getByRole('button', { name: /签发/ }).click();
  await expect(page.getByRole('alert')).toContainText('fixture association changed');
  expect(issueAttempts).toBe(1);
});
