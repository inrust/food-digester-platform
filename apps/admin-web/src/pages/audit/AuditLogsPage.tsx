import { useDeviceIdentities } from '../devices/device-identity.js';
import { FilterBar } from '../../components/FilterBar.js';
import { Button, Input } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
/**
 * FE-15 审计日志页（/audit-logs）：按 actor/Customer/对象/动作/结果/时间筛选 +
 * 键集游标分页；详情显示脱敏前后值与 requestId。
 *
 * - 只读：页面无编辑/删除入口，API 装配仅 GET（DOM-03 append-only）；
 * - 权限：audit:read V1 仅 PlatformSuperAdmin/Auditor（Customer 角色 403，路由层已排除）；
 *   仅平台角色暴露 customerId 筛选（Customer actor 越权筛选 → 403 由服务端兜底）；
 * - 脱敏：前后值经服务端双层脱敏，前端渲染前再兜底脱敏（敏感字段恒为 [REDACTED]）；
 * - 功能边界：不展示 CloudTrail/基础设施日志。
 */
import { useState } from 'react';
import type { Role } from '@fdp/auth/browser';
import type { AuditLogSort, AuditLogSortField } from '@fdp/contracts/rest/admin-audit-sort.js';
import { CursorTable } from '../../components/CursorTable.js';
import type { CursorTableColumn } from '../../components/CursorTable.js';
import { ErrorNotice } from '../../components/ErrorNotice.js';
import { Modal } from '../../components/Modal.js';
import { DEFAULT_TIME_ZONE, TimeText } from '../../components/TimeText.js';
import { isUtcRangeOrdered, zonedDateTimeToUtcIso } from '../../components/date-time.js';
import type { AuditLogListFilter } from './audit-api.js';
import { AUDIT_RESULT_LABELS, AUDIT_RESULT_OPTIONS, formatAuditValue } from './audit-state.js';
import type { AuditDetailState, AuditLogListState, AuditLogView, AuditResult } from './types.js';
export interface AuditLogsPageProps {
  readonly role: Role;
  readonly logs: AuditLogListState;
  readonly filter: AuditLogListFilter;
  readonly onApplyFilter: (filter: AuditLogListFilter) => void;
  readonly sort: AuditLogSort;
  readonly onSort: (sort: AuditLogSort) => void;
  readonly pageNumber: number;
  readonly onLoadMore: (cursor: string) => void;
  readonly onLoadPrevious: () => void;
  readonly detail: AuditDetailState;
  readonly onSelectLog: (auditId: string) => void;
  readonly onCloseDetail: () => void;
  readonly onRefresh: () => void;
}
interface DraftFilter {
  readonly actorId: string;
  readonly customerId: string;
  readonly objectType: string;
  readonly objectId: string;
  readonly action: string;
  readonly result: AuditResult | '';
  readonly from: string;
  readonly to: string;
}
const EMPTY_DRAFT: DraftFilter = {
  actorId: '',
  customerId: '',
  objectType: '',
  objectId: '',
  action: '',
  result: '',
  from: '',
  to: '',
};
export function AuditLogsPage({
  role,
  logs,
  filter,
  onApplyFilter,
  sort,
  onSort,
  pageNumber,
  onLoadMore,
  onLoadPrevious,
  detail,
  onSelectLog,
  onCloseDetail,
  onRefresh,
}: AuditLogsPageProps) {
  const [draft, setDraft] = useState<DraftFilter>({
    ...EMPTY_DRAFT,
    actorId: filter.actorId ?? '',
    customerId: filter.customerId ?? '',
    objectType: filter.objectType ?? '',
    objectId: filter.deviceSerialNumber ?? filter.objectId ?? '',
    action: filter.action ?? '',
    result: filter.result ?? '',
  });
  // 仅平台角色可跨 Customer 筛选（Auditor 跨 Customer 只读）
  const isPlatformRole = !role.startsWith('Customer');
  const fromUtc = draft.from === '' ? null : zonedDateTimeToUtcIso(draft.from, DEFAULT_TIME_ZONE);
  const toUtc = draft.to === '' ? null : zonedDateTimeToUtcIso(draft.to, DEFAULT_TIME_ZONE);
  const fromInvalid = draft.from !== '' && fromUtc === null;
  const toInvalid = draft.to !== '' && toUtc === null;
  const rangeInvalid = !fromInvalid && !toInvalid && !isUtcRangeOrdered(fromUtc, toUtc);
  const deviceFilter = draft.objectType.trim().toLowerCase() === 'device';
  const applyFilter = () => {
    if (fromInvalid || toInvalid || rangeInvalid) return;
    onApplyFilter({
      actorId: draft.actorId.trim() === '' ? null : draft.actorId.trim(),
      customerId: isPlatformRole && draft.customerId.trim() !== '' ? draft.customerId.trim() : null,
      objectType: deviceFilter ? 'device' : draft.objectType.trim() || null,
      ...(deviceFilter
        ? { deviceSerialNumber: draft.objectId.trim() || null }
        : { objectId: draft.objectId.trim() || null }),
      action: draft.action.trim() === '' ? null : draft.action.trim(),
      result: draft.result === '' ? null : draft.result,
      from: fromUtc,
      to: toUtc,
    });
  };
  const resetFilter = () => {
    setDraft(EMPTY_DRAFT);
    onApplyFilter({});
  };
  const readyDetail = detail.kind === 'ready' ? detail.detail : null;
  const isDevice = (log: AuditLogView) => log.objectType.toLowerCase() === 'device';
  const deviceReferences = (log: AuditLogView) => [
    isDevice(log) ? log.objectId : null,
    log.actorRole === 'DEVICE' ? log.actorId : null,
  ];
  const devices = useDeviceIdentities([
    ...(logs.rows?.flatMap(deviceReferences) ?? []),
    ...(readyDetail !== null ? deviceReferences(readyDetail) : []),
  ]);
  const actorLabel = (log: AuditLogView) =>
    (log.actorRole === 'DEVICE' && log.actorId ? devices.get(log.actorId)?.serialNumber : log.actorId) ?? '—';
  const objectLabel = (log: AuditLogView) =>
    isDevice(log) ? (devices.get(log.objectId)?.serialNumber ?? '—') : log.objectId;
  const sortableColumn = (
    key: AuditLogSortField,
    header: string,
    render: CursorTableColumn<AuditLogView>['render'],
  ): CursorTableColumn<AuditLogView> => {
    const active = sort.sortBy === key;
    const nextOrder = active ? (sort.sortOrder === 'asc' ? 'desc' : 'asc') : key === 'createdAt' ? 'desc' : 'asc';
    return {
      key,
      header,
      render,
      sort: {
        ...(active ? { direction: sort.sortOrder } : {}),
        toggleLabel: translate(nextOrder === 'asc' ? 'common.sortAscending' : 'common.sortDescending', {
          column: header,
        }),
        onToggle: () => onSort({ sortBy: key, sortOrder: nextOrder }),
      },
    };
  };
  return (
    <div className="audit-logs-page" data-testid="audit-logs-page">
      <div className="page-header">
        <h3>{translate('page.7666cd43234e')}</h3>
      </div>
      <p className="field-hint">{translate('page.0ac903fad307')}</p>

      <section data-testid="audit-filter" aria-label={translate('page.dcce9a144a40')}>
        <FilterBar
          actions={
            <>
              <Button
                type="button"
                className="primary-button"
                data-testid="audit-filter-search"
                disabled={fromInvalid || toInvalid || rangeInvalid}
                onClick={applyFilter}
              >
                {translate('page.dcce9a144a40')}
              </Button>
              <Button type="button" data-testid="audit-filter-reset" onClick={resetFilter}>
                {translate('page.3d81345303ab')}
              </Button>
            </>
          }
        >
          <div className="filter-field">
            <label htmlFor="audit-filter-actor">{translate('page.6dd194b747ea')}</label>
            <Input
              id="audit-filter-actor"
              data-testid="audit-filter-actor"
              value={draft.actorId}
              onChange={(event) => setDraft({ ...draft, actorId: event.target.value })}
            />
          </div>
          {isPlatformRole ? (
            <div className="filter-field">
              <label htmlFor="audit-filter-customer">{translate('page.a20148b7e39a')}</label>
              <Input
                id="audit-filter-customer"
                data-testid="audit-filter-customer"
                value={draft.customerId}
                onChange={(event) => setDraft({ ...draft, customerId: event.target.value })}
              />
            </div>
          ) : null}
          <div className="filter-field">
            <label htmlFor="audit-filter-object-type">{translate('page.bfa3562d543a')}</label>
            <Input
              id="audit-filter-object-type"
              data-testid="audit-filter-object-type"
              value={draft.objectType}
              onChange={(event) => setDraft({ ...draft, objectType: event.target.value })}
            />
          </div>
          <div className="filter-field">
            <label htmlFor="audit-filter-object-id">
              {translate(deviceFilter ? 'device.hardwareId' : 'page.685ea0707c73')}
            </label>
            <Input
              id="audit-filter-object-id"
              data-testid="audit-filter-object-id"
              value={draft.objectId}
              onChange={(event) => setDraft({ ...draft, objectId: event.target.value })}
            />
          </div>
          <div className="filter-field">
            <label htmlFor="audit-filter-action">{translate('page.d9d9827827e1')}</label>
            <Input
              id="audit-filter-action"
              data-testid="audit-filter-action"
              value={draft.action}
              onChange={(event) => setDraft({ ...draft, action: event.target.value })}
            />
          </div>
          <div className="filter-field">
            <label htmlFor="audit-filter-result">{translate('page.0a2c91cec6c8')}</label>
            <select
              id="audit-filter-result"
              data-testid="audit-filter-result"
              value={draft.result}
              onChange={(event) =>
                setDraft({ ...draft, result: event.target.value === '' ? '' : (event.target.value as AuditResult) })
              }
            >
              <option value="">{translate('page.778fc8f99453')}</option>
              {AUDIT_RESULT_OPTIONS.map((result) => (
                <option key={result} value={result}>
                  {AUDIT_RESULT_LABELS[result]}
                </option>
              ))}
            </select>
          </div>
          <div className="filter-field">
            <label htmlFor="audit-filter-from">{translate('page.b4e119fecbac')}</label>
            <Input
              id="audit-filter-from"
              type="datetime-local"
              data-testid="audit-filter-from"
              value={draft.from}
              onChange={(event) => setDraft({ ...draft, from: event.target.value })}
            />
          </div>
          <div className="filter-field">
            <label htmlFor="audit-filter-to">{translate('page.943df5fe5a8b')}</label>
            <Input
              id="audit-filter-to"
              type="datetime-local"
              data-testid="audit-filter-to"
              value={draft.to}
              onChange={(event) => setDraft({ ...draft, to: event.target.value })}
            />
          </div>
        </FilterBar>
        {fromInvalid || toInvalid || rangeInvalid ? (
          <p className="field-hint" data-testid="audit-filter-time-error">
            {rangeInvalid
              ? translate('page.1c35c2baf9f1')
              : translate('page.19cd7110c11d') + ' ' + DEFAULT_TIME_ZONE + (' ' + translate('page.0d864b52e306'))}
          </p>
        ) : null}
      </section>

      <section data-testid="audit-list-section" aria-label={translate('page.c0aeecbe7b29')}>
        <CursorTable
          ariaLabel={translate('page.c0aeecbe7b29')}
          columns={[
            sortableColumn('createdAt', translate('page.89b4aa6364ce'), (log) => <TimeText iso={log.createdAt} />),
            sortableColumn('actorId', translate('page.ffb50d38789e'), actorLabel),
            sortableColumn('actorRole', translate('page.6b26695e4dce'), (log) => log.actorRole ?? '—'),
            sortableColumn('customerId', translate('page.f20687060126'), (log) => log.customerId ?? '—'),
            sortableColumn(
              'objectType',
              translate('page.539cb3b0a662'),
              (log) => `${log.objectType}/${objectLabel(log)}`,
            ),
            sortableColumn('action', translate('page.d9d9827827e1'), (log) => log.action),
            sortableColumn('result', translate('page.0a2c91cec6c8'), (log) => (
              <span className={log.result === 'FAILURE' ? 'severity-badge severity-major' : undefined}>
                {AUDIT_RESULT_LABELS[log.result] ?? log.result}
              </span>
            )),
            {
              key: 'actions',
              header: translate('page.f3ea6d345e2a'),
              render: (log) => (
                <Button
                  type="button"
                  data-testid={`audit-detail-${log.auditId}`}
                  onClick={() => onSelectLog(log.auditId)}
                >
                  {translate('page.4f55ee1e687f')}
                </Button>
              ),
            },
          ]}
          rows={logs.rows === null ? null : [...logs.rows]}
          rowKey={(log) => log.auditId}
          {...(logs.loading !== undefined ? { loading: logs.loading } : {})}
          {...(logs.error !== undefined ? { error: logs.error } : {})}
          {...(logs.nextCursor !== undefined ? { nextCursor: logs.nextCursor } : {})}
          hasPrevPage={logs.hasPrevPage ?? false}
          pageNumber={pageNumber}
          onNextPage={onLoadMore}
          onPrevPage={onLoadPrevious}
          onRefresh={onRefresh}
          emptyText={translate('page.4e95331245ac')}
        />
      </section>

      <Modal
        open={detail.kind !== 'none'}
        title={translate('page.18c5e1d426e6')}
        testid="audit-detail-modal"
        width={920}
        onClose={onCloseDetail}
      >
        {detail.kind === 'loading' ? (
          <div role="status" data-testid="audit-detail-loading">
            {translate('page.300ee3dee4dc')}
          </div>
        ) : null}
        {detail.kind === 'error' ? <ErrorNotice error={detail.error} /> : null}
        {readyDetail !== null ? (
          <div className="detail-stack" data-testid="audit-detail">
            <div className="detail-grid">
              <section className="detail-card" aria-label={translate('detail.audit.event')}>
                <h4>{translate('detail.audit.event')}</h4>
                <dl>
                  <dt>{translate('page.89b4aa6364ce')}</dt>
                  <dd>
                    <TimeText iso={readyDetail.createdAt} />
                  </dd>
                  <dt>{translate('page.558f09d9d926')}</dt>
                  <dd>
                    {actorLabel(readyDetail)} / {readyDetail.actorRole ?? '—'}
                  </dd>
                  <dt>{translate('page.f20687060126')}</dt>
                  <dd>{readyDetail.customerId ?? '—'}</dd>
                  <dt>{translate('page.a426465ce19a')}</dt>
                  <dd>
                    {readyDetail.objectType} / {objectLabel(readyDetail)}
                  </dd>
                  <dt>{translate('detail.audit.action')}</dt>
                  <dd>{readyDetail.action}</dd>
                  <dt>{translate('detail.audit.result')}</dt>
                  <dd>
                    <span className="detail-status-badge">
                      {AUDIT_RESULT_LABELS[readyDetail.result] ?? readyDetail.result}
                    </span>
                  </dd>
                  <dt>{translate('page.1ff9c3d00112')}</dt>
                  <dd data-testid="audit-detail-reason">{readyDetail.reason ?? '—'}</dd>
                </dl>
              </section>
              <section className="detail-card" aria-label={translate('detail.audit.trace')}>
                <h4>{translate('detail.audit.trace')}</h4>
                <dl>
                  <dt>{translate('page.80532abd24d4')}</dt>
                  <dd data-testid="audit-detail-id">{readyDetail.auditId}</dd>
                  <dt>requestId</dt>
                  <dd data-testid="audit-detail-request-id">{readyDetail.requestId ?? '—'}</dd>
                  <dt>IP</dt>
                  <dd>{readyDetail.ip ?? '—'}</dd>
                  <dt>User-Agent</dt>
                  <dd>{readyDetail.userAgent ?? '—'}</dd>
                </dl>
              </section>
            </div>
            <section className="detail-card" aria-label={translate('detail.audit.values')}>
              <h4>{translate('detail.audit.values')}</h4>
              <div className="detail-grid">
                <div className="audit-value">
                  <h5>{translate('page.504bbdd261f1')}</h5>
                  <pre
                    tabIndex={0}
                    role="region"
                    aria-label={translate('page.504bbdd261f1')}
                    data-testid="audit-detail-before"
                  >
                    {formatAuditValue(readyDetail.beforeValue)}
                  </pre>
                </div>
                <div className="audit-value">
                  <h5>{translate('page.9430f0567db6')}</h5>
                  <pre
                    tabIndex={0}
                    role="region"
                    aria-label={translate('page.9430f0567db6')}
                    data-testid="audit-detail-after"
                  >
                    {formatAuditValue(readyDetail.afterValue)}
                  </pre>
                </div>
              </div>
            </section>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
