import { translate } from '../../i18n/i18n.js';
import { CONSUMABLE_TYPE_LABELS, REQUEST_STATUS_LABELS } from './consumable-state.js';
import type { OpenConsumableRequest } from './types.js';

/** A missing demand query must not look like a successful zero result. */
export function ConsumableDemand({ items }: { readonly items: readonly OpenConsumableRequest[] | undefined }) {
  return (
    <div className="consumable-demand" data-testid="consumable-demand">
      {!items
        ? translate('consumables.unavailable')
        : !items.length
          ? translate('consumables.none')
          : items.map(({ consumableType, status }) => (
              <span className="demand-item" key={consumableType}>
                {CONSUMABLE_TYPE_LABELS[consumableType]}
                <span className="demand-state" data-status={status}>
                  {REQUEST_STATUS_LABELS[status]}
                </span>
              </span>
            ))}
    </div>
  );
}
