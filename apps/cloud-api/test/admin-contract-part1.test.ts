import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ActorContext } from '@fdp/auth';
import type { AdminHttpRequest } from '../src/index.js';
import {
  createAdminContractDeviceHandlers,
  createAdminContractHandlers,
  createAdminSiteHandlers,
} from '../src/index.js';
import { assignDevice } from '../src/admin/device-assignment/service.js';
import { resolveLicenseScope } from '../src/admin/license/scope.js';
import { createTestDb } from './helpers.js';
import { assertOpenApiResponse } from './openapi-response.js';

let db: Awaited<ReturnType<typeof createTestDb>>;
let time = new Date('2026-12-02T00:00:00Z');
const actor: ActorContext = {
  actorId: 'part1-admin',
  username: 'admin',
  actorType: 'platform',
  roles: ['PlatformSuperAdmin'],
  customerId: null,
  tokenUse: 'access',
};
const contract = () => createAdminContractHandlers({ client: db.prisma, now: () => time });
const devices = () => createAdminContractDeviceHandlers({ client: db.prisma, now: () => time });
const sites = () => createAdminSiteHandlers({ client: db.prisma, now: () => time });
let sequence = 0;
const req = (options: Partial<AdminHttpRequest> = {}): AdminHttpRequest => ({
  actor,
  requestId: 'part1-local',
  headers: {},
  ...options,
});
const startAt = new Date('2026-12-01T00:00:00Z');
const endAt = new Date('2027-04-01T00:00:00Z');
const device = (lifecycleStatus: string, scope?: { customerId: string; siteId: string }) => {
  const serialNumber = `LOCAL-HW-${++sequence}`;
  return db.prisma.device.create({
    data: {
      id: `internal-${serialNumber}`,
      serialNumber,
      model: 'BNX',
      hardwareVersion: '1',
      manufacturer: 'Synthetic fixture',
      manufactureDate: startAt,
      lifecycleStatus,
      ...scope,
    },
  });
};
function data<T>(res: { status: number; body: unknown }, status: number): T {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return (res.body as { data: T }).data;
}
function write(contractId: string, version: number, body: object): AdminHttpRequest {
  return req({ params: { contractId }, headers: { 'If-Match': String(version) }, body });
}

beforeAll(async () => {
  db = await createTestDb();
}, 60_000);
afterAll(async () => {
  if (db) {
    await db.prisma.$disconnect();
    await db.pg.close();
  }
});

