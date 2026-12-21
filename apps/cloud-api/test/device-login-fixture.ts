/** CP-12 reference consumer for local contract tests only. No APP or real persistent storage. */
import {
  hashDeviceUserPassword,
  isFixedDeviceVerifier,
  verifyDeviceUserPassword,
} from '../src/admin/device-user/verifier.js';
import type { DeviceAccountRole } from '../src/admin/device-user/service.js';
import type { DeviceSyncSnapshot } from '../src/device/sync.js';

const roles = ['admin', 'operator'] as const;
type Store = {
  phase: 'INITIAL' | 'CLOUD' | 'REVOKED';
  hashes: Partial<Record<DeviceAccountRole, string>>;
  lastSnapshot: number;
};

export async function deviceLoginFixture(deviceId: string) {
  // The only initialization path. Reopening a session never re-seeds either account.
  let store: Store = {
    phase: 'INITIAL',
    hashes: {
      admin: await hashDeviceUserPassword('local-fixture-admin'),
      operator: await hashDeviceUserPassword('local-fixture-operator'),
    },
    lastSnapshot: 0,
  };
  return function open() {
    const sessions = new Set<DeviceAccountRole>();
    return {
      phase: () => store.phase,
      active: (role: DeviceAccountRole) => sessions.has(role),
      async login(role: DeviceAccountRole, password: string) {
        const verifier = store.hashes[role];
        if (!verifier || !(await verifyDeviceUserPassword(verifier, password))) return false;
        sessions.add(role);
        return true;
      },
      apply(snapshot: DeviceSyncSnapshot, interrupt = false) {
        const at = Date.parse(snapshot.snapshotAt);
        if (
          snapshot.deviceId !== deviceId ||
          snapshot.device.deviceId !== deviceId ||
          !Number.isFinite(at) ||
          at <= store.lastSnapshot
        )
          return false;
        const users = snapshot.deviceUsers;
        const next: Store = { phase: 'REVOKED', hashes: {}, lastSnapshot: at };
        if (snapshot.deviceUsersState === 'READY') {
          if (
            !snapshot.assignment ||
            users.length !== 2 ||
            !users[0]!.userId ||
            !users[1]!.userId ||
            users[0]!.userId === users[1]!.userId
          )
            return false;
          next.phase = 'CLOUD';
          for (const role of roles) {
            const user = users.find((u) => u.role === role && u.username === role && u.status === 'ACTIVE');
            if (!user || !isFixedDeviceVerifier(user.passwordHash)) return false;
            next.hashes[role] = user.passwordHash;
            if (interrupt) return false;
          }
        } else if (snapshot.deviceUsersState !== 'REVOKED' || users.length) return false;
        for (const role of roles) if (store.hashes[role] !== next.hashes[role]) sessions.delete(role);
        store = next;
        return true;
      },
    };
  };
}
