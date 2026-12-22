import { expect } from '@playwright/test';
import { test } from './qa05-fixture.js';
import { json, p0Device, routeP0Apis, seedSession } from './qa05-api-fixtures.js';

test('CP-03 filters and pages real demand independently of legacy CMP-34 thresholds', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await seedSession(page, 'PlatformSuperAdmin');
  const requests: string[] = [];
  page.on('request', (req) => requests.push(new URL(req.url()).pathname));
  const reading = (remainingPercent: number) => ({
    remainingPercent,
    remainingDisplay: remainingPercent + '%',
    stale: false,
    observedAt: '2026-09-10T00:00:00Z',
  });
  await page.route('**/api/v1/admin/consumables**', (route) =>
    json(route, {
      data: [
        {
          deviceId: 'cmp-t09-device',
          serialNumber: 'CMP-T09',
          model: 'T09',
          alias: null,
          lifecycleStatus: 'Active',
          site: null,
          connectivity: 'ONLINE',
          consumables: { CARBON_FILTER: reading(1), BIO_ADDITIVE: reading(85) },
        },
      ],
      meta: { nextCursor: null },
    }),
  );
  const base = {
    source: 'DEVICE',
    requestedAt: '2026-09-10T00:00:00Z',
    version: 1,
    stageNotes: {},
    processNote: null,
    processedBy: null,
  };
  const first = {
    ...base,
    requestId: 'east',
    deviceId: 'a',
    serialNumber: 'HW-A',
    region: '华东',
    subregion: '上海',
    siteName: '一店',
    status: 'PENDING',
    consumableType: 'CARBON_FILTER',
  };
  const second = {
    ...base,
    requestId: 'south',
    deviceId: 'b',
    serialNumber: 'HW-B',
    region: '华南',
    subregion: '深圳',
    siteName: '二店',
    status: 'PROCESSING',
    consumableType: 'BIO_ADDITIVE',
  };
  await page.route('**/api/v1/admin/consumable-requests**', (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get('status')).toBe('OPEN');
    expect(query.get('limit')).toBe('50');
    const cursor = query.get('cursor');
    const region = query.get('region');
    if (region) {
      expect(cursor).toBeNull();
      expect(query.get('serialNumber')).toBe('HW-B');
      expect(query.get('consumableType')).toBe('BIO_ADDITIVE');
    }
    if (cursor) expect(cursor).toBe('page-2');
    const empty = region === '华北';
    const openCounts = { CARBON_FILTER: region ? 0 : 1, BIO_ADDITIVE: empty ? 0 : 1 };
    return json(route, {
      data: empty ? [] : [cursor || region ? second : first],
      meta: { nextCursor: cursor || region ? null : 'page-2', openCounts, legacyCreationOffered: false },
    });
  });
  await page.goto('/consumables');
  const list = page.getByTestId('consumable-requests-table');
  const total = page.getByTestId('consumable-demand-summary').locator('strong').first();
  await expect(list).toContainText('HW-A');
  await expect(list.getByText('活性碳包', { exact: true })).toBeVisible();
  const filterType = page.getByTestId('request-filter-type');
  const options = filterType.locator('option:not([value=""])');
  await expect(options).toHaveText(['活性碳包', '特制活性菌']);
  await expect(total).toHaveText('2');
  await expect(page.getByTestId('consumable-request-create-open')).toHaveCount(0);
  expect(requests).not.toContain('/api/v1/admin/consumables');
  await list.getByRole('button', { name: '下一页' }).click();
  await expect(list).toContainText('HW-B');
  await expect(list).not.toContainText('HW-A');
  await expect(total).toHaveText('2');
  await list.getByRole('button', { name: '上一页' }).click();
  await expect(list).toContainText('一店');
  await list.getByRole('button', { name: '下一页' }).click();
  await expect(list).toContainText('二店');
  await page.getByTestId('language-select').selectOption('en');
  await expect(options).toHaveText(['Activated Carbon Bag', 'Special Active Bacteria']);
  await expect(page.getByTestId('consumable-demand-CARBON_FILTER')).toContainText('Activated Carbon Bag');
  await expect(page.getByTestId('consumable-demand-BIO_ADDITIVE')).toContainText('Special Active Bacteria');
  await expect(list.getByText('Special Active Bacteria', { exact: true })).toBeVisible();
  await expect(page.getByTestId('consumables-page')).not.toContainText(/CARBON_FILTER|BIO_ADDITIVE/);
  await filterType.selectOption({ label: 'Special Active Bacteria' });
  await page.getByTestId('language-select').selectOption('zh-CN');
  await expect(filterType).toHaveValue('BIO_ADDITIVE');
  await expect(filterType.locator('option:checked')).toHaveText('特制活性菌');
  await page.getByTestId('request-filter-region').fill('华南');
  await page.getByTestId('request-filter-device').fill('HW-B');
  await page.getByTestId('request-filter-search').click();
  await expect(total).toHaveText('1');
  await expect(list).toContainText('深圳');
  await expect(list.getByRole('button', { name: '上一页' })).toBeDisabled();
  await page.getByTestId('request-filter-region').fill('华北');
  await page.getByTestId('request-filter-search').click();
  await expect(list).toContainText('无待处理需求');
  await expect(total).toHaveText('0');
  await page.getByTestId('consumable-directory-toggle').click();
  await expect(page.getByTestId('consumable-table')).toContainText('CMP-T09');
  await expect(page.getByTestId('consumables-page')).not.toContainText(/%|阈值/);
  await expect(page.locator('.consumable-bar,[role=progressbar]')).toHaveCount(0);
  await page.getByTestId('request-filter-reset').click();
  await expect(list).toContainText('华东');
  expect(requests.filter((path) => path.includes('/admin/settings'))).toEqual([]);
});

