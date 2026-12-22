import { expect } from '@playwright/test';
import { test } from './qa05-fixture.js';
import {
  json,
  layoutViolations,
  p0Console,
  p0Device,
  routeFe11To15Apis,
  routeP0Apis,
  seedSession,
} from './qa05-api-fixtures.js';

const otherTrendDevice = { ...p0Device, id: 'dev-trend-b', serialNumber: 'SN-TREND-B', alias: null };

for (const role of ['PlatformSuperAdmin', 'PlatformOperator', 'CustomerAdmin', 'CustomerViewer'] as const) {
  test(`D01 耗材联系人按权限展示 ${role}`, async ({ page }) => {
    await seedSession(page, role);
    await page.route('**/api/v1/admin/settings/alarm.thresholds', (route) =>
      json(route, { error: { code: 'FORBIDDEN', message: 'Fixture settings unavailable' } }, 403),
    );
    await page.route('**/api/v1/admin/consumables?*', (route) =>
      json(route, {
        data: [
          {
            deviceId: p0Device.id,
            serialNumber: p0Device.serialNumber,
            model: p0Device.model,
            alias: p0Device.alias,
            site: { ...p0Device.site, siteId: p0Device.site.id },
            lifecycleStatus: 'Active',
            connectivity: 'ONLINE',
            consumables: { CARBON_FILTER: null, BIO_ADDITIVE: null },
          },
        ],
        meta: { nextCursor: null },
      }),
    );
    await page.route('**/api/v1/admin/consumable-requests**', (route) =>
      json(route, { data: [], meta: { adminCreateAllowed: false } }),
    );
    const requests: string[] = [];
    const contactName = 'D01 fixture contact';
    await page.route('**/api/v1/admin/consumables/dev-p0/contact', (route) => {
      requests.push(route.request().method());
      return role === 'CustomerViewer'
        ? json(route, { error: { code: 'FORBIDDEN', message: 'Fixture denies contact' } }, 403)
        : json(route, { data: { name: contactName, phone: null, email: null } });
    });

    await page.goto('/consumables');
    await page.getByTestId('consumable-directory-toggle').click();
    const row = page.getByTestId('consumable-table').getByRole('row', { name: /SN-P0/ });
    await expect(row).toBeVisible();
    expect(requests).toEqual([]);
    await expect(row).not.toContainText(contactName);
    const button = row.getByRole('button', { name: '联系方式', exact: true });
    if (role === 'CustomerViewer') {
      await expect(row.getByText('无权限查看联系方式', { exact: true })).toBeVisible();
      await expect(button).toHaveCount(0);
      expect(requests).toEqual([]);
    } else {
      await button.press('Enter');
      await expect(row.getByTestId('consumable-contact-info-dev-p0')).toContainText(contactName);
      expect(requests).toEqual(['GET']);
    }
  });
}

