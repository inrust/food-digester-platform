import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { test } from './qa05-fixture.js';
import { json, layoutViolations, p0Device, routeP0Apis, seedSession } from './qa05-api-fixtures.js';

const at = '2026-09-10T00:00:00Z';
const oldCustomers = ['old-a', 'old-b'].map((id) => ({
  id,
  name: '同名客户',
  status: 'ACTIVE',
  version: 1,
  createdAt: at,
  updatedAt: at,
}));
const customer = { ...oldCustomers[0]!, id: 'cust-t09', name: '合约新客户' };
const site = { id: 'site-t09', customerId: customer.id, name: '测试站点', status: 'ACTIVE' };
const draft = {
  contractId: 'con-t09',
  contractNumber: 'T09-RECOVER',
  name: 'T09 合约',
  customerId: customer.id,
  contact: null,
  startAt: '2028-02-28T16:00:00Z',
  endAt: '2028-02-29T16:00:00Z',
  status: 'DRAFT',
  derivedStatus: 'DRAFT',
  version: 1,
  createdAt: at,
  updatedAt: at,
};

async function fillContract(page: Page, contractNumber: string) {
  await page.getByTestId('contract-number-input').fill(contractNumber);
  await page.getByTestId('contract-name-input').fill(draft.name);
  await page.getByTestId('contract-start-input').fill('2028-02-29');
  await page.getByTestId('contract-end-input').fill('2028-02-29');
}

test('C/T09 R12 same-name customers remain distinct and existing and new inputs are explicit', async ({ page }) => {
  await seedSession(page, 'PlatformSuperAdmin');
  await page.setViewportSize({ width: 375, height: 900 });
  await page.route('**/api/v1/admin/customers**', (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    return json(route, {
      data: cursor ? [oldCustomers[1]] : [oldCustomers[0]],
      meta: { nextCursor: cursor ? null : 'next' },
    });
  });
  const requests: Record<string, unknown>[] = [];
  await page.route('**/api/v1/admin/contracts**', (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      requests.push(body);
      return json(
        route,
        { data: { ...draft, contractNumber: body.contractNumber, customerId: body.customerId ?? 'new-duplicate' } },
        201,
      );
    }
    return json(route, { data: [] });
  });
  await page.goto('/contracts/new');
  await fillContract(page, 'T09-EXISTING');
  const mode = page.getByTestId('contract-customer-mode');
  const picker = page.getByTestId('contract-customer-select');
  await expect(picker.locator('option[value=old-a]')).toHaveText('同名客户 (old-a)');
  await expect(picker.locator('option[value=old-b]')).toHaveText('同名客户 (old-b)');
  await mode.selectOption('new');
  await page.getByTestId('contract-new-customer-name').fill('同名客户');
  await expect(page.getByTestId('contract-create-submit')).toBeDisabled();
  await page.getByTestId('contract-use-customer-old-b').click();
  await expect(picker).toHaveValue('old-b');
  await page.getByTestId('contract-create-submit').click();
  await expect(page.getByTestId('contract-new-devices-empty')).toBeVisible();
  expect(requests[0]).toEqual({
    contractNumber: 'T09-EXISTING',
    siteScoped: true,
    name: draft.name,
    customerId: 'old-b',
    startDate: '2028-02-29',
    endDate: '2028-02-29',
  });

  await page.goto('/contracts/new');
  await fillContract(page, 'T09-SEPARATE');
  await mode.selectOption('new');
  await page.getByTestId('contract-new-customer-name').fill('同名客户');
  await expect(page.getByTestId('contract-create-submit')).toBeDisabled();
  await page.getByTestId('contract-confirm-duplicate-customer').check();
  await page.getByTestId('contract-create-submit').click();
  await expect(page.getByTestId('contract-new-devices-empty')).toBeVisible();
  expect(requests[1]).toEqual({
    contractNumber: 'T09-SEPARATE',
    siteScoped: true,
    name: draft.name,
    newCustomer: { name: '同名客户', allowDuplicateName: true },
    startDate: '2028-02-29',
    endDate: '2028-02-29',
  });
  expect(await layoutViolations(page)).toEqual([]);
});

