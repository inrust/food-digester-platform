import type { DbClient } from '@fdp/database';
import { OPEN_REQUEST_STATUSES } from '@fdp/domain';

export interface OpenDemand {
  readonly consumableType: string;
  readonly status: string;
}

/** One batch per card page. A ticket from a former owner stays in that owner's request list only. */
export async function openDemandByDevice(
  client: DbClient,
  devices: readonly { readonly id: string; readonly customerId: string | null }[],
) {
  const byDevice = new Map<string, OpenDemand[]>();
  const pairs = devices.flatMap(({ id, customerId }) => (customerId ? [{ deviceId: id, customerId }] : []));
  if (!pairs.length) return byDevice;
  const rows = await client.consumableRequest.findMany({
    where: { OR: pairs, status: { in: [...OPEN_REQUEST_STATUSES] } },
    select: { deviceId: true, consumableType: true, status: true },
    orderBy: { consumableType: 'desc' },
  });
  for (const { deviceId, consumableType, status } of rows) {
    const list = byDevice.get(deviceId) ?? [];
    list.push({ consumableType, status });
    byDevice.set(deviceId, list);
  }
  return byDevice;
}
