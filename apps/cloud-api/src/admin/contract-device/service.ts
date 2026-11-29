/**
 * BE-CON-02 Contract 与 Device 关联 Service（事务服务，框架无关）。
 *
 * 事实源与规则：
 * - 设备与 Contract 必须属于同一 Customer（跨 Customer → 409）；Retired 设备不可关联；
 *   Contract 须为可关联状态（DRAFT/EFFECTIVE/EXPIRING_SOON；EXPIRED/TERMINATED → 409，领域层）；
 * - 默认禁止有效期重叠的多个有效 Contract：关联窗口必须落在合同窗口内（领域校验），
 *   同设备 ACTIVE 关联时间窗重叠 → 409（服务预检 + DB 排他约束 contract_devices_no_overlap 兜底）；
 * - 批量操作全成或全败：单事务（DOM-03 audited）内全部 create/update，任一失败回滚；
 * - 关联事务不得直接改变 Device lifecycle 或 License（DEC-007：解绑不联动撤销 License）；
 * - 关联历史：contract_devices 行（ACTIVE/ENDED + createdAt/endedAt）即历史，审计
 *   contract.devices.bind / contract.devices.unbind 各一次（批量一条审计携带 deviceIds）。
 */
import type { DbClient } from '@fdp/database';
import { audited } from '@fdp/database';
import { assertAssociationWindow, assertContractAssociatable, windowsOverlap } from '@fdp/domain';
import type { ContractStatus } from '@fdp/domain';
import type { ActorContext } from '@fdp/auth';
import { contractConflict, contractNotFound, contractValidationFailed } from '../contract/errors.js';
import { DEFAULT_CONNECTIVITY_THRESHOLD_MS, DEVICE_INCLUDE, deriveConnectivity } from '../device/repository.js';
import type { DeviceRow } from '../device/repository.js';
import {
  CONTRACT_SITE_DEVICE_LIFECYCLES,
  listTermContinuations,
  lockContractScope,
  requireOwnedSite,
  termForBinding,
} from '../contract/terms.js';
import { assignDevice } from '../device-assignment/service.js';
import { EFFECTIVE_LICENSE_STATUSES } from '../customer/repository.js';

export interface ContractDeviceDeps {
  readonly client: DbClient;
  readonly now?: () => Date;
}

export interface ContractDeviceAssociationView {
  readonly associationId: string;
  readonly siteId?: string;
  readonly termId?: string;
  readonly deviceId: string;
  readonly customerId: string;
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly status: string;
  readonly createdAt: string;
  readonly endedAt: string | null;
}

/**
 * Contract 详情的设备视图（聚焦 DTO）：ID、别名、Region/Subregion/Site、四轴状态
 * （lifecycle/operational/connectivity/license）、固件 + 租期展示值（association）。
 */
export interface ContractDeviceSnapshot {
  readonly deviceId: string;
  readonly serialNumber: string;
  readonly model: string;
  readonly alias: string | null;
  readonly firmwareVersion: string | null;
  readonly site: { readonly name: string; readonly region: string | null; readonly subregion: string | null } | null;
  readonly lifecycleStatus: string;
  readonly operationalStatus: string | null;
  readonly connectivity: 'ONLINE' | 'OFFLINE';
  /** 授权轴：当前有效 License 状态（无则 null；DOM-02 有效状态集合）。 */
  readonly licenseStatus: string | null;
  readonly lastHeartbeatAt: string | null;
}

export interface ContractDeviceDetailView {
  readonly association: ContractDeviceAssociationView;
  readonly device: ContractDeviceSnapshot;
}

export interface AvailableDeviceView {
  readonly deviceId: string;
  readonly serialNumber: string;
  readonly model: string;
  readonly alias: string | null;
  readonly lifecycleStatus: string;
  readonly site: { readonly name: string; readonly region: string | null; readonly subregion: string | null } | null;
}

interface ContractRowLite {
  readonly id: string;
  readonly contractNumber: string;
  readonly name: string;
  readonly customerId: string;
  readonly startAt: Date;
  readonly endAt: Date;
  readonly status: string;
  readonly siteScoped?: boolean;
}

