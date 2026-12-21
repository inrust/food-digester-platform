/**
 * BE-ONB-04 首个 Heartbeat 完成 Onboarding（领域集成 Handler）。
 *
 * 由 BE-IOT-04 Heartbeat Handler 在消息认证（AUTH-03）与最新状态更新后调用本扩展点。
 *
 * 规则（技术对接要求）：
 * - 证书必须与 Device 匹配：device_certificates 中 fingerprint + deviceId 对应且未撤销；
 *   不匹配 → FORBIDDEN（不迁移，记 FAILURE 审计）；
 * - 仅 OnboardingApproved 可迁移；其他状态（含 PendingOnboarding/Active 等）→ DEVICE_STATE_NOT_ALLOWED；
 * - 原子性：设备迁移 + 状态历史 + 证书置 ACTIVE + 证书包销毁 + 上线时间记录在同一事务；
 * - 幂等：重复 Heartbeat（设备已 Onboarded）→ transitioned=false，无重复写入；
 *   并发首个 Heartbeat 由条件更新 (id, lifecycleStatus='OnboardingApproved') 兜底，仅一个生效。
 *
 * 功能边界：不自动分配 Customer/Site，不自动发 License。
 */
import type { DbClient } from '@fdp/database';
import { recordAudit, withTransaction } from '@fdp/database';
import { DeviceStateError, transitionLifecycle } from '@fdp/domain';
import type { SecurePackageService } from '@fdp/auth';
import { ONBOARDING_TIMEOUT_POLICY } from '@fdp/contracts/lifecycle/onboarding-timeout-policy.js';

export interface FirstHeartbeatInput {
  /** 来自已认证消息上下文的设备 ID（AUTH-03/BE-IOT-04 注入）。 */
  readonly deviceId: string;
  /** 当前连接使用的证书指纹（SHA-256，AUTH-03 提取）。 */
  readonly certificateFingerprint: string;
  /** Heartbeat 发生时间（缺省为注入时钟）。 */
  readonly occurredAt?: Date;
}

export interface OnboardingCompletionDeps {
  readonly client: DbClient;
  readonly securePackage: SecurePackageService;
  readonly certificateRevoker: { revokeCertificate(certificateId: string): Promise<void> };
  readonly now?: () => Date;
}

export interface OnboardingCompletionResult {
  readonly deviceId: string;
  /** true 表示本次执行了 OnboardingApproved → Onboarded 迁移；false 为幂等重放。 */
  readonly transitioned: boolean;
  /** 本次是否销毁了证书包密文（已领取销毁/无包 → false，幂等）。 */
  readonly packageDestroyed: boolean;
}

interface DeviceRow {
  readonly id: string;
  readonly serialNumber?: string;
  readonly lifecycleStatus: string;
  readonly customerId: string | null;
}

interface CertificateRow {
  readonly id: string;
  readonly deviceId: string;
  readonly status: string;
}

interface OnboardingRequestRow {
  readonly id: string;
  readonly deviceId: string | null;
  readonly status: string;
  readonly onboardingDeadlineAt: Date | null;
  readonly timedOutAt: Date | null;
  readonly revocationCompletedAt: Date | null;
}

