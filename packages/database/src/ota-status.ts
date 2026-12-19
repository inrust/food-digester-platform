import type { DbClient } from './transaction.js';
import { recordAudit, sanitizeAuditPayload } from './audit.js';

/** 设备回执的错误信息会同时进入目标详情、状态历史和归档。 */
export function otaAckDiagnostic(status: string, code: unknown, message: unknown) {
  const rawCode = typeof code === 'string' ? code.trim() : '';
  const errorCode = /^[A-Za-z0-9_.-]{1,64}$/.test(rawCode) ? rawCode : status === 'FAILED' ? 'OTA_FAILED' : null;
  const text = typeof message === 'string' ? message.trim() : '';
  const scrubbed = sanitizeAuditPayload(
    text
      .replace(/\bBearer\s+\S+/gi, '[REDACTED]')
      .replace(
        /\b(password|passcode|secret|token|credential|api[_-]?key|access[_-]?key|authorization|cookie|session|jwt)\s*[:=]\s*[^\s,;]+/gi,
        '$1=[REDACTED]',
      ),
  );
  return { errorCode, message: typeof scrubbed === 'string' && scrubbed ? scrubbed.slice(0, 500) : null };
}

/**
 * 调用方在校验合法迁移后，在同一事务中写目标、任务、历史及审计。
 * 成功回执先锁任务行，避免最后两个目标同时成功时彼此读到未提交的状态。
 */
export async function applyOtaTargetTransition(
  tx: DbClient,
  target: { readonly id: string; readonly campaignId: string; readonly deviceId: string; readonly status: string },
  change: {
    readonly status: string;
    readonly completedAt: Date | null;
    readonly updatedAt: Date;
    readonly failureCode: string | null;
    readonly failureReason: string | null;
  },
): Promise<boolean> {
  const { campaignId } = target;
  if (change.status === 'SUCCEEDED') {
    await tx.$queryRaw`SELECT id FROM ota_campaigns WHERE id = ${campaignId} FOR NO KEY UPDATE`;
  }
  const claimed = await tx.otaTarget.updateMany({
    where: { id: target.id, campaignId, deviceId: target.deviceId, status: target.status },
    data: change,
  });
  if (claimed.count !== 1) return false;
  if (change.status !== 'SUCCEEDED') return true;

  const completed = await tx.otaCampaign.updateMany({
    where: {
      id: campaignId,
      status: { in: ['RUNNING', 'PAUSED'] },
      finalRolloutApprovedAt: { not: null },
      targets: { every: { status: 'SUCCEEDED' } },
    },
    data: { status: 'COMPLETED', updatedAt: change.updatedAt },
  });
  if (completed.count === 1) {
    await recordAudit(tx, {
      objectType: 'ota_campaign',
      objectId: campaignId,
      action: 'ota.campaign.complete',
      result: 'SUCCESS',
      reason: 'approved final rollout: all targets SUCCEEDED',
      actorId: 'system:ota-ack',
      customerId: null,
    });
  }
  return true;
}
