import { expect } from '@playwright/test';
import { test } from './qa05-fixture.js';
import { dashboard, json, p0Alarm, p0Device, routeP0Apis, seedSession } from './qa05-api-fixtures.js';

test('设备群按硬件 ID 搜索，保留已应用条件并从首页刷新或重置', async ({ page }) => {
  await seedSession(page, 'CustomerViewer', { customerId: 'cust-a' });
  await routeP0Apis(page);
  await page.route('**/api/v1/admin/onboarding/requests**', (route) =>
    json(route, { data: [], meta: { nextCursor: null } }),
  );
  const target = { ...p0Device, serialNumber: 'HW-ALPHA-001' };
  const other = { ...p0Device, id: 'dev-other', serialNumber: 'HW-BETA-001', alias: 'HW-ALPHA' };
  const next = { ...p0Device, id: 'dev-next', serialNumber: 'HW-GAMMA-001' };
  const queries: Record<string, string>[] = [];
  let releaseDelayedSearch!: () => void;
  const delayedSearch = new Promise<void>((resolve) => {
    releaseDelayedSearch = resolve;
  });
  await page.route(/\/api\/v1\/admin\/devices\?/, async (route) => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams);
    queries.push(query);
    if (query.serialNumber) {
      const term = query.serialNumber.toLowerCase();
      if (term === 'hw-beta') await delayedSearch;
      const data = [target, other, next].filter((device) => device.serialNumber.toLowerCase().includes(term));
      return json(route, { data, meta: { nextCursor: null } });
    }
    return query.cursor
      ? json(route, { data: [next], meta: { nextCursor: null } })
      : json(route, { data: [target, other], meta: { nextCursor: 'page-two' } });
  });

  await page.goto('/devices/groups');
  const table = page.getByRole('table', { name: '设备群列表' });
  const hardwareId = page.getByLabel('设备硬件 ID', { exact: true });
  const dataRows = table.locator('tbody tr');
  const currentScope = { customerId: 'cust-a', limit: '50' };
  const assertSearchParams = async (serialNumber: string) =>
    expect
      .poll(() => queries.at(-1))
      .toEqual({
        ...currentScope,
        region: 'CN',
        subregion: 'SH',
        siteId: 'site-a',
        lifecycleStatus: 'Active',
        serialNumber,
      });

  await expect(dataRows).toHaveCount(2);
  await page.getByTestId('cursor-table').filter({ has: table }).getByRole('button', { name: '下一页' }).click();
  await expect(table.getByRole('cell', { name: next.serialNumber, exact: true })).toBeVisible();

  await page.getByLabel('设备区域', { exact: true }).selectOption('CN');
  await page.getByLabel('设备子区域', { exact: true }).selectOption('SH');
  await page.getByLabel('站点', { exact: true }).selectOption('site-a');
  await page.getByLabel('生命周期', { exact: true }).selectOption('Active');
  await hardwareId.fill('  hw-alpha  ');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await assertSearchParams('hw-alpha');
  await expect(dataRows).toHaveCount(1);
  await expect(table.getByRole('cell', { name: target.serialNumber, exact: true })).toBeVisible();
  await page.reload();
  await expect(hardwareId).toHaveValue('  hw-alpha  ');
  await assertSearchParams('hw-alpha');
  await expect(dataRows).toHaveCount(1);
  await expect(table.getByRole('cell', { name: target.serialNumber, exact: true })).toBeVisible();

  await hardwareId.fill('zz-ui-audit-nomatch-2948');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await assertSearchParams('zz-ui-audit-nomatch-2948');
  const empty = page.getByText('暂无设备', { exact: true });
  await expect(empty).toBeVisible();
  await page.reload();
  await expect(hardwareId).toHaveValue('zz-ui-audit-nomatch-2948');
  await assertSearchParams('zz-ui-audit-nomatch-2948');
  await expect(empty).toBeVisible();

  try {
    await hardwareId.fill('hw-beta');
    await page.getByRole('button', { name: '搜索', exact: true }).click();
    await assertSearchParams('hw-beta');
    await hardwareId.fill('hw-alpha');
    await page.getByRole('button', { name: '搜索', exact: true }).click();
    await assertSearchParams('hw-alpha');
    await expect(table.getByRole('cell', { name: target.serialNumber, exact: true })).toBeVisible();
    const oldResponse = page.waitForResponse(
      (response) => new URL(response.url()).searchParams.get('serialNumber') === 'hw-beta',
    );
    releaseDelayedSearch();
    await (await oldResponse).finished();
    await expect(hardwareId).toHaveValue('hw-alpha');
    await expect(table.getByRole('cell', { name: target.serialNumber, exact: true })).toBeVisible();
    await expect(table.getByRole('cell', { name: other.serialNumber, exact: true })).toHaveCount(0);
  } finally {
    releaseDelayedSearch();
  }

  await page.getByRole('button', { name: '重置', exact: true }).click();
  await expect(page).toHaveURL(/\/devices\/groups$/);
  await expect(hardwareId).toHaveValue('');
  await expect.poll(() => queries.at(-1)).toEqual(currentScope);
  await expect(dataRows).toHaveCount(2);
  await expect(table.getByRole('cell', { name: other.serialNumber, exact: true })).toBeVisible();
});

