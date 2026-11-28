import { deviceLabel, useDeviceIdentities } from '../devices/device-identity.js';
import { FilterBar } from '../../components/FilterBar.js';
import { Button, Input } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
/**
 * FE-10 告警/事件/防拆页（/alarms）：Alarm 筛选/详情/确认/清除 + Event/Tamper 只读视图。
 *
 * - 状态机：ACTIVE→确认/清除、ACKNOWLEDGED→清除、CLEARED 终态（矩阵 ∩ alarm:write）；
 *   确认/清除原因必填；重复操作幂等（replayed=true 提示“已幂等忽略”）；
 * - 筛选参数与 URL 同步（urlStateToSearch/urlStateFromSearch；replaceState）；
 * - CRITICAL 显著标记（severity-critical 行样式 + “严重”徽标）；本页只呈现业务告警，
 *   不含 CloudWatch/SQS/RDS 等 AWS 运维告警（功能边界）；
 * - Customer 角色租户隔离由服务端强制（跨 Customer 详情/处理 → 404 呈现）。
 */
import { useEffect, useRef, useState } from 'react';
import type { DeviceView } from '../devices/types.js';
import type { Role } from '@fdp/auth/browser';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { CursorTable } from '../../components/CursorTable.js';
import { ErrorNotice } from '../../components/ErrorNotice.js';
import { EvidenceImageEntry } from './EvidenceImageEntry.js';
import type { EvidenceDownloadRequest } from './EvidenceImageEntry.js';
import { TimeText } from '../../components/TimeText.js';
import type { FilterOption } from '../../components/ScopeFilter.js';
import type { AlarmHandleResultView, AlarmView, DeviceEventView, TamperEventView } from './types.js';
import {
  ALARM_SEVERITY_LABELS,
  ALARM_SEVERITY_OPTIONS,
  ALARM_STATUS_LABELS,
  ALARM_STATUS_OPTIONS,
  ALARM_TABS,
  ALARM_TAB_LABELS,
  EMPTY_ALARM_FILTER,
  EMPTY_EVENT_FILTER,
  EMPTY_TAMPER_FILTER,
  gateAlarmAction,
  urlStateToSearch,
} from './alarm-state.js';
import type { AlarmPageUrlState, AlarmTab } from './alarm-state.js';
export interface ListState<T> {
  readonly rows: readonly T[] | null;
  readonly loading?: boolean;
  readonly error?: unknown;
  readonly nextCursor?: string | null;
}
export type AlarmDetailState =
  | {
      readonly kind: 'none';
    }
  | {
      readonly kind: 'loading';
    }
  | {
      readonly kind: 'error';
      readonly error: unknown;
    }
  | {
      readonly kind: 'ready';
      readonly alarm: AlarmView;
    };
