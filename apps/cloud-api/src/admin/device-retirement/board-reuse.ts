import { AuthError, type ActorContext } from '@fdp/auth';
import { audited, type DbClient } from '@fdp/database';
import { currentOnboardingSlot, lockOnboardingSerial } from '../../onboarding/repository.js';
import { retirementConflict, retirementNotFound, retirementValidationFailed } from './errors.js';

function checkRole(actor: ActorContext): void {
  if (!actor.roles.includes('PlatformSuperAdmin')) throw new AuthError('FORBIDDEN');
}

async function schemaReady(client: DbClient): Promise<boolean> {
  const [row] = await client.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regclass('devices_serial_number_key') IS NULL
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'board_reuse_releases'
          AND column_name = 'public_key_fingerprint' AND is_nullable = 'YES'
      ) AS ready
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
      device.retirement.iotRevocationCompletedAt !== null &&
      !device.boardReleasedAt &&
      !device.boardReuseRelease &&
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
  if (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)) {
    throw retirementValidationFailed('Board release takes no input. Refresh the page and retry');
  }
  await audited<{ serialNumber: string; requestId: string | null } | null>(
    client,
    {
      objectType: 'device',
      objectId: deviceId,
      action: 'device.retire.board_reuse_release',
      actorId: actor.actorId,
      actorRole: 'PlatformSuperAdmin',
      auditSuccessWhen: (result) => result !== null,
      afterValue: (result: unknown) => result,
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
      // A retry only reads the existing release, even after an application has claimed it.
      if (boardReuseRelease) return null;
      if (!(await schemaReady(tx))) throw retirementConflict('Board reuse release is disabled');
      if (
        device.lifecycleStatus !== 'Retired' ||
        device.boardReleasedAt ||
        retirement?.status !== 'CONFIRMED' ||
        retirement.iotRevocationStatus !== 'COMPLETED' ||
        !retirement.iotRevocationCompletedAt
      ) {
        throw retirementConflict('Retirement and cloud certificate deactivation must be complete');
      }
      const [current, liveCertificate, unresolvedJob] = await Promise.all([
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
      ]);
      if (liveCertificate || unresolvedJob) throw retirementConflict('Old certificate work has not completed');
      if (current && (current.deviceId !== deviceId || current.status !== 'APPROVED')) {
        throw retirementConflict('The current onboarding request does not belong to the retired device');
      }
      await tx.boardReuseRelease.create({
        data: { sourceDeviceId: deviceId, serialNumber, releasedBy: actor.actorId, releasedAt: at },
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
