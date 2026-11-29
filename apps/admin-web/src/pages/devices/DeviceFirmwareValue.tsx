import { translate } from '../../i18n/i18n.js';
import type { Connectivity, FirmwareReadout } from './types.js';

export function DeviceFirmwareValue({
  firmware,
  legacyVersion,
  legacySource,
  connectivity,
}: {
  readonly firmware?: FirmwareReadout | null | undefined;
  readonly legacyVersion: string | null;
  readonly legacySource?: FirmwareReadout['source'];
  readonly connectivity: Connectivity;
}) {
  const version = firmware === undefined ? legacyVersion : firmware?.version;
  if (!version?.trim()) return <span data-testid="device-firmware-value">—</span>;
  const source = firmware?.source ?? legacySource;
  const sourceLabel =
    source === 'INVENTORY'
      ? translate('device.firmware.inventory')
      : source === 'HEARTBEAT'
        ? translate(connectivity === 'OFFLINE' ? 'device.firmware.historical' : 'device.firmware.reported')
        : translate('device.firmware.unknownSource');
  return (
    <span data-testid="device-firmware-value">
      {version} <small>（{sourceLabel}）</small>
    </span>
  );
}