test('B/T08 R18 old settings links follow destination permissions and keep device context', async ({ qa05 }) => {
  const anonymous = await qa05.newPage();
  await anonymous.goto('/settings#business-settings');
  await expect(anonymous).toHaveURL(/\/login\?/);
  expect(new URL(anonymous.url()).searchParams.get('returnTo')).toBe('/settings#business-settings');
  await anonymous.goto('/business-settings?tab=device-users');
  await expect(anonymous).toHaveURL(/\/login\?/);
  expect(new URL(anonymous.url()).searchParams.get('returnTo')).toBe('/settings');
  await anonymous.close();

  const auditor = await qa05.newPage();
  await seedSession(auditor, 'Auditor');
  await auditor.addInitScript(() => localStorage.setItem('fdp.admin.lang.v1', 'en'));
  const calls: string[] = [];
  await auditor.route('**/api/v1/admin/settings**', (route) => {
    calls.push(route.request().method() + ' settings');
    return json(route, { data: [] });
  });
  await auditor.route('**/api/v1/admin/users**', (route) => {
    calls.push(route.request().method() + ' users');
    return json(route, { data: [], meta: { nextCursor: null } });
  });
  for (const path of ['/business-settings', '/settings#business-settings', '/settings?tab=platform-users']) {
    await auditor.goto(path);
    await expect(auditor).toHaveURL(/\/settings$/);
    await expect(auditor.getByRole('heading', { name: 'Platform User Management', exact: true })).toBeVisible();
    await expect(auditor.getByTestId('table-empty')).toBeVisible();
    await expect(auditor.getByTestId('user-invite-open')).toBeDisabled();
    await expect(auditor.getByTestId('menu-item-/business-settings')).toHaveCount(0);
  }
  await auditor.getByRole('link', { name: 'User List', exact: true }).press('Enter');
  await expect(auditor).toHaveURL(/\/settings#platform-user-list$/);
  await expect(auditor.getByTestId('platform-users-tab')).toBeInViewport();
  await auditor.getByRole('link', { name: 'Permission Matrix (read only)', exact: true }).press('Enter');
  await expect(auditor).toHaveURL(/\/settings#platform-role-matrix$/);
  await expect(auditor.getByTestId('rbac-matrix')).toBeInViewport();
  expect(calls).toEqual(['GET users', 'GET users', 'GET users']);
  await auditor.close();

  const customer = await qa05.newPage();
  await seedSession(customer, 'CustomerAdmin', { customerId: p0Device.customer.id });
  await routeP0Apis(customer);
  await customer.goto('/settings?tab=business-settings');
  await expect(customer).toHaveURL(/\/settings$/);
  await expect(customer.getByRole('heading', { name: '403' })).toBeVisible();
  await customer.goto('/settings');
  await expect(customer.getByRole('heading', { name: '403' })).toBeVisible();
  await customer.goto(`/settings?tab=device-users&deviceId=${p0Device.id}`);
  await expect(customer).toHaveURL(/\/device-users\?deviceId=dev-p0$/);
  await expect(customer.getByTestId('device-user-device-scope')).toContainText(p0Device.serialNumber);
  await customer.goto('/settings#device-users');
  await expect(customer.getByTestId('device-user-choose-device')).toBeVisible();
});
