import { useState } from 'react';
import { Button } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
import type { CustomerType, DeviceAssignmentView } from './types.js';

export function customerTypeLabel(value: CustomerType | null) {
  if (value === 'Purchased') return translate('assignment.purchased');
  if (value === 'Leased') return translate('assignment.leased');
  return translate('assignment.unset');
}

export function CustomerTypeField({
  id,
  value,
  disabled,
  onChange,
}: {
  readonly id: string;
  readonly value: CustomerType | null;
  readonly disabled: boolean;
  readonly onChange: (value: CustomerType | null) => void;
}) {
  return (
    <div className="dialog-field">
      <label htmlFor={id}>{translate('assignment.customerType')}</label>
      <select
        id={id}
        data-testid={id}
        disabled={disabled}
        value={value ?? ''}
        onChange={(event) => {
          const selected = event.target.value;
          onChange(selected === 'Purchased' || selected === 'Leased' ? selected : null);
        }}
      >
        <option value="">{customerTypeLabel(null)}</option>
        <option value="Purchased">{customerTypeLabel('Purchased')}</option>
        <option value="Leased">{customerTypeLabel('Leased')}</option>
      </select>
    </div>
  );
}

export function AssignmentCustomerType({
  assignment,
  editable,
  busy,
  onSave,
}: {
  readonly assignment: DeviceAssignmentView;
  readonly editable: boolean;
  readonly busy: boolean;
  readonly onSave: (value: CustomerType | null) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(assignment.customerType);
  if (!editing || !editable)
    return (
      <div className="action-row">
        <span data-testid="current-customer-type">{customerTypeLabel(assignment.customerType)}</span>
        {editable ? (
          <Button
            type="button"
            data-testid="edit-customer-type"
            disabled={busy}
            onClick={() => {
              setDraft(assignment.customerType);
              setEditing(true);
            }}
          >
            {translate('assignment.editType')}
          </Button>
        ) : null}
      </div>
    );
  return (
    <>
      <CustomerTypeField id="edit-assignment-type" disabled={busy} value={draft} onChange={setDraft} />
      <div className="dialog-actions">
        <Button type="button" disabled={busy} onClick={() => setEditing(false)}>
          {translate('page.4d0b4688c787')}
        </Button>
        <Button
          type="button"
          className="primary-button"
          data-testid="save-customer-type"
          disabled={busy || draft === assignment.customerType}
          onClick={() => void onSave(draft)}
        >
          {translate('page.fadf24dbc5a9')}
        </Button>
      </div>
    </>
  );
}
