// Бонусы за вчера по городу (Актау и Актобе, правила одинаковые — решения владельца 09.11.2026 и 30.11.2026), сообщение каждое утро:
//  1) командный бонус — общая касса города за день: средний чек ≥ 34 000 ₸ и конверсия ≥ 21% → 1 000 ₸ каждому, кто был на смене;
//     средний чек ≥ 36 000 ₸ и конверсия ≥ 23% → 2 500 ₸ (вместо 1 000). Нужны оба показателя;
//  2) личный бонус за чек: чек ≥ 60 000 ₸ → 1 000 ₸, чек ≥ 100 000 ₸ → 2 500 ₸ (вместо 1 000) тому, кто его пробил; за день бонусов может быть несколько.
// Получатели: главный владелец и администратор города (Актау — Картбаев Нуржан, Актобе — Бекболатова Айдана).
// Онлайн-продажи (комментарий «онлайн», lib/onlineSales.ts; сомнительные по Актау подтверждает Нуржан кнопкой, lib/onlineCheck.ts) считаются как обычные чеки во всех расчётах и дополнительно показываются отдельным блоком (владелец 09.11.2026).
// На смене — тот, у кого за день есть хотя бы один чек в городе. Возвращённые целиком чеки не считаются, как и чеки, оплаченные использованным
// сертификатом: у кого за день только такие чеки, тот командный бонус не получает (владелец 17.12.2026).
// Если чек вернули в другой день, разница в бонусе удерживается из следующих бонусов сотрудника (lib/bonus/returns.ts). Отправка — lib/bonus/send.ts.
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { dayWindow, fetchRetailDemandsForDate, fetchRetailSalesReturnsForDate, type RetailDemand, type RetailSalesReturn } from "@/lib/moysklad";
import { aggregateSales } from "@/lib/salesAggregate";
import { onlineOnly } from "@/lib/onlineCheck";
import { REGISTER_STORE, registerCounts } from "@/lib/registers";
import { escapeHtml } from "@/lib/telegram";
import { trim2, trim2Ru } from "@/lib/numFormat";
import { shortPerson } from "@/lib/personName";

export const BONUS_CITIES = {
  point_1: { title: "Актау", adminMsId: "755c7139-b6de-11f0-0a80-15b80002bbcb" }, // Картбаев Нуржан
  point_3: { title: "Актобе", adminMsId: "9e55e674-c53a-11f1-0a80-0e78002f45c7" }, // Бекболатова Айдана
} as const;
export type BonusStore = keyof typeof BONUS_CITIES;
const TEAM_TIERS = [
  { avg: 36000, conv: 23, bonus: 2500 },
  { avg: 34000, conv: 21, bonus: 1000 },
];
const CHECK_TIERS = [
  { from: 100000, bonus: 2500 },
  { from: 60000, bonus: 1000 },
];

const dm = (ymd: string) => `${ymd.slice(8, 10)}.${ymd.slice(5, 7)}`;
const rub = (n: number) => `${trim2Ru(n)} ₸`;

// Долг из-за возврата в другой день: по чеку или командный; was / now — бонус до и после возврата.
export type Debt = {
  person: string;
  kind: "check" | "team";
  refDate: string; // день продажи
  demandId: string | null;
  amount: number;
  details: { number?: string; orig?: number; returned?: number; avg?: number; conv?: number; certificate?: boolean; was: number; now: number };
};
// К выплате с учётом удержаний: pay — на руки, withheld — удержано сегодня, left — ещё удержать.
export type Payout = { name: string; earned: number; withheld: number; left: number };

type CheckLine = { number: string; owner: string; amount: number; bonus: number };
export type BonusDay = {
  store: BonusStore;
  date: string;
  revenue: number;
  receipts: number;
  avgCheck: number | null;
  visitors: number | null;
  conversion: number | null;
  teamBonus: number; // за человека
  shift: string[];
  perPerson: { name: string; total: number; checks: CheckLine[] }[];
  online: { number: string; owner: string; amount: number; comment: string }[]; // уже входят в расчёт выше, показываются отдельно
};