test('任务 07 概览趋势与明细使用相同上海日桶，旧筛选回包不会覆盖新结果', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 850 });
  await seedSession(page, 'PlatformSuperAdmin');
  await routeFe11To15Apis(page);
  const summary = (day: string, carbonReductionKg: number | null) => ({
    customerId: p0Device.customer.id,
    deviceId: p0Device.id,
    summaryDate: `${day}T00:00:00Z`,
    carbonReductionKg,
    feedingWeightKg: 2,
    dischargeWeightKg: 1,
    reductionWeightKg: 1,
    powerConsumptionKwh: null,
    dataCompletenessPct: 90,
    missingRecordCount: 1,
    calculationVersionId: null,
  });
  const rows = [
    summary('2026-09-07', 14),
    summary('2026-09-08', 2),
    summary('2026-09-09', null),
    summary('2026-09-11', 0),
    summary('2026-09-21', 20),
    summary('2026-11-01', 10),
  ];
  let releaseOld!: () => void;
  const oldQuery = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  let summaryRequests = 0;
  await page.route('**/api/v1/admin/esg/daily-summary**', async (route) => {
    summaryRequests++;
    const from = new URL(route.request().url()).searchParams.get('from');
    if (from?.startsWith('2026-09-30')) {
      await oldQuery;
      return json(route, { data: [summary('2026-10-01', 999)], meta: { nextCursor: 'old-page' } });
    }
    return json(route, {
      data: from === null ? rows : from.startsWith('2026-10-01') ? [summary('2026-10-02', 53)] : [],
      meta: { nextCursor: null },
    });
  });
  await page.goto('/esg/overview');
  const chart = page.getByTestId('esg-overview-trend');
  await expect(chart.locator('[data-bucket="2026-09-11"]')).toHaveAttribute('data-value', '0');
  await expect(chart.locator('[data-bucket="2026-09-09"]')).toHaveCount(0);
  await expect(page.getByTestId('esg-row-2026-09-09')).toContainText('—');
  await expect.poll(() => layoutViolations(page)).toEqual([]);
  const detailTable = page.getByTestId('esg-summary-table');
  expect(
    await detailTable.evaluate((table) => table.parentElement!.scrollWidth > table.parentElement!.clientWidth),
  ).toBe(true);
  await page.getByTestId('period-week').click();
  await expect(chart.locator('[data-bucket="2026-W37"]')).toHaveAttribute('data-value', '16');
  await expect(page.getByTestId('esg-row-2026-W37')).toContainText('16.000');
  await page.getByTestId('period-month').click();
  await expect(chart.locator('[data-bucket="2026-09"]')).toHaveAttribute('data-value', '36');
  await expect(chart.locator('[data-bucket="2026-10"]')).toHaveCount(0);
  expect((await chart.getByTestId('trend-line').getAttribute('d'))?.match(/M /g)).toHaveLength(2);
  expect(summaryRequests).toBe(1);

  const setRange = async (day: string) => {
    await page.getByTestId('esg-from-date').fill(day);
    await page.getByTestId('esg-to-date').fill(day);
    await page.getByTestId('esg-apply').click();
  };
  const delayed = (url: string) => new URL(url).searchParams.get('from')?.startsWith('2026-09-30') === true;
  try {
    const oldRequest = page.waitForRequest((request) => delayed(request.url()));
    await setRange('2026-10-01');
    await oldRequest;
    await expect(chart).toHaveCount(0);
    await setRange('2026-10-02');
    await expect(chart.locator('[data-bucket="2026-10"]')).toHaveAttribute('data-value', '53');
    await expect(chart.locator('[data-bucket]')).toHaveCount(1);
    const oldResponse = page.waitForResponse((response) => delayed(response.url()));
    releaseOld();
    await (await oldResponse).finished();
    await expect(chart.locator('[data-value="53"]')).toBeVisible();
    await expect(chart.locator('[data-value="999"]')).toHaveCount(0);
  } finally {
    releaseOld();
  }
  await setRange('2026-10-03');
  await expect(chart).toContainText('暂无趋势数据');
  await expect(chart.locator('svg')).toHaveCount(0);
  await expect(page.getByTestId('esg-empty')).toBeVisible();
});

