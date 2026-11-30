import { DeviceFirmwareValue } from './DeviceFirmwareValue.js';
import { deviceLicenseBadge } from './device-readout.js';
import { Icon } from '../../components/Icon.js';
import { FilterBar } from '../../components/FilterBar.js';
import { Button, Input } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
import { displayContractDate } from '@fdp/contracts/domain/contract-business-date.js';
import { formatServicePeriod } from '../contracts/contract-state.js';
/**
 * FE-06 设备群管理页（/devices/groups）：设备台账列表 + 新增设备请求（FE-04 面板嵌入）。
 *
 * 列与 CT-06 对齐：序号/设备区域/设备子区域/设备硬件 ID/设备别名/关联合约名称/租期期限/软件版本/
 * 四轴状态徽标（DEC-010，替代被 Reject 的“是否启用/启用状态”）/操作（管理 → /devices/manage）。
 * 筛选：关键字 + Region/Subregion/Site（ScopeFilter）+ 四轴状态 + 授权状态；搜索/重置。
 */
import { useEffect, useState } from 'react';
import { axisValueLabel, FourAxisBadges } from '../../components/FourAxisBadge.js';
import { CursorTable } from '../../components/CursorTable.js';
import { NumberText } from '../../components/LocaleValue.js';
import { ScopeFilter } from '../../components/ScopeFilter.js';
import type { FilterOption } from '../../components/ScopeFilter.js';
import type { ScopeFilterValue } from '../../components/filter-state.js';
import type { OnboardingReviewPanelProps } from '../onboarding/OnboardingReviewPanel.js';
import { OnboardingReviewPanel } from '../onboarding/OnboardingReviewPanel.js';
import {
  CONNECTIVITY_FILTER_OPTIONS,
  LICENSE_FILTER_LABELS,
  LICENSE_FILTER_OPTIONS,
  LIFECYCLE_FILTER_OPTIONS,
  OPERATIONAL_FILTER_OPTIONS,
} from './device-state.js';
import type { DeviceView } from './types.js';
export interface DeviceListFilters {
  readonly keyword: string;
  readonly region: string | null;
  readonly subregion: string | null;
  readonly siteId: string | null;
  readonly lifecycleStatus: string | null;
  readonly operationalStatus: string | null;
  readonly connectivity: string | null;
  readonly licenseStatus: string | null;
}
export const EMPTY_DEVICE_FILTERS: DeviceListFilters = {
  keyword: '',
  region: null,
  subregion: null,
  siteId: null,
  lifecycleStatus: null,
  operationalStatus: null,
  connectivity: null,
  licenseStatus: null,
};

const STATUS_FILTERS = [
  {
    field: 'lifecycleStatus',
    id: 'filter-lifecycle',
    label: 'page.009200773b02',
    options: LIFECYCLE_FILTER_OPTIONS,
    display: (value: string) => axisValueLabel('lifecycle', value),
  },
  {
    field: 'operationalStatus',
    id: 'filter-operational',
    label: 'page.2a4080ad9f60',
    options: OPERATIONAL_FILTER_OPTIONS,
    display: (value: string) => axisValueLabel('operational', value),
  },
  {
    field: 'connectivity',
    id: 'filter-connectivity',
    label: 'page.b639d60c4140',
    options: CONNECTIVITY_FILTER_OPTIONS,
    display: (value: string) => axisValueLabel('connectivity', value),
  },
  {
    field: 'licenseStatus',
    id: 'filter-license',
    label: 'page.ac3cc79f9199',
    options: LICENSE_FILTER_OPTIONS,
    display: (value: string) => LICENSE_FILTER_LABELS[value] ?? value,
  },
] as const;

