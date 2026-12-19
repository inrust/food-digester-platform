import { ESG_QUANTITY_DIGITS } from '@fdp/contracts/domain/esg-policy.js';
import { useDeviceIdentities } from '../devices/device-identity.js';
import { DeviceFirmwareValue } from '../devices/DeviceFirmwareValue.js';
import { cloudLicenseBadge } from '../devices/device-readout.js';
import { Button } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
/**
 * FE-03 业务总览页面（/dashboard）。
 *
 * 布局按原型 index19.html dashboard：指标卡 → 最新告警 → 设备卡片（每页 10 台）。
 * 数据全部来自 BE-DASH-01 getDashboardOverview（Customer 角色由后端强制 scope）；
 * 指标显示单位、统计日（UTC）与数据基准时间（generatedAt）。
 * OTA“升级”入口跳转 /ota/campaigns（FE-13），不直接推送单设备。
 */
import { AxisBadge } from '../../components/FourAxisBadge.js';
import { ConsumableGauge } from '../../components/ConsumableGauge.js';
import { DeviceCommandActions } from '../../components/DeviceCommandActions.js';
import type { CommandSubmitResult } from '../../components/DeviceCommandActions.js';
import { ErrorNotice } from '../../components/ErrorNotice.js';
import { Icon } from '../../components/Icon.js';
import { TimeText } from '../../components/TimeText.js';
import { formatLocaleNumber, formatLocalePercent, formatLocaleUnit } from '../../components/LocaleValue.js';
import { useI18n } from '../../i18n/i18n.js';
import type { ReactNode } from 'react';
import { ALARM_SEVERITY_LABELS, consumablesOf, licenseDistributionText, signalText } from './dashboard-state.js';
import type { DashboardOverviewView, DeviceCardView } from './types.js';

const OTA_DENY_LABELS = {
  FORBIDDEN: 'page.350bcf58b643',
  DEVICE_OFFLINE: 'ui.faffc0e832d2',
  DEVICE_NOT_ACTIVE: 'ota.readiness.inactive',
  OTA_ENTITLEMENT_REQUIRED: 'ota.readiness.entitlement',
} as const;

export type DashboardPageState =
  | {
      readonly status: 'loading';
    }
  | {
      readonly status: 'error';
      readonly error: unknown;
    }
  | {
      readonly status: 'ready';
      readonly overview: DashboardOverviewView;
    };
export interface DevicePreviewPage {
  readonly cards: readonly DeviceCardView[];
  readonly page: NonNullable<DashboardOverviewView['deviceCardPage']>;
}
export type DevicePreviewRequest =
  | { readonly status: 'loading' }
  | {
      readonly status: 'error';
      readonly pageNumber: number;
      readonly failure: { readonly requestId: string } | { readonly error: unknown };
    };
