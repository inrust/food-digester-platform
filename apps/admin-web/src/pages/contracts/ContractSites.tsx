import { useEffect, useId, useState } from 'react';
import { ErrorNotice } from '../../components/ErrorNotice.js';
import { Button, Input } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
import type { SiteView } from '../sites/types.js';

export interface ContractSiteInput {
  readonly name: string;
  readonly region: string;
  readonly subregion: string;
  readonly address: string;
}

const emptySite: ContractSiteInput = { name: '', region: '', subregion: '', address: '' };

export function ContractSites({
  contractId,
  onList,
  onCreate,
  selection,
}: {
  readonly contractId: string;
  readonly onList: (contractId: string) => Promise<readonly SiteView[]>;
  readonly onCreate?: ((input: ContractSiteInput) => Promise<SiteView>) | undefined;
  readonly selection?: { value: string; onSelect: (siteId: string) => void } | undefined;
}) {
  const id = useId();
  const [sites, setSites] = useState<readonly SiteView[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loadAttempt, retry] = useState(0);
  const [draft, setDraft] = useState<ContractSiteInput | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    setSites(null);
    setError(null);
    void onList(contractId).then(
      (rows) => {
        if (current) setSites(rows);
      },
      (failure: unknown) => {
        if (current) setError(failure);
      },
    );
    return () => {
      current = false;
    };
  }, [contractId, loadAttempt, onList]);

  const save = async () => {
    if (!draft?.name.trim() || !onCreate || saving) return;
    setSaving(true);
    setError(null);
    try {
      const site = await onCreate(draft);
      setSites((rows) => [...(rows ?? []), site]);
      selection?.onSelect(site.id);
      setDraft(null);
    } catch (failure) {
      setError(failure);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div data-testid="contract-sites">
      {error !== null ? <ErrorNotice error={error} onRefresh={() => retry((attempt) => attempt + 1)} /> : null}
      {sites === null && error === null ? <p role="status">{translate('page.300ee3dee4dc')}</p> : null}
      {selection !== undefined ? (
        <div className="dialog-field">
          <label htmlFor={id}>{translate('contract.siteSelect')}</label>
          <select
            id={id}
            data-testid="contract-site-select"
            value={selection.value}
            disabled={sites === null || saving}
            onChange={(event) => selection.onSelect(event.target.value)}
          >
            <option value="">{translate('contract.siteSelect')}</option>
            {sites
              ?.filter((site) => site.status === 'ACTIVE')
              .map((site) => (
                <option key={site.id} value={site.id}>
                  {[site.name, site.region, site.subregion].filter(Boolean).join(' · ')}
                </option>
              ))}
          </select>
        </div>
      ) : sites?.length ? (
        <ul>
          {sites.map((site) => (
            <li key={site.id}>
              {[site.name, site.region, site.subregion, site.address].filter(Boolean).join(' · ')}
              {site.status === 'SUSPENDED' ? ` · ${translate('page.6c7dcbb73a59')}` : ''}
            </li>
          ))}
        </ul>
      ) : null}
      {onCreate && draft === null ? (
        <Button
          type="button"
          data-testid="contract-site-add"
          disabled={sites === null}
          onClick={() => setDraft(emptySite)}
        >
          {translate('contract.siteAdd')}
        </Button>
      ) : null}
      {draft !== null ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="dialog-field">
            {(
              [
                ['name', 'contract.siteName', 200],
                ['region', 'contract.siteRegion', 200],
                ['subregion', 'contract.siteSubregion', 200],
                ['address', 'contract.siteAddress', 500],
              ] as const
            ).map(([key, label, maxLength]) => (
              <label key={key}>
                {translate(label)}
                <Input
                  data-testid={`contract-site-${key}`}
                  value={draft[key]}
                  maxLength={maxLength}
                  disabled={saving}
                  required={key === 'name'}
                  onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                />
              </label>
            ))}
          </div>
          <div className="dialog-actions">
            <Button type="button" disabled={saving} onClick={() => setDraft(null)}>
              {translate('common.cancel')}
            </Button>
            <Button type="submit" data-testid="contract-site-save" disabled={saving || !draft.name.trim()}>
              {translate('contract.siteAdd')}
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