test('B/T06 R04–R06 原型入口、设备范围、面包屑及返回筛选', async ({ page }) => {
  await seedSession(page, 'PlatformSuperAdmin');
  await routeP0Apis(page, { alarmRows: true });
  await page.route('**/api/v1/admin/dashboard/overview', (route) => json(route, { data: dashboard }));
  await page.route('**/api/v1/admin/media?*', (route) => json(route, { data: [], meta: { nextCursor: null } }));
  await page.route('**/api/v1/admin/onboarding/requests**', (route) =>
    json(route, { data: [], meta: { nextCursor: null } }),
  );
  const groups: Array<string | null> = [];
  const configs: Array<string | null> = [];
  const alarms: Array<[string, string | null]> = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    const endpoint = url.pathname.replace(/^\/api\/v1\/admin\//, '');
    if (endpoint === 'devices' && url.searchParams.has('serialNumber'))
      groups.push(url.searchParams.get('serialNumber'));
    if (/^devices\/[^/]+\/configuration$/.test(endpoint)) configs.push(endpoint.split('/')[1] ?? null);
    if (endpoint === 'alarms' || endpoint === 'events' || endpoint === 'tamper-events') {
      alarms.push([endpoint, url.searchParams.get('deviceId')]);
    }
  });

  await page.goto('/dashboard');
  await page.getByTestId('dashboard-alarms').click();
  const breadcrumb = page.getByRole('navigation', { name: '面包屑' });
  await expect(breadcrumb.getByRole('link', { name: '概览' })).toHaveAttribute('href', '/dashboard');
  await expect(page.getByTestId('alarm-detail-alarm-p0')).toBeVisible();
  const alarmRow = page.getByRole('row').filter({ has: page.getByTestId('alarm-detail-alarm-p0') });
  await expect(alarmRow.getByRole('cell', { name: 'SN-P0', exact: true })).toBeVisible();
  await expect(alarmRow).not.toContainText('dev-p0');
  expect(alarms.at(-1)).toEqual(['alarms', null]);

  await page.getByTestId('menu-item-/devices/groups').click();
  await page.getByTestId('device-keyword').fill('SN-P0');
  await page.getByTestId('device-search').click();
  await expect(page).toHaveURL(/\/devices\/groups\?keyword=SN-P0$/);
  await page.getByTestId('device-groups-configurations').click();
  await expect(page.getByTestId('config-choose-device')).toBeVisible();
  await expect(page.getByTestId('config-json')).toHaveCount(0);
  expect(configs).toEqual([]);
  await page.getByTestId('config-choose-device').click();
  await expect(page.getByTestId('device-keyword')).toHaveValue('SN-P0');

  await page.getByTestId('manage-dev-p0').click();
  await page.getByTestId('goto-current-config').click();
  await expect(page.getByTestId('config-scope-device')).toContainText('SN-P0');
  await expect(page.getByTestId('config-json')).toHaveValue(/"heartbeatInterval": 60/);
  expect(configs.at(-1)).toBe('dev-p0');
  await expect(page.getByTestId('config-create')).toHaveCount(0);
  await breadcrumb.getByRole('link', { name: '设备管理详情' }).click();
  await page.getByTestId('manage-media').click();
  await expect(page.getByTestId('media-device-scope')).toContainText('SN-P0');
  await breadcrumb.getByRole('link', { name: '设备管理详情' }).click();
  await page.getByTestId('manage-alarms').click();
  await expect(page.getByTestId('alarm-device-scope')).toContainText('SN-P0');
  await expect(page.getByTestId('alarm-detail-alarm-p0')).toBeVisible();
  expect(alarms.at(-1)).toEqual(['alarms', 'dev-p0']);
  await page.getByTestId('tab-event').click();
  await expect.poll(() => alarms.at(-1)).toEqual(['events', 'dev-p0']);
  await page.getByTestId('tab-tamper').click();
  await expect.poll(() => alarms.at(-1)).toEqual(['tamper-events', 'dev-p0']);
  await page.reload();
  await expect(page.getByTestId('alarm-device-scope')).toContainText('SN-P0');
  await expect.poll(() => alarms.at(-1)).toEqual(['tamper-events', 'dev-p0']);
  await breadcrumb.getByRole('link', { name: '设备群管理' }).click();
  await expect(page.getByTestId('device-keyword')).toHaveValue('SN-P0');
  await expect(page.getByTestId('manage-dev-p0')).toBeVisible();
  expect(groups.at(-1)).toBe('SN-P0');

  await page.goto('/configurations?targetDeviceId=dev-p0');
  await expect(page.getByTestId('config-scope-device')).toContainText('SN-P0');
  await expect(page.getByTestId('config-json')).toBeVisible();
  expect(configs.at(-1)).toBe('dev-p0');
});

