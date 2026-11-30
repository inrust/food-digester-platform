import { deviceLabel, useDeviceIdentities } from '../devices/device-identity.js';
import { Button, Input } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
/**
 * FE-17 合约详情页（/contracts/detail）：合约信息、动作矩阵（编辑/激活/续约/终止）、
 * 关联设备表（Region/Subregion/Site/ID/别名/四轴状态/固件 + 租期展示值）、绑定/解绑与关联历史。
 *
 * - 所有写操作携带 version（If-Match 乐观锁）+ 强制原因；contract:write 仅 PlatformSuperAdmin；
 * - DEC-007：合约状态与 License 授权状态并列展示且标签不同（“合约状态” vs “授权状态”）；
 *   解绑不撤销 License——前端不得擅自变更 License 展示，仅提示服务端权威；
 * - 设备仅从 eligible 列表选择（绑定 Modal 实时加载）；重叠租期/跨 Customer/重复关联 → 409 呈现；
 * - contact 最小权限：Auditor 视图为 null（显示“最小权限不可见”），不伪造。
 */
import { displayContractDate } from '@fdp/contracts/domain/contract-business-date.js';
import { useRef, useState } from 'react';
import type { Role } from '@fdp/auth/browser';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { ErrorNotice } from '../../components/ErrorNotice.js';
import { FourAxisBadges } from '../../components/FourAxisBadge.js';
import { Modal } from '../../components/Modal.js';
import { TimeText } from '../../components/TimeText.js';
import { LicenseSummary } from '../licenses/LicenseSummary.js';
import type { DeviceLicenseSummaryView } from '../devices/types.js';
import {
  ASSOCIATION_STATUS_LABELS,
  CONTRACT_STATUS_LABELS,
  formatServicePeriod,
  gateContractAction,
  canWriteContracts,
  validateContractForm,
  validateRenew,
} from './contract-state.js';
import type { ContractFormDraft } from './contract-state.js';
import { ContractSites, type ContractSiteInput } from './ContractSites.js';
import type { SiteView } from '../sites/types.js';
import type { ContractBindingScope, ContractUpdateInput, NextContractTermInput } from './contracts-api.js';
import type {
  AvailableDeviceView,
  ContractDeviceAssociationView,
  ContractDeviceDetailView,
  ContractView,
} from './types.js';
export interface ContractDetailPageProps {
  readonly role: Role;
  readonly contract: ContractView | null;
  readonly contractError?: unknown;
  /** 客户目录解析名（缺省显示 customerId）。 */
  readonly customerName?: string | null;
  readonly devices: {
    readonly rows: readonly ContractDeviceDetailView[] | null;
    readonly error?: unknown;
  };
  readonly associations: readonly ContractDeviceAssociationView[] | null;
  readonly associationsError?: unknown;
  /** 每设备 License 摘要（独立授权轴；DEC-007 并列展示，不联动修改）。 */
  readonly licenses?: Readonly<Record<string, DeviceLicenseSummaryView | null>>;
  readonly licenseError?: unknown;
  readonly onListSites: (contractId: string) => Promise<readonly SiteView[]>;
  readonly onCreateSite?: ((input: ContractSiteInput) => Promise<SiteView>) | undefined;
  readonly onListAvailable: (
    scope?: ContractBindingScope | { readonly continuation: true },
  ) => Promise<readonly AvailableDeviceView[]>;
  readonly onEdit: (input: ContractUpdateInput, version: number) => Promise<ContractView>;
  readonly onActivate: (reason: string, version: number) => Promise<ContractView>;
  readonly onRenew: (
    newEndDate: string,
    reason: string,
    version: number,
    next?: NextContractTermInput,
  ) => Promise<ContractView>;
  readonly onTerminate: (reason: string, version: number) => Promise<ContractView>;
  readonly onBind: (
    deviceIds: readonly string[],
    reason: string,
    scope?: ContractBindingScope,
  ) => Promise<readonly string[]>;
  readonly onUnbind: (
    ids: readonly string[],
    reason: string,
    useAssociationIds?: boolean,
  ) => Promise<readonly string[]>;
  readonly fromDeviceGroups?: boolean;
  readonly onBack: () => void;
  readonly onRefresh: () => void;
}
type ConfirmTarget =
  | {
      readonly kind: 'activate';
    }
  | {
      readonly kind: 'terminate';
    }
  | {
      readonly kind: 'unbind';
      readonly ids: readonly string[];
    };