export const inCity = (d: { retailStore?: { id?: string } | null }, city: BonusStore, date: string) => {
  const id = d.retailStore?.id;
  return !!id && REGISTER_STORE[id] === city && registerCounts(id, date);
};

// Бонус за чек после возвратов по нему: чек, возвращённый целиком, не считается.
export const checkBonus = (sum: number, returned: number): number => (returned >= sum - 1 ? 0 : (CHECK_TIERS.find((t) => sum - returned >= t.from)?.bonus ?? 0));

// Чеки и возвраты кассы города за день.
export async function dayDocs(city: BonusStore, date: string): Promise<{ demands: RetailDemand[]; returns: RetailSalesReturn[] }> {
  const [allDemands, allReturns] = await Promise.all([fetchRetailDemandsForDate(date), fetchRetailSalesReturnsForDate(date)]);
  return { demands: allDemands.filter((d) => inCity(d, city, date)), returns: allReturns.filter((r) => inCity(r, city, date)) };
}

const demandId = (href?: string) => href?.split("/").pop()?.split("?")[0];

// Номера чеков дня, к которым привязан использованный сертификат.
async function certificateDemandIds(city: BonusStore, date: string): Promise<Set<string>> {
  const w = dayWindow(date);
  const { data, error } = await supabaseAdmin.from("certificates").select("use_demand_id").eq("store", city).eq("status", "used").gte("use_demand_moment", w.from).lt("use_demand_moment", w.to);
  if (error) throw error;
  return new Set((data ?? []).map((c) => c.use_demand_id as string | null).filter((x): x is string => !!x));
}

// Общая касса города за день — те же правила возвратов и аннулирования, что в отчётах — и ступень командного бонуса.
export async function teamResult(city: BonusStore, date: string, demands: RetailDemand[], returns: RetailSalesReturn[]) {
  const agg = await aggregateSales(date, demands, returns);
  let revenue = 0;
  let receipts = 0;
  for (const a of agg.byRegister.values()) {
    revenue += a.revenue;
    receipts += a.receipts;
  }
  const avgCheck = receipts > 0 ? revenue / receipts : null;
  const { data: traffic, error } = await supabaseAdmin.from("traffic_entries").select("traffic_fact").eq("store", city).eq("entry_date", date).maybeSingle();
  if (error) throw error;
  const visitors = traffic?.traffic_fact !== null && traffic?.traffic_fact !== undefined ? Number(traffic.traffic_fact) : null;
  const conversion = visitors && visitors > 0 ? (receipts / visitors) * 100 : null;
  const tier = avgCheck !== null && conversion !== null ? TEAM_TIERS.find((t) => avgCheck >= t.avg && conversion >= t.conv) : undefined;

  // на смене: есть хотя бы один чек, не оплаченный сертификатом (средний чек и конверсия считаются по всем чекам, как раньше)
  const certIds = await certificateDemandIds(city, date);
  const shiftAgg = certIds.size === 0 ? agg : await aggregateSales(date, demands.filter((d) => !certIds.has(d.id ?? demandId(d.meta?.href) ?? "")), returns.filter((r) => !certIds.has(demandId(r.demand?.meta?.href) ?? "")));
  const shift = [...new Set([...shiftAgg.byEmployee.values()].filter((e) => e.receipts > 0).map((e) => e.name))].sort((a, b) => a.localeCompare(b, "ru"));
  return { agg, shift, revenue, receipts, avgCheck, visitors, conversion, bonus: tier?.bonus ?? 0 };
}

