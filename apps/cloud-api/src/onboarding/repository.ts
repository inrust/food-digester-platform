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

/** 查询占用序列号的当前申请。 */
export function findOnboardingRequestBySerial(
  client: DbClient,
  serialNumber: string,
): Promise<OnboardingRequestRecord | null> {
  return requests(client).findFirst({
    where: {
      serialNumber,
      OR: [{ status: { not: 'RESET' } }, { resetPublicKeyFingerprint: { not: null } }],
    },
  });
}

export function submitOnboardingRequest(
  client: DbClient,
  data: Prisma.OnboardingRequestCreateInput,
): Promise<{ id: string }> {
  return withTransaction(client, async (tx) => {
    // 锁住旧申请，避免另一笔重提或状态轮询在清理期间写入关联记录。
    const [previous] = await tx.$queryRaw<
      { id: string; status: string; revocationCompletedAt: Date | null; resetPublicKeyFingerprint: string | null }[]
    >`
      SELECT id, status, revocation_completed_at AS "revocationCompletedAt",
        reset_public_key_fingerprint AS "resetPublicKeyFingerprint"
      FROM onboarding_requests
      WHERE serial_number = ${data.serialNumber}
        AND (status <> 'RESET' OR reset_public_key_fingerprint IS NOT NULL)
      FOR UPDATE
    `;
    if (!previous) return tx.onboardingRequest.create({ data, select: { id: true } });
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
      await tx.onboardingProofNonce.deleteMany({ where: { requestId: previous.id } });
      await tx.onboardingProvisioningJob.deleteMany({ where: { requestId: previous.id } });
      await tx.onboardingRequest.delete({ where: { id: previous.id } });
    }
    const created = await tx.onboardingRequest.create({ data, select: { id: true } });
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