interface AssociationRow {
  readonly id: string;
  readonly contractId: string;
  readonly siteId?: string | null;
  readonly termId?: string | null;
  readonly deviceId: string;
  readonly customerId: string;
  readonly validFrom: Date;
  readonly validTo: Date | null;
  readonly status: string;
  readonly createdAt: Date;
  readonly endedAt: Date | null;
}

interface ContractDelegate {
  findFirst(args: Record<string, unknown>): Promise<ContractRowLite | null>;
}

interface AssociationDelegate {
  findMany(args: Record<string, unknown>): Promise<AssociationRow[]>;
  create(args: { data: Record<string, unknown> }): Promise<AssociationRow>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

interface DeviceDelegate {
  findMany(args: Record<string, unknown>): Promise<DeviceRow[]>;
}

function contracts(client: DbClient): ContractDelegate {
  return (client as unknown as Record<string, unknown>).contract as ContractDelegate;
}

function associations(client: DbClient): AssociationDelegate {
  return (client as unknown as Record<string, unknown>).contractDevice as AssociationDelegate;
}

function devices(client: DbClient): DeviceDelegate {
  return (client as unknown as Record<string, unknown>).device as DeviceDelegate;
}

/** DB 排他约束（contract_devices_no_overlap，23P01）兜底判定。 */
function isOverlapViolation(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string } } | null;
  return (
    e?.code === 'P2010' && (e.meta?.code === '23P01' || JSON.stringify(err).includes('contract_devices_no_overlap'))
  );
}

function toAssociationView(row: AssociationRow): ContractDeviceAssociationView {
  return {
    associationId: row.id,
    ...(row.siteId && row.termId ? { siteId: row.siteId, termId: row.termId } : {}),
    deviceId: row.deviceId,
    customerId: row.customerId,
    validFrom: row.validFrom.toISOString(),
    validTo: row.validTo?.toISOString() ?? null,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
  };
}

async function loadContract(client: DbClient, contractId: string): Promise<ContractRowLite> {
  const row = await contracts(client).findFirst({ where: { id: contractId } });
  if (!row) throw contractNotFound();
  return row;
}

/** 聚焦快照：四轴状态（连接由心跳阈值派生，不写回；授权取有效 License 状态）。 */
function toDeviceSnapshot(row: DeviceRow, now: Date): ContractDeviceSnapshot {
  const license =
    row.licenses.find((l) => (EFFECTIVE_LICENSE_STATUSES as readonly string[]).includes(l.status)) ?? null;
  return {
    deviceId: row.id,
    serialNumber: row.serialNumber,
    model: row.model,
    alias: row.alias,
    firmwareVersion: row.firmwareVersion,
    site: row.site ? { name: row.site.name, region: row.site.region, subregion: row.site.subregion } : null,
    lifecycleStatus: row.lifecycleStatus,
    operationalStatus: row.latestState?.operationalStatus ?? null,
    connectivity: deriveConnectivity(row.latestState?.lastHeartbeatAt ?? null, now, DEFAULT_CONNECTIVITY_THRESHOLD_MS),
    licenseStatus: license?.status ?? null,
    lastHeartbeatAt: row.latestState?.lastHeartbeatAt?.toISOString() ?? null,
  };
}

/** 设备集合预检：全部存在（404）、同一 Customer（409）、非 Retired（409）。 */
async function loadAndCheckDevices(
  client: DbClient,
  contract: ContractRowLite,
  deviceIds: readonly string[],
  siteId?: string,
): Promise<DeviceRow[]> {
  const rows = await devices(client).findMany({ where: { id: { in: [...deviceIds] } }, include: DEVICE_INCLUDE });
  if (rows.length !== deviceIds.length) throw contractNotFound();
  for (const row of rows) {
    if (siteId) {
      if (
        (row.customerId === contract.customerId &&
          row.siteId === siteId &&
          (CONTRACT_SITE_DEVICE_LIFECYCLES as readonly string[]).includes(row.lifecycleStatus)) ||
        (row.customerId === null && row.siteId === null && row.lifecycleStatus === 'Onboarded')
      )
        continue;
      throw contractConflict(
        `The device ${row.serialNumber} must be onboarded and unassigned or assigned to the selected site`,
      );
    }
    if (row.customerId !== contract.customerId) {
      throw contractConflict(`The device ${row.id} does not belong to the contract customer`);
    }
    if (row.lifecycleStatus === 'Retired') {
      throw contractConflict(`The device ${row.id} is retired`);
    }
  }
  return rows;
}

