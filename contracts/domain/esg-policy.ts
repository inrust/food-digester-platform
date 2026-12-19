/** ESG 按报告期间起点的上海自然日统计。DATE 以 UTC 零点编码日期标签。 */
export const ESG_TIME_ZONE = 'Asia/Shanghai';
const dayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: ESG_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function esgDayKey(instant: Date): string {
  // 不依赖浏览器版本或本地语言的日期字段顺序。
  const parts = dayFormatter.formatToParts(instant);
  return ['year', 'month', 'day'].map((key) => parts.find((part) => part.type === key)!.value).join('-');
}

export function esgSummaryDate(instant: Date): Date {
  return new Date(esgDayKey(instant) + 'T00:00:00.000Z');
}

/** 与报告和日汇总的 DECIMAL 列同精度。Intl 默认 halfExpand，输出时才舍入。 */
export const ESG_QUANTITY_DIGITS = { minimumFractionDigits: 3, maximumFractionDigits: 3 } as const;
export const ESG_READING_DIGITS = { minimumFractionDigits: 2, maximumFractionDigits: 2 } as const;
