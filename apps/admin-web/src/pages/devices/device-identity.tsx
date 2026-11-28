import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { ApiClient } from '../../api/http-client.js';
import { fetchDevices } from './devices-api.js';
import type { DeviceView } from './types.js';

type DeviceIdentity = Pick<DeviceView, 'serialNumber' | 'alias'>;
const EMPTY_IDENTITIES: ReadonlyMap<string, DeviceIdentity> = new Map();
const BATCH_SIZE = 40;
const IdentityContext = createContext<{ api: ApiClient; customerId: string | null } | null>(null);

export function deviceLabel(device: DeviceIdentity): string {
  return device.alias?.trim() ? `${device.alias}（${device.serialNumber}）` : device.serialNumber;
}

export function DeviceIdentityProvider({
  api,
  customerId,
  children,
}: {
  readonly api: ApiClient;
  readonly customerId: string | null;
  readonly children: ReactNode;
}) {
  const scope = useMemo(() => ({ api, customerId }), [api, customerId]);
  return <IdentityContext.Provider value={scope}>{children}</IdentityContext.Provider>;
}

/** Resolve the current view's references in batches through the existing device read scope. */
export function useDeviceIdentities(deviceIds: readonly (string | null | undefined)[]) {
  const scope = useContext(IdentityContext);
  const key = JSON.stringify([...new Set(deviceIds.filter((id): id is string => Boolean(id)))].sort());
  const [result, setResult] = useState<{
    scope: typeof scope;
    key: string;
    devices: ReadonlyMap<string, DeviceIdentity>;
  } | null>(null);

  useEffect(() => {
    if (scope === null || key === '[]') return;
    const ids = JSON.parse(key) as string[];
    const wanted = new Set(ids);
    const request = new AbortController();
    const batches = [];
    for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
      batches.push(
        fetchDevices(
          scope.api,
          { customerId: scope.customerId },
          { deviceIds: ids.slice(offset, offset + BATCH_SIZE), limit: BATCH_SIZE, signal: request.signal },
        ),
      );
    }
    void Promise.allSettled(batches).then((pages) => {
      if (request.signal.aborted) return;
      const devices = new Map<string, DeviceIdentity>();
      for (const page of pages) {
        if (page.status === 'rejected') continue;
        for (const device of page.value.items) {
          if (
            wanted.has(device.id) &&
            device.serialNumber &&
            (scope.customerId === null || device.customer?.id === scope.customerId)
          ) {
            devices.set(device.id, device);
          }
        }
      }
      setResult({ scope, key, devices });
    });
    return () => request.abort();
  }, [key, scope]);

  return result?.scope === scope && result.key === key ? result.devices : EMPTY_IDENTITIES;
}