export interface AlarmsPageProps {
  readonly role: Role;
  readonly canReadEvidence?: boolean;
  readonly onRequestEvidenceUrl?: EvidenceDownloadRequest;
  /** Customer 角色：隐藏客户筛选（服务端强制本 Customer scope）。 */
  readonly isCustomerRole: boolean;
  readonly customerOptions: readonly FilterOption[];
  readonly siteOptions?: readonly (FilterOption & {
    customerId: string;
  })[];
  readonly deviceOptions?: readonly (FilterOption & {
    customerId: string;
    siteId: string;
  })[];
  /** 已应用的 URL 状态（父级由 location.search 初始化/响应）。 */
  readonly urlState: AlarmPageUrlState;
  readonly serializeSearch?: (state: AlarmPageUrlState) => string;
  readonly device?: DeviceView;
  readonly onApplyUrlState: (state: AlarmPageUrlState) => void;
  readonly alarms: ListState<AlarmView>;
  readonly events: ListState<DeviceEventView>;
  readonly tampers: ListState<TamperEventView>;
  readonly onLoadMore: (tab: AlarmTab, cursor: string) => void;
  readonly onRefresh: () => void;
  readonly alarmDetail: AlarmDetailState;
  readonly onSelectAlarm: (alarmId: string) => void;
  readonly onCloseAlarmDetail: () => void;
  readonly onAcknowledge: (alarmId: string, reason: string) => Promise<AlarmHandleResultView>;
  readonly onClear: (alarmId: string, reason: string) => Promise<AlarmHandleResultView>;
}
export function AlarmsPage({
  role,
  canReadEvidence = false,
  onRequestEvidenceUrl,
  isCustomerRole,
  customerOptions,
  siteOptions = [],
  deviceOptions = [],
  urlState,
  serializeSearch = urlStateToSearch,
  device,
  onApplyUrlState,
  alarms,
  events,
  tampers,
  onLoadMore,
  onRefresh,
  alarmDetail,
  onSelectAlarm,
  onCloseAlarmDetail,
  onAcknowledge,
  onClear,
}: AlarmsPageProps) {
  const tab = urlState.tab;
  const currentRows = tab === 'alarm' ? alarms.rows : tab === 'event' ? events.rows : tampers.rows;
  const identities = useDeviceIdentities([
    ...(currentRows?.map(({ deviceId }) => (deviceId === device?.id ? null : deviceId)) ?? []),
    alarmDetail.kind === 'ready' && alarmDetail.alarm.deviceId !== device?.id ? alarmDetail.alarm.deviceId : null,
  ]);
  const hardwareId = (id: string) =>
    (id === device?.id ? device.serialNumber : identities.get(id)?.serialNumber) ?? '—';
  const [draftAlarm, setDraftAlarm] = useState(urlState.alarm);
  const [draftEvent, setDraftEvent] = useState(urlState.event);
  const [draftTamper, setDraftTamper] = useState(urlState.tamper);
  const [pendingHandle, setPendingHandle] = useState<'acknowledge' | 'clear' | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inFlight = useRef(false);
  const detailPanel = useRef<HTMLElement>(null);
  const detailTrigger = useRef<HTMLButtonElement | null>(null);
  const detailOpen = alarmDetail.kind !== 'none';
  useEffect(() => {
    if (detailOpen) detailPanel.current?.focus();
  }, [detailOpen]);
  const [busy, setBusy] = useState(false);
  // 筛选参数与 URL 同步（replaceState，不产生历史记录堆积）
  useEffect(() => {
    const search = serializeSearch(urlState);
    const current = window.location.search;
    if (search !== current) {
      window.history.replaceState(null, '', `${window.location.pathname}${search}`);
    }
  }, [urlState, serializeSearch]);
  const runAction = async (execute: () => Promise<AlarmHandleResultView>, verb: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setPendingHandle(null);
    setActionError(null);
    setNotice(null);
    try {
      const result = await execute();
      setNotice(
        result.replayed
          ? translate('page.49a63f10ceb5')
          : translate('page.5078424f7e0e') + verb + translate('page.51991a5d111a'),
      );
      onRefresh();
    } catch (err) {
      setActionError(err);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const applyFilter = () => {
    if (tab === 'alarm') onApplyUrlState({ ...urlState, alarm: draftAlarm });
    else if (tab === 'event') onApplyUrlState({ ...urlState, event: draftEvent });
    else onApplyUrlState({ ...urlState, tamper: draftTamper });
  };
  const resetFilter = () => {
    const customerId = isCustomerRole ? urlState[tab].customerId : null;
    if (tab === 'alarm') {
      const alarm = { ...EMPTY_ALARM_FILTER, customerId };
      setDraftAlarm(alarm);
      onApplyUrlState({ ...urlState, alarm });
    } else if (tab === 'event') {
      const event = { ...EMPTY_EVENT_FILTER, customerId };
      setDraftEvent(event);
      onApplyUrlState({ ...urlState, event });
    } else {
      const tamper = { ...EMPTY_TAMPER_FILTER, customerId };
      setDraftTamper(tamper);
      onApplyUrlState({ ...urlState, tamper });
    }
  };
  const closeDetail = () => {
    onCloseAlarmDetail();
    detailTrigger.current?.focus();
    setActionError(null);
    setNotice(null);
  };
  const alarm = alarmDetail.kind === 'ready' ? alarmDetail.alarm : null;
  return (
    <div className="alarms-page" data-testid="alarms-page">
      <header className="page-header">
        <h1>{translate('design.page.alarms')}</h1>
        <Button type="button" onClick={onRefresh} data-testid="alarm-refresh">
          {translate('common.refresh')}
        </Button>
      </header>
      {device ? (
        <p className="device-identity-text" data-testid="alarm-device-scope">
          {translate('deviceWorkbench.scope', { name: deviceLabel(device) })}
        </p>
      ) : null}
      <div className="tab-bar" role="tablist" data-testid="alarm-tabs">
        {ALARM_TABS.map((t) => (
          <Button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            data-testid={`tab-${t}`}
            className={tab === t ? 'tab active' : 'tab'}
            onClick={() => onApplyUrlState({ ...urlState, tab: t })}
          >
            {ALARM_TAB_LABELS[t]}
          </Button>
        ))}
      </div>

      <FilterBar
        testId="alarm-filter-bar"
        actions={
          <>
            <Button type="button" className="primary-button" data-testid="filter-search" onClick={applyFilter}>
              {translate('page.dcce9a144a40')}
            </Button>
            <Button type="button" data-testid="filter-reset" onClick={resetFilter}>
              {translate('page.3d81345303ab')}
            </Button>
          </>
        }
      >
        {!isCustomerRole && !device ? (
          <div className="filter-field">
            <label htmlFor="alarm-filter-customer">{translate('page.467c1137f479')}</label>
            <select
              id="alarm-filter-customer"
              data-testid="filter-customer"
              value={(tab === 'alarm' ? draftAlarm : tab === 'event' ? draftEvent : draftTamper).customerId ?? ''}
              onChange={(event) => {
                const value = event.target.value === '' ? null : event.target.value;
                if (tab === 'alarm') setDraftAlarm({ ...draftAlarm, customerId: value, siteId: null, deviceId: null });
                else if (tab === 'event')
                  setDraftEvent({ ...draftEvent, customerId: value, siteId: null, deviceId: null });
                else setDraftTamper({ ...draftTamper, customerId: value, siteId: null, deviceId: null });
              }}
            >
              <option value="">{translate('page.778fc8f99453')}</option>
              {customerOptions.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <CommonFilterFields
          fixedDevice={device !== undefined}
          tab={tab}
          draftAlarm={draftAlarm}
          draftEvent={draftEvent}
          draftTamper={draftTamper}
          onChangeAlarm={setDraftAlarm}
          onChangeEvent={setDraftEvent}
          onChangeTamper={setDraftTamper}
          siteOptions={siteOptions}
          deviceOptions={deviceOptions}
        />
      </FilterBar>

      {notice !== null && !detailOpen ? (
        <p className="action-notice" role="status" data-testid="action-notice">
          {notice}
        </p>
      ) : null}
      {actionError !== null && !detailOpen ? <ErrorNotice error={actionError} onRefresh={onRefresh} /> : null}

      {tab === 'alarm' ? (
        <CursorTable
          ariaLabel={translate('page.9f383ec237a4')}
          columns={[
            {
              key: 'severity',
              header: translate('page.9272e8abe5ad'),
              render: (a) => (
                <span
                  className={`severity-badge severity-${a.severity.toLowerCase()}`}
                  data-testid={`severity-${a.alarmId}`}
                >
                  {ALARM_SEVERITY_LABELS[a.severity]}
                </span>
              ),
            },
            { key: 'code', header: translate('page.33246dda76cc'), render: (a) => a.code },
            { key: 'deviceId', header: translate('device.hardwareId'), render: (a) => hardwareId(a.deviceId) },
            { key: 'status', header: translate('page.62e951a692ff'), render: (a) => ALARM_STATUS_LABELS[a.status] },
            { key: 'message', header: translate('page.163aec9194a1'), render: (a) => a.message ?? '—' },
            {
              key: 'detectedTime',
              header: translate('page.51f85a78cac4'),
              render: (a) => <TimeText iso={a.detectedTime} />,
            },
            {
              key: 'actions',
              header: translate('page.f3ea6d345e2a'),
              render: (a) => (
                <Button
                  type="button"
                  data-testid={`alarm-detail-${a.alarmId}`}
                  onClick={(event) => {
                    detailTrigger.current = event.currentTarget;
                    setActionError(null);
                    setNotice(null);
                    onSelectAlarm(a.alarmId);
                  }}
                >
                  {translate('page.4f55ee1e687f')}
                </Button>
              ),
            },
          ]}
          rows={alarms.rows === null ? null : [...alarms.rows]}
          rowKey={(a) => a.alarmId}
          rowClassName={(a) => (a.severity === 'CRITICAL' ? 'severity-critical' : undefined)}
          {...(alarms.loading !== undefined ? { loading: alarms.loading } : {})}
          {...(alarms.error !== undefined ? { error: alarms.error } : {})}
          {...(alarms.nextCursor !== undefined ? { nextCursor: alarms.nextCursor } : {})}
          onNextPage={(cursor) => onLoadMore('alarm', cursor)}
          onRefresh={onRefresh}
          emptyText={translate('page.187b55b399e6')}
        />
      ) : null}

      {tab === 'event' ? (
        <CursorTable
          ariaLabel={translate('page.dea8862146d0')}
          columns={[
            {
              key: 'occurredAt',
              header: translate('page.51f85a78cac4'),
              render: (e) => <TimeText iso={e.occurredAt} />,
            },
            { key: 'deviceId', header: translate('device.hardwareId'), render: (e) => hardwareId(e.deviceId) },
            { key: 'eventType', header: translate('page.5b2d75aa54d1'), render: (e) => e.eventType },
            { key: 'username', header: translate('page.0c7c09a07e12'), render: (e) => e.username ?? '—' },
            { key: 'source', header: translate('page.c63f79e6361e'), render: (e) => e.source ?? '—' },
            { key: 'remarks', header: translate('page.e0361480e3a5'), render: (e) => e.remarks ?? '—' },
            {
              key: 'evidenceImage',
              header: translate('evidence.title'),
              render: (e) => (
                <EvidenceImageEntry
                  sourceId={e.eventId}
                  evidence={e.evidenceImage}
                  canRead={canReadEvidence}
                  {...(onRequestEvidenceUrl ? { requestUrl: onRequestEvidenceUrl } : {})}
                />
              ),
            },
          ]}
          rows={events.rows === null ? null : [...events.rows]}
          rowKey={(e) => e.eventId}
          {...(events.loading !== undefined ? { loading: events.loading } : {})}
          {...(events.error !== undefined ? { error: events.error } : {})}
          {...(events.nextCursor !== undefined ? { nextCursor: events.nextCursor } : {})}
          onNextPage={(cursor) => onLoadMore('event', cursor)}
          onRefresh={onRefresh}
          emptyText={translate('page.fad64b342ae1')}
        />
      ) : null}

      {tab === 'tamper' ? (
        <CursorTable
          ariaLabel={translate('page.e1d2a8d43c11')}
          columns={[
            {
              key: 'occurredAt',
              header: translate('page.51f85a78cac4'),
              render: (t) => <TimeText iso={t.occurredAt} />,
            },
            { key: 'deviceId', header: translate('device.hardwareId'), render: (t) => hardwareId(t.deviceId) },
            { key: 'eventType', header: translate('page.5b2d75aa54d1'), render: (t) => t.eventType },
            {
              key: 'severity',
              header: translate('page.9272e8abe5ad'),
              render: (t) => (
                <span className={`severity-badge severity-${t.severity.toLowerCase()}`}>
                  {ALARM_SEVERITY_LABELS[t.severity]}
                </span>
              ),
            },
            { key: 'component', header: translate('page.85b4a3ec4eed'), render: (t) => t.component ?? '—' },
            {
              key: 'details',
              header: translate('page.70ecfa4b711b'),
              render: (t) => <code>{JSON.stringify(t.details)}</code>,
            },
            { key: 'actionTaken', header: translate('page.3b1c8c512282'), render: (t) => t.actionTaken ?? '—' },
          ]}
          rows={tampers.rows === null ? null : [...tampers.rows]}
          rowKey={(t) => t.tamperEventId}
          {...(tampers.loading !== undefined ? { loading: tampers.loading } : {})}
          {...(tampers.error !== undefined ? { error: tampers.error } : {})}
          {...(tampers.nextCursor !== undefined ? { nextCursor: tampers.nextCursor } : {})}
          onNextPage={(cursor) => onLoadMore('tamper', cursor)}
          onRefresh={onRefresh}
          emptyText={translate('page.275bdfb11cb5')}
        />
      ) : null}

      {detailOpen ? (
        <aside
          className="alarm-detail detail-stack"
          data-testid="alarm-detail-panel"
          aria-label={translate('page.775787f843fe')}
          ref={detailPanel}
          tabIndex={-1}
        >
          {actionError !== null ? <ErrorNotice error={actionError} onRefresh={onRefresh} /> : null}
          {notice !== null ? (
            <p className="action-notice" role="status" data-testid="action-notice">
              {notice}
            </p>
          ) : null}
          {alarmDetail.kind === 'loading' ? (
            <p role="status" data-testid="alarm-detail-loading">
              {translate('page.300ee3dee4dc')}
            </p>
          ) : null}
          {alarmDetail.kind === 'error' ? (
            <div className="detail-card detail-stack">
              <ErrorNotice error={alarmDetail.error} />
              <div className="detail-actions">
                <Button type="button" onClick={onRefresh}>
                  {translate('detail.retry')}
                </Button>
                <Button type="button" onClick={closeDetail}>
                  {translate('common.close')}
                </Button>
              </div>
            </div>
          ) : null}
          {alarm !== null ? (
            <div className="detail-stack" data-testid="alarm-detail" data-severity={alarm.severity}>
              <div className="alarm-detail-header">
                <h3>{translate('page.775787f843fe')}</h3>
                <span
                  className={`severity-badge severity-${alarm.severity.toLowerCase()}`}
                  data-testid="detail-severity"
                >
                  {ALARM_SEVERITY_LABELS[alarm.severity]}
                </span>
                <span className="alarm-detail-status" data-testid="detail-status">
                  {ALARM_STATUS_LABELS[alarm.status]}
                </span>
              </div>
              <div className="detail-actions">
                <Button type="button" onClick={closeDetail}>
                  {translate('page.6c14bd7f6f9e')}
                </Button>
                <Button
                  type="button"
                  className="primary-button"
                  data-testid="alarm-acknowledge"
                  disabled={!gateAlarmAction('acknowledge', alarm.status, role).enabled || busy}
                  {...(gateAlarmAction('acknowledge', alarm.status, role).reason !== null
                    ? { title: gateAlarmAction('acknowledge', alarm.status, role).reason ?? '' }
                    : {})}
                  onClick={() => setPendingHandle('acknowledge')}
                >
                  {translate('page.b56d9ac6c5a0')}
                </Button>
                <Button
                  type="button"
                  className="danger-button"
                  data-testid="alarm-clear"
                  disabled={!gateAlarmAction('clear', alarm.status, role).enabled || busy}
                  {...(gateAlarmAction('clear', alarm.status, role).reason !== null
                    ? { title: gateAlarmAction('clear', alarm.status, role).reason ?? '' }
                    : {})}
                  onClick={() => setPendingHandle('clear')}
                >
                  {translate('page.7b15e5e8e7bd')}
                </Button>
              </div>

              <div className="detail-grid">
                <section className="detail-card" aria-label={translate('detail.alarm.source')}>
                  <h4>{translate('detail.alarm.source')}</h4>
                  <dl>
                    <dt>{translate('page.beae23e3dcec')}</dt>
                    <dd>{alarm.alarmId}</dd>
                    <dt>{translate('page.c93a7d7c6a08')}</dt>
                    <dd>
                      {alarm.code} / {alarm.category}
                    </dd>
                    <dt>{translate('device.hardwareId')}</dt>
                    <dd>{hardwareId(alarm.deviceId)}</dd>
                  </dl>
                </section>
                <section className="detail-card" aria-label={translate('detail.alarm.timeline')}>
                  <h4>{translate('detail.alarm.timeline')}</h4>
                  <dl>
                    <dt>{translate('page.51f85a78cac4')}</dt>
                    <dd>
                      <TimeText iso={alarm.detectedTime} />
                    </dd>
                    {alarm.acknowledgedBy !== null ? (
                      <>
                        <dt>{translate('page.b56d9ac6c5a0')}</dt>
                        <dd data-testid="detail-ack">
                          {alarm.acknowledgedBy}
                          {alarm.acknowledgedAt !== null ? (
                            <>
                              {' '}
                              <TimeText iso={alarm.acknowledgedAt} />
                            </>
                          ) : null}
                          {alarm.acknowledgeReason !== null ? ` — ${alarm.acknowledgeReason}` : ''}
                        </dd>
                      </>
                    ) : null}
                    {alarm.clearedAt !== null ? (
                      <>
                        <dt>{translate('page.7b15e5e8e7bd')}</dt>
                        <dd data-testid="detail-clear">
                          {alarm.clearedBy ?? translate('page.32df337af2f3')} <TimeText iso={alarm.clearedAt} />
                          {alarm.clearReason !== null ? ` — ${alarm.clearReason}` : ''}
                        </dd>
                      </>
                    ) : null}
                    {alarm.clearedAt === null ? (
                      <>
                        <dt>{translate('detail.alarm.clearedAt')}</dt>
                        <dd>—</dd>
                      </>
                    ) : null}
                  </dl>
                </section>
                <section className="detail-card" aria-label={translate('detail.alarm.observations')}>
                  <h4>{translate('detail.alarm.observations')}</h4>
                  <dl>
                    <dt>{translate('page.85b4a3ec4eed')}</dt>
                    <dd>{alarm.component ?? '—'}</dd>
                    <dt>{translate('page.aaab19f0f7c0')}</dt>
                    <dd>
                      {alarm.currentValue ?? '—'} / {alarm.threshold ?? '—'}
                      {alarm.unit !== null ? ` ${alarm.unit}` : ''}
                    </dd>
                    <dt>{translate('page.163aec9194a1')}</dt>
                    <dd>{alarm.message ?? '—'}</dd>
                    <dt>{translate('page.ead76f934c4e')}</dt>
                    <dd>{alarm.recommendedAction ?? '—'}</dd>
                  </dl>
                </section>
                <section className="detail-card" aria-label={translate('evidence.title')}>
                  <h4>{translate('evidence.title')}</h4>
                  <EvidenceImageEntry
                    sourceId={alarm.alarmId}
                    evidence={alarm.evidenceImage}
                    canRead={canReadEvidence}
                    {...(onRequestEvidenceUrl ? { requestUrl: onRequestEvidenceUrl } : {})}
                  />
                </section>
              </div>
            </div>
          ) : null}
          {alarmDetail.kind === 'loading' ? (
            <div className="detail-actions">
              <Button type="button" onClick={closeDetail}>
                {translate('common.close')}
              </Button>
            </div>
          ) : null}
        </aside>
      ) : null}

      <ConfirmDialog
        open={pendingHandle === 'acknowledge'}
        title={translate('page.a918b708faf6')}
        requireReason
        reasonLabel={translate('page.608cce36ba4b')}
        {...(alarm !== null ? { description: translate('page.2433073de9a3') + alarm.code } : {})}
        confirmText={translate('page.a918b708faf6')}
        onConfirm={(reason) => {
          if (alarm !== null)
            void runAction(() => onAcknowledge(alarm.alarmId, reason), translate('page.b56d9ac6c5a0'));
        }}
        onCancel={() => setPendingHandle(null)}
      />
      <ConfirmDialog
        open={pendingHandle === 'clear'}
        title={translate('page.53e2f828e0bd')}
        danger
        requireReason
        reasonLabel={translate('page.d8817dcb836b')}
        {...(alarm !== null ? { description: translate('page.329ee9d020a2') + alarm.code } : {})}
        confirmText={translate('page.3bc93e7a48c1')}
        onConfirm={(reason) => {
          if (alarm !== null) void runAction(() => onClear(alarm.alarmId, reason), translate('page.7b15e5e8e7bd'));
        }}
        onCancel={() => setPendingHandle(null)}
      />
    </div>
  );
}
function CommonFilterFields({
  fixedDevice,
  tab,
  draftAlarm,
  draftEvent,
  draftTamper,
  onChangeAlarm,
  onChangeEvent,
  onChangeTamper,
  siteOptions,
  deviceOptions,
}: {
  readonly fixedDevice: boolean;
  readonly tab: AlarmTab;
  readonly draftAlarm: AlarmPageUrlState['alarm'];
  readonly draftEvent: AlarmPageUrlState['event'];
  readonly draftTamper: AlarmPageUrlState['tamper'];
  readonly onChangeAlarm: (f: AlarmPageUrlState['alarm']) => void;
  readonly onChangeEvent: (f: AlarmPageUrlState['event']) => void;
  readonly onChangeTamper: (f: AlarmPageUrlState['tamper']) => void;
  readonly siteOptions: readonly (FilterOption & {
    customerId: string;
  })[];
  readonly deviceOptions: readonly (FilterOption & {
    customerId: string;
    siteId: string;
  })[];
}) {
  const draft = tab === 'alarm' ? draftAlarm : tab === 'event' ? draftEvent : draftTamper;
  const sites = siteOptions.filter((site) => !draft.customerId || site.customerId === draft.customerId);
  const devices = deviceOptions.filter(
    (device) =>
      (!draft.customerId || device.customerId === draft.customerId) &&
      (!draft.siteId || device.siteId === draft.siteId),
  );
  const patch = (key: 'siteId' | 'deviceId' | 'from' | 'to', value: string) => {
    const v = value === '' ? null : value;
    if (tab === 'alarm') onChangeAlarm({ ...draftAlarm, [key]: v });
    else if (tab === 'event') onChangeEvent({ ...draftEvent, [key]: v });
    else onChangeTamper({ ...draftTamper, [key]: v });
  };
  const patchSite = (value: string) => {
    const siteId = value === '' ? null : value;
    if (tab === 'alarm') onChangeAlarm({ ...draftAlarm, siteId, deviceId: null });
    else if (tab === 'event') onChangeEvent({ ...draftEvent, siteId, deviceId: null });
    else onChangeTamper({ ...draftTamper, siteId, deviceId: null });
  };
  const patchEnum = (key: 'severity' | 'status' | 'eventType', value: string) => {
    const v = value === '' ? null : value;
    if (key === 'severity' && tab === 'alarm') onChangeAlarm({ ...draftAlarm, severity: v as never });
    else if (key === 'severity' && tab === 'tamper') onChangeTamper({ ...draftTamper, severity: v as never });
    else if (key === 'status' && tab === 'alarm') onChangeAlarm({ ...draftAlarm, status: v as never });
    else if (key === 'eventType' && tab === 'event') onChangeEvent({ ...draftEvent, eventType: v });
    else if (key === 'eventType' && tab === 'tamper') onChangeTamper({ ...draftTamper, eventType: v });
  };
  return (
    <>
      {!fixedDevice ? (
        <>
          <div className="filter-field">
            <label htmlFor="filter-site">{translate('page.619bc67325a4')}</label>
            <select
              id="filter-site"
              data-testid="filter-site"
              value={draft.siteId ?? ''}
              onChange={(e) => patchSite(e.target.value)}
            >
              <option value="">{translate('page.778fc8f99453')}</option>
              {sites.map((site) => (
                <option key={site.value} value={site.value}>
                  {site.label}
                </option>
              ))}
            </select>
          </div>
          <div className="filter-field">
            <label htmlFor="filter-device">{translate('device.hardwareId')}</label>
            <select
              id="filter-device"
              data-testid="filter-device"
              value={draft.deviceId ?? ''}
              onChange={(e) => patch('deviceId', e.target.value)}
            >
              <option value="">{translate('page.778fc8f99453')}</option>
              {devices.map((device) => (
                <option key={device.value} value={device.value}>
                  {device.label}
                </option>
              ))}
            </select>
          </div>
        </>
      ) : null}
      {tab !== 'event' ? (
        <div className="filter-field">
          <label htmlFor="filter-severity">{translate('page.9272e8abe5ad')}</label>
          <select
            id="filter-severity"
            data-testid="filter-severity"
            value={
              (
                draft as {
                  severity: string | null;
                }
              ).severity ?? ''
            }
            onChange={(e) => patchEnum('severity', e.target.value)}
          >
            <option value="">{translate('page.778fc8f99453')}</option>
            {ALARM_SEVERITY_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {ALARM_SEVERITY_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {tab === 'alarm' ? (
        <div className="filter-field">
          <label htmlFor="filter-status">{translate('page.62e951a692ff')}</label>
          <select
            id="filter-status"
            data-testid="filter-status"
            value={draftAlarm.status ?? ''}
            onChange={(e) => patchEnum('status', e.target.value)}
          >
            <option value="">{translate('page.778fc8f99453')}</option>
            {ALARM_STATUS_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {ALARM_STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {tab !== 'alarm' ? (
        <div className="filter-field">
          <label htmlFor="filter-event-type">{translate('page.5b2d75aa54d1')}</label>
          <Input
            id="filter-event-type"
            data-testid="filter-event-type"
            value={
              (
                draft as {
                  eventType: string | null;
                }
              ).eventType ?? ''
            }
            onChange={(e) => patchEnum('eventType', e.target.value)}
          />
        </div>
      ) : null}
      <div className="filter-field">
        <label htmlFor="filter-from">{translate('page.503889d576aa')}</label>
        <Input
          id="filter-from"
          data-testid="filter-from"
          placeholder="2026-09-01T00:00:00Z"
          value={draft.from ?? ''}
          onChange={(e) => patch('from', e.target.value)}
        />
      </div>
      <div className="filter-field">
        <label htmlFor="filter-to">{translate('page.864048b32f22')}</label>
        <Input
          id="filter-to"
          data-testid="filter-to"
          placeholder="2026-09-07T00:00:00Z"
          value={draft.to ?? ''}
          onChange={(e) => patch('to', e.target.value)}
        />
      </div>
    </>
  );
}
