import { expect } from '@playwright/test';
import { test } from './qa05-fixture.js';
import { dashboard, json, p0Console, p0Device, routeP0Apis, seedSession } from './qa05-api-fixtures.js';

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
