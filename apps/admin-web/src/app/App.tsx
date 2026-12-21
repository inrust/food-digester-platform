import { hasPermission } from '@fdp/auth/browser';
import { ConfigurationDevicePicker, ConfigurationsPage } from '../pages/configuration/ConfigurationsPage.js';
import { Button } from '../components/ui.js';
import { DesignProvider } from '../components/DesignProvider.js';
import { translate } from '../i18n/i18n.js';
import { useEffect, useState } from 'react';
import { ToastHost, useToastQueue } from '../components/Toast.js';
import { I18nProvider, useI18n } from '../i18n/i18n.js';
import { legacySettingsTarget } from '../router/routes.js';
import { resolveRoute } from '../router/guard.js';
import { fetchOwnAccountProfile } from '../session/account-profile.js';
import type { OwnAccountProfile } from '../session/account-profile.js';
import { AppShell } from '../shell/AppShell.js';
import type { AdminWebServices } from './composition-root.js';
import { CustomersController, DashboardController, DeviceGroupsController, SitesController } from './controllers.js';
import {
  AlarmsController,
  DeviceManageController,
  DeviceUsersController,
  DeviceViewController,
  LicensesController,
} from './feature-controllers.js';
import {
  AuditLogsController,
  DeviceOperateController,
  EsgDevicesController,
  EsgOverviewController,
  MediaController,
  OtaCampaignsController,
  OtaPackagesController,
} from './operations-controllers.js';
import { LoginPage } from './LoginPage.js';
import {
  contractDetailGroupReturnPath,
  deviceGroupsReturnPath,
  deviceWorkbenchId,
  deviceWorkbenchPath,
  groupFiltersFromContext,
  uniqueQueryId,
  withGroupFilters,
} from '../router/device-navigation.js';
import { ValidatedDeviceWorkbench } from './DeviceWorkbench.js';
import { DeviceIdentityProvider } from '../pages/devices/device-identity.js';
import { currentBrowserLocation, safeReturnPath, useBrowserRouter } from './browser-router.js';
import {
  ConsumablesController,
  ContractDetailController,
  ContractNewController,
  ContractsController,
  SettingsController,
} from './business-controllers.js';

interface AppHistoryState {
  readonly deviceGroups?: {
    readonly scope: string;
    readonly search: string;
    readonly cursors: readonly (string | null)[];
  };
  readonly contractFromDeviceGroups?: string;
}

