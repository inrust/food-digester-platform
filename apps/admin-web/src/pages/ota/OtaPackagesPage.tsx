import { Button, Input } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
import { useState } from 'react';
import type { Role } from '@fdp/auth/browser';
import { AppUpload, type AppUploadProps } from './AppUpload.js';
import { CursorTable } from '../../components/CursorTable.js';

import { TimeText } from '../../components/TimeText.js';
import { UnitValueText } from '../../components/LocaleValue.js';
import type { PackageListFilter } from './ota-api.js';
import {
  PACKAGE_STATUS_LABELS,
  PACKAGE_STATUS_OPTIONS,
  PACKAGE_TYPE_LABELS,
  PACKAGE_TYPE_OPTIONS,
} from './ota-state.js';

import type { FirmwarePackageStatus, FirmwarePackageType, FirmwarePackageView, OtaListState } from './types.js';
export interface OtaPackagesPageProps extends AppUploadProps {
  readonly role: Role;
  readonly packages: OtaListState<FirmwarePackageView>;
  readonly filter: PackageListFilter;
  readonly onApplyFilter: (filter: PackageListFilter) => void;
  readonly onLoadMore: (cursor: string) => void;
}
export function OtaPackagesPage(props: OtaPackagesPageProps) {
  const { packages, filter, onApplyFilter, onLoadMore, onRefresh, onNavigate } = props;
  const [draftFilter, setDraftFilter] = useState<PackageListFilter>(filter);
  return (
    <div className="ota-packages-page" data-testid="ota-packages-page">
      <div className="page-header">
        <h3>{translate('page.520fc0679572')}</h3>
        <Button type="button" data-testid="goto-ota-campaigns" onClick={() => onNavigate('/ota/campaigns')}>
          {translate('page.3a40dc3045ce')}
        </Button>
      </div>

      <AppUpload {...props} />
      <section data-testid="package-list-section" aria-label={translate('page.89432be06ed2')}>
        <h4>{translate('page.89432be06ed2')}</h4>
        <p className="field-hint">{translate('page.c647d5faaad0')}</p>
        <div className="filter-bar">
          <div className="filter-field">
            <label htmlFor="pkg-filter-model">{translate('page.0132ce7298ec')}</label>
            <Input
              id="pkg-filter-model"
              data-testid="pkg-filter-model"
              value={draftFilter.model ?? ''}
              onChange={(event) => setDraftFilter({ ...draftFilter, model: event.target.value })}
            />
          </div>
          <div className="filter-field">
            <label htmlFor="pkg-filter-version">{translate('page.989d1affa089')}</label>
            <Input
              id="pkg-filter-version"
              data-testid="pkg-filter-version"
              value={draftFilter.version ?? ''}
              onChange={(event) => setDraftFilter({ ...draftFilter, version: event.target.value })}
            />
          </div>
          <div className="filter-field">
            <label htmlFor="pkg-filter-type">{translate('page.e4e46c7235d1')}</label>
            <select
              id="pkg-filter-type"
              data-testid="pkg-filter-type"
              value={draftFilter.packageType ?? ''}
              onChange={(event) =>
                setDraftFilter({
                  ...draftFilter,
                  packageType: event.target.value === '' ? null : (event.target.value as FirmwarePackageType),
                })
              }
            >
              <option value="">{translate('page.778fc8f99453')}</option>
              {PACKAGE_TYPE_OPTIONS.map((type) => (
                <option key={type} value={type}>
                  {PACKAGE_TYPE_LABELS[type]}
                </option>
              ))}
            </select>
          </div>
          <div className="filter-field">
            <label htmlFor="pkg-filter-status">{translate('page.62e951a692ff')}</label>
            <select
              id="pkg-filter-status"
              data-testid="pkg-filter-status"
              value={draftFilter.status ?? ''}
              onChange={(event) =>
                setDraftFilter({
                  ...draftFilter,
                  status: event.target.value === '' ? null : (event.target.value as FirmwarePackageStatus),
                })
              }
            >
              <option value="">{translate('page.778fc8f99453')}</option>
              {PACKAGE_STATUS_OPTIONS.map((status) => (
                <option key={status} value={status}>
                  {PACKAGE_STATUS_LABELS[status]}
                </option>
              ))}
            </select>
          </div>
          <Button
            type="button"
            className="primary-button"
            data-testid="pkg-filter-search"
            onClick={() => onApplyFilter(draftFilter)}
          >
            {translate('page.dcce9a144a40')}
          </Button>
        </div>
        <CursorTable
          ariaLabel={translate('page.2a076b4dcce7')}
          columns={[
            {
              key: 'model',
              header: translate('page.0132ce7298ec'),
              render: (p) => (
                <>
                  {p.model}
                  <div className="field-hint">
                    <code style={{ overflowWrap: 'anywhere' }}>{p.packageId}</code>
                  </div>
                </>
              ),
            },
            {
              key: 'version',
              header: translate('page.989d1affa089'),
              render: (p) => (
                <>
                  {p.version}
                  {p.applicationId && (
                    <div className="field-hint">
                      {p.applicationId} · {p.versionCode}
                    </div>
                  )}
                </>
              ),
            },
            {
              key: 'packageType',
              header: translate('page.e4e46c7235d1'),
              render: (p) => PACKAGE_TYPE_LABELS[p.packageType],
            },
            {
              key: 'status',
              header: translate('page.62e951a692ff'),
              render: (p) => (
                <>
                  {p.packageType === 'FIRMWARE' ? translate('ota.legacy') : PACKAGE_STATUS_LABELS[p.status]}
                  {p.status === 'VERIFIED' && p.packageType === 'APP' && p.publishable ? (
                    <span className="verified-badge" data-testid={`publishable-${p.packageId}`}>
                      {translate('page.461a47d26851')}
                    </span>
                  ) : null}
                </>
              ),
            },
            {
              key: 'sizeBytes',
              header: translate('page.fd20702c73d1'),
              render: (p) => <UnitValueText value={p.sizeBytes} unit="B" />,
            },
            { key: 'sha256', header: 'SHA-256', render: (p) => <code>{p.sha256.slice(0, 16)}…</code> },
            { key: 'uploadedBy', header: translate('page.135298390b58'), render: (p) => p.uploadedBy },
            { key: 'createdAt', header: translate('page.84e3802f60a7'), render: (p) => <TimeText iso={p.createdAt} /> },
          ]}
          rows={packages.rows === null ? null : [...packages.rows]}
          rowKey={(p) => p.packageId}
          {...(packages.loading !== undefined ? { loading: packages.loading } : {})}
          {...(packages.error !== undefined ? { error: packages.error } : {})}
          {...(packages.nextCursor !== undefined ? { nextCursor: packages.nextCursor } : {})}
          onNextPage={onLoadMore}
          onRefresh={onRefresh}
          emptyText={translate('page.4be8aa1aaf02')}
        />
      </section>
    </div>
  );
}