describe('Part1 合约与站点', () => {
  test('草稿按站点绑定并首次分配，签约快照、续约、终止与重新签约互相独立', async () => {
    const start = await contract().create(
      req({
        body: {
          contractNumber: 'PART1-LOCAL',
          name: '服务合同',
          newCustomer: { name: '原客户' },
          startAt: startAt.toISOString(),
          endAt: endAt.toISOString(),
          contact: 'original-contact',
          siteScoped: true,
        },
      }),
    );
    const master = data<{ contractId: string; customerId: string; version: number }>(start, 201);
    assertOpenApiResponse('createContract', 201, start.body);
    const params = { contractId: master.contractId };
    expect((await contract().activate(write(master.contractId, 1, { reason: 'missing site' }))).status).toBe(409);
    for (const siteScoped of [true, false]) {
      expect(
        (
          await contract().create(
            req({
              body: {
                contractNumber: `DUPLICATE-${siteScoped}`,
                name: '重复',
                customerId: master.customerId,
                startAt: startAt.toISOString(),
                endAt: endAt.toISOString(),
                siteScoped,
              },
            }),
          )
        ).status,
      ).toBe(409);
    }
    const secondCustomer = await db.prisma.customer.create({ data: { name: '外部客户' } });
    expect(
      (await sites().create(req({ body: { ...params, customerId: secondCustomer.id, name: '错误归属' } }))).status,
    ).toBe(400);
    expect((await sites().create(req({ body: { customerId: master.customerId, name: '无主档' } }))).status).toBe(400);
    const firstSite = await sites().create(
      req({
        body: {
          ...params,
          customerId: master.customerId,
          name: '甲站',
          region: '华东',
          subregion: '上海',
          address: '本地测试地址',
        },
      }),
    );
    const first = data<{ id: string }>(firstSite, 201);
    assertOpenApiResponse('createSite', 201, firstSite.body);
    const second = data<{ id: string }>(
      await sites().create(
        req({
          body: {
            ...params,
            customerId: master.customerId,
            name: '乙站',
          },
        }),
      ),
      201,
    );
    const onboarded = await device('Onboarded');
    const approved = await device('OnboardingApproved');
    const alreadyThere = await device('Active', { customerId: master.customerId, siteId: first.id });
    const wrongSite = await device('Assigned', { customerId: master.customerId, siteId: second.id });
    const retired = await device('Retired', { customerId: master.customerId, siteId: first.id });
    const available = await devices().listAvailable(req({ params, query: { siteId: first.id } }));
    const candidates = data<{ deviceId: string }[]>(available, 200);
    expect(candidates.map((row) => row.deviceId)).toEqual([onboarded.id, alreadyThere.id]);
    assertOpenApiResponse('listAvailableDevices', 200, available.body);
    for (const deviceId of [approved.id, wrongSite.id, retired.id]) {
      expect(
        (
          await devices().bind(
            req({ params, body: { siteId: first.id, deviceIds: [onboarded.id, deviceId], reason: 'invalid batch' } }),
          )
        ).status,
      ).toBe(409);
    }
    expect(await db.prisma.deviceAssignment.count({ where: { deviceId: onboarded.id } })).toBe(0);
    const binding = await devices().bind(
      req({
        params,
        body: {
          siteId: first.id,
          deviceIds: [onboarded.id, alreadyThere.id],
          reason: '首次分配到甲站',
        },
      }),
    );
    const links = data<{ associations: { associationId: string; termId: string; siteId: string }[] }>(
      binding,
      201,
    ).associations;
    assertOpenApiResponse('bindContractDevices', 201, binding.body);
    const initialTerm = links[0]!.termId;
    expect(links.every((row) => row.siteId === first.id && row.termId === initialTerm)).toBe(true);
    expect(await db.prisma.device.findUnique({ where: { id: onboarded.id } })).toMatchObject({
      customerId: master.customerId,
      siteId: first.id,
      lifecycleStatus: 'Assigned',
    });
    expect(
      await db.prisma.outboxEvent.count({ where: { aggregateId: onboarded.id, eventType: 'ASSIGNMENT_CHANGED' } }),
    ).toBe(1);
    expect(
      await db.prisma.auditLog.count({
        where: { objectId: onboarded.id, action: 'device.assignment.assign', result: 'SUCCESS' },
      }),
    ).toBe(1);
    await expect(
      assignDevice(
        db.prisma,
        actor,
        { deviceId: onboarded.id, customerId: master.customerId, siteId: second.id },
        () => time,
      ),
    ).rejects.toThrow(/current and scheduled/);
    data(await contract().activate(write(master.contractId, 1, { reason: '确认签约' })), 200);

    await db.prisma.customer.update({ where: { id: master.customerId }, data: { name: '更新的客户名' } });
    await db.prisma.site.update({ where: { id: first.id }, data: { region: '新地域' } });
    data(
      await contract().update(write(master.contractId, 2, { reason: '更新客户联系人', contact: 'updated-contact' })),
      200,
    );
    expect(
      (
        await contract().renew(
          write(master.contractId, 3, {
            newEndAt: '2027-10-01T00:00:00Z',
            deviceIds: [onboarded.id, wrongSite.id],
            reason: '批量校验',
          }),
        )
      ).status,
    ).toBe(409);
    expect(await db.prisma.contractTerm.count({ where: params })).toBe(1);
    data(
      await contract().renew(
        write(master.contractId, 3, {
          newStartAt: '2027-04-15T00:00:00Z',
          newEndAt: '2027-10-01T00:00:00Z',
          deviceIds: [onboarded.id, alreadyThere.id],
          reason: '有间隔续约',
        }),
      ),
      200,
    );
    const continuing = data<{ deviceId: string }[]>(
      await devices().listAvailable(
        req({
          params,
          query: { continuation: 'true' },
        }),
      ),
      200,
    );
    expect(continuing.map((entry) => entry.deviceId)).toEqual([onboarded.id, alreadyThere.id]);
    const rowsAfterRenew = await db.prisma.contractDevice.findMany({
      where: { ...params, deviceId: onboarded.id },
      orderBy: { validFrom: 'asc' },
    });
    expect(rowsAfterRenew).toHaveLength(2);
    expect(rowsAfterRenew[0]?.validTo).toEqual(endAt);
    expect(rowsAfterRenew[1]?.validFrom).toEqual(new Date('2027-04-15T00:00:00Z'));
    const activeScope = await resolveLicenseScope(db.prisma, actor, { ...params, deviceId: onboarded.id }, time);
    expect(activeScope.devices).toHaveLength(1);
    const pausedScope = await resolveLicenseScope(db.prisma, actor, params, new Date('2027-04-04T00:00:00Z'));
    expect(pausedScope.devices).toHaveLength(0);

    const scheduledOther = await db.prisma.contractDevice.findFirstOrThrow({
      where: { ...params, deviceId: alreadyThere.id, termId: rowsAfterRenew[1]!.termId },
    });
    data(
      await devices().unbind(req({ params, body: { associationIds: [scheduledOther.id], reason: '取消下一期设备' } })),
      200,
    );
    expect(
      await db.prisma.contractDevice.count({ where: { ...params, deviceId: alreadyThere.id, status: 'ACTIVE' } }),
    ).toBe(1);

    time = new Date('2026-12-18T01:00:00Z');
    data(await contract().terminate(write(master.contractId, 4, { reason: '客户中止服务' })), 200);
    expect(await db.prisma.contractDevice.count({ where: { ...params, status: 'ACTIVE' } })).toBe(0);
    expect(await db.prisma.device.findUnique({ where: { id: onboarded.id } })).toMatchObject({
      siteId: first.id,
      lifecycleStatus: 'Assigned',
    });
    const resignCandidates = data<{ deviceId: string }[]>(
      await devices().listAvailable(
        req({
          params,
          query: { continuation: 'true' },
        }),
      ),
      200,
    );
    expect(resignCandidates.map((entry) => entry.deviceId)).toContain(onboarded.id);
    const stillAssigned = await db.prisma.deviceAssignment.findFirstOrThrow({ where: { deviceId: onboarded.id } });
    expect(stillAssigned.endedAt).toBeNull();
    expect(
      (
        await contract().renew(
          write(master.contractId, 5, { resign: true, newEndAt: '2027-06-01T00:00:00Z', reason: '缺开始日' }),
        )
      ).status,
    ).toBe(400);
    data(
      await contract().renew(
        write(master.contractId, 5, {
          resign: true,
          newStartAt: '2026-12-22T00:00:00Z',
          newEndAt: '2027-06-01T00:00:00Z',
          deviceIds: [onboarded.id],
          reason: '再次合作',
        }),
      ),
      200,
    );
    const detail = await contract().detail(req({ params }));
    assertOpenApiResponse('getContract', 200, detail.body);
    const signed = data<{ contractId: string; terms: { termId: string; status: string }[] }>(detail, 200);
    expect(signed.contractId).toBe(master.contractId);
    expect(signed.terms).toHaveLength(3);
    expect(signed.terms.find((term) => term.termId === initialTerm)).toMatchObject({
      termId: initialTerm,
      status: 'TERMINATED',
      terminationReason: '客户中止服务',
      terminatedAt: time.toISOString(),
      customerName: '原客户',
      contact: 'original-contact',
      sites: expect.arrayContaining([expect.objectContaining({ id: first.id, region: '华东' })]),
    });
    expect(signed.terms.find((term) => term.status === 'SIGNED')).toMatchObject({
      customerName: '更新的客户名',
      contact: 'updated-contact',
      sites: expect.arrayContaining([expect.objectContaining({ id: first.id, region: '新地域' })]),
    });
    const auditView = data<{ terms: { contact: string | null }[] }>(
      await contract().detail(req({ params, actor: { ...actor, roles: ['Auditor'] } })),
      200,
    );
    expect(auditView.terms.every((term) => term.contact === null)).toBe(true);
    expect(await db.prisma.contract.count({ where: { customerId: master.customerId } })).toBe(1);
    expect(await db.prisma.license.count({ where: { deviceId: onboarded.id } })).toBe(0);
  });
});

