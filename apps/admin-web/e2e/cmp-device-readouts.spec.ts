import { expect } from '@playwright/test';
import { test } from './qa05-fixture.js';
import {
  dashboard,
  json,
  layoutViolations,
  p0Console,
  p0Device,
  routeP0Apis,
  seedSession,
} from './qa05-api-fixtures.js';

const scenarios = [
  {
    name: '上报与云端授权有值',
    connectivity: 'ONLINE',
    heartbeatLicense: 'Expired',
    version: '7.1.0',
    source: 'HEARTBEAT',
    sourceLabel: '上报记录',
    license: 'Active',
  },
  {
    name: '离线历史固件及无上报授权',
    connectivity: 'OFFLINE',
    heartbeatLicense: null,
    version: '5.0.31',
    source: 'HEARTBEAT',
    sourceLabel: '历史上报',
    license: 'Active',
  },
  {
    name: '固件仅有台账记录',
    connectivity: 'OFFLINE',
    heartbeatLicense: null,
    version: '6.0.2',
    source: 'INVENTORY',
    sourceLabel: '台账记录',
    license: 'Active',
  },
  {
    name: '没有授权和固件记录',
    connectivity: 'OFFLINE',
    heartbeatLicense: 'Active',
    version: null,
    source: null,
    sourceLabel: null,
    license: null,
  },
] as const;

for (const scenario of scenarios) {
  test(`五页设备读数一致：${scenario.name}`, async ({ page }) => {
    await seedSession(page, 'PlatformSuperAdmin');
    await routeP0Apis(page);
    const firmware = scenario.version === null ? null : { version: scenario.version, source: scenario.source };
    const device = {
      ...p0Device,
      connectivity: scenario.connectivity,
      firmwareVersion: scenario.source === 'HEARTBEAT' ? 'old-inventory' : scenario.version,
      firmware,
      license:
        scenario.license === null
          ? null
          : {
              licenseId: 'readout-license',
              status: scenario.license,
              validFrom: '2026-01-01',
              validTo: '2027-01-01',
              entitlements: [],
            },
    };
    await page.route('**/api/v1/admin/devices?*', (route) =>
      json(route, { data: [device], meta: { nextCursor: null } }),
    );
    await page.route('**/api/v1/admin/devices/dev-p0', (route) => json(route, { data: device }));
    await page.route('**/api/v1/admin/devices/dev-p0/console', (route) =>
      json(route, {
        data: {
          ...p0Console,
          latestMedia: null,
          device: {
            ...p0Console.device,
            connectivity: scenario.connectivity,
            firmware,
            firmwareVersion: scenario.version,
            licenseStatus: scenario.heartbeatLicense,
          },
        },
      }),
    );
    await page.route('**/api/v1/admin/commands**', (route) => json(route, { data: [], meta: { nextCursor: null } }));
    await page.route('**/api/v1/admin/onboarding/requests**', (route) =>
      json(route, { data: [], meta: { nextCursor: null } }),
    );
    await page.route('**/api/v1/admin/dashboard/overview**', (route) => {
      const card = dashboard.deviceCards[0]!;
      return json(route, {
        data: {
          ...dashboard,
          deviceCards: [
            {
              ...card,
              deviceId: device.id,
              serialNumber: device.serialNumber,
              connectivity: scenario.connectivity,
              firmware,
              firmwareVersion: scenario.version,
              licenseStatus: scenario.heartbeatLicense,
              cloudLicenseStatus: scenario.license,
            },
          ],
        },
      });
    });
    for (const [path, root] of [
      ['/dashboard', 'device-card-dev-p0'],
      ['/devices/groups', 'device-groups-page'],
      ['/devices/view?deviceId=dev-p0', 'device-console'],
      ['/devices/operate?deviceId=dev-p0', 'device-status-panel'],
      ['/devices/manage?deviceId=dev-p0', 'device-manage-page'],
    ]) {
      await page.goto(path!);
      const surface = page.getByTestId(root!);
      await expect(surface).toContainText(p0Device.serialNumber);
      const licenseBadge = surface.locator('[data-axis="license"]');
      await expect(licenseBadge).toHaveAttribute('data-value', scenario.license ?? 'NoLicense');
      await expect(licenseBadge).toContainText(scenario.license === null ? '无授权' : '授权有效');
      await expect(surface.getByTestId('device-firmware-value')).toHaveText(
        scenario.version === null ? '—' : `${scenario.version} （${scenario.sourceLabel}）`,
      );
    }
  });
}

