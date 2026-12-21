import { useEffect, useRef, useState } from 'react';
import { Button, Input } from '../../components/ui.js';
import { ErrorNotice, classifyError } from '../../components/ErrorNotice.js';
import { Modal } from '../../components/Modal.js';
import { translate } from '../../i18n/i18n.js';
import type { CustomerView, ServiceHotlineView, ServiceHotlineInput } from './types.js';

export interface HotlineActions {
  readonly onLoadHotline: (customerId: string | null) => Promise<ServiceHotlineView>;
  readonly onSaveHotline: (input: ServiceHotlineInput) => Promise<ServiceHotlineView>;
}

export function ServiceHotlineDialog({
  customer,
  onLoadHotline,
  onSaveHotline,
  onClose,
}: HotlineActions & {
  readonly customer: CustomerView | null;
  readonly onClose: () => void;
}) {
  const customerId = customer?.id ?? null;
  const [view, setView] = useState<ServiceHotlineView | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [revision, setRevision] = useState(0);
  const inFlight = useRef(false);
  useEffect(() => {
    let active = true;
    setError(null);
    setView(null);
    void onLoadHotline(customerId).then(
      (data) => {
        if (!active) return;
        setView(data);
        setDraft(data.phone ?? '');
      },
      (err) => {
        if (active) setError(err);
      },
    );
    return () => {
      active = false;
    };
  }, [customerId, onLoadHotline, revision]);

  const phone = draft === '' ? null : draft;
  const valid = phone === null || /^\+[1-9][0-9]{1,14}$/.test(phone);
  const changed = view !== null && phone !== view.phone;
  const canSave = valid && changed && !busy && (error === null || classifyError(error).variant === 'generic');
  const preview = phone ?? (customer === null ? null : view?.defaultPhone);
  const save = async () => {
    if (!view || !canSave || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await onSaveHotline({ customerId, phone, version: view.version });
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const refresh = () => setRevision((value) => value + 1);
  return (
    <Modal
      open
      title={translate(customer === null ? 'hotline.global' : 'hotline.customer')}
      testid="hotline-dialog"
      onClose={() => {
        if (!inFlight.current) onClose();
      }}
    >
      {customer !== null ? (
        <p className="hotline-customer">
          <strong>{customer.name}</strong> · {customer.id}
        </p>
      ) : null}
      {view === null && error === null ? <p role="status">{translate('common.loading')}</p> : null}
      {view !== null ? (
        <>
          <p className="field-hint">{translate(customer === null ? 'hotline.globalHint' : 'hotline.customerHint')}</p>
          <div className="dialog-field">
            <label htmlFor="hotline-phone">{translate('hotline.phone')}</label>
            <Input
              type="tel"
              id="hotline-phone"
              autoComplete="off"
              placeholder="+12025550123"
              dir="ltr"
              disabled={busy}
              aria-invalid={!valid}
              aria-describedby="hotline-format"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <span className="field-hint" id="hotline-format" {...(!valid ? { role: 'alert' } : {})}>
              {translate('hotline.format')}
            </span>
          </div>
          {customer !== null ? (
            <p>
              {translate('hotline.global')} <strong>{view.defaultPhone ?? translate('hotline.none')}</strong>
            </p>
          ) : null}
          <p data-testid="hotline-effective">
            {translate('hotline.effective')} <strong>{view.effectivePhone ?? translate('hotline.none')}</strong>
          </p>
          {changed && valid ? (
            <p role="status" data-testid="hotline-preview">
              {translate('hotline.preview')} <strong>{preview ?? translate('hotline.hide')}</strong>
            </p>
          ) : null}
        </>
      ) : null}
      {error !== null ? <ErrorNotice error={error} onRefresh={refresh} /> : null}
      <div className="dialog-actions">
        {view === null && error !== null ? (
          <Button type="button" onClick={refresh}>
            {translate('common.refresh')}
          </Button>
        ) : null}
        {view !== null ? (
          <Button
            type="button"
            data-testid="hotline-clear"
            disabled={busy || draft === ''}
            onClick={() => setDraft('')}
          >
            {translate(customer === null ? 'hotline.clear' : 'hotline.inherit')}
          </Button>
        ) : null}
        <Button type="button" disabled={busy} onClick={onClose}>
          {translate('common.cancel')}
        </Button>
        <Button
          type="button"
          className="primary-button"
          data-testid="hotline-save"
          disabled={!canSave}
          onClick={() => void save()}
        >
          {translate('page.fadf24dbc5a9')}
        </Button>
      </div>
    </Modal>
  );
}
