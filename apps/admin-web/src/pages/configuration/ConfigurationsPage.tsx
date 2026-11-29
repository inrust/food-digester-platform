import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiClient } from '../../api/http-client.js';
import { useDevicePicker } from '../../app/device-picker.js';
import { deviceScopeMismatch } from '../../app/DeviceWorkbench.js';
import { Button, Input, TextArea } from '../../components/ui.js';
import { ErrorNotice } from '../../components/ErrorNotice.js';
import { Modal } from '../../components/Modal.js';
import { TimeText, DEFAULT_TIME_ZONE } from '../../components/TimeText.js';
import { zonedDateTimeToUtcIso } from '../../components/date-time.js';
import { translate } from '../../i18n/i18n.js';
import { deviceLabel } from '../devices/device-identity.js';
import type { DeviceView } from '../devices/types.js';
import {
  createDeviceConfigurationVersion,
  fetchConfigurationVersionStatus,
  fetchDeviceConfigurationEditor,
  publishDeviceConfigurationVersion,
} from './configuration-api.js';
import { CONFIG_SYNC_STATUS_LABELS, parseConfigurationJson } from './configuration-state.js';
import type {
  ConfigurationSyncStatusTargetView,
  ConfigurationVersionView,
  DeviceConfigurationEditorView,
} from './types.js';

type VersionRef = Pick<ConfigurationVersionView, 'configurationId' | 'version' | 'versionId'>;
type ReceiptState =
  | { kind: 'loading' }
  | { kind: 'ready'; target: ConfigurationSyncStatusTargetView | undefined }
  | { kind: 'error'; error: unknown };

const jsonText = (payload: object) => JSON.stringify(payload, null, 2);