test('C/T09 R12 R16 duplicate recovery opens the saved draft and makes the customer available for onboarding', async ({
  page,
  qa05,
}) => {
  await seedSession(page, 'PlatformSuperAdmin');
  await routeP0Apis(page);
  let saved = false;
  let posts = 0;
  let numberLookups = 0;
  const selected: Record<string, unknown>[] = [];
  await page.route('**/api/v1/admin/customers**', (route) => {
    expect(route.request().method()).toBe('GET');
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get('cursor');
    return json(route, {
      data: cursor ? (saved ? [customer] : []) : oldCustomers,
      meta: { nextCursor: cursor ? null : 'next' },
    });
  });
  await page.route('**/api/v1/admin/sites**', (route) => json(route, { data: [site], meta: { nextCursor: null } }));
  await page.route('**/api/v1/admin/devices/dev-p0', (route) =>
    json(route, {
      data: { ...p0Device, lifecycleStatus: 'Onboarded', customer: null, site: null },
    }),
  );
  await page.route('**/api/v1/admin/devices/dev-p0/assignment', (route) => {
    selected.push(route.request().postDataJSON() as Record<string, unknown>);
    return json(route, { data: { ...selected.at(-1), assignmentId: 'fixture-assignment' } }, 201);
  });
  await page.route('**/api/v1/admin/contracts**', (route) => {
    const request = route.request();
    const path = new URL(request.url());
    if (request.method() === 'POST') {
      posts++;
      expect(request.postDataJSON()).toMatchObject({ newCustomer: { name: customer.name } });
      if (posts === 1) return json(route, { error: { code: 'INTERNAL_ERROR', message: 'controlled failure' } }, 500);
      if (posts === 2) {
        saved = true;
        return route.abort('failed');
      }
      return json(route, { error: { code: 'CONFLICT', message: 'The contractNumber already exists' } }, 409);
    }
    if (path.searchParams.get('contractNumber') === draft.contractNumber) {
      numberLookups++;
      return json(route, { data: saved ? [draft] : [] });
    }
    if (path.pathname.endsWith('/con-t09')) return json(route, { data: draft });
    return json(route, { data: [] });
  });

  await page.goto('/contracts/new');
  await fillContract(page, draft.contractNumber);
  await page.getByTestId('contract-customer-mode').selectOption('new');
  const name = page.getByTestId('contract-new-customer-name');
  await name.fill(customer.name);
  const submit = page.getByTestId('contract-create-submit');
  await submit.click();
  await expect(page.getByTestId('error-generic')).toContainText('controlled failure');
  await expect(name).toHaveValue(customer.name);
  await submit.click();
  await expect(page.getByTestId('contract-check-saved')).toBeVisible();
  await submit.click();
  await expect(page.getByTestId('contract-number-conflict')).toContainText(draft.contractNumber);
  await page.getByTestId('contract-open-existing').click();
  await expect(page).toHaveURL(/\/contracts\/detail\?contractId=con-t09$/);
  await expect(page.getByTestId('contract-detail-customer')).toHaveText(customer.name);
  await page.getByTestId('contract-bind-open').click();
  await expect(page.getByTestId('contract-bind-empty')).toBeVisible();
  expect(posts).toBe(3);
  expect(numberLookups).toBe(1);

  await page.goto('/devices/manage?deviceId=dev-p0');
  await page.getByTestId('action-assign').click();
  await page.getByTestId('assign-customer').selectOption({ label: customer.name });
  await page.getByTestId('assign-site').selectOption(site.id);
  await page.getByTestId('assign-submit').click();
  await expect.poll(() => selected).toEqual([{ customerId: customer.id, siteId: site.id }]);

  await page.goto('/customers');
  await expect(page).toHaveURL(/\/contracts\/customers$/);
  await expect(page.getByTestId('customers-page')).toBeVisible();
  await expect(page.getByTestId('menu-item-/customers')).toHaveCount(0);
  const crumb = page.getByRole('navigation', { name: '面包屑' });
  await crumb.getByRole('link', { name: '合约查询及修改' }).click();
  await expect(page).toHaveURL(/\/contracts$/);
  await expect(page.getByTestId('contract-open-customers')).toHaveCount(0);

  const viewer = await qa05.newPage();
  await seedSession(viewer, 'CustomerViewer');
  await viewer.goto('/customers');
  await expect(viewer.getByRole('heading', { name: '403' })).toBeVisible();
  await viewer.close();
});

