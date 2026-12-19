import { expect } from '@playwright/test';
import { test } from './qa05-fixture.js';
import { json, jwt, p0Device, routeFe11To15Apis, seedSession } from './qa05-api-fixtures.js';

for (const afterLogin of ['allowed', 'role changed', 'license revoked'] as const) {
  test('CP-07 reauthentication requires fresh confirmation · ' + afterLogin, async ({ page }) => {
    await seedSession(page, 'PlatformSuperAdmin');
    await routeFe11To15Apis(page);
    const command = 'AGITATOR_FORWARD';
    const requests: string[] = [];
    let loggedIn = false;
    const username = 'operator@example.test';
    const role = afterLogin === 'role changed' ? 'Auditor' : 'PlatformSuperAdmin';
    const token = jwt(undefined, { 'cognito:username': username, 'cognito:groups': [role] });
    await page.route('https://cognito-idp.us-east-1.amazonaws.com/', async (route) => {
      expect(route.request().postDataJSON().AuthFlow).toBe('USER_SRP_AUTH');
      loggedIn = true;
      await json(route, {
        AuthenticationResult: {
          AccessToken: jwt(),
          IdToken: token,
          RefreshToken: 'local-only',
          ExpiresIn: 3600,
          TokenType: 'Bearer',
        },
      });
    });
    const reads: string[] = [];
    await page.route('**/api/v1/admin/devices/dev-p0', async (route) => {
      reads.push(route.request().headers().authorization!);
      await json(route, {
        data: {
          ...p0Device,
          license: {
            licenseId: 'local',
            status: loggedIn && afterLogin === 'license revoked' ? 'Revoked' : 'Renewed',
            validFrom: '2026-01-01',
            validTo: '2027-01-01',
            entitlements: ['REMOTE_CONTROL'],
          },
        },
      });
    });
    await page.route('**/api/v1/admin/devices/dev-p0/commands', async (route) => {
      const request = route.request();
      const body = request.postDataJSON();
      expect(body.command).toBe(command);
      expect(body.confirmation).toEqual({ confirmText: command });
      expect(body.commandId).toMatch(/^[A-Z0-9-]{36}$/);
      requests.push(body.commandId);
      if (!loggedIn)
        return json(
          route,
          { error: { code: 'REAUTHENTICATION_REQUIRED', message: 'masked', requestId: 'req-cp07' } },
          403,
        );
      expect(request.headers().authorization).toBe(token);
      return json(
        route,
        { data: { commandId: body.commandId, status: 'AUTHORIZED', requestedBy: username, replayed: false } },
        201,
      );
    });
    await page.goto('/devices/operate?deviceId=dev-p0&unused=omit#discard');
    const open = page.getByTestId('quick-agitatorForward');
    const confirm = page.getByTestId('command-confirm-text');
    const submit = page.getByTestId('command-submit');
    await open.click();
    await confirm.fill(command);
    await submit.click();
    const rejection = page.getByTestId('command-rejection');
    await expect(rejection).toContainText('req-cp07');
    await expect(confirm).toHaveValue('');
    await expect(submit).toBeDisabled();
    await rejection.getByRole('button', { name: '重新登录' }).click();
    await expect(page.locator('#username')).toBeVisible();
    expect(new URL(page.url()).searchParams.get('returnTo')).toBe('/devices/operate?deviceId=dev-p0');
    expect(await page.evaluate(() => sessionStorage.getItem('fdp.admin.session.v1'))).toBeNull();
    expect(requests).toHaveLength(1);
    await page.locator('#username').fill(username);
    await page.locator('#password').fill('Synthetic-local-login-07!');
    await page.locator('button[type=submit]').click();
    await expect(page).toHaveURL(/\/devices\/operate\?deviceId=dev-p0$/);
    await expect(page.getByTestId('command-form')).toHaveCount(0);
    if (afterLogin === 'role changed') {
      await expect(page.getByRole('heading', { name: '403' })).toBeVisible();
      await expect(open).toHaveCount(0);
    } else {
      await expect(page.getByTestId('operate-target')).toContainText(p0Device.serialNumber);
      expect(reads).toEqual(['redacted-id-token', token]);
      if (afterLogin === 'license revoked') {
        await expect(open).toBeDisabled();
        await expect(page.getByTestId('quick-action-reasons')).toContainText('远程控制授权');
      } else {
        await open.click();
        await expect(confirm).toHaveValue('');
        await expect(submit).toBeDisabled();
        await confirm.fill(command);
        expect(requests).toHaveLength(1);
        await submit.click();
        await expect(page.getByTestId('action-notice')).toBeVisible();
        await expect(page.getByTestId('action-notice')).toContainText(requests[1]!);
        expect(requests[0]).not.toBe(requests[1]);
      }
    }
    expect(requests).toHaveLength(afterLogin === 'allowed' ? 2 : 1);
  });
}
