import { ESG_QUANTITY_DIGITS } from '@fdp/contracts/domain/esg-policy.js';
import { deviceLabel } from './device-identity.js';
import { DeviceFirmwareValue } from './DeviceFirmwareValue.js';
import { deviceLicenseBadge } from './device-readout.js';
import { Button } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
/**
 * FE-06 查看设备页（/devices/view）：Region/Subregion/Site/Device 联动选择 + 设备控制台。
 *
 * - 每个动态数值显示单位与 observedAt/stale（BE-DEV-05 ObservedBlock）；
 * - 不请求原始 Telemetry 长期表（仅 getDeviceConsole 组合查询）；
 * - 归档媒体保留手动刷新；独立实时图片区按 DEC-009 租约读取，不提供实时视频流；
 * - 不同设备切换：内容容器以 deviceId 为 key 强制重建，无数据残留；
 * - 403 → 明确无权状态（ErrorNotice）。
 */
import { useEffect, useState } from 'react';
import { ApiClientError } from '../../api/errors.js';
import type { ReactNode } from 'react';
import { ConsumableDemand } from '../consumables/ConsumableDemand.js';
import { ErrorNotice } from '../../components/ErrorNotice.js';
import { FourAxisBadges } from '../../components/FourAxisBadge.js';
import { Icon } from '../../components/Icon.js';
import { DeviceScopePicker } from '../../components/DeviceScopePicker.js';
import type { DevicePickerOptions, DevicePickerState } from '../../components/DeviceScopePicker.js';
import { EMPTY_SCOPE_FILTER } from '../../components/filter-state.js';
import type { ScopeFilterValue } from '../../components/filter-state.js';
import { TimeText } from '../../components/TimeText.js';
import { UnitValueText } from '../../components/LocaleValue.js';
import { ALARM_SEVERITY_LABELS } from '../dashboard/dashboard-state.js';
import { EsgTrendChart } from '../esg/EsgTrendChart.js';
import { COMPONENT_HEALTH_LABELS, COMPONENT_LABELS, SENSOR_METRICS } from './device-state.js';
import type {
  DeviceActivityView,
  DeviceConsoleView,
  DeviceView,
  LatestMediaView,
  MediaDownloadUrlView,
  ObservedBlockView,
} from './types.js';
export type ConsoleState =
  | {
      readonly status: 'idle';
    }
  | {
      readonly status: 'loading';
    }
  | {
      readonly status: 'error';
      readonly error: unknown;
    }
  | {
      readonly status: 'ready';
      readonly console: DeviceConsoleView;
    };
export type MediaState =
  | {
      readonly status: 'idle' | 'loading' | 'empty' | 'forbidden';
    }
  | {
      readonly status: 'error';
      readonly error: unknown;
    }
  | {
      readonly status: 'ready';
      readonly media: MediaDownloadUrlView;
    };
export type ActivityState =
  | {
      readonly status: 'idle' | 'loading';
    }
  | {
      readonly status: 'error';
      readonly error: unknown;
    }
  | {
      readonly status: 'ready';
      readonly items: readonly DeviceActivityView[];
      readonly nextCursor: string | null;
    };
