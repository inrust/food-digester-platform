import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { test } from './qa05-fixture.js';
import { json, layoutViolations, routeP0Apis, seedSession } from './qa05-api-fixtures.js';

const configurationId = 'cmp-model-plan';
const time = '2026-09-06T09:00:00Z';
const summary = {
  configurationId,
  name: 'Fixture model plan',
  targetModel: 'CMP-MODEL',
  targetDeviceId: null,
  versionCount: 3,
  latestPublishedVersion: 2,
  createdBy: 'fixture-admin',
  createdAt: time,
};
const versions = [1, 2, 3].map((version) => ({
  configurationId,
  versionId: 'fixture-version-' + version,
  version,
  status: version === 3 ? 'DRAFT' : 'PUBLISHED',
  createdAt: time,
  effectiveAt: version === 1 ? time : version === 2 ? '2026-10-01T00:00:00Z' : null,
  changeNote: null,
  payload: { heartbeatInterval: 60, telemetryInterval: 30, cameraRefreshInterval: 5, temperatureThreshold: 85 },
}));
const empty = { ...summary, configurationId: 'cmp-empty-plan', name: 'Fixture empty plan', versionCount: 0 };
const planOpener = (page: Page) => page.getByTestId('config-detail-open-' + configurationId);

test('CMP-17/D5 shows paged Sync winners and unknown application separately from per-version delivery', async ({
  page,
  qa05,
}) => {
  await page.setViewportSize({ width: 375, height: 720 });
  await seedSession(page, 'Auditor');
  await routeP0Apis(page);
  const deviceReads: { id: string; query: string }[] = [];
  const statusReads: number[] = [];
  let releaseFirstStatus: () => void = () => {};
  const firstStatusPending = new Promise<void>((resolve) => {
    releaseFirstStatus = resolve;
  });
  await page.route('**/api/v1/admin/configurations**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/effective-devices')) {
      const id = url.pathname.split('/').at(-2) ?? '';
      deviceReads.push({ id, query: url.search });
      const secondPage = url.searchParams.has('cursor');
      const device = {
        model: 'CMP-MODEL',
        alias: null,
        deviceAppliedConfiguration: null,
      };
      const data =
        id === empty.configurationId
          ? []
          : secondPage
            ? [
                {
                  ...device,
                  deviceId: 'cmp-unconfigured',
                  serialNumber: 'SN-UNCONFIGURED',
                  cloudEffectiveConfiguration: null,
                },
              ]
            : [
                {
                  ...device,
                  deviceId: 'cmp-override',
                  serialNumber: 'SN-OVERRIDE',
                  cloudEffectiveConfiguration: {
                    configurationId: 'cmp-device-plan',
                    name: 'Fixture device override',
                    source: 'DEVICE',
                    version: 4,
                    effectiveAt: time,
                  },
                },
                {
                  ...device,
                  deviceId: 'cmp-model-device',
                  serialNumber: 'SN-MODEL',
                  cloudEffectiveConfiguration: {
                    configurationId,
                    name: summary.name,
                    source: 'MODEL',
                    version: 1,
                    effectiveAt: time,
                  },
                },
              ];
      return json(route, {
        data,
        meta: { nextCursor: secondPage || data.length === 0 ? null : 'cmp-next', timestamp: time },
      });
    }
    if (url.pathname.endsWith('/status')) {
      const version = Number(url.pathname.split('/').at(-2));
      statusReads.push(version);
      if (version === 1) await firstStatusPending;
      return json(route, {
        data: {
          configurationId,
          version,
          effectiveAt: versions[version - 1]?.effectiveAt,
          status: 'PUBLISHED',
          targets: [{ deviceId: 'cmp-model-device', notificationStatus: version === 1 ? 'PUBLISHED' : 'PENDING' }],
        },
      });
    }
    if (url.pathname.endsWith('/' + configurationId))
      return json(route, { data: { ...summary, versions, derivedContext: null } });
    if (url.pathname.endsWith('/' + empty.configurationId))
      return json(route, { data: { ...empty, versions: [], derivedContext: null } });
    return json(route, { data: [summary, empty] });
  });

  await page.goto('/configurations');
  await planOpener(page).click();
  const load = page.getByTestId('config-devices-load');
  await load.click();
  const targets = page.getByRole('region', { name: '目标设备的配置版本', exact: true });
  const table = targets.getByRole('table');
  const override = table.getByRole('row').filter({ hasText: 'SN-OVERRIDE' });
  await expect(override).toContainText('Fixture device override · v4');
  await expect(override).toContainText('来源：设备定向');
  const modelRow = table.getByRole('row').filter({ hasText: 'SN-MODEL' });
  await expect(modelRow).toContainText('Fixture model plan · v1');
  await expect(modelRow).toContainText('来源：型号定向');
  await expect(table.getByText('未知（无匹配回执）')).toHaveCount(2);
  expect(await layoutViolations(page)).toEqual([]);
  await targets.getByRole('button', { name: '下一页' }).click();
  await expect(table.getByRole('row').filter({ hasText: 'SN-UNCONFIGURED' })).toContainText('无生效配置');
  await targets.getByRole('button', { name: '上一页' }).click();
  await expect(override).toBeVisible();

  try {
    await page.getByTestId('config-expand-1').click();
    await page.getByTestId('config-sync-1').click();
    await expect(page.getByTestId('config-sync-loading-1')).toBeVisible();
    await page.getByTestId('config-expand-2').click();
    await page.getByTestId('config-sync-2').click();
    await expect(page.getByTestId('config-sync-targets-2')).toContainText('待投递');
  } finally {
    releaseFirstStatus();
  }
  await page.getByTestId('config-expand-1').click();
  await expect(page.getByTestId('config-sync-targets-1')).toContainText('已投递');
  await page.getByTestId('config-expand-2').click();
  await expect(page.getByTestId('config-sync-targets-2')).toContainText('待投递');
  await expect(modelRow).toContainText('未知（无匹配回执）');
  await page.getByTestId('config-expand-3').click();
  await expect(page.getByTestId('config-publish-3')).toBeDisabled();
  await page.keyboard.press('Escape');

  await page.getByTestId('config-detail-open-' + empty.configurationId).click();
  await load.click();
  await expect(targets.getByText('此方案当前没有目标设备。')).toBeVisible();
  expect(deviceReads).toEqual([
    { id: configurationId, query: '?limit=25' },
    { id: configurationId, query: '?limit=25&cursor=cmp-next' },
    { id: configurationId, query: '?limit=25' },
    { id: empty.configurationId, query: '?limit=25' },
  ]);
  expect(statusReads).toEqual([1, 2]);
  qa05.proof = { deviceReads, statusReads };
});

