import { expect } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from './qa05-fixture.js';
import { json, layoutViolations, p0Alarm, p0Console, p0Device, routeP0Apis, seedSession } from './qa05-api-fixtures.js';
const jpeg = readFileSync(new URL('../../../contracts/rest/fixtures/device-images/capture.jpg', import.meta.url));
const captureTime = '2026-11-07T00:00:00Z';
const evidence = (mediaId: string, status = 'AVAILABLE') => ({ mediaId, captureTime, status });
for (const [width, language] of [
  [1440, 'en'],
  [375, 'zh-CN'],
] as const) {
  test(`IMG-16 alarm image stays available after clearing ${width} ${language}`, async ({ page, qa05 }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await seedSession(page, 'PlatformOperator');
    await routeP0Apis(page);
    await page.addInitScript((lang) => localStorage.setItem('fdp.admin.lang.v1', lang), language);
    let alarm = { ...p0Alarm, evidenceImage: evidence('alarm-media') };
    await page.route('**/api/v1/admin/alarms**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/clear')) {
        alarm = { ...alarm, status: 'CLEARED' };
        return json(route, { data: { ...alarm, replayed: false }, meta: {} });
      }
      return json(route, { data: path.endsWith('/alarm-p0') ? alarm : [alarm], meta: { nextCursor: null } });
    });
    let signed = 0;
    await page.route('**/api/v1/admin/media/alarm-media/download-url', (route) => {
      signed++;
      return json(route, {
        data: {
          mediaId: 'alarm-media',
          downloadUrl: `https://archive.example.test/alarm.jpg?local=${signed}`,
          downloadUrlExpiresAt: new Date(Date.now() + 900000).toISOString(),
        },
        meta: {},
      });
    });
    await page.route('https://archive.example.test/alarm.jpg?*', (route) =>
      route.fulfill({ status: 200, contentType: 'image/jpeg', body: jpeg }),
    );
    await page.goto(width === 375 ? '/alarms?tab=alarm&deviceId=dev-p0' : '/alarms');
    if (width === 375) await expect(page.getByTestId('alarm-device-scope')).toContainText('SN-P0');
    await page.getByTestId('alarm-detail-alarm-p0').click();
    const entry = page.getByTestId('evidence-open-alarm-p0');
    await expect(entry).toBeVisible();
    expect(signed).toBe(0);
    await entry.click();
    const frame = page.getByTestId('evidence-image');
    await expect(frame).toBeVisible();
    await expect.poll(() => frame.evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await page
      .getByTestId('evidence-modal')
      .getByRole('button', { name: language === 'en' ? 'Close image' : '关闭图片', exact: true })
      .click();
    await page.getByTestId('alarm-clear').click();
    const confirm = page.getByTestId('confirm-dialog');
    await confirm.getByRole('textbox').fill('Resolved');
    await confirm.getByRole('button', { name: language === 'en' ? 'Confirm clear' : '确认清除', exact: true }).click();
    await expect(page.getByTestId('detail-status')).toHaveText(language === 'en' ? 'Cleared' : '已清除');
    await entry.click();
    await expect(frame).toBeVisible();
    expect(signed).toBe(2);
    expect(await layoutViolations(page)).toEqual([]);
    const screenshot = await page.getByTestId('evidence-modal').screenshot();
    writeFileSync(`/tmp/fdp-img16-alarm-${width}.png`, screenshot);
    await info.attach(`img16-alarm-${width}.png`, { body: screenshot, contentType: 'image/png' });
    const stored = await page.evaluate(() =>
      [...Object.values(localStorage), ...Object.values(sessionStorage)].join(''),
    );
    expect(stored).not.toContain('archive.example.test');
    expect(stored).not.toContain(jpeg.toString('base64'));
    qa05.proof.evidenceAlarm = { width, language, sameOriginalAfterClear: true, signingCalls: signed };
  });
}
test('IMG-16 events distinguish associations and recover signing/image failures, with permission and missing-media errors', async ({
  page,
  qa05,
}, info) => {
  await seedSession(page, 'CustomerViewer');
  await routeP0Apis(page);
  await page.addInitScript(() => localStorage.setItem('fdp.admin.lang.v1', 'en'));
  const event = {
    deviceId: 'dev-p0',
    customerId: 'cust-a',
    eventType: 'DOOR_OPEN',
    occurredAt: captureTime,
    userId: null,
    username: null,
    source: null,
    remarks: null,
  };
  const events = [
    { ...event, eventId: 'ev-unlinked', evidenceImage: null },
    { ...event, eventId: 'ev-omitted' },
    { ...event, eventId: 'ev-deleted', evidenceImage: evidence('deleted', 'DELETED') },
    ...['retry', 'denied', 'missing'].map((id) => ({ ...event, eventId: id, evidenceImage: evidence(id) })),
  ];
  await page.route('**/api/v1/admin/events**', (route) => json(route, { data: events, meta: { nextCursor: null } }));
  let signed = 0;
  await page.route('**/api/v1/admin/media/*/download-url', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    if (id === 'denied' || id === 'missing')
      return route.fulfill({
        status: id === 'denied' ? 403 : 404,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: id === 'denied' ? 'FORBIDDEN' : 'NOT_FOUND',
            message: 'private upstream detail',
            requestId: 'img16-local',
          },
        }),
      });
    signed++;
    if (signed === 1)
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'TEMPORARILY_UNAVAILABLE', message: 'private upstream detail', requestId: 'img16-local' },
        }),
      });
    return json(route, {
      data: {
        mediaId: 'retry',
        downloadUrl: `https://archive.example.test/${signed === 2 ? 'broken' : 'valid'}.jpg?local=${signed}`,
        downloadUrlExpiresAt: new Date(Date.now() + 900000).toISOString(),
      },
      meta: {},
    });
  });
  await page.route('https://archive.example.test/*.jpg?*', (route) =>
    route.fulfill(
      new URL(route.request().url()).pathname === '/broken.jpg'
        ? { status: 404 }
        : { status: 200, contentType: 'image/jpeg', body: jpeg },
    ),
  );
  await page.goto('/alarms?tab=event');
  await expect(page.getByTestId('evidence-ev-unlinked')).toContainText('No image is linked');
  await expect(page.getByTestId('evidence-ev-omitted')).toContainText('information is not available');
  await expect(page.getByTestId('evidence-ev-deleted')).toContainText('deleted');
  expect(signed).toBe(0);
  await page.getByTestId('evidence-open-retry').click();
  const modal = page.getByTestId('evidence-modal');
  await expect(modal.getByRole('alert')).toContainText('Could not obtain');
  await expect(modal).not.toContainText('private upstream detail');
  await modal.getByRole('button', { name: 'Request a new link' }).click();
  await expect(modal.getByRole('alert')).toContainText('could not be loaded');
  await modal.getByRole('button', { name: 'Request a new link' }).click();
  await expect(page.getByTestId('evidence-image')).toBeVisible();
  await expect
    .poll(() => page.getByTestId('evidence-image').evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  expect(signed).toBe(3);
  await modal.getByRole('button', { name: 'Close image', exact: true }).click();
  for (const id of ['denied', 'missing']) {
    await page.getByTestId(`evidence-open-${id}`).click();
    await expect(modal.getByRole('alert')).toContainText(id === 'denied' ? 'was denied' : 'unavailable');
    await expect(modal.getByRole('button', { name: 'Request a new link' })).toHaveCount(0);
    await expect(page.getByTestId('evidence-image')).toHaveCount(0);
    const screenshot = await modal.screenshot();
    writeFileSync(`/tmp/fdp-img16-${id}.png`, screenshot);
    await info.attach(`img16-${id}.png`, { body: screenshot, contentType: 'image/png' });
    await modal.getByRole('button', { name: 'Close image', exact: true }).click();
  }
  qa05.proof.evidenceEvents = {
    nullAndOmittedDistinct: true,
    deletedNoDownload: true,
    retries: signed,
    deniedAndMissingStop: true,
  };
});

