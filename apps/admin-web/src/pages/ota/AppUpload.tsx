import { useCallback, useEffect, useRef, useState } from 'react';
import { hasPermission, type Role } from '@fdp/auth/browser';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { Button, Input } from '../../components/ui.js';
import { Modal } from '../../components/Modal.js';
import { translate as t } from '../../i18n/i18n.js';
import { MAX_PACKAGE_SIZE_BYTES } from './ota-state.js';
import type { AppUploadList, UploadProgress, FirmwareUploadSessionCreate, FirmwareUploadSessionView } from './types.js';

export interface AppUploadProps {
  role: Role;
  initialModel?: string;
  onListUploads: (id?: string) => Promise<AppUploadList>;
  onCreateUploadSession: (input: FirmwareUploadSessionCreate) => Promise<FirmwareUploadSessionView>;
  onComplete: (id: string) => Promise<UploadProgress>;
  onRefresh: () => void;
  onNavigate: (path: string) => void;
}

async function readChunk(blob: Blob) {
  if (blob.arrayBuffer) return blob.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}
export async function hashApk(file: File, progress: (percent: number) => void) {
  const hash = sha256.create();
  const chunk = 1024 * 1024;
  for (let i = 0; i < file.size; i += chunk) {
    hash.update(new Uint8Array(await readChunk(file.slice(i, i + chunk))));
    progress(Math.min(100, Math.floor((100 * (i + chunk)) / file.size)));
  }
  return bytesToHex(hash.digest());
}

function failText(code: string | null) {
  const label = code ? t('ota.' + code) : '';
  return !label || label === 'ota.' + code ? t('ota.retry') : label;
}

