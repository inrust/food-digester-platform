import { expect } from '@playwright/test';
import { test } from './qa05-fixture.js';
import { json, p0Device, routeP0Apis, seedSession } from './qa05-api-fixtures.js';

test('CMP-34 consumables still read thresholds after business settings page removal', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await seedSession(page, 'PlatformSuperAdmin');
  const base = { version: 7, updatedBy: 'fixture-user', updatedAt: '2026-09-10T00:00:00Z' };
  const threshold = {
    ...base,
    key: 'alarm.thresholds',
    value: {
      CONSUMABLE_REMAINING_PERCENT: { warning: 40, major: 60, critical: 90 },
      TEMPERATURE_HIGH: { warning: 72, major: 82 },
    },
    runtimeStatus: 'ACTIVE',
    runtimeConsumer: 'FE-18',
  };
  const reading = (remainingPercent: number) => ({
    remainingPercent,
    remainingDisplay: remainingPercent + '%',
    stale: false,
    observedAt: base.updatedAt,
  });
  const settingRequests: string[] = [];
  await page.route('**/api/v1/admin/settings**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    settingRequests.push(request.method() + ':' + path);
    expect(request.method()).toBe('GET');
    expect(path).toBe('/api/v1/admin/settings/alarm.thresholds');
    return json(route, { data: threshold });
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
          consumables: { CARBON_FILTER: reading(50), BIO_ADDITIVE: reading(85) },
        },
      ],
      meta: { nextCursor: null },
    }),
  );
  await page.route('**/api/v1/admin/consumable-requests**', (route) => json(route, { data: [] }));

  await page.goto('/consumables');
  await expect(page.getByTestId('consumable-carbon-cmp-t09-device').locator('.consumable-bar')).toHaveAttribute(
    'data-level',
    'mid',
  );
  await expect(page.getByTestId('consumable-bio-cmp-t09-device').locator('.consumable-bar')).toHaveAttribute(
    'data-level',
    'ok',
  );
  await expect(page.getByTestId('consumable-threshold-source')).toContainText('v7');

  threshold.value.CONSUMABLE_REMAINING_PERCENT.warning = 55;
  threshold.version++;
  await page.reload();
  await expect(page.getByTestId('consumable-carbon-cmp-t09-device').locator('.consumable-bar')).toHaveAttribute(
    'data-level',
    'low',
  );
  await expect(page.getByTestId('consumable-threshold-source')).toContainText('v8');
  expect(settingRequests).toEqual([
    'GET:/api/v1/admin/settings/alarm.thresholds',
    'GET:/api/v1/admin/settings/alarm.thresholds',
  ]);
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