test('任务 07 设备 ESG 五图随已应用设备和日周月切换，窄屏仍可读完整表格', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 850 });
  await seedSession(page, 'PlatformSuperAdmin');
  await routeFe11To15Apis(page);
  await page.route('**/api/v1/admin/devices?*', (route) =>
    json(route, { data: [p0Device, otherTrendDevice], meta: { nextCursor: null } }),
  );
  const report = (deviceId: string, day: string, values: readonly (number | null)[]) => ({
    reportId: `${deviceId}-${day}`,
    deviceId,
    periodStartTime: `${day}T00:00:00Z`,
    feedingWeightKg: 10,
    dischargeWeightKg: null,
    reductionWeightKg: null,
    powerConsumptionKwh: 2,
    avgO2Pct: values[0],
    avgCo2Ppm: values[1],
    avgCh4Ppm: values[2],
    avgN2oPpm: values[3],
    carbonReductionKg: values[4],
    calculationVersionId: 'fixture-version',
    dataCompletenessPct: 91,
  });
  const reports = [
    report(p0Device.id, '2026-09-07', [20, 800, 0, 2, 12]),
    report(p0Device.id, '2026-09-08', [22, 1000, 4, null, 16]),
    report(otherTrendDevice.id, '2026-10-01', [null, 410, null, null, null]),
  ];
  await page.route('**/api/v1/admin/esg/reports**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get('reportType')).toBe('EFFECTIVE');
    const id = params.get('deviceId');
    return json(route, {
      data: reports.filter((row) => id === null || row.deviceId === id),
      meta: { nextCursor: null },
    });
  });

  await page.goto('/esg/devices');
  const trend = page.getByTestId('esg-device-trends');
  const selection = page.getByTestId('esg-selected-device');
  await expect(trend).toContainText('选择一台设备并应用筛选');
  await expect(trend.getByRole('img')).toHaveCount(0);
  await expect(selection).toContainText('未指定单台设备');
  const chooseDevice = page.locator('#scope-device');
  const apply = page.getByTestId('esg-device-apply');
  await page.locator('#scope-region').selectOption(p0Device.site.region);
  await page.locator('#scope-subregion').selectOption(p0Device.site.subregion);
  await page.locator('#scope-site').selectOption(p0Device.site.id);
  await chooseDevice.selectOption(p0Device.id);
  await expect(trend.getByRole('img')).toHaveCount(0);
  await expect(selection).toContainText('未指定单台设备');
  await apply.click();
  await expect(trend).toContainText(p0Device.serialNumber);
  await expect(selection).toContainText(p0Device.serialNumber);
  await expect(trend.getByRole('img')).toHaveCount(5);
  await expect(trend.getByTestId('esg-device-trend-avgCh4Ppm').locator('[data-value="0"]')).toBeVisible();
  const n2o = trend.getByTestId('esg-device-trend-avgN2oPpm');
  await expect(n2o.locator('[data-value="2"]')).toBeVisible();
  await expect(n2o.locator('[data-bucket="2026-09-08"]')).toHaveCount(0);
  await expect.poll(() => layoutViolations(page)).toEqual([]);
  const detailTable = page.getByTestId('esg-device-metrics');
  expect(
    await detailTable.evaluate((table) => table.parentElement!.scrollWidth > table.parentElement!.clientWidth),
  ).toBe(true);

  await page.getByTestId('esg-device-period-week').click();
  const co2 = trend.getByTestId('esg-device-trend-avgCo2Ppm');
  await expect(co2.locator('[data-bucket="2026-W37"]')).toHaveAttribute('data-value', '900');
  await expect(page.getByTestId('esg-device-row-dev-p0-2026-W37')).toContainText('900.00 ppm');
  await page.getByTestId('esg-device-period-month').click();
  await expect(
    trend.getByTestId('esg-device-trend-carbonReductionKg').locator('[data-bucket="2026-09"]'),
  ).toHaveAttribute('data-value', '28');
  await chooseDevice.selectOption(otherTrendDevice.id);
  await expect(co2.locator('[data-value="900"]')).toBeVisible();
  await expect(selection).toContainText(p0Device.serialNumber);
  await apply.click();
  await expect(trend).toContainText(otherTrendDevice.serialNumber);
  await expect(selection).toContainText(otherTrendDevice.serialNumber);
  await expect(co2.locator('[data-bucket="2026-10"]')).toHaveAttribute('data-value', '410');
  await expect(trend.getByText('暂无趋势数据', { exact: true })).toHaveCount(4);
  await expect(trend.locator('[data-bucket="2026-09"]')).toHaveCount(0);
  await expect(page.getByTestId('esg-device-row-dev-p0-2026-09')).toHaveCount(0);
});

