import type { DeviceView } from './types.js';

export function cloudLicenseBadge(status: string | null | undefined): string | null {
  return status === null ? 'NoLicense' : (status ?? null);
}

export function deviceLicenseBadge(license: DeviceView['license'] | undefined): string | null {
  return cloudLicenseBadge(license === null ? null : license?.status);
}
