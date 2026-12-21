import { isDeepStrictEqual } from 'node:util';
import { recordAudit } from './audit.js';
import { withTransaction, type DbClient } from './transaction.js';

/** Inventory only. The cloud cannot infer APP support from a firmware version. */
export async function previewDeviceUserCutover(client: DbClient, deviceIds: readonly string[]) {
  const devices = await client.device.findMany({
    where: { id: { in: [...deviceIds] } },
    orderBy: { id: 'asc' },
    select: { id: true, customerId: true, lifecycleStatus: true, deviceUserState: true, firmwareVersion: true },
  });
  if (devices.length !== new Set(deviceIds).size) throw new Error('Unknown device in cutover batch');
  const grants = await client.deviceUserAssignment.findMany({
    where: { deviceId: { in: [...deviceIds] }, status: 'ACTIVE' },
    select: {
      deviceId: true,
      deviceUser: {
        select: {
          id: true,
          fixedDeviceId: true,
          username: true,
          version: true,
          _count: { select: { assignments: { where: { status: 'ACTIVE' } } } },
        },
      },
    },
    orderBy: { deviceUserId: 'asc' },
  });
  return devices.map((device) => ({
    ...device,
    unassigned: !device.customerId,
    legacy: grants
      .filter((g) => g.deviceId === device.id && !g.deviceUser.fixedDeviceId)
      .map(({ deviceUser: u }) => ({
        id: u.id,
        version: u.version,
        shared: u._count.assignments > 1,
        nameConflict: ['admin', 'operator'].includes(u.username.trim().toLowerCase()),
      })),
  }));
}

export type DeviceUserCutoverPlan = Awaited<ReturnType<typeof previewDeviceUserCutover>>;

/** Explicit operator-reviewed batches only. Never repurpose or copy a legacy verifier. */
export async function applyDeviceUserCutover(
  client: DbClient,
  plan: DeviceUserCutoverPlan,
  compatibleDeviceIds: readonly string[],
  actorId: string,
) {
  if (!actorId.trim() || !plan.length) throw new Error('An operator and reviewed batch are required');
  const ids = plan.map((d) => d.id).sort();
  return withTransaction(client, async (tx) => {
    for (const id of ids) await tx.$queryRaw`SELECT id FROM devices WHERE id = ${id} FOR UPDATE`;
    const current = await previewDeviceUserCutover(tx, ids);
    for (const device of current) {
      if (device.deviceUserState !== 'LEGACY') continue;
      if (
        !compatibleDeviceIds.includes(device.id) ||
        device.lifecycleStatus === 'Retired' ||
        ['PendingOnboarding', 'OnboardingApproved'].includes(device.lifecycleStatus) ||
        !isDeepStrictEqual(
          device,
          plan.find((d) => d.id === device.id),
        )
      ) {
        throw new Error('Device incompatible, ineligible or changed since preview');
      }
      const where = { id: device.id };
      await tx.device.update({ where, data: { deviceUserState: 'NOT_READY' } });
      if (device.legacy.length) {
        await tx.device.update({ where, data: { deviceUserState: 'REVOKED' } });
      }
      await recordAudit(tx, {
        objectType: 'device',
        objectId: device.id,
        action: 'device.user.cutover',
        actorId,
        result: 'SUCCESS',
        customerId: device.customerId,
        beforeValue: { legacyUserIds: device.legacy.map((u) => u.id) },
        afterValue: { deviceUserState: device.legacy.length ? 'REVOKED' : 'NOT_READY' },
      });
    }
    return previewDeviceUserCutover(tx, ids);
  });
}
