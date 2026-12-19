import { deviceLabel } from '../pages/devices/device-identity.js';
import { deviceWorkbenchPath } from '../router/device-navigation.js';
import { deviceScopeMismatch } from './DeviceWorkbench.js';
import { translate } from '../i18n/i18n.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Role } from '@fdp/auth/browser';
import { hasPermission } from '@fdp/auth/browser';
import { DEFAULT_AUDIT_LOG_SORT } from '@fdp/contracts/rest/admin-audit-sort.js';
import type { AuditLogSort } from '@fdp/contracts/rest/admin-audit-sort.js';
import { LiveImagePreview } from '../pages/devices/LiveImagePreview.js';
import type { ApiClient } from '../api/http-client.js';
import { useDevicePicker } from './device-picker.js';
import { useCursorController } from './cursor-controller.js';
import { DEFAULT_TIME_ZONE } from '../components/TimeText.js';
import type { FilterOption } from '../components/ScopeFilter.js';
import { EMPTY_SCOPE_FILTER } from '../components/filter-state.js';
import { fetchCustomers } from '../pages/customers/customers-api.js';
import {
  createDeviceCommand,
  fetchCommand,
  fetchCommands,
  fetchDeviceActivities,
} from '../pages/device-operate/commands-api.js';
import type { ActivityListFilter, CommandListFilter } from '../pages/device-operate/commands-api.js';
import { DeviceOperatePage } from '../pages/device-operate/DeviceOperatePage.js';
import type { CommandDetailState, ListState } from '../pages/device-operate/DeviceOperatePage.js';
import type { ActivityItemView, CommandListItemView } from '../pages/device-operate/types.js';
import { fetchDevice, fetchDeviceConsole, fetchDevices } from '../pages/devices/devices-api.js';
import type { DeviceView, LatestMediaView } from '../pages/devices/types.js';
import {
  createEsgExport,
  fetchEsgCalculationVersions,
  fetchEsgDailySummary,
  fetchEsgExport,
  fetchEsgReports,
} from '../pages/esg/esg-api.js';
import { deviceReportFilter, EsgDevicesPage } from '../pages/esg/EsgDevicesPage.js';
import type { EsgDeviceAppliedQuery } from '../pages/esg/EsgDevicesPage.js';
import { EsgOverviewPage } from '../pages/esg/EsgOverviewPage.js';
import type { EsgAppliedQuery } from '../pages/esg/EsgOverviewPage.js';
import type { EsgPeriod } from '../pages/esg/esg-state.js';
import type {
  EsgCalculationVersionView,
  EsgDailySummaryView,
  EsgExportJobView,
  EsgReportView,
} from '../pages/esg/types.js';
import { listMedia, createMediaDownloadUrl } from '../pages/media/media-api.js';
import type { MediaListFilter } from '../pages/media/media-api.js';
import { MediaPage } from '../pages/media/MediaPage.js';
import type { MediaCaptureTimeOrder, MediaListState } from '../pages/media/types.js';
import {
  cancelOtaCampaign,
  completeFirmwareUpload,
  createFirmwareUpload,
  createOtaCampaign,
  expandOtaCampaignBatch,
  getOtaCampaign,
  listFirmwarePackages,
  listOtaCampaigns,
  listOtaTargets,
  pauseOtaCampaign,
  resumeOtaCampaign,
  retryOtaCampaignFailures,
} from '../pages/ota/ota-api.js';
import type { CampaignListFilter, PackageListFilter, TargetListFilter } from '../pages/ota/ota-api.js';
import { OtaCampaignsPage } from '../pages/ota/OtaCampaignsPage.js';
import type { CampaignDetailState, EligibleDeviceOption } from '../pages/ota/OtaCampaignsPage.js';
import { OtaPackagesPage } from '../pages/ota/OtaPackagesPage.js';
import type { FirmwarePackageView, OtaCampaignView, OtaListState } from '../pages/ota/types.js';
import { fetchSites } from '../pages/sites/sites-api.js';
import type { SiteView } from '../pages/sites/types.js';
import { getAuditLogDetail, listAuditLogs } from '../pages/audit/audit-api.js';
import type { AuditLogListFilter } from '../pages/audit/audit-api.js';
import { AuditLogsPage } from '../pages/audit/AuditLogsPage.js';
import type { AuditDetailState } from '../pages/audit/types.js';
import type { SessionSnapshot } from '../session/session-manager.js';
type Navigate = (
  path: string,
  options?: {
    replace?: boolean;
  },
) => void;
function roleOf(session: SessionSnapshot): Role {
  const role = session.roles[0];
  if (role === undefined) throw new Error(translate('ui.fb2397e137f4'));
  return role;
}
function option(value: string, label: string): FilterOption {
  return { value, label };
}
export async function collectAllPages<T>(
  load: (cursor?: string) => Promise<{
    readonly rows: readonly T[];
    readonly nextCursor: string | null;
  }>,
) {
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await load(cursor);
    rows.push(...page.rows);
    if (page.nextCursor === null || seen.has(page.nextCursor)) return rows;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
async function topology(api: ApiClient, customerId: string | null = null) {
  const filter = customerId === null ? undefined : { customerId };
  const [devices, sites] = await Promise.all([
    collectAllPages(async (cursor) => {
      const page = await fetchDevices(api, filter, { cursor: cursor ?? null, limit: 100 });
      return { rows: page.items, nextCursor: page.nextCursor };
    }),
    collectAllPages(async (cursor) => {
      const page = await fetchSites(api, filter, { cursor: cursor ?? null, limit: 100 });
      return { rows: page.items, nextCursor: page.nextCursor };
    }),
  ]);
  return { devices, sites };
}
function scopeOptions(devices: readonly DeviceView[], sites: readonly SiteView[]) {
  const regions = [...new Set(sites.flatMap((site) => (site.region ? [site.region] : [])))];
  const regionPairs = [
    ...new Set(sites.flatMap((site) => (site.region && site.subregion ? [`${site.region}\0${site.subregion}`] : []))),
  ];
  return {
    regions: regions.map((value) => option(value, value)),
    subregions: regionPairs.map((value) => {
      const [region = '', subregion = ''] = value.split('\0');
      return { ...option(subregion, subregion), region };
    }),
    sites: sites.map((site) => ({ ...option(site.id, site.name), subregion: site.subregion ?? '' })),
    devices: devices.map((device) => ({
      ...option(device.id, deviceLabel(device)),
      siteId: device.site?.id ?? '',
    })),
  };
}
export function EsgOverviewController({
  api,
  session,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
}) {
  const role = roleOf(session);
  const [period, setPeriod] = useState<EsgPeriod>('day');
  const [applied, setApplied] = useState<EsgAppliedQuery>({ customerId: session.customerId, from: null, to: null });
  const [revision, setRevision] = useState(0);
  const request = useMemo(() => ({ api, applied, revision }), [api, applied, revision]);
  const [summary, setSummary] = useState<{
    request: typeof request;
    rows: readonly EsgDailySummaryView[];
    versions: readonly EsgCalculationVersionView[] | null;
    error?: unknown;
  } | null>(null);
  const [customers, setCustomers] = useState<readonly FilterOption[]>([]);
  const [exportJob, setExportJob] = useState<EsgExportJobView | null>(null);
  useEffect(() => {
    let active = true;
    void Promise.all([
      collectAllPages((cursor) =>
        active
          ? fetchEsgDailySummary(request.api, request.applied, cursor)
          : Promise.resolve({ rows: [], nextCursor: null }),
      ),
      fetchEsgCalculationVersions(request.api),
    ]).then(
      ([rows, versions]) => {
        if (active) setSummary({ request, rows, versions });
      },
      (error: unknown) => {
        if (active) setSummary({ request, rows: [], versions: null, error });
      },
    );
    return () => {
      active = false;
    };
  }, [request]);
  useEffect(() => {
    if (session.customerId === null)
      void fetchCustomers(api, { limit: 100 }).then(
        (p) => setCustomers(p.items.map((c) => option(c.id, c.name))),
        () => setCustomers([]),
      );
  }, [api, session.customerId]);
  const currentSummary = summary?.request === request ? summary : null;
  return (
    <EsgOverviewPage
      role={role}
      timeZone={DEFAULT_TIME_ZONE}
      isCustomerRole={session.customerId !== null}
      customerOptions={customers}
      period={period}
      onPeriodChange={setPeriod}
      appliedQuery={applied}
      onApply={setApplied}
      rows={currentSummary?.rows ?? null}
      loading={currentSummary === null}
      listError={currentSummary?.error}
      versions={currentSummary?.versions ?? null}
      exportJob={exportJob}
      onExport={async (input) => {
        const job = await createEsgExport(api, input);
        setExportJob(job);
        return job;
      }}
      onCheckExport={(id) => void fetchEsgExport(api, id).then(setExportJob)}
      onRefresh={() => setRevision((old) => old + 1)}
    />
  );
}
export function EsgDevicesController({ api, session }: { readonly api: ApiClient; readonly session: SessionSnapshot }) {
  const customerId = session.customerId;
  const [period, setPeriod] = useState<EsgPeriod>('day');
  const [applied, setApplied] = useState<EsgDeviceAppliedQuery>({
    scope: EMPTY_SCOPE_FILTER,
    from: null,
    to: null,
  });
  const [devices, setDevices] = useState<readonly DeviceView[]>([]);
  const [sites, setSites] = useState<readonly SiteView[]>([]);
  const [revision, setRevision] = useState(0);
  const query = useMemo(() => ({ api, customerId, applied }), [api, customerId, applied]);
  const reportRequest = useMemo(() => ({ query, revision }), [query, revision]);
  const currentQuery = useRef(query);
  currentQuery.current = query;
  const [report, setReport] = useState<{
    request: typeof reportRequest;
    rows: readonly EsgReportView[];
    versions: readonly EsgCalculationVersionView[] | null;
    error?: unknown;
  } | null>(null);
  const [exportResult, setExportResult] = useState<{ query: typeof query; job: EsgExportJobView } | null>(null);
  const [topologyError, setTopologyError] = useState<unknown>();

  useEffect(() => {
    let active = true;
    setTopologyError(undefined);
    void topology(api, customerId).then(
      (value) => {
        if (!active) return;
        setDevices(value.devices);
        setSites(value.sites);
      },
      (error: unknown) => {
        if (active) setTopologyError(error);
      },
    );
    return () => {
      active = false;
    };
  }, [api, customerId]);

  useEffect(() => {
    let active = true;
    const { api: client, applied: filters, customerId: fixedCustomerId } = reportRequest.query;
    const filter = { ...deviceReportFilter(filters), customerId: fixedCustomerId, reportType: 'DAILY' } as const;
    void Promise.all([
      collectAllPages((cursor) =>
        active ? fetchEsgReports(client, filter, cursor) : Promise.resolve({ rows: [], nextCursor: null }),
      ),
      fetchEsgCalculationVersions(client),
    ]).then(
      ([rows, versions]) => {
        if (active) setReport({ request: reportRequest, rows, versions });
      },
      (error: unknown) => {
        if (active) setReport({ request: reportRequest, rows: [], versions: null, error });
      },
    );
    return () => {
      active = false;
    };
  }, [reportRequest]);

  const currentReport = report?.request === reportRequest ? report : null;
  const storeExport = (job: EsgExportJobView) => {
    if (currentQuery.current === query) setExportResult({ query, job });
  };
  const options = useMemo(() => scopeOptions(devices, sites), [devices, sites]);
  const deviceScope = useMemo(
    () =>
      Object.fromEntries(
        devices.flatMap((device) =>
          device.site?.region && device.site.subregion
            ? [[device.id, { region: device.site.region, subregion: device.site.subregion }]]
            : [],
        ),
      ),
    [devices],
  );
  return (
    <EsgDevicesPage
      role={roleOf(session)}
      timeZone={DEFAULT_TIME_ZONE}
      period={period}
      onPeriodChange={setPeriod}
      scopeOptions={options}
      deviceScope={deviceScope}
      deviceHardwareIds={new Map(devices.map(({ id, serialNumber }) => [id, serialNumber]))}
      applied={applied}
      onApply={setApplied}
      rows={currentReport?.rows ?? null}
      loading={currentReport === null}
      listError={currentReport?.error ?? topologyError}
      versions={currentReport?.versions ?? null}
      exportJob={exportResult?.query === query ? exportResult.job : null}
      onExport={async (input) => {
        const job = await createEsgExport(api, { ...input, customerId });
        storeExport(job);
        return job;
      }}
      onCheckExport={(id) => void fetchEsgExport(api, id).then(storeExport)}
      onRefresh={() => setRevision((old) => old + 1)}
    />
  );
}
export function DeviceOperateController({
  onReauthenticate,
  api,
  session,
  search,
  onNavigate,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
  readonly search: string;
  readonly onNavigate: Navigate;
  readonly onReauthenticate: () => void;
}) {
  const selectedId = new URLSearchParams(search).get('deviceId')?.trim() || null;
  const picker = useDevicePicker(api, session.customerId);
  const [commandFilter, setCommandFilter] = useState<CommandListFilter>({});
  const [activityFilter, setActivityFilter] = useState<ActivityListFilter>({});
  const [revision, setRevision] = useState(0);
  const [targetRevision, setTargetRevision] = useState(0);
  const selection = useMemo(
    () => ({ id: selectedId, api, username: session.username, customerId: session.customerId }),
    [api, selectedId, session.username, session.customerId],
  );
  const request = useMemo(
    () => ({ selection, revision, commandFilter, activityFilter }),
    [selection, revision, commandFilter, activityFilter],
  );
  const targetRequest = useMemo(() => ({ selection, targetRevision }), [selection, targetRevision]);
  const currentRequests = useRef({ request, targetRequest });
  currentRequests.current = { request, targetRequest };
  const [result, setResult] = useState<{
    request: typeof request;
    commands: ListState<CommandListItemView>;
    activities: ListState<ActivityItemView>;
  } | null>(null);
  const [target, setTarget] = useState<{
    request: typeof targetRequest;
    device: DeviceView | null;
    error?: unknown;
    media: LatestMediaView | null;
  } | null>(null);
  const [commandDetail, setCommandDetail] = useState<{ request: typeof request; state: CommandDetailState } | null>(
    null,
  );
  const detailGeneration = useRef(0);
  const refresh = () => setRevision((old) => old + 1);
  const refreshTarget = () => setTargetRevision((old) => old + 1);

  useEffect(() => {
    const { id, api: client, customerId } = targetRequest.selection;
    if (id === null) return;
    let active = true;
    void Promise.all([fetchDevice(client, id), fetchDeviceConsole(client, id)])
      .then(([device, consoleView]) => {
        if (!device || device.id !== id || (customerId !== null && device.customer?.id !== customerId)) {
          throw new Error(translate('deviceOperate.invalidTarget'));
        }
        if (active && currentRequests.current.targetRequest === targetRequest) {
          setTarget({ request: targetRequest, device, media: consoleView.latestMedia });
        }
      })
      .catch((error: unknown) => {
        if (active && currentRequests.current.targetRequest === targetRequest) {
          setTarget({ request: targetRequest, device: null, error, media: null });
        }
      });
    return () => {
      active = false;
    };
  }, [targetRequest]);

  useEffect(() => {
    const { id, api: client } = request.selection;
    if (id === null) return;
    let active = true;
    void Promise.allSettled([
      fetchCommands(client, { ...request.commandFilter, deviceId: id }),
      fetchDeviceActivities(client, id, request.activityFilter),
    ]).then(([commands, activities]) => {
      if (!active || currentRequests.current.request !== request) return;
      setResult({
        request,
        commands:
          commands.status === 'fulfilled'
            ? { rows: commands.value.rows, nextCursor: commands.value.nextCursor }
            : { rows: [], error: commands.reason },
        activities:
          activities.status === 'fulfilled'
            ? { rows: activities.value.rows, nextCursor: activities.value.nextCursor }
            : { rows: [], error: activities.reason },
      });
    });
    return () => {
      active = false;
    };
  }, [request]);

  const currentTarget = target?.request === targetRequest ? target : null;
  const selected = currentTarget?.device ?? null;
  const targetLoading = selectedId !== null && currentTarget === null;
  const current = selected !== null && result?.request === request ? result : null;
  const historyLoading = targetLoading || (selected !== null && current === null);
  const select = (id: string | null) => {
    if (id === selectedId) {
      refreshTarget();
      refresh();
    } else
      onNavigate(id ? `/devices/operate?deviceId=${encodeURIComponent(id)}` : '/devices/operate', { replace: true });
  };
  const updateResult = (update: (old: NonNullable<typeof result>) => NonNullable<typeof result>) => {
    if (currentRequests.current.request !== request) return;
    setResult((old) => (old?.request === request ? update(old) : old));
  };
  return (
    <DeviceOperatePage
      onReauthenticate={onReauthenticate}
      role={roleOf(session)}
      scopeOptions={picker.options}
      pickerState={picker.state}
      onRetryPicker={picker.retry}
      selectedDeviceId={selectedId}
      onSelectDevice={select}
      selectedDevice={selected}
      targetLoading={targetLoading}
      targetError={currentTarget?.error}
      onRetryTarget={refreshTarget}
      liveImagePreview={
        selected &&
        selected.customer !== null &&
        ['Active', 'Maintenance'].includes(selected.lifecycleStatus) &&
        ['Active', 'Maintenance'].includes(selected.operationalStatus ?? '') &&
        session.roles.some((role) => hasPermission(role, 'device:read')) &&
        session.roles.some((role) => hasPermission(role, 'media:read')) ? (
          <LiveImagePreview
            key={`${session.username}:${session.customerId}:${session.roles.join(',')}:${selected.id}`}
            api={api}
            deviceId={selected.id}
            label={deviceLabel(selected)}
          />
        ) : null
      }
      onSubmitCommand={async (id, input) => {
        if (id !== selected?.id || currentRequests.current.targetRequest !== targetRequest) {
          throw new Error(translate('deviceOperate.invalidTarget'));
        }
        return createDeviceCommand(api, id, input);
      }}
      commands={current?.commands ?? (historyLoading ? { rows: null, loading: true } : { rows: [] })}
      commandFilter={commandFilter}
      onApplyCommandFilter={setCommandFilter}
      onLoadMoreCommands={(cursor) => {
        if (selectedId === null) return;
        void fetchCommands(api, { ...commandFilter, deviceId: selectedId }, cursor).then(
          (page) =>
            updateResult((old) => ({
              ...old,
              commands: { rows: [...(old.commands.rows ?? []), ...page.rows], nextCursor: page.nextCursor },
            })),
          (error: unknown) => updateResult((old) => ({ ...old, commands: { ...old.commands, error } })),
        );
      }}
      commandDetail={selected !== null && commandDetail?.request === request ? commandDetail.state : { kind: 'none' }}
      onSelectCommand={(id) => {
        const generation = ++detailGeneration.current;
        setCommandDetail({ request, state: { kind: 'loading' } });
        const finish = (state: CommandDetailState) => {
          if (currentRequests.current.request === request && generation === detailGeneration.current) {
            setCommandDetail({ request, state });
          }
        };
        void fetchCommand(api, id).then(
          (command) => finish({ kind: 'ready', command }),
          (error: unknown) => finish({ kind: 'error', error }),
        );
      }}
      onCloseCommandDetail={() => {
        detailGeneration.current += 1;
        setCommandDetail(null);
      }}
      activities={current?.activities ?? (historyLoading ? { rows: null, loading: true } : { rows: [] })}
      activityFilter={activityFilter}
      onApplyActivityFilter={setActivityFilter}
      onLoadMoreActivities={(cursor) => {
        if (selectedId === null) return;
        void fetchDeviceActivities(api, selectedId, activityFilter, cursor).then(
          (page) =>
            updateResult((old) => ({
              ...old,
              activities: { rows: [...(old.activities.rows ?? []), ...page.rows], nextCursor: page.nextCursor },
            })),
          (error: unknown) => updateResult((old) => ({ ...old, activities: { ...old.activities, error } })),
        );
      }}
      latestMedia={currentTarget?.media ?? null}
      onRefreshMedia={refreshTarget}
      {...(session.roles.some((role) => hasPermission(role, 'config:read'))
        ? { onOpenConfiguration: (id: string) => onNavigate(deviceWorkbenchPath('/configurations', id)) }
        : {})}
      onRefresh={refresh}
    />
  );
}
export function OtaPackagesController({
  api,
  session,
  onNavigate,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
  readonly onNavigate: Navigate;
}) {
  const [filter, setFilter] = useState<PackageListFilter>({});
  const [packages, setPackages] = useState<OtaListState<FirmwarePackageView>>({ rows: null, loading: true });
  const load = useCallback(
    async (next = filter) => {
      setPackages({ rows: null, loading: true });
      try {
        const page = await listFirmwarePackages(api, next);
        setPackages({ rows: page.rows, nextCursor: page.nextCursor });
      } catch (error) {
        setPackages({ rows: [], error });
      }
    },
    [api, filter],
  );
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <OtaPackagesPage
      role={roleOf(session)}
      packages={packages}
      filter={filter}
      onApplyFilter={(next) => {
        setFilter(next);
        void load(next);
      }}
      onLoadMore={(cursor) =>
        void listFirmwarePackages(api, filter, cursor).then((page) =>
          setPackages((old) => ({ rows: [...(old.rows ?? []), ...page.rows], nextCursor: page.nextCursor })),
        )
      }
      onCreateUploadSession={(input) => createFirmwareUpload(api, input)}
      onUploadAndComplete={async (upload, file) => {
        if (file.size !== upload.sizeBytes) throw new Error(translate('ui.b4f86a353327'));
        const response = await fetch(upload.uploadUrl, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: file,
        });
        if (!response.ok) throw new Error(translate('ui.e980062592b3') + ' ' + response.status + '\uFF09');
        const result = await completeFirmwareUpload(api, upload.packageId);
        await load();
        return result;
      }}
      onRefresh={() => void load()}
      onNavigate={onNavigate}
    />
  );
}
export function OtaCampaignsController({
  api,
  session,
  onNavigate,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
  readonly onNavigate: Navigate;
}) {
  const [filter, setFilter] = useState<CampaignListFilter>({});
  const [campaigns, setCampaigns] = useState<OtaListState<OtaCampaignView>>({ rows: null, loading: true });
  const [detail, setDetail] = useState<CampaignDetailState>({ kind: 'none' });
  const [targetFilter, setTargetFilter] = useState<TargetListFilter>({});
  const [packages, setPackages] = useState<readonly FirmwarePackageView[]>([]);
  const [eligible, setEligible] = useState<readonly EligibleDeviceOption[]>([]);
  const load = useCallback(
    async (next = filter) => {
      setCampaigns({ rows: null, loading: true });
      try {
        const page = await listOtaCampaigns(api, next);
        setCampaigns({ rows: page.rows, nextCursor: page.nextCursor });
      } catch (error) {
        setCampaigns({ rows: [], error });
      }
    },
    [api, filter],
  );
  const select = useCallback(
    async (id: string, targets = targetFilter) => {
      setDetail({ kind: 'loading' });
      try {
        const [campaign, page] = await Promise.all([getOtaCampaign(api, id), listOtaTargets(api, id, targets)]);
        setDetail({ kind: 'ready', campaign, targets: { rows: page.rows, nextCursor: page.nextCursor } });
      } catch (error) {
        setDetail({ kind: 'error', error });
      }
    },
    [api, targetFilter],
  );
  useEffect(() => {
    void load();
    void Promise.all([
      collectAllPages((cursor) => listFirmwarePackages(api, { status: 'VERIFIED' }, cursor)),
      topology(api),
    ]).then(([verified, top]) => {
      setPackages(verified);
      setEligible(
        top.devices
          .filter(
            (d) =>
              ['Active', 'Maintenance'].includes(d.operationalStatus ?? '') &&
              (d.license?.entitlements.includes('OTA_UPDATE') || d.license?.entitlements.includes('OTA')),
          )
          .map((d) => ({ deviceId: d.id, label: deviceLabel(d), serialNumber: d.serialNumber })),
      );
    });
  }, [api, load]);
  const refreshDetail = async () => {
    if (detail.kind === 'ready') await select(detail.campaign.campaignId);
  };
  return (
    <OtaCampaignsPage
      role={roleOf(session)}
      campaigns={campaigns}
      filter={filter}
      onApplyFilter={(next) => {
        setFilter(next);
        void load(next);
      }}
      onLoadMore={(cursor) =>
        void listOtaCampaigns(api, filter, cursor).then((page) =>
          setCampaigns((old) => ({ rows: [...(old.rows ?? []), ...page.rows], nextCursor: page.nextCursor })),
        )
      }
      detail={detail}
      onSelectCampaign={(id) => void select(id)}
      onCloseDetail={() => setDetail({ kind: 'none' })}
      onLoadMoreTargets={(cursor) => {
        if (detail.kind === 'ready')
          void listOtaTargets(api, detail.campaign.campaignId, targetFilter, cursor).then((page) =>
            setDetail((old) =>
              old.kind === 'ready'
                ? {
                    ...old,
                    targets: { rows: [...(old.targets.rows ?? []), ...page.rows], nextCursor: page.nextCursor },
                  }
                : old,
            ),
          );
      }}
      onApplyTargetFilter={(next) => {
        setTargetFilter(next);
        if (detail.kind === 'ready') void select(detail.campaign.campaignId, next);
      }}
      verifiedPackages={packages}
      eligibleDevices={eligible}
      onCreateCampaign={async (input) => {
        const result = await createOtaCampaign(api, input);
        await load();
        return result;
      }}
      onExpandBatch={async (...args) => {
        const result = await expandOtaCampaignBatch(api, ...args);
        await refreshDetail();
        return result;
      }}
      onPause={async (id) => {
        const result = await pauseOtaCampaign(api, id);
        await load();
        await select(id);
        return result;
      }}
      onResume={async (id) => {
        const result = await resumeOtaCampaign(api, id);
        await load();
        await select(id);
        return result;
      }}
      onCancel={async (id) => {
        const result = await cancelOtaCampaign(api, id);
        await load();
        await select(id);
        return result;
      }}
      onRetry={async (id, ids) => {
        const result = await retryOtaCampaignFailures(api, id, ids);
        await refreshDetail();
        return result;
      }}
      onNavigate={onNavigate}
      onRefresh={() => void load()}
    />
  );
}
export function MediaController({
  api,
  session,
  device,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
  readonly device: DeviceView;
}) {
  const [query, setQuery] = useState<{ filter: MediaListFilter; direction: MediaCaptureTimeOrder }>({
    filter: {},
    direction: 'desc',
  });
  const [media, setMedia] = useState<MediaListState>({ rows: null, loading: true });
  const activeRequest = useRef<object | null>(null);
  const load = useCallback(
    async (current: typeof query, cursor?: string) => {
      const request = {};
      activeRequest.current = request;
      setMedia((old) =>
        cursor === undefined ? { rows: null, loading: true } : { rows: old.rows, nextCursor: cursor, loading: true },
      );
      try {
        const page = await listMedia(
          api,
          {
            ...current.filter,
            customerId: null,
            deviceId: device.id,
            captureTimeOrder: current.direction,
          },
          cursor,
        );
        if (activeRequest.current !== request) return;
        if (page.rows.some((row) => row.deviceId !== device.id)) throw deviceScopeMismatch();
        setMedia((old) => ({
          rows: cursor === undefined ? page.rows : [...(old.rows ?? []), ...page.rows],
          nextCursor: page.nextCursor,
        }));
      } catch (error) {
        if (activeRequest.current === request) {
          setMedia((old) =>
            cursor === undefined ? { rows: [], error } : { rows: old.rows, nextCursor: cursor, error },
          );
        }
      } finally {
        if (activeRequest.current === request) activeRequest.current = null;
      }
    },
    [api, device.id],
  );
  useEffect(() => {
    void load(query);
    return () => {
      activeRequest.current = null;
    };
  }, [load, query]);
  const applyQuery = (next: typeof query) => {
    activeRequest.current = null;
    setMedia({ rows: null, loading: true });
    setQuery(next);
  };
  return (
    <MediaPage
      role={roleOf(session)}
      device={device}
      media={media}
      filter={query.filter}
      captureTimeOrder={query.direction}
      onChangeCaptureTimeOrder={() => applyQuery({ ...query, direction: query.direction === 'asc' ? 'desc' : 'asc' })}
      onApplyFilter={(filter) => applyQuery({ ...query, filter })}
      onLoadMore={(cursor) => {
        if (activeRequest.current === null && cursor === media.nextCursor) void load(query, cursor);
      }}
      onRefresh={() => void load(query)}
      onRequestDownloadUrl={async (id) => {
        if (
          !media.rows?.some((row) => row.mediaId === id && row.deviceId === device.id && row.status === 'AVAILABLE')
        ) {
          throw deviceScopeMismatch();
        }
        return createMediaDownloadUrl(api, id);
      }}
    />
  );
}
export function AuditLogsController({ api, session }: { readonly api: ApiClient; readonly session: SessionSnapshot }) {
  const [filter, setFilter] = useState<AuditLogListFilter>({});
  const [sort, setSort] = useState(DEFAULT_AUDIT_LOG_SORT);
  const [detail, setDetail] = useState<AuditDetailState>({ kind: 'none' });
  const detailRequest = useRef(0);
  const load = useCallback((cursor: string | null) => listAuditLogs(api, filter, sort, cursor), [api, filter, sort]);
  const logs = useCursorController(load, false);
  return (
    <AuditLogsPage
      role={roleOf(session)}
      logs={logs}
      filter={filter}
      onApplyFilter={(next) => {
        setFilter(next);
        logs.reset();
      }}
      sort={sort}
      onSort={(next: AuditLogSort) => {
        setSort(next);
        logs.reset();
      }}
      pageNumber={logs.pageNumber}
      onLoadMore={logs.next}
      onLoadPrevious={logs.prev}
      detail={detail}
      onSelectLog={(id) => {
        const request = ++detailRequest.current;
        setDetail({ kind: 'loading' });
        void getAuditLogDetail(api, id).then(
          (nextDetail) => {
            if (request === detailRequest.current) setDetail({ kind: 'ready', detail: nextDetail });
          },
          (error: unknown) => {
            if (request === detailRequest.current) setDetail({ kind: 'error', error });
          },
        );
      }}
      onCloseDetail={() => {
        detailRequest.current += 1;
        setDetail({ kind: 'none' });
      }}
      onRefresh={logs.refresh}
    />
  );
}