test('任务 07 查看设备保留上海七日表格，切换设备后不会沿用旧曲线', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 850 });
  await seedSession(page, 'PlatformSuperAdmin');
  await routeP0Apis(page);
  const devices = [p0Device, otherTrendDevice];
  const days = [null, 12, 15, null, 0, null, 21].map((carbonReductionKg, index) => ({
    summaryDate: `2026-09-0${index + 1}`,
    carbonReductionKg,
    powerConsumptionKwh: null,
    feedingWeightKg: null,
  }));
  await page.route('**/api/v1/admin/devices**', (route) => {
    const [, , , , , id, action] = new URL(route.request().url()).pathname.split('/');
    const device = devices.find((candidate) => candidate.id === id);
    if (!id) return json(route, { data: devices, meta: { nextCursor: null } });
    if (!action) return json(route, { data: device });
    if (action !== 'console') return route.fallback();
    return json(route, {
      data: {
        ...p0Console,
        device: { ...p0Console.device, deviceId: id, serialNumber: device?.serialNumber },
        latestMedia: null,
        esgLast7Days: id === p0Device.id ? days : days.map((day) => ({ ...day, carbonReductionKg: null })),
      },
    });
  });
  await page.goto('/devices/view?deviceId=dev-p0');
  const chart = page.getByTestId('console-esg-trend');
  const table = page.getByTestId('console-esg7d').getByRole('table');
  await expect(table.locator('tbody tr')).toHaveCount(7);
  await expect(chart.locator('[data-bucket="2026-09-05"]')).toHaveAttribute('data-value', '0');
  await expect(chart.locator('[data-bucket="2026-09-04"]')).toHaveCount(0);
  await expect(chart.getByTestId('trend-line')).toHaveAttribute('d', /M.*L.*M.*M/);
  await expect.poll(() => layoutViolations(page)).toEqual([]);
  await page.locator('#scope-device').selectOption(otherTrendDevice.id);
  await page.getByTestId('view-apply').click();
  await expect(page.getByTestId('device-console')).toContainText(otherTrendDevice.serialNumber);
  await expect(chart).toContainText('暂无趋势数据');
  await expect(chart.locator('svg')).toHaveCount(0);
  await expect(table.locator('tbody tr')).toHaveCount(7);
});

