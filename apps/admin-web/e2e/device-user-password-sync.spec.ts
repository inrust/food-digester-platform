import { expect } from '@playwright/test';
import { test } from './qa05-fixture.js';
import { json, routeP0Apis, seedSession } from './qa05-api-fixtures.js';

test('CP-09 改密后刷新账户版本，分别显示通知、全量快照与设备应用证据', async ({ page }, info) => {
  await seedSession(page, 'CustomerAdmin');
  await routeP0Apis(page);
  await page.addInitScript(() => localStorage.setItem('fdp.admin.lang.v1', 'zh-CN'));
  const deviceId = 'dev-p0',
    deviceUserId = 'du-cp09';
  const at = '2026-12-19T04:00:00Z';
  const account = {
    deviceUserId,
    customerId: 'cust-a',
    customerName: '租户 A',
    username: 'admin',
    role: 'admin',
    assignedDeviceId: deviceId,
    passwordConfigured: true,
    displayName: null,
    status: 'ACTIVE',
    activeDeviceCount: 1,
    createdAt: at,
    updatedAt: at,
  };
  const password = 'cp09-browser-fixture';
  const logs: string[] = [];
  page.on('console', (message) => logs.push(message.text()));
  const patches: number[] = [];
  let version = 1;
  let stage: 'NOT_SERVED' | 'SERVED' | 'ACKNOWLEDGED' = 'ACKNOWLEDGED';
  await page.route('**/api/v1/admin/device-users**', (route) => {
    const request = route.request(),
      url = new URL(request.url());
    expect(url.searchParams.get('scopeDeviceId')).toBe(deviceId);
    expect(url.searchParams.has('password')).toBe(false);
    if (request.method() === 'PATCH') {
      expect(url.pathname).toBe('/api/v1/admin/device-users/' + deviceUserId);
      patches.push(Number(request.headers()['if-match']));
      expect(request.postDataJSON()).toEqual({ password, reason: '定期轮换' });
      version++;
      stage = 'NOT_SERVED';
      return json(route, { data: { ...account, version } });
    }
    expect(request.method()).toBe('GET');
    if (url.pathname.endsWith('/device-users')) return json(route, { data: [{ ...account, version }] });
    const served = stage !== 'NOT_SERVED';
    return json(route, {
      data: {
        ...account,
        version,
        assignments: [{ assignmentId: 'grant-1', deviceId, status: 'ACTIVE', assignedAt: at, revokedAt: null }],
        syncStates: [
          {
            deviceId,
            entityVersion: version,
            notificationStatus: 'PUBLISHED',
            notificationPublishedAt: at,
            deliveredEntityVersion: served ? version : null,
            snapshotStatus: stage,
            snapshotServedAt: served ? at : null,
            deviceReportedLastSyncAt: stage === 'ACKNOWLEDGED' ? at : null,
            deviceApplyStatus: 'NOT_REPORTED',
          },
        ],
      },
    });
  });
  await page.goto('/device-users?deviceId=' + deviceId);
  await page.getByTestId('device-user-detail-' + deviceUserId).click();
  for (const id of ['create', 'edit', 'disable', 'assign', 'assign-existing', 'revoke']) {
    await expect(page.getByTestId('device-user-' + id)).toHaveCount(0);
  }
  const status = page.getByTestId('user-sync-' + deviceId);
  await expect(status).toContainText('设备后续同步已确认 v1');
  await page.getByTestId('device-user-password-reset').click();
  await expect(page.getByTestId('device-user-password-form')).toContainText('其他设备');
  const input = page.getByTestId('reset-password');
  await expect(input).toHaveAttribute('type', 'password');
  await input.fill(password);
  await page.getByTestId('reset-reason').fill('定期轮换');
  await page.getByTestId('reset-submit').click();
  await expect(input).toHaveCount(0);
  await expect(page.getByTestId('action-notice')).toContainText('全部有效账户');
  await expect(page.getByTestId('detail-version')).toHaveText('v2');
  expect(patches).toEqual([1]);
  await expect(status).toContainText('已发布');
  await expect(status).toContainText('尚未提供');
  await expect(status).not.toContainText('已确认 v1');
  await expect(status).toContainText('协议未上报');
  await page.getByTestId('device-user-sync-states').screenshot({ path: info.outputPath('cp09-pending.png') });
  stage = 'SERVED';
  await page.getByTestId('device-user-detail-refresh').click();
  await expect(status).toContainText('服务端已提供 v2');
  stage = 'ACKNOWLEDGED';
  await page.getByTestId('device-user-detail-refresh').click();
  await expect(status).toContainText('设备后续同步已确认 v2');
  await expect(status).toContainText('协议未上报');
  await page.getByTestId('device-user-sync-states').screenshot({ path: info.outputPath('cp09-confirmed.png') });
  const browserState = await page.evaluate(() =>
    [document.body.innerHTML, JSON.stringify(localStorage), JSON.stringify(sessionStorage), location.href].join(''),
  );
  expect(
    [browserState, ...logs].some((value) => value.includes(password) || /passwordHash|\$argon2id\$/i.test(value)),
  ).toBe(false);
});