async function legacy({ assignedAt, secondMaster = false }: { assignedAt: Date; secondMaster?: boolean }) {
  const customer = await db.prisma.customer.create({ data: { name: `Legacy ${++sequence}` } });
  const site = await db.prisma.site.create({ data: { customerId: customer.id, name: '证据站点' } });
  const sourceStart = new Date('2025-01-01T00:00:00Z');
  const sourceEnd = new Date('2025-02-01T00:00:00Z');
  const source = {
    customerId: customer.id,
    name: customer.name,
    status: 'EXPIRED',
    createdBy: actor.actorId,
    startAt: sourceStart,
    endAt: sourceEnd,
  };
  const master = await db.prisma.contract.create({ data: { ...source, contractNumber: `LEGACY-${sequence}` } });
  if (secondMaster) await db.prisma.contract.create({ data: { ...source, contractNumber: `SECOND-${sequence}` } });
  const physical = await device('Assigned', { customerId: customer.id, siteId: site.id });
  const assignment = await db.prisma.deviceAssignment.create({
    data: {
      deviceId: physical.id,
      customerId: customer.id,
      siteId: site.id,
      assignedAt,
      assignedBy: actor.actorId,
    },
  });
  const link = await db.prisma.contractDevice.create({
    data: {
      contractId: master.id,
      deviceId: physical.id,
      customerId: customer.id,
      validFrom: sourceStart,
      validTo: sourceEnd,
    },
  });
  return { customer, site, master, physical, link, assignment };
}