test('CMP-19 selects eligible devices and recovers when the server invalidates a selection', async ({ page }) => {
  await seedSession(page, 'PlatformOperator');
  const invalidAtSubmit = { ...p0Device, id: 'dev-changed', serialNumber: 'SN-CHANGED' };
  const valid = {
    ...p0Device,
    id: 'dev-valid',
    serialNumber: 'SN-VALID-' + '1234567890'.repeat(7),
    customer: { id: 'cust-b', name: '租户 B' },
    site: null,
  };
  const unnamed = { ...p0Device, id: 'dev-unnamed', serialNumber: 'SN-NAMELESS', alias: null };
  const retired = { ...p0Device, id: 'dev-retired', lifecycleStatus: 'Retired' };
  const unassigned = { ...p0Device, id: 'dev-unassigned', customer: null, site: null };
  const bodies: Record<string, unknown>[] = [];
  const deviceCursors: (string | null)[] = [];

  await page.route('**/api/v1/admin/consumables**', (route) => json(route, { data: [], meta: { nextCursor: null } }));
  await page.route('**/api/v1/admin/devices**', (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    deviceCursors.push(cursor);
    return cursor === null
      ? json(route, { data: [retired, unassigned, invalidAtSubmit], meta: { nextCursor: 'devices-page-2' } })
      : json(route, { data: [valid, unnamed], meta: { nextCursor: null } });
  });
  await page.route('**/api/v1/admin/consumable-requests**', (route) => {
    if (route.request().method() === 'GET') return json(route, { data: [] });
    const body = route.request().postDataJSON() as Record<string, unknown>;
    bodies.push(body);
    if (body['deviceId'] === invalidAtSubmit.id) {
      return json(
        route,
        { error: { code: 'CONFLICT', message: 'The device is retired', requestId: 'req-changed' } },
        409,
      );
    }
    const replayed = bodies.length > 2;
    return json(route, { data: { requestId: 'request-cmp19', replayed } }, replayed ? 200 : 201);
  });

  await page.goto('/consumables');
  const open = page.getByTestId('consumable-request-create-open');
  await expect(open).toBeEnabled();
  expect(deviceCursors).toEqual([]);
  await open.click();
  const modal = page.getByTestId('consumable-create-form');
  const select = modal.getByTestId('consumable-create-device');
  const type = modal.getByTestId('consumable-create-type');
  const submit = modal.getByTestId('consumable-create-submit');
  await expect(select.locator('option')).toHaveCount(4);
  expect(deviceCursors).toEqual([null, 'devices-page-2']);
  for (const sameAlias of [invalidAtSubmit, valid]) {
    await expect(select.locator(`option[value="${sameAlias.id}"]`)).toHaveText(
      `${sameAlias.alias}（${sameAlias.serialNumber}）`,
    );
  }
  await expect(select.locator(`option[value="${unnamed.id}"]`)).toHaveText(unnamed.serialNumber);
  for (const device of [retired, unassigned]) {
    await expect(select.locator(`option[value="${device.id}"]`)).toHaveCount(0);
  }
  await expect(type.locator('option:not([value=""])')).toHaveText(['活性碳包', '特制活性菌']);
  await type.selectOption({ label: '活性碳包' });
  await modal.getByLabel('按设备硬件 ID 搜索').fill(valid.id);
  await expect(modal.getByText('没有符合搜索条件的可用设备。')).toBeVisible();
  await expect(submit).toBeDisabled();
  expect(bodies).toEqual([]);
  await modal.getByLabel('按设备硬件 ID 搜索').fill(valid.alias);
  await expect(modal.getByText('没有符合搜索条件的可用设备。')).toBeVisible();
  await modal.getByLabel('按设备硬件 ID 搜索').clear();
  await select.selectOption(invalidAtSubmit.id);
  await modal.getByTestId('consumable-create-note').fill('保留备注');
  await submit.click();
  await expect(modal.getByTestId('consumable-device-error')).toBeVisible();
  await expect(select).toHaveAttribute('aria-invalid', 'true');
  await expect(submit).toBeDisabled();
  await expect(select.locator(`option[value="${invalidAtSubmit.id}"]`)).toHaveCount(0);

  await modal.getByLabel('按设备硬件 ID 搜索').fill(valid.serialNumber.toLowerCase());
  await select.selectOption(valid.id);
  await submit.click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByTestId('action-notice')).toContainText('request-cmp19');
  expect(bodies.at(-1)).toEqual({ deviceId: valid.id, consumableType: 'CARBON_FILTER', note: '保留备注' });

  await open.click();
  await select.selectOption(valid.id);
  await type.selectOption('CARBON_FILTER');
  await submit.click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByTestId('action-notice')).toContainText('幂等返回现有记录');
  expect(bodies.map((body) => body['deviceId'])).toEqual([invalidAtSubmit.id, valid.id, valid.id]);
});