export interface DeviceGroupsPageProps {
  readonly list: {
    readonly rows: readonly DeviceView[] | null;
    readonly loading?: boolean;
    readonly error?: unknown;
    readonly nextCursor?: string | null;
    readonly stale?: boolean;
    readonly dataUpdatedAt?: string;
    readonly hasPrevPage?: boolean;
  };
  /** 已应用的筛选（由集成层持有并用于请求）。 */
  readonly filters: DeviceListFilters;
  readonly onApplyFilters: (filters: DeviceListFilters) => void;
  readonly onLoadMore: (cursor: string) => void;
  readonly onLoadPrevious?: () => void;
  readonly onRefresh: () => void;
  /** ScopeFilter 选项（由 sites/devices 列表注入）。 */
  readonly filterOptions: {
    readonly regions: readonly FilterOption[];
    readonly subregions: readonly (FilterOption & {
      region: string;
    })[];
    readonly sites: readonly (FilterOption & {
      subregion: string;
    })[];
  };
  readonly onNavigate: (path: string) => void;
  readonly contractLink?: {
    readonly href: (contractId: string) => string;
    readonly open: (href: string) => void;
  };
  readonly onOpenConfigurations?: () => void;
  readonly onOpenSites?: () => void;
  /** FE-04 审批面板（嵌入本页“新增设备请求”区域）。 */
  readonly onboarding: OnboardingReviewPanelProps;
}
function axisSelect(
  id: string,
  label: string,
  value: string | null,
  options: readonly string[],
  labels: (v: string) => string,
  onChange: (v: string | null) => void,
) {
  return (
    <span className="filter-field" key={id}>
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        data-testid={id}
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
      >
        <option value="">{translate('page.778fc8f99453')}</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {labels(option)}
          </option>
        ))}
      </select>
    </span>
  );
}
export function DeviceGroupsPage({
  list,
  filters,
  onApplyFilters,
  onLoadMore,
  onLoadPrevious,
  onRefresh,
  filterOptions,
  onNavigate,
  contractLink,
  onOpenConfigurations,
  onOpenSites,
  onboarding,
}: DeviceGroupsPageProps) {
  // 草稿筛选：应用后才生效（device-group.button.search 语义）
  const [draft, setDraft] = useState<DeviceListFilters>(filters);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => setDraft(filters), [filters]);
  const scopeValue: ScopeFilterValue = {
    region: draft.region,
    subregion: draft.subregion,
    siteId: draft.siteId,
    deviceId: null,
  };
  const appliedFilters = [
    [translate('device.hardwareId'), filters.keyword.trim()],
    [translate('page.406e0f8c6852'), filters.region],
    [translate('page.ff0beacd69e2'), filters.subregion],
    [
      translate('page.619bc67325a4'),
      filterOptions.sites.find(({ value }) => value === filters.siteId)?.label ?? filters.siteId,
    ],
    ...STATUS_FILTERS.map(({ field, label, display }) => [
      translate(label),
      filters[field] === null ? null : display(filters[field]),
    ]),
  ].filter(([, value]) => value);
  return (
    <div className="device-groups-page device-management-page" data-testid="device-groups-page">
      <header className="page-header">
        <h1>{translate('design.page.device-group')}</h1>
        <div className="action-row">
          {onOpenSites !== undefined ? (
            <Button type="button" data-testid="device-groups-sites" onClick={onOpenSites}>
              {translate('siteFlow.openDirectory')}
            </Button>
          ) : null}
          {onOpenConfigurations !== undefined ? (
            <Button type="button" data-testid="device-groups-configurations" onClick={onOpenConfigurations}>
              {translate('deviceWorkbench.configurations')}
            </Button>
          ) : null}
        </div>
      </header>
      <section className="device-panel device-list-panel" aria-labelledby="device-group-list-heading">
        <h2 id="device-group-list-heading">
          <Icon name="device" />
          {translate('page.5a1abe45b505')}
        </h2>
        <FilterBar testId="device-filter-bar">
          <form
            className="device-group-filters"
            onSubmit={(event) => {
              event.preventDefault();
              onApplyFilters(draft);
            }}
          >
            <div className="device-filter-primary">
              <span className="filter-field">
                <label htmlFor="device-keyword">{translate('device.hardwareId')}</label>
                <Input
                  id="device-keyword"
                  data-testid="device-keyword"
                  value={draft.keyword}
                  onChange={(event) => setDraft({ ...draft, keyword: event.target.value })}
                />
              </span>
              <div className="device-filter-actions">
                <Button type="submit" className="primary-button" data-testid="device-search">
                  <Icon name="search" />
                  {translate('page.f04090805c6e')}
                </Button>
                <Button
                  type="button"
                  data-testid="device-reset"
                  onClick={() => {
                    setDraft(EMPTY_DEVICE_FILTERS);
                    onApplyFilters(EMPTY_DEVICE_FILTERS);
                  }}
                >
                  {translate('page.3d81345303ab')}
                </Button>
              </div>
            </div>
            <Button
              type="button"
              className="device-filter-toggle"
              data-testid="device-filter-toggle"
              aria-expanded={expanded}
              aria-controls="device-advanced-filters"
              onClick={() => setExpanded(!expanded)}
            >
              {translate('deviceGroups.filters.more')}
            </Button>
            {appliedFilters.length > 0 ? (
              <p className="device-filter-summary" data-testid="device-applied-filters" role="status">
                <strong>{translate('deviceGroups.filters.applied')}</strong>{' '}
                {appliedFilters.map(([label, value]) => `${label} ${value}`).join(' · ')}
              </p>
            ) : null}
            <div id="device-advanced-filters" className="filter-fields device-filter-advanced" data-expanded={expanded}>
              <ScopeFilter
                showReset={false}
                regions={filterOptions.regions}
                subregions={filterOptions.subregions}
                sites={filterOptions.sites}
                value={scopeValue}
                onChange={(next) =>
                  setDraft({ ...draft, region: next.region, subregion: next.subregion, siteId: next.siteId })
                }
              />
              {STATUS_FILTERS.map(({ field, id, label, options, display }) =>
                axisSelect(id, translate(label), draft[field], options, display, (value) =>
                  setDraft({ ...draft, [field]: value }),
                ),
              )}
            </div>
          </form>
        </FilterBar>

        <CursorTable
          ariaLabel={translate('page.5a1abe45b505')}
          columns={[
            {
              key: 'seq',
              header: translate('page.6cd7c92cbd69'),
              render: (d) => (
                <span data-testid={`seq-${d.id}`}>
                  <NumberText value={(list.rows?.indexOf(d) ?? 0) + 1} />
                </span>
              ),
            },
            { key: 'region', header: translate('page.406e0f8c6852'), render: (d) => d.site?.region ?? '—' },
            { key: 'subregion', header: translate('page.ff0beacd69e2'), render: (d) => d.site?.subregion ?? '—' },
            { key: 'deviceId', header: translate('device.hardwareId'), render: (d) => d.serialNumber },
            { key: 'alias', header: translate('page.270ec5a97320'), render: (d) => d.alias ?? '—' },
            {
              key: 'contractName',
              header: translate('page.0bb94d970554'),
              render: ({ contract }) => {
                if (contract === null) return translate('deviceGroups.noAssociatedContract');
                if (contractLink === undefined)
                  return <span title={translate('deviceGroups.contractReadDenied')}>{contract.name}</span>;
                if (list.loading) return contract.name;
                const href = contractLink.href(contract.contractId);
                return (
                  <a
                    href={href}
                    onClick={(event) => {
                      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                      event.preventDefault();
                      contractLink.open(href);
                    }}
                  >
                    {contract.name}
                  </a>
                );
              },
            },
            {
              key: 'leaseTerm',
              header: translate('page.b40bd0ccd7cd'),
              render: ({ contract }) => {
                if (contract === null) return '—';
                if (contract.startAt !== undefined) return formatServicePeriod(contract.startAt, contract.endAt);
                const endDate = displayContractDate(contract.endAt, 'end');
                return endDate === '—' ? endDate : `${translate('page.43401e739ef4')} ${endDate}`;
              },
            },
            {
              key: 'firmware',
              header: translate('page.d6ee5acd60f7'),
              render: (d) => (
                <DeviceFirmwareValue
                  firmware={d.firmware}
                  legacyVersion={d.firmwareVersion}
                  legacySource="INVENTORY"
                  connectivity={d.connectivity}
                />
              ),
            },
            {
              key: 'fourAxis',
              header: translate('page.62e951a692ff'),
              render: (d) => (
                <FourAxisBadges
                  status={{
                    connectivity: d.connectivity,
                    lifecycle: d.lifecycleStatus,
                    operational: d.operationalStatus,
                    license: deviceLicenseBadge(d.license),
                  }}
                />
              ),
            },
            {
              key: 'actions',
              header: translate('page.f3ea6d345e2a'),
              render: (d) => (
                <Button
                  type="button"
                  data-testid={`manage-${d.id}`}
                  onClick={() => onNavigate(`/devices/manage?deviceId=${encodeURIComponent(d.id)}`)}
                >
                  {translate('page.4989b5cf9483')}
                </Button>
              ),
            },
          ]}
          rows={list.rows === null ? null : [...list.rows]}
          rowKey={(d) => d.id}
          {...(list.loading !== undefined ? { loading: list.loading } : {})}
          {...(list.error !== undefined ? { error: list.error } : {})}
          {...(list.nextCursor !== undefined ? { nextCursor: list.nextCursor } : {})}
          {...(list.stale !== undefined ? { stale: list.stale } : {})}
          {...(list.dataUpdatedAt !== undefined ? { dataUpdatedAt: list.dataUpdatedAt } : {})}
          {...(list.hasPrevPage !== undefined ? { hasPrevPage: list.hasPrevPage } : {})}
          onNextPage={onLoadMore}
          {...(onLoadPrevious !== undefined ? { onPrevPage: onLoadPrevious } : {})}
          onRefresh={onRefresh}
          emptyText={translate('page.2b9379b8f7b5')}
        />
      </section>
      <section className="device-panel device-list-panel" aria-labelledby="device-group-onboarding-heading">
        <h2 id="device-group-onboarding-heading">
          <Icon name="file" />
          {translate('page.ac8962435f91')}
        </h2>
        <OnboardingReviewPanel {...onboarding} />
      </section>
    </div>
  );
}