describe('合约站点历史迁移与回退', () => {
  const proven = new Date('2024-10-01T00:00:00Z');

  test('迁移仅回填已证明的站点并保留 ID，回退恢复兼容读且可重放', async () => {
    const { site, master, physical, link, assignment } = await legacy({ assignedAt: proven });
    await db.pg.query('select migrate_contract_site_scope($1, $2)', [master.id, 'complete']);
    await db.pg.query('select migrate_contract_site_scope($1, $2)', [master.id, 'complete']);
    const terms = await db.prisma.contractTerm.findMany({ where: { contractId: master.id } });
    expect(terms).toHaveLength(1);
    expect(terms[0]).toMatchObject({ customerName: null, sitesSnapshot: null });
    expect(await db.prisma.site.findUnique({ where: { id: site.id } })).toMatchObject({ contractId: master.id });
    expect(await db.prisma.contractDevice.findUnique({ where: { id: link.id } })).toEqual({
      ...link,
      siteId: site.id,
      termId: terms[0]!.id,
    });
    await db.pg.query('select rollback_contract_site_scope($1, $2)', [master.id, 'complete']);
    await db.pg.query('select rollback_contract_site_scope($1, $2)', [master.id, 'complete']);
    expect(await db.prisma.contractDevice.findUnique({ where: { id: link.id } })).toEqual(link);
    expect(await db.prisma.site.findUnique({ where: { id: site.id } })).toEqual(site);
    expect(await db.prisma.device.findUnique({ where: { id: physical.id } })).toEqual(physical);
    expect(await db.prisma.deviceAssignment.findUnique({ where: { id: assignment.id } })).toEqual(assignment);
    expect(await db.prisma.contractTerm.count({ where: { contractId: master.id } })).toBe(0);
    expect(await db.prisma.contract.findUnique({ where: { id: master.id } })).toMatchObject({
      siteScoped: false,
      version: 3,
    });
    expect(await db.prisma.contractScopeMigration.findUnique({ where: { id: 'complete' } })).toMatchObject({
      rolledBackAt: expect.any(Date),
    });
  });

  test('已终止旧主档用成功审计闭合旧关联，回退恢复原关联窗口', async () => {
    const { master, site, link } = await legacy({ assignedAt: proven });
    const termination = new Date('2025-01-21T09:00:00Z');
    await db.prisma.contract.update({ where: { id: master.id }, data: { status: 'TERMINATED' } });
    await db.prisma.auditLog.create({
      data: {
        objectId: master.id,
        objectType: 'contract',
        action: 'contract.terminate',
        result: 'SUCCESS',
        reason: '历史终止',
        createdAt: termination,
      },
    });
    await db.pg.query('select migrate_contract_site_scope($1, $2)', [master.id, 'terminated']);
    expect(await db.prisma.contractTerm.findFirstOrThrow({ where: { contractId: master.id } })).toMatchObject({
      status: 'TERMINATED',
      terminatedAt: termination,
      terminationReason: '历史终止',
      endAt: master.endAt,
    });
    expect(await db.prisma.contractDevice.findUnique({ where: { id: link.id } })).toMatchObject({
      siteId: site.id,
      status: 'ENDED',
      validTo: termination,
      endedAt: termination,
    });
    await db.pg.query('select rollback_contract_site_scope($1, $2)', [master.id, 'terminated']);
    expect(await db.prisma.contractDevice.findUnique({ where: { id: link.id } })).toEqual(link);
    expect(await db.prisma.contract.findUnique({ where: { id: master.id } })).toMatchObject({
      status: 'TERMINATED',
      siteScoped: false,
    });
  });

  test('不可证明的站点与一客多约拒绝迁移，写入后的批次拒绝自动回退', async () => {
    const ambiguous = await legacy({ assignedAt: new Date('2025-01-16T00:00:00Z') });
    const duplicate = await legacy({ assignedAt: proven, secondMaster: true });
    for (const { master, link } of [ambiguous, duplicate]) {
      await expect(db.pg.query('select migrate_contract_site_scope($1, $2)', [master.id, master.id])).rejects.toThrow(
        /manual/,
      );
      expect(await db.prisma.contractTerm.count({ where: { contractId: master.id } })).toBe(0);
      expect(await db.prisma.contractDevice.findUnique({ where: { id: link.id } })).toEqual(link);
    }
    const { master, site, link } = await legacy({ assignedAt: proven });
    await db.pg.query('select migrate_contract_site_scope($1, $2)', [master.id, 'changed']);
    await db.prisma.site.update({ where: { id: site.id }, data: { name: '迁移后用户修改' } });
    await expect(db.pg.query('select rollback_contract_site_scope($1, $2)', [master.id, 'changed'])).rejects.toThrow(
      /preserve customer writes/,
    );
    expect(await db.prisma.site.findUnique({ where: { id: site.id } })).toMatchObject({
      name: '迁移后用户修改',
      contractId: master.id,
    });
    expect(await db.prisma.contractDevice.findUnique({ where: { id: link.id } })).toMatchObject({ siteId: site.id });
  });
});