export function AppUpload({
  role,
  initialModel,
  onListUploads,
  onCreateUploadSession,
  onComplete,
  onRefresh,
  onNavigate,
}: AppUploadProps) {
  const canWrite = hasPermission(role, 'ota:write');
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<AppUploadList>({ models: [], sessions: [] });
  // A late response may suggest a default, but must never replace an edit (including clearing the field).
  const [modelInput, setModelInput] = useState<string | null>(null);
  const defaultModel = initialModel || (list.models.length === 1 ? list.models[0] : '');
  const modelValue = modelInput ?? defaultModel;
  const model = modelValue.trim();
  const validModel = /^[A-Za-z0-9._-]{1,64}$/.test(model);
  const showModelError = model.length > 0 && !validModel;
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState('');
  const [stage, setStage] = useState('');
  const [info, setInfo] = useState<FirmwareUploadSessionView | null>(null);
  const [result, setResult] = useState<UploadProgress | null>(null);
  const details = useRef(
    new Map<string, Pick<FirmwareUploadSessionView, 'applicationId' | 'version' | 'versionCode'>>(),
  );
  const summary = result ? details.current.get(result.sessionId) : null;
  const [listError, setListError] = useState(false);
  const lock = useRef(false);
  const request = useRef('');
  const submitted = useRef<string | null>(null);
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;
  const busy = !!stage;
  const invalid = file && (!/\.apk$/i.test(file.name) || !file.size || file.size > MAX_PACKAGE_SIZE_BYTES);
  const reload = useCallback(async () => {
    if (!canWrite) return;
    try {
      const next = await onListUploads();
      setList(next);
      setListError(false);
    } catch {
      setListError(true);
    }
  }, [onListUploads, canWrite]);
  useEffect(() => {
    void reload();
  }, [reload]);

  const pending = list.sessions.some((row) => row.status === 'VERIFYING');
  useEffect(() => {
    if (!pending || !canWrite) return;
    let stopped = false;
    let polling = false;
    const timer = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const next = await onListUploads();
        if (stopped) return;
        const finished = next.sessions.find(
          (s) =>
            s.status === 'SUCCEEDED' &&
            list.sessions.some((old) => old.sessionId === s.sessionId && old.status === 'VERIFYING'),
        );
        if (finished) {
          setResult(finished);
          refresh.current();
        }
        setList(next);
        setListError(false);
      } catch {
        if (!stopped) setListError(true);
      } finally {
        polling = false;
      }
    }, 3000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [list, pending, onListUploads, canWrite]);

  function reset() {
    request.current = '';
    submitted.current = null;
    setError('');
    setInfo(null);
  }
  async function send(retryId?: string) {
    if (lock.current || !canWrite) return;
    lock.current = true;
    setError('');
    setResult(null);
    try {
      let sessionId = retryId ?? submitted.current;
      let state: UploadProgress;
      if (!sessionId) {
        if (!file || invalid || !validModel) return;
        setStage(t('ota.reading'));
        const sha = await hashApk(file, (p) => setStage(t('ota.reading') + ' ' + p + '%'));
        request.current ||= crypto.randomUUID();
        const upload = await onCreateUploadSession({
          model,
          sizeBytes: file.size,
          requestId: request.current,
          sha256: sha,
        });
        const { applicationId, version, versionCode } = upload;
        details.current.set(upload.sessionId, { applicationId, version, versionCode });
        setInfo(upload);
        state = upload;
        if (upload.status === 'WAITING' && upload.uploadUrl) {
          setStage(t('ota.uploading'));
          const response = await fetch(upload.uploadUrl, {
            method: 'PUT',
            headers: { 'content-type': 'application/octet-stream' },
            body: file,
            credentials: 'omit',
            redirect: 'error',
          });
          if (!response.ok) {
            request.current = '';
            throw Error('APP_TRANSFER_FAILED');
          }
          submitted.current = sessionId = upload.sessionId;
        }
      } else {
        setStage(t('ota.VERIFYING'));
        state = await onComplete(sessionId);
        sessionId = null;
      }
      if (sessionId) {
        setStage(t('ota.VERIFYING'));
        state = await onComplete(sessionId);
      }
      if (state.status === 'FAILED' || state.status === 'EXPIRED') {
        reset();
        setError(failText(state.failure ?? state.status));
        await reload();
        return;
      }
      if (state.status === 'SUCCEEDED') {
        setResult(state);
        onRefresh();
      }
      setOpen(false);
      setFile(null);
      reset();
      setList((old) => ({ ...old, sessions: [state, ...old.sessions.filter((s) => s.sessionId !== state.sessionId)] }));
    } catch (e) {
      const code = e instanceof Error ? e.message : null;
      if (code === 'APP_UPLOAD_MISSING') reset();
      setError(failText(code));
    } finally {
      lock.current = false;
      setStage('');
    }
  }
  return (
    <section data-testid="package-upload" aria-label={t('ota.upload')}>
      <div className="dialog-actions">
        <Button
          type="button"
          className="primary-button"
          data-testid="upload-session-open"
          disabled={!canWrite || busy}
          onClick={() => {
            reset();
            setFile(null);
            setOpen(true);
            void reload();
          }}
        >
          {t('ota.upload')}
        </Button>
        {!canWrite && (
          <span className="deny-reason" data-testid="upload-deny">
            {t('page.89dc6cfd462e')}
          </span>
        )}
      </div>
      {canWrite && listError && !open && (
        <p role="alert">
          {t('ota.listUnavailable')} <Button onClick={() => void reload()}>{t('ota.refresh')}</Button>
        </p>
      )}
      {!open && error && <p role="alert">{error}</p>}
      {result && (
        <p className="action-notice" data-testid="verified-result" role="status">
          {t('ota.done')} {result.model} ·{' '}
          {summary && (
            <>
              {summary.applicationId} · {summary.version} ({summary.versionCode}) ·{' '}
            </>
          )}
          {(result.sizeBytes / 1048576).toFixed(2)} MiB · {result.packageId}{' '}
          <Button onClick={() => onNavigate('/ota/campaigns')}>{t('ota.create')}</Button>
        </p>
      )}
      {canWrite &&
        list.sessions
          .filter((s) => s.status !== 'SUCCEEDED' && s.status !== 'EXPIRED')
          .map((s) => (
            <div key={s.sessionId} className="field-hint" role="status">
              {s.model} · {s.sha256.slice(0, 12)} · {t('ota.' + s.status)} {s.failure && failText(s.failure)}
              {(s.status === 'WAITING' || s.failure === 'APP_VERIFY_ERROR') && (
                <Button disabled={busy} onClick={() => void send(s.sessionId)}>
                  {t('ota.recheck')}
                </Button>
              )}
            </div>
          ))}
      <Modal
        open={open && canWrite}
        title={t('ota.upload')}
        testid="upload-form"
        onClose={() => {
          if (!busy) {
            setOpen(false);
            reset();
          }
        }}
      >
        <div className="dialog-field">
          <label htmlFor="upload-model">{t('ota.model')}</label>
          <Input
            type="text"
            id="upload-model"
            data-testid="upload-model"
            list={list.models.length ? 'upload-model-options' : undefined}
            placeholder={t(list.models.length ? 'ota.select' : 'ota.enterModel')}
            value={modelValue}
            required
            aria-invalid={showModelError}
            aria-describedby={showModelError ? 'upload-model-error' : undefined}
            disabled={busy}
            onChange={(e) => {
              reset();
              setModelInput(e.target.value);
            }}
          />
          {list.models.length > 0 && (
            <datalist id="upload-model-options">
              {list.models.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          )}
          {listError && <p className="field-hint">{t('ota.modelListUnavailable')}</p>}
          {showModelError && (
            <p id="upload-model-error" role="alert">
              {t('ota.invalidModel')}
            </p>
          )}
        </div>
        <div className="dialog-field">
          <label htmlFor="upload-file">{t('ota.apk')}</label>
          <input
            type="file"
            id="upload-file"
            data-testid="upload-file"
            accept=".apk"
            disabled={busy}
            onChange={(e) => {
              reset();
              setFile(e.target.files?.[0] ?? null);
            }}
          />
          <p className="field-hint">{t('ota.hint')}</p>
        </div>
        {invalid ? (
          <p role="alert">{t('ota.invalid')}</p>
        ) : (
          file && (
            <p>
              {file.name} · {(file.size / 1048576).toFixed(2)} MiB
            </p>
          )
        )}
        {info && (
          <p>
            {info.applicationId} · {info.version} ({info.versionCode})
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        {busy && <p role="status">{stage}</p>}
        <div className="dialog-actions">
          <Button
            type="button"
            disabled={busy}
            onClick={() => {
              reset();
              setOpen(false);
            }}
          >
            {t('ota.cancel')}
          </Button>
          <Button
            type="button"
            className="primary-button"
            data-testid="upload-session-submit"
            disabled={busy || !file || !!invalid || !validModel}
            onClick={() => void send()}
          >
            {t('ota.submit')}
          </Button>
        </div>
      </Modal>
    </section>
  );
}
