import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const path = '/api/v1/device/consumable-requests';
type Type = 'CARBON_FILTER' | 'BIO_ADDITIVE';
interface Application {
  readonly schemaVersion: 1;
  readonly requestKey: string;
  readonly occurredAt: string;
  readonly consumableType: Type;
}
interface Transport {
  readonly deviceId: string;
  readonly clientVersion: string;
  readonly now?: () => Date;
  post(path: string, body: Application & { clientVersion: string }): Promise<{ status: number; body: unknown }>;
}

/** 本地上位机参考实现。每台设备独立持久化，发送端注入绑定同一设备证书的传输。 */
export function openConsumableOutbox(root: string, transport: Transport) {
  const { deviceId, clientVersion } = transport;
  if (!deviceId || !clientVersion || clientVersion.trim() !== clientVersion || clientVersion.length > 100)
    throw new Error('Device and valid build are required');
  const directory = join(root, createHash('sha256').update(deviceId).digest('hex'));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const save = (name: string, value: unknown) => {
    const tmp = join(directory, randomUUID() + '.tmp');
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, join(directory, name));
  };
  return {
    enqueue(consumableType: Type): string {
      if (consumableType !== 'CARBON_FILTER' && consumableType !== 'BIO_ADDITIVE') throw new Error('Invalid type');
      const requestKey = randomUUID();
      const occurredAt = (transport.now?.() ?? new Date()).toISOString();
      save(requestKey + '.json', { schemaVersion: 1, requestKey, occurredAt, consumableType } satisfies Application);
      return requestKey;
    },
    pending(): string[] {
      return readdirSync(directory)
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -5));
    },
    async deliver(key: string) {
      if (!/^[a-f0-9-]{36}$/.test(key)) throw new Error('Invalid request key');
      const file = key + '.json';
      const original = JSON.parse(readFileSync(join(directory, file), 'utf8')) as Application;
      if (original.requestKey !== key) throw new Error('Mismatched request key');
      // Report the current build while preserving the original queued request across upgrades.
      const result = await transport.post(path, { ...original, clientVersion });
      if (result.status !== 200 && result.status !== 201) return result;
      const receipt = (result.body as { data?: Record<string, unknown> } | null)?.data;
      if (
        receipt?.requestKey !== key ||
        typeof receipt.requestId !== 'string' ||
        !receipt.requestId ||
        !(result.status === 201
          ? receipt.outcome === 'CREATED'
          : receipt.outcome === 'LINKED_OPEN' || receipt.outcome === 'REPLAYED')
      ) {
        throw new Error('Invalid consumable request receipt');
      }
      // A crash before removing the pending event can only replay the same key.
      save(key + '.receipt', receipt);
      rmSync(join(directory, file), { force: true });
      return result;
    },
  };
}
