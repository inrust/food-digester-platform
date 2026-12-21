import { withAuthorization } from '@fdp/auth';
import { withDataPathTrace } from '@fdp/observability';
import { assert, describe, expect, test, vi } from 'vitest';
import { generateTestKeySet, signToken, testConfig } from '../../../packages/auth/test/helpers.js';
import type { AdminHttpRequest } from '../src/admin/onboarding/handler.js';
import { createAdminLambdaHandler, createAdminLambdaRouter, createAdminRoute } from '../src/runtime/admin-lambda.js';
import type { AdminOnboardingRouteSet } from '../src/runtime/admin-lambda.js';
import { DELIVERED_OPERATIONS } from '../src/runtime/delivered-operations.js';
import { createAdminConfigurationHandlers } from '../src/admin/configuration/handler.js';
import { createTestDb } from './helpers.js';
import { assertOpenApiResponse } from './openapi-response.js';

const handler = () => vi.fn(async (_request: AdminHttpRequest) => ({ status: 200, body: {} }));

const routeSet = (): AdminOnboardingRouteSet => ({
  onboarding: { list: handler(), detail: handler(), approve: handler(), reject: handler(), reset: handler() },
  certificateRotation: handler(),
  replay: { create: handler(), list: handler(), detail: handler() },
  customers: {
    list: handler(),
    create: handler(),
    detail: handler(),
    update: handler(),
    deactivate: handler(),
    remove: handler(),
  },
  sites: {
    list: handler(),
    create: handler(),
    detail: handler(),
    update: handler(),
    deactivate: handler(),
    reactivate: handler(),
    remove: handler(),
  },
  devices: { list: handler(), detail: handler(), updateMetadata: handler() },
  assignments: { assign: handler(), history: handler() },
  statuses: { suspend: handler(), reactivate: handler() },
  retirements: {
    boardReuse: handler(),
    releaseBoard: handler(),
    retire: handler(),
    forceComplete: handler(),
  },
  console: {
    getDeviceConsole: handler(),
    listDeviceActivities: handler(),
    createActivityExport: handler(),
    getActivityExport: handler(),
  },
  licenses: {
    list: handler(),
    create: handler(),
    issue: handler(),
    activate: handler(),
    renew: handler(),
    revoke: handler(),
    evaluate: handler(),
    detail: handler(),
    history: handler(),
  },
  contracts: {
    create: handler(),
    list: handler(),
    detail: handler(),
    update: handler(),
    activate: handler(),
    renew: handler(),
    terminate: handler(),
    evaluate: handler(),
  },
  contractDevices: {
    listDevices: handler(),
    listAvailable: handler(),
    listAssociations: handler(),
    bind: handler(),
    unbind: handler(),
  },
  configurations: {
    deviceEditor: handler(),
    createDeviceVersion: handler(),
    publishDeviceVersion: handler(),
    effectiveDevices: handler(),
    create: handler(),
    list: handler(),
    detail: handler(),
    createVersion: handler(),
    publishVersion: handler(),
    getVersion: handler(),
    versionStatus: handler(),
  },
  consumables: { list: handler(), contact: handler() },
  consumableRequests: {
    create: handler(),
    list: handler(),
    detail: handler(),
    process: handler(),
    complete: handler(),
    cancel: handler(),
  },
  deviceUsers: {
    create: handler(),
    list: handler(),
    detail: handler(),
    update: handler(),
    disable: handler(),
    assign: handler(),
    revoke: handler(),
  },
  alarms: {
    listAlarms: handler(),
    alarmDetail: handler(),
    acknowledge: handler(),
    clear: handler(),
    listEvents: handler(),
    listTamperEvents: handler(),
  },
  esg: {
    overview: handler(),
    listHourly: handler(),
    listDaily: handler(),
    listReports: handler(),
    listDailySummary: handler(),
    listCalculationVersions: handler(),
    createExport: handler(),
    exportDetail: handler(),
  },
  commands: { createCommand: handler(), listCommands: handler(), getCommand: handler() },
  otaPackages: {
    listUploads: handler(),
    createUploadSession: handler(),
    completeUpload: handler(),
    listPackages: handler(),
    getPackage: handler(),
  },
  otaCampaigns: {
    createCampaign: handler(),
    listCampaigns: handler(),
    getCampaign: handler(),
    listTargets: handler(),
    expandBatch: handler(),
    pauseCampaign: handler(),
    resumeCampaign: handler(),
    cancelCampaign: handler(),
    retryCampaign: handler(),
  },
  media: { listMedia: handler(), createDownloadUrl: handler() },
  users: {
    ownProfile: handler(),
    listUsers: handler(),
    inviteUser: handler(),
    assignRoles: handler(),
    setScope: handler(),
    disableUser: handler(),
    enableUser: handler(),
    triggerPasswordReset: handler(),
  },
  audit: { listAuditLogs: handler(), getAuditLogDetail: handler() },
  dashboard: { getOverview: handler() },
  settings: {
    getServiceHotline: handler(),
    updateServiceHotline: handler(),
    listSettings: handler(),
    getSetting: handler(),
    updateSetting: handler(),
  },
});

