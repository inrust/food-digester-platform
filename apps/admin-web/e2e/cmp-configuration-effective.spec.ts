import { expect } from '@playwright/test';
import { test } from './qa05-fixture.js';
import {
  defaultConfiguration,
  json,
  layoutViolations,
  p0ConfigurationEditor,
  p0Device,
  routeP0Apis,
  seedSession,
} from './qa05-api-fixtures.js';

const deviceId = p0Device.id;
const scopedUrl = '/configurations?targetDeviceId=' + deviceId;
const path = '**/api/v1/admin/devices/' + deviceId + '/configuration';
const time = '2026-09-06T09:00:00Z';
const configurationId = 'part2-device-configuration';
const version = (n: number, payload = defaultConfiguration, status: 'DRAFT' | 'PUBLISHED' = 'PUBLISHED') => ({
  configurationId,
  versionId: `device-configuration-v${n}`,
  version: n,
  payload,
  status,
  createdAt: time,
  effectiveAt: status === 'PUBLISHED' ? time : null,
  changeNote: null,
});

test('查看当前配置可重试，并按设备显示入网快照或策略默认值', async ({ page }) => {
  await seedSession(page, 'PlatformSuperAdmin');
  await routeP0Apis(page);
  const legacy = { ...p0Device, id: 'dev-legacy', serialNumber: 'SN-LEGACY' };
  const snapshot = { ...defaultConfiguration, heartbeatInterval: 75 };
  let snapshotReads = 0;
  await page.route('**/api/v1/admin/onboarding/requests**', (route) =>
    json(route, { data: [], meta: { nextCursor: null } }),
  );
  await page.route('**/api/v1/admin/devices?*', (route) =>
    json(route, { data: [p0Device, legacy], meta: { nextCursor: null } }),
  );
  await page.route('**/api/v1/admin/devices/dev-legacy', (route) => json(route, { data: legacy }));
  await page.route('**/api/v1/admin/devices/*/configuration', (route) => {
    expect(route.request().method()).toBe('GET');
    const isSnapshot = new URL(route.request().url()).pathname.split('/').at(-2) === deviceId;
    if (isSnapshot && ++snapshotReads === 1) {
      return json(
        route,
        { error: { code: 'NOT_FOUND', message: 'The requested resource was not found', requestId: 'task03-retry' } },
        404,
      );
    }
    return json(route, {
      data: {
        ...p0ConfigurationEditor,
        deviceId: isSnapshot ? deviceId : legacy.id,
        effective: null,
        versions: [],
        initial: isSnapshot
          ? { source: 'ONBOARDING', payload: snapshot }
          : { source: 'POLICY_DEFAULT', payload: defaultConfiguration },
        derivedContext: null,
      },
    });
  });

  await page.goto('/devices/groups');
  await page.getByTestId('manage-dev-p0').click();
  await page.getByTestId('goto-current-config').click();
  const editor = page.getByTestId('config-json');
  const source = page.getByTestId('config-baseline-source');
  await expect(page.getByTestId('config-scope-device')).toContainText(p0Device.serialNumber);
  await expect(page.getByTestId('error-generic')).toContainText('NOT_FOUND');
  await expect(editor).toHaveCount(0);
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(source).toHaveText('入网审批时记录的默认配置');
  await expect(editor).toHaveValue(JSON.stringify(snapshot, null, 2));
  expect(snapshotReads).toBe(2);

  await page.getByTestId('menu-item-/devices/groups').click();
  await page.getByTestId('manage-dev-legacy').click();
  await page.getByTestId('goto-current-config').click();
  await expect(page.getByTestId('config-scope-device')).toContainText(legacy.serialNumber);
  await expect(source).toHaveText('DEC-018 默认配置（此设备无入网快照）');
  await expect(editor).toHaveValue(JSON.stringify(defaultConfiguration, null, 2));
});