test('Part1 saves a site before binding and re-signs on the original master', async ({ page }) => {
  await seedSession(page, 'PlatformSuperAdmin');
  await routeP0Apis(page);
  const master = { ...draft, contractNumber: 'PART1-BROWSER', siteScoped: true };
  const ownedSite = { ...site, contractId: master.contractId, region: '华东', subregion: '上海', address: '本地地址' };
  const term = {
    termId: 'part1-first',
    startAt: master.startAt,
    endAt: master.endAt,
    status: 'DRAFT',
    customerName: null,
    contact: null,
    sites: null,
    terminatedAt: null as string | null,
    terminationReason: null as string | null,
  };
  let savedMaster = false;
  let savedSite = false;
  let bound = false;
  let version = 1;
  let contractStatus = 'DRAFT';
  let terms = [term];
  await page.route('**/api/v1/admin/customers**', (route) =>
    json(route, { data: [customer], meta: { nextCursor: null } }),
  );
  await page.route('**/api/v1/admin/sites**', (route) => {
    const { searchParams } = new URL(route.request().url());
    if (route.request().method() === 'GET') {
      expect(searchParams.get('contractId')).toBe(master.contractId);
      return json(route, { data: savedSite ? [ownedSite] : [], meta: { nextCursor: null } });
    }
    expect(route.request().postDataJSON()).toEqual({
      customerId: customer.id,
      contractId: master.contractId,
      name: ownedSite.name,
      region: '华东',
      subregion: '上海',
      address: '本地地址',
    });
    savedSite = true;
    return json(route, { data: ownedSite }, 201);
  });
  await page.route('**/api/v1/admin/contracts**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path.endsWith('/available-devices')) {
      if (url.searchParams.get('continuation') === 'true') return json(route, { data: [] });
      expect(savedSite).toBe(true);
      expect(url.searchParams.get('siteId')).toBe(ownedSite.id);
      return json(route, { data: bound ? [] : [{ ...p0Device, deviceId: p0Device.id, lifecycleStatus: 'Onboarded' }] });
    }
    if (path.endsWith('/devices/bind')) {
      expect(request.postDataJSON()).toEqual({
        siteId: ownedSite.id,
        deviceIds: [p0Device.id],
        reason: '首次分配',
      });
      bound = true;
      return json(route, { data: { bound: [p0Device.id] } }, 201);
    }
    if (path.endsWith('/activate')) {
      expect(request.headers()['if-match']).toBe('1');
      contractStatus = 'EFFECTIVE';
      terms = [{ ...term, status: 'SIGNED' }];
      version += 1;
      return json(route, { data: { ...master, version } });
    }
    if (path.endsWith('/terminate')) {
      expect(request.headers()['if-match']).toBe('2');
      const reason = (request.postDataJSON() as { reason: string }).reason;
      contractStatus = 'TERMINATED';
      terms = [{ ...term, status: 'TERMINATED', terminatedAt: at, terminationReason: reason }];
      version += 1;
      return json(route, { data: { ...master, version } });
    }
    if (path.endsWith('/renew')) {
      expect(request.headers()['if-match']).toBe('3');
      expect(request.postDataJSON()).toEqual({
        newStartDate: '2029-04-01',
        newEndDate: '2029-05-01',
        resign: true,
        reason: '再次合作',
        deviceIds: [],
      });
      contractStatus = 'EFFECTIVE';
      terms = [
        ...terms,
        {
          ...term,
          termId: 'part1-new',
          status: 'SIGNED',
          startAt: '2029-03-31T16:00:00Z',
          endAt: '2029-05-01T16:00:00Z',
        },
      ];
      version += 1;
      return json(route, { data: { ...master, version } });
    }
    if (path.endsWith('/devices') || path.endsWith('/associations')) return json(route, { data: [] });
    if (path.endsWith('/' + master.contractId))
      return json(route, {
        data: { ...master, terms, status: contractStatus, derivedStatus: contractStatus, version },
      });
    if (request.method() === 'POST') {
      expect(request.postDataJSON()).toMatchObject({ siteScoped: true, customerId: customer.id });
      if (savedMaster)
        return json(route, { error: { code: 'CONFLICT', message: 'Customer already has a master' } }, 409);
      savedMaster = true;
      return json(route, { data: master }, 201);
    }
    if (url.searchParams.get('customerId') === customer.id) return json(route, { data: [master] });
    return json(route, { data: [] });
  });

  await page.goto('/contracts/new');
  await fillContract(page, master.contractNumber);
  await page.getByTestId('contract-customer-select').selectOption(customer.id);
  await page.getByTestId('contract-create-submit').click();
  await expect(page.getByTestId('contract-new-devices')).toHaveCount(0);
  await page.getByTestId('contract-site-add').click();
  await page.getByTestId('contract-site-name').fill(ownedSite.name);
  await page.getByTestId('contract-site-region').fill('华东');
  await page.getByTestId('contract-site-subregion').fill('上海');
  await page.getByTestId('contract-site-address').fill('本地地址');
  await page.getByTestId('contract-site-save').click();
  await expect(page.getByTestId('contract-site-select')).toHaveValue(ownedSite.id);
  await page.getByTestId(`contract-new-device-${p0Device.id}`).check();
  await page.getByTestId('contract-bind-reason').fill('首次分配');
  await page.getByTestId('contract-bind-submit').click();
  await expect(page.getByTestId('contract-new-devices-empty')).toBeVisible();
  await page.getByTestId('contract-continue-draft').click();
  await expect(page.getByTestId('contract-term-part1-first')).toBeVisible();

  await page.getByTestId('contract-activate-open').click();
  await page.getByTestId('confirm-dialog').getByRole('textbox').fill('确认签约');
  await page.getByTestId('confirm-dialog').getByRole('button', { name: '确认激活', exact: true }).click();
  await expect(page.getByTestId('contract-detail-version')).toHaveText('v2');
  await page.getByTestId('contract-terminate-open').click();
  await page.getByTestId('confirm-dialog').getByRole('textbox').fill('终止历史');
  await page.getByTestId('confirm-dialog').getByRole('button', { name: '确认终止', exact: true }).click();
  await expect(page.getByTestId('contract-term-part1-first')).toContainText('终止历史');
  await page.getByTestId('contract-renew-open').click();
  await page.getByTestId('contract-renew-start').fill('2029-04-01');
  await page.getByTestId('contract-renew-end').fill('2029-05-01');
  await page.getByTestId('contract-renew-reason').fill('再次合作');
  await page.getByTestId('contract-renew-submit').click();
  await expect(page).toHaveURL(new RegExp(`contractId=${master.contractId}$`));
  await expect(page.getByTestId('contract-term-part1-new')).toBeVisible();
  await expect(page.getByTestId('contract-term-part1-first')).toContainText('终止历史');

  await page.goto('/contracts/new');
  await fillContract(page, 'PART1-DUPLICATE');
  await page.getByTestId('contract-customer-select').selectOption(customer.id);
  await page.getByTestId('contract-create-submit').click();
  await expect(page.getByTestId('contract-number-conflict')).toContainText('该客户已有合约');
  await page.getByTestId('contract-open-existing').click();
  await expect(page).toHaveURL(new RegExp(`contractId=${master.contractId}$`));
});

