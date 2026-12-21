/**
 * BE-ONB-01 Onboarding Request Repository。
 *
 * - 同序列号仅一条当前记录。已完成重提的重置记录保留为历史。
 * - 已重置的申请只接受核验过的公钥。超时后的撤证重提使用原流程。
 */
import type { DbClient, Prisma } from '@fdp/database';
import { recordAudit, withTransaction } from '@fdp/database';
import { alreadySubmitted, OnboardingApiError } from './errors.js';

export interface OnboardingRequestRecord {
  readonly id: string;
  readonly deviceId: string | null;
  readonly supersededAt: Date | null;
  readonly csrPem: string;
  readonly publicKeyFingerprint: string;
  readonly serialNumber: string;
  readonly submittedBy: string;
  readonly model: string;
  readonly hardwareVersion: string;
  readonly manufacturer: string;
  readonly manufactureDate: Date;
  readonly status: string;
  readonly rejectReason: string | null;
  readonly onboardingDeadlineAt: Date | null;
  readonly timedOutAt: Date | null;
  readonly revocationCompletedAt: Date | null;
  readonly createdAt: Date;
}

interface OnboardingRequestDelegate {
  findFirst(args: { where: Record<string, unknown> }): Promise<OnboardingRequestRecord | null>;
}

function requests(client: DbClient): OnboardingRequestDelegate {
  return (client as unknown as Record<string, unknown>).onboardingRequest as OnboardingRequestDelegate;
}

/** Prisma 唯一约束冲突（P2002）。 */
export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

/** All writes that reserve or release an onboarding serial use the same transaction lock. */
export async function lockOnboardingSerial(tx: DbClient, serial: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${serial}, 882746))`;
}

export const currentOnboardingSlot = {
  supersededAt: null,
  OR: [{ status: { not: 'RESET' } }, { resetPublicKeyFingerprint: { not: null } }],
} satisfies Prisma.OnboardingRequestWhereInput;

/** 查询占用序列号的当前申请。 */
export function findOnboardingRequestBySerial(
  client: DbClient,
  serialNumber: string,
): Promise<OnboardingRequestRecord | null> {
  return requests(client).findFirst({
    where: {
      serialNumber,
      ...currentOnboardingSlot,
    },
  });
}

export function submitOnboardingRequest(
  client: DbClient,
  data: Prisma.OnboardingRequestCreateInput,
): Promise<{ id: string }> {
  return withTransaction(client, async (tx) => {
    await lockOnboardingSerial(tx, data.serialNumber);
    const previous = await tx.onboardingRequest.findFirst({
      where: { serialNumber: data.serialNumber, ...currentOnboardingSlot },
    });
    if (!previous) {
      const release = await tx.boardReuseRelease.findFirst({
        where: { serialNumber: data.serialNumber, claimedAt: null },
      });
      if (release) {
        // Preserve pre-authorized keys on legacy releases. New releases only reserve the serial.
        const fingerprint = data.publicKeyFingerprint;
        if (release.publicKeyFingerprint !== null && release.publicKeyFingerprint !== fingerprint) {
          throw new OnboardingApiError('CONFLICT', 'Use the CSR public key verified by the administrator');
        }
        // Check the submitted key before consuming the release, including legacy devices without a key binding.
        const [owner, oldCertificate, oldRequest] = await Promise.all([
          tx.devicePublicKey.findUnique({ where: { fingerprint }, select: { deviceId: true } }),
          tx.deviceCertificate.findFirst({
            where: { deviceId: release.sourceDeviceId, publicKeyFingerprint: fingerprint },
            select: { id: true },
          }),
          tx.onboardingRequest.findFirst({
            where: { deviceId: release.sourceDeviceId, publicKeyFingerprint: fingerprint },
            select: { id: true },
          }),
        ]);
        if (owner || oldCertificate || oldRequest) {
          throw new OnboardingApiError('CONFLICT', 'Use a fresh CSR public key for the new device');
        }
        const created = await tx.onboardingRequest.create({
          data: { ...data, boardReuseRelease: { connect: { sourceDeviceId: release.sourceDeviceId } } },
          select: { id: true },
        });
        await tx.boardReuseRelease.update({
          where: { sourceDeviceId: release.sourceDeviceId },
          data: { claimedAt: new Date() },
        });
        await recordAudit(tx, {
          objectType: 'onboarding_request',
          objectId: created.id,
          action: 'onboarding.board_reuse.submit',
          result: 'SUCCESS',
          afterValue: { sourceDeviceId: release.sourceDeviceId },
        });
        return created;
      }
      const inventory = await tx.device.findFirst({
        where: { serialNumber: data.serialNumber },
        orderBy: [{ boardReleasedAt: { sort: 'asc', nulls: 'first' } }],
        select: { lifecycleStatus: true },
      });
      if (inventory && inventory.lifecycleStatus !== 'PendingOnboarding') throw alreadySubmitted();
      return tx.onboardingRequest.create({ data, select: { id: true } });
    }
    if (previous.status === 'RESET') {
      if (previous.resetPublicKeyFingerprint !== data.publicKeyFingerprint) {
        throw new OnboardingApiError('CONFLICT', 'Use the CSR public key verified by the administrator');
      }
      await tx.onboardingRequest.update({
        where: { id: previous.id },
        data: { resetPublicKeyFingerprint: null, version: { increment: 1 } },
      });
    } else {
      // 撤证重试依赖旧申请，等云端确认撤证后再替换。
      if (previous.status !== 'TIMED_OUT') throw alreadySubmitted();
      if (!previous.revocationCompletedAt) {
        throw new OnboardingApiError('CONFLICT', 'Certificate revocation is pending; try again later');
      }
      await tx.onboardingRequest.update({
        where: { id: previous.id },
        data: { supersededAt: new Date(), version: { increment: 1 } },
      });
    }
    const created = await tx.onboardingRequest.create({
      data: {
        ...data,
        ...(previous.boardReuseReleaseId
          ? { boardReuseRelease: { connect: { sourceDeviceId: previous.boardReuseReleaseId } } }
          : {}),
      },
      select: { id: true },
    });
    await recordAudit(tx, {
      objectType: 'onboarding_request',
      objectId: previous.id,
      action: 'onboarding.request.resubmit',
      result: 'SUCCESS',
      afterValue: { requestId: created.id },
    });
    return created;
  });
}
