import { useEffect, useRef, useState } from 'react';
import type { ApiClient } from '../../api/http-client.js';
import { ErrorNotice } from '../../components/ErrorNotice.js';
import { TimeText } from '../../components/TimeText.js';
import { Button, Input, TextArea } from '../../components/ui.js';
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
  const [editing, setEditing] = useState(false);
  const [productionRecord, setProductionRecord] = useState('');
  const [publicKeyFingerprint, setPublicKeyFingerprint] = useState('');
  const [reason, setReason] = useState('');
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
      const result = await releaseDeviceBoard(api, deviceId, { productionRecord, publicKeyFingerprint, reason });
      setView(result);
      setEditing(false);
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
        <dl>
          <dt>{translate('boardReuse.released')}</dt>
          <dd>
            <TimeText iso={view.release.releasedAt} /> · {view.release.releasedBy}
          </dd>
          <dt>{translate('boardReuse.production')}</dt>
          <dd>{view.release.productionRecord}</dd>
          <dt>{translate('boardReuse.fingerprint')}</dt>
          <dd>
            <code>{view.release.publicKeyFingerprint}</code>
          </dd>
          <dt>{translate('boardReuse.reason')}</dt>
          <dd>{view.release.reason}</dd>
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
      {view?.eligible && !editing ? (
        <Button
          type="button"
          onClick={() => {
            setProductionRecord(view.release?.productionRecord ?? '');
            setPublicKeyFingerprint(view.release?.publicKeyFingerprint ?? '');
            setReason(view.release?.reason ?? '');
            setEditing(true);
          }}
        >
          {translate(view.release ? 'boardReuse.amend' : 'boardReuse.action')}
        </Button>
      ) : null}
      {view?.eligible && editing ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label>
            {translate('boardReuse.production')}
            <Input
              value={productionRecord}
              onChange={(event) => setProductionRecord(event.target.value)}
              required
              maxLength={200}
              disabled={busy}
            />
          </label>
          <label>
            {translate('boardReuse.fingerprint')}
            <Input
              value={publicKeyFingerprint}
              onChange={(event) => setPublicKeyFingerprint(event.target.value)}
              required
              pattern="[A-Fa-f0-9]{64}"
              disabled={busy}
            />
          </label>
          <label>
            {translate('boardReuse.reason')}
            <TextArea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              required
              maxLength={500}
              disabled={busy}
            />
          </label>
          <Button type="submit" disabled={busy}>
            {translate('boardReuse.confirm')}
          </Button>
          <Button type="button" disabled={busy} onClick={() => setEditing(false)}>
            {translate('boardReuse.cancel')}
          </Button>
        </form>
      ) : null}
      {!editing && !view?.eligible ? (
        <Button type="button" onClick={() => setRefresh((count) => count + 1)}>
          {translate('boardReuse.refresh')}
        </Button>
      ) : null}
    </div>
  );
}
