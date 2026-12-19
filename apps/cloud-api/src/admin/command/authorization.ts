import { hasPermission } from '@fdp/auth';
import type { ActorContext, Role } from '@fdp/auth';
import { commandDenyReason } from '@fdp/contracts/mqtt/catalogs.js';
import { resolveCommandGateStatus } from '@fdp/domain';
import type { DbClient } from '@fdp/database';

/** 续期后沿用已激活的远控权益，尚未激活的 Issued 不开放远控。 */
export function remoteControlLicenseFilter(now: Date) {
  return {
    status: { in: ['Active', 'ExpiringSoon', 'Renewed'] },
    validFrom: { lte: now },
    validTo: { gt: now },
    entitlements: { some: { code: 'REMOTE_CONTROL', enabled: true } },
  };
}
export async function hasEffectiveRemoteControlEntitlement(
  client: DbClient,
  deviceId: string,
  customerId: string,
  now: Date,
): Promise<boolean> {
  return Boolean(
    await client.license.findFirst({
      select: { id: true },
      where: {
        deviceId,
        customerId,
        ...remoteControlLicenseFilter(now),
      },
    }),
  );
}

export interface CommandAuthorizationInput {
  readonly actor: ActorContext;
  readonly deviceCustomerId: string | null;
  readonly lifecycleStatus: string;
  readonly operationalStatus: string | null;
  readonly command: string;
  readonly hasRemoteControlEntitlement: boolean;
}

/** 无副作用授权判定；null 表示与 createCommand 相同的授权门全部通过。 */
export function commandAuthorizationDenyReason(input: CommandAuthorizationInput): string | null {
  if (!input.actor.roles.some((role) => hasPermission(role as Role, 'command:send'))) return 'FORBIDDEN';
  if (
    !input.deviceCustomerId ||
    (input.actor.actorType === 'customer' && input.deviceCustomerId !== input.actor.customerId)
  ) {
    return 'FORBIDDEN';
  }
  const stateReason = commandDenyReason(
    input.command as Parameters<typeof commandDenyReason>[0],
    resolveCommandGateStatus(input.lifecycleStatus, input.operationalStatus) as never,
  );
  if (stateReason !== null) return stateReason;
  return input.hasRemoteControlEntitlement ? null : 'REMOTE_CONTROL_ENTITLEMENT_REQUIRED';
}
