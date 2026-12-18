// Онлайн-продажи города за период: чеки с «онлайн» в комментарии (lib/onlineSales.ts; сомнительные по Актау подтверждает Нуржан, lib/onlineCheck.ts).
// Они входят во все показатели как обычные чеки (владелец 09.11.2026) — здесь только отдельная справка «сколько продают онлайн» (владелец 18.12.2026).
// Возвраты за тот же период вычитаются; чек, возвращённый целиком, не считается.
import { fetchOnlineCandidateDemands, fetchRetailSalesReturnsSince } from "@/lib/moysklad";
import { onlineOnly } from "@/lib/onlineCheck";
import { REGISTER_STORE, registerCounts } from "@/lib/registers";

export type OnlineCheck = { number: string; owner: string; amount: number; items: number; comment: string; date: string };

const qty = (rows?: { quantity?: number }[]) => (rows ?? []).reduce((a, p) => a + (p.quantity ?? 0), 0);

const nextDay = (ymd: string) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

// Дни from…to включительно; untilMoment — время МойСклад, раньше которого берём чеки (для отчёта «до 17:00»).
export async function onlineChecks(cityCodes: string[], from: string, to: string, untilMoment?: string): Promise<OnlineCheck[]> {
  const start = `${from} 00:00:00`;
  const end = untilMoment ?? `${nextDay(to)} 00:00:00`;
  const demands = (await fetchOnlineCandidateDemands(from, to)).filter((d) => {
    const id = d.retailStore?.id;
    const moment = d.moment ?? "";
    return !!id && cityCodes.includes(REGISTER_STORE[id] ?? "") && registerCounts(id, moment.slice(0, 10)) && moment >= start && moment < end;
  });
  const online = await onlineOnly(demands);
  if (online.length === 0) return [];

  const returned = new Map<string, { sum: number; items: number }>();
  for (const r of await fetchRetailSalesReturnsSince(from)) {
    const href = r.demand?.meta?.href;
    if (!href || (r.moment ?? "") >= end) continue;
    const prev = returned.get(href) ?? { sum: 0, items: 0 };
    returned.set(href, { sum: prev.sum + (r.sum ?? 0) / 100, items: prev.items + qty(r.positions?.rows) });
  }
  const checks: OnlineCheck[] = [];
  for (const d of online) {
    const sum = (d.sum ?? 0) / 100;
    const back = (d.meta?.href ? returned.get(d.meta.href) : undefined) ?? { sum: 0, items: 0 };
    if (back.sum >= sum - 1) continue;
    checks.push({ number: d.name ?? "—", owner: d.owner?.name ?? "—", amount: sum - back.sum, items: qty(d.positions?.rows) - back.items, comment: (d.description ?? "").trim(), date: (d.moment ?? "").slice(0, 10) });
  }
  return checks.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
}