export function ConfigurationDevicePicker({
  api,
  customerId,
  onSelect,
  onBack,
}: {
  readonly api: ApiClient;
  readonly customerId: string | null;
  readonly onSelect: (deviceId: string) => void;
  readonly onBack: () => void;
}) {
  const { options, state, retry } = useDevicePicker(api, customerId);
  return (
    <section className="detail-stack" data-testid="configurations-page">
      <h1>{translate('ui.9ecf700c43d4')}</h1>
      <p>{translate('configuration.editor.choose')}</p>
      <div className="dialog-field">
        <label htmlFor="config-device-select">{translate('deviceWorkbench.chooseDevice')}</label>
        <select
          id="config-device-select"
          data-testid="config-device-select"
          value=""
          disabled={state.status !== 'ready' || options.devices.length === 0}
          onChange={(event) => {
            if (options.devices.some(({ value }) => value === event.target.value)) onSelect(event.target.value);
          }}
        >
          <option value="">{translate('deviceWorkbench.chooseDevice')}</option>
          {options.devices.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {state.status === 'error' ? (
        <div>
          <ErrorNotice error={state.error} />
          <Button type="button" onClick={retry}>
            {translate('detail.retry')}
          </Button>
        </div>
      ) : null}
      {state.status === 'loading' ? <p role="status">{translate('devicePicker.loading')}</p> : null}
      {state.status === 'ready' && options.devices.length === 0 ? <p>{translate('devicePicker.empty')}</p> : null}
      <Button type="button" data-testid="config-choose-device" onClick={onBack}>
        {translate('ui.6668806c8a06')}
      </Button>
    </section>
  );
}

export function ConfigurationsPage({
  api,
  device,
  canPublish,
  onChoose,
}: {
  readonly api: ApiClient;
  readonly device: Pick<DeviceView, 'id' | 'serialNumber' | 'alias'>;
  readonly canPublish: boolean;
  readonly onChoose: () => void;
}) {
  const [editor, setEditor] = useState<DeviceConfigurationEditorView | null>(null);
  const [readError, setReadError] = useState<unknown>(null);
  const readRequest = useRef<AbortController | null>(null);
  const [text, setText] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [notice, setNotice] = useState('');
  const [writeError, setWriteError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [publish, setPublish] = useState<{ draft: ConfigurationVersionView; reason: string; localTime: string } | null>(
    null,
  );
  const [selectedStatus, setSelectedStatus] = useState<VersionRef | null>(null);
  const [loadedReceipt, setReceipt] = useState<{ versionId: string; state: ReceiptState } | null>(null);
  const [statusAttempt, retryStatus] = useState(0);

  const load = useCallback(() => {
    readRequest.current?.abort();
    const request = new AbortController();
    readRequest.current = request;
    setReadError(null);
    void fetchDeviceConfigurationEditor(api, device.id, request.signal)
      .then((result) => {
        if (result.deviceId !== device.id) throw deviceScopeMismatch();
        if (!request.signal.aborted) setEditor(result);
      })
      .catch((error: unknown) => {
        if (!request.signal.aborted) setReadError(error);
      });
  }, [api, device.id]);

  useEffect(() => {
    load();
    return () => readRequest.current?.abort();
  }, [load]);

  const statusVersion = selectedStatus ?? editor?.effective;
  const receipt: ReceiptState =
    loadedReceipt && loadedReceipt.versionId === statusVersion?.versionId ? loadedReceipt.state : { kind: 'loading' };
  useEffect(() => {
    if (!statusVersion) return;
    const request = new AbortController();
    const finish = (state: ReceiptState) => setReceipt({ versionId: statusVersion.versionId, state });
    finish({ kind: 'loading' });
    void fetchConfigurationVersionStatus(api, statusVersion, request.signal)
      .then((data) => {
        if (data.configurationId !== statusVersion.configurationId || data.version !== statusVersion.version) {
          throw deviceScopeMismatch();
        }
        if (!request.signal.aborted) {
          finish({ kind: 'ready', target: data.targets.find(({ deviceId }) => deviceId === device.id) });
        }
      })
      .catch((error: unknown) => {
        if (!request.signal.aborted) finish({ kind: 'error', error });
      });
    return () => request.abort();
  }, [api, device.id, statusAttempt, statusVersion]);

  const currentText = editor ? (text ?? jsonText((editor.effective ?? editor.initial).payload)) : '';
  const parsed = parseConfigurationJson(currentText);
  const canEdit = canPublish && editor?.canEdit === true;
  const effectiveAt = publish?.localTime ? zonedDateTimeToUtcIso(publish.localTime, DEFAULT_TIME_ZONE) : '';
  const runWrite = async (action: () => Promise<string>) => {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setWriteError(null);
    setNotice('');
    try {
      setNotice(await action());
      load();
    } catch (error) {
      setWriteError(error);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  const useJson = (payload: object) => {
    setText(jsonText(payload));
    inputRef.current?.focus();
  };
  const statusTarget = receipt.kind === 'ready' ? receipt.target : undefined;
  const receivedAt = statusTarget?.delivery?.receivedAt ?? statusTarget?.delivery?.appliedAt;
  const appliedAt = statusTarget?.delivery?.appliedAt;
  const context = editor?.derivedContext;

  return (
    <section className="detail-stack" data-testid="configurations-page">
      <div className="page-header">
        <h1>{translate('ui.9ecf700c43d4')}</h1>
        <Button type="button" data-testid="config-choose-device" onClick={onChoose}>
          {translate('deviceWorkbench.chooseDevice')}
        </Button>
      </div>
      <p className="scoped-device-label" data-testid="config-scope-device">
        {deviceLabel(device)}
      </p>
      {readError !== null ? (
        <div>
          <ErrorNotice error={readError} />
          <Button type="button" onClick={load}>
            {translate('detail.retry')}
          </Button>
        </div>
      ) : null}
      {notice ? (
        <p role="status" className="action-notice" data-testid="action-notice">
          {notice}
        </p>
      ) : null}
      {writeError !== null && publish === null ? <ErrorNotice error={writeError} /> : null}
      {editor === null && readError === null ? <p role="status">{translate('page.300ee3dee4dc')}</p> : null}
      {editor ? (
        <>
          <section
            className="detail-card"
            data-testid="config-detail"
            aria-label={translate('configuration.editor.title')}
          >
            <h2>{translate('configuration.editor.title')}</h2>
            <p data-testid="config-baseline-source">
              {editor.effective
                ? translate(
                    editor.effective.source === 'DEVICE'
                      ? 'configuration.editor.fromDevice'
                      : 'configuration.editor.fromModel',
                    { version: editor.effective.version },
                  )
                : translate(
                    editor.initial.source === 'ONBOARDING'
                      ? 'configuration.editor.fromOnboarding'
                      : 'configuration.editor.fromPolicy',
                  )}
            </p>
            {context && [context.region, context.subregion, context.site, context.contract?.name].some(Boolean) ? (
              <p data-testid="config-derived-context">
                {[context.region, context.subregion, context.site, context.contract?.name].filter(Boolean).join(' · ')}
              </p>
            ) : null}
            {canPublish && !canEdit ? <p>{translate('configuration.editor.unavailable')}</p> : null}
            <label htmlFor="config-settings-json">{translate('configuration.editor.json')}</label>
            <TextArea
              id="config-settings-json"
              data-testid="config-json"
              className="configuration-json"
              ref={inputRef}
              rows={9}
              spellCheck={false}
              readOnly={!canEdit}
              disabled={busy}
              value={currentText}
              onChange={(event) => setText(event.target.value)}
              aria-invalid={Boolean(parsed.error)}
              aria-describedby={parsed.error ? 'config-json-error' : undefined}
            />
            {parsed.error ? (
              <p id="config-json-error" role="alert">
                {parsed.error}
              </p>
            ) : null}
            {canEdit ? (
              <div className="action-row">
                <Button
                  type="button"
                  className="primary-button"
                  data-testid="config-version-create"
                  disabled={busy || !parsed.payload}
                  onClick={() => {
                    const payload = parsed.payload;
                    if (payload)
                      void runWrite(async () => {
                        const draft = await createDeviceConfigurationVersion(api, device.id, payload);
                        return translate('configuration.editor.draftSaved', { version: draft.version });
                      });
                  }}
                >
                  {translate('configuration.editor.saveDraft')}
                </Button>
                {editor.effective ? (
                  <Button type="button" disabled={busy} onClick={() => useJson(editor.initial.payload)}>
                    {translate('configuration.editor.loadDefault')}
                  </Button>
                ) : null}
                {text !== null ? (
                  <Button type="button" disabled={busy} onClick={() => setText(null)}>
                    {translate('configuration.editor.resetEditor')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </section>

          {statusVersion ? (
            <section
              className="detail-card"
              data-testid="config-status"
              aria-label={translate('configuration.editor.statusTitle')}
            >
              <h2>{translate('configuration.editor.statusVersion', { version: statusVersion.version })}</h2>
              {receipt.kind === 'error' ? (
                <ErrorNotice error={receipt.error} onRefresh={() => retryStatus((n) => n + 1)} />
              ) : null}
              {receipt.kind === 'loading' ? <p role="status">{translate('page.300ee3dee4dc')}</p> : null}
              {receipt.kind === 'ready' ? (
                <dl>
                  <dt>{translate('configuration.editor.cloudPublished')}</dt>
                  <dd data-testid="config-status-published">{translate('ui.176a2eb4eb17')}</dd>
                  <dt>{translate('configuration.delivery.notification')}</dt>
                  <dd data-testid="config-status-notification">
                    {CONFIG_SYNC_STATUS_LABELS[statusTarget?.notificationStatus ?? 'NOT_QUEUED']}
                  </dd>
                  <dt>{translate('configuration.editor.received')}</dt>
                  <dd data-testid="config-status-received">
                    {receivedAt ? <TimeText iso={receivedAt} /> : translate('configuration.editor.unknown')}
                  </dd>
                  <dt>{translate('configuration.editor.applied')}</dt>
                  <dd data-testid="config-status-applied">
                    {appliedAt ? <TimeText iso={appliedAt} /> : translate('configuration.editor.unknown')}
                  </dd>
                </dl>
              ) : null}
              <Button type="button" data-testid="config-status-refresh" onClick={() => retryStatus((n) => n + 1)}>
                {translate('configuration.editor.refreshStatus')}
              </Button>
            </section>
          ) : null}

          <section
            className="detail-card"
            data-testid="config-history"
            aria-label={translate('configuration.editor.history')}
          >
            <h2>{translate('configuration.editor.history')}</h2>
            {editor.versions.length === 0 ? (
              <p>{translate('configuration.editor.noVersions')}</p>
            ) : (
              <div
                className="table-scroll configuration-history-scroll"
                tabIndex={0}
                role="region"
                aria-label={translate('configuration.editor.history')}
              >
                <table>
                  <thead>
                    <tr>
                      <th scope="col">{translate('configuration.editor.version')}</th>
                      <th scope="col">{translate('configuration.editor.created')}</th>
                      <th scope="col">{translate('configuration.editor.effectiveTime')}</th>
                      <th scope="col">{translate('configuration.editor.actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {editor.versions.map((version) => (
                      <tr key={version.versionId} data-testid={`config-version-${version.versionId}`}>
                        <td>
                          {translate('configuration.editor.versionLabel', { version: version.version })} ·{' '}
                          {translate(version.status === 'PUBLISHED' ? 'ui.176a2eb4eb17' : 'ui.0f436818c0b4')}
                          {version.source === 'MODEL' ? ` · ${translate('configuration.editor.modelHistory')}` : ''}
                          {editor.effective?.versionId === version.versionId
                            ? ` · ${translate('configuration.editor.active')}`
                            : ''}
                          {version.changeNote ? (
                            <div className="configuration-version-note">{version.changeNote}</div>
                          ) : null}
                        </td>
                        <td>
                          <TimeText iso={version.createdAt} />
                        </td>
                        <td>{version.effectiveAt ? <TimeText iso={version.effectiveAt} /> : '—'}</td>
                        <td>
                          <div className="action-row">
                            <Button type="button" disabled={busy} onClick={() => useJson(version.payload)}>
                              {translate(
                                canEdit
                                  ? 'configuration.editor.loadVersion'
                                  : 'configuration.delivery.viewSettingsJson',
                              )}
                            </Button>
                            {version.status === 'PUBLISHED' ? (
                              <Button
                                type="button"
                                onClick={() => {
                                  setSelectedStatus(version);
                                  if (statusVersion?.versionId === version.versionId) retryStatus((n) => n + 1);
                                }}
                              >
                                {translate('configuration.editor.viewStatus')}
                              </Button>
                            ) : canEdit ? (
                              <Button
                                type="button"
                                disabled={busy}
                                data-testid="config-publish"
                                onClick={() => {
                                  setWriteError(null);
                                  setPublish({ draft: version, reason: '', localTime: '' });
                                }}
                              >
                                {translate('configuration.editor.publish')}
                              </Button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}
      <Modal
        testid="config-publish-dialog"
        open={publish !== null}
        title={translate('configuration.editor.publish')}
        onClose={() => {
          if (!busy) setPublish(null);
        }}
      >
        {publish ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!publish.reason.trim() || effectiveAt === null) return;
              void runWrite(async () => {
                const result = await publishDeviceConfigurationVersion(api, device.id, publish.draft.versionId, {
                  reason: publish.reason.trim(),
                  ...(effectiveAt ? { effectiveAt } : {}),
                });
                setSelectedStatus(result.version);
                setPublish(null);
                return translate('configuration.editor.published', { version: result.version.version });
              });
            }}
          >
            {writeError !== null ? <ErrorNotice error={writeError} /> : null}
            <p>
              {deviceLabel(device)} ·{' '}
              {translate('configuration.editor.versionLabel', { version: publish.draft.version })}
            </p>
            <div className="dialog-field">
              <label htmlFor="config-publish-reason">{translate('common.reason')}</label>
              <Input
                id="config-publish-reason"
                data-testid="config-publish-reason"
                maxLength={500}
                required
                disabled={busy}
                value={publish.reason}
                onChange={(event) => setPublish({ ...publish, reason: event.target.value })}
              />
              <label htmlFor="config-publish-effective">{translate('configuration.editor.schedule')}</label>
              <Input
                id="config-publish-effective"
                data-testid="config-effective-at"
                type="datetime-local"
                disabled={busy}
                value={publish.localTime}
                onChange={(event) => setPublish({ ...publish, localTime: event.target.value })}
              />
              {effectiveAt === null ? <p role="alert">{translate('configuration.editor.invalidTime')}</p> : null}
            </div>
            <div className="dialog-actions">
              <Button type="button" disabled={busy} onClick={() => setPublish(null)}>
                {translate('common.cancel')}
              </Button>
              <Button
                type="submit"
                data-testid="config-publish-submit"
                className="primary-button"
                disabled={busy || !publish.reason.trim() || effectiveAt === null}
              >
                {translate('configuration.editor.publish')}
              </Button>
            </div>
          </form>
        ) : null}
      </Modal>
    </section>
  );
}
