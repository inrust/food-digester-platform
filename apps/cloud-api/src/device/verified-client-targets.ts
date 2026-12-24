export function isVerifiedClientVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 && value.length > 0 && value.trim() === value;
}

function isDeviceId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
}

function readTargets(raw: string | undefined): unknown {
  try {
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

function verifiedBuilds(targets: unknown): ReadonlyMap<string, string> {
  const builds = new Map<string, string>();
  if (targets === null || typeof targets !== 'object' || Array.isArray(targets)) return builds;
  for (const [id, version] of Object.entries(targets)) {
    if (!isDeviceId(id) || !isVerifiedClientVersion(version)) return new Map();
    builds.set(id, version);
  }
  return builds;
}

/** Sync configuration delivery still requires an exact device and client build pair. */
export function parseVerifiedDeviceClientTargets(raw: string | undefined): ReadonlyMap<string, string> {
  return verifiedBuilds(readTargets(raw));
}

/** Consumable requests also accept the IDs from a valid legacy device-to-build map. */
export function parseConsumableDeviceIds(raw: string | undefined): ReadonlySet<string> {
  const targets = readTargets(raw);
  if (!Array.isArray(targets)) return new Set(verifiedBuilds(targets).keys());
  return targets.every(isDeviceId) ? new Set(targets) : new Set();
}
