/**
 * BE-ONB-02 管理员 Onboarding 审批 Service（业务核心，框架无关）。
 *
 * 审批链：
 * 1. reject 强制填写原因（VALIDATION_FAILED 400，前置校验不进事务）；
 * 2. 事务内（DOM-03 audited：业务写入 + SUCCESS 审计同 commit，失败独立记 FAILURE）：
 *    申请存在 → 条件更新 (status='PENDING', version=If-Match) 防重复/并发审批 →
 *    批准时按申请创建设备台账（兼容已有待接入台账）→
 *    DOM-01 生命周期迁移（OnboardingApproved/Rejected）+ 状态历史落库；
 * 3. approve 在同一事务写入持久化 Provisioning Job；独立 Worker 认领并重试 AWS 副作用，
 *    审批链绝不直接调用 AWS，也绝不向管理员返回私钥。
 *
 * 审计内容：前后状态（申请 status/version + 设备 lifecycleStatus）；DOM-03 脱敏器
 * 自动遮蔽 token 类字段，审计不含 Token。
 */
import type { DbClient } from '@fdp/database';
import { randomUUID } from 'node:crypto';
import { audited } from '@fdp/database';
import { defaultConfigurationPayload, transitionLifecycle } from '@fdp/domain';
import { claimDevicePublicKey, type ActorContext } from '@fdp/auth';
import { lockOnboardingSerial } from '../../onboarding/repository.js';
import { deviceConflict, requestNotFound, validationFailed, versionConflict } from './errors.js';
import { findOnboardingRequestById, reviewOnboardingRequestWithVersion } from './repository.js';
import type { AdminOnboardingRequestRecord } from './repository.js';

export interface ReviewInput {
  readonly requestId: string;
  readonly decision: 'approve' | 'reject';
  /** If-Match 版本（Handler 解析 Header 后传入）。 */
  readonly ifMatchVersion: number;
  readonly reason?: string | undefined;
}

export interface ReviewDeps {
  readonly now?: () => Date;
}

interface DeviceRow {
  readonly id: string;
  readonly serialNumber: string;
  readonly model: string;
  readonly hardwareVersion: string;
  readonly manufacturer: string;
  readonly manufactureDate: Date;
  readonly lifecycleStatus: string;
  readonly onboardingConfiguration?: unknown;
}