// ---------- 读路径 ----------

/** Contract 详情的已关联设备（contract:read）：设备聚焦快照（四轴/固件/Region/Site）+ 租期展示值。 */
export async function listContractDevices(
  deps: ContractDeviceDeps,
  contractId: string,
): Promise<ContractDeviceDetailView[]> {
  const now = deps.now?.() ?? new Date();
  const contract = await loadContract(deps.client, contractId);
  const rows = await associations(deps.client).findMany({
    where: { contractId, status: 'ACTIVE', ...(contract.siteScoped ? { validTo: { gt: now } } : {}) },
    orderBy: { createdAt: 'asc' },
  });
  if (rows.length === 0) return [];
  const deviceRows = await devices(deps.client).findMany({
    where: { id: { in: rows.map((r) => r.deviceId) } },
    include: DEVICE_INCLUDE,
  });
  const byId = new Map(deviceRows.map((r) => [r.id, r]));
  return rows
    .filter((r) => byId.has(r.deviceId))
    .map((r) => ({
      association: toAssociationView(r),
      device: toDeviceSnapshot(byId.get(r.deviceId) as DeviceRow, now),
    }));
}

/** 可关联设备（contract:read）：同 Customer、非 Retired、当前无 ACTIVE 关联。 */
export async function listAvailableDevices(
  deps: ContractDeviceDeps,
  contractId: string,
  scope?: { siteId?: string | undefined; termId?: string | undefined; continuation?: boolean | undefined },
  actor?: ActorContext,
): Promise<AvailableDeviceView[]> {
  const contract = await loadContract(deps.client, contractId);
  if (scope?.continuation) {
    if (!contract.siteScoped || scope.siteId || scope.termId) {
      throw contractValidationFailed(
        'Continuation candidates require a site-scoped contract without a selected site or term',
      );
    }
    return (await listTermContinuations(deps.client, contract)).map(
      ({ id, site, serialNumber, model, alias, lifecycleStatus }) => ({
        deviceId: id,
        serialNumber,
        model,
        alias,
        lifecycleStatus,
        site,
      }),
    );
  }
  const site = contract.siteScoped ? await requireOwnedSite(deps.client, contractId, scope?.siteId) : undefined;
  const window = site
    ? await termForBinding(deps.client, contractId, deps.now?.() ?? new Date(), scope ?? {})
    : undefined;
  const rows = await devices(deps.client).findMany({
    where: site
      ? {
          OR: [
            {
              customerId: contract.customerId,
              siteId: site.id,
              lifecycleStatus: { in: [...CONTRACT_SITE_DEVICE_LIFECYCLES] },
            },
            ...(actor?.roles[0] === 'PlatformSuperAdmin'
              ? [{ customerId: null, siteId: null, lifecycleStatus: 'Onboarded' }]
              : []),
          ],
        }
      : { customerId: contract.customerId, lifecycleStatus: { not: 'Retired' } },
    include: DEVICE_INCLUDE,
    orderBy: site ? [{ serialNumber: 'asc' }, { id: 'asc' }] : { id: 'asc' },
  });
  if (rows.length === 0) return [];
  const active = await associations(deps.client).findMany({
    where: {
      status: 'ACTIVE',
      deviceId: { in: rows.map((row) => row.id) },
      ...(window
        ? { validFrom: { lt: window.validTo }, OR: [{ validTo: null }, { validTo: { gt: window.validFrom } }] }
        : {}),
    },
  });
  const boundIds = new Set(active.map((r) => r.deviceId));
  return rows
    .filter((r) => !boundIds.has(r.id))
    .map((r) => ({
      deviceId: r.id,
      serialNumber: r.serialNumber,
      model: r.model,
      alias: r.alias,
      lifecycleStatus: r.lifecycleStatus,
      site: r.site ? { name: r.site.name, region: r.site.region, subregion: r.site.subregion } : null,
    }));
}