test('CP-10 hotline edits, fallback, clearing and read-only access', async ({ qa05 }) => {
  const writes: unknown[] = [];
  const numbers = new Map<string | null, { phone: string | null; version: number }>();
  const openPage = async (role: 'PlatformSuperAdmin' | 'PlatformOperator' | 'Auditor', width: number) => {
    const page = await qa05.newPage();
    await seedSession(page, role);
    await page.setViewportSize({ width, height: 840 });
    if (role === 'PlatformOperator') await page.addInitScript(() => localStorage.setItem('fdp.admin.lang.v1', 'en'));
    await page.route('**/api/v1/admin/customers**', (route) =>
      json(route, { data: [customer], meta: { nextCursor: null } }),
    );
    await page.route('**/api/v1/admin/service-hotline**', (route) => {
      const request = route.request();
      const body = request.method() === 'PUT' ? request.postDataJSON() : null;
      const customerId = body ? body.customerId : new URL(request.url()).searchParams.get('customerId');
      if (body) {
        writes.push(body);
        expect(body.version).toEqual(numbers.get(customerId)?.version ?? 0);
        numbers.set(customerId, { version: body.version + 1, phone: body.phone });
      }
      const { phone, version } = numbers.get(customerId) ?? { phone: null, version: 0 };
      const defaultPhone = numbers.get(null)?.phone ?? null;
      return json(route, {
        data: {
          customerId,
          phone,
          version,
          defaultPhone,
          effectivePhone: phone ?? defaultPhone,
          updatedAt: version ? at : null,
        },
      });
    });
    await page.goto('/customers');
    await page.getByTestId('detail-' + customer.id).click();
    return page;
  };
  const superAdmin = await openPage('PlatformSuperAdmin', 1440);
  const save = async (page: Page) => {
    await page.getByTestId('hotline-save').click();
    await expect(page.getByTestId('hotline-dialog')).toHaveCount(0);
  };
  await superAdmin.getByTestId('hotline-global').click();
  await superAdmin.locator('#hotline-phone').fill('123 456');
  await expect(superAdmin.getByTestId('hotline-save')).toBeDisabled();
  await expect(superAdmin.getByRole('alert')).toContainText('E.164');
  expect(writes).toEqual([]);
  await superAdmin.locator('#hotline-phone').fill('+12025550101');
  await save(superAdmin);

  const operator = await openPage('PlatformOperator', 375);
  const open = operator.getByTestId('hotline-customer');
  await open.click();
  const modal = operator.getByTestId('hotline-dialog');
  await expect(modal).toContainText('Customer hotline');
  await expect(modal).toContainText(customer.name);
  await expect(operator.getByTestId('hotline-effective')).toContainText('+12025550101');
  await operator.locator('#hotline-phone').fill('+442079460123');
  await expect(operator.getByTestId('hotline-preview')).toContainText('+442079460123');
  const rect = await operator.getByTestId('hotline-save').boundingBox();
  expect(rect!.x).toBeGreaterThanOrEqual(0);
  expect(rect!.x + rect!.width).toBeLessThanOrEqual(375);
  await save(operator);
  await open.click();
  await expect(operator.locator('#hotline-phone')).toHaveValue('+442079460123');
  await operator.getByTestId('hotline-clear').click();
  await expect(operator.getByTestId('hotline-preview')).toContainText('+12025550101');
  expect(writes).toHaveLength(2);
  await save(operator);
  await superAdmin.getByTestId('hotline-global').click();
  await superAdmin.getByTestId('hotline-clear').click();
  await expect(superAdmin.getByTestId('hotline-preview')).toContainText('隐藏热线');
  await save(superAdmin);
  await open.click();
  await expect(operator.getByTestId('hotline-effective')).toContainText('Not set');
  const auditor = await openPage('Auditor', 768);
  await expect(auditor.getByTestId('hotline-global')).toHaveCount(0);
  await expect(auditor.getByTestId('hotline-customer')).toHaveCount(0);
  expect(writes).toEqual([
    { customerId: null, phone: '+12025550101', version: 0 },
    { customerId: customer.id, phone: '+442079460123', version: 0 },
    { customerId: customer.id, phone: null, version: 1 },
    { customerId: null, phone: null, version: 1 },
  ]);
});