for (const [scenario, input, effectiveAt, storedZone] of [
  ['Asia/Shanghai', '2026-09-07T00:30', '2026-09-06T16:30:00.000Z', null],
  ['Asia/Shanghai despite a legacy UTC preference', '2026-09-07T00:30', '2026-09-06T16:30:00.000Z', 'UTC'],
  ['no scheduled time', '', undefined, null],
] as const) {
  test(`CMP-16 publishes with ${scenario} and preserves the reason`, async ({ page, qa05 }) => {
    await seedSession(page, 'PlatformOperator');
    if (storedZone !== null) {
      await page.addInitScript((value) => localStorage.setItem('fdp.admin.time-zone.v1', value), storedZone);
    }
    await routeP0Apis(page);
    const writes: unknown[] = [];
    await page.route('**/api/v1/admin/configurations**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/versions/3/publish')) {
        writes.push(route.request().postDataJSON());
        return json(route, {
          data: { configurationId, version: 3, status: 'PUBLISHED', effectiveAt: effectiveAt ?? time },
        });
      }
      if (path.endsWith('/' + configurationId))
        return json(route, { data: { ...summary, versions, derivedContext: null } });
      return json(route, { data: [summary] });
    });

    await page.goto('/configurations');
    await planOpener(page).click();
    await page.getByTestId('config-expand-3').click();
    await page.getByTestId('config-publish-3').click();
    const dialog = page.getByTestId('config-publish-dialog');
    await expect(dialog).toContainText('Asia/Shanghai');
    const field = dialog.getByTestId('publish-effective-at');
    const submit = dialog.getByTestId('config-publish');
    await expect(field).toHaveAttribute('type', 'datetime-local');
    await field.fill('2026-09-07T00:30:00.123');
    await expect(dialog.getByRole('alert')).toContainText('请输入完整有效的日期和时间');
    await expect(submit).toBeDisabled();
    expect(writes).toEqual([]);
    await field.fill(input);
    await expect(submit).toBeEnabled();
    await dialog.getByTestId('publish-reason').fill('CMP scheduled fixture');
    await submit.click();
    await expect(page.getByTestId('action-notice')).toContainText('CONFIG_CHANGED');
    expect(writes).toEqual([
      { reason: 'CMP scheduled fixture', ...(effectiveAt === undefined ? {} : { effectiveAt }) },
    ]);
    qa05.proof = { zone: 'Asia/Shanghai', input, writes };
  });
}

