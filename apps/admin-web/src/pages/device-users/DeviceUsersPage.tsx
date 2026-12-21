import { deviceLabel, useDeviceIdentities } from '../devices/device-identity.js';
import { Button, Input, TextArea } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
import { useRef, useState } from 'react';
import type { DeviceView } from '../devices/types.js';
import type { Role } from '@fdp/auth/browser';
import { ErrorNotice } from '../../components/ErrorNotice.js';
import { Modal } from '../../components/Modal.js';
import { TimeText } from '../../components/TimeText.js';
import { NumberText } from '../../components/LocaleValue.js';
import type { FilterOption } from '../../components/ScopeFilter.js';
import { DeviceUserAccountDetails } from './DeviceUserAccountDetails.js';
import {
  DEVICE_USER_ASSIGNMENT_STATUS_LABELS,
  DEVICE_USER_STATUS_LABELS,
  DEVICE_USER_STATUS_OPTIONS,
  canWriteDeviceUser,
  deviceUserCustomerLabel,
} from './device-user-state.js';
import type { DeviceUserDetailState, DeviceUserListItemView, DeviceUserView } from './types.js';
export interface DeviceUserFilter {
  readonly customerId: string | null;
  readonly region: string | null;
  readonly subregion: string | null;
  readonly deviceId: string | null;
  readonly status: 'ACTIVE' | 'DISABLED' | null;
  readonly keyword: string | null;
}
export const EMPTY_DEVICE_USER_FILTER: DeviceUserFilter = {
  customerId: null,
  region: null,
  subregion: null,
  deviceId: null,
  status: null,
  keyword: null,
};
export interface DeviceUserTopologyOption {
  readonly deviceId: string;
  readonly label: string;
  readonly customerId: string | null;
  readonly region: string | null;
  readonly subregion: string | null;
}
export interface DeviceUsersPageProps {
  readonly role: Role;
  readonly scopeDevice?: DeviceView;
  /** Customer 角色父级强制传入本 Customer ID（页面隐藏客户选择）。 */
  readonly fixedCustomerId?: string | null;
  readonly customerOptions: readonly FilterOption[];
  /** 权威设备目录提供的完整拓扑选项，不从当前用户结果集反推。 */
  readonly topologyOptions: readonly DeviceUserTopologyOption[];
  readonly list: {
    readonly rows: readonly DeviceUserListItemView[] | null;
    readonly loading?: boolean;
    readonly error?: unknown;
  };
  readonly appliedFilter: DeviceUserFilter;
  readonly onApplyFilter: (filter: DeviceUserFilter) => void;
  readonly onRefresh: () => void;
  readonly onRefreshDetail: () => void;
  readonly detail: DeviceUserDetailState;
  readonly onSelect: (deviceUserId: string) => void;
  readonly onCloseDetail: () => void;
  readonly onUpdate: (
    deviceUserId: string,
    input: {
      password: string;
      reason: string;
    },
  ) => Promise<DeviceUserView>;
}
type PendingModal = 'password' | null;
export function DeviceUsersPage({
  role,
  scopeDevice,
  fixedCustomerId = null,
  customerOptions,
  topologyOptions,
  list,
  appliedFilter,
  onApplyFilter,
  onRefresh,
  onRefreshDetail,
  detail,
  onSelect,
  onCloseDetail,
  onUpdate,
}: DeviceUsersPageProps) {
  const [draftFilter, setDraftFilter] = useState<DeviceUserFilter>(appliedFilter);
  const [modal, setModal] = useState<PendingModal>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const canWrite = canWriteDeviceUser(role);
  const scopedTopology = topologyOptions.filter(
    (item) => draftFilter.customerId === null || item.customerId === draftFilter.customerId,
  );
  const regions = [
    ...new Set(scopedTopology.map((item) => item.region).filter((value): value is string => value !== null)),
  ];
  const subregions = [
    ...new Set(
      scopedTopology
        .filter((item) => draftFilter.region === null || item.region === draftFilter.region)
        .map((item) => item.subregion)
        .filter((value): value is string => value !== null),
    ),
  ];
  const detailView = detail.kind === 'ready' ? detail.detail : null;
  const editable =
    canWrite &&
    detailView?.status === 'ACTIVE' &&
    detailView.role === detailView.username &&
    scopeDevice &&
    scopeDevice.lifecycleStatus !== 'Retired' &&
    detailView.assignedDeviceId === scopeDevice.id;
  const devices = useDeviceIdentities([
    ...(detailView?.assignments.map((assignment) =>
      assignment.deviceId === scopeDevice?.id ? null : assignment.deviceId,
    ) ?? []),
    ...(detailView?.syncStates?.map((state) => (state.deviceId === scopeDevice?.id ? null : state.deviceId)) ?? []),
  ]);
  const identity = (id: string) => (id === scopeDevice?.id ? scopeDevice : devices.get(id));
  const hardwareId = (id: string) => identity(id)?.serialNumber ?? '—';
  const authorizedCustomers = scopeDevice || fixedCustomerId === null ? customerOptions : [];
  const runAction = async (execute: () => Promise<unknown>, successText: string | (() => string)) => {
    // 防重复点击：在途请求直接忽略（后端 If-Match/幂等兜底）
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setModal(null);
    setActionError(null);
    setNotice(null);
    try {
      await execute();
      setNotice(typeof successText === 'string' ? successText : successText());
      onRefresh();
    } catch (err) {
      setActionError(err);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="device-users-page" data-testid="device-users-page">
      <header className="page-header">
        <h1>{translate('design.page.device-users')}</h1>
      </header>
      {scopeDevice ? (
        <p className="device-identity-text" data-testid="device-user-device-scope">
          {translate('deviceWorkbench.scope', { name: deviceLabel(scopeDevice) })}
        </p>
      ) : null}
      <p data-testid="device-account-policy" className="field-hint">
        {translate('deviceAccounts.hint')}
      </p>
      <div className="filter-bar" data-testid="device-user-filter-bar">
        {!scopeDevice ? (
          <>
            {fixedCustomerId === null ? (
              <>
                <label htmlFor="device-user-customer">{translate('page.467c1137f479')}</label>
                <select
                  id="device-user-customer"
                  data-testid="device-user-customer-filter"
                  value={draftFilter.customerId ?? ''}
                  onChange={(event) =>
                    setDraftFilter({
                      ...draftFilter,
                      customerId: event.target.value === '' ? null : event.target.value,
                    })
                  }
                >
                  <option value="">{translate('page.778fc8f99453')}</option>
                  {customerOptions.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </>
            ) : null}
            <div className="filter-field">
              <label htmlFor="device-user-region">{translate('page.406e0f8c6852')}</label>
              <select
                id="device-user-region"
                data-testid="device-user-region-filter"
                value={draftFilter.region ?? ''}
                onChange={(event) =>
                  setDraftFilter({
                    ...draftFilter,
                    region: event.target.value || null,
                    subregion: null,
                    deviceId: null,
                  })
                }
              >
                <option value="">{translate('page.778fc8f99453')}</option>
                {regions.map((region) => (
                  <option key={region} value={region}>
                    {region}
                  </option>
                ))}
              </select>
            </div>
            <div className="filter-field">
              <label htmlFor="device-user-subregion">{translate('page.ff0beacd69e2')}</label>
              <select
                id="device-user-subregion"
                data-testid="device-user-subregion-filter"
                value={draftFilter.subregion ?? ''}
                onChange={(event) =>
                  setDraftFilter({ ...draftFilter, subregion: event.target.value || null, deviceId: null })
                }
              >
                <option value="">{translate('page.778fc8f99453')}</option>
                {subregions.map((subregion) => (
                  <option key={subregion} value={subregion}>
                    {subregion}
                  </option>
                ))}
              </select>
            </div>
            <div className="filter-field">
              <label htmlFor="device-user-device">{translate('device.hardwareId')}</label>
              <select
                id="device-user-device"
                data-testid="device-user-device-filter"
                value={draftFilter.deviceId ?? ''}
                onChange={(event) => setDraftFilter({ ...draftFilter, deviceId: event.target.value || null })}
              >
                <option value="">{translate('page.778fc8f99453')}</option>
                {scopedTopology
                  .filter(
                    (item) =>
                      (draftFilter.region === null || item.region === draftFilter.region) &&
                      (draftFilter.subregion === null || item.subregion === draftFilter.subregion),
                  )
                  .map((item) => (
                    <option key={item.deviceId} value={item.deviceId}>
                      {item.label}
                    </option>
                  ))}
              </select>
            </div>
          </>
        ) : null}
        <div className="filter-field">
          <label htmlFor="device-user-status">{translate('page.62e951a692ff')}</label>
          <select
            id="device-user-status"
            data-testid="device-user-status-filter"
            value={draftFilter.status ?? ''}
            onChange={(event) =>
              setDraftFilter({
                ...draftFilter,
                status: event.target.value === '' ? null : (event.target.value as 'ACTIVE' | 'DISABLED'),
              })
            }
          >
            <option value="">{translate('page.778fc8f99453')}</option>
            {DEVICE_USER_STATUS_OPTIONS.map((status) => (
              <option key={status} value={status}>
                {DEVICE_USER_STATUS_LABELS[status]}
              </option>
            ))}
          </select>
        </div>
        <div className="filter-field">
          <label htmlFor="device-user-keyword">{translate('page.621219ff9885')}</label>
          <Input
            id="device-user-keyword"
            data-testid="device-user-keyword"
            value={draftFilter.keyword ?? ''}
            onChange={(event) => setDraftFilter({ ...draftFilter, keyword: event.target.value })}
          />
        </div>
        <Button
          type="button"
          className="primary-button"
          data-testid="device-user-search"
          onClick={() => onApplyFilter(draftFilter)}
        >
          {translate('page.dcce9a144a40')}
        </Button>
        <Button
          type="button"
          data-testid="device-user-filter-reset"
          onClick={() => {
            setDraftFilter(EMPTY_DEVICE_USER_FILTER);
            onApplyFilter(EMPTY_DEVICE_USER_FILTER);
          }}
        >
          {translate('page.3d81345303ab')}
        </Button>
      </div>

      {notice !== null ? (
        <p className="action-notice" role="status" data-testid="action-notice">
          {notice}
        </p>
      ) : null}
      {actionError !== null ? <ErrorNotice error={actionError} onRefresh={onRefresh} /> : null}

      {list.error !== undefined ? <ErrorNotice error={list.error} onRefresh={onRefresh} /> : null}
      {list.rows === null ? (
        <div role="status" data-testid="device-user-loading">
          {translate('page.300ee3dee4dc')}
        </div>
      ) : list.rows.length === 0 ? (
        <p className="empty-state" data-testid="device-user-empty">
          {translate('page.39b4bad93c4a')}
        </p>
      ) : (
        <div className="table-scroll" role="region" aria-label={translate('page.2993d42bd8c9')} tabIndex={0}>
          <table aria-label={translate('page.2993d42bd8c9')} data-testid="device-user-table">
            <thead>
              <tr>
                <th scope="col">{translate('page.a1aaf352cb07')}</th>
                <th scope="col">{translate('page.c10bbf5ddd2d')}</th>
                <th scope="col">{translate('deviceAccounts.password')}</th>
                <th scope="col">{translate('page.467c1137f479')}</th>
                <th scope="col">{translate('page.62e951a692ff')}</th>
                <th scope="col">{translate('page.08eb0e60ad1a')}</th>
                <th scope="col">{translate('page.928728223d5a')}</th>
                <th scope="col">{translate('page.093dea88c930')}</th>
                <th scope="col">{translate('page.f3ea6d345e2a')}</th>
              </tr>
            </thead>
            <tbody>
              {list.rows.map((row) => (
                <tr key={row.deviceUserId} data-testid={`device-user-row-${row.deviceUserId}`}>
                  <td>{row.username}</td>
                  <td>{row.displayName ?? '—'}</td>
                  <td>
                    {translate(
                      !row.role
                        ? 'deviceAccounts.legacy'
                        : row.passwordConfigured
                          ? 'deviceAccounts.set'
                          : 'deviceAccounts.unset',
                    )}
                  </td>
                  <td>{deviceUserCustomerLabel(row, authorizedCustomers)}</td>
                  <td>{DEVICE_USER_STATUS_LABELS[row.status]}</td>
                  <td>
                    <NumberText value={row.activeDeviceCount} />
                  </td>
                  <td>v{row.version}</td>
                  <td>
                    <TimeText iso={row.updatedAt} />
                  </td>
                  <td>
                    <Button
                      type="button"
                      data-testid={`device-user-detail-${row.deviceUserId}`}
                      onClick={() => onSelect(row.deviceUserId)}
                    >
                      {translate('page.4f55ee1e687f')}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {detail.kind === 'loading' ? (
        <div role="status" data-testid="device-user-detail-loading">
          {translate('page.300ee3dee4dc')}
        </div>
      ) : null}
      {detail.kind === 'error' ? <ErrorNotice error={detail.error} onRefresh={onRefreshDetail} /> : null}

      {detailView !== null ? (
        <aside
          className="device-user-detail detail-stack"
          data-testid="device-user-detail"
          aria-label={translate('page.eac30b08be59')}
        >
          <header className="page-header">
            <h3>{translate('page.eac30b08be59')}</h3>
          </header>
          <DeviceUserAccountDetails user={detailView} authorizedCustomers={authorizedCustomers} />

          <section className="detail-card" aria-label={translate('page.f3ea6d345e2a')}>
            <h4>{translate('page.f3ea6d345e2a')}</h4>
            <div className="detail-actions">
              <Button type="button" data-testid="device-user-detail-refresh" onClick={onRefreshDetail}>
                {translate('detail.deviceUser.refresh')}
              </Button>
              <Button type="button" onClick={onCloseDetail}>
                {translate('page.6c14bd7f6f9e')}
              </Button>
              {editable ? (
                <Button
                  type="button"
                  data-testid="device-user-password-reset"
                  disabled={busy}
                  onClick={() => setModal('password')}
                >
                  {translate(detailView.passwordConfigured ? 'page.7e422146dd5b' : 'deviceAccounts.setup')}
                </Button>
              ) : null}
            </div>
          </section>

          <section
            className="detail-card"
            data-testid="device-user-assignments"
            aria-label={translate('page.c9a07e5c1fbd')}
          >
            <h4>{translate('page.c9a07e5c1fbd')}</h4>
            {detailView.assignments.length === 0 ? (
              <p className="empty-state" data-testid="assignments-empty">
                {translate('page.6364e9edd026')}
              </p>
            ) : (
              <div className="table-scroll" role="region" aria-label={translate('page.c9a07e5c1fbd')} tabIndex={0}>
                <table aria-label={translate('page.c9a07e5c1fbd')}>
                  <thead>
                    <tr>
                      <th scope="col">{translate('device.hardwareId')}</th>
                      <th scope="col">{translate('page.62e951a692ff')}</th>
                      <th scope="col">{translate('page.af2cdb23eed1')}</th>
                      <th scope="col">{translate('page.cca320a7ae9a')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detailView.assignments.map((a) => (
                      <tr key={a.assignmentId} data-testid={`user-assignment-${a.assignmentId}`}>
                        <td>{hardwareId(a.deviceId)}</td>
                        <td>{DEVICE_USER_ASSIGNMENT_STATUS_LABELS[a.status] ?? a.status}</td>
                        <td>
                          <TimeText iso={a.assignedAt} />
                        </td>
                        <td>{a.revokedAt !== null ? <TimeText iso={a.revokedAt} /> : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <section
            className="detail-card detail-stack"
            data-testid="device-user-sync-states"
            aria-label={translate('page.1338e028c94c')}
          >
            <header>
              <h4>{translate('page.969bc1b6280a')}</h4>
              <p className="field-hint">{translate('page.5db8e7715b3a')}</p>
            </header>
            {(detailView.syncStates ?? []).length === 0 ? (
              <p className="empty-state">{translate('page.920160f6e04d')}</p>
            ) : (
              (detailView.syncStates ?? []).map((state) => (
                <section
                  className="device-user-sync-entry detail-stack"
                  key={state.deviceId}
                  data-testid={`user-sync-${state.deviceId}`}
                  aria-label={hardwareId(state.deviceId)}
                >
                  <h5>
                    <span>{translate('device.hardwareId')}</span> {hardwareId(state.deviceId)}
                  </h5>
                  <div className="detail-grid">
                    <section className="detail-card" aria-label={translate('page.590a52b9ae48')}>
                      <h5>{translate('page.590a52b9ae48')}</h5>
                      <dl>
                        <dt>{translate('page.1e6d17c65416')}</dt>
                        <dd>
                          {state.entityVersion === null ? translate('page.eb89a5e85f07') : `v${state.entityVersion}`}
                        </dd>
                        <dt>{translate('page.62e951a692ff')}</dt>
                        <dd>
                          <span className="detail-status-badge">
                            {translate(`detail.deviceUser.notice.${state.notificationStatus}`)}
                          </span>
                        </dd>
                        <dt>{translate('detail.deviceUser.publishedAt')}</dt>
                        <dd>
                          {state.notificationPublishedAt ? <TimeText iso={state.notificationPublishedAt} /> : '—'}
                        </dd>
                      </dl>
                    </section>
                    <section className="detail-card" aria-label={translate('detail.deviceUser.confirmation')}>
                      <h5>{translate('detail.deviceUser.confirmation')}</h5>
                      <dl>
                        <dt>{translate('page.d8ba8ff705e9')}</dt>
                        <dd>
                          {state.snapshotStatus === 'NOT_SERVED'
                            ? translate('page.e630360276ef')
                            : (state.snapshotStatus === 'ACKNOWLEDGED'
                                ? translate('page.1086959ccc94')
                                : translate('page.4f75a1dce29f')) +
                              (state.deliveredEntityVersion === null ? '' : ` v${state.deliveredEntityVersion}`)}
                          {state.snapshotServedAt ? (
                            <>
                              {' '}
                              · <TimeText iso={state.snapshotServedAt} />
                            </>
                          ) : null}
                        </dd>
                        <dt>{translate('detail.deviceUser.lastSyncAt')}</dt>
                        <dd>
                          {state.deviceReportedLastSyncAt ? <TimeText iso={state.deviceReportedLastSyncAt} /> : '—'}
                        </dd>
                        <dt>{translate('detail.deviceUser.applyStatus')}</dt>
                        <dd data-testid="device-user-apply-status">
                          {state.deviceApplyStatus === 'NOT_REPORTED'
                            ? translate('detail.deviceUser.notReported')
                            : state.deviceApplyStatus}
                        </dd>
                      </dl>
                    </section>
                  </div>
                </section>
              ))
            )}
          </section>
        </aside>
      ) : null}

      {editable && detailView ? (
        <Modal
          open={modal === 'password'}
          title={
            translate(detailView.passwordConfigured ? 'page.3073ed66a690' : 'deviceAccounts.setup') +
            ' · ' +
            detailView.username
          }
          testid="device-user-password-dialog"
          onClose={() => setModal(null)}
        >
          <p>{deviceLabel(scopeDevice)}</p>
          <PasswordResetForm
            key={detailView.deviceUserId}
            busy={busy}
            onSubmit={(password, reason) =>
              void runAction(
                () => onUpdate(detailView.deviceUserId, { password, reason }),
                translate('page.2a4dfcd4b8bf'),
              )
            }
          />
        </Modal>
      ) : null}
    </div>
  );
}
function PasswordResetForm({
  busy,
  onSubmit,
}: {
  readonly busy: boolean;
  readonly onSubmit: (password: string, reason: string) => void;
}) {
  const [password, setPassword] = useState('');
  const [reason, setReason] = useState('');
  const reasonTrimmed = reason.trim();
  return (
    <div data-testid="device-user-password-form">
      <p className="field-hint">{translate('page.907970494838')}</p>
      <div className="dialog-field">
        <label htmlFor="reset-password">{translate('page.d22c9c008539')}</label>
        <Input
          id="reset-password"
          type="password"
          autoComplete="new-password"
          maxLength={1024}
          data-testid="reset-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </div>
      <div className="dialog-field">
        <label htmlFor="reset-reason">{translate('page.935f3e28f6f2')}</label>
        <TextArea
          id="reset-reason"
          maxLength={500}
          data-testid="reset-reason"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
      <div className="dialog-actions">
        <Button
          type="button"
          className="danger-button"
          data-testid="reset-submit"
          disabled={busy || !password.trim() || !reasonTrimmed}
          onClick={() => {
            onSubmit(password, reasonTrimmed);
            // 提交后立即清空，不回显
            setPassword('');
          }}
        >
          {translate('page.30a6079ce340')}
        </Button>
      </div>
    </div>
  );
}
