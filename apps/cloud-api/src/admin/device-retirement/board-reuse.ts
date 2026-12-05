import { AuthError, type ActorContext } from '@fdp/auth';
import { audited, type DbClient } from '@fdp/database';
import { currentOnboardingSlot, lockOnboardingSerial } from '../../onboarding/repository.js';
import { retirementConflict, retirementNotFound, retirementValidationFailed } from './errors.js';

function checkRole(actor: ActorContext): void {
  if (!actor.roles.includes('PlatformSuperAdmin')) throw new AuthError('FORBIDDEN');
}

function parseRelease(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw retirementValidationFailed('Provide the verified production record, CSR fingerprint and reason');
  }
  const input = body as Record<string, unknown>;
  const productionRecord = typeof input.productionRecord === 'string' ? input.productionRecord.trim() : '';
  const publicKeyFingerprint =
    typeof input.publicKeyFingerprint === 'string' ? input.publicKeyFingerprint.trim().toLowerCase() : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (
    !productionRecord ||
    productionRecord.length > 200 ||
    !reason ||
    reason.length > 500 ||
    !/^[0-9a-f]{64}$/.test(publicKeyFingerprint) ||
    Object.keys(input).some((field) => !['productionRecord', 'publicKeyFingerprint', 'reason'].includes(field))
  ) {
    throw retirementValidationFailed('Provide the verified production record, SHA-256 CSR fingerprint and reason');
  }
  return { productionRecord, publicKeyFingerprint, reason };
}

async function schemaReady(client: DbClient): Promise<boolean> {
  const [row] = await client.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regclass('devices_serial_number_key') IS NULL AS ready
  `;
  return row?.ready === true && process.env.BOARD_REUSE_DISABLED !== 'true';
}

export async function getBoardReuse(client: DbClient, actor: ActorContext, deviceId: string) {
  checkRole(actor);
  const device = await client.device.findUnique({
    where: { id: deviceId },
    include: {
      retirement: true,
      boardReuseRelease: {
        include: { requests: { select: { id: true, deviceId: true, status: true }, orderBy: { createdAt: 'asc' } } },
      },
    },
  });
  if (!device) throw retirementNotFound();
  return {
    serialNumber: device.serialNumber,
    revocationStatus: device.retirement?.iotRevocationStatus ?? null,
    eligible:
      device.lifecycleStatus === 'Retired' &&
      device.retirement?.status === 'CONFIRMED' &&
      device.retirement.iotRevocationStatus === 'COMPLETED' &&
      (!device.boardReleasedAt || device.boardReuseRelease?.claimedAt === null) &&
      (await schemaReady(client)),
    release: device.boardReuseRelease
      ? {
          ...device.boardReuseRelease,
          releasedAt: device.boardReuseRelease.releasedAt.toISOString(),
          claimedAt: device.boardReuseRelease.claimedAt?.toISOString() ?? null,
        }
      : null,
  };
}

export async function releaseBoard(client: DbClient, actor: ActorContext, deviceId: string, body: unknown, at: Date) {
  checkRole(actor);
  const input = parseRelease(body);
  await audited(
    client,
    {
      objectType: 'device',
      objectId: deviceId,
      action: 'device.retire.board_reuse_release',
      actorId: actor.actorId,
      actorRole: 'PlatformSuperAdmin',
      reason: input.reason,
      afterValue: (result: { serialNumber: string; requestId: string | null }) => ({ ...result, ...input }),
    },
    async (tx) => {
      const initial = await tx.device.findUnique({ where: { id: deviceId }, select: { serialNumber: true } });
      if (!initial) throw retirementNotFound();
      await lockOnboardingSerial(tx, initial.serialNumber);
      const device = await tx.device.findUnique({
        where: { id: deviceId },
        include: { retirement: true, boardReuseRelease: true },
      });
      if (!device) throw retirementNotFound();
      const { serialNumber, retirement, boardReuseRelease } = device;
      if (
        boardReuseRelease &&
        boardReuseRelease.productionRecord === input.productionRecord &&
        boardReuseRelease.publicKeyFingerprint === input.publicKeyFingerprint &&
        boardReuseRelease.reason === input.reason
      ) {
        return { serialNumber, requestId: null };
      }
      if (!(await schemaReady(tx))) throw retirementConflict('Board reuse release is disabled');
      if (
        device.lifecycleStatus !== 'Retired' ||
        (device.boardReleasedAt && (!boardReuseRelease || boardReuseRelease.claimedAt)) ||
        retirement?.status !== 'CONFIRMED' ||
        retirement.iotRevocationStatus !== 'COMPLETED' ||
        !retirement.iotRevocationCompletedAt
      ) {
        throw retirementConflict('Retirement and cloud certificate deactivation must be complete');
      }
      const [current, liveCertificate, unresolvedJob, keyOwner, oldKeyUse] = await Promise.all([
        tx.onboardingRequest.findFirst({ where: { serialNumber, ...currentOnboardingSlot } }),
        tx.deviceCertificate.findFirst({
          where: { deviceId, OR: [{ status: { in: ['ACTIVE', 'PENDING_CLAIM'] } }, { iotDeactivationPending: true }] },
          select: { id: true },
        }),
        tx.onboardingProvisioningJob.findFirst({
          where: {
            request: { deviceId },
            OR: [
              { status: { in: ['PENDING', 'PROCESSING', 'RETRY'] } },
              { status: 'FAILED', issuedCertificateId: { not: null } },
            ],
          },
          select: { id: true },
        }),
        tx.devicePublicKey.findUnique({ where: { fingerprint: input.publicKeyFingerprint } }),
        tx.deviceCertificate.findFirst({
          where: { deviceId, publicKeyFingerprint: input.publicKeyFingerprint },
          select: { id: true },
        }),
      ]);
      if (liveCertificate || unresolvedJob) throw retirementConflict('Old certificate work has not completed');
      if (keyOwner || oldKeyUse || current?.publicKeyFingerprint === input.publicKeyFingerprint) {
        throw retirementConflict('Verify a fresh CSR public key for the new device');
      }
      if (current && (current.deviceId !== deviceId || current.status !== 'APPROVED')) {
        throw retirementConflict('The current onboarding request does not belong to the retired device');
      }
      if (boardReuseRelease) {
        await tx.boardReuseRelease.update({
          where: { sourceDeviceId: deviceId },
          data: { ...input, releasedBy: actor.actorId, releasedAt: at },
        });
        return { serialNumber, requestId: null };
      }
      await tx.boardReuseRelease.create({
        data: { ...input, sourceDeviceId: deviceId, serialNumber, releasedBy: actor.actorId, releasedAt: at },
      });
      await tx.device.update({ where: { id: deviceId }, data: { boardReleasedAt: at } });
      if (current) {
        await tx.onboardingRequest.update({
          where: { id: current.id },
          data: { supersededAt: at, version: { increment: 1 } },
        });
      }
      return { serialNumber, requestId: current?.id ?? null };
    },
  );
  return getBoardReuse(client, actor, deviceId);
}