test('D/T11 R04 R19 legacy device bookmark opens scoped JSON evidence and copies a historical version to a draft', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 820 });
  await seedSession(page, 'PlatformSuperAdmin');
  await routeP0Apis(page);
  const detail = { ...summary, targetModel: null, targetDeviceId: 'dev-p0', derivedContext: null };
  const historical = { ...versions[0]!, payload: { ...versions[0]!.payload, heartbeatInterval: 135 } };
  const versionRows = [historical, ...versions.slice(1)];
  const writes: unknown[] = [];
  const deliveredAt = '2026-09-06T09:01:00Z';
  const appliedAt = '2026-09-06T09:02:00Z';
  const delivery = { deliveryId: 'a'.repeat(64), servedAt: time, receivedAt: deliveredAt, appliedAt };
  await page.route('**/api/v1/admin/configurations**', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'POST' && url.pathname.endsWith('/versions')) {
      const body = req.postDataJSON();
      writes.push(body);
      const draft = { ...historical, versionId: 'rollback-4', version: 4, status: 'DRAFT', effectiveAt: null, ...body };
      versionRows.push(draft);
      return json(route, { data: draft }, 201);
    }
    if (url.pathname.endsWith('/effective-devices')) {
      return json(route, {
        data: [
          {
            deviceId: 'dev-p0',
            serialNumber: 'SN-P0',
            alias: null,
            model: 'CMP-MODEL',
            cloudEffectiveConfiguration: {
              configurationId,
              name: detail.name,
              source: 'DEVICE',
              version: 1,
              effectiveAt: time,
            },
            configurationDelivery: delivery,
            deviceAppliedConfiguration: { configurationId, version: 1, appliedAt },
          },
        ],
        meta: { nextCursor: null, timestamp: appliedAt },
      });
    }
    if (url.pathname.endsWith('/status')) {
      return json(route, {
        data: {
          configurationId,
          version: 1,
          status: 'PUBLISHED',
          effectiveAt: time,
          targets: [{ deviceId: 'dev-p0', notificationStatus: 'NOT_QUEUED', delivery }],
        },
      });
    }
    if (url.pathname.endsWith('/' + configurationId))
      return json(route, { data: { ...detail, versions: versionRows } });
    expect(url.searchParams.get('targetDeviceId')).toBe('dev-p0');
    return json(route, { data: [detail] });
  });

  await page.goto('/configurations?targetDeviceId=dev-p0');
  await expect(page.getByTestId('configuration-device-scope')).toContainText('dev-p0');
  await expect(page.getByTestId('menu-item-/configurations')).toHaveCount(0);
  await planOpener(page).click();
  await page.getByTestId('config-devices-load').click();
  const row = page.getByRole('row').filter({ hasText: 'SN-P0' });
  await expect(row.locator('time[datetime]')).toHaveCount(3);

  await page.getByTestId('config-expand-1').click();
  await page.getByTestId('config-version-1').getByText('查看设置 JSON', { exact: true }).click();
  await expect(page.getByTestId('config-settings-json-1')).toContainText('"heartbeatInterval": 135');
  await page.getByTestId('config-sync-1').click();
  const target = page.getByTestId('config-sync-target-dev-p0');
  await expect(target).toContainText('通知 · 未排队');
  await expect(target).toContainText('已交付');
  await expect(target).toContainText('设备实际应用版本');
  await expect(target.locator('time[datetime]')).toHaveCount(2);
  expect(await layoutViolations(page)).toEqual([]);

  await page.getByTestId('config-copy-1').click();
  const form = page.getByTestId('config-version-dialog');
  await expect(form.getByTestId('cfg-field-heartbeatInterval')).toHaveValue('135');
  await form.getByTestId('cfg-submit').click();
  await expect(page.getByTestId('config-version-4')).toBeVisible();
  expect(writes).toEqual([{ payload: historical.payload }]);
});
