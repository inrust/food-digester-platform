import { Progress } from 'antd';
import { translate } from '../i18n/i18n.js';
/**
 * FE-03 耗材展示（DEC-008：unknown 不画正常进度条；stale 标记；低于冻结阈值 warn）。
 * 复用方：总览设备卡片；FE-18 耗材页可复用。
 */
import type { ConsumableDisplayModel } from '../pages/dashboard/dashboard-state.js';
import { PercentText } from './LocaleValue.js';
export function ConsumableGauge({ model, compact = false }: { model: ConsumableDisplayModel; compact?: boolean }) {
  return (
    <div className="consumable" data-testid={`consumable-${model.consumableType}`} data-low={model.low || undefined}>
      <span className="consumable-name">{model.name}</span>
      {model.percent === null ? (
        <span className="consumable-value" data-testid={`consumable-value-${model.consumableType}`}>
          —
        </span>
      ) : (
        <>
          <div
            className="bar"
            role="progressbar"
            aria-valuenow={model.percent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={model.name + translate('ui.f37c034a97bb')}
          >
            <Progress
              percent={model.percent}
              showInfo={false}
              strokeColor={model.low ? '#b76b08' : compact ? '#278753' : '#087f73'}
              {...(compact ? { trailColor: '#e3e4e8' } : {})}
              size="small"
            />
          </div>
          <span className="consumable-value" data-testid={`consumable-value-${model.consumableType}`}>
            <PercentText value={model.percent} />
          </span>
        </>
      )}
      {model.stale ? (
        <span className="stale-tag" data-testid={`consumable-stale-${model.consumableType}`}>
          {translate('page.e7ebfebaaa0f')}
        </span>
      ) : null}
    </div>
  );
}
