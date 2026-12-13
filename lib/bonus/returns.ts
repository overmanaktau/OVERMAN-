// Возвраты в другой день (решение владельца 13.12.2026): чек вернули после того, как за него или за тот день дали бонус — бонус
// уменьшается, а разница становится долгом сотрудника и удерживается из его следующих бонусов (таблица bonus_ledger).
// Возвраты того же дня уже учтены в самом расчёте бонуса. Каждый возврат даёт долг один раз: считаем «был − стал − уже записано».
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { dayWindow, fetchRetailDemand, fetchRetailSalesReturnsSince, type RetailSalesReturn } from "@/lib/moysklad";
import { checkBonus, dayDocs, inCity, teamResult, type BonusDay, type BonusStore, type Debt, type Payout } from "@/lib/bonus/dailyBonus";

// С какого дня в городе начисляются бонусы: более ранние продажи не пересчитываются.
export const BONUS_FROM: Record<BonusStore, string> = { point_1: "2026-11-09", point_3: "2026-11-30" };

export type LedgerRow = {
  id?: number;
  store: BonusStore;
  person: string;
  kind: "check" | "team" | "withheld";
  ref_date: string;
  amount: number;
  demand_id: string | null;
  details: Debt["details"] | null;
  shown_on: string | null;
};

export async function loadLedger(city: BonusStore): Promise<LedgerRow[]> {
  const all: LedgerRow[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabaseAdmin.from("bonus_ledger").select("*").eq("store", city).order("id").range(offset, offset + 999);
    if (error) throw new Error(error.message);
    all.push(...((data ?? []) as LedgerRow[]).map((r) => ({ ...r, amount: Number(r.amount) })));
    if ((data ?? []).length < 1000) return all;
  }
}

export const debtRow = (city: BonusStore, d: Debt, shownOn: string | null): LedgerRow => ({
  store: city,
  person: d.person,
  kind: d.kind,
  ref_date: d.refDate,
  amount: d.amount,
  demand_id: d.demandId,
  details: d.details,
  shown_on: shownOn,
});

export const toDebt = (r: LedgerRow): Debt => ({ person: r.person, kind: r.kind as Debt["kind"], refDate: r.ref_date, demandId: r.demand_id, amount: r.amount, details: r.details as Debt["details"] });

// Новые, ещё не записанные долги по продажам до дня until включительно. Смотрим чеки, по которым был возврат начиная с recentFrom.
export async function findReturnDebts(city: BonusStore, until: string, recentFrom: string, ledger: LedgerRow[]): Promise<Debt[]> {
  const from = BONUS_FROM[city];
  const end = dayWindow(until).to;
  const returns = (await fetchRetailSalesReturnsSince(from)).filter((r) => r.demand?.meta?.href && (r.moment ?? "") < end && inCity(r, city, (r.moment ?? "").slice(0, 10)));
  const byDemand = new Map<string, RetailSalesReturn[]>();
  for (const r of returns) byDemand.set(r.demand!.meta!.href!, [...(byDemand.get(r.demand!.meta!.href!) ?? []), r]);

  const rub = (list: RetailSalesReturn[]) => list.reduce((a, r) => a + (r.sum ?? 0) / 100, 0);
  const debts: Debt[] = [];
  const days = new Set<string>(); // дни продаж, где командный бонус надо перепроверить
  for (const [href, list] of byDemand) {
    if (!list.some((r) => (r.moment ?? "").slice(0, 10) >= recentFrom)) continue;
    const demand = await fetchRetailDemand(href);
    if (!demand) continue;
    const saleDate = demand.moment.slice(0, 10);
    if (saleDate < from || saleDate > until || !inCity(demand, city, saleDate)) continue;
    const sameDay = list.filter((r) => (r.moment ?? "") < dayWindow(saleDate).to);
    if (sameDay.length === list.length) continue;
    days.add(saleDate);
    const orig = (demand.sum ?? 0) / 100;
    const was = checkBonus(orig, rub(sameDay));
    const now = checkBonus(orig, rub(list));
    const demandId = href.split("/").pop()!.split("?")[0];
    const recorded = ledger.filter((x) => x.kind === "check" && x.demand_id === demandId).reduce((a, x) => a + x.amount, 0);
    if (was - now - recorded > 0) {
      debts.push({ person: demand.owner?.name ?? "—", kind: "check", refDate: saleDate, demandId, amount: was - now - recorded, details: { number: demand.name ?? "—", orig, returned: rub(list), was, now } });
    }
  }

  for (const saleDate of days) {
    const docs = await dayDocs(city, saleDate);
    const before = await teamResult(city, saleDate, docs.demands, docs.returns);
    if (before.bonus === 0) continue;
    const hrefs = new Set(docs.demands.map((d) => d.meta?.href));
    const later = returns.filter((r) => hrefs.has(r.demand!.meta!.href) && (r.moment ?? "") >= dayWindow(saleDate).to);
    const after = await teamResult(city, saleDate, docs.demands, [...docs.returns, ...later]);
    for (const e of before.agg.byEmployee.values()) {
      if (e.receipts <= 0) continue;
      const recorded = ledger.filter((x) => x.kind === "team" && x.ref_date === saleDate && x.person === e.name).reduce((a, x) => a + x.amount, 0);
      const amount = before.bonus - after.bonus - recorded;
      if (amount > 0) debts.push({ person: e.name, kind: "team", refDate: saleDate, demandId: null, amount, details: { avg: after.avgCheck ?? 0, conv: after.conversion ?? 0, was: before.bonus, now: after.bonus } });
    }
  }
  return debts;
}

// Остаток долга сотрудника; удержания за день exceptDate не считаются (чтобы повторная отправка за тот же день дала те же цифры).
export function balanceOf(rows: LedgerRow[], person: string, exceptDate?: string): number {
  return rows.filter((r) => r.person === person).reduce((a, r) => a + (r.kind !== "withheld" ? r.amount : r.ref_date === exceptDate ? 0 : -r.amount), 0);
}

// Что показать и удержать в сообщении за день: новые долги и выплаты тех, у кого долг.
export function settle(day: BonusDay, rows: LedgerRow[]): { debts: Debt[]; payouts: Payout[]; withheld: LedgerRow[] } {
  const debts = rows.filter((r) => r.kind !== "withheld" && (r.shown_on === null || r.shown_on === day.date)).map(toDebt);
  const earned = new Map<string, number>();
  for (const p of day.perPerson) earned.set(p.name, p.total);
  if (day.teamBonus > 0) for (const name of day.shift) earned.set(name, (earned.get(name) ?? 0) + day.teamBonus);

  const payouts: Payout[] = [];
  const withheld: LedgerRow[] = [];
  for (const name of [...new Set([...earned.keys(), ...debts.map((d) => d.person)])].sort((a, b) => a.localeCompare(b, "ru"))) {
    const debt = Math.max(0, balanceOf(rows, name, day.date));
    const sum = earned.get(name) ?? 0;
    const w = Math.min(sum, debt);
    if (w > 0) withheld.push({ store: day.store, person: name, kind: "withheld", ref_date: day.date, amount: w, demand_id: null, details: null, shown_on: null });
    if (w > 0 || debts.some((d) => d.person === name)) payouts.push({ name, pay: sum - w, withheld: w, left: debt - w });
  }
  return { debts, payouts, withheld };
}