interface DeviceDelegate {
  findFirst(args: { where: Record<string, unknown> }): Promise<DeviceRow | null>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

interface CertificateDelegate {
  findFirst(args: { where: Record<string, unknown> }): Promise<CertificateRow | null>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

interface OnboardingRequestDelegate {
  findMany(args: Record<string, unknown>): Promise<OnboardingRequestRow[]>;
  findFirst(args: Record<string, unknown>): Promise<OnboardingRequestRow | null>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

interface StateHistoryDelegate {
  create(args: { data: Record<string, unknown> }): Promise<unknown>;
}

interface LatestStateDelegate {
  upsert(args: {
    where: Record<string, unknown>;
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }): Promise<unknown>;
}

function devices(client: DbClient): DeviceDelegate {
  return (client as unknown as Record<string, unknown>).device as DeviceDelegate;
}

function certificates(client: DbClient): CertificateDelegate {
  return (client as unknown as Record<string, unknown>).deviceCertificate as CertificateDelegate;
}

function onboardingRequests(client: DbClient): OnboardingRequestDelegate {
  return (client as unknown as Record<string, unknown>).onboardingRequest as OnboardingRequestDelegate;
}

/** 并发首个 Heartbeat 败方标记（条件更新未命中）：对外转为幂等重放。 */
class ConcurrentCompletion extends Error {
  override readonly name = 'ConcurrentCompletion';
}

class ConcurrentDeadline extends Error {
  override readonly name = 'ConcurrentDeadline';
}

export async function completeOnboardingOnFirstHeartbeat(
  deps: OnboardingCompletionDeps,
  input: FirstHeartbeatInput,
): Promise<OnboardingCompletionResult> {
  const now = deps.now?.() ?? new Date();
  const occurredAt = input.occurredAt ?? now;
  const cutoffAt = new Date(Math.max(now.getTime(), occurredAt.getTime()));

  // 预检（根客户端）：已完成 Onboarding 的重复 Heartbeat 直接幂等返回，不产生审计噪音
  const preview = await devices(deps.client).findFirst({ where: { id: input.deviceId } });
  if (preview?.lifecycleStatus === 'Onboarded') {
    return { deviceId: preview.id, transitioned: false, packageDestroyed: false };
  }

  type CompletionOutcome =
    | { readonly kind: 'completed'; readonly result: OnboardingCompletionResult }
    | { readonly kind: 'timed_out'; readonly requestId: string; readonly certificateId: string };

  let outcome: CompletionOutcome;
  try {
    outcome = await withTransaction(deps.client, async (tx) => {
      const device = await devices(tx).findFirst({ where: { id: input.deviceId } });
      if (!device) throw new DeviceStateError('VALIDATION_FAILED', `设备不存在: ${input.deviceId}`);

      // 幂等：已完成 Onboarding → 重放，无重复写入
      if (device.lifecycleStatus === 'Onboarded') {
        return {
          kind: 'completed' as const,
          result: { deviceId: device.id, transitioned: false, packageDestroyed: false },
        };
      }
      if (device.lifecycleStatus !== 'OnboardingApproved') {
        throw new DeviceStateError(
          'DEVICE_STATE_NOT_ALLOWED',
          `生命周期不允许迁移: ${device.lifecycleStatus} → Onboarded`,
        );
      }

      // 证书必须与 Device 匹配（未撤销/未过期）
      const certificate = await certificates(tx).findFirst({
        where: {
          deviceId: device.id,
          fingerprint: input.certificateFingerprint,
          status: { notIn: ['REVOKED', 'EXPIRED'] },
        },
      });
      if (!certificate) {
        throw new DeviceStateError('FORBIDDEN', 'Heartbeat 证书与设备不匹配');
      }

      const raw = tx as unknown as {
        $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T>;
      };
      await raw.$queryRawUnsafe(
        `SELECT id FROM onboarding_requests
             WHERE device_id = $1 AND status = 'APPROVED' AND superseded_at IS NULL
             ORDER BY reviewed_at DESC NULLS LAST, created_at DESC
             LIMIT 1 FOR UPDATE`,
        device.id,
      );
      const request = await onboardingRequests(tx).findFirst({
        where: {
          deviceId: device.id,
          status: 'APPROVED',
          supersededAt: null,
          timedOutAt: null,
          certificates: { some: { id: certificate.id } },
        },
        orderBy: [{ reviewedAt: 'desc' }, { createdAt: 'desc' }],
      });
      if (!request?.onboardingDeadlineAt) {
        throw new DeviceStateError('DEVICE_STATE_NOT_ALLOWED', 'Onboarding 申请尚未建立首个 Heartbeat 截止时间');
      }

      if (request.onboardingDeadlineAt.getTime() <= cutoffAt.getTime()) {
        const requestUpdate = await onboardingRequests(tx).updateMany({
          where: { id: request.id, status: 'APPROVED', onboardingDeadlineAt: { lte: cutoffAt }, timedOutAt: null },
          data: {
            status: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.internalRequestStatus,
            rejectReason: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.externalReason,
            timedOutAt: cutoffAt,
            version: { increment: 1 },
          },
        });
        const deviceUpdate = await devices(tx).updateMany({
          where: { id: device.id, lifecycleStatus: 'OnboardingApproved' },
          data: { lifecycleStatus: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.deviceLifecycle },
        });
        const certificateUpdate = await certificates(tx).updateMany({
          where: { id: certificate.id, deviceId: device.id, status: 'PENDING_CLAIM' },
          data: { status: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.certificateStatus },
        });
        if (requestUpdate.count !== 1 || deviceUpdate.count !== 1 || certificateUpdate.count !== 1) {
          throw new ConcurrentDeadline();
        }
        await deps.securePackage.destroyPackage(certificate.id, tx);
        const timeoutEffects = transitionLifecycle(
          { id: device.id, lifecycleStatus: 'OnboardingApproved', operationalStatus: null },
          ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.deviceLifecycle,
          { actorType: 'SYSTEM', actorId: 'system:onboarding-deadline' },
          { reason: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.externalReason },
        );
        const timeoutHistory = (tx as unknown as Record<string, unknown>).deviceStateHistory as StateHistoryDelegate;
        for (const entry of timeoutEffects.stateHistory) {
          await timeoutHistory.create({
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
        await recordAudit(tx, {
          objectType: 'onboarding_request',
          objectId: request.id,
          action: 'onboarding.timeout',
          result: 'SUCCESS',
          reason: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.externalReason,
          afterValue: { deviceId: device.id, certificateId: certificate.id, timedOutAt: cutoffAt.toISOString() },
        });
        return { kind: 'timed_out', requestId: request.id, certificateId: certificate.id };
      }

      // DOM-01 迁移（SYSTEM actor；前置：证书已安装 + 首个 Heartbeat）
      const effects = transitionLifecycle(
        { id: device.id, lifecycleStatus: 'OnboardingApproved', operationalStatus: null },
        'Onboarded',
        { actorType: 'SYSTEM', actorId: 'system:onboarding-completion' },
        { certificateInstalled: true, firstHeartbeatReceived: true },
      );

      // 原子条件更新：并发首个 Heartbeat 仅一个生效
      const { count } = await devices(tx).updateMany({
        where: { id: device.id, lifecycleStatus: 'OnboardingApproved' },
        // CP-08: the state change creates the pair in the same transaction (fdp_bind_device_users).
        data: { lifecycleStatus: 'Onboarded', deviceUserState: 'NOT_READY' },
      });
      if (count !== 1) throw new ConcurrentCompletion();

      const history = (tx as unknown as Record<string, unknown>).deviceStateHistory as StateHistoryDelegate;
      for (const entry of effects.stateHistory) {
        await history.create({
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

      // 证书确认在用：PENDING_CLAIM → ACTIVE；证书包同事务销毁（幂等）
      await certificates(tx).updateMany({
        where: { id: certificate.id, status: 'PENDING_CLAIM' },
        data: { status: 'ACTIVE', claimedAt: now, mqttVerifiedAt: now },
      });
      const packageDestroyed = await deps.securePackage.destroyPackage(certificate.id, tx);

      // 记录设备上线时间（latest state 归 BE-IOT-04 全量维护，此处仅落上线基点）
      const latestState = (tx as unknown as Record<string, unknown>).deviceLatestState as LatestStateDelegate;
      await latestState.upsert({
        where: { deviceId: device.id },
        create: {
          deviceId: device.id,
          customerId: device.customerId,
          connectivity: 'ONLINE',
          lastHeartbeatAt: occurredAt,
        },
        update: {
          customerId: device.customerId,
          connectivity: 'ONLINE',
          lastHeartbeatAt: occurredAt,
        },
      });

      const result = { deviceId: device.id, transitioned: true, packageDestroyed };
      await recordAudit(tx, {
        objectType: 'device',
        objectId: input.deviceId,
        action: 'device.lifecycle.OnboardingApproved_to_Onboarded',
        result: 'SUCCESS',
        actorId: 'system:onboarding-completion',
        beforeValue: { lifecycleStatus: 'OnboardingApproved' },
        afterValue: { lifecycleStatus: 'Onboarded', transitioned: true },
      });
      return { kind: 'completed', result };
    });
  } catch (err) {
    if (err instanceof ConcurrentCompletion) {
      return { deviceId: input.deviceId, transitioned: false, packageDestroyed: false };
    }
    await recordAudit(deps.client, {
      objectType: 'device',
      objectId: input.deviceId,
      action: 'device.lifecycle.OnboardingApproved_to_Onboarded',
      result: 'FAILURE',
      actorId: 'system:onboarding-completion',
      beforeValue: { lifecycleStatus: 'OnboardingApproved' },
      reason: err instanceof Error ? err.name : 'UNKNOWN',
    });
    throw err;
  }

  if (outcome.kind === 'completed') return outcome.result;
  try {
    await deps.certificateRevoker.revokeCertificate(outcome.certificateId);
    await withTransaction(deps.client, async (tx) => {
      await onboardingRequests(tx).updateMany({
        where: { id: outcome.requestId, status: 'TIMED_OUT', revocationCompletedAt: null },
        data: { revocationCompletedAt: cutoffAt },
      });
      await certificates(tx).updateMany({
        where: { id: outcome.certificateId, status: 'REVOKED', revokedAt: null },
        data: { revokedAt: cutoffAt },
      });
      await recordAudit(tx, {
        objectType: 'deviceCertificate',
        objectId: outcome.certificateId,
        action: 'onboarding.timeout.certificate_revoke',
        result: 'SUCCESS',
        reason: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.externalReason,
      });
    });
  } catch {
    // 本地失败关闭已提交；revocationCompletedAt 保持 null，由 deadline evaluator 幂等重试。
  }
  throw new DeviceStateError('DEVICE_STATE_NOT_ALLOWED', ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.externalReason);
}

export type OnboardingDeadlineEvaluatorDeps = OnboardingCompletionDeps;

export interface OnboardingDeadlineBatchResult {
  readonly evaluated: number;
  readonly timedOut: number;
  readonly revocationRetried: number;
  readonly skipped: number;
  readonly failed: number;
}

/**
 * DEC-017 首个 Heartbeat 截止评估器。
 *
 * 本地事务先把申请/设备/证书切到失败关闭状态，再调用幂等云端撤证；云端失败时保留
 * revocationCompletedAt=null，下一轮只重试撤证，不重复状态迁移或审计。
 */
export async function evaluateOnboardingDeadlines(
  deps: OnboardingDeadlineEvaluatorDeps,
  options: { readonly at?: Date; readonly limit?: number } = {},
): Promise<OnboardingDeadlineBatchResult> {
  const at = options.at ?? deps.now?.() ?? new Date();
  const limit = options.limit ?? 50;
  const rows = await onboardingRequests(deps.client).findMany({
    where: {
      supersededAt: null,
      OR: [
        { status: 'APPROVED', onboardingDeadlineAt: { lte: at }, timedOutAt: null },
        { status: 'TIMED_OUT', revocationCompletedAt: null },
      ],
    },
    orderBy: { onboardingDeadlineAt: 'asc' },
    take: limit,
  });

  let timedOut = 0;
  let revocationRetried = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of rows) {
    const device = row.deviceId ? await devices(deps.client).findFirst({ where: { id: row.deviceId } }) : null;
    if (!device) {
      skipped += 1;
      continue;
    }
    const certificate = await certificates(deps.client).findFirst({
      where: {
        deviceId: device.id,
        onboardingRequestId: row.id,
        ...(row.status === 'APPROVED' ? { status: 'PENDING_CLAIM' } : { status: 'REVOKED', revokedAt: null }),
      },
      orderBy: { createdAt: 'desc' },
    } as { where: Record<string, unknown> });
    if (!certificate) {
      skipped += 1;
      continue;
    }

    if (row.status === 'APPROVED') {
      try {
        const changed = await withTransaction(deps.client, async (tx) => {
          const requestUpdate = await onboardingRequests(tx).updateMany({
            where: {
              id: row.id,
              status: 'APPROVED',
              supersededAt: null,
              onboardingDeadlineAt: { lte: at },
              timedOutAt: null,
            },
            data: {
              status: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.internalRequestStatus,
              rejectReason: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.externalReason,
              timedOutAt: at,
              version: { increment: 1 },
            },
          });
          if (requestUpdate.count !== 1) throw new ConcurrentDeadline();

          const deviceUpdate = await devices(tx).updateMany({
            where: { id: device.id, lifecycleStatus: 'OnboardingApproved' },
            data: { lifecycleStatus: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.deviceLifecycle },
          });
          const certificateUpdate = await certificates(tx).updateMany({
            where: { id: certificate.id, deviceId: device.id, status: 'PENDING_CLAIM' },
            data: { status: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.certificateStatus },
          });
          if (deviceUpdate.count !== 1 || certificateUpdate.count !== 1) throw new ConcurrentDeadline();
          await deps.securePackage.destroyPackage(certificate.id, tx);

          const effects = transitionLifecycle(
            { id: device.id, lifecycleStatus: 'OnboardingApproved', operationalStatus: null },
            ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.deviceLifecycle,
            { actorType: 'SYSTEM', actorId: 'system:onboarding-deadline' },
            { reason: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.externalReason },
          );
          const history = (tx as unknown as Record<string, unknown>).deviceStateHistory as StateHistoryDelegate;
          for (const entry of effects.stateHistory) {
            await history.create({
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
          await recordAudit(tx, {
            objectType: 'onboarding_request',
            objectId: row.id,
            action: 'onboarding.timeout',
            result: 'SUCCESS',
            reason: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.externalReason,
            afterValue: { deviceId: device.id, certificateId: certificate.id, timedOutAt: at.toISOString() },
          });
          return true;
        });
        if (changed) timedOut += 1;
      } catch (error) {
        if (error instanceof ConcurrentDeadline) {
          skipped += 1;
          continue;
        }
        throw error;
      }
    } else {
      revocationRetried += 1;
    }

    try {
      await deps.certificateRevoker.revokeCertificate(certificate.id);
      await withTransaction(deps.client, async (tx) => {
        const requestUpdate = await onboardingRequests(tx).updateMany({
          where: { id: row.id, status: 'TIMED_OUT', revocationCompletedAt: null },
          data: { revocationCompletedAt: at },
        });
        if (requestUpdate.count !== 1) return;
        await certificates(tx).updateMany({
          where: { id: certificate.id, status: 'REVOKED', revokedAt: null },
          data: { revokedAt: at },
        });
        await recordAudit(tx, {
          objectType: 'deviceCertificate',
          objectId: certificate.id,
          action: 'onboarding.timeout.certificate_revoke',
          result: 'SUCCESS',
          reason: ONBOARDING_TIMEOUT_POLICY.timeoutDisposition.externalReason,
        });
      });
    } catch {
      failed += 1;
    }
  }

  return { evaluated: rows.length, timedOut, revocationRetried, skipped, failed };
}