test('Part2 opens the Sync winner and validates, saves and publishes JSON to the selected device', async ({ page }) => {
  await seedSession(page, 'PlatformOperator');
  await routeP0Apis(page);
  const inherited = {
    ...version(9, { ...defaultConfiguration, heartbeatInterval: 75 }),
    configurationId: 'model-v1',
    source: 'MODEL',
  };
  const scoped = { ...defaultConfiguration, heartbeatInterval: 180 };
  let history: ReturnType<typeof version>[] = [];
  let receipt: 'pending' | 'received' | 'applied' = 'pending';
  const writes: string[] = [];
  await page.route(path, (route) =>
    json(route, {
      data: {
        ...p0ConfigurationEditor,
        effective: history[0]?.status === 'PUBLISHED' ? { ...history[0], source: 'DEVICE' } : inherited,
        versions: history,
      },
    }),
  );
  await page.route(path + '/versions', (route) => {
    writes.push(route.request().url());
    expect(route.request().postDataJSON()).toEqual({ payload: scoped });
    history = [version(1, scoped, 'DRAFT')];
    return json(route, { data: history[0] }, 201);
  });
  await page.route(path + '/versions/device-configuration-v1/publish', (route) => {
    writes.push(route.request().url());
    expect(route.request().postDataJSON()).toEqual({ reason: '只下发此设备' });
    history = [version(1, scoped)];
    return json(route, { data: { version: history[0], notifiedDeviceIds: [deviceId] } });
  });
  await page.route('**/api/v1/admin/configurations/*/versions/*/status', (route) => {
    const [, , , , , id, , v] = new URL(route.request().url()).pathname.split('/');
    const model = Number(v) === 9;
    return json(route, {
      data: {
        configurationId: id,
        version: Number(v),
        status: 'PUBLISHED',
        effectiveAt: time,
        targets: model
          ? []
          : [
              {
                deviceId,
                notificationStatus: 'PUBLISHED',
                ...(receipt !== 'pending'
                  ? {
                      delivery: {
                        deliveryId: 'v1-fixture',
                        servedAt: time,
                        receivedAt: '2026-09-06T09:01:00.000Z',
                        appliedAt: receipt === 'applied' ? '2026-09-06T09:02:00.000Z' : null,
                      },
                    }
                  : {}),
              },
              { deviceId: 'foreign-device', notificationStatus: 'FAILED' },
            ],
      },
    });
  });

  await page.goto('/configurations');
  await page.getByTestId('config-device-select').selectOption(deviceId);
  await expect(page).toHaveURL(/configurations\?deviceId=dev-p0$/);
  await expect(page.getByTestId('config-scope-device')).toContainText('SN-P0');
  await expect(page.getByTestId('config-baseline-source')).toContainText('型号配置');
  const input = page.getByTestId('config-json');
  const save = page.getByTestId('config-version-create');
  await expect(input).toHaveValue(/"heartbeatInterval": 75/);
  await input.fill('{"malformed":');
  await expect(page.getByRole('alert')).toContainText('合法的 JSON');
  await expect(save).toBeDisabled();
  await input.fill(JSON.stringify({ ...scoped, cloudDomain: 'invalid.example.test' }));
  await expect(page.getByRole('alert')).toContainText('cloudDomain');
  await expect(save).toBeDisabled();
  expect(writes).toEqual([]);
  await input.fill(JSON.stringify(scoped));
  await save.click();
  await page.getByTestId('config-publish').click();
  await page.getByTestId('config-publish-reason').fill('只下发此设备');
  await page.getByTestId('config-publish-submit').click();

  await expect(page.getByTestId('config-baseline-source')).toContainText('设备配置');
  await expect(page.getByTestId('config-status-published')).toHaveText('已发布');
  await expect(page.getByTestId('config-status-received')).toHaveText('未知');
  await expect(page.getByTestId('config-status-applied')).toHaveText('未知');
  receipt = 'received';
  await page.getByTestId('config-status-refresh').click();
  await expect(page.getByTestId('config-status-received').locator('time')).toHaveAttribute(
    'datetime',
    '2026-09-06T09:01:00.000Z',
  );
  await expect(page.getByTestId('config-status-applied')).toHaveText('未知');
  receipt = 'applied';
  await page.getByTestId('config-status-refresh').click();
  await expect(page.getByTestId('config-status-applied').locator('time')).toHaveAttribute(
    'datetime',
    '2026-09-06T09:02:00.000Z',
  );
  expect(writes).toHaveLength(2);
});

