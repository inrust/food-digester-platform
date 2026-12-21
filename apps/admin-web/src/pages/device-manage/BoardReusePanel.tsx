import { useEffect, useRef, useState } from 'react';
import type { ApiClient } from '../../api/http-client.js';
import { ErrorNotice } from '../../components/ErrorNotice.js';
import { TimeText } from '../../components/TimeText.js';
import { Button } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
import { fetchBoardReuse, releaseDeviceBoard, type BoardReuseView } from './device-manage-api.js';

export function BoardReusePanel({
  api,
  deviceId,
  retirementStatus,
}: {
  readonly api: ApiClient;
  readonly deviceId: string;
  readonly retirementStatus: string;
}) {
  const [view, setView] = useState<BoardReuseView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let current = true;
    setError(null);
    void fetchBoardReuse(api, deviceId).then(
      (result) => {
        if (current) setView(result);
      },
      (cause: unknown) => {
        if (current) setError(cause);
      },
    );
    return () => {
      current = false;
    };
  }, [api, deviceId, retirementStatus, refresh]);

  const submit = async () => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError(null);
    try {
      setView(await releaseDeviceBoard(api, deviceId));
    } catch (cause) {
      setError(cause);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="retirement-board-reuse">
      <h6>{translate('boardReuse.title')}</h6>
      {error !== null ? <ErrorNotice error={error} /> : null}
      {view ? (
        <p>
          {view.serialNumber} ·{' '}
          {translate(
            view.revocationStatus === 'COMPLETED' ? 'boardReuse.revocationComplete' : 'boardReuse.revocationPending',
          )}
        </p>
      ) : null}
      {view?.release ? (
        <dl aria-live="polite">
          <dt>{translate('boardReuse.released')}</dt>
          <dd>
            <TimeText iso={view.release.releasedAt} /> · {view.release.releasedBy}
          </dd>
          {view.release.productionRecord ? (
            <>
              <dt>{translate('boardReuse.production')}</dt>
              <dd>{view.release.productionRecord}</dd>
            </>
          ) : null}
          {view.release.publicKeyFingerprint ? (
            <>
              <dt>{translate('boardReuse.fingerprint')}</dt>
              <dd>
                <code>{view.release.publicKeyFingerprint}</code>
              </dd>
            </>
          ) : null}
          {view.release.reason ? (
            <>
              <dt>{translate('boardReuse.reason')}</dt>
              <dd>{view.release.reason}</dd>
            </>
          ) : null}
          <dt>{translate('boardReuse.requests')}</dt>
          <dd>
            {view.release.requests.length === 0 ? (
              translate('boardReuse.waiting')
            ) : (
              <ul>
                {view.release.requests.map((request) => (
                  <li key={request.id}>
                    {request.id} · {request.status}
                    {request.deviceId ? ` · ${request.deviceId}` : ''}
                  </li>
                ))}
              </ul>
            )}
          </dd>
        </dl>
      ) : null}
      {view?.eligible && !view.release ? (
        <>
          <p>{translate('boardReuse.hint')}</p>
          <Button type="button" disabled={busy} onClick={() => void submit()}>
            {translate('boardReuse.action')}
          </Button>
        </>
      ) : (
        <Button type="button" onClick={() => setRefresh((count) => count + 1)}>
          {translate('boardReuse.refresh')}
        </Button>
      )}
    </div>
  );
}