export const IMPLEMENTED_PAGE_STATES = [
  'login',
  'forbidden',
  'dashboard',
  'device-group',
  'customers',
  'sites',
  'device-view',
  'device-manage',
  'licenses',
  'configurations',
  'device-users',
  'alarms',
  'esg-overview',
  'esg-device',
  'device-operate',
  'ota-campaigns',
  'ota-packages',
  'media',
  'audit-logs',
  'settings',
  'contract-modify',
  'contract-new',
  'contract-detail',
  'device-consumable',
] as const;
function ForbiddenPage({ onNavigate }: { onNavigate: (path: string) => void }) {
  return (
    <main className="standalone-page">
      <h1>403</h1>
      <p>{translate('ui.aeed26f03ff5')}</p>
      <Button onClick={() => onNavigate('/dashboard')}>{translate('ui.13e491d46e85')}</Button>
    </main>
  );
}
function NotFoundPage({ onNavigate }: { onNavigate: (path: string) => void }) {
  return (
    <main className="standalone-page">
      <h1>404</h1>
      <p>{translate('ui.db6114c405c1')}</p>
      <Button onClick={() => onNavigate('/dashboard')}>{translate('ui.13e491d46e85')}</Button>
    </main>
  );
}
export function AdminWebApp({ services }: { readonly services: AdminWebServices }) {
  // FE-19：i18n 顶层挂载（语言切换即时生效；localStorage 持久化，刷新/重新登录保持）
  return (
    <I18nProvider>
      <DesignProvider>
        <AdminWebAppInner services={services} />
      </DesignProvider>
    </I18nProvider>
  );
}
function AdminWebAppInner({ services }: { readonly services: AdminWebServices }) {
  // Re-render legacy translate() pages on language changes without remounting unsaved forms.
  useI18n();
  const { location, navigate } = useBrowserRouter();
  const [sessionRevision, setSessionRevision] = useState(0);
  const [account, setAccount] = useState<{ key: string; profile: OwnAccountProfile } | null>(null);
  const navigateWithinApp = navigate;
  const toasts = useToastQueue();
  const session = services.session.current();
  useEffect(
    () =>
      services.session.onClear((reason) => {
        setAccount(null);
        setSessionRevision((value) => value + 1);
        // 只保留当前目标，丢弃命令、确认文本和其余 URL 参数。
        const current = currentBrowserLocation();
        const target =
          reason === 'reauthenticate' && current.pathname === '/devices/operate'
            ? new URLSearchParams(current.search).get('deviceId')
            : null;
        const login = target
          ? '/login?returnTo=' + encodeURIComponent('/devices/operate?deviceId=' + encodeURIComponent(target))
          : '/login';
        navigate(login, { replace: true });
      }),
    [navigate, services.session],
  );
  const accountKey = session === null ? null : JSON.stringify([sessionRevision, session.subject, session.username]);
  useEffect(() => {
    if (accountKey === null) return;
    const request = new AbortController();
    void fetchOwnAccountProfile(services.api, request.signal).then(
      (profile) => {
        if (!request.signal.aborted) setAccount({ key: accountKey, profile });
      },
      () => {
        // Login identity remains available when the business profile cannot be read.
      },
    );
    return () => request.abort();
  }, [accountKey, services.api]);
  const verdict = resolveRoute(location.pathname, session);
  const legacyTarget =
    location.pathname === '/business-settings'
      ? '/settings'
      : session === null
        ? null
        : location.pathname === '/customers' && verdict.kind === 'allow'
          ? '/contracts/customers'
          : location.pathname === '/sites' && verdict.kind === 'allow'
            ? `/devices/sites${location.search}${location.hash}`
            : legacySettingsTarget(location.pathname, location.search, location.hash);
  useEffect(() => {
    if (legacyTarget !== null) {
      navigate(legacyTarget, { replace: true });
    } else if (verdict.kind === 'redirect-login') {
      navigate(`/login?returnTo=${encodeURIComponent(`${verdict.returnTo}${location.search}${location.hash}`)}`, {
        replace: true,
      });
    } else if (verdict.kind === 'redirect-home') {
      navigate(verdict.home, { replace: true });
    }
  }, [
    location.pathname,
    location.search,
    location.hash,
    legacyTarget,
    navigate,
    verdict.kind,
    verdict.kind === 'redirect-login' ? verdict.returnTo : '',
    verdict.kind === 'redirect-home' ? verdict.home : '',
  ]);
  if (legacyTarget !== null || verdict.kind === 'redirect-login' || verdict.kind === 'redirect-home') return null;
  if (verdict.kind === 'not-found') return <NotFoundPage onNavigate={navigate} />;
  if (verdict.kind === 'forbidden' || verdict.route.pageState === 'forbidden')
    return <ForbiddenPage onNavigate={navigate} />;
  if (verdict.route.pageState === 'login') {
    return (
      <LoginPage
        auth={services.auth}
        onAuthenticated={() => {
          setSessionRevision((value) => value + 1);
          navigate(safeReturnPath(new URLSearchParams(location.search).get('returnTo')), { replace: true });
        }}
      />
    );
  }
  if (session === null) return null;
  const sessionScope = `${session.username}:${session.customerId}:${session.roles.join(',')}`;
  const pageHistory = location.state as AppHistoryState | null;
  const scopeId = deviceWorkbenchId(location.pathname, location.search);
  const chooseDevice = () => navigate(deviceGroupsReturnPath(location.search));
  const inDeviceContext = (render: Parameters<typeof ValidatedDeviceWorkbench>[0]['children']) => (
    <ValidatedDeviceWorkbench
      key={JSON.stringify([sessionScope, location.pathname, scopeId])}
      api={services.api}
      requestedId={scopeId ?? ''}
      customerId={session.customerId}
      onChoose={chooseDevice}
    >
      {render}
    </ValidatedDeviceWorkbench>
  );
  let page;
  switch (verdict.route.pageState) {
    case 'dashboard':
      page = <DashboardController api={services.api} session={session} onNavigate={navigate} />;
      break;
    case 'device-group': {
      const saved = pageHistory?.deviceGroups;
      page = (
        <DeviceGroupsController
          key={sessionScope}
          api={services.api}
          session={session}
          toasts={toasts}
          search={location.search}
          onNavigate={navigate}
          initialCursors={saved?.scope === sessionScope && saved.search === location.search ? saved.cursors : undefined}
          onSavePage={(cursors) => {
            if (window.location.pathname !== location.pathname || window.location.search !== location.search) return;
            window.history.replaceState(
              { deviceGroups: { scope: sessionScope, search: location.search, cursors } } satisfies AppHistoryState,
              '',
            );
          }}
          onOpenContract={(path) => {
            navigate(path, { state: { contractFromDeviceGroups: sessionScope } satisfies AppHistoryState });
          }}
        />
      );
      break;
    }
    case 'customers':
      page = <CustomersController api={services.api} session={session} toasts={toasts} />;
      break;
    case 'sites':
      page = (
        <SitesController
          key={`${sessionScope}:${location.search}`}
          api={services.api}
          session={session}
          toasts={toasts}
          search={location.search}
          onNavigate={navigate}
        />
      );
      break;
    case 'device-view':
      page = (
        <DeviceViewController api={services.api} session={session} search={location.search} onNavigate={navigate} />
      );
      break;
    case 'device-manage':
      page = (
        <DeviceManageController
          key={`${sessionScope}:${location.search}`}
          api={services.api}
          session={session}
          search={location.search}
          onNavigate={navigate}
        />
      );
      break;
    case 'licenses': {
      const contractId = uniqueQueryId(location.search, 'contractId');
      const linkedLicense = uniqueQueryId(location.search, 'licenseId');
      page =
        contractId !== null || scopeId !== null || linkedLicense !== null ? (
          <LicensesController
            key={JSON.stringify([sessionScope, contractId, scopeId])}
            api={services.api}
            session={session}
            search={location.search}
            onNavigate={navigate}
          />
        ) : (
          <section className="detail-stack" data-testid="licenses-page">
            <h1>{translate('menu.licenses')}</h1>
            <p>{translate('cmpT07.chooseLicenseContext')}</p>
            <div className="action-row">
              <Button type="button" data-testid="license-choose-device" onClick={chooseDevice}>
                {translate('deviceWorkbench.chooseDevice')}
              </Button>
            </div>
          </section>
        );
      break;
    }
    case 'configurations': {
      const groupFilters = groupFiltersFromContext(location.search);
      page =
        scopeId === null ? (
          <ConfigurationDevicePicker
            key={sessionScope}
            api={services.api}
            customerId={session.customerId}
            onSelect={(id) => navigate(withGroupFilters(deviceWorkbenchPath('/configurations', id), groupFilters))}
            onBack={chooseDevice}
          />
        ) : (
          inDeviceContext((device) => (
            <ConfigurationsPage
              api={services.api}
              device={device}
              canPublish={session.roles.some((role) => hasPermission(role, 'config:publish'))}
              onChoose={() => navigate(withGroupFilters('/configurations', groupFilters))}
            />
          ))
        );
      break;
    }
    case 'device-users':
      page =
        scopeId === null ? (
          <section className="detail-stack" data-testid="device-users-page">
            <h1>{translate('menu.device-users')}</h1>
            <p>{translate('cmpT07.chooseDeviceUsers')}</p>
            <Button type="button" data-testid="device-user-choose-device" onClick={chooseDevice}>
              {translate('deviceWorkbench.chooseDevice')}
            </Button>
          </section>
        ) : (
          inDeviceContext((device) => (
            <DeviceUsersController
              key={uniqueQueryId(location.search, 'deviceUserId') ?? ''}
              api={services.api}
              session={session}
              device={device}
              linkedUserId={uniqueQueryId(location.search, 'deviceUserId')}
            />
          ))
        );
      break;
    case 'alarms':
      page =
        scopeId === null ? (
          <AlarmsController api={services.api} session={session} search={location.search} onNavigate={navigate} />
        ) : (
          inDeviceContext((device) => (
            <AlarmsController
              api={services.api}
              session={session}
              search={location.search}
              onNavigate={navigate}
              device={device}
            />
          ))
        );
      break;
    case 'esg-overview':
      page = <EsgOverviewController api={services.api} session={session} />;
      break;
    case 'esg-device':
      page = <EsgDevicesController api={services.api} session={session} />;
      break;
    case 'device-operate':
      page = (
        <DeviceOperateController
          api={services.api}
          onReauthenticate={() => services.session.clearSession('reauthenticate')}
          session={session}
          search={location.search}
          onNavigate={navigate}
        />
      );
      break;
    case 'ota-campaigns':
      page = <OtaCampaignsController api={services.api} session={session} onNavigate={navigate} />;
      break;
    case 'ota-packages':
      page = (
        <OtaPackagesController
          initialModel={new URLSearchParams(location.search).get('model') ?? ''}
          api={services.api}
          session={session}
          onNavigate={navigate}
        />
      );
      break;
    case 'media':
      page =
        scopeId === null ? (
          <section className="detail-stack" data-testid="media-page">
            <h1>{translate('menu.media')}</h1>
            <p>{translate('deviceWorkbench.mediaChoose')}</p>
            <Button type="button" data-testid="media-choose-device" onClick={chooseDevice}>
              {translate('deviceWorkbench.chooseDevice')}
            </Button>
          </section>
        ) : (
          inDeviceContext((device) => <MediaController api={services.api} session={session} device={device} />)
        );
      break;
    case 'audit-logs':
      page = <AuditLogsController key={sessionScope} api={services.api} session={session} />;
      break;
    case 'settings':
      page = (
        <SettingsController
          key={sessionScope}
          api={services.api}
          session={session}
          onStatusSuccess={(message) => toasts.push('success', message)}
        />
      );
      break;
    case 'contract-modify':
      page = <ContractsController api={services.api} session={session} onNavigate={navigate} />;
      break;
    case 'contract-new':
      page = (
        <ContractNewController key={sessionScope} api={services.api} session={session} onNavigate={navigateWithinApp} />
      );
      break;
    case 'contract-detail': {
      const groupReturnPath = contractDetailGroupReturnPath(location.search);
      page = (
        <ContractDetailController
          key={`${sessionScope}:${location.search}`}
          api={services.api}
          session={session}
          search={location.search}
          fromDeviceGroups={groupReturnPath !== null}
          onBack={() => {
            if (groupReturnPath === null) navigate('/contracts');
            else if (pageHistory?.contractFromDeviceGroups === sessionScope) window.history.back();
            else navigate(groupReturnPath, { replace: true });
          }}
        />
      );
      break;
    }
    case 'device-consumable':
      page = <ConsumablesController api={services.api} session={session} />;
      break;
    default:
      page = (
        <section className="scope-notice">
          <h2>{verdict.route.label}</h2>
          <p>{translate('ui.1a5dfd366418')}</p>
        </section>
      );
  }
  return (
    <>
      <AppShell
        path={location.pathname}
        search={location.search}
        session={session}
        accountProfile={account?.key === accountKey ? account.profile : null}
        onNavigate={navigateWithinApp}
        onLogout={() => void services.auth.logout()}
      >
        <DeviceIdentityProvider key={sessionScope} api={services.api} customerId={session.customerId}>
          {page}
        </DeviceIdentityProvider>
      </AppShell>
      <ToastHost toasts={toasts.toasts} onDismiss={toasts.dismiss} />
    </>
  );
}