export interface DeviceViewPageProps {
  /** 当前选中设备（静态信息）；null = 未选择。 */
  readonly device: DeviceView | null;
  readonly consoleState: ConsoleState;
  readonly liveImagePreview?: ReactNode;
  readonly deviceEvents?: ReactNode;
  readonly mediaState?: MediaState;
  readonly activityState?: ActivityState;
  readonly filterOptions: DevicePickerOptions;
  readonly pickerState?: DevicePickerState;
  readonly onRetryPicker?: () => void;
  readonly onApply: (deviceId: string) => void;
  readonly onOpenSites?: () => void;
  readonly onRefreshConsole: () => void;
  readonly onLoadMoreActivities?: (cursor: string) => void;
}
function StaleTag({ block }: { block: ObservedBlockView }) {
  if (block.stale) {
    return (
      <span className="stale-tag" data-testid="stale-tag">
        {translate('page.e7ebfebaaa0f')}
      </span>
    );
  }
  return null;
}
function ObservedAt({ block }: { block: ObservedBlockView }) {
  return (
    <span className="observed-at">
      {block.observedAt !== null ? (
        <>
          {translate('page.42eb4b882837')}
          <TimeText iso={block.observedAt} />
        </>
      ) : (
        translate('page.03b75144b66f')
      )}
    </span>
  );
}
function ConsoleTelemetry({ console: view, device }: { console: DeviceConsoleView; device: DeviceView | null }) {
  // BE-DEV-05 binds the component observation timestamp to the same heartbeat as connectivity.
  const lastHeartbeatAt = view.components.observedAt;
  const hasComponentStatus = Object.values(view.components.status).some((value) => value != null);
  const historicalComponents =
    view.device.connectivity === 'OFFLINE' || view.components.stale || lastHeartbeatAt === null;
  return (
    <>
      <div className="device-panel">
        <div className="console-header">
          <h4>{deviceLabel(view.device)}</h4>
          <FourAxisBadges
            status={{
              connectivity: view.device.connectivity,
              lifecycle: view.device.lifecycleStatus,
              operational: view.device.operationalStatus,
              license: deviceLicenseBadge(device?.license),
            }}
          />
          <span className="data-baseline" data-testid="console-last-heartbeat">
            {translate('deviceConsole.lastHeartbeat')}
            {' · '}
            {lastHeartbeatAt === null ? translate('deviceConsole.noHeartbeat') : <TimeText iso={lastHeartbeatAt} />}
          </span>
          <span className="data-baseline">
            {translate('page.7d0639497c7e')}
            <TimeText iso={view.generatedAt} />
          </span>
        </div>

        <section data-testid="console-components">
          <h4>
            <Icon name="activity" />
            {translate('page.73d4f3b8c647')}
          </h4>
          {hasComponentStatus ? (
            <>
              <StaleTag block={view.components} /> <ObservedAt block={view.components} />
              <div className="status-grid">
                {(Object.keys(COMPONENT_LABELS) as (keyof typeof COMPONENT_LABELS)[]).map((key) => {
                  const value = view.components.status[key] ?? null;
                  const label = value === null ? '—' : COMPONENT_HEALTH_LABELS[value];
                  const historical = value !== null && historicalComponents;
                  return (
                    <div className="status-item" key={key} data-testid={`component-${key}`}>
                      <span className="label">{COMPONENT_LABELS[key]}</span>{' '}
                      <span
                        className={
                          historical ? 'value observed-at' : `value health-${(value ?? 'unknown').toLowerCase()}`
                        }
                      >
                        {historical ? translate('deviceConsole.historicalStatus', { status: label }) : label}
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <p className="empty-state">{translate('deviceConsole.noComponents')}</p>
          )}
        </section>
      </div>
      <section className="device-panel" data-testid="console-sensors">
        <h4>
          <Icon name="chip" />
          {translate('page.6884d266470b', { count: SENSOR_METRICS.length })}
        </h4>
        <StaleTag block={view.metrics} />
        <ObservedAt block={view.metrics} />
        <div className="sensor-grid">
          {SENSOR_METRICS.map(({ key, label }) => {
            const metric = view.metrics.metrics[key];
            return (
              <div className="sensor-item" key={key} data-testid={`sensor-${key}`}>
                <div className="label">{label}</div>
                <div className="value">
                  {metric !== null && metric !== undefined ? (
                    <UnitValueText value={metric.avg} unit={metric.unit} />
                  ) : (
                    '—'
                  )}
                </div>
                {metric !== null && metric !== undefined ? (
                  <div className="sub">
                    <span>
                      {translate('page.31793b6729a3') + ' '}
                      <UnitValueText value={metric.min} unit={metric.unit} />
                    </span>
                    <span>
                      {translate('page.ec5bc3d58c50') + ' '}
                      <UnitValueText value={metric.max} unit={metric.unit} />
                    </span>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      <div className="device-panel device-panel-readouts">
        <section data-testid="console-network">
          <h4>
            <Icon name="wifi" />
            {translate('page.0cbda6b52442')}
          </h4>
          <StaleTag block={view.network} />
          <ObservedAt block={view.network} />
          <span data-testid="network-summary">
            {view.network.networkType ?? '—'}
            {' ' + translate('page.494fc2b1f3b7') + ' '}
            {view.network.signalStrength ?? '—'} · {view.network.networkStatus ?? '—'}
          </span>
        </section>

        <section data-testid="console-consumables">
          <h4>
            <Icon name="box" />
            {translate('consumables.demand')}
          </h4>
          <ConsumableDemand items={view.consumableDemand} />
        </section>
      </div>
    </>
  );
}

function ArchivePreview({ latest, media }: { latest: LatestMediaView; media: MediaDownloadUrlView }) {
  const expiresAt = Date.parse(media.downloadUrlExpiresAt);
  const [expired, setExpired] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return;
    let timer: ReturnType<typeof setTimeout>;
    const checkExpiry = () => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) setExpired(true);
      else timer = setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
    };
    checkExpiry();
    return () => clearTimeout(timer);
  }, [expiresAt]);
  if (latest.mediaId !== media.mediaId) return <p role="alert">{translate('media.archive.mismatch')}</p>;
  if (!Number.isFinite(expiresAt) || expired || expiresAt <= Date.now())
    return <p role="alert">{translate('media.archive.expired')}</p>;
  if (failed || !media.downloadUrl || !['IMAGE', 'VIDEO'].includes(latest.mediaType))
    return <p role="alert">{translate('media.archive.loadFailed')}</p>;
  return latest.mediaType === 'IMAGE' ? (
    <img
      src={media.downloadUrl}
      alt={translate('page.1c15ad1458b0')}
      onError={() => setFailed(true)}
      data-testid="media-image"
    />
  ) : (
    <video
      src={media.downloadUrl}
      controls
      preload="metadata"
      onError={() => setFailed(true)}
      data-testid="media-video"
    />
  );
}

function ArchiveLinkError({ error }: { error: unknown }) {
  const apiError = error instanceof ApiClientError ? error : null;
  const reason =
    apiError?.status === 403
      ? 'media.archive.forbidden'
      : apiError?.status === 404
        ? 'media.archive.unavailable'
        : 'media.archive.linkFailed';
  return (
    <p role="alert">
      {translate(reason)}
      {apiError?.requestId ? <span className="error-request-id"> requestId: {apiError.requestId}</span> : null}
    </p>
  );
}

function ConsoleDetails({
  console: view,
  device,
  onRefresh,
  mediaState,
  activityState,
  deviceEvents,
  onLoadMoreActivities,
}: {
  console: DeviceConsoleView;
  device: DeviceView | null;
  onRefresh: () => void;
  mediaState: MediaState;
  activityState: ActivityState;
  deviceEvents?: ReactNode;
  onLoadMoreActivities: (cursor: string) => void;
}) {
  const esgTableLabel = translate('page.4489236d2197');
  return (
    <>
      <section className="device-panel" data-testid="console-alarms">
        <h4>
          <Icon name="alert" />
          {translate('page.fbce4cc6eeb8')}
        </h4>
        {view.recentAlarms.length === 0 ? (
          <p className="empty-state">{translate('page.187b55b399e6')}</p>
        ) : (
          <ul>
            {view.recentAlarms.map((alarm) => (
              <li key={alarm.alarmId} data-testid={`alarm-${alarm.alarmId}`}>
                <span className={`severity severity-${alarm.severity.toLowerCase()}`}>
                  {ALARM_SEVERITY_LABELS[alarm.severity]}
                </span>
                <TimeText iso={alarm.detectedTime} /> {alarm.code}
                {alarm.status === 'CLEARED' ? translate('page.b3cba7f993ce') : ''}
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="device-panel device-static-information">
        <section data-testid="console-static">
          <h4>
            <Icon name="identity" />
            {translate('page.d142ca3ba571')}
          </h4>
          {device !== null ? (
            <dl>
              <dt>{translate('page.4433eb13beca')}</dt>
              <dd>{device.alias ?? '—'}</dd>
              <dt>{translate('device.hardwareId')}</dt>
              <dd>{device.serialNumber}</dd>
              <dt>{translate('page.0132ce7298ec')}</dt>
              <dd>{device.model}</dd>
              <dt>{translate('page.ebc803567778')}</dt>
              <dd>{device.hardwareVersion}</dd>
              <dt>{translate('detail.device.firmware')}</dt>
              <dd>
                <DeviceFirmwareValue
                  firmware={view.device.firmware}
                  legacyVersion={view.device.firmwareVersion}
                  connectivity={view.device.connectivity}
                />
              </dd>
              <dt>{translate('page.0c131e3964eb')}</dt>
              <dd>{device.manufacturer}</dd>
              <dt>{translate('page.8579e19406d9')}</dt>
              <dd>{device.manufactureDate}</dd>
              <dt>{translate('page.467c1137f479')}</dt>
              <dd>{device.customer?.name ?? '—'}</dd>
              <dt>{translate('page.416457bd629b')}</dt>
              <dd>{device.site?.name ?? '—'}</dd>
            </dl>
          ) : (
            <p className="empty-state">{translate('page.e6259fad3409')}</p>
          )}
        </section>

        <section data-testid="console-contract">
          <h4>
            <Icon name="file" />
            {translate('page.f91182052930')}
          </h4>
          {view.contract !== null ? (
            <span data-testid="contract-brief">
              {view.contract.name}（{view.contract.contractNumber}
              {translate('page.a0c7992ea07a') + ' '}
              {view.contract.endAt.slice(0, 10)}
            </span>
          ) : (
            <span className="empty-state">{translate('page.b6a3cc05b4ac')}</span>
          )}
        </section>
      </div>

      <section className="device-panel" data-testid="console-esg7d">
        <h4>
          <Icon name="leaf" />
          {translate('page.c30e41414b6d')}
        </h4>
        <EsgTrendChart
          label={translate('esg.trend.carbonReduction')}
          period="day"
          buckets={view.esgLast7Days.map(({ summaryDate, carbonReductionKg }) => ({
            bucket: summaryDate,
            value: carbonReductionKg,
          }))}
          testId="console-esg-trend"
        />
        <div className="table-scroll" role="region" aria-label={esgTableLabel} tabIndex={0}>
          <table aria-label={esgTableLabel}>
            <thead>
              <tr>
                <th scope="col">{translate('page.310d525906dc')}</th>
                <th scope="col">{translate('page.bc29ef1306a5')}</th>
                <th scope="col">{translate('page.d309c902a7bb')}</th>
                <th scope="col">{translate('page.e7e6464f1eab')}</th>
              </tr>
            </thead>
            <tbody>
              {view.esgLast7Days.map((day) => (
                <tr key={day.summaryDate} data-testid={`esg-${day.summaryDate}`}>
                  <td>{day.summaryDate}</td>
                  <td>
                    {day.carbonReductionKg === null ? (
                      '—'
                    ) : (
                      <UnitValueText value={day.carbonReductionKg} digits={ESG_QUANTITY_DIGITS} unit="kg" />
                    )}
                  </td>
                  <td>
                    {day.powerConsumptionKwh === null ? (
                      '—'
                    ) : (
                      <UnitValueText value={day.powerConsumptionKwh} digits={ESG_QUANTITY_DIGITS} unit="kWh" />
                    )}
                  </td>
                  <td>
                    {day.feedingWeightKg === null ? (
                      '—'
                    ) : (
                      <UnitValueText value={day.feedingWeightKg} digits={ESG_QUANTITY_DIGITS} unit="kg" />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {deviceEvents == null ? null : <div className="device-panel device-events-panel">{deviceEvents}</div>}

      <section className="device-panel" data-testid="console-media">
        <h4>
          <Icon name="camera" />
          {translate('page.da3f0b21a6c2')}
        </h4>
        <p className="field-hint">{translate('media.archive.description')}</p>
        {mediaState.status === 'forbidden' ? (
          <p role="alert">{translate('media.archive.forbidden')}</p>
        ) : view.latestMedia !== null && mediaState.status !== 'empty' ? (
          <div data-testid="media-latest">
            <span>
              {view.latestMedia.mediaType}
              {' ' + translate('page.653834c4e946')}
              <TimeText iso={view.latestMedia.captureTime} />
            </span>
            {mediaState.status === 'loading' ? <p role="status">{translate('page.c312345fe133')}</p> : null}
            {mediaState.status === 'error' ? <ArchiveLinkError error={mediaState.error} /> : null}
            {mediaState.status === 'ready' ? (
              <ArchivePreview key={view.latestMedia.mediaId} latest={view.latestMedia} media={mediaState.media} />
            ) : null}
          </div>
        ) : (
          <p className="empty-state" data-testid="media-empty">
            {translate('page.8d2a5f52dba1')}
          </p>
        )}
        <Button type="button" data-testid="media-refresh" onClick={onRefresh}>
          {translate('media.archive.refresh')}
        </Button>
      </section>

      <section className="device-panel" data-testid="console-activities">
        <h4>
          <Icon name="history" />
          {translate('page.4843fb4e490f')}
        </h4>
        {activityState.status === 'loading' ? <p role="status">{translate('page.9f4aabe409fa')}</p> : null}
        {activityState.status === 'error' ? <ErrorNotice error={activityState.error} onRefresh={onRefresh} /> : null}
        {activityState.status === 'ready' && activityState.items.length === 0 ? (
          <p className="empty-state">{translate('page.a4a410738f67')}</p>
        ) : null}
        {activityState.status === 'ready' && activityState.items.length > 0 ? (
          <ul>
            {activityState.items.map((activity) => (
              <li key={activity.activityId} data-testid={`activity-${activity.activityId}`}>
                <span className={`severity severity-${activity.level.toLowerCase()}`}>{activity.level}</span>{' '}
                <TimeText iso={activity.occurredAt} /> · {activity.kind} · {activity.summary}
              </li>
            ))}
          </ul>
        ) : null}
        {activityState.status === 'ready' && activityState.nextCursor !== null ? (
          <Button type="button" onClick={() => onLoadMoreActivities(activityState.nextCursor ?? '')}>
            {translate('page.3a0fab4978fb')}
          </Button>
        ) : null}
      </section>
    </>
  );
}
export function DeviceViewPage({
  device,
  consoleState,
  liveImagePreview,
  deviceEvents,
  mediaState = { status: 'idle' },
  activityState = { status: 'idle' },
  filterOptions,
  pickerState,
  onRetryPicker,
  onApply,
  onRefreshConsole,
  onOpenSites,
  onLoadMoreActivities = () => {},
}: DeviceViewPageProps) {
  const [scope, setScope] = useState<ScopeFilterValue>(EMPTY_SCOPE_FILTER);
  const view = consoleState.status === 'ready' ? consoleState.console : null;
  return (
    <div className="device-view-page device-management-page" data-testid="device-view-page">
      <header className="page-header">
        <h1>{translate('design.page.device-view')}</h1>
        <div className="action-row">
          {onOpenSites && device && consoleState.status === 'ready' ? (
            <Button type="button" data-testid="view-sites" onClick={onOpenSites}>
              {translate('siteFlow.openDirectory')}
            </Button>
          ) : null}
          {consoleState.status === 'ready' || consoleState.status === 'loading' ? (
            <Button type="button" onClick={onRefreshConsole} disabled={consoleState.status === 'loading'}>
              {translate('deviceConsole.refreshStatus')}
            </Button>
          ) : null}
        </div>
      </header>
      <div className="device-workspace device-view-workspace">
        <div className="device-panel device-picker-panel" data-testid="view-filter-bar">
          <DeviceScopePicker
            options={filterOptions}
            {...(pickerState !== undefined ? { state: pickerState } : {})}
            {...(onRetryPicker !== undefined ? { onRetry: onRetryPicker } : {})}
            value={scope}
            onChange={setScope}
            onApply={onApply}
            actionLabel={translate('page.4562024ddec7')}
            actionId="view-apply"
          />
        </div>
        <div className="device-view-console" data-testid={view === null ? undefined : 'device-console'}>
          <div className="device-workspace-controls">
            {consoleState.status === 'idle' ? <p className="empty-state">{translate('page.4bca659f8ed9')}</p> : null}
            {consoleState.status === 'loading' ? (
              <div role="status" data-testid="console-loading">
                {translate('page.300ee3dee4dc')}
              </div>
            ) : null}
            {consoleState.status === 'error' ? (
              <ErrorNotice error={consoleState.error} onRefresh={onRefreshConsole} />
            ) : null}
            {view === null ? null : <ConsoleTelemetry key={view.device.deviceId} console={view} device={device} />}
          </div>
          {liveImagePreview == null ? null : <div className="device-workspace-preview">{liveImagePreview}</div>}
          {view === null ? null : (
            <div className="device-page-content device-view-details">
              <ConsoleDetails
                key={view.device.deviceId}
                console={view}
                device={device}
                onRefresh={onRefreshConsole}
                mediaState={mediaState}
                activityState={activityState}
                deviceEvents={deviceEvents}
                onLoadMoreActivities={onLoadMoreActivities}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