test('B/T06 R05–R06 旧直达链接校验设备后才读取数据，跨租户和冲突范围失败关闭', async ({ page }) => {
  await seedSession(page, 'CustomerViewer', { customerId: 'cust-a' });
  await routeP0Apis(page);
  await page.route('**/api/v1/admin/onboarding/requests**', (route) =>
    json(route, { data: [], meta: { nextCursor: null } }),
  );
  const scopedReads: Array<[string, string | null]> = [];
  const deviceChecks: string[] = [];
  let returnForeignMedia = false;
  await page.route(/\/api\/v1\/admin\/devices\/[^/?]+$/, (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1)!;
    deviceChecks.push(id);
    if (id === 'forbidden') return json(route, { error: { code: 'FORBIDDEN' } }, 403);
    const customer = id === 'other-tenant' ? { id: 'cust-b', name: '租户 B' } : p0Device.customer;
    return json(route, { data: { ...p0Device, id, customer } });
  });
  await page.route(/\/api\/v1\/admin\/(media|alarms|events)(\?|$)/, (route) => {
    const url = new URL(route.request().url());
    const endpoint = url.pathname.split('/').at(-1)!;
    scopedReads.push([endpoint, url.searchParams.get('deviceId')]);
    const data = endpoint === 'alarms' ? [p0Alarm] : [];
    if (endpoint === 'media' && returnForeignMedia) {
      return json(route, { data: [{ mediaId: 'foreign-media', deviceId: 'dev-other' }], meta: { nextCursor: null } });
    }
    return json(route, { data, meta: { nextCursor: null } });
  });

  await page.goto('/media');
  await expect(page.getByTestId('media-choose-device')).toBeVisible();
  expect(scopedReads).toEqual([]);
  await page.getByTestId('media-choose-device').click();
  await expect(page).toHaveURL(/\/devices\/groups$/);

  for (const url of ['/media?deviceId=other-tenant', '/media?deviceId=dev-p0&deviceId=other-tenant']) {
    await page.goto(url);
    await expect(page.getByTestId('error-generic')).toContainText('NOT_FOUND');
    expect(scopedReads).toEqual([]);
  }
  expect(deviceChecks).toEqual(['other-tenant']);

  await page.goto('/alarms?scopeDeviceId=forbidden');
  await expect(page.getByTestId('error-forbidden')).toBeVisible();
  await page.goto('/configurations?deviceId=dev-p0');
  await expect(page.getByRole('heading', { name: '403' })).toBeVisible();
  expect(deviceChecks).toEqual(['other-tenant', 'forbidden']);
  expect(scopedReads).toEqual([]);

  await page.goto('/media?deviceId=dev-p0&customerId=cust-b');
  await expect(page.getByTestId('media-device-scope')).toContainText('SN-P0');
  await expect.poll(() => scopedReads.at(-1)).toEqual(['media', 'dev-p0']);
  returnForeignMedia = true;
  await page.reload();
  await expect(page.getByTestId('error-generic')).toContainText('NOT_FOUND');
  await expect(page.getByTestId('media-open-foreign-media')).toHaveCount(0);

  await page.goto('/alarms?tab=event&deviceId=dev-p0&customerId=cust-b');
  await expect(page.getByTestId('alarm-device-scope')).toContainText('SN-P0');
  await expect.poll(() => scopedReads.at(-1)).toEqual(['events', 'dev-p0']);
  await expect(page).toHaveURL(/tab=event&scopeDeviceId=dev-p0$/);
  await page.getByTestId('tab-alarm').click();
  await expect(page.getByTestId('alarm-detail-alarm-p0')).toBeVisible();
  expect(scopedReads.at(-1)).toEqual(['alarms', 'dev-p0']);
});