test('CMP-25 resets applied scope, dates, pagination and export while holding the Customer scope', async ({ page }) => {
  await seedSession(page, 'CustomerAdmin', { customerId: 'cust-a' });
  await routeFe11To15Apis(page);
  const reports: Record<string, string>[] = [];
  const exports: Record<string, unknown>[] = [];
  const base = { customerId: 'cust-a', reportType: 'EFFECTIVE' };
  const scoped = {
    region: p0Device.site.region,
    subregion: p0Device.site.subregion,
    siteId: p0Device.site.id,
    deviceId: p0Device.id,
  };
  const range = { from: '2026-09-30T16:00:00.000Z', to: '2026-10-01T15:59:59.999Z' };
  const changedRange = { from: '2026-10-01T16:00:00.000Z', to: '2026-10-02T15:59:59.999Z' };
  let releaseOldPage!: () => void;
  const oldPage = new Promise<void>((resolve) => {
    releaseOldPage = resolve;
  });
  let delayChangedQuery = true;
  await page.route('**/api/v1/admin/esg/reports**', async (route) => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams);
    reports.push(query);
    if (delayChangedQuery && query['from'] === changedRange.from && !query['cursor']) {
      await oldPage;
      return json(route, { data: [], meta: { nextCursor: 'discarded-page' } });
    }
    const nextCursor = query['cursor'] ? null : query['from'] ? 'filtered-page-2' : 'all-page-2';
    return json(route, { data: [], meta: { nextCursor } });
  });
  await page.route('**/api/v1/admin/esg/exports', (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    exports.push(body);
    return json(
      route,
      {
        data: {
          exportId: `cmp25-${exports.length}`,
          dataset: 'REPORTS',
          status: 'PENDING',
          filters: body,
          rowCount: null,
          downloadUrl: null,
          urlExpiresAt: null,
          urlExpired: false,
          error: null,
          requestedBy: 'fixture',
          createdAt: '2026-10-01T00:00:00Z',
          completedAt: null,
        },
      },
      202,
    );
  });

  await page.goto('/esg/devices');
  const filter = page.getByTestId('esg-device-filter');
  const from = page.getByTestId('esg-device-from-date');
  const to = page.getByTestId('esg-device-to-date');
  const apply = page.getByTestId('esg-device-apply');
  const exportButton = page.getByTestId('esg-device-export-csv');
  const reset = filter.getByRole('button', { name: '重置' });
  const selectScope = async () => {
    await filter.locator('#scope-region').selectOption(p0Device.site.region);
    await filter.locator('#scope-subregion').selectOption(p0Device.site.subregion);
    await filter.locator('#scope-site').selectOption(p0Device.site.id);
    await filter.locator('#scope-device').selectOption(p0Device.id);
  };
  await expect(page.getByTestId('esg-device-empty')).toBeVisible();
  await filter.locator('#scope-region').selectOption(scoped.region);
  await apply.click();
  const regionOnly = { ...base, region: scoped.region };
  await expect.poll(() => reports.slice(-2)).toEqual([regionOnly, { ...regionOnly, cursor: 'all-page-2' }]);
  // 编辑中的子区域不应进入已应用区域的导出任务。
  await filter.locator('#scope-subregion').selectOption(scoped.subregion);
  await exportButton.click();
  await expect.poll(() => exports.at(-1)).toEqual({ dataset: 'REPORTS', ...regionOnly });
  await selectScope();
  await from.fill('2026-10-01');
  await to.fill('2026-10-01');
  await apply.click();
  const filtered = { ...base, ...scoped, ...range };
  await expect.poll(() => reports.slice(-2)).toEqual([filtered, { ...filtered, cursor: 'filtered-page-2' }]);
  await exportButton.click();
  await expect.poll(() => exports.at(-1)).toEqual({ dataset: 'REPORTS', ...base, ...scoped, ...range });
  await expect(page.getByTestId('esg-device-export-job')).toBeVisible();

  await from.fill('2026-10-02');
  await to.fill('2026-10-02');
  const changed = { ...base, ...scoped, ...changedRange };
  await apply.click();
  await expect.poll(() => reports.at(-1)).toEqual(changed);
  await to.fill('2026-10-01');
  await apply.click();
  await expect(page.getByTestId('esg-device-date-error')).toBeVisible();
  await expect(reset).toHaveCount(1);
  await reset.click();
  for (const id of ['#scope-region', '#scope-subregion', '#scope-site', '#scope-device']) {
    await expect(filter.locator(id)).toHaveValue('');
  }
  await expect(from).toHaveValue('');
  await expect(to).toHaveValue('');
  await expect(page.getByTestId('esg-device-date-error')).toHaveCount(0);
  await expect(page.getByTestId('esg-device-query-hint')).toHaveCount(0);
  await expect(page.getByTestId('esg-device-export-job')).toHaveCount(0);
  await expect.poll(() => reports.slice(-2)).toEqual([base, { ...base, cursor: 'all-page-2' }]);
  await exportButton.click();
  await expect.poll(() => exports.at(-1)).toEqual({ dataset: 'REPORTS', ...base });

  const discarded = page.waitForResponse(
    (response) => new URL(response.url()).searchParams.get('from') === changedRange.from,
  );
  delayChangedQuery = false;
  releaseOldPage();
  await discarded;
  await selectScope();
  await from.fill('2026-10-02');
  await to.fill('2026-10-02');
  await apply.click();
  await expect.poll(() => reports.slice(-2)).toEqual([changed, { ...changed, cursor: 'filtered-page-2' }]);
  expect(reports.some((query) => query['cursor'] === 'discarded-page')).toBe(false);
});