for (const [scenario, input, effectiveAt, storedZone] of [
  ['Asia/Shanghai', '2026-09-07T00:30', '2026-09-06T16:30:00.000Z', null],
  ['Asia/Shanghai despite a legacy UTC preference', '2026-09-07T00:30', '2026-09-06T16:30:00.000Z', 'UTC'],
  ['no scheduled time', '', undefined, null],
] as const) {
  test(`CMP-16 publishes with ${scenario} and preserves the reason`, async ({ page, qa05 }) => {
    await seedSession(page, 'PlatformOperator');
    if (storedZone !== null)
      await page.addInitScript((value) => localStorage.setItem('fdp.admin.time-zone.v1', value), storedZone);
    await routeP0Apis(page);
    const writes: unknown[] = [];
    const draft = version(3, defaultConfiguration, 'DRAFT');
    await page.route(path, (route) => json(route, { data: { ...p0ConfigurationEditor, versions: [draft] } }));
    await page.route(path + '/versions/' + draft.versionId + '/publish', (route) => {
      writes.push(route.request().postDataJSON());
      return json(route, {
        data: {
          notifiedDeviceIds: [deviceId],
          version: { ...draft, status: 'PUBLISHED', effectiveAt: effectiveAt ?? time },
        },
      });
    });

    await page.goto(scopedUrl);
    await page.getByTestId('config-publish').click();
    const dialog = page.getByTestId('config-publish-dialog');
    await expect(dialog).toContainText('北京时间');
    const timeField = dialog.getByTestId('config-effective-at');
    const submit = dialog.getByTestId('config-publish-submit');
    await dialog.getByTestId('config-publish-reason').fill('CMP scheduled fixture');
    await timeField.fill('2026-09-07T00:30:00.123');
    await expect(dialog.getByRole('alert')).toContainText('请输入完整有效的日期和时间');
    await expect(submit).toBeDisabled();
    expect(writes).toEqual([]);
    await timeField.fill(input);
    await submit.click();
    await expect(page.getByTestId('action-notice')).toContainText('版本 3 已发布');
    expect(writes).toEqual([
      { reason: 'CMP scheduled fixture', ...(effectiveAt === undefined ? {} : { effectiveAt }) },
    ]);
    qa05.proof = { zone: 'Asia/Shanghai', input, writes };
  });
}

test('legacy device bookmark loads version history and restores a snapshot as a new draft', async ({ page }) => {
  await seedSession(page, 'PlatformSuperAdmin');
  await page.setViewportSize({ width: 375, height: 800 });
  await routeP0Apis(page);
  const older = version(1, { ...defaultConfiguration, heartbeatInterval: 135 });
  const current = version(2, { ...defaultConfiguration, heartbeatInterval: 75 });
  let history = [current, older];
  await page.route(path, (route) =>
    json(route, { data: { ...p0ConfigurationEditor, effective: { ...current, source: 'DEVICE' }, versions: history } }),
  );
  await page.route('**/api/v1/admin/configurations/*/versions/*/status', (route) =>
    json(route, {
      data: { configurationId, version: 2, status: 'PUBLISHED', effectiveAt: time, targets: [] },
    }),
  );
  await page.route(path + '/versions', (route) => {
    expect(route.request().postDataJSON()).toEqual({ payload: older.payload });
    const draft = version(3, older.payload, 'DRAFT');
    history = [draft, ...history];
    return json(route, { data: draft }, 201);
  });
  await page.goto(scopedUrl);
  await expect(page.getByTestId('config-json')).toHaveValue(/"heartbeatInterval": 75/);
  await expect(page.getByTestId('menu-item-/configurations')).toHaveCount(0);
  await page
    .getByTestId('config-version-' + older.versionId)
    .getByRole('button', { name: '载入 JSON' })
    .click();
  await expect(page.getByTestId('config-json')).toHaveValue(/"heartbeatInterval": 135/);
  await page.getByTestId('config-version-create').click();
  await expect(page.getByTestId('config-version-device-configuration-v3')).toContainText('草稿');
  await expect(page.getByTestId('config-version-' + older.versionId)).toContainText('已发布');
  expect(await layoutViolations(page)).toEqual([]);
});
