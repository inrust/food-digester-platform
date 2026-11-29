import { acquireTransactionLock, type DbClient } from '@fdp/database';
import { assertAssociationWindow, assertContractWindow } from '@fdp/domain';
import { contractConflict, contractValidationFailed } from './errors.js';

export const CONTRACT_SITE_DEVICE_LIFECYCLES = ['Assigned', 'Licensed', 'Active', 'Suspended'] as const;

export interface SiteSnapshot {
  readonly id: string;
  readonly name: string;
  readonly region: string | null;
  readonly subregion: string | null;
  readonly address: string | null;
}

export interface ContractTermView {
  readonly termId: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly status: string;
  readonly customerName: string | null;
  readonly contact: string | null;
  readonly sites: readonly SiteSnapshot[] | null;
  readonly terminatedAt: string | null;
  readonly terminationReason: string | null;
}

export function lockContractScope(tx: DbClient, contractId: string): Promise<void> {
  return acquireTransactionLock(tx, `contract:site-scope:${contractId}`);
}

export async function readTerms(
  client: DbClient,
  contractId: string,
  canViewContact: boolean,
): Promise<ContractTermView[]> {
  const terms = await client.contractTerm.findMany({
    where: { contractId },
    orderBy: [{ startAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
  });
  return terms.map((term) => ({
    termId: term.id,
    startAt: term.startAt.toISOString(),
    endAt: term.endAt.toISOString(),
    status: term.status,
    customerName: term.customerName,
    contact: canViewContact ? term.contact : null,
    sites: term.sitesSnapshot as SiteSnapshot[] | null,
    terminatedAt: term.terminatedAt?.toISOString() ?? null,
    terminationReason: term.terminationReason,
  }));
}

export async function requireOwnedSite(client: DbClient, contractId: string, siteId: string | undefined) {
  if (!siteId) throw contractValidationFailed('siteId is required for a site-scoped contract');
  const site = await client.site.findFirst({
    where: { id: siteId, contractId, deletedAt: null, status: 'ACTIVE' },
  });
  if (!site) throw contractConflict('An active site belonging to this contract is required');
  return site;
}

export async function snapshotSigningScope(
  tx: DbClient,
  contract: { id: string; customerId: string; contact: string | null },
) {
  await tx.$queryRaw`SELECT id FROM sites WHERE contract_id = ${contract.id} ORDER BY id FOR UPDATE`;
  const sites = await tx.site.findMany({
    where: { contractId: contract.id, deletedAt: null, status: 'ACTIVE' },
    select: { id: true, name: true, region: true, subregion: true, address: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  if (sites.length === 0) throw contractConflict('Create an active site under this contract before signing');
  const customer = await tx.customer.findFirst({
    where: { id: contract.customerId, deletedAt: null },
    select: { name: true },
  });
  if (!customer) throw contractConflict('The contract customer must exist before signing');
  return { customerName: customer.name, contact: contract.contact, sitesSnapshot: sites };
}

export async function termForBinding(
  client: DbClient,
  contractId: string,
  now: Date,
  input: { termId?: string | undefined; validFrom?: Date | undefined; validTo?: Date | undefined },
) {
  const term = await client.contractTerm.findFirst({
    where: {
      contractId,
      ...(input.termId ? { id: input.termId } : {}),
      status: { in: ['DRAFT', 'SIGNED'] },
      endAt: { gt: now },
    },
    orderBy: { startAt: 'desc' },
  });
  if (!term) throw contractConflict('An open contract term is required');
  const validFrom = input.validFrom ?? (now > term.startAt ? now : term.startAt);
  if (validFrom < now) throw contractConflict('A new device association cannot start in the past');
  const validTo = input.validTo ?? term.endAt;
  assertAssociationWindow(term, validFrom, validTo);
  return { term, validFrom, validTo };
}

export async function listTermContinuations(
  client: DbClient,
  master: { id: string; customerId: string; status: string },
  requestedIds?: readonly string[],
) {
  const resign = master.status === 'TERMINATED';
  const latest = !resign
    ? await client.contractTerm.findFirst({
        where: { contractId: master.id, status: 'SIGNED' },
        orderBy: [{ endAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      })
    : null;
  if ((!resign && !latest) || requestedIds?.length === 0) return [];
  const links = await client.contractDevice.findMany({
    where: {
      contractId: master.id,
      ...(requestedIds ? { deviceId: { in: [...requestedIds] } } : {}),
      ...(latest ? { termId: latest.id, status: 'ACTIVE' } : { term: { status: 'TERMINATED' } }),
    },
    select: { deviceId: true, siteId: true, status: true, endedAt: true, term: { select: { terminatedAt: true } } },
  });
  const priorByDevice = new Map<string, Set<string>>();
  for (const link of links) {
    if (!link.siteId || (resign && (!link.endedAt || link.endedAt.getTime() !== link.term?.terminatedAt?.getTime())))
      continue;
    const previousSites = priorByDevice.get(link.deviceId) ?? new Set<string>();
    previousSites.add(link.siteId);
    priorByDevice.set(link.deviceId, previousSites);
  }
  if (priorByDevice.size === 0) return [];
  const devices = await client.device.findMany({
    where: {
      id: { in: [...priorByDevice.keys()] },
      customerId: master.customerId,
      lifecycleStatus: { in: [...CONTRACT_SITE_DEVICE_LIFECYCLES] },
      site: { contractId: master.id, deletedAt: null, status: 'ACTIVE' },
    },
    select: {
      id: true,
      siteId: true,
      serialNumber: true,
      alias: true,
      model: true,
      lifecycleStatus: true,
      site: { select: { name: true, region: true, subregion: true } },
    },
    orderBy: [{ serialNumber: 'asc' }, { id: 'asc' }],
  });
  return devices.filter((device) => device.siteId && priorByDevice.get(device.id)?.has(device.siteId));
}

export async function signNextTerm(
  tx: DbClient,
  current: { id: string; customerId: string; contact: string | null; status: string; endAt: Date },
  now: Date,
  input: {
    newStartAt?: Date | undefined;
    newEndAt: Date;
    resign?: boolean | undefined;
    deviceIds?: readonly string[] | undefined;
  },
) {
  const resign = current.status === 'TERMINATED';
  if (current.status === 'DRAFT' || resign !== (input.resign === true)) {
    throw contractConflict('The contract is not eligible for the requested signing action');
  }
  if ((resign || current.endAt <= now) && input.newStartAt === undefined) {
    throw contractValidationFailed('Confirm the new term start date');
  }
  const earliest = resign || current.endAt <= now ? now : current.endAt;
  const startAt = input.newStartAt ?? earliest;
  if (startAt < earliest)
    throw contractConflict('The new term must start after the previous effective term and the signing time');
  assertContractWindow(startAt, input.newEndAt);
  const deviceIds = [...new Set(input.deviceIds ?? [])].sort();
  for (const id of deviceIds) {
    await tx.$queryRaw`SELECT id FROM devices WHERE id = ${id} FOR UPDATE`;
  }
  const snapshots = await snapshotSigningScope(tx, current);
  const continuations = await listTermContinuations(tx, current, deviceIds);
  if (continuations.length !== deviceIds.length) {
    throw contractConflict('One or more devices no longer have an eligible association at their previous site');
  }
  const term = await tx.contractTerm.create({
    data: { contractId: current.id, startAt, endAt: input.newEndAt, status: 'SIGNED', ...snapshots },
  });
  for (const { id, siteId } of continuations) {
    const overlap = await tx.contractDevice.findFirst({
      where: {
        deviceId: id,
        status: 'ACTIVE',
        validFrom: { lt: term.endAt },
        OR: [{ validTo: null }, { validTo: { gt: startAt } }],
      },
    });
    if (overlap) throw contractConflict('One or more devices already have a lease in the new term');
    await tx.contractDevice.create({
      data: {
        contractId: current.id,
        deviceId: id,
        customerId: current.customerId,
        siteId,
        termId: term.id,
        validFrom: startAt,
        validTo: term.endAt,
      },
    });
  }
  return term;
}

export async function closeContractTerms(tx: DbClient, contractId: string, at: Date, reason: string): Promise<void> {
  await tx.contractTerm.updateMany({
    where: { contractId, OR: [{ status: 'DRAFT' }, { status: 'SIGNED', endAt: { gt: at } }] },
    data: { status: 'TERMINATED', terminatedAt: at, terminationReason: reason },
  });
  const links = await tx.contractDevice.findMany({
    where: { contractId, status: 'ACTIVE', OR: [{ validTo: null }, { validTo: { gt: at } }] },
    orderBy: { id: 'asc' },
  });
  for (const link of links) {
    await tx.contractDevice.update({
      where: { id: link.id },
      data: { status: 'ENDED', endedAt: at, validTo: link.validFrom > at ? link.validFrom : at },
    });
  }
}
