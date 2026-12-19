import { ESG_QUANTITY_DIGITS } from '@fdp/contracts/domain/esg-policy.js';
import { Icon } from '../../components/Icon.js';
import { Button } from '../../components/ui.js';
import { localeForLanguage, useI18n } from '../../i18n/i18n.js';
import { ESG_TIME_ZONE, ESG_PERIODS, ESG_PERIOD_LABELS } from './esg-state.js';
import type { EsgPeriod } from './esg-state.js';

const DAY_MS = 86_400_000;
const WIDTH = 600;
const HEIGHT = 148;
const INSET = 8;

export function EsgTrendHeader({
  title,
  period,
  onPeriodChange,
  toggleTestId,
  periodButtonPrefix,
}: {
  readonly title: string;
  readonly period: EsgPeriod;
  readonly onPeriodChange: (period: EsgPeriod) => void;
  readonly toggleTestId: string;
  readonly periodButtonPrefix: string;
}) {
  const { t } = useI18n();
  return (
    <header className="section-heading">
      <h2>
        <Icon name="trend" />
        <span>{title}</span>
      </h2>
      <div className="period-toggle" role="group" aria-label={t('page.bc3d16afc041')} data-testid={toggleTestId}>
        {ESG_PERIODS.map((candidate) => (
          <Button
            key={candidate}
            type="button"
            aria-pressed={period === candidate}
            data-testid={`${periodButtonPrefix}${candidate}`}
            onClick={() => onPeriodChange(candidate)}
          >
            {ESG_PERIOD_LABELS[candidate]}
          </Button>
        ))}
      </div>
    </header>
  );
}

function bucketIndex(bucket: string, period: EsgPeriod): number {
  if (period === 'day') return Date.parse(`${bucket}T00:00:00Z`) / DAY_MS;
  const year = Number(bucket.slice(0, 4));
  if (period === 'month') return year * 12 + Number(bucket.slice(5)) - 1;

  // ISO week 1 contains January 4. Count Mondays across week-year boundaries.
  const january4 = new Date(`${bucket.slice(0, 4)}-01-04T00:00:00Z`);
  const daysSinceMonday = (january4.getUTCDay() + 6) % 7;
  const firstMonday = january4.getTime() / DAY_MS - daysSinceMonday;
  return Math.floor(firstMonday / 7) + Number(bucket.slice(6)) - 1;
}

export function EsgTrendChart({
  label,
  period,
  buckets,
  testId,
  showTitle = true,
  digits = ESG_QUANTITY_DIGITS,
}: {
  readonly label: string;
  readonly period: EsgPeriod;
  readonly buckets: readonly { readonly bucket: string; readonly value: number | null }[];
  readonly testId: string;
  readonly showTitle?: boolean;
  readonly digits?: Pick<Intl.NumberFormatOptions, 'minimumFractionDigits' | 'maximumFractionDigits'>;
}) {
  const { language, t } = useI18n();
  const positions = buckets
    .map((point) => ({ ...point, index: bucketIndex(point.bucket, period) }))
    .filter((point) => Number.isFinite(point.index))
    .sort((a, b) => a.index - b.index);
  const readings = positions.flatMap(({ bucket, index, value }) =>
    value !== null && Number.isFinite(value) ? [{ bucket, index, value }] : [],
  );
  const first = positions[0];
  const last = positions.at(-1);
  const periodLabel = `${ESG_PERIOD_LABELS[period]} · ${ESG_TIME_ZONE}`;
  const caption = (
    <figcaption className="esg-trend-caption" data-title-hidden={!showTitle || undefined}>
      {showTitle ? <strong>{label}</strong> : null}
      <span>{periodLabel}</span>
    </figcaption>
  );

  if (!first || !last || readings.length === 0) {
    return (
      <figure className="esg-trend-card" data-testid={testId}>
        {caption}
        <p className="empty-state">{t('esg.trend.empty')}</p>
      </figure>
    );
  }

  const formatter = new Intl.NumberFormat(localeForLanguage(language), digits);
  const min = readings.reduce((low, point) => Math.min(low, point.value), Infinity);
  const max = readings.reduce((high, point) => Math.max(high, point.value), -Infinity);
  const pad = max === min ? Math.abs(max) * 0.1 || 1 : (max - min) * 0.1;
  const bottom = min >= 0 ? Math.max(0, min - pad) : min - pad;
  const top = max + pad;
  const span = last.index - first.index;
  const points = readings.map((point) => ({
    ...point,
    x: span === 0 ? WIDTH / 2 : INSET + ((point.index - first.index) / span) * (WIDTH - 2 * INSET),
    y: INSET + ((top - point.value) / (top - bottom)) * (HEIGHT - 2 * INSET),
  }));
  const path = points
    .map(({ x, y, index }, i) => `${points[i - 1]?.index === index - 1 ? 'L' : 'M'} ${x} ${y}`)
    .join(' ');

  return (
    <figure className="esg-trend-card" data-testid={testId}>
      {caption}
      <div className="esg-trend-plot">
        <div className="esg-trend-scale" aria-hidden="true">
          {[top, (top + bottom) / 2, bottom].map((value) => (
            <span key={value}>{formatter.format(value)}</span>
          ))}
        </div>
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={label}>
          {[INSET, HEIGHT / 2, HEIGHT - INSET].map((y) => (
            <path key={y} d={`M 0 ${y} H ${WIDTH}`} className="esg-trend-gridline" />
          ))}
          <path d={path} className="esg-trend-line" data-testid="trend-line" />
          {points.map((point) => (
            <circle
              key={point.bucket}
              className="esg-trend-point"
              cx={point.x}
              cy={point.y}
              r={1}
              data-bucket={point.bucket}
              data-value={point.value}
            >
              <title>{`${point.bucket} · ${formatter.format(point.value)}`}</title>
            </circle>
          ))}
        </svg>
        <div className="esg-trend-dates" data-single={first.bucket === last.bucket}>
          <span>{first.bucket}</span>
          {last.bucket !== first.bucket ? <span>{last.bucket}</span> : null}
        </div>
      </div>
    </figure>
  );
}
