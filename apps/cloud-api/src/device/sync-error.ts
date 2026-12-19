export type DeviceSyncErrorCode = 'VALIDATION_FAILED' | 'CONFLICT';

export const DEVICE_SYNC_ERROR_HTTP_STATUS: Readonly<Record<DeviceSyncErrorCode, number>> = {
  VALIDATION_FAILED: 400,
  CONFLICT: 409,
} as const;

export class DeviceSyncError extends Error {
  override readonly name = 'DeviceSyncError';
  readonly code: DeviceSyncErrorCode;

  constructor(code: DeviceSyncErrorCode, message?: string) {
    super(message ?? 'The request failed');
    this.code = code;
  }

  get httpStatus(): number {
    return DEVICE_SYNC_ERROR_HTTP_STATUS[this.code];
  }
}
