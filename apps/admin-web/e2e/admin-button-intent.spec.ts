import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { test } from './qa05-fixture.js';
import {
  dashboard,
  json,
  layoutViolations,
  p0Console,
  p0Device,
  routeFe11To15Apis,
  routeP0Apis,
  seedSession,
} from './qa05-api-fixtures.js';

async function setup(page: Page, language: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await seedSession(page, 'PlatformSuperAdmin');
  await page.addInitScript((lang) => localStorage.setItem('fdp.admin.lang.v1', lang), language);
}

for (const language of ['zh-CN', 'en']) {
  for (const width of [375, 1440]) {
    test(`设备群筛选布局 ${language} ${width}px`, async ({ page }, info) => {
      await setup(page, language, width);
      await routeP0Apis(page);
      await page.route('**/api/v1/admin/onboarding/requests**', (route) =>
        json(route, { data: [], meta: { nextCursor: null } }),
      );
      await page.goto('/devices/groups');
      const table = page.getByRole('table', { name: language === 'zh-CN' ? '设备群列表' : 'Device group list' });
      await expect(table.getByText('SN-P0', { exact: true })).toBeVisible();
      const measurements = await page.evaluate(() => ({
        tableTop: Math.round(document.querySelector('table')!.getBoundingClientRect().top + window.scrollY),
        keywordTop: Math.round(document.querySelector('#device-keyword')!.getBoundingClientRect().top + window.scrollY),
        searchTop: Math.round(
          document.querySelector('[data-testid="device-search"]')!.getBoundingClientRect().top + window.scrollY,
        ),
        filterHeight: Math.round(
          document.querySelector('[data-testid="device-filter-bar"]')!.getBoundingClientRect().height,
        ),
      }));
      await info.attach('filter-positions', { body: JSON.stringify(measurements), contentType: 'application/json' });
      await page.screenshot({ path: info.outputPath('device-groups.png') });
      console.log(JSON.stringify({ language, width, ...measurements }));

      expect(measurements.tableTop).toBeLessThan(900);
      const narrow = width === 375;
      const keyword = page.getByTestId('device-keyword');
      const search = page.getByTestId('device-search');
      const reset = page.getByTestId('device-reset');
      const toggle = page.getByTestId('device-filter-toggle');
      const summary = page.getByTestId('device-applied-filters');
      const region = page.locator('#scope-region');
      const longSiteName = (language === 'en' ? 'Long site name for device operations ' : '设备运营超长站点名称')
        .repeat(6)
        .trim();
      await page.route('**/api/v1/admin/sites**', (route) =>
        json(route, {
          data: [{ id: 'site-a', name: longSiteName, customerId: 'cust-a', region: 'CN', subregion: 'SH' }],
          meta: { nextCursor: null },
        }),
      );
      const listQueries: URLSearchParams[] = [];
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (request.method() === 'GET' && url.pathname === '/api/v1/admin/devices') listQueries.push(url.searchParams);
      });
      await page.reload();
      await expect(table.getByText('SN-P0', { exact: true })).toBeVisible();
      await keyword.focus();
      await page.keyboard.press('Tab');
      await expect(search).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(reset).toBeFocused();
      await page.keyboard.press('Tab');
      if (narrow) {
        await expect(toggle).toBeFocused();
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(region).toBeHidden();
        await page.keyboard.press('Space');
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await expect(toggle).toBeFocused();
        await page.keyboard.press('Tab');
      } else {
        await expect(toggle).toBeHidden();
      }
      await expect(region).toBeFocused();
      await region.selectOption('CN');
      await page.locator('#scope-subregion').selectOption('SH');
      await page.locator('#scope-site').selectOption('site-a');
      await expect(page.locator('#scope-site option:checked')).toHaveText(longSiteName);
      await page.locator('#filter-lifecycle').selectOption('Active');
      await keyword.fill(' SN ');
      expect(listQueries.every((params) => !params.has('serialNumber') && !params.has('siteId'))).toBe(true);
      await keyword.press('Enter');
      await expect
        .poll(() => Object.fromEntries(listQueries.at(-1) ?? []))
        .toMatchObject({
          serialNumber: 'SN',
          region: 'CN',
          subregion: 'SH',
          siteId: 'site-a',
          lifecycleStatus: 'Active',
        });
      await expect(table.getByText('SN-P0', { exact: true })).toBeVisible();
      expect(await layoutViolations(page)).toEqual([]);

      if (narrow) {
        await toggle.press('Enter');
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(toggle).toBeFocused();
        await expect(region).toBeHidden();
        await expect(summary).toContainText(longSiteName);
        await keyword.fill('different draft');
        await expect(summary).toContainText('SN');
        await expect(summary).not.toContainText('different draft');
        expect(await layoutViolations(page)).toEqual([]);
      }
      await reset.press('Space');
      await expect(keyword).toHaveValue('');
      await expect(region).toHaveValue('');
      await expect(summary).toHaveCount(0);
      await expect(page).toHaveURL(/\/devices\/groups$/);
      await expect.poll(() => listQueries.at(-1)?.has('siteId')).toBe(false);
    });

    test(`按钮文案、键盘导航和写入门槛 ${language} ${width}px`, async ({ page }, info) => {
      const zh = language === 'zh-CN';
      const localized = (cn: string, en: string) => (zh ? cn : en);
      await setup(page, language, width);
      await routeFe11To15Apis(page);
      const card = dashboard.deviceCards[0]!;
      const consumableDemand = [
        { consumableType: 'CARBON_FILTER', status: 'PENDING' },
        { consumableType: 'BIO_ADDITIVE', status: 'PROCESSING' },
      ];
      const names = [localized('活性碳包', 'Activated Carbon Bag'), localized('特制活性菌', 'Special Active Bacteria')];
      await page.route('**/api/v1/admin/devices/dev-p0/console', (route) =>
        json(route, { data: { ...p0Console, consumableDemand }, meta: {} }),
      );
      await page.route('**/api/v1/admin/dashboard/overview**', (route) =>
        json(route, {
          data: {
            ...dashboard,
            deviceCards: [
              { ...card, consumableDemand: [] },
              {
                ...card,
                deviceId: 'dev-p0',
                serialNumber: 'SN-P0',
                alias: localized('餐厅厨余机', 'Kitchen digester'),
                connectivity: 'ONLINE',
                firmware: { version: '2.3.1', source: 'HEARTBEAT' },
                networkType: '4G',
                signalStrength: -65,
                consumableDemand,
                consumables: [
                  { consumableType: 'CARBON_FILTER', remainingPercent: 78, stale: false },
                  { consumableType: 'BIO_ADDITIVE', remainingPercent: 34, stale: false },
                ],
                capabilities: {
                  ...card.capabilities,
                  commands: card.capabilities.commands.map(({ command }) => ({
                    command,
                    allowed: true,
                    denyReason: null,
                  })),
                  ota: { allowed: true, denyReason: null },
                },
              },
            ],
          },
        }),
      );
      const contract = {
        contractId: 'ct-intent',
        contractNumber: 'CT-INTENT',
        name: 'Contract intent',
        customerId: 'cust-a',
        startAt: '2026-01-01T00:00:00Z',
        endAt: '2027-01-01T00:00:00Z',
        status: 'EFFECTIVE',
        derivedStatus: 'EFFECTIVE',
        version: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      };
      await page.route('**/api/v1/admin/contracts**', (route) => {
        const path = new URL(route.request().url()).pathname;
        const data = path.endsWith('/contracts') ? [contract] : path.endsWith('/ct-intent') ? contract : [];
        return json(route, { data, meta: { nextCursor: null } });
      });
      const writes: string[] = [];
      page.on('request', (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.startsWith('/api/v1/') && !['GET', 'HEAD'].includes(request.method()))
          writes.push(`${request.method()} ${pathname}`);
      });
      const navigate = async (id: string, label: string, path: string, destination: string) => {
        const action = page.getByTestId(id);
        await expect(action).toHaveAccessibleName(label);
        expect(await layoutViolations(page)).toEqual([]);
        await action.press('Enter');
        await expect(page).toHaveURL(path);
        await expect(page.getByTestId(destination)).toBeVisible();
      };

      await page.goto('/dashboard');
      const offlineCard = page.getByTestId('device-card-dev-offline');
      await expect(offlineCard.locator('[data-axis="connectivity"]')).toHaveText(localized('离线', 'Offline'));
      await expect(offlineCard.getByRole('progressbar')).toHaveCount(0);
      await expect(offlineCard.getByTestId('consumable-demand')).toHaveText(
        localized('无待处理需求', 'No open requests'),
      );
      const denied = page.getByTestId('action-upgrade-dev-offline');
      await expect(denied).toBeDisabled();
      await expect(denied).toHaveAccessibleDescription(/\S/);
      const activeCard = page.getByTestId('device-card-dev-p0');
      await expect(activeCard.locator('[data-axis="connectivity"]')).toHaveText(localized('在线', 'Online'));
      await expect(activeCard.getByTestId('consumable-demand')).toContainText(localized('待处理', 'Pending'));
      for (const name of names) await expect(activeCard.getByTestId('consumable-demand')).toContainText(name);
      await expect(activeCard.getByTestId('consumable-demand')).not.toContainText(/%|CARBON_FILTER|BIO_ADDITIVE/);
      const buttonRows = await activeCard
        .getByRole('button')
        .evaluateAll((buttons) => [...new Set(buttons.map((button) => button.getBoundingClientRect().top))].length);
      expect(buttonRows).toBe(width === 375 ? 2 : 1);
      await activeCard.screenshot({ path: info.outputPath('dashboard-device-card.png') });

      await activeCard.getByTestId('action-START-dev-p0').press('Enter');
      await expect(page.getByRole('dialog')).toContainText('SN-P0');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      const tasksLabel = localized('查看升级任务', 'View upgrade tasks');
      await navigate('action-upgrade-dev-p0', tasksLabel, '/ota/campaigns', 'ota-campaigns-page');

      const managePath = '/devices/manage?deviceId=dev-p0';
      for (const [id, label, path, destination] of [
        [
          'goto-ota-packages',
          localized('管理 APP 升级包', 'Manage app updates'),
          `/ota/packages?model=${encodeURIComponent(p0Device.model)}`,
          'ota-packages-page',
        ],
        ['goto-ota-campaigns', tasksLabel, '/ota/campaigns', 'ota-campaigns-page'],
        [
          'goto-current-config',
          localized('查看当前配置', 'View current configuration'),
          '/configurations?deviceId=dev-p0',
          'config-json',
        ],
        [
          'goto-publish-config',
          localized('打开配置工作台', 'Open configuration workspace'),
          '/configurations?deviceId=dev-p0',
          'config-json',
        ],
        [
          'manage-media',
          localized('查看归档媒体', 'View archived media'),
          '/media?deviceId=dev-p0',
          'media-device-scope',
        ],
      ] as const) {
        await page.goto(managePath);
        await navigate(id, label, path, destination);
      }

      for (const path of ['/devices/view', '/devices/operate']) {
        await page.goto(`${path}?deviceId=dev-p0`);
        await expect(page.getByTestId('live-image-preview').getByRole('heading')).toHaveText(
          localized('设备图片预览', 'Device image preview'),
        );
        await expect(
          page.getByRole('heading', { name: localized('最近归档媒体', 'Recent archived media') }),
        ).toBeVisible();
        const refresh = page.getByTestId('media-refresh');
        await expect(refresh).toHaveAccessibleName(localized('刷新归档记录', 'Refresh archived records'));
        if (path === '/devices/view') {
          const demand = page.getByTestId('console-consumables');
          for (const name of names) await expect(demand).toContainText(name);
          await expect(demand).not.toContainText(/CARBON_FILTER|BIO_ADDITIVE/);
        }
        if (path === '/devices/view' && width === 375 && !zh) {
          await page.setViewportSize({ width: 320, height: 900 });
          await expect.poll(() => layoutViolations(page)).toEqual([]);
          const esgTableScroll = page.getByRole('region', { name: 'ESG in the past 7 days' });
          await esgTableScroll.focus();
          await expect(esgTableScroll).toBeFocused();
          await page.setViewportSize({ width, height: 900 });
        }
        expect(await layoutViolations(page)).toEqual([]);
        const [refreshed] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().method() === 'GET' &&
              new URL(response.url()).pathname === '/api/v1/admin/devices/dev-p0/console',
          ),
          refresh.press('Space'),
        ]);
        expect(refreshed.status()).toBe(200);
      }

      const heating = page.getByTestId('quick-heating');
      await expect(heating).toContainText(localized('高风险', 'High risk'));
      await expect(page.getByTestId('quick-modeSwitch')).toContainText(
        localized('含高风险命令', 'Includes high-risk commands'),
      );
      await expect(page.getByTestId('quick-reboot')).not.toContainText(localized('高风险', 'High risk'));
      // 刷新同时加载设备详情和控制台，两个请求都就绪后快捷键才可用。
      await expect(heating).toBeEnabled();
      await heating.press('Enter');
      await expect(page.getByTestId('command-select')).toHaveValue('HEATING_ON');
      await expect(page.getByTestId('command-submit')).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('command-submit')).toHaveCount(0);
      await navigate(
        'goto-config-threshold',
        localized('打开温度阈值配置', 'Open temperature threshold settings'),
        '/configurations?deviceId=dev-p0',
        'config-json',
      );
      await page.goto('/contracts');
      await navigate(
        'contract-open-ct-intent',
        localized('查看合约详情', 'View contract details'),
        '/contracts/detail?contractId=ct-intent',
        'contract-summary',
      );
      await expect(page.getByTestId('contract-summary')).toContainText('CT-INTENT');
      expect(writes).toEqual([]);
    });
  }
}