/** 关联历史（contract:read）：全部 ACTIVE/ENDED 行，创建倒序。 */
export async function listContractAssociations(
  deps: ContractDeviceDeps,
  contractId: string,
): Promise<ContractDeviceAssociationView[]> {
  await loadContract(deps.client, contractId);
  const rows = await associations(deps.client).findMany({
    where: { contractId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 200,
  });
  return rows.map(toAssociationView);
}

// ---------- 写路径（批量全成或全败） ----------

export interface BindDevicesInput {
  readonly deviceIds: readonly string[];
  readonly siteId?: string | undefined;
  readonly termId?: string | undefined;
  /** 关联窗口（缺省 = 合同窗口）。 */
  readonly validFrom?: Date | undefined;
  readonly validTo?: Date | undefined;
  readonly reason: string;
}

export interface BindDevicesResult {
  readonly contractId: string;
  readonly bound: readonly string[];
  readonly associations: readonly ContractDeviceAssociationView[];
}

/** 批量关联（contract:write）：同事务全成或全败；重叠租期/跨 Customer/重复关联 → 409。 */
export async function bindContractDevices(
  deps: ContractDeviceDeps,
  actor: ActorContext,
  contractId: string,
  input: BindDevicesInput,
): Promise<BindDevicesResult> {
  const deviceIds = [...new Set(input.deviceIds)];
  if (deviceIds.length === 0) throw contractValidationFailed('deviceIds must be a non-empty array');
  const contract = await loadContract(deps.client, contractId);
  assertContractAssociatable(contract.status as ContractStatus);
  const now = deps.now?.() ?? new Date();
  const site = contract.siteScoped ? await requireOwnedSite(deps.client, contractId, input.siteId) : undefined;
  if (!site && (input.siteId || input.termId))
    throw contractValidationFailed('Migrate the contract before using site or term scope');
  const window = site ? await termForBinding(deps.client, contractId, now, input) : undefined;
  // Resolve the requested window once, then revalidate it after locking the master and devices.
  const validFrom = window?.validFrom ?? input.validFrom ?? contract.startAt;
  const validTo = window?.validTo ?? input.validTo ?? contract.endAt;
  assertAssociationWindow(contract, validFrom, validTo);
  await loadAndCheckDevices(deps.client, contract, deviceIds, site?.id);

  const assertNoOverlap = async (client: DbClient) => {
    const existing = await associations(client).findMany({
      where: { deviceId: { in: deviceIds }, status: 'ACTIVE' },
    });
    for (const row of existing) {
      const existingTo = row.validTo ?? new Date('9999-12-31T00:00:00Z');
      if (windowsOverlap(validFrom, validTo, row.validFrom, existingTo)) {
        throw contractConflict('One or more selected devices already have an overlapping active contract association');
      }
    }
  };
  await assertNoOverlap(deps.client);

  try {
    return await audited<BindDevicesResult>(
      deps.client,
      {
        objectType: 'contract',
        objectId: contractId,
        action: 'contract.devices.bind',
        reason: input.reason,
        actorId: actor.actorId,
        actorRole: actor.roles[0],
        customerId: contract.customerId,
        afterValue: {
          deviceIds,
          validFrom: validFrom.toISOString(),
          validTo: validTo.toISOString(),
          ...(site ? { siteId: site.id, termId: window?.term.id } : {}),
        },
      },
      async (tx) => {
        await lockContractScope(tx, contractId);
        for (const id of [...deviceIds].sort()) {
          await tx.$queryRaw`SELECT id FROM devices WHERE id = ${id} FOR UPDATE`;
        }
        await tx.$queryRaw`SELECT id FROM contracts WHERE id = ${contractId} FOR UPDATE`;
        const current = await loadContract(tx, contractId);
        assertContractAssociatable(current.status as ContractStatus);
        assertAssociationWindow(current, validFrom, validTo);
        if (current.siteScoped !== contract.siteScoped)
          throw contractConflict('The contract scope changed; refresh and retry');
        if (site) {
          await tx.$queryRaw`SELECT id FROM sites WHERE id = ${site.id} FOR UPDATE`;
          await requireOwnedSite(tx, contractId, site.id);
          await termForBinding(tx, contractId, now, { termId: window?.term.id, validFrom, validTo });
        }
        const checked = await loadAndCheckDevices(tx, current, deviceIds, site?.id);
        await assertNoOverlap(tx);
        for (const device of checked) {
          if (site && device.customerId === null) {
            await assignDevice(
              tx,
              actor,
              {
                deviceId: device.id,
                customerId: current.customerId,
                siteId: site.id,
                reason: input.reason,
              },
              () => now,
            );
          }
        }
        const created: ContractDeviceAssociationView[] = [];
        for (const deviceId of deviceIds) {
          const row = await associations(tx).create({
            data: {
              contractId,
              deviceId,
              customerId: contract.customerId,
              ...(site && window ? { siteId: site.id, termId: window.term.id } : {}),
              validFrom,
              validTo,
              status: 'ACTIVE',
            },
          });
          created.push(toAssociationView(row));
        }
        return { contractId, bound: deviceIds, associations: created };
      },
    );
  } catch (err) {
    if (isOverlapViolation(err)) {
      throw contractConflict('The association window overlaps an existing active association');
    }
    throw err;
  }
}

export type UnbindDevicesInput = { readonly reason: string } & (
  | { readonly deviceIds: readonly string[]; readonly associationIds?: never }
  | { readonly deviceIds?: never; readonly associationIds: readonly string[] }
);

export interface UnbindDevicesResult {
  readonly contractId: string;
  readonly unbound: readonly string[];
}

/**
 * 批量解绑（contract:write）：同事务全成或全败；任一设备无本合同 ACTIVE 关联 → 409。
 * DEC-007：不联动撤销 License，不改变 Device lifecycle。
 */
export async function unbindContractDevices(
  deps: ContractDeviceDeps,
  actor: ActorContext,
  contractId: string,
  input: UnbindDevicesInput,
): Promise<UnbindDevicesResult> {
  const now = deps.now?.() ?? new Date();
  const ids = [...new Set(input.associationIds ?? input.deviceIds)];
  if (ids.length === 0) throw contractValidationFailed('An association selection is required');
  const contract = await loadContract(deps.client, contractId);

  return audited<UnbindDevicesResult>(
    deps.client,
    {
      objectType: 'contract',
      objectId: contractId,
      action: 'contract.devices.unbind',
      reason: input.reason,
      actorId: actor.actorId,
      actorRole: actor.roles[0],
      customerId: contract.customerId,
      beforeValue: input.associationIds ? { associationIds: ids } : { deviceIds: ids },
      afterValue: (result: unknown) => ({ unbound: (result as UnbindDevicesResult).unbound }),
    },
    async (tx) => {
      await lockContractScope(tx, contractId);
      const current = await loadContract(tx, contractId);
      if (Boolean(current.siteScoped) !== Boolean(input.associationIds)) {
        throw contractValidationFailed(
          'Use associationIds for site-scoped contracts and deviceIds for legacy contracts',
        );
      }
      const active = await associations(tx).findMany({
        where: {
          contractId,
          status: 'ACTIVE',
          ...(input.associationIds ? { id: { in: ids }, validTo: { gt: now } } : { deviceId: { in: ids } }),
        },
      });
      const found = new Set(active.map((row) => (input.associationIds ? row.id : row.deviceId)));
      if (ids.some((id) => !found.has(id))) {
        throw contractConflict('One or more selected associations are no longer active on this contract');
      }
      const deviceIds = [...new Set(active.map((row) => row.deviceId))].sort();
      for (const id of deviceIds) {
        await tx.$queryRaw`SELECT id FROM devices WHERE id = ${id} FOR UPDATE`;
      }
      // 闭合窗口：validTo = max(now, validFrom)（未来生效的关联解绑后为空区间，不再占排他约束）
      for (const row of active) {
        const closeAt = row.validFrom.getTime() > now.getTime() ? row.validFrom : now;
        const { count } = await associations(tx).updateMany({
          where: { id: row.id, status: 'ACTIVE' },
          data: { status: 'ENDED', endedAt: now, validTo: closeAt },
        });
        if (count !== 1) {
          throw contractConflict('The association was changed concurrently; refresh and retry');
        }
      }
      return { contractId, unbound: deviceIds };
    },
  );
}