describe('AUTH-01 管理 API Lambda 组合根', () => {
  test('已交付管理业务 operation 全部可达真实 Handler', async () => {
    const targetIds = new Set([
      'createLicense',
      'createContract',
      'createConfiguration',
      'listConsumableStatus',
      'createConsumableRequest',
      'createDeviceUser',
      'listAlarms',
      'getEsgOverview',
    ]);
    const firstTargetIndex = DELIVERED_OPERATIONS.findIndex((operation) => targetIds.has(operation.operationId));
    const operations = DELIVERED_OPERATIONS.slice(firstTargetIndex).filter(
      (operation) => operation.runtime === 'admin-api',
    );
    assert.equal(operations.length, 96);
    for (const operation of operations) {
      const path = operation.path.replaceAll(/\{[^}]+\}/gu, 'encoded%2Fid');
      const response = await createAdminRoute(
        { httpMethod: operation.method, path },
        routeSet(),
      )({
        headers: {},
        requestId: `trace-${operation.operationId}`,
      });
      assert.equal(response.status, 200, `${operation.operationId} 未路由到业务 Handler`);
    }
  });
  test('单设备配置 GET 读取已激活设备的生效版本、入网快照和策略默认值', async () => {
    const { prisma, pg } = await createTestDb();
    try {
      const now = new Date('2026-11-29T10:00:00Z');
      const defaults = {
        heartbeatInterval: 60,
        telemetryInterval: 30,
        cameraRefreshInterval: 1,
        temperatureThreshold: 80,
      };
      const snapshot = { ...defaults, heartbeatInterval: 75 };
      const devicePayload = { ...defaults, heartbeatInterval: 180 };
      const modelPayload = { ...defaults, telemetryInterval: 120 };
      for (const [id, model, onboardingConfiguration] of [
        ['task03-effective', 'CFG-ROUTE-MODEL', snapshot],
        ['task03-model', 'CFG-ROUTE-MODEL', snapshot],
        ['task03-snapshot', 'CFG-ROUTE-LEGACY', snapshot],
        ['task03-default', 'CFG-ROUTE-LEGACY', undefined],
      ] as const) {
        await prisma.device.create({
          data: {
            id,
            serialNumber: id.toUpperCase(),
            model,
            hardwareVersion: '1',
            manufacturer: 'Fixture',
            manufactureDate: now,
            lifecycleStatus: 'Active',
            ...(onboardingConfiguration === undefined ? {} : { onboardingConfiguration }),
          },
        });
      }
      const modelConfig = await prisma.deviceConfiguration.create({
        data: { name: 'Model configuration', targetModel: 'CFG-ROUTE-MODEL', createdBy: 'fixture' },
      });
      const deviceConfig = await prisma.deviceConfiguration.create({
        data: { name: 'Device configuration', targetDeviceId: 'task03-effective', createdBy: 'fixture' },
      });
      for (const [configurationId, version, payload, effectiveAt] of [
        [modelConfig.id, 1, modelPayload, now],
        [deviceConfig.id, 1, devicePayload, new Date(now.getTime() - 60_000)],
        [deviceConfig.id, 2, defaults, new Date(now.getTime() + 60_000)],
      ] as const) {
        await prisma.configurationVersion.create({
          data: { configurationId, version, payload, effectiveAt, status: 'PUBLISHED' },
        });
      }
      const keys = await generateTestKeySet();
      const admin = await signToken(keys, { groups: ['PlatformSuperAdmin'] });
      const customer = await signToken(keys, { groups: ['CustomerAdmin'], customerId: 'task03-customer' });
      const routes = {
        ...routeSet(),
        configurations: createAdminConfigurationHandlers({ client: prisma, now: () => now }),
      };
      const lambda = createAdminLambdaRouter(testConfig(keys.jwks), (event) => createAdminRoute(event, routes));
      const read = (deviceId: string, token = admin) =>
        lambda({
          httpMethod: 'GET',
          path: `/api/v1/admin/devices/${deviceId}/configuration`,
          headers: { authorization: `Bearer ${token}` },
          requestContext: { requestId: 'req-task03-config' },
        });
      const readConfig = async (deviceId: string) => {
        const response = await read(deviceId);
        expect(response.statusCode, response.body).toBe(200);
        const body = JSON.parse(response.body);
        assertOpenApiResponse('getDeviceConfigurationEditor', 200, body);
        expect(body.data).toMatchObject({ deviceId, canEdit: true });
        return body.data;
      };
      expect((await readConfig('task03-effective')).effective).toMatchObject({
        configurationId: deviceConfig.id,
        source: 'DEVICE',
        version: 1,
        payload: devicePayload,
      });
      expect((await readConfig('task03-model')).effective).toMatchObject({
        configurationId: modelConfig.id,
        source: 'MODEL',
        version: 1,
        payload: modelPayload,
      });
      expect(await readConfig('task03-snapshot')).toMatchObject({
        effective: null,
        initial: { source: 'ONBOARDING', payload: snapshot },
      });
      expect(await readConfig('task03-default')).toMatchObject({
        effective: null,
        initial: { source: 'POLICY_DEFAULT', payload: defaults },
      });
      const missing = await read('task03-missing');
      expect(missing.statusCode).toBe(404);
      expect(JSON.parse(missing.body)).toMatchObject({ error: { code: 'NOT_FOUND' } });
      expect((await read('task03-effective', customer)).statusCode).toBe(403);
      expect(await prisma.outboxEvent.count()).toBe(0);
    } finally {
      await prisma.$disconnect();
      await pg.close();
    }
  }, 60_000);

  test('真实路由表把方法和路径映射到受保护业务 Handler', async () => {
    const routes = routeSet();
    for (const action of ['approve', 'reset'] as const) {
      const route = createAdminRoute(
        { httpMethod: 'POST', path: `/api/v1/admin/onboarding/requests/request-1/${action}` },
        routes,
      );
      await route({ headers: {}, requestId: 'trace-1' });
      expect(routes.onboarding[action]).toHaveBeenCalledWith(
        expect.objectContaining({ params: { requestId: 'request-1' } }),
      );
    }
  });

  test('T03 合约写路由沿用现有方法、路径、日期字段和 If-Match', async () => {
    const routes = routeSet();
    const root = '/api/v1/admin/contracts';
    for (const [key, httpMethod, path, body] of [
      ['create', 'POST', root, { startDate: '2028-02-29', endDate: '2028-02-29' }],
      ['update', 'PATCH', `${root}/test-contract`, { endDate: '2028-03-31', reason: '调整' }],
      ['renew', 'POST', `${root}/test-contract/renew`, { newEndDate: '2028-04-30', reason: '续约' }],
    ] as const) {
      await createAdminRoute(
        { httpMethod, path },
        routes,
      )({
        requestId: `req-t03-${key}`,
        headers: { 'If-Match': '3' },
        body,
      });
      expect(routes.contracts?.[key]).toHaveBeenCalledWith(
        expect.objectContaining({
          body,
          headers: { 'If-Match': '3' },
          ...(key !== 'create' ? { params: { contractId: 'test-contract' } } : {}),
        }),
      );
    }
  });

  test('C/T09 passes inline contract customer input and exact recovery query through the admin router', async () => {
    const routes = routeSet();
    const path = '/api/v1/admin/contracts';
    const body = {
      contractNumber: 'T09',
      name: 'Contract',
      startDate: '2028-02-29',
      endDate: '2028-02-29',
      newCustomer: { name: 'Customer', allowDuplicateName: true },
    };
    const query = { contractNumber: 'T09' };
    await createAdminRoute({ httpMethod: 'POST', path }, routes)({ requestId: 't09-create', headers: {}, body });
    expect(routes.contracts?.create).toHaveBeenCalledWith(expect.objectContaining({ body }));
    await createAdminRoute({ httpMethod: 'GET', path }, routes)({ requestId: 't09-recover', headers: {}, query });
    expect(routes.contracts?.list).toHaveBeenCalledWith(expect.objectContaining({ query }));
  });

  test('B/T07 routes scoped license and device-user operations with their optimistic lock', async () => {
    const routes = routeSet();
    for (const [path, handler, query, params] of [
      [
        '/api/v1/admin/licenses/app-license/issue',
        routes.licenses!.issue,
        { contractId: 'c1', scopeDeviceId: 'd1', associationId: 'a1' },
        { licenseId: 'app-license' },
      ],
      [
        '/api/v1/admin/device-users/app-user/assignments/revoke',
        routes.deviceUsers!.revoke,
        { scopeDeviceId: 'd1' },
        { deviceUserId: 'app-user' },
      ],
    ] as const) {
      await createAdminRoute(
        { httpMethod: 'POST', path },
        routes,
      )({
        requestId: 'req-t07',
        headers: { 'If-Match': '3' },
        query,
      });
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ query, params, headers: { 'If-Match': '3' } }));
    }
  });

  test('旧包上传和完成路由不再接收写操作', async () => {
    for (const path of ['/api/v1/admin/ota/packages/upload-sessions', '/api/v1/admin/ota/packages/legacy/complete']) {
      const route = createAdminRoute({ httpMethod: 'POST', path }, routeSet());
      await expect(route({ headers: {}, requestId: 'legacy' })).resolves.toMatchObject({
        status: 410,
        body: { error: { message: expect.stringContaining('app-uploads') } },
      });
    }
  });
  test('未知路径失败关闭为 404', async () => {
    const route = createAdminRoute({ httpMethod: 'GET', path: '/api/v1/admin/unknown' }, routeSet());
    await expect(route({ headers: {}, requestId: 'trace-2' })).resolves.toMatchObject({ status: 404 });
  });

  test('证书轮换申请路由映射到受保护业务 Handler', async () => {
    const certificateRotation = vi.fn(async (_request: AdminHttpRequest) => ({ status: 201, body: {} }));
    const route = createAdminRoute(
      {
        httpMethod: 'POST',
        path: '/api/v1/admin/devices/device%2Fencoded/certificate-rotation-requests',
      },
      { ...routeSet(), certificateRotation },
    );
    const response = await route({ headers: {}, requestId: 'trace-cert' });

    assert.equal(response.status, 201);
    assert.equal(certificateRotation.mock.calls[0]?.[0].params?.deviceId, 'device/encoded');
  });

  test('Replay 创建/列表/详情均路由到真实 Handler，详情注入解码后的 jobId', async () => {
    const create = vi.fn(async (_request: AdminHttpRequest) => ({ status: 201, body: {} }));
    const list = vi.fn(async (_request: AdminHttpRequest) => ({ status: 200, body: {} }));
    const detail = vi.fn(async (_request: AdminHttpRequest) => ({ status: 200, body: {} }));
    const routes = { ...routeSet(), replay: { create, list, detail } };
    await createAdminRoute(
      { httpMethod: 'POST', path: '/api/v1/admin/replay/jobs' },
      routes,
    )({
      headers: {},
      requestId: 'trace-replay-create',
    });
    await createAdminRoute(
      { httpMethod: 'GET', path: '/api/v1/admin/replay/jobs' },
      routes,
    )({
      headers: {},
      requestId: 'trace-replay-list',
    });
    await createAdminRoute(
      { httpMethod: 'GET', path: '/api/v1/admin/replay/jobs/job%2F1' },
      routes,
    )({
      headers: {},
      requestId: 'trace-replay-detail',
    });

    assert.equal(create.mock.calls.length, 1);
    assert.equal(list.mock.calls.length, 1);
    assert.equal(detail.mock.calls[0]?.[0].params?.jobId, 'job/1');
  });

  test('CUS/DEV 25 个 OpenAPI operation 全部路由到生产 Handler，并解码路径参数', async () => {
    const cases: ReadonlyArray<{
      method: string;
      path: string;
      select: (routes: AdminOnboardingRouteSet) => ReturnType<typeof handler>;
      param?: readonly [string, string];
    }> = [
      { method: 'GET', path: '/api/v1/admin/customers', select: (r) => r.customers.list as ReturnType<typeof handler> },
      {
        method: 'POST',
        path: '/api/v1/admin/customers',
        select: (r) => r.customers.create as ReturnType<typeof handler>,
      },
      {
        method: 'GET',
        path: '/api/v1/admin/customers/customer%2F1',
        select: (r) => r.customers.detail as ReturnType<typeof handler>,
        param: ['customerId', 'customer/1'],
      },
      {
        method: 'PATCH',
        path: '/api/v1/admin/customers/customer%2F1',
        select: (r) => r.customers.update as ReturnType<typeof handler>,
        param: ['customerId', 'customer/1'],
      },
      {
        method: 'DELETE',
        path: '/api/v1/admin/customers/customer%2F1',
        select: (r) => r.customers.remove as ReturnType<typeof handler>,
        param: ['customerId', 'customer/1'],
      },
      {
        method: 'POST',
        path: '/api/v1/admin/customers/customer%2F1/deactivate',
        select: (r) => r.customers.deactivate as ReturnType<typeof handler>,
        param: ['customerId', 'customer/1'],
      },
      { method: 'GET', path: '/api/v1/admin/sites', select: (r) => r.sites.list as ReturnType<typeof handler> },
      { method: 'POST', path: '/api/v1/admin/sites', select: (r) => r.sites.create as ReturnType<typeof handler> },
      {
        method: 'GET',
        path: '/api/v1/admin/sites/site%2F1',
        select: (r) => r.sites.detail as ReturnType<typeof handler>,
        param: ['siteId', 'site/1'],
      },
      {
        method: 'PATCH',
        path: '/api/v1/admin/sites/site%2F1',
        select: (r) => r.sites.update as ReturnType<typeof handler>,
        param: ['siteId', 'site/1'],
      },
      {
        method: 'DELETE',
        path: '/api/v1/admin/sites/site%2F1',
        select: (r) => r.sites.remove as ReturnType<typeof handler>,
        param: ['siteId', 'site/1'],
      },
      {
        method: 'POST',
        path: '/api/v1/admin/sites/site%2F1/deactivate',
        select: (r) => r.sites.deactivate as ReturnType<typeof handler>,
        param: ['siteId', 'site/1'],
      },
      {
        method: 'POST',
        path: '/api/v1/admin/sites/site%2F1/reactivate',
        select: (r) => r.sites.reactivate as ReturnType<typeof handler>,
        param: ['siteId', 'site/1'],
      },
      { method: 'GET', path: '/api/v1/admin/devices', select: (r) => r.devices.list as ReturnType<typeof handler> },
      {
        method: 'GET',
        path: '/api/v1/admin/devices/device%2F1',
        select: (r) => r.devices.detail as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'PATCH',
        path: '/api/v1/admin/devices/device%2F1/metadata',
        select: (r) => r.devices.updateMetadata as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'POST',
        path: '/api/v1/admin/devices/device%2F1/assignment',
        select: (r) => r.assignments.assign as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'GET',
        path: '/api/v1/admin/devices/device%2F1/assignments',
        select: (r) => r.assignments.history as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'POST',
        path: '/api/v1/admin/devices/device%2F1/suspend',
        select: (r) => r.statuses.suspend as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'POST',
        path: '/api/v1/admin/devices/device%2F1/reactivate',
        select: (r) => r.statuses.reactivate as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'POST',
        path: '/api/v1/admin/devices/device%2F1/retire',
        select: (r) => r.retirements.retire as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'POST',
        path: '/api/v1/admin/devices/device%2F1/retire/complete',
        select: (r) => r.retirements.forceComplete as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'GET',
        path: '/api/v1/admin/devices/device%2F1/console',
        select: (r) => r.console.getDeviceConsole as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'GET',
        path: '/api/v1/admin/devices/device%2F1/activities',
        select: (r) => r.console.listDeviceActivities as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'POST',
        path: '/api/v1/admin/devices/device%2F1/activities/export',
        select: (r) => r.console.createActivityExport as ReturnType<typeof handler>,
        param: ['deviceId', 'device/1'],
      },
      {
        method: 'GET',
        path: '/api/v1/admin/activity-exports/export%2F1',
        select: (r) => r.console.getActivityExport as ReturnType<typeof handler>,
        param: ['exportId', 'export/1'],
      },
    ];

    for (const item of cases) {
      const routes = routeSet();
      const selected = item.select(routes);
      const response = await createAdminRoute(
        { httpMethod: item.method, path: item.path },
        routes,
      )({
        headers: {},
        requestId: `trace-${item.method}-${item.path}`,
      });
      assert.equal(response.status, 200, `${item.method} ${item.path}`);
      assert.equal(selected.mock.calls.length, 1, `${item.method} ${item.path}`);
      if (item.param) assert.equal(selected.mock.calls[0]?.[0].params?.[item.param[0]], item.param[1]);
    }
  });

  test('只把重新验签后的 claims 转换为可信 ActorContext', async () => {
    const keys = await generateTestKeySet();
    const token = await signToken(keys, { groups: ['PlatformOperator'], sub: 'signed-sub' });
    const route = vi.fn(async (request) => ({ status: 200, body: { actor: request.actor } }));
    const handler = createAdminLambdaHandler(testConfig(keys.jwks), route);

    const response = await handler({
      headers: { Authorization: `Bearer ${token}` },
      actor: { actorId: 'forged', roles: ['PlatformSuperAdmin'] },
      requestContext: {
        requestId: 'req-1',
        authorizer: { claims: { sub: 'forged', 'cognito:groups': ['PlatformSuperAdmin'] } },
      },
    });

    assert.equal(response.statusCode, 200);
    assert.equal(route.mock.calls[0]?.[0].actor?.actorId, 'signed-sub');
    assert.deepEqual(route.mock.calls[0]?.[0].actor?.roles, ['PlatformOperator']);
  });

  test('验签成功后先执行状态收敛 Hook，再进入业务路由', async () => {
    const keys = await generateTestKeySet();
    const token = await signToken(keys, { groups: ['PlatformOperator'], sub: 'activated-sub' });
    const order: string[] = [];
    const hook = vi.fn(async (actor, requestId) => {
      order.push('hook');
      assert.equal(actor.actorId, 'activated-sub');
      assert.equal(requestId, 'req-activate');
    });
    const route = vi.fn(async () => {
      order.push('route');
      return { status: 200, body: {} };
    });
    const handler = createAdminLambdaRouter(testConfig(keys.jwks), () => route, { onAuthenticated: hook });

    const rows: Record<string, unknown>[] = [];
    const response = await withDataPathTrace(
      { gatewayRequestId: 'req-activate' },
      () =>
        handler({
          headers: { authorization: `Bearer ${token}` },
          requestContext: { requestId: 'req-activate' },
        }),
      (r) => rows.push(r),
    );

    assert.equal(response.statusCode, 200);
    assert.deepEqual(order, ['hook', 'route']);
    assert.equal(hook.mock.calls.length, 1);
    assert.equal(rows.find((r) => r.phase === 'admin-account-hook')!.outcome, 'PASS');
    assert.notInclude(JSON.stringify(rows), token);
  });

  test('状态收敛失败时返回 500，且不执行业务路由', async () => {
    const keys = await generateTestKeySet();
    const token = await signToken(keys, { groups: ['PlatformOperator'] });
    const route = vi.fn(async () => ({ status: 200, body: {} }));
    const handler = createAdminLambdaRouter(testConfig(keys.jwks), () => route, {
      onAuthenticated: vi.fn(async () => {
        throw new Error('database unavailable');
      }),
    });

    const rows: Record<string, unknown>[] = [];
    const response = await withDataPathTrace(
      { gatewayRequestId: 'req-activation-failed' },
      () =>
        handler({
          headers: { authorization: `Bearer ${token}` },
          requestContext: { requestId: 'req-activation-failed' },
        }),
      (r) => rows.push(r),
    );

    assert.equal(response.statusCode, 500);
    assert.equal(route.mock.calls.length, 0);
    assert.equal(JSON.parse(response.body).error.code, 'INTERNAL_ERROR');
    assert.equal(rows.find((r) => r.phase === 'admin-account-hook')!.outcome, 'FAIL');
    assert.notInclude(JSON.stringify(rows), 'database unavailable');
  });

  test('伪造 actor/authorizer claims 不能绕过缺失 JWT', async () => {
    const keys = await generateTestKeySet();
    const route = vi.fn(async () => ({ status: 200, body: {} }));
    const handler = createAdminLambdaHandler(testConfig(keys.jwks), route);
    const response = await handler({
      headers: {},
      actor: { actorId: 'forged', roles: ['PlatformSuperAdmin'] },
      requestContext: { requestId: 'req-2', authorizer: { claims: { sub: 'forged' } } },
    });

    assert.equal(response.statusCode, 401);
    assert.equal(route.mock.calls.length, 0);
  });

  test('低权限签名 JWT 不能借伪造 claims 绕过业务授权', async () => {
    const keys = await generateTestKeySet();
    const token = await signToken(keys, { groups: ['Auditor'] });
    const protectedRoute = withAuthorization({ permission: 'onboarding:approve' }, async () => ({
      status: 200,
      body: {},
    }));
    const handler = createAdminLambdaHandler(testConfig(keys.jwks), protectedRoute);
    const response = await handler({
      headers: { authorization: `Bearer ${token}` },
      requestContext: {
        requestId: 'req-3',
        authorizer: { claims: { 'cognito:groups': ['PlatformSuperAdmin'] } },
      },
    });

    assert.equal(response.statusCode, 403);
  });
});

