// День, по снимку которого берётся остаток на НАЧАЛО периода: последний день перед периодом (снимок дня — остаток на конец дня).
// Снимки остатков есть с 01.01.2026 (история восстановлена задним числом), поэтому для периодов с начала года берём первый снимок.
export const STOCK_HISTORY_FROM = "2026-01-01";

export function stockStartDay(from: string): string {
  const d = new Date(`${from}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  const prev = d.toISOString().slice(0, 10);
  return prev < STOCK_HISTORY_FROM ? STOCK_HISTORY_FROM : prev;
}
