import { localeForLanguage, useI18n } from '../i18n/i18n.js';

export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

/** ISO(UTC) → 指定时区可读格式；非法输入/时区回退安全值；locale 控制日期区域格式。 */
export function formatInTimeZone(iso: string, timeZone: string = DEFAULT_TIME_ZONE, locale: string = 'zh-CN'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat(locale, { timeZone: zone });
  } catch {
    zone = 'UTC';
  }
  return new Intl.DateTimeFormat(locale, {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

export interface TimeTextProps {
  readonly iso: string;
  readonly timeZone?: string;
}

export function TimeText({ iso, timeZone }: TimeTextProps) {
  const { language } = useI18n();
  const date = new Date(iso);
  const valid = !Number.isNaN(date.getTime());
  return (
    <time dateTime={valid ? date.toISOString() : undefined} title={valid ? `UTC：${date.toISOString()}` : undefined}>
      {formatInTimeZone(iso, timeZone, localeForLanguage(language))}
    </time>
  );
}