interface DeviceDelegate {
  findFirst(args: { where: Record<string, unknown> }): Promise<DeviceRow | null>;
  create(args: { data: Record<string, unknown> }): Promise<DeviceRow>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

interface StateHistoryDelegate {
  create(args: { data: Record<string, unknown> }): Promise<unknown>;
}

interface ProvisioningJobDelegate {
  create(args: { data: Record<string, unknown> }): Promise<unknown>;
}

function devices(client: DbClient): DeviceDelegate {
  return (client as unknown as Record<string, unknown>).device as DeviceDelegate;
}

function stateHistory(client: DbClient): StateHistoryDelegate {
  return (client as unknown as Record<string, unknown>).deviceStateHistory as StateHistoryDelegate;
}

function provisioningJobs(client: DbClient): ProvisioningJobDelegate {
  return (client as unknown as Record<string, unknown>).onboardingProvisioningJob as ProvisioningJobDelegate;
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** 审批校验设备资料：库存存在且型号/硬件版本/厂商/生产日期与申请一致；设备须处于 PendingOnboarding。 */
function assertDeviceReviewable(device: DeviceRow | null, request: AdminOnboardingRequestRecord): DeviceRow {
  if (!device) throw deviceConflict('The device inventory record does not exist');
  const matched =
    device.model === request.model &&
    device.hardwareVersion === request.hardwareVersion &&
    device.manufacturer === request.manufacturer &&
    isoDate(device.manufactureDate) === isoDate(request.manufactureDate);
  if (!matched) throw deviceConflict('The device inventory data does not match the onboarding request');
  if (device.lifecycleStatus !== 'PendingOnboarding') {
    throw deviceConflict('The device is not in a state that allows onboarding review');
  }
  return device;
}

export async function reviewOnboardingRequest(
  rootClient: DbClient,
  actor: ActorContext,
  input: ReviewInput,
  deps: ReviewDeps = {},
): Promise<AdminOnboardingRequestRecord> {
  const now = deps.now?.() ?? new Date();
  const reason = input.reason?.trim() || null;
  if (input.decision === 'reject' && !reason) {
    throw validationFailed('The reason is required when rejecting an onboarding request');
  }
  const toStatus = input.decision === 'approve' ? ('APPROVED' as const) : ('REJECTED' as const);
  const action = `onboarding.request.${input.decision}`;

  const reviewed = await audited<AdminOnboardingRequestRecord>(
    rootClient,
    {
      objectType: 'onboarding_request',
      objectId: input.requestId,
      action,
      reason,
      actorId: actor.actorId,
      actorRole: 'PlatformSuperAdmin',
      beforeValue: { status: 'PENDING', version: input.ifMatchVersion },
      afterValue: (result: unknown) => {
        const record = result as AdminOnboardingRequestRecord;
        return { status: record.status, version: record.version, rejectReason: record.rejectReason };
      },
    },
    async (tx) => {
      const request = await findOnboardingRequestById(tx, input.requestId);
      if (!request) throw requestNotFound();
      await lockOnboardingSerial(tx, request.serialNumber);

      // 条件更新：并发/重复审批最多一个成功
      const updated = await reviewOnboardingRequestWithVersion(tx, input.requestId, input.ifMatchVersion, {
        status: toStatus,
        rejectReason: input.decision === 'reject' ? reason : null,
        reviewedBy: actor.actorId,
        reviewedAt: now,
      });

      let device = await devices(tx).findFirst({
        where: { serialNumber: request.serialNumber, boardReleasedAt: null },
      });
      if (request.boardReuseReleaseId) {
        const release = await tx.boardReuseRelease.findUnique({
          where: { sourceDeviceId: request.boardReuseReleaseId },
        });
        if (
          !release?.claimedAt ||
          release.serialNumber !== request.serialNumber ||
          device?.id === release.sourceDeviceId
        ) {
          throw deviceConflict('The request is missing a valid board reuse release');
        }
      }
      if (
        request.boardReuseReleaseId &&
        device &&
        !(await tx.onboardingRequest.findFirst({
          where: {
            boardReuseReleaseId: request.boardReuseReleaseId,
            deviceId: device.id,
            status: 'TIMED_OUT',
            supersededAt: { not: null },
          },
          select: { id: true },
        }))
      ) {
        throw deviceConflict('A different device already occupies the board');
      }
      if (!device && input.decision === 'reject') return updated;
      if (!device) {
        device = await devices(tx).create({
          data: {
            id: randomUUID(),
            serialNumber: request.serialNumber,
            model: request.model,
            hardwareVersion: request.hardwareVersion,
            manufacturer: request.manufacturer,
            manufactureDate: request.manufactureDate,
            lifecycleStatus: 'PendingOnboarding',
          },
        });
      }
      device = assertDeviceReviewable(device, request);
      if (input.decision === 'approve') {
        if (
          !request.publicKeyFingerprint ||
          !(await claimDevicePublicKey(tx, device.id, request.publicKeyFingerprint))
        ) {
          throw deviceConflict('CSR key is bound to another device or is missing');
        }
      }
      // 台账、公钥归属、状态历史和 Job 与审批状态在同一事务提交。
      const effects = transitionLifecycle(
        { id: device.id, lifecycleStatus: device.lifecycleStatus as 'PendingOnboarding', operationalStatus: null },
        input.decision === 'approve' ? 'OnboardingApproved' : 'Rejected',
        { actorType: 'ADMIN', actorId: actor.actorId, actorRole: 'PlatformSuperAdmin' },
        input.decision === 'approve' ? { deviceValidated: true } : { reason: reason ?? '' },
      );

      await devices(tx).updateMany({
        where: { id: device.id },
        data: {
          lifecycleStatus: input.decision === 'approve' ? 'OnboardingApproved' : 'Rejected',
          ...(input.decision === 'approve' && device.onboardingConfiguration == null
            ? { onboardingConfiguration: defaultConfigurationPayload() }
            : {}),
        },
      });
      for (const entry of effects.stateHistory) {
        await stateHistory(tx).create({
          data: {
            deviceId: entry.deviceId,
            axis: entry.axis,
            fromStatus: entry.fromStatus,
            toStatus: entry.toStatus,
            actorType: entry.actorType,
            actorId: entry.actorId,
            reason: entry.reason,
          },
        });
      }
      if (input.decision === 'approve') {
        await tx.onboardingRequest.update({ where: { id: updated.id }, data: { deviceId: device.id } });
        await provisioningJobs(tx).create({
          data: {
            requestId: updated.id,
            status: 'PENDING',
            attempts: 0,
            nextAttemptAt: now,
          },
        });
        return { ...updated, deviceId: device.id };
      }
      return updated;
    },
  );
  return reviewed;
}

export interface ResetInput {
  readonly requestId: string;
  readonly ifMatchVersion: number;
  readonly reason: string;
  readonly newPublicKeyFingerprint: string;
}

export async function resetOnboardingRequest(
  client: DbClient,
  actor: ActorContext,
  input: ResetInput,
): Promise<AdminOnboardingRequestRecord> {
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 500) {
    throw validationFailed('Provide a reset reason of 1 to 500 characters');
  }
  const fingerprint = input.newPublicKeyFingerprint.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) {
    throw validationFailed('Provide the 64-character SHA-256 fingerprint of the new CSR public key');
  }