test('Device view pages scoped events and discards obsolete archived images', async ({ page, qa05 }) => {
  await seedSession(page, 'PlatformSuperAdmin');
  await routeP0Apis(page);
  await page.setViewportSize({ width: 375, height: 900 });
  const second = { ...p0Device, id: 'dev-events-second', serialNumber: 'SN-EVENTS-SECOND' };
  let secondOwner = p0Device.customer;
  await page.route('**/api/v1/admin/devices**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/devices')) return json(route, { data: [p0Device, second], meta: { nextCursor: null } });
    if (path.endsWith(`/${second.id}`)) return json(route, { data: { ...second, customer: secondOwner } });
    if (path.endsWith('/console')) {
      const selected = path.includes(second.id) ? second : p0Device;
      return json(route, {
        data: { ...p0Console, latestMedia: null, device: { ...p0Console.device, deviceId: selected.id } },
      });
    }
    return route.fallback();
  });
  const event = (deviceId: string, customerId: string, eventId: string, mediaId?: string) => ({
    deviceId,
    customerId,
    eventId,
    eventType: eventId,
    occurredAt: captureTime,
    username: null,
    source: null,
    remarks: null,
    evidenceImage: mediaId ? evidence(mediaId) : null,
  });
  let releasePage!: () => void;
  const pendingPage = new Promise<void>((resolve) => {
    releasePage = resolve;
  });
  let tailRequests = 0;
  let injectOtherCustomer = true;
  await page.route('**/api/v1/admin/events**', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const deviceId = params.get('deviceId');
    const cursor = params.get('cursor');
    if (deviceId === p0Device.id) {
      expect(params.get('customerId')).toBe('cust-a');
      if (cursor !== null) {
        expect(cursor).toBe('event-tail');
        if (++tailRequests === 2) await pendingPage;
        return json(route, { data: [event(deviceId, 'cust-a', 'first-tail')], meta: { nextCursor: null } });
      }
      return json(route, {
        data: [event(deviceId, 'cust-a', 'first-linked', 'first-history'), event(deviceId, 'cust-a', 'first-unlinked')],
        meta: { nextCursor: 'event-tail' },
      });
    }
    expect(deviceId).toBe(second.id);
    expect(params.get('customerId')).toBe(secondOwner.id);
    const rows = injectOtherCustomer
      ? [event(second.id, 'cust-b', 'foreign-history', 'foreign-image')]
      : [
          event(
            second.id,
            secondOwner.id,
            `event-${secondOwner.id}`,
            secondOwner.id === 'cust-a' ? 'second-history' : undefined,
          ),
        ];
    injectOtherCustomer = false;
    return json(route, { data: rows, meta: { nextCursor: null } });
  });
  let releaseImage!: () => void;
  const pendingImage = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });
  const signatures: string[] = [];
  const imageReads: string[] = [];
  await page.route('**/api/v1/admin/media/*/download-url', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    signatures.push(id);
    if (id === 'second-history') await pendingImage;
    const expired = signatures.length === 1;
    return json(route, {
      data: {
        mediaId: id,
        downloadUrl: `https://archive.example.test/${id}.jpg?signature=fixture`,
        downloadUrlExpiresAt: new Date(Date.now() + (expired ? -1000 : 60000)).toISOString(),
      },
    });
  });
  await page.route('https://archive.example.test/*.jpg?*', (route) => {
    imageReads.push(new URL(route.request().url()).pathname);
    return route.fulfill({ contentType: 'image/jpeg', body: jpeg });
  });

  await page.goto('/devices/view?deviceId=dev-p0');
  const panel = page.getByTestId('console-events');
  await expect(panel.getByTestId('evidence-first-unlinked')).toContainText('尚未关联图片');
  expect(signatures).toEqual([]);
  await panel.getByTestId('evidence-open-first-linked').click();
  const modal = page.getByTestId('evidence-modal');
  await expect(modal.getByRole('status')).toContainText('已过期');
  await modal.getByRole('button', { name: '重新申请链接' }).click();
  await expect(page.getByTestId('evidence-image')).toBeVisible();
  await expect.poll(() => imageReads).toEqual(['/first-history.jpg']);
  await modal.getByRole('button', { name: '关闭图片', exact: true }).click();
  await panel.getByRole('button', { name: '下一页' }).click();
  await expect(panel.getByTestId('table-page-number')).toHaveText('第 2 页');
  await expect(panel.getByText('first-tail')).toBeVisible();
  await expect(panel.getByText('first-linked')).toHaveCount(0);
  await panel.getByRole('button', { name: '上一页' }).click();
  await expect(panel.getByText('first-linked')).toBeVisible();
  await panel.getByRole('button', { name: '下一页' }).click();
  await expect.poll(() => tailRequests).toBe(2);
  await page.locator('#scope-device').selectOption(second.id);
  await page.getByTestId('view-apply').click();
  await expect(panel.getByRole('alert')).toBeVisible();
  await expect(panel.getByText('foreign-history')).toHaveCount(0);
  releasePage();
  await panel.getByRole('button', { name: '重试' }).click();
  await expect(panel.getByText('event-cust-a')).toBeVisible();
  await expect(panel.getByText('first-tail')).toHaveCount(0);
  await panel.getByTestId('evidence-open-event-cust-a').click();
  await expect.poll(() => signatures.at(-1)).toBe('second-history');
  secondOwner = { id: 'cust-b', name: '租户 B' };
  releaseImage();
  await expect(panel.getByRole('alert')).toBeVisible();
  await expect(modal).toHaveCount(0);
  await expect(panel.getByText('event-cust-a')).toHaveCount(0);
  expect(imageReads).toEqual(['/first-history.jpg']);
  await panel.getByRole('button', { name: '刷新设备状态' }).click();
  await expect(panel.getByText('event-cust-b')).toBeVisible();
  expect(await layoutViolations(page)).toEqual([]);

  const viewer = await qa05.newPage();
  await seedSession(viewer, 'CustomerViewer');
  await routeP0Apis(viewer);
  let foreignEventReads = 0;
  await viewer.route(`**/api/v1/admin/devices/${second.id}`, (route) =>
    json(route, { error: { code: 'FORBIDDEN' } }, 403),
  );
  await viewer.route(`**/api/v1/admin/devices/${second.id}/**`, (route) =>
    json(route, { error: { code: 'FORBIDDEN' } }, 403),
  );
  await viewer.route('**/api/v1/admin/events**', (route) => {
    foreignEventReads += 1;
    return json(route, { data: [], meta: { nextCursor: null } });
  });
  await viewer.goto(`/devices/view?deviceId=${second.id}`);
  await expect(viewer.getByTestId('error-forbidden')).toBeVisible();
  await expect(viewer.getByTestId('console-events')).toHaveCount(0);
  expect(foreignEventReads).toBe(0);
});
