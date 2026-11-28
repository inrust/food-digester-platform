import { Button } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
/**
 * FE-17 Contract 列表页（/contracts）：客户/状态筛选、确定性设备计数、
 * 服务期限与派生状态展示；新建/详情导航。
 *
 * - 客户列：Contract 仅含 customerId，名称从 Customer 目录按 ID 解析（未解析显示 ID）；
 * - 设备数量：逐行加载；请求失败的行显示暂不可用；
 * - 状态列：查询时点派生状态（DEC-007：合约状态标签，与 License 授权状态区分）；
 * - contract:write 仅 PlatformSuperAdmin（新建按钮按权限禁用）。
 */
import { useState } from 'react';
import type { Role } from '@fdp/auth/browser';
import { CursorTable } from '../../components/CursorTable.js';
import { NumberText } from '../../components/LocaleValue.js';
import {
  CONTRACT_STATUS_LABELS,
  CONTRACT_STATUS_OPTIONS,
  canWriteContracts,
  formatServicePeriod,
} from './contract-state.js';
import type { ContractListFilter } from './contracts-api.js';
import type { ContractListState, ContractStatus, ContractView } from './types.js';
export interface CustomerOption {
  readonly customerId: string;
  readonly name: string;
}
export interface ContractsPageProps {
  readonly role: Role;
  readonly contracts: ContractListState;
  readonly filter: ContractListFilter;
  readonly onApplyFilter: (filter: ContractListFilter) => void;
  readonly customerOptions: readonly CustomerOption[];
  /** 缺省表示尚无计数，null 表示读取失败。 */
  readonly deviceCounts?: Readonly<Record<string, number | null>>;
  readonly onOpenNew: () => void;
  readonly onOpenCustomers?: () => void;
  readonly onOpenDetail: (contractId: string) => void;
  readonly onRefresh: () => void;
}
export function resolveCustomerName(customerOptions: readonly CustomerOption[], customerId: string): string {
  return customerOptions.find((c) => c.customerId === customerId)?.name ?? customerId;
}
export function ContractsPage({
  role,
  contracts,
  filter,
  onApplyFilter,
  customerOptions,
  deviceCounts,
  onOpenNew,
  onOpenCustomers,
  onOpenDetail,
  onRefresh,
}: ContractsPageProps) {
  const [draft, setDraft] = useState<{
    status: ContractStatus | '';
    customerId: string;
  }>({
    status: filter.status ?? '',
    customerId: filter.customerId ?? '',
  });
  const canWrite = canWriteContracts(role);
  return (
    <div className="contracts-page" data-testid="contracts-page">
      <div className="page-header">
        <h3>{translate('page.b38179cfadeb')}</h3>
        <div className="action-row">
          <Button
            type="button"
            className="primary-button"
            data-testid="contract-new-open"
            disabled={!canWrite}
            {...(!canWrite ? { title: translate('page.bb48fc12271b') } : {})}
            onClick={onOpenNew}
          >
            {translate('page.44c75e312909')}
          </Button>
          {onOpenCustomers ? (
            <Button type="button" data-testid="contract-open-customers" onClick={onOpenCustomers}>
              {translate('contract.manageCustomers')}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="filter-bar filter-bar--query">
        <div className="filter-field">
          <label htmlFor="contract-filter-status">{translate('page.62e951a692ff')}</label>
          <select
            id="contract-filter-status"
            data-testid="contract-filter-status"
            value={draft.status}
            onChange={(event) =>
              setDraft({ ...draft, status: event.target.value === '' ? '' : (event.target.value as ContractStatus) })
            }
          >
            <option value="">{translate('page.778fc8f99453')}</option>
            {CONTRACT_STATUS_OPTIONS.map((status) => (
              <option key={status} value={status}>
                {CONTRACT_STATUS_LABELS[status]}
              </option>
            ))}
          </select>
        </div>
        <div className="filter-field">
          <label htmlFor="contract-filter-customer">{translate('page.f20687060126')}</label>
          <select
            id="contract-filter-customer"
            data-testid="contract-filter-customer"
            value={draft.customerId}
            onChange={(event) => setDraft({ ...draft, customerId: event.target.value })}
          >
            <option value="">{translate('page.778fc8f99453')}</option>
            {customerOptions.map((customer) => (
              <option key={customer.customerId} value={customer.customerId}>
                {customer.name}
              </option>
            ))}
          </select>
        </div>
        <div className="filter-query-actions">
          <Button
            type="button"
            className="primary-button"
            data-testid="contract-filter-search"
            onClick={() =>
              onApplyFilter({
                status: draft.status === '' ? null : draft.status,
                customerId: draft.customerId === '' ? null : draft.customerId,
              })
            }
          >
            {translate('page.dcce9a144a40')}
          </Button>
        </div>
      </div>

      <section data-testid="contract-list" aria-label={translate('page.5ae89a50fd74')}>
        <CursorTable
          ariaLabel={translate('page.5ae89a50fd74')}
          columns={[
            {
              key: 'contractNumber',
              header: translate('page.e732638998ba'),
              render: (c: ContractView) => c.contractNumber,
            },
            { key: 'name', header: translate('page.eec5002799b1'), render: (c) => c.name },
            {
              key: 'customer',
              header: translate('page.f20687060126'),
              render: (c) => resolveCustomerName(customerOptions, c.customerId),
            },
            {
              key: 'deviceCount',
              header: translate('page.67e66eaaa568'),
              render: (c) => {
                const count = deviceCounts?.[c.contractId];
                return (
                  <span data-testid={`contract-device-count-${c.contractId}`}>
                    {count === undefined ? (
                      '—'
                    ) : count === null ? (
                      translate('contract.deviceCountUnavailable')
                    ) : (
                      <NumberText value={count} />
                    )}
                  </span>
                );
              },
            },
            {
              key: 'servicePeriod',
              header: translate('page.1789ad816f47'),
              render: (c) => formatServicePeriod(c.startAt, c.endAt),
            },
            {
              key: 'status',
              header: translate('page.f164a65c2842'),
              render: (c) => (
                <span className="contract-status" data-testid={`contract-status-${c.contractId}`}>
                  {CONTRACT_STATUS_LABELS[c.derivedStatus]}
                </span>
              ),
            },
            {
              key: 'actions',
              header: translate('page.f3ea6d345e2a'),
              render: (c) => (
                <Button
                  type="button"
                  data-testid={`contract-open-${c.contractId}`}
                  onClick={() => onOpenDetail(c.contractId)}
                >
                  {translate('page.1adb997cd4ce')}
                </Button>
              ),
            },
          ]}
          rows={contracts.rows === null ? null : [...contracts.rows]}
          rowKey={(c) => c.contractId}
          {...(contracts.loading !== undefined ? { loading: contracts.loading } : {})}
          {...(contracts.error !== undefined ? { error: contracts.error } : {})}
          onRefresh={onRefresh}
          emptyText={translate('page.7c991a2b801a')}
        />
      </section>
    </div>
  );
}
