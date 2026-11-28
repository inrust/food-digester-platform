import { useCallback, useState } from 'react';
import { ApiClientError } from '../api/errors.js';
import type { ApiClient } from '../api/http-client.js';
import { CursorTable } from '../components/CursorTable.js';
import { ErrorNotice } from '../components/ErrorNotice.js';
import { TimeText } from '../components/TimeText.js';
import { Button } from '../components/ui.js';
import { translate } from '../i18n/i18n.js';
import { EvidenceImageEntry } from '../pages/alarms/EvidenceImageEntry.js';
import { fetchDeviceEvents } from '../pages/alarms/alarms-api.js';
import type { DeviceEventView } from '../pages/alarms/types.js';
import { fetchDevice } from '../pages/devices/devices-api.js';
import { createMediaDownloadUrl } from '../pages/media/media-api.js';
import { deviceScopeMismatch } from './DeviceWorkbench.js';
import { useCursorController } from './cursor-controller.js';

export function DeviceViewEvents({
  api,
  deviceId,
  customerId,
  canReadEvidence,
  onRefreshDevice,
}: {
  readonly api: ApiClient;
  readonly deviceId: string;
  readonly customerId: string | null;
  readonly canReadEvidence: boolean;
  readonly onRefreshDevice: () => void;
}) {
  const [scopeError, setScopeError] = useState<ApiClientError | null>(null);
  const verifyAssignment = useCallback(
    async (signal?: AbortSignal) => {
      try {
        signal?.throwIfAborted();
        const current = await fetchDevice(api, deviceId, signal);
        signal?.throwIfAborted();
        if (current.id !== deviceId || (current.customer?.id ?? null) !== customerId) throw deviceScopeMismatch();
      } catch (error) {
        if (!signal?.aborted && error instanceof ApiClientError && (error.status === 403 || error.status === 404)) {
          setScopeError(error);
        }
        throw error;
      }
    },
    [api, customerId, deviceId],
  );
  const loadEvents = useCallback(
    async (cursor: string | null) => {
      if (customerId === null) return { items: [], nextCursor: null };
      const page = await fetchDeviceEvents(api, { deviceId, customerId }, cursor ?? undefined);
      if (page.rows.some((event) => event.deviceId !== deviceId || event.customerId !== customerId)) {
        throw deviceScopeMismatch();
      }
      await verifyAssignment();
      return { items: page.rows, nextCursor: page.nextCursor };
    },
    [api, customerId, deviceId, verifyAssignment],
  );
  const events = useCursorController(loadEvents, false);
  const requestEvidence = useCallback(
    async (mediaId: string, signal?: AbortSignal) => {
      await verifyAssignment(signal);
      const download = await createMediaDownloadUrl(api, mediaId, signal);
      await verifyAssignment(signal);
      return download;
    },
    [api, verifyAssignment],
  );
  const title = translate('page.dea8862146d0');
  return (
    <section data-testid="console-events" aria-label={title}>
      <h5>{title}</h5>
      {scopeError !== null ? (
        <>
          <ErrorNotice error={scopeError} />
          <Button type="button" onClick={onRefreshDevice}>
            {translate('deviceConsole.refreshStatus')}
          </Button>
        </>
      ) : (
        <>
          <CursorTable<DeviceEventView>
            ariaLabel={title}
            keyboardScrollable
            columns={[
              {
                key: 'time',
                header: translate('page.51f85a78cac4'),
                render: (event) => <TimeText iso={event.occurredAt} />,
              },
              { key: 'type', header: translate('page.5b2d75aa54d1'), render: (event) => event.eventType },
              { key: 'username', header: translate('page.0c7c09a07e12'), render: (event) => event.username ?? '—' },
              { key: 'source', header: translate('page.c63f79e6361e'), render: (event) => event.source ?? '—' },
              { key: 'remarks', header: translate('page.e0361480e3a5'), render: (event) => event.remarks ?? '—' },
              {
                key: 'evidence',
                header: translate('evidence.title'),
                render: (event) => (
                  <EvidenceImageEntry
                    sourceId={event.eventId}
                    evidence={event.evidenceImage}
                    canRead={canReadEvidence}
                    requestUrl={requestEvidence}
                  />
                ),
              },
            ]}
            rows={events.rows}
            rowKey={(event) => event.eventId}
            loading={events.loading}
            error={events.error}
            pageNumber={events.pageNumber}
            nextCursor={events.nextCursor}
            hasPrevPage={events.hasPrevPage}
            onNextPage={events.next}
            onPrevPage={events.prev}
            emptyText={translate('page.fad64b342ae1')}
          />
          {events.error !== null ? (
            <div className="action-row">
              <Button
                type="button"
                onClick={() => {
                  void events.refresh();
                }}
              >
                {translate('detail.retry')}
              </Button>
              {events.hasPrevPage ? (
                <Button type="button" onClick={events.prev}>
                  {translate('common.prevPage')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