export async function computeBonus(city: BonusStore, date: string): Promise<BonusDay> {
  const { demands: store, returns: storeReturns } = await dayDocs(city, date);
  const { shift, revenue, receipts, avgCheck, visitors, conversion, bonus: teamBonus } = await teamResult(city, date, store, storeReturns);

  // личные бонусы за чеки: сумма чека минус возвраты по нему за этот день; чек, возвращённый целиком, не считается
  const returnedByDemand = new Map<string, number>();
  for (const r of storeReturns) {
    const href = r.demand?.meta?.href;
    if (href) returnedByDemand.set(href, (returnedByDemand.get(href) ?? 0) + (r.sum ?? 0) / 100);
  }
  const people = new Map<string, { name: string; total: number; checks: CheckLine[] }>();
  for (const d of store) {
    const returned = d.meta?.href ? (returnedByDemand.get(d.meta.href) ?? 0) : 0;
    const amount = (d.sum ?? 0) / 100;
    const bonus = checkBonus(amount, returned);
    if (bonus === 0) continue;
    const net = amount - returned;
    const name = d.owner?.name ?? "—";
    const p = people.get(name) ?? { name, total: 0, checks: [] };
    p.total += bonus;
    p.checks.push({ number: d.name ?? "—", owner: name, amount: net, bonus });
    people.set(name, p);
  }
  const perPerson = [...people.values()].map((p) => ({ ...p, checks: p.checks.sort((a, b) => b.amount - a.amount) })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, "ru"));

  const online = (await onlineOnly(store))
    .map((d) => ({ number: d.name ?? "—", owner: d.owner?.name ?? "—", amount: (d.sum ?? 0) / 100, comment: (d.description ?? "").trim() }));

  return { store: city, date, revenue, receipts, avgCheck, visitors, conversion, teamBonus, shift, perPerson, online };
}

// Блок «Возвраты по прошлым бонусам»: по каждому сотруднику — сколько минус и из-за каких чеков.
// Сотрудники и чеки разделяются пустыми строками — слитный текст на телефоне не читается (владелец 13.12.2026).
export function debtLines(debts: Debt[]): string[] {
  const byPerson = new Map<string, Debt[]>();
  for (const x of debts) byPerson.set(x.person, [...(byPerson.get(x.person) ?? []), x]);
  const lines: string[] = [];
  for (const [person, list] of [...byPerson].sort((a, b) => a[0].localeCompare(b[0], "ru"))) {
    if (lines.length > 0) lines.push("");
    lines.push(`<b>${escapeHtml(shortPerson(person))} — минус ${rub(list.reduce((a, x) => a + x.amount, 0))}</b>`);
    for (const [i, x] of [...list].sort((a, b) => a.refDate.localeCompare(b.refDate)).entries()) {
      if (i > 0) lines.push("");
      const k = x.details;
      const result = k.now > 0 ? `бонус ${trim2Ru(k.was)} стал ${trim2Ru(k.now)}` : `бонус ${trim2Ru(k.was)} снят`;
      if (x.kind === "team" && k.certificate) {
        lines.push(`Командный за ${dm(x.refDate)}: все чеки за день оплачены сертификатом`, `→ ${result}`);
      } else if (x.kind === "team") {
        lines.push(`Командный за ${dm(x.refDate)}: после возвратов средний чек ${rub(Math.round(k.avg ?? 0))}, конверсия ${trim2(k.conv ?? 0, ",")}%`, `→ ${result}`);
      } else {
        const back = (k.returned ?? 0) >= (k.orig ?? 0) - 1 ? "вернули полностью" : `вернули ${rub(k.returned ?? 0)}`;
        lines.push(`${dm(x.refDate)}, чек ${escapeHtml(k.number ?? "—")}: ${rub(k.orig ?? 0)}, ${back}`, `→ ${result}`);
      }
    }
  }
  return lines;
}

