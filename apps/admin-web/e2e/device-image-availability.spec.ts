import { expect, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { test } from './qa05-fixture.js';
import { json, p0Console, p0Device, routeFe11To15Apis, routeP0Apis, seedSession } from './qa05-api-fixtures.js';

const image = readFileSync(new URL('../../../contracts/rest/fixtures/device-images/capture.jpg', import.meta.url));
const download = '**/api/v1/admin/media/media-p1/download-url';
const archive = 'https://media.example.test/cp05.jpg';
const view = '/devices/view?deviceId=dev-p0';
async function setup(page: Page, operate = false) {
  await seedSession(page, operate ? 'PlatformOperator' : 'CustomerViewer');
  await routeP0Apis(page);
  if (operate) await routeFe11To15Apis(page);
  await page.addInitScript(() => localStorage.setItem('fdp.admin.lang.v1', 'zh-CN'));
}

test('CP-05 activity failure does not hide either preview on the view page', async ({ page }, info) => {
  await setup(page);
  await page.route('**/api/v1/admin/devices/dev-p0/activities**', (route) =>
    json(route, { error: { code: 'INTERNAL_ERROR', message: 'failed', requestId: 'cp05-activity' } }, 500),
  );
  await page.goto(view);
  await expect(page.getByTestId('live-image-toggle')).toBeVisible();
  await expect(page.getByTestId('console-activities')).toContainText('cp05-activity');
  const panel = page.getByTestId('console-media');
  await expect(panel.getByTestId('media-image')).toHaveJSProperty('naturalWidth', 1);
  await panel.screenshot({ path: info.outputPath('archive.png') });
});

test('CP-05 archive rejects expired and mismatched links, handles denial and decode failure, then recovers', async ({
  page,
}, info) => {
  await setup(page);
  await page.clock.install();
  let attempt = 0;
  let fetched = 0;
  await page.route(download, (route) => {
    attempt++;
    if (attempt === 3)
      return json(route, { error: { code: 'FORBIDDEN', message: 'private detail', requestId: 'cp05-denied' } }, 403);
    return json(route, {
      data: {
        mediaId: attempt === 2 ? 'unrelated' : 'media-p1',
        downloadUrl: archive,
        downloadUrlExpiresAt: new Date(Date.now() + (attempt === 1 ? -60000 : 900000)).toISOString(),
      },
      meta: {},
    });
  });
  await page.route(archive, (route) =>
    route.fulfill({ contentType: 'image/jpeg', body: ++fetched === 1 ? 'invalid' : image }),
  );
  await page.goto(view);
  const panel = page.getByTestId('console-media'),
    refresh = panel.getByTestId('media-refresh');
  await expect(panel.getByRole('alert')).toContainText('过期');
  await refresh.click();
  await expect(panel.getByRole('alert')).toContainText('不匹配');
  await refresh.click();
  await expect(panel).toContainText('cp05-denied');
  await expect(panel).toContainText('无权');
  await expect(panel).not.toContainText('private detail');
  expect(fetched).toBe(0);
  await refresh.click();
  await expect(panel.getByRole('alert')).toContainText('加载失败');
  await expect(panel.getByTestId('media-image')).toHaveCount(0);
  await refresh.click();
  await expect
    .poll(() => panel.getByTestId('media-image').evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  expect(fetched).toBe(2);
  await panel.screenshot({ path: info.outputPath('archive-recovered.png') });
  await page.clock.fastForward(910_000);
  await expect(panel.getByTestId('media-image')).toHaveCount(0);
  await expect(panel.getByRole('alert')).toContainText('过期');
  expect(attempt).toBe(5);
});

for (const entry of ['view', 'operate']) {
  test(
    'CP-05 ' + entry + ' explains unavailable status, refreshes and waits for a new device frame',
    async ({ page }, info) => {
      await setup(page, entry === 'operate');
      let available = false,
        leases = 0,
        links = 0;
      let capturedAt = '';
      await page.route('**/api/v1/admin/devices/dev-p0', (route) =>
        json(route, { data: { ...p0Device, operationalStatus: available ? 'Active' : null }, meta: {} }),
      );
      await page.route('**/api/v1/admin/devices/dev-p0/console', (route) =>
        json(route, { data: { ...p0Console, latestMedia: entry === 'view' ? null : p0Console.latestMedia }, meta: {} }),
      );
      await page.route(download, (route) => {
        links++;
        return route.abort();
      });
      const streamId = '10000000-0000-4000-8000-000000000001';
      await page.route('**/api/v1/admin/devices/*/live-image/**', (route) => {
        const now = Date.now(),
          meta = { timestamp: new Date(now).toISOString(), requestId: 'cp05-live' };
        if (route.request().method() === 'DELETE') return route.fulfill({ status: 204 });
        if (route.request().method() === 'PUT') {
          leases++;
          return json(route, {
            data: {
              streamId,
              leaseExpiresAt: new Date(now + 30000).toISOString(),
              renewAfterSeconds: 10,
              readIntervalMs: 2000,
            },
            meta,
          });
        }
        if (!capturedAt) return json(route, { data: { state: 'WAITING_FRAME', streamId }, meta });
        return json(route, {
          data: {
            state: 'READY',
            streamId,
            frameId: '20000000-0000-4000-8000-000000000001',
            capturedAt,
            mimeType: 'image/jpeg',
            imageBase64: image.toString('base64'),
            expiresAt: new Date(Date.parse(capturedAt) + 10000).toISOString(),
          },
          meta,
        });
      });
      await page.goto('/devices/' + entry + '?deviceId=dev-p0');
      const unavailable = page.getByTestId('live-image-unavailable');
      await expect(unavailable).toContainText('运行状态');
      await expect(page.getByTestId('live-image-toggle')).toHaveCount(0);
      await expect(page.getByTestId(entry === 'view' ? 'media-empty' : 'media-latest')).toBeVisible();
      available = true;
      await unavailable.getByRole('button').click();
      const toggle = page.getByTestId('live-image-toggle');
      await expect(toggle).toBeVisible();
      expect(leases).toBe(0);
      await toggle.click();
      const preview = page.getByTestId('live-image-preview');
      await expect(preview.getByRole('status')).toContainText('等待设备');
      await expect(preview).toContainText('网络');
      await expect(preview.getByTestId('live-image-frame')).toHaveCount(0);
      await preview.screenshot({ path: info.outputPath(entry + '-waiting.png') });
      capturedAt = new Date().toISOString();
      const frame = preview.getByTestId('live-image-frame');
      await expect(frame).toBeVisible();
      await expect(preview.locator('time')).toHaveAttribute('datetime', capturedAt);
      await expect.poll(() => frame.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      await preview.screenshot({ path: info.outputPath(entry + '-ready.png') });
      await toggle.click();
      await expect(frame).toHaveCount(0);
      await expect(preview.locator('time')).toHaveCount(0);
      expect(leases).toBe(1);
      expect(links).toBe(0);
    },
  );
}

test('CP-05 switching devices drops the previous archive link even when it arrives late', async ({ page }) => {
  await setup(page);
  const next = 'dev-next';
  await page.route('**/api/v1/admin/devices/dev-next', (route) =>
    json(route, { data: { ...p0Device, id: next }, meta: {} }),
  );
  await page.route('**/api/v1/admin/devices/dev-next/console', (route) =>
    json(route, {
      data: {
        ...p0Console,
        device: { ...p0Console.device, deviceId: next },
        latestMedia: { ...p0Console.latestMedia, mediaId: 'media-next' },
      },
      meta: {},
    }),
  );
  await page.route('**/api/v1/admin/media/media-next/download-url', (route) =>
    json(route, {
      data: {
        mediaId: 'media-next',
        downloadUrl: 'https://media.example.test/latest.png',
        downloadUrlExpiresAt: new Date(Date.now() + 900_000).toISOString(),
      },
      meta: {},
    }),
  );
  let requests = 0;
  await page.route(archive, (route) => {
    requests++;
    return route.abort();
  });
  let oldRequest: Route | undefined;
  await page.route(download, (route) => {
    oldRequest = route;
  });
  await page.goto(view);
  await expect.poll(() => oldRequest !== undefined).toBe(true);
  await page.evaluate(() => {
    history.pushState(null, '', '/devices/view?deviceId=dev-next');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  const current = page.getByTestId('media-image');
  await expect(current).toHaveJSProperty('naturalWidth', 1);
  const delivered = page.waitForResponse(download);
  await json(oldRequest!, {
    data: {
      mediaId: 'media-p1',
      downloadUrl: archive,
      downloadUrlExpiresAt: new Date(Date.now() + 900000).toISOString(),
    },
    meta: {},
  });
  await (await delivered).finished();
  await expect(current).toHaveAttribute('src', 'https://media.example.test/latest.png');
  expect(requests).toBe(0);
});