export function ContractDetailPage({
  role,
  contract,
  contractError,
  customerName,
  devices,
  associations,
  associationsError,
  licenses,
  licenseError,
  onListAvailable,
  onListSites,
  onCreateSite,
  onEdit,
  onActivate,
  onRenew,
  onTerminate,
  onBind,
  onUnbind,
  fromDeviceGroups,
  onBack,
  onRefresh,
}: ContractDetailPageProps) {
  const associatedDeviceSection = useRef<HTMLElement>(null);
  const backLabel = translate(fromDeviceGroups ? 'contract.backToDeviceGroups' : 'page.11d024154013');
  const knownHardwareIds = new Map(devices.rows?.map(({ device }) => [device.deviceId, device.serialNumber]));
  const associatedDevices = useDeviceIdentities(
    associations?.map(({ deviceId }) => (knownHardwareIds.has(deviceId) ? null : deviceId)) ?? [],
  );
  const [editDraft, setEditDraft] = useState<ContractFormDraft | null>(null);
  const [editReason, setEditReason] = useState('');
  const [renewEndDate, setRenewEndDate] = useState<string | null>(null);
  const [renewReason, setRenewReason] = useState('');
  const [renewStartDate, setRenewStartDate] = useState('');
  const [renewDevices, setRenewDevices] = useState<readonly string[]>([]);
  const [renewCandidates, setRenewCandidates] = useState<readonly AvailableDeviceView[] | null>(null);
  const [renewCandidatesError, setRenewCandidatesError] = useState<{ error: unknown } | null>(null);
  const renewRequest = useRef(0);
  const [bindSite, setBindSite] = useState('');
  const [bindTerm, setBindTerm] = useState('');
  const [confirm, setConfirm] = useState<ConfirmTarget | null>(null);
  const [bindOpen, setBindOpen] = useState(false);
  const [available, setAvailable] = useState<readonly AvailableDeviceView[] | null>(null);
  const [availableFailure, setAvailableFailure] = useState<{ error: unknown } | null>(null);
  const availableRequest = useRef(0);
  const [bindSelected, setBindSelected] = useState<readonly string[]>([]);
  const [bindReason, setBindReason] = useState('');
  const [unbindSelected, setUnbindSelected] = useState<readonly string[]>([]);
  const [actionError, setActionError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const runAction = async (execute: () => Promise<string>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setActionError(null);
    try {
      setNotice(await execute());
      setConfirm(null);
      onRefresh();
    } catch (err) {
      setActionError(err);
      setConfirm(null);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  if (contractError !== undefined) {
    return (
      <div className="contract-detail-page" data-testid="contract-detail-page">
        <Button type="button" data-testid="contract-detail-back" onClick={onBack}>
          {backLabel}
        </Button>
        <ErrorNotice error={contractError} onRefresh={onRefresh} />
      </div>
    );
  }
  if (contract === null) {
    return (
      <div className="contract-detail-page" data-testid="contract-detail-page" role="status">
        {translate('page.300ee3dee4dc')}
      </div>
    );
  }
  const status = contract.derivedStatus;
  const resign = contract.siteScoped === true && status === 'TERMINATED';
  const gate = (action: Parameters<typeof gateContractAction>[0]) => {
    if (canWriteContracts(role) && contract.siteScoped) {
      if (resign && (action === 'renew' || action === 'edit')) return null;
      if (status === 'DRAFT' && action === 'unbind') return null;
    }
    return gateContractAction(action, status, role);
  };
  const bindableTerms = (contract.terms ?? []).filter(
    (term) => term.status !== 'TERMINATED' && Date.parse(term.endAt) > Date.now(),
  );
  const loadRenewCandidates = () => {
    const request = ++renewRequest.current;
    setRenewCandidates(null);
    setRenewCandidatesError(null);
    void onListAvailable({ continuation: true }).then(
      (candidates) => {
        if (request === renewRequest.current) setRenewCandidates(candidates);
      },
      (error: unknown) => {
        if (request === renewRequest.current) setRenewCandidatesError({ error });
      },
    );
  };
  const closeRenew = () => {
    renewRequest.current += 1;
    setRenewEndDate(null);
  };
  const startDate = displayContractDate(contract.startAt, 'start');
  const endDate = displayContractDate(contract.endAt, 'end');
  const editFieldErrors = editDraft !== null ? validateContractForm(editDraft, contract) : null;
  const needsStart = contract.siteScoped && (resign || status === 'EXPIRED');
  const renewError =
    renewEndDate === null
      ? null
      : (needsStart && !renewStartDate) ||
          (contract.siteScoped && renewStartDate && (!renewEndDate || renewEndDate < renewStartDate))
        ? translate('contract.termStartRequired')
        : contract.siteScoped && renewStartDate
          ? null
          : validateRenew(renewEndDate, contract.endAt);
  const closeBind = () => {
    availableRequest.current += 1;
    setBindOpen(false);
  };
  const loadAvailable = (scope?: ContractBindingScope) => {
    const request = ++availableRequest.current;
    setAvailable(null);
    setAvailableFailure(null);
    if (contract.siteScoped && !scope) return;
    void onListAvailable(scope).then(
      (devices) => {
        if (request === availableRequest.current) setAvailable(devices);
      },
      (err: unknown) => {
        if (request === availableRequest.current) setAvailableFailure({ error: err });
      },
    );
  };
  const openBind = () => {
    setBindOpen(true);
    setActionError(null);
    setBindSelected([]);
    setBindReason('');
    setBindSite('');
    setBindTerm(bindableTerms[0]?.termId ?? '');
    loadAvailable();
  };
  const submitEdit = () =>
    runAction(async () => {
      if (editDraft === null || editFieldErrors !== null) return '';
      const input: ContractUpdateInput = {
        name: editDraft.name.trim(),
        contact: editDraft.contact.trim() === '' ? null : editDraft.contact.trim(),
        reason: editReason.trim(),
        ...(status === 'DRAFT' && editDraft.startDate !== startDate ? { startDate: editDraft.startDate } : {}),
        ...(status === 'DRAFT' && editDraft.endDate !== endDate ? { endDate: editDraft.endDate } : {}),
      };
      await onEdit(input, contract.version);
      setEditDraft(null);
      setEditReason('');
      return translate('page.d23dcff81ad3');
    });
  const submitRenew = () =>
    runAction(async () => {
      if (renewEndDate === null || renewError !== null) return '';
      await onRenew(
        renewEndDate,
        renewReason.trim(),
        contract.version,
        contract.siteScoped
          ? {
              ...(renewStartDate ? { newStartDate: renewStartDate } : {}),
              ...(resign ? { resign: true } : {}),
              deviceIds: renewDevices,
            }
          : undefined,
      );
      setRenewEndDate(null);
      setRenewReason('');
      return translate('page.58d9c1174d71');
    });
  const submitConfirm = (reason: string) =>
    runAction(async () => {
      if (confirm === null) return '';
      if (confirm.kind === 'activate') {
        await onActivate(reason, contract.version);
        return translate('page.fb102df42b45');
      }
      if (confirm.kind === 'terminate') {
        await onTerminate(reason, contract.version);
        return translate('page.4756cd8c8d38');
      }
      const unbound = await onUnbind(confirm.ids, reason, contract.siteScoped);
      setUnbindSelected([]);
      return translate('page.5a10408b3625') + ' ' + unbound.length + (' ' + translate('page.c03d33d5de04'));
    });
  const submitBind = () =>
    runAction(async () => {
      if (bindSelected.length === 0) return '';
      const bound = await onBind(
        bindSelected,
        bindReason.trim(),
        bindSite ? { siteId: bindSite, ...(bindTerm ? { termId: bindTerm } : {}) } : undefined,
      );
      closeBind();
      return translate('page.1efeec44018f') + ' ' + bound.length + (' ' + translate('page.ff58c8e551d7'));
    });
  return (
    <div className="contract-detail-page detail-stack" data-testid="contract-detail-page">
      <div className="page-header">
        <Button type="button" data-testid="contract-detail-back" onClick={onBack}>
          {backLabel}
        </Button>
        <h3>
          {translate('page.d21ae30b3f47')}
          {contract.contractNumber}
        </h3>
        <Button
          type="button"
          data-testid="contract-view-associated-devices"
          onClick={() => associatedDeviceSection.current?.focus()}
        >
          {translate('contract.viewAssociatedDevices')}
        </Button>
      </div>

      {notice !== null ? (
        <p className="action-notice" role="status" data-testid="action-notice">
          {notice}
        </p>
      ) : null}
      {actionError !== null && editDraft === null && renewEndDate === null && !bindOpen ? (
        <ErrorNotice error={actionError} onRefresh={onRefresh} />
      ) : null}

      <div className="detail-grid">
        <section className="detail-card" data-testid="contract-summary" aria-label={translate('page.82fe9340d299')}>
          <h4>{translate('page.82fe9340d299')}</h4>
          <dl>
            <dt>{translate('page.e732638998ba')}</dt>
            <dd>{contract.contractNumber}</dd>
            <dt>{translate('page.eec5002799b1')}</dt>
            <dd>{contract.name}</dd>
            <dt>{translate('page.b6ee2af15cf5')}</dt>
            <dd data-testid="contract-detail-status">
              <span className="detail-status-badge">{CONTRACT_STATUS_LABELS[status]}</span>
            </dd>
            <dt>{translate('page.20de4a0b3abc')}</dt>
            <dd data-testid="contract-detail-version">v{contract.version}</dd>
            <dt>{translate('page.fcbd0932929e')}</dt>
            <dd>
              {contract.createdBy} · <TimeText iso={contract.createdAt} />
            </dd>
            <dt>{translate('page.d9db02d07adb')}</dt>
            <dd>
              <TimeText iso={contract.updatedAt} />
            </dd>
          </dl>
        </section>
        <section className="detail-card" aria-label={translate('page.1789ad816f47')}>
          <h4>{translate('page.1789ad816f47')}</h4>
          <dl>
            <dt>{translate('detail.contract.startDate')}</dt>
            <dd>
              <time dateTime={startDate}>{startDate}</time>
            </dd>
            <dt>{translate('detail.contract.endDate')}</dt>
            <dd>
              <time dateTime={endDate}>{endDate}</time>
            </dd>
          </dl>
        </section>
        <section className="detail-card" aria-label={translate('detail.contract.customer')}>
          <h4>{translate('detail.contract.customer')}</h4>
          <dl>
            <dt>{translate('page.f20687060126')}</dt>
            <dd data-testid="contract-detail-customer">{customerName ?? contract.customerId}</dd>
            <dt>{translate('page.60beedc8f22b')}</dt>
            <dd data-testid="contract-detail-contact">{contract.contact ?? translate('page.10e96b649498')}</dd>
          </dl>
        </section>
      </div>

      {contract.siteScoped ? (
        <>
          <section className="detail-card" aria-label={translate('contract.ownedSites')}>
            <h4>{translate('contract.ownedSites')}</h4>
            <ContractSites
              key={contract.contractId}
              contractId={contract.contractId}
              onList={onListSites}
              onCreate={canWriteContracts(role) && !resign ? onCreateSite : undefined}
            />
          </section>
          <section className="detail-card" data-testid="contract-terms" aria-label={translate('contract.terms')}>
            <h4>{translate('contract.terms')}</h4>
            <ul>
              {contract.terms?.map((term) => (
                <li key={term.termId} data-testid={`contract-term-${term.termId}`}>
                  <strong>
                    {displayContractDate(term.startAt, 'start')} – {displayContractDate(term.endAt, 'end')}
                  </strong>
                  {' · '}
                  {translate(
                    term.status === 'DRAFT'
                      ? 'contract.termDraft'
                      : term.status === 'TERMINATED'
                        ? 'contract.termTerminated'
                        : 'contract.termSigned',
                  )}
                  {term.terminatedAt ? (
                    <p>
                      <TimeText iso={term.terminatedAt} /> · {term.terminationReason}
                    </p>
                  ) : null}
                  {term.customerName ? (
                    <p>
                      {term.customerName}
                      {term.contact ? ` · ${term.contact}` : ''}
                    </p>
                  ) : null}
                  {term.sites ? (
                    <ul>
                      {term.sites.map((site) => (
                        <li key={site.id}>
                          {[site.name, site.region, site.subregion, site.address].filter(Boolean).join(' · ')}
                        </li>
                      ))}
                    </ul>
                  ) : term.status !== 'DRAFT' ? (
                    <p>{translate('contract.snapshotUnavailable')}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}

      <section className="detail-card" aria-label={translate('page.f3ea6d345e2a')}>
        <h4>{translate('page.f3ea6d345e2a')}</h4>
        <div className="action-row">
          <Button
            type="button"
            data-testid="contract-edit-open"
            disabled={busy || gate('edit') !== null}
            {...(gate('edit') !== null ? { title: gate('edit') ?? '' } : {})}
            onClick={() => {
              setActionError(null);
              setEditDraft({
                contractNumber: contract.contractNumber,
                name: contract.name,
                customerId: contract.customerId,
                contact: contract.contact ?? '',
                startDate,
                endDate,
              });
              setEditReason('');
            }}
          >
            {translate('page.a7f814c0a40d')}
          </Button>
          <Button
            type="button"
            data-testid="contract-activate-open"
            disabled={busy || gate('activate') !== null}
            {...(gate('activate') !== null ? { title: gate('activate') ?? '' } : {})}
            onClick={() => setConfirm({ kind: 'activate' })}
          >
            {translate('page.4c25820818d6')}
          </Button>
          <Button
            type="button"
            data-testid="contract-renew-open"
            disabled={busy || gate('renew') !== null}
            {...(gate('renew') !== null ? { title: gate('renew') ?? '' } : {})}
            onClick={() => {
              setActionError(null);
              setRenewEndDate('');
              setRenewReason('');
              setRenewStartDate('');
              setRenewDevices([]);
              if (contract.siteScoped) loadRenewCandidates();
            }}
          >
            {translate(resign ? 'contract.resign' : 'page.f7d3735c18eb')}
          </Button>
          <Button
            type="button"
            className="danger-button"
            data-testid="contract-terminate-open"
            disabled={busy || gate('terminate') !== null}
            {...(gate('terminate') !== null ? { title: gate('terminate') ?? '' } : {})}
            onClick={() => setConfirm({ kind: 'terminate' })}
          >
            {translate('page.2eee5759c39c')}
          </Button>
        </div>
      </section>

      <section
        ref={associatedDeviceSection}
        tabIndex={-1}
        className="detail-card"
        data-testid="contract-devices-table"
        aria-label={translate('page.b113e4704c10')}
      >
        <div className="page-header">
          <h4>{translate('page.b113e4704c10')}</h4>
          <span className="action-row">
            <Button
              type="button"
              data-testid="contract-bind-open"
              disabled={busy || gate('bind') !== null}
              {...(gate('bind') !== null ? { title: gate('bind') ?? '' } : {})}
              onClick={openBind}
            >
              {translate('page.b113e4704c10')}
            </Button>
            <Button
              type="button"
              className="danger-button"
              data-testid="contract-unbind-open"
              disabled={busy || unbindSelected.length === 0 || gate('unbind') !== null}
              {...(gate('unbind') !== null ? { title: gate('unbind') ?? '' } : {})}
              onClick={() => setConfirm({ kind: 'unbind', ids: unbindSelected })}
            >
              {translate('page.39bd5faf0fb5')}
            </Button>
          </span>
        </div>
        {devices.error !== undefined ? <ErrorNotice error={devices.error} onRefresh={onRefresh} /> : null}
        {licenseError !== undefined ? <ErrorNotice error={licenseError} onRefresh={onRefresh} /> : null}
        {devices.rows === null ? (
          <div role="status">{translate('page.300ee3dee4dc')}</div>
        ) : devices.rows.length === 0 ? (
          <p className="empty-state" data-testid="contract-devices-empty">
            {translate('page.d05230204feb')}
          </p>
        ) : (
          <div
            className="table-scroll contract-detail-table contract-detail-table--devices"
            tabIndex={0}
            role="region"
            aria-label={translate('page.c6ba0d8ee216')}
          >
            <table aria-label={translate('page.c6ba0d8ee216')}>
              <thead>
                <tr>
                  <th scope="col">{translate('page.70b208202ce5')}</th>
                  <th scope="col">{translate('device.hardwareId')}</th>
                  <th scope="col">{translate('page.ec537c546d90')}</th>
                  <th scope="col">{translate('page.17fc93c9cdbb')}</th>
                  <th scope="col">{translate('page.e1973949d60a')}</th>
                  <th scope="col">{translate('page.619bc67325a4')}</th>
                  <th scope="col">{translate('page.d6ee5acd60f7')}</th>
                  <th scope="col">{translate('page.257e4bf4b3df')}</th>
                  <th scope="col">{translate('page.862d3ff54bf1')}</th>
                  <th scope="col">{translate('page.87d24fa26e57')}</th>
                </tr>
              </thead>
              <tbody>
                {devices.rows.map(({ association, device }) => {
                  const selectionId = contract.siteScoped ? association.associationId : device.deviceId;
                  return (
                    <tr key={association.associationId}>
                      <td>
                        {association.status === 'ACTIVE' ? (
                          <Input
                            type="checkbox"
                            aria-label={translate('page.70b208202ce5') + ' ' + device.serialNumber}
                            data-testid={`contract-unbind-check-${selectionId}`}
                            checked={unbindSelected.includes(selectionId)}
                            onChange={(event) =>
                              setUnbindSelected(
                                event.target.checked
                                  ? [...unbindSelected, selectionId]
                                  : unbindSelected.filter((id) => id !== selectionId),
                              )
                            }
                          />
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>{device.serialNumber}</td>
                      <td>{device.alias ?? '—'}</td>
                      <td>{device.site?.region ?? '—'}</td>
                      <td>{device.site?.subregion ?? '—'}</td>
                      <td>{device.site?.name ?? '—'}</td>
                      <td>{device.firmwareVersion ?? '—'}</td>
                      <td>
                        <span data-testid={`contract-device-axes-${device.deviceId}`}>
                          <FourAxisBadges
                            status={{
                              connectivity: device.connectivity,
                              lifecycle: device.lifecycleStatus,
                              operational: device.operationalStatus,
                              license: device.licenseStatus,
                            }}
                          />
                        </span>
                      </td>
                      <td>
                        <LicenseSummary summary={licenses?.[device.deviceId] ?? null} />
                      </td>
                      <td>
                        {formatServicePeriod(association.validFrom, association.validTo)}（
                        {ASSOCIATION_STATUS_LABELS[association.status] ?? association.status}）
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="detail-card" data-testid="contract-associations" aria-label={translate('page.79d0d3a35e71')}>
        <h4>{translate('page.79d0d3a35e71')}</h4>
        {associationsError !== undefined ? (
          <ErrorNotice error={associationsError} />
        ) : associations === null ? (
          <div role="status">{translate('page.300ee3dee4dc')}</div>
        ) : associations.length === 0 ? (
          <p className="empty-state">{translate('page.f4d45621b3d2')}</p>
        ) : (
          <div
            className="table-scroll contract-detail-table"
            tabIndex={0}
            role="region"
            aria-label={translate('page.b7fed88bb343')}
          >
            <table aria-label={translate('page.b7fed88bb343')}>
              <thead>
                <tr>
                  <th scope="col">{translate('device.hardwareId')}</th>
                  <th scope="col">{translate('page.a70a15135c37')}</th>
                  {contract.siteScoped ? <th scope="col">{translate('contract.terms')}</th> : null}
                  <th scope="col">{translate('page.62e951a692ff')}</th>
                  <th scope="col">{translate('page.fcbd0932929e')}</th>
                  <th scope="col">{translate('page.76b9880829e0')}</th>
                </tr>
              </thead>
              <tbody>
                {associations.map((association) => {
                  const term = contract.terms?.find((candidate) => candidate.termId === association.termId);
                  const site = term?.sites?.find((candidate) => candidate.id === association.siteId);
                  return (
                    <tr key={association.associationId}>
                      <td>
                        {knownHardwareIds.get(association.deviceId) ??
                          associatedDevices.get(association.deviceId)?.serialNumber ??
                          '—'}
                      </td>
                      <td>{formatServicePeriod(association.validFrom, association.validTo)}</td>
                      {contract.siteScoped ? (
                        <td>
                          {term ? displayContractDate(term.startAt, 'start') : '—'}
                          {site ? ` · ${site.name}` : ''}
                        </td>
                      ) : null}
                      <td>{ASSOCIATION_STATUS_LABELS[association.status] ?? association.status}</td>
                      <td>
                        <TimeText iso={association.createdAt} />
                      </td>
                      <td>{association.endedAt !== null ? <TimeText iso={association.endedAt} /> : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Modal
        open={editDraft !== null}
        title={translate('page.fe80a0e9972c')}
        testid="contract-edit-form"
        onClose={() => setEditDraft(null)}
      >
        {editDraft !== null ? (
          <div>
            {actionError !== null ? <ErrorNotice error={actionError} /> : null}
            <p className="field-hint">
              If-Match：v{contract.version}
              {translate('page.700f6ff8900c')}
            </p>
            <div className="dialog-field">
              <label htmlFor="contract-edit-name">{translate('page.eec5002799b1')}</label>
              <Input
                id="contract-edit-name"
                data-testid="contract-edit-name"
                maxLength={200}
                value={editDraft.name}
                onChange={(event) => setEditDraft({ ...editDraft, name: event.target.value })}
              />
            </div>
            <div className="dialog-field">
              <label htmlFor="contract-edit-contact">{translate('page.60beedc8f22b')}</label>
              <Input
                id="contract-edit-contact"
                data-testid="contract-edit-contact"
                maxLength={200}
                value={editDraft.contact}
                onChange={(event) => setEditDraft({ ...editDraft, contact: event.target.value })}
              />
            </div>
            {status === 'DRAFT' ? (
              <div className="dialog-field">
                <label htmlFor="contract-edit-start">{translate('page.0ed8daddc54b')}</label>
                <Input
                  id="contract-edit-start"
                  data-testid="contract-edit-start"
                  type="date"
                  value={editDraft.startDate}
                  onChange={(event) => setEditDraft({ ...editDraft, startDate: event.target.value })}
                />
                <label htmlFor="contract-edit-end">{translate('page.a1bf0b770919')}</label>
                <Input
                  id="contract-edit-end"
                  data-testid="contract-edit-end"
                  type="date"
                  value={editDraft.endDate}
                  onChange={(event) => setEditDraft({ ...editDraft, endDate: event.target.value })}
                />
                <p className="field-hint">{translate('contract.dateBasis')}</p>
              </div>
            ) : null}
            {editFieldErrors !== null && editFieldErrors['period'] !== undefined ? (
              <p className="field-hint" data-testid="contract-edit-error-period">
                {editFieldErrors['period']}
              </p>
            ) : null}
            <div className="dialog-field">
              <label htmlFor="contract-edit-reason">{translate('page.c25db741afe8')}</label>
              <Input
                id="contract-edit-reason"
                data-testid="contract-edit-reason"
                maxLength={500}
                value={editReason}
                onChange={(event) => setEditReason(event.target.value)}
              />
            </div>
            <div className="dialog-actions">
              <Button type="button" onClick={() => setEditDraft(null)}>
                {translate('common.cancel')}
              </Button>
              <Button
                type="button"
                className="primary-button"
                data-testid="contract-edit-submit"
                disabled={busy || editFieldErrors !== null || editReason.trim() === ''}
                onClick={() => void submitEdit()}
              >
                {translate('page.fadf24dbc5a9')}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={renewEndDate !== null}
        title={translate(resign ? 'contract.resign' : 'page.71549b1a320e')}
        testid="contract-renew-form"
        onClose={closeRenew}
      >
        {renewEndDate !== null ? (
          <div>
            {actionError !== null ? <ErrorNotice error={actionError} /> : null}
            {!resign ? <p className="field-hint">{translate('contract.currentEndDate', { date: endDate })}</p> : null}
            {contract.siteScoped ? (
              <div className="dialog-field">
                <label htmlFor="contract-renew-start">{translate('contract.newTermStart')}</label>
                <Input
                  id="contract-renew-start"
                  data-testid="contract-renew-start"
                  type="date"
                  value={renewStartDate}
                  required={Boolean(needsStart)}
                  onChange={(event) => setRenewStartDate(event.target.value)}
                />
              </div>
            ) : null}
            <div className="dialog-field">
              <label htmlFor="contract-renew-end">{translate('page.540c7d9c2407')}</label>
              <Input
                id="contract-renew-end"
                data-testid="contract-renew-end"
                type="date"
                value={renewEndDate}
                onChange={(event) => setRenewEndDate(event.target.value)}
              />
              <p className="field-hint">{translate('contract.dateBasis')}</p>
            </div>
            {renewError !== null ? (
              <p className="field-hint" data-testid="contract-renew-error">
                {renewError}
              </p>
            ) : null}
            <div className="dialog-field">
              {contract.siteScoped && renewCandidatesError ? (
                <ErrorNotice error={renewCandidatesError.error} onRefresh={loadRenewCandidates} />
              ) : null}
              {contract.siteScoped && !renewCandidates && !renewCandidatesError ? (
                <p role="status">{translate('page.300ee3dee4dc')}</p>
              ) : null}
              {renewCandidates?.length ? (
                <fieldset>
                  <legend>{translate('contract.continueDevices')}</legend>
                  {renewCandidates.map((candidate) => {
                    const id = candidate.deviceId;
                    return (
                      <label key={id}>
                        <Input
                          type="checkbox"
                          data-testid={`contract-renew-device-${id}`}
                          checked={renewDevices.includes(id)}
                          onChange={(event) =>
                            setRenewDevices(
                              event.target.checked
                                ? [...renewDevices, id]
                                : renewDevices.filter((deviceId) => id !== deviceId),
                            )
                          }
                        />
                        {deviceLabel(candidate)}
                        {candidate.site ? ` · ${candidate.site.name}` : ''}
                      </label>
                    );
                  })}
                </fieldset>
              ) : null}
              <label htmlFor="contract-renew-reason">{translate('page.c25db741afe8')}</label>
              <Input
                id="contract-renew-reason"
                data-testid="contract-renew-reason"
                maxLength={500}
                value={renewReason}
                onChange={(event) => setRenewReason(event.target.value)}
              />
            </div>
            <div className="dialog-actions">
              <Button type="button" onClick={closeRenew}>
                {translate('common.cancel')}
              </Button>
              <Button
                type="button"
                className="primary-button"
                data-testid="contract-renew-submit"
                disabled={
                  busy ||
                  renewError !== null ||
                  renewReason.trim() === '' ||
                  (contract.siteScoped && renewCandidates === null)
                }
                onClick={() => void submitRenew()}
              >
                {translate(resign ? 'contract.resign' : 'page.2326e59ede1d')}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal open={bindOpen} title={translate('page.d3ca3e6b7106')} testid="contract-bind-form" onClose={closeBind}>
        {actionError !== null ? <ErrorNotice error={actionError} /> : null}
        <p className="field-hint">
          {translate(contract.siteScoped ? 'contract.termScopeCandidate' : 'page.816ff488d0a0')}
        </p>
        {contract.siteScoped ? (
          <>
            {bindableTerms.length > 1 ? (
              <div className="dialog-field">
                <label htmlFor="contract-bind-term">{translate('contract.termSelect')}</label>
                <select
                  id="contract-bind-term"
                  data-testid="contract-bind-term"
                  value={bindTerm}
                  onChange={(event) => {
                    const termId = event.target.value;
                    setBindTerm(termId);
                    setBindSelected([]);
                    loadAvailable(bindSite ? { siteId: bindSite, termId } : undefined);
                  }}
                >
                  {bindableTerms.map((term) => (
                    <option key={term.termId} value={term.termId}>
                      {displayContractDate(term.startAt, 'start')} – {displayContractDate(term.endAt, 'end')}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            <ContractSites
              contractId={contract.contractId}
              onList={onListSites}
              selection={{
                value: bindSite,
                onSelect: (siteId) => {
                  setBindSite(siteId);
                  setBindSelected([]);
                  loadAvailable(siteId ? { siteId, ...(bindTerm ? { termId: bindTerm } : {}) } : undefined);
                },
              }}
            />
          </>
        ) : null}
        {availableFailure !== null ? (
          <div>
            <ErrorNotice error={availableFailure.error} />
            <Button
              type="button"
              data-testid="contract-bind-retry"
              onClick={() =>
                loadAvailable(bindSite ? { siteId: bindSite, ...(bindTerm ? { termId: bindTerm } : {}) } : undefined)
              }
            >
              {translate('detail.retry')}
            </Button>
          </div>
        ) : contract.siteScoped && !bindSite ? null : available === null ? (
          <div role="status" data-testid="contract-bind-loading">
            {translate('page.d360706fdd30')}
          </div>
        ) : available.length === 0 ? (
          <p className="empty-state" data-testid="contract-bind-empty">
            {translate('page.941fc73da805')}
          </p>
        ) : (
          <div role="group" aria-label={translate('page.16c798774b40')} data-testid="contract-bind-list">
            {available.map((device) => (
              <label key={device.deviceId}>
                <Input
                  type="checkbox"
                  data-testid={`contract-bind-check-${device.deviceId}`}
                  checked={bindSelected.includes(device.deviceId)}
                  onChange={(event) =>
                    setBindSelected(
                      event.target.checked
                        ? [...bindSelected, device.deviceId]
                        : bindSelected.filter((id) => id !== device.deviceId),
                    )
                  }
                />
                {deviceLabel(device)}
              </label>
            ))}
          </div>
        )}
        <div className="dialog-field">
          <label htmlFor="contract-bind-reason">{translate('page.45ec50c74ef1')}</label>
          <Input
            id="contract-bind-reason"
            data-testid="contract-bind-reason"
            required
            maxLength={500}
            value={bindReason}
            onChange={(event) => setBindReason(event.target.value)}
          />
        </div>
        <div className="dialog-actions">
          <Button type="button" onClick={closeBind}>
            {translate('common.cancel')}
          </Button>
          <Button
            type="button"
            className="primary-button"
            data-testid="contract-bind-submit"
            disabled={busy || bindSelected.length === 0 || bindReason.trim() === ''}
            onClick={() => void submitBind()}
          >
            {translate('page.1d5832409c92')}
          </Button>
        </div>
      </Modal>

      <ConfirmDialog
        open={confirm !== null}
        title={
          confirm?.kind === 'activate'
            ? translate('page.1c55a604270f')
            : confirm?.kind === 'terminate'
              ? translate('page.cec6d632492e')
              : translate('page.80d59b5959b1') +
                ' ' +
                (confirm?.ids.length ?? 0) +
                (' ' + translate('page.e431f5fd249e'))
        }
        description={
          confirm?.kind === 'activate'
            ? translate('page.dea92f2f9b00')
            : confirm?.kind === 'terminate'
              ? translate('page.f75beec79678')
              : translate('page.42f65445dc0f')
        }
        requireReason
        {...(confirm?.kind !== 'activate' ? { danger: true } : {})}
        confirmText={
          confirm?.kind === 'activate'
            ? translate('page.427c6f9a814c')
            : confirm?.kind === 'terminate'
              ? translate('page.b7b8c9af1c75')
              : translate('page.e92f73a9b9df')
        }
        onConfirm={(reason) => void submitConfirm(reason)}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