  const result = await audited(
    client,
    {
      objectType: 'onboarding_request',
      objectId: input.requestId,
      action: 'onboarding.request.reset',
      actorId: actor.actorId,
      actorRole: 'PlatformSuperAdmin',
      reason,
      beforeValue: { version: input.ifMatchVersion },
      afterValue: ({ request, previousStatus }: { request: AdminOnboardingRequestRecord; previousStatus: string }) => ({
        serialNumber: request.serialNumber,
        previousStatus,
        oldPublicKeyFingerprint: request.publicKeyFingerprint,
        newPublicKeyFingerprint: fingerprint,
        status: request.status,
        version: request.version,
      }),
    },
    async (tx) => {
      const request = await findOnboardingRequestById(tx, input.requestId);
      if (!request) throw requestNotFound();
      await lockOnboardingSerial(tx, request.serialNumber);
      if (request.supersededAt) throw deviceConflict('The request has already been superseded');
      if (request.version !== input.ifMatchVersion) throw versionConflict();
      const awaitingSubmission = request.status === 'RESET' && Boolean(request.resetPublicKeyFingerprint);
      if (request.status !== 'PENDING' && request.status !== 'REJECTED' && !awaitingSubmission) {
        throw deviceConflict('The onboarding request is not eligible for reset');
      }
      if (request.publicKeyFingerprint === fingerprint) {
        throw validationFailed('The verified fingerprint must differ from the original CSR public key');
      }

      // Keep the same request-to-device lock order as approval.
      const { count } = await tx.onboardingRequest.updateMany({
        where: {
          id: request.id,
          status: request.status,
          version: input.ifMatchVersion,
          ...(awaitingSubmission ? { resetPublicKeyFingerprint: { not: null } } : {}),
          provisioningJob: { is: null },
          onboardingDeadlineAt: null,
        },
        data: { status: 'RESET', resetPublicKeyFingerprint: fingerprint, version: { increment: 1 } },
      });
      if (count === 0) {
        const current = await findOnboardingRequestById(tx, request.id);
        if (!current) throw requestNotFound();
        if (current.version !== input.ifMatchVersion) throw versionConflict();
        throw deviceConflict('The request has started certificate provisioning or is no longer awaiting reapplication');
      }

      const [device] = await tx.$queryRaw<{ id: string; lifecycleStatus: string }[]>`
        SELECT id, lifecycle_status AS "lifecycleStatus"
        FROM devices WHERE serial_number = ${request.serialNumber} AND board_released_at IS NULL
        FOR UPDATE
      `;
      if (device && device.lifecycleStatus !== 'PendingOnboarding') {
        throw deviceConflict('The device is no longer pending onboarding');
      }
      if (
        device &&
        (await tx.deviceCertificate.findFirst({
          where: {
            deviceId: device.id,
            OR: [{ status: { in: ['PENDING_CLAIM', 'ACTIVE'] } }, { iotDeactivationPending: true }],
          },
          select: { id: true },
        }))
      ) {
        throw deviceConflict('The device has a live certificate or has not completed revocation');
      }
      const keyOwner = await tx.devicePublicKey.findUnique({ where: { fingerprint }, select: { deviceId: true } });
      if (keyOwner && keyOwner.deviceId !== device?.id) {
        throw deviceConflict('The verified CSR public key already belongs to another device');
      }

      const updated = await findOnboardingRequestById(tx, request.id);
      if (!updated) throw requestNotFound();
      return { request: updated, previousStatus: request.status };
    },
  );
  return result.request;
}