test('authentication phase separates JWKS/auth time from SQL without recording credentials', async () => {
  const { withDataPathTrace } = await import('@fdp/observability');
  const keys = await generateTestKeySet(),
    token = await signToken(keys, { groups: ['Auditor'] });
  const route = vi.fn(async () => ({ status: 200, body: { data: {} } }));
  const lambda = createAdminLambdaHandler(testConfig(keys.jwks), route);
  const rows: Record<string, unknown>[] = [];
  const traced = (id: string, authorization: string) =>
    withDataPathTrace(
      { gatewayRequestId: id, operationId: 'getAuditLogDetail' },
      () => lambda({ headers: { authorization }, requestContext: { requestId: id } }),
      (r) => rows.push(r),
    );
  assert.equal((await traced('valid-auth', 'Bearer ' + token)).statusCode, 200);
  assert.equal((await traced('invalid-auth', 'Bearer invalid')).statusCode, 401);
  assert.equal(route.mock.calls.length, 1);
  assert.isTrue(
    rows.some((r) => r.gatewayRequestId === 'valid-auth' && r.phase === 'admin-authenticate' && r.outcome === 'PASS'),
  );
  assert.isTrue(
    rows.some((r) => r.gatewayRequestId === 'invalid-auth' && r.phase === 'admin-authenticate' && r.outcome === 'FAIL'),
  );
  assert.notInclude(JSON.stringify(rows), token);
  assert.notInclude(JSON.stringify(rows), 'Bearer invalid');
});
