import type { ActorContext } from '@fdp/auth';
import { audited, type DbClient } from '@fdp/database';
import { settingsNotFound, settingsValidationFailed, settingsVersionConflict } from './errors.js';
import type { SettingsDeps } from './service.js';

const GLOBAL = 'GLOBAL';
function scopeOf(customerId: string | null) {
  return customerId === null ? GLOBAL : 'CUSTOMER:' + customerId;
}

export function hotlineCustomerId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !value || value.length > 128 || value.trim() !== value)
    throw settingsValidationFailed('Use a customer ID or explicit null for the global scope');
  return value;
}

/** A single read keeps the override and its fallback consistent. Device callers pass only the verified assignment. */
export async function readHotline(client: DbClient, customerId: string | null) {
  const scope = scopeOf(customerId);
  const rows = await client.serviceHotline.findMany({ where: { scope: { in: [GLOBAL, scope] } } });
  const fallback = rows.find((row) => row.scope === GLOBAL);
  if (!fallback) throw new Error('Missing global service hotline configuration');
  const entry = rows.find((row) => row.scope === scope);
  const phone = entry?.phone ?? null;
  return {
    customerId,
    phone,
    defaultPhone: fallback.phone,
    effectivePhone: phone ?? fallback.phone,
    version: entry?.version ?? 0,
    updatedAt: entry?.version ? entry.updatedAt.toISOString() : null,
  };
}
type HotlineView = Awaited<ReturnType<typeof readHotline>>;

export async function getServiceHotline(client: DbClient, customerId: string | null) {
  if (
    customerId !== null &&
    !(await client.customer.findFirst({ where: { id: customerId, deletedAt: null }, select: { id: true } }))
  )
    throw settingsNotFound();
  return readHotline(client, customerId);
}

function auditValue(view: HotlineView) {
  return { version: view.version, configured: view.phone !== null, ending: view.phone?.slice(-4) ?? null };
}

/** Select the same effective assignments as Sync. Assignment changes independently enqueue ASSIGNMENT_CHANGED. */
async function notifyChangedDevices(tx: DbClient, customerId: string | null, now: Date) {
  const devices = await tx.$queryRaw<{ id: string }[]>`
    SELECT d.id
    FROM devices d
    LEFT JOIN device_assignments a ON a.device_id = d.id
      AND a.customer_id = d.customer_id AND a.site_id = d.site_id AND a.status = 'ACTIVE'
      AND a.assigned_at <= ${now} AND (a.ended_at IS NULL OR a.ended_at > ${now})
    LEFT JOIN service_hotlines h ON h.customer_id = a.customer_id
    WHERE d.lifecycle_status <> 'Retired'
      AND (CASE WHEN ${customerId}::text IS NULL THEN h.phone IS NULL ELSE a.customer_id = ${customerId} END)
  `;
  if (devices.length)
    await tx.outboxEvent.createMany({
      data: devices.map(({ id }) => ({
        eventType: 'CONFIG_CHANGED',
        aggregateType: 'device',
        aggregateId: id,
        payload: { topic: `bnx/device/${id}/notification`, data: { type: 'CONFIG_CHANGED', action: 'SYNC' } },
      })),
    });
}

export async function updateServiceHotline(deps: SettingsDeps, actor: ActorContext, input: Record<string, unknown>) {
  const customerId = hotlineCustomerId(input.customerId);
  const { phone, version } = input;
  if (phone !== null && (typeof phone !== 'string' || !/^\+[1-9][0-9]{1,14}$/.test(phone)))
    throw settingsValidationFailed('Supply an E.164 number or null to clear');
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)
    throw settingsValidationFailed('A non-negative version is required');
  const scope = scopeOf(customerId);
  const before = await getServiceHotline(deps.client, customerId);
  return audited<HotlineView>(
    deps.client,
    {
      objectType: 'service_hotline',
      objectId: scope,
      action: 'service_hotline.update',
      customerId,
      actorId: actor.actorId,
      actorRole: actor.roles[0],
      beforeValue: auditValue(before),
      afterValue: (result: HotlineView) => auditValue(result),
      auditSuccessWhen: (result) => result.version !== version,
    },
    async (tx) => {
      // Serialize changes across both levels. A concurrent override must never miss a default change.
      await tx.$queryRaw`SELECT scope FROM service_hotlines WHERE scope = 'GLOBAL' FOR UPDATE`;
      const current = await getServiceHotline(tx, customerId);
      if (current.version !== version || before.version !== version) throw settingsVersionConflict();
      if (current.phone === phone) return current;
      const now = deps.now?.() ?? new Date();
      const fields = { phone, version: version + 1, updatedAt: now, updatedBy: actor.actorId };
      await tx.serviceHotline.upsert({ where: { scope }, create: { scope, customerId, ...fields }, update: fields });
      const next = await readHotline(tx, customerId);
      if (current.effectivePhone !== next.effectivePhone) await notifyChangedDevices(tx, customerId, now);
      return next;
    },
  );
}
