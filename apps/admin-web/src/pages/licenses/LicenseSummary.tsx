import { translate } from '../../i18n/i18n.js';
/**
 * FE-17 合约关联设备中的只读授权摘要。
 *
 * DEC-007：License 授权状态独立展示，绝不把 Contract 状态直接显示成 License 状态；
 * 无授权（NoLicense）明确展示，不伪造。
 */
import type { DeviceLicenseSummaryView } from '../devices/types.js';
import { ENTITLEMENT_LABELS, licenseStatusLabel } from './license-state.js';
import type { EntitlementCode } from './types.js';
export interface LicenseSummaryProps {
  readonly summary: DeviceLicenseSummaryView | null;
}
export function LicenseSummary({ summary }: LicenseSummaryProps) {
  if (summary === null) {
    return (
      <span className="license-summary empty" data-testid="license-summary">
        {translate('page.4a5b140af3a0')}
      </span>
    );
  }
  const entitlements = summary.entitlements
    .map((code) => ENTITLEMENT_LABELS[code as EntitlementCode] ?? code)
    .join('、');
  return (
    <span className="license-summary" data-testid="license-summary" data-status={summary.status}>
      <span className="license-status" data-testid="license-summary-status">
        {licenseStatusLabel(summary.status)}
      </span>
      <span className="license-validity">
        {summary.validFrom} ~ {summary.validTo}
      </span>
      <span className="license-entitlements">{entitlements === '' ? '—' : entitlements}</span>
    </span>
  );
}
