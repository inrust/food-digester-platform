import { licenseWorkbenchPath } from '../router/device-navigation.js';
import { translate } from '../i18n/i18n.js';
import { hasPermission } from '@fdp/auth/browser';
import type { Role } from '@fdp/auth/browser';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApiClient } from '../api/http-client.js';
import { collectAll } from './collect-all.js';
import { fetchDevices } from '../pages/devices/devices-api.js';
import {
  activateContract,
  bindContractDevices,
  createContract,
  getContract,
  listAvailableDevices,
  listContractAssociations,
  listContractDevices,
  listContracts,
  renewContract,
  terminateContract,
  unbindContractDevices,
  updateContract,
} from '../pages/contracts/contracts-api.js';
import type { ContractListFilter } from '../pages/contracts/contracts-api.js';
import { ContractDetailPage } from '../pages/contracts/ContractDetailPage.js';
import { ContractNewPage } from '../pages/contracts/ContractNewPage.js';
import { ContractsPage } from '../pages/contracts/ContractsPage.js';
import { fetchLicenses } from '../pages/licenses/licenses-api.js';
import type { DeviceLicenseSummaryView } from '../pages/devices/types.js';
import type {
  ContractDeviceAssociationView,
  ContractDeviceDetailView,
  ContractView,
} from '../pages/contracts/types.js';
import {
  cancelConsumableRequest,
  completeConsumableRequest,
  createConsumableRequest,
  getConsumableContact,
  listConsumableRequests,
  listConsumableStatus,
  processConsumableRequest,
} from '../pages/consumables/consumables-api.js';
import type { ConsumableRequestFilter, ConsumableStatusFilter } from '../pages/consumables/consumables-api.js';
import { ConsumablesPage } from '../pages/consumables/ConsumablesPage.js';
import type { ConsumableRequestView, ConsumableStatusView } from '../pages/consumables/types.js';
import { fetchCustomers } from '../pages/customers/customers-api.js';
import { getSetting, listSettings, updateSetting } from '../pages/settings/settings-api.js';
import { canReadSettings, canReadUsers, canWriteSettings } from '../pages/settings/settings-state.js';
import { BusinessSettingsPage } from '../pages/settings/BusinessSettingsPage.js';
import { SettingsPage } from '../pages/settings/SettingsPage.js';
import type { SettingView, UserView } from '../pages/settings/types.js';
import {
  assignUserRoles,
  disableUser,
  enableUser,
  inviteUser,
  listUsers,
  setUserScope,
  triggerUserPasswordReset,
} from '../pages/settings/users-api.js';
import type { UserListFilter } from '../pages/settings/users-api.js';
import type { SessionSnapshot } from '../session/session-manager.js';
import { DEFAULT_THRESHOLDS, thresholdsFromBusinessSetting } from '../pages/consumables/consumable-state.js';
import type { ConsumableThresholdSource, ConsumableThresholds } from '../pages/consumables/consumable-state.js';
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
function queryId(search: string, name: string): string | null {
  const value = new URLSearchParams(search).get(name)?.trim();
  return value ? value : null;
}
async function listContractLicenses(api: ApiClient, contractId: string) {
  const items = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await fetchLicenses(api, { scope: { contractId } }, { cursor, limit: 100 });
    items.push(...page.items);
    cursor = page.nextCursor;
    if (cursor !== null && seen.has(cursor)) throw new Error('License pagination cursor repeated');
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
  return items;
}
export function SettingsController({
  api,
  session,
  onStatusSuccess,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
  readonly onStatusSuccess: (message: string) => void;
}) {
  const role =
    session.roles.find((candidate) => hasPermission(candidate, 'user:write')) ??
    session.roles.find(canReadUsers) ??
    roleOf(session);
  const [filter, setFilter] = useState<UserListFilter>({});
  const [users, setUsers] = useState<{
    rows: readonly UserView[] | null;
    loading?: boolean;
    error?: unknown;
    nextCursor?: string | null;
  }>({ rows: null });
  const latestUsersRequest = useRef(0);
  const loadUsers = useCallback(
    async (cursor?: string) => {
      const request = ++latestUsersRequest.current;
      if (!canReadUsers(role)) return setUsers({ rows: [] });
      setUsers((current) => ({ ...current, loading: true }));
      try {
        const page = await listUsers(api, filter, cursor);
        if (latestUsersRequest.current !== request) return;
        setUsers((current) => ({
          rows: cursor === undefined ? page.rows : [...(current.rows ?? []), ...page.rows],
          nextCursor: page.nextCursor,
        }));
      } catch (error) {
        if (latestUsersRequest.current === request) setUsers({ rows: [], error });
      }
    },
    [api, filter, role],
  );
  useEffect(() => {
    void loadUsers();
    return () => {
      latestUsersRequest.current += 1;
    };
  }, [loadUsers]);
  return (
    <SettingsPage
      role={role}
      users={users}
      userFilter={filter}
      onApplyUserFilter={setFilter}
      onLoadMoreUsers={(cursor) => void loadUsers(cursor)}
      onInviteUser={(input) => inviteUser(api, input)}
      onAssignRoles={(userId, roles) => assignUserRoles(api, userId, roles)}
      onSetScope={(userId, customerId) => setUserScope(api, userId, customerId)}
      onDisableUser={(userId) => disableUser(api, userId)}
      onEnableUser={(userId) => enableUser(api, userId)}
      onStatusSuccess={onStatusSuccess}
      onResetPassword={(userId) => triggerUserPasswordReset(api, userId)}
      onRefresh={loadUsers}
    />
  );
}
export function BusinessSettingsController({
  api,
  session,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
}) {
  const writeSettings = session.roles.some(canWriteSettings);
  const [settings, setSettings] = useState<{
    rows: readonly SettingView[] | null;
    error?: unknown;
  }>({ rows: null });
  const generation = useRef(0);
  const loadSettings = useCallback(async () => {
    const request = ++generation.current;
    try {
      const rows = await listSettings(api);
      if (generation.current === request) setSettings({ rows });
    } catch (error) {
      if (generation.current === request) setSettings({ rows: [], error });
    }
  }, [api]);
  useEffect(() => {
    void loadSettings();
    return () => {
      generation.current += 1;
    };
  }, [loadSettings]);
  return (
    <BusinessSettingsPage
      writeSettings={writeSettings}
      settings={settings}
      onUpdateSetting={(key, value, version) => updateSetting(api, key, value, version)}
      onRefresh={loadSettings}
    />
  );
}
export function ContractsController({
  api,
  session,
  onNavigate,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
  readonly onNavigate: Navigate;
}) {
  const [filter, setFilter] = useState<ContractListFilter>({});
  const [contracts, setContracts] = useState<{
    rows: readonly ContractView[] | null;
    loading?: boolean;
    error?: unknown;
  }>({ rows: null });
  const [customers, setCustomers] = useState<
    readonly {
      customerId: string;
      name: string;
    }[]
  >([]);
  const [deviceCounts, setDeviceCounts] = useState<Readonly<Record<string, number | null>>>({});
  const listRequest = useRef(0);
  const load = useCallback(async () => {
    const request = ++listRequest.current;
    setContracts((current) => ({ rows: current.rows, loading: true }));
    let rows: readonly ContractView[];
    try {
      rows = await listContracts(api, filter);
    } catch (error) {
      if (request === listRequest.current) setContracts({ rows: [], error });
      return;
    }
    if (request !== listRequest.current) return;
    setDeviceCounts({});
    setContracts({ rows });
    for (const { contractId } of rows) {
      void listContractDevices(api, contractId)
        .then((devices) => devices.length)
        .catch(() => null)
        .then((count) => {
          if (request === listRequest.current) {
            setDeviceCounts((current) => ({ ...current, [contractId]: count }));
          }
        });
    }
  }, [api, filter]);
  useEffect(() => {
    void load();
    return () => {
      listRequest.current += 1;
    };
  }, [load]);
  useEffect(() => {
    void collectAll((cursor) => fetchCustomers(api, { cursor, limit: 100 })).then(
      (items) => setCustomers(items.map((customer) => ({ customerId: customer.id, name: customer.name }))),
      () => setCustomers([]),
    );
  }, [api]);
  return (
    <ContractsPage
      role={roleOf(session)}
      contracts={contracts}
      filter={filter}
      onApplyFilter={(next) => {
        listRequest.current += 1;
        setFilter(next);
      }}
      customerOptions={customers}
      deviceCounts={deviceCounts}
      onOpenNew={() => onNavigate('/contracts/new')}
      {...(session.roles.some((role) => hasPermission(role, 'customer:read'))
        ? { onOpenCustomers: () => onNavigate('/contracts/customers') }
        : {})}
      onOpenDetail={(contractId) => onNavigate(`/contracts/detail?contractId=${encodeURIComponent(contractId)}`)}
      onRefresh={() => void load()}
    />
  );
}
export function ContractNewController({
  api,
  session,
  onNavigate,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
  readonly onNavigate: Navigate;
}) {
  const [customers, setCustomers] = useState<{
    readonly items: readonly { customerId: string; name: string }[];
    readonly loading: boolean;
    readonly error?: unknown;
  }>({ items: [], loading: true });
  const generation = useRef(0);
  const loadCustomers = useCallback(async () => {
    const request = ++generation.current;
    setCustomers((current) => ({ items: current.items, loading: true }));
    try {
      const items = await collectAll((cursor) => fetchCustomers(api, { cursor, limit: 100 }));
      if (request === generation.current) {
        setCustomers({
          items: items.map((customer) => ({ customerId: customer.id, name: customer.name })),
          loading: false,
        });
      }
    } catch (error) {
      if (request === generation.current) setCustomers((current) => ({ ...current, loading: false, error }));
    }
  }, [api]);
  useEffect(() => {
    void loadCustomers();
    return () => {
      generation.current += 1;
    };
  }, [loadCustomers]);
  return (
    <ContractNewPage
      customerOptions={customers.items}
      customersLoading={customers.loading}
      {...(customers.error !== undefined ? { customersError: customers.error } : {})}
      canCreateCustomer={session.roles.some((role) => hasPermission(role, 'customer:write'))}
      onRefreshCustomers={loadCustomers}
      onFindContract={async (contractNumber) =>
        (await listContracts(api, { contractNumber })).find((row) => row.contractNumber === contractNumber) ?? null
      }
      onOpenContract={(contractId) => onNavigate(`/contracts/detail?contractId=${encodeURIComponent(contractId)}`)}
      onCreate={(input) => createContract(api, input)}
      onListAvailable={(contractId) => listAvailableDevices(api, contractId)}
      onBind={(contractId, deviceIds, reason) => bindContractDevices(api, contractId, deviceIds, reason)}
      onCancel={() => onNavigate('/contracts')}
      onDone={() => onNavigate('/contracts')}
    />
  );
}
export function ContractDetailController({
  api,
  session,
  search,
  onNavigate,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
  readonly search: string;
  readonly onNavigate: Navigate;
}) {
  const contractId = queryId(search, 'contractId');
  const [contract, setContract] = useState<ContractView | null>(null);
  const [contractError, setContractError] = useState<unknown>();
  const [devices, setDevices] = useState<{
    rows: readonly ContractDeviceDetailView[] | null;
    error?: unknown;
  }>({
    rows: null,
  });
  const [associations, setAssociations] = useState<readonly ContractDeviceAssociationView[] | null>(null);
  const [associationsError, setAssociationsError] = useState<unknown>();
  const [customerName, setCustomerName] = useState<string | null>(null);
  const [licenses, setLicenses] = useState<Readonly<Record<string, DeviceLicenseSummaryView | null>>>({});
  const [licenseError, setLicenseError] = useState<unknown>();
  const loadGeneration = useRef(0);
  const canReadLicenses = session.roles.some((role) => hasPermission(role, 'license:read'));
  const load = useCallback(async () => {
    if (contractId === null) return setContractError(new Error(translate('ui.0eb22b066a9a')));
    const generation = ++loadGeneration.current;
    setLicenses({});
    setDevices({ rows: null });
    setContractError(undefined);
    setLicenseError(undefined);
    setAssociationsError(undefined);
    const results = await Promise.allSettled([
      getContract(api, contractId),
      listContractDevices(api, contractId),
      listContractAssociations(api, contractId),
    ]);
    if (generation !== loadGeneration.current) return;
    if (results[0].status === 'fulfilled') {
      const nextContract = results[0].value;
      setContract(nextContract);
      void collectAll((cursor) => fetchCustomers(api, { cursor, limit: 100 })).then(
        (items) => {
          if (generation === loadGeneration.current)
            setCustomerName(items.find((customer) => customer.id === nextContract.customerId)?.name ?? null);
        },
        () => {
          if (generation === loadGeneration.current) setCustomerName(null);
        },
      );
    } else setContractError(results[0].reason);
    setDevices(results[1].status === 'fulfilled' ? { rows: results[1].value } : { rows: [], error: results[1].reason });
    if (results[2].status === 'fulfilled') setAssociations(results[2].value);
    else setAssociationsError(results[2].reason);
    if (canReadLicenses && results[0].status === 'fulfilled' && results[1].status === 'fulfilled') {
      try {
        const allLicenses = await listContractLicenses(api, contractId);
        if (generation !== loadGeneration.current) return;
        const customerId = results[0].value.customerId;
        const summaries: Record<string, DeviceLicenseSummaryView | null> = {};
        for (const { device } of results[1].value) {
          const license = allLicenses.find(
            (candidate) =>
              candidate.customerId === customerId &&
              candidate.deviceId === device.deviceId &&
              candidate.status === device.licenseStatus,
          );
          summaries[device.deviceId] = license
            ? {
                licenseId: license.licenseId,
                status: license.status,
                validFrom: license.validFrom,
                validTo: license.validTo,
                entitlements: license.entitlements.filter((entry) => entry.enabled).map((entry) => entry.code),
              }
            : null;
        }
        setLicenses(summaries);
      } catch (error) {
        if (generation !== loadGeneration.current) return;
        setLicenses({});
        setLicenseError(error);
      }
    } else {
      setLicenses({});
    }
  }, [api, canReadLicenses, contractId]);
  useEffect(() => {
    void load();
    return () => {
      loadGeneration.current += 1;
    };
  }, [load]);
  const requireId = () => {
    if (contractId === null) throw new Error(translate('ui.0eb22b066a9a'));
    return contractId;
  };
  return (
    <ContractDetailPage
      role={roleOf(session)}
      contract={contract}
      {...(contractError !== undefined ? { contractError } : {})}
      customerName={customerName}
      devices={devices}
      associations={associations}
      {...(associationsError !== undefined ? { associationsError } : {})}
      licenses={licenses}
      {...(licenseError !== undefined ? { licenseError } : {})}
      onOpenLicense={(licenseId, deviceId) =>
        onNavigate(
          licenseWorkbenchPath({
            contractId: requireId(),
            licenseId,
            ...(deviceId ? { deviceId } : {}),
          }),
        )
      }
      {...(canReadLicenses
        ? { onOpenLicenses: () => onNavigate(licenseWorkbenchPath({ contractId: requireId() })) }
        : {})}
      onListAvailable={() => listAvailableDevices(api, requireId())}
      onEdit={(input, version) => updateContract(api, requireId(), input, version)}
      onActivate={(reason, version) => activateContract(api, requireId(), reason, version)}
      onRenew={(newEndDate, reason, version) => renewContract(api, requireId(), newEndDate, reason, version)}
      onTerminate={(reason, version) => terminateContract(api, requireId(), reason, version)}
      onBind={(deviceIds, reason) => bindContractDevices(api, requireId(), deviceIds, reason)}
      onUnbind={(deviceIds, reason) => unbindContractDevices(api, requireId(), deviceIds, reason)}
      onBack={() => onNavigate('/contracts')}
      onRefresh={() => void load()}
    />
  );
}
export function ConsumablesController({
  api,
  session,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
}) {
  const role = roleOf(session);
  const fixedCustomerId = session.customerId;
  const [thresholdConfig, setThresholdConfig] = useState<{
    readonly thresholds: ConsumableThresholds;
    readonly source: ConsumableThresholdSource;
  }>(() => ({
    thresholds: DEFAULT_THRESHOLDS,
    source: canReadSettings(role) ? { kind: 'loading' } : { kind: 'fallback', reason: 'NOT_AUTHORIZED' },
  }));
  const [statusFilter, setStatusFilter] = useState<ConsumableStatusFilter>(
    fixedCustomerId === null ? {} : { customerId: fixedCustomerId },
  );
  const [statusCursor, setStatusCursor] = useState<string | null>(null);
  const [statusPrevious, setStatusPrevious] = useState<readonly (string | null)[]>([]);
  const [requestFilter, setRequestFilter] = useState<ConsumableRequestFilter>(
    fixedCustomerId === null ? {} : { customerId: fixedCustomerId },
  );
  const [status, setStatus] = useState<{
    rows: readonly ConsumableStatusView[] | null;
    loading?: boolean;
    error?: unknown;
    nextCursor?: string | null;
  }>({
    rows: null,
  });
  const [requests, setRequests] = useState<{
    rows: readonly ConsumableRequestView[] | null;
    error?: unknown;
    legacyCreationOffered: boolean;
  }>({
    rows: null,
    legacyCreationOffered: false,
  });
  const statusQuery = useMemo<ConsumableStatusFilter>(
    () => (fixedCustomerId === null ? statusFilter : { ...statusFilter, customerId: fixedCustomerId }),
    [fixedCustomerId, statusFilter],
  );
  const requestQuery = useMemo<ConsumableRequestFilter>(
    () => (fixedCustomerId === null ? requestFilter : { ...requestFilter, customerId: fixedCustomerId }),
    [fixedCustomerId, requestFilter],
  );
  const latestLoad = useRef(0);
  const load = useCallback(async () => {
    const generation = ++latestLoad.current;
    setStatus((old) => ({ ...old, loading: true, error: undefined }));
    const [statusResult, requestResult] = await Promise.allSettled([
      listConsumableStatus(api, statusQuery, { cursor: statusCursor, limit: 50 }),
      listConsumableRequests(api, requestQuery),
    ]);
    if (generation !== latestLoad.current) return;
    setStatus(
      statusResult.status === 'fulfilled'
        ? { rows: statusResult.value.items, loading: false, nextCursor: statusResult.value.nextCursor }
        : { rows: [], loading: false, error: statusResult.reason },
    );
    setRequests((previous) =>
      requestResult.status === 'fulfilled'
        ? { rows: requestResult.value.items, legacyCreationOffered: requestResult.value.legacyCreationOffered }
        : { ...previous, rows: [], error: requestResult.reason },
    );
  }, [api, requestQuery, statusCursor, statusQuery]);
  useEffect(() => {
    void load();
    return () => {
      latestLoad.current += 1;
    };
  }, [load]);
  useEffect(() => {
    if (!canReadSettings(role)) return;
    let active = true;
    void getSetting(api, 'alarm.thresholds').then(
      (setting) => {
        if (active) setThresholdConfig(thresholdsFromBusinessSetting(setting));
      },
      () => {
        if (active)
          setThresholdConfig({ thresholds: DEFAULT_THRESHOLDS, source: { kind: 'fallback', reason: 'LOAD_FAILED' } });
      },
    );
    return () => {
      active = false;
    };
  }, [api, role]);
  return (
    <ConsumablesPage
      role={role}
      statusFilter={statusQuery}
      onApplyStatusFilter={(filter) => {
        setStatusPrevious([]);
        setStatusCursor(null);
        setStatusFilter(filter);
      }}
      onNextStatusPage={(cursor) => {
        setStatusPrevious((values) => [...values, statusCursor]);
        setStatusCursor(cursor);
      }}
      onPrevStatusPage={() => {
        setStatusPrevious((values) => {
          if (values.length === 0) return values;
          setStatusCursor(values.at(-1) ?? null);
          return values.slice(0, -1);
        });
      }}
      status={{ ...status, hasPrevPage: statusPrevious.length > 0 }}
      onLoadContact={(deviceId) => getConsumableContact(api, deviceId)}
      requests={requests}
      legacyCreationOffered={requests.legacyCreationOffered}
      requestFilter={requestQuery}
      onApplyRequestFilter={setRequestFilter}
      onLoadRequestDevices={async () => {
        const filter = fixedCustomerId === null ? undefined : { customerId: fixedCustomerId };
        const devices = await collectAll((cursor) => fetchDevices(api, filter, { cursor, limit: 100 }));
        return devices
          .filter(
            (device) =>
              device.customer !== null &&
              device.lifecycleStatus !== 'Retired' &&
              (fixedCustomerId === null || device.customer.id === fixedCustomerId),
          )
          .map((device) => ({
            value: device.id,
            label: [device.alias, device.serialNumber, device.id].filter(Boolean).join(' · '),
          }));
      }}
      onCreateRequest={(deviceId, type, note) => createConsumableRequest(api, deviceId, type, note)}
      onProcess={(requestId, note, version) => processConsumableRequest(api, requestId, note, version)}
      onComplete={(requestId, note, version) => completeConsumableRequest(api, requestId, note, version)}
      onCancel={(requestId, note, version) => cancelConsumableRequest(api, requestId, note, version)}
      onRefresh={() => void load()}
      thresholds={thresholdConfig.thresholds}
      thresholdSource={thresholdConfig.source}
    />
  );
}