test('E/T12 R20 device and legacy requests remain actionable across admin intake cutover and rollback', async ({
  page,
}) => {
  await seedSession(page, 'PlatformOperator');
  await page.setViewportSize({ width: 375, height: 900 });
  const timestamp = '2026-11-24T03:00:00Z';
  const base = {
    customerId: 'cust-a',
    consumableType: 'CARBON_FILTER',
    status: 'PENDING',
    version: 1,
    requestedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    processedBy: null,
    processNote: null,
    stageNotes: { request: { note: '设备上报需要更换', source: 'RECORDED' } },
  };
  const rows = [
    {
      ...base,
      requestId: 't12-device',
      deviceId: 'fixture-device-t12',
      serialNumber: 'SN-DEVICE-T12',
      requestedBy: 'fixture-device-t12',
      source: 'DEVICE',
    },
    {
      ...base,
      requestId: 't12-admin',
      consumableType: 'BIO_ADDITIVE',
      deviceId: 'fixture-legacy-t12',
      serialNumber: 'SN-LEGACY-T12',
      requestedBy: 'fixture-admin',
      source: 'ADMIN',
      stageNotes: { request: { note: '存量平台申请', source: 'RECORDED' } },
    },
  ];
  let switched = false;
  let releaseCutoverList!: () => void;
  const cutoverList = new Promise<void>((resolve) => {
    releaseCutoverList = resolve;
  });
  const writes: Array<{ requestId: string; action: string; version: string | undefined }> = [];
  await page.route('**/api/v1/admin/consumables**', (route) => json(route, { data: [], meta: { nextCursor: null } }));
  await page.route('**/api/v1/admin/consumable-requests**', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      if (switched) await cutoverList;
      const current = new URL(request.url()).searchParams.get('status') === 'OPEN';
      const open = rows.filter((row) => row.status === 'PENDING' || row.status === 'PROCESSING');
      return json(route, {
        data: current ? open : rows,
        meta: {
          legacyCreationOffered: !switched,
          nextCursor: null,
          openCounts: {
            CARBON_FILTER: open.filter((row) => row.consumableType === 'CARBON_FILTER').length,
            BIO_ADDITIVE: open.filter((row) => row.consumableType === 'BIO_ADDITIVE').length,
          },
        },
      });
    }
    const [requestId, action] = new URL(request.url()).pathname.split('/').slice(-2) as [string, string];
    const index = rows.findIndex((row) => row.requestId === requestId);
    expect(index).toBeGreaterThanOrEqual(0);
    writes.push({ requestId, action, version: request.headers()['if-match'] });
    const stage = action === 'process' ? 'processing' : action === 'complete' ? 'completion' : 'cancellation';
    const status = action === 'process' ? 'PROCESSING' : action === 'complete' ? 'COMPLETED' : 'CANCELLED';
    rows[index] = {
      ...rows[index]!,
      status,
      version: rows[index]!.version + 1,
      stageNotes: { ...rows[index]!.stageNotes, [stage]: { note: request.postDataJSON().note, source: 'RECORDED' } },
    };
    return json(route, { data: rows[index] });
  });

  await page.goto('/consumables');
  const trigger = page.getByTestId('consumable-request-create-open');
  await expect(trigger).toBeEnabled();
  switched = true;
  await page.reload();
  const list = page.getByTestId('consumable-requests-table');
  await expect(list).toBeVisible();
  await expect(trigger).toHaveCount(0);
  releaseCutoverList();
  const deviceRow = list.getByRole('row').filter({ hasText: 'SN-DEVICE-T12' });
  const adminRow = list.getByRole('row').filter({ hasText: 'SN-LEGACY-T12' });
  await expect(deviceRow.getByRole('cell', { name: '设备', exact: true })).toBeVisible();
  await expect(adminRow.getByRole('cell', { name: '平台', exact: true })).toBeVisible();
  await expect(deviceRow.getByText('活性碳包', { exact: true })).toBeVisible();
  await expect(adminRow.getByText('特制活性菌', { exact: true })).toBeVisible();
  await expect(deviceRow).not.toContainText('fixture-device-t12');
  await expect(trigger).toHaveCount(0);

  for (const [action, requestId, note] of [
    ['process', 't12-device', '运维已接单'],
    ['complete', 't12-device', '已完成更换'],
    ['cancel', 't12-admin', '存量申请确认取消'],
  ] as const) {
    await page.getByTestId(`consumable-${action}-${requestId}`).click();
    const dialog = page.getByTestId('consumable-action-form');
    await dialog.getByTestId('consumable-action-note').fill(note);
    await dialog.getByTestId('consumable-action-submit').click();
    if (action === 'process')
      await expect(page.getByTestId(`consumable-request-notes-${requestId}`)).toContainText(note);
    else await expect(list.getByTestId(`consumable-request-status-${requestId}`)).toHaveCount(0);
  }
  const showHistory = async () => {
    await expect(list).toContainText('无待处理需求');
    await page.getByTestId('request-filter-status').selectOption('');
    await page.getByTestId('request-filter-search').click();
  };
  await showHistory();
  await expect(page.getByTestId('consumable-request-notes-t12-admin')).toContainText('存量申请确认取消');
  // CP-04: both device and legacy admin history retranslate without altering the saved notes.
  await expect(deviceRow.getByText('活性碳包', { exact: true })).toBeVisible();
  await expect(adminRow.getByText('特制活性菌', { exact: true })).toBeVisible();
  const language = page.getByTestId('language-select');
  await language.selectOption('en');
  await expect(deviceRow.getByText('Activated Carbon Bag', { exact: true })).toBeVisible();
  await expect(adminRow.getByText('Special Active Bacteria', { exact: true })).toBeVisible();
  await expect(adminRow).toContainText('存量申请确认取消');
  await expect(list).not.toContainText(/CARBON_FILTER|BIO_ADDITIVE|活性碳包|特制活性菌/);
  expect(await layoutViolations(page)).toEqual([]);
  await language.selectOption('zh-CN');
  await expect(adminRow.getByText('特制活性菌', { exact: true })).toBeVisible();
  for (const note of ['设备上报需要更换', '运维已接单', '已完成更换']) {
    await expect(page.getByTestId('consumable-request-notes-t12-device')).toContainText(note);
  }
  expect(writes).toEqual([
    { requestId: 't12-device', action: 'process', version: '1' },
    { requestId: 't12-device', action: 'complete', version: '2' },
    { requestId: 't12-admin', action: 'cancel', version: '1' },
  ]);
  switched = false;
  await page.reload();
  await expect(trigger).toBeEnabled();
  await showHistory();
  await expect(deviceRow.getByRole('cell', { name: '设备', exact: true })).toBeVisible();
  await expect(adminRow.getByRole('cell', { name: '平台', exact: true })).toBeVisible();
});