test('CP-06 监控页中英文仅展示九项读数，隐藏 N₂O 不留空位', async ({ page }, info) => {
  await seedSession(page, 'PlatformSuperAdmin');
  await routeP0Apis(page);
  const reading = (avg: number, unit: string) => ({ avg, min: avg - 0.1, max: avg + 0.1, unit });
  let reported = true;
  await page.route('**/api/v1/admin/devices/dev-p0/console', (route) =>
    json(route, {
      data: {
        ...p0Console,
        latestMedia: null,
        metrics: {
          ...p0Console.metrics,
          metrics: {
            powerConsumptionKw: reading(1.8, 'kW'),
            humidityPct: reading(65, '%'),
            siloTemperatureC: reading(30, '°C'),
            heatTemperatureC: reading(75, '°C'),
            chamberWeightKg: reading(12.5, 'kg'),
            currentAmp: reading(8.2, 'A'),
            o2Pct: reading(20.5, '%'),
            co2Ppm: reading(900, 'ppm'),
            ch4Ppm: reported ? reading(12, 'ppm') : null,
            ...(reported ? { n2oPpm: reading(7.125, 'ppm') } : {}),
          },
        },
      },
    }),
  );
  await page.goto('/devices/view?deviceId=dev-p0');
  const panel = page.getByTestId('console-sensors');
  const tiles = panel.locator('.sensor-item');
  const assertVisibleReadings = async () => {
    await expect(tiles).toHaveCount(9);
    await expect(panel.getByTestId('sensor-n2oPpm')).toHaveCount(0);
    await expect(panel).not.toContainText(/N₂O|N2O|一氧化二氮|Nitrous oxide|7\.125/i);
    await expect(panel.getByTestId('sensor-o2Pct').locator('.value')).toHaveText('20.5 %');
    await expect(panel.getByTestId('sensor-co2Ppm').locator('.value')).toHaveText('900 ppm');
    await expect(panel.getByTestId('sensor-ch4Ppm').locator('.value')).toHaveText(reported ? '12 ppm' : '—');
    for (const tile of await tiles.all()) await expect(tile).toBeVisible();
    expect(await layoutViolations(page)).toEqual([]);
  };
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    for (const language of ['zh-CN', 'en']) {
      await page.getByTestId('language-select').selectOption(language);
      const zh = language === 'zh-CN';
      await expect(panel.getByRole('heading')).toHaveText(zh ? '最新传感器读数（9 类）' : 'Latest sensor readings (9)');
      await expect(tiles.locator('.label')).toHaveText(
        zh
          ? ['功耗', '湿度', '筒仓温度', '热泵温度', '厨余重量', '马达电流', '氧气', '二氧化碳', '甲烷']
          : [
              'Power consumption',
              'Humidity',
              'Silo temperature',
              'Heat pump temperature',
              'Food waste weight',
              'Motor current',
              'Oxygen',
              'Carbon dioxide',
              'Methane',
            ],
      );
      await assertVisibleReadings();
      const rowSizes = await tiles.evaluateAll((items) => {
        const rows = new Map<number, number>();
        for (const item of items) {
          const top = item.getBoundingClientRect().top;
          rows.set(top, (rows.get(top) ?? 0) + 1);
        }
        return [...rows.values()];
      });
      expect(rowSizes).toEqual(width === 1440 ? [3, 3, 3] : Array(9).fill(1));
      await panel.screenshot({ path: info.outputPath(`sensors-${language}-${width}.png`), animations: 'disabled' });
    }
  }
  reported = false;
  await page.reload();
  await assertVisibleReadings();
});

test('客户只读账号无法借直达页面读取其他租户的授权和固件', async ({ page }) => {
  await seedSession(page, 'CustomerViewer', { customerId: 'cust-a' });
  await routeP0Apis(page);
  await page.route('**/api/v1/admin/devices/dev-foreign**', (route) =>
    json(route, { error: { code: 'NOT_FOUND', message: 'Unavailable', requestId: 'fixture-scope' } }, 404),
  );
  for (const path of ['/devices/view', '/devices/manage']) {
    await page.goto(`${path}?deviceId=dev-foreign`);
    await expect(page.getByTestId('error-generic')).toBeVisible();
    await expect(page.locator('[data-axis="license"]')).toHaveCount(0);
    await expect(page.getByTestId('device-firmware-value')).toHaveCount(0);
  }
  await page.goto('/devices/operate?deviceId=dev-foreign');
  await expect(page.getByRole('heading', { name: '403' })).toBeVisible();
});
