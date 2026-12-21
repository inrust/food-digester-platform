import { deviceLabel } from '../pages/devices/device-identity.js';
import { translate } from '../i18n/i18n.js';
import { hasPermission } from '@fdp/auth/browser';
import type { Role } from '@fdp/auth/browser';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApiClient } from '../api/http-client.js';
import { collectAll } from './collect-all.js';
import { useCursorController } from './cursor-controller.js';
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
import type { ConsumableRequestView, ConsumableStatusView, OpenCounts } from '../pages/consumables/types.js';
import { createSite, fetchSites } from '../pages/sites/sites-api.js';
import { fetchCustomers } from '../pages/customers/customers-api.js';
import { canReadUsers } from '../pages/settings/settings-state.js';
import { SettingsPage } from '../pages/settings/SettingsPage.js';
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
  const loadUsers = useCallback(
    async (cursor: string | null) => {
      if (!canReadUsers(role)) return { items: [], nextCursor: null };
      return listUsers(api, filter, cursor);
    },
    [api, filter, role],
  );
  const users = useCursorController(loadUsers, false);
  return (
    <SettingsPage
      role={role}
      users={users}
      userFilter={filter}
      onApplyUserFilter={(next) => {
        setFilter(next);
        users.reset();
      }}
      onLoadMoreUsers={users.next}
      onLoadPreviousUsers={users.prev}
      onInviteUser={(input) => inviteUser(api, input)}
      onAssignRoles={(userId, roles) => assignUserRoles(api, userId, roles)}
      onSetScope={(userId, customerId) => setUserScope(api, userId, customerId)}
      onDisableUser={(userId) => disableUser(api, userId)}
      onEnableUser={(userId) => enableUser(api, userId)}
      onStatusSuccess={onStatusSuccess}
      onResetPassword={(userId) => triggerUserPasswordReset(api, userId)}
      onRefresh={users.refresh}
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
    for (const { contractId, siteScoped } of rows) {
      void listContractDevices(api, contractId)
        .then((devices) => (siteScoped ? new Set(devices.map(({ device }) => device.deviceId)).size : devices.length))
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
      onOpenDetail={(contractId) => onNavigate(`/contracts/detail?contractId=${encodeURIComponent(contractId)}`)}
      onRefresh={() => void load()}
    />
  );
}
function useContractSiteList(api: ApiClient) {
  return useCallback(
    (contractId: string) => collectAll((cursor) => fetchSites(api, { contractId }, { cursor, limit: 100 })),
    [api],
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
  const listSites = useContractSiteList(api);
  const canCreateSite = session.roles.some((role) => hasPermission(role, 'site:write'));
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
      onFindCustomerMaster={async (customerId) => {
        const matches = (await listContracts(api, { customerId })).filter((row) => row.customerId === customerId);
        return matches.length === 1 ? (matches[0] ?? null) : null;
      }}
      onListSites={listSites}
      onCreateSite={
        canCreateSite
          ? (contract, input) => createSite(api, contract.customerId, input, contract.contractId)
          : undefined
      }
      onOpenContract={(contractId) => onNavigate(`/contracts/detail?contractId=${encodeURIComponent(contractId)}`)}
      onCreate={(input) => createContract(api, input)}
      onListAvailable={(contractId, scope) => listAvailableDevices(api, contractId, scope)}
      onBind={(contractId, deviceIds, reason, scope) => bindContractDevices(api, contractId, deviceIds, reason, scope)}
      onCancel={() => onNavigate('/contracts')}
      onDone={() => onNavigate('/contracts')}
    />
  );
}
export function ContractDetailController({
  api,
  session,
  search,
  fromDeviceGroups,
  onBack,
}: {
  readonly api: ApiClient;
  readonly session: SessionSnapshot;
  readonly search: string;
  readonly fromDeviceGroups: boolean;
  readonly onBack: () => void;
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
  const listSites = useContractSiteList(api);
  const canCreateSite = session.roles.some((role) => hasPermission(role, 'site:write'));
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
      onListSites={listSites}
      onCreateSite={
        canCreateSite && contract ? (input) => createSite(api, contract.customerId, input, requireId()) : undefined
      }
      onListAvailable={(scope) => listAvailableDevices(api, requireId(), scope)}
      onEdit={(input, version) => updateContract(api, requireId(), input, version)}
      onActivate={(reason, version) => activateContract(api, requireId(), reason, version)}
      onRenew={(newEndDate, reason, version, next) =>
        renewContract(api, requireId(), newEndDate, reason, version, next)
      }
      onTerminate={(reason, version) => terminateContract(api, requireId(), reason, version)}
      onBind={(deviceIds, reason, scope) => bindContractDevices(api, requireId(), deviceIds, reason, scope)}
      onUnbind={(ids, reason, scoped) => unbindContractDevices(api, requireId(), ids, reason, scoped)}
      fromDeviceGroups={fromDeviceGroups}
      onBack={onBack}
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
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ConsumableStatusFilter>({});
  const [statusCursors, setStatusCursors] = useState<string[]>([]);
  const statusCursor = statusCursors.at(-1) ?? null;
  const [requestFilter, setRequestFilter] = useState<ConsumableRequestFilter>({ status: 'OPEN' });
  const [requestCursors, setRequestCursors] = useState<string[]>([]);
  const requestCursor = requestCursors.at(-1) ?? null;
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState<{
    rows: readonly ConsumableStatusView[] | null;
    error?: unknown;
    nextCursor?: string | null;
  }>({ rows: null });
  const [requests, setRequests] = useState<{
    rows: readonly ConsumableRequestView[] | null;
    error?: unknown;
    nextCursor?: string | null;
    openCounts?: OpenCounts | undefined;
    legacyCreationOffered: boolean;
  }>({ rows: null, legacyCreationOffered: false });
  const statusQuery = useMemo<ConsumableStatusFilter>(
    () => (fixedCustomerId === null ? statusFilter : { ...statusFilter, customerId: fixedCustomerId }),
    [fixedCustomerId, statusFilter],
  );
  const requestQuery = useMemo<ConsumableRequestFilter>(
    () => (fixedCustomerId === null ? requestFilter : { ...requestFilter, customerId: fixedCustomerId }),
    [fixedCustomerId, requestFilter],
  );
  useEffect(() => {
    let active = true;
    setRequests((previous) => ({ rows: null, legacyCreationOffered: previous.legacyCreationOffered }));
    void listConsumableRequests(api, requestQuery, { cursor: requestCursor, limit: 50 }).then(
      ({ items, openCounts, nextCursor, legacyCreationOffered }) => {
        if (active) setRequests({ rows: items, openCounts, nextCursor, legacyCreationOffered });
      },
      (error) => {
        if (active) setRequests({ rows: [], error, legacyCreationOffered: false });
      },
    );
    return () => {
      active = false;
    };
  }, [api, requestQuery, requestCursor, revision]);
  useEffect(() => {
    if (!directoryOpen) return;
    let active = true;
    setStatus({ rows: null });
    void listConsumableStatus(api, statusQuery, { cursor: statusCursor, limit: 50 }).then(
      ({ items, nextCursor }) => {
        if (active) setStatus({ rows: items, nextCursor });
      },
      (error) => {
        if (active) setStatus({ rows: [], error });
      },
    );
    return () => {
      active = false;
    };
  }, [api, directoryOpen, statusQuery, statusCursor, revision]);
  return (
    <ConsumablesPage
      role={role}
      onDirectoryToggle={setDirectoryOpen}
      statusFilter={statusQuery}
      onApplyStatusFilter={(filter) => {
        setStatusCursors([]);
        setStatusFilter(filter);
      }}
      onNextStatusPage={(cursor) => setStatusCursors((values) => [...values, cursor])}
      onPrevStatusPage={() => setStatusCursors((values) => values.slice(0, -1))}
      status={{ ...status, hasPrevPage: statusCursors.length > 0 }}
      canReadContact={session.roles.some(
        (entry) => entry === 'PlatformSuperAdmin' || entry === 'PlatformOperator' || entry === 'CustomerAdmin',
      )}
      onLoadContact={(deviceId) => getConsumableContact(api, deviceId)}
      requests={requests}
      legacyCreationOffered={requests.legacyCreationOffered}
      requestFilter={requestQuery}
      onApplyRequestFilter={(filter) => {
        setRequestCursors([]);
        setRequestFilter(filter);
      }}
      requestPage={requestCursors.length + 1}
      onNextRequestPage={(cursor) => setRequestCursors((values) => [...values, cursor])}
      onPrevRequestPage={() => setRequestCursors((values) => values.slice(0, -1))}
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
            label: deviceLabel(device),
            serialNumber: device.serialNumber,
          }));
      }}
      onCreateRequest={(deviceId, type, note) => createConsumableRequest(api, deviceId, type, note)}
      onProcess={(requestId, note, version) => processConsumableRequest(api, requestId, note, version)}
      onComplete={(requestId, note, version) => completeConsumableRequest(api, requestId, note, version)}
      onCancel={(requestId, note, version) => cancelConsumableRequest(api, requestId, note, version)}
      onRefresh={() => {
        setRequestCursors([]);
        setRevision((v) => v + 1);
      }}
    />
  );
}