export interface DashboardPageProps {
  readonly state: DashboardPageState;
  readonly customerId: string | null;
  readonly deviceListPath: string | null;
  readonly alarmsPath?: string;
  readonly onRefresh: () => void;
  readonly devicePreview?: DevicePreviewPage | null;
  readonly devicePreviewRequest?: DevicePreviewRequest | null;
  readonly onDevicePageChange?: (pageNumber: number) => void;
  readonly onSubmitCommand: (deviceId: string, command: string) => Promise<CommandSubmitResult>;
  readonly onNavigate: (path: string) => void;
}
function MetricCard({
  testid,
  label,
  value,
  sub,
}: {
  testid: string;
  label: string;
  value: ReactNode;
  sub: ReactNode;
}) {
  return (
    <div className="stat-card" data-testid={testid}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      <div className="sub">{sub}</div>
    </div>
  );
}
function DeviceCard({
  card,
  onSubmitCommand,
  onNavigate,
}: {
  card: DeviceCardView;
  onSubmitCommand: DashboardPageProps['onSubmitCommand'];
  onNavigate: (path: string) => void;
}) {
  const { language } = useI18n();
  const ota = card.capabilities.ota;
  const otaReason = ota.allowed ? null : ota.denyReason;
  const upgradeAction = (
    <span className="action-item">
      <Button
        type="button"
        data-testid={`action-upgrade-${card.deviceId}`}
        disabled={!ota.allowed}
        aria-describedby={otaReason === null ? undefined : `ota-reason-${card.deviceId}`}
        onClick={() => onNavigate('/ota/campaigns')}
      >
        <Icon name="refresh" />
        {translate('page.51e6d9eba498')}
      </Button>
      {otaReason === null ? null : (
        <span className="deny-reason" id={`ota-reason-${card.deviceId}`}>
          {translate(OTA_DENY_LABELS[otaReason])}
        </span>
      )}
    </span>
  );
  return (
    <div className="device-card" data-testid={`device-card-${card.deviceId}`}>
      <div className="header">
        <span className="name">
          <Icon name="chip" />
          <span>{card.alias ?? card.serialNumber}</span>
        </span>
        <AxisBadge axis="connectivity" value={card.connectivity} showAxisLabel={false} />
      </div>
      <div className="info">
        <span title={translate('device.hardwareId')}>
          <Icon name="identity" />
          <span>SN: {card.serialNumber}</span>
        </span>
        <span title={translate('page.882b33c96f60')}>
          <Icon name="branch" />
          <DeviceFirmwareValue
            firmware={card.firmware}
            legacyVersion={card.firmwareVersion}
            connectivity={card.connectivity}
          />
        </span>
        <span data-testid={`signal-${card.deviceId}`}>
          <Icon name="wifi" />
          <span>{signalText(card.networkType, card.signalStrength, language)}</span>
        </span>
      </div>
      <div className="device-card-consumables">
        {consumablesOf(card.consumables).map((model) => (
          <ConsumableGauge key={model.consumableType} model={model} compact />
        ))}
      </div>
      <DeviceCommandActions
        deviceId={card.deviceId}
        serialNumber={card.serialNumber}
        actions={card.capabilities.commands}
        onSubmit={onSubmitCommand}
        trailingAction={upgradeAction}
      />
      <div className="four-axis-badges device-card-statuses">
        <AxisBadge axis="lifecycle" value={card.lifecycleStatus} />
        <AxisBadge axis="operational" value={card.operationalStatus} />
        <AxisBadge axis="license" value={cloudLicenseBadge(card.cloudLicenseStatus)} />
      </div>
    </div>
  );
}
function SectionFailure({ requestId }: { requestId: string }) {
  return (
    <div role="alert" className="error-notice" data-testid="dashboard-section-error">
      {translate('page.af34343d0f0c') + ' '}
      {requestId}）
    </div>
  );
}
export function DashboardPage({
  state,
  customerId,
  deviceListPath,
  alarmsPath,
  onRefresh,
  devicePreview,
  devicePreviewRequest,
  onDevicePageChange,
  onSubmitCommand,
  onNavigate,
}: DashboardPageProps) {
  const identityOverview = state.status === 'ready' ? state.overview : null;
  const cardHardwareIds = new Map(identityOverview?.deviceCards.map((card) => [card.deviceId, card.serialNumber]));
  const alarmDevices = useDeviceIdentities(
    identityOverview?.latestAlarms.map(({ deviceId }) => (cardHardwareIds.has(deviceId) ? null : deviceId)) ?? [],
  );
  const { language, t } = useI18n();
  if (state.status === 'loading') {
    return (
      <div role="status" data-testid="dashboard-loading">
        {translate('page.300ee3dee4dc')}
      </div>
    );
  }
  if (state.status === 'error') {
    return <ErrorNotice error={state.error} onRefresh={onRefresh} />;
  }
  const { overview } = state;
  const summaryReady = overview.sections.summary.status === 'READY';
  const cardsReady = overview.sections.deviceCards.status === 'READY';
  const cards = devicePreview?.cards ?? overview.deviceCards;
  const page = devicePreview?.page ?? overview.deviceCardPage;
  const cardsLoading = devicePreviewRequest?.status === 'loading';
  const shown = formatLocaleNumber(cards.length, language);
  const total = formatLocaleNumber(page?.totalDevices ?? overview.devices.total, language);
  return (
    <div className="dashboard-page" data-testid="dashboard-page">
      <header className="page-header">
        <div>
          <h1>{translate('menu.dashboard')}</h1>
          <p className="dashboard-intro">{translate('design.dashboardDescription')}</p>
        </div>
        <Button type="button" onClick={onRefresh}>
          {translate('common.refresh')}
        </Button>
      </header>
      <p className="data-baseline" data-testid="dashboard-baseline">
        {translate('page.7d0639497c7e')}
        <TimeText iso={overview.generatedAt} />
        {translate('page.5279df8b8a6c')}
        {overview.esgToday.summaryDate}）
      </p>

      {overview.sections.summary.status === 'ERROR' ? (
        <SectionFailure requestId={overview.sections.summary.requestId} />
      ) : (
        <div className="stats-grid">
          <MetricCard
            testid="metric-contracts"
            label={translate('page.ba53b1a55776')}
            value={formatLocaleNumber(overview.contracts.effectiveTotal, language)}
            sub={translate('page.8e8d12dca017')}
          />
          <MetricCard
            testid="metric-devices"
            label={t('dashboard.visibleDeviceTotal')}
            value={total}
            sub={
              translate('page.6137da351e51') + licenseDistributionText(overview.devices.licenseDistribution, language)
            }
          />
          <MetricCard
            testid="metric-online"
            label={translate('page.9c0cfc75a915')}
            value={formatLocaleNumber(overview.devices.online, language)}
            sub={
              translate('page.f9e1968d4dfb') +
              ' ' +
              formatLocaleNumber(overview.devices.total, language) +
              (' ' + translate('page.dda32dfd5c4b') + ' ') +
              formatLocalePercent(overview.devices.onlineRatePct, language)
            }
          />
          <MetricCard
            testid="metric-carbon"
            label={translate('page.8ca3c592fd0c')}
            value={formatLocaleUnit(overview.esgToday.carbonReductionKg, 'kg', language, ESG_QUANTITY_DIGITS)}
            sub={translate('page.2c118781a7fb') + overview.esgToday.summaryDate}
          />
          <MetricCard
            testid="metric-energy"
            label={translate('page.ec8eab25e340')}
            value={formatLocaleUnit(overview.esgToday.powerConsumptionKwh, 'kWh', language, ESG_QUANTITY_DIGITS)}
            sub={translate('page.2c118781a7fb') + overview.esgToday.summaryDate}
          />
          <MetricCard
            testid="metric-feeding"
            label={translate('page.d6dfc1d2d22a')}
            value={formatLocaleUnit(overview.esgToday.feedingWeightKg, 'kg', language, ESG_QUANTITY_DIGITS)}
            sub={translate('page.2c118781a7fb') + overview.esgToday.summaryDate}
          />
        </div>
      )}

      <section className="latest-alarms" data-testid="latest-alarms">
        <div className="page-header">
          <h4>{translate('page.d0dfdd94f6d9')}</h4>
          {alarmsPath !== undefined ? (
            <Button type="button" data-testid="dashboard-alarms" onClick={() => onNavigate(alarmsPath)}>
              {translate('menu.alarms')}
            </Button>
          ) : null}
        </div>
        {overview.sections.latestAlarms.status === 'ERROR' ? (
          <SectionFailure requestId={overview.sections.latestAlarms.requestId} />
        ) : overview.latestAlarms.length === 0 ? (
          <p className="empty-state" data-testid="alarms-empty">
            {translate('page.92eb15f3f33a')}
          </p>
        ) : (
          <ul>
            {overview.latestAlarms.map((alarm) => (
              <li key={alarm.alarmId} data-testid={`alarm-${alarm.alarmId}`}>
                <span className={`severity severity-${alarm.severity.toLowerCase()}`}>
                  {ALARM_SEVERITY_LABELS[alarm.severity]}
                </span>
                <span>
                  {translate('device.hardwareId') + ' '}
                  {cardHardwareIds.get(alarm.deviceId) ?? alarmDevices.get(alarm.deviceId)?.serialNumber ?? '—'} ·{' '}
                  {alarm.code}
                </span>
                <TimeText iso={alarm.detectedTime} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section
        className="device-cards"
        data-testid="device-cards"
        aria-labelledby="device-preview-heading"
        aria-busy={cardsLoading}
      >
        <div className="device-preview-header">
          <div>
            <h4 id="device-preview-heading">{t('dashboard.devicePreview')}</h4>
            <p className="field-hint" data-testid="device-preview-scope">
              {customerId === null ? t('dashboard.platformScope') : t('dashboard.customerScope', { customerId })}
            </p>
            <p className="field-hint">{t('dashboard.devicePreviewRule')}</p>
            {cardsReady && !cardsLoading ? (
              <p className="field-hint" data-testid="device-preview-count">
                {summaryReady
                  ? t('dashboard.devicePreviewCount', { shown, total })
                  : t('dashboard.devicePreviewShown', { shown })}
              </p>
            ) : null}
          </div>
          {deviceListPath !== null ? (
            <a
              href={deviceListPath}
              onClick={(event) => {
                if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                event.preventDefault();
                onNavigate(deviceListPath);
              }}
            >
              {t('dashboard.openDeviceList')}
            </a>
          ) : null}
        </div>
        {devicePreviewRequest?.status === 'error' ? (
          <>
            {'requestId' in devicePreviewRequest.failure ? (
              <SectionFailure requestId={devicePreviewRequest.failure.requestId} />
            ) : (
              <ErrorNotice error={devicePreviewRequest.failure.error} />
            )}
            <Button type="button" onClick={() => onDevicePageChange?.(devicePreviewRequest.pageNumber)}>
              {t('detail.retry')}
            </Button>
          </>
        ) : null}
        {cardsLoading ? (
          <p role="status">{translate('page.300ee3dee4dc')}</p>
        ) : overview.sections.deviceCards.status === 'ERROR' ? (
          <SectionFailure requestId={overview.sections.deviceCards.requestId} />
        ) : cards.length === 0 ? (
          <p className="empty-state" data-testid="devices-empty">
            {translate('page.2b9379b8f7b5')}
          </p>
        ) : (
          <div className="device-grid">
            {cards.map((card) => (
              <DeviceCard key={card.deviceId} card={card} onSubmitCommand={onSubmitCommand} onNavigate={onNavigate} />
            ))}
          </div>
        )}
        {cardsReady && page !== undefined && page.totalPages > 1 && onDevicePageChange !== undefined ? (
          <nav className="table-pagination" aria-label={t('dashboard.devicePreview')}>
            <Button
              type="button"
              disabled={cardsLoading || page.pageNumber === 1}
              onClick={() => onDevicePageChange(page.pageNumber - 1)}
            >
              {t('common.prevPage')}
            </Button>
            <span data-testid="device-preview-page-number" aria-live="polite">
              {t('common.pageNumber', { page: formatLocaleNumber(page.pageNumber, language) })}
            </span>
            <Button
              type="button"
              disabled={cardsLoading || page.pageNumber >= page.totalPages}
              onClick={() => onDevicePageChange(page.pageNumber + 1)}
            >
              {t('common.nextPage')}
            </Button>
          </nav>
        ) : null}
      </section>
    </div>
  );
}