export function buildBonusMessage(b: BonusDay, extra: { debts: Debt[]; payouts: Payout[] } = { debts: [], payouts: [] }): string {
  const lines: string[] = [`🎯 <b>Бонусы за ${dm(b.date)} · ${BONUS_CITIES[b.store].title}</b>`, ""];
  const base = TEAM_TIERS[TEAM_TIERS.length - 1];
  if (b.avgCheck === null || b.conversion === null) {
    lines.push("Командный бонус: не посчитан");
    lines.push(b.receipts === 0 ? "В этот день не было чеков." : "Нет данных по посетителям за этот день — конверсию посчитать нельзя.");
  } else if (b.teamBonus > 0) {
    const t = TEAM_TIERS.find((x) => x.bonus === b.teamBonus) ?? base;
    lines.push(`Командный бонус: ${rub(b.teamBonus)} каждому на смене ✅`);
    lines.push(`Средний чек ${rub(Math.round(b.avgCheck))} (от ${trim2Ru(t.avg)} ✅) · Конверсия ${trim2(b.conversion, ",")}% (от ${t.conv}% ✅)`);
    lines.push(`На смене: ${escapeHtml(b.shift.map(shortPerson).join(", "))} (${b.shift.length} чел.) — ${rub(b.teamBonus * b.shift.length)}`);
  } else {
    lines.push("Командный бонус: нет");
    lines.push(`Средний чек ${rub(Math.round(b.avgCheck))} — нужно от ${trim2Ru(base.avg)} ${b.avgCheck >= base.avg ? "✅" : "❌"}`);
    lines.push(`Конверсия ${trim2(b.conversion, ",")}% — нужно от ${base.conv}% ${b.conversion >= base.conv ? "✅" : "❌"}`);
  }
  lines.push("");
  if (b.perPerson.length === 0) {
    lines.push("За чеки: нет");
  } else {
    lines.push("Бонусы за чеки:");
    for (const [i, p] of b.perPerson.entries()) {
      if (i > 0) lines.push("");
      lines.push(`• ${escapeHtml(shortPerson(p.name))} — ${rub(p.total)}`);
      lines.push(`  ${p.checks.map((c) => `${rub(c.amount)} (${trim2Ru(c.bonus)})`).join(", ")}`);
    }
    lines.push("");
    lines.push(`Всего за чеки: ${rub(b.perPerson.reduce((a, p) => a + p.total, 0))}`);
  }
  if (b.online.length > 0) {
    lines.push("", `Из них онлайн: ${b.online.length} шт. на ${rub(b.online.reduce((a, o) => a + o.amount, 0))} (входят в расчёт выше)`);
    for (const o of b.online) lines.push(`• чек ${escapeHtml(o.number)} · ${escapeHtml(shortPerson(o.owner))} · ${rub(o.amount)} · «${escapeHtml(o.comment)}»`);
  }
  if (extra.debts.length > 0) lines.push("", "↩️ <b>Возвраты по прошлым бонусам</b>", "", ...debtLines(extra.debts));
  if (extra.payouts.length > 0) {
    lines.push("", "✅ <b>К выплате с учётом возвратов</b>");
    for (const p of extra.payouts) {
      lines.push("", `<b>${escapeHtml(shortPerson(p.name))}</b>`);
      if (p.earned === 0) lines.push("Бонуса за этот день нет", `→ минус ${rub(p.left)} из следующих`);
      else lines.push(`Бонус за день ${rub(p.earned)}, минус ${rub(p.withheld)}`, `→ к выплате ${rub(p.earned - p.withheld)}${p.left > 0 ? `, ещё минус ${rub(p.left)} из следующих` : ""}`);
    }
  }
  // общая сумма бонусов за день — сколько всего достать из кассы (с учётом удержаний за возвраты)
  const team = b.teamBonus * b.shift.length;
  const checks = b.perPerson.reduce((a, p) => a + p.total, 0);
  const held = extra.payouts.reduce((a, p) => a + p.withheld, 0);
  lines.push("", "💰 <b>Всего бонусов за день</b>", "", `Командный: ${rub(team)}`, "", `За чеки: ${rub(checks)}`, "", `<b>Всего: ${rub(team + checks)}</b>`);
  if (held > 0) lines.push("", `Удержано за возвраты: ${rub(held)}`, "", `<b>К выдаче из кассы: ${rub(team + checks - held)}</b>`);
  return lines.join("\n");
}
