import { trim2 } from "@/lib/numFormat";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { warehousesForCities } from "@/lib/warehouses";
import { escapeHtml, packSections } from "@/lib/telegram";
import {
  fetchLtvChecksForRange,
  fetchPaymentSummariesForRange,
  fetchRetailDemandSummariesForDate,
  fetchEmployeeNames,
  fetchRetailDemandsForDate,
  fetchRetailSalesReturnsForDate,
  fetchRetailSalesReturnsForRange,
} from "@/lib/moysklad";
import { aggregateSales } from "@/lib/salesAggregate";
import { REGISTER_STORE, SAYA_PARK_REGISTER_ID, SAYA_PARK_RETIRED_FROM } from "@/lib/registers";
import { fetchTrafficUntilHour } from "@/lib/trafficCounters";
import { certificateSummary, type ByMethod, type CertSummary } from "@/lib/reports/certificates";
import { shortPerson } from "@/lib/personName";
import { onlineChecks } from "@/lib/reports/online";
import { bonusPaidOnDemands } from "@/lib/reports/bonusPaid";

// compact: укороченный формат — без валового, Instagram, публикаций, рекламы и
// топа товаров, зато с количеством товара в итогах дня. У Актау и Актобе
// (одинаковый формат); общий отчёт «all» остаётся полным и сейчас никуда не уходит.
export type ReportScope = { key: string; title: string; cityCodes: string[]; compact?: boolean };

// cityCodes are the city-level codes (point_1/point_3) moysklad_sales_daily,
// traffic_entries and publication_entries use; the per-warehouse codes the
// product tables use come from warehousesForCities.
export const SCOPES: Record<string, ReportScope> = {
  point_1: { key: "point_1", title: "Overman Актау", cityCodes: ["point_1"], compact: true },
  point_3: { key: "point_3", title: "Overman Актобе", cityCodes: ["point_3"], compact: true },
  all: { key: "all", title: "Overman · все города", cityCodes: ["point_1", "point_3"] },
};

const NOT_CONFIGURED = "<i>не настроено на сайте</i>";

const nf = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 });
export function num(n: number): string {
  return nf.format(Math.round(n)).replace(/[  ]/g, " ");
}
// Имя сотрудника в отчётах: фамилия сокращается до первой буквы («Абилов Акылбек админ 04» → «А.Акылбек админ 04»).
// Имя из одного слова остаётся как есть.
export function shortName(name: string): string {
  return shortPerson(name);
}

// Числа трафика в отчётах: два знака и запятая («94,05»).
export function dec2(n: number): string {
  return trim2(n, ",");
}

// Проценты в отчётах: два знака и запятая («11,02%»).
export function pct2(n: number): string {
  return `${trim2(n, ",")}%`;
}
export function money(n: number): string {
  return `${num(n)} ₸`;
}
function pct(revenue: number, cost: number | null): string {
  if (cost === null || revenue <= 0) return "—";
  return `${trim2(((revenue - cost) / revenue) * 100)}%`;
}
function fit(s: string, width: number): string {
  const chars = [...s];
  return chars.length > width ? chars.slice(0, width - 1).join("") + "…" : s.padEnd(width);
}

// Fixed-width table for a <pre> block — widths keep each line within what a
// phone shows without wrapping (~34 chars).
function table(headers: string[], rows: string[][], widths: number[], leftCols: number, gap = 1): string {
  const sep = " ".repeat(gap);
  const line = (cells: string[]) =>
    cells.map((c, i) => (i < leftCols ? fit(c, widths[i]) : c.padStart(widths[i]))).join(sep);
  const total = widths.reduce((a, b) => a + b, 0) + (widths.length - 1) * gap;
  return [line(headers), "─".repeat(total), ...rows.map(line)].join("\n");
}

function section(title: string, body: string): string {
  return `<b>—— ${title} ——</b>\n${body}`;
}
// Первой строкой блока идёт пустая (невидимый символ U+2800: обычный перевод
// строки Telegram срезает), чтобы кнопка «копировать» поверх блока не мешала тексту.
export function pre(text: string): string {
  return `<pre>⠀\n${escapeHtml(text)}</pre>`;
}

function ymd(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
function parseYmd(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
const WEEKDAYS = ["воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота"];
function dateLabel(date: string): string {
  const d = parseYmd(date);
  const [y, m, day] = date.split("-");
  return `${day}.${m}.${y}, ${WEEKDAYS[d.getUTCDay()]}`;
}

// Kazakhstan has one fixed zone (UTC+5, no DST); the server runs in UTC.
export function todayInAlmaty(): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Almaty" }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function yesterdayInAlmaty(): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Almaty" }).format(new Date()).split("-").map(Number);
  const today = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  today.setUTCDate(today.getUTCDate() - 1);
  return ymd(today);
}

type SalesRow = {
  register_id: string;
  revenue: number;
  receipts_count: number;
  items_count: number;
  cost: number | null;
  returned_amount: number | null;
  returned_receipts: number | null;
  returned_items: number | null;
  sale_date: string;
  moysklad_registers: { name: string; store: string | null } | { name: string; store: string | null }[] | null;
};

function registerOf(row: SalesRow) {
  const r = row.moysklad_registers;
  return Array.isArray(r) ? r[0] ?? null : r;
}

async function loadSales(scope: ReportScope, from: string, to: string): Promise<SalesRow[]> {
  const { data, error } = await supabaseAdmin
    .from("moysklad_sales_daily")
    .select(
      "register_id, revenue, receipts_count, items_count, cost, returned_amount, returned_receipts, returned_items, sale_date, moysklad_registers(name, store)"
    )
    .gte("sale_date", from)
    .lte("sale_date", to);
  if (error) throw error;
  return ((data ?? []) as unknown as SalesRow[]).filter((r) => {
    const store = registerOf(r)?.store;
    return !!store && scope.cityCodes.includes(store);
  });
}

function sumCost(rows: { cost: number | null }[]): number | null {
  let sum = 0;
  for (const r of rows) {
    if (r.cost === null) return null;
    sum += r.cost;
  }
  return sum;
}

function kpiBlock(rows: SalesRow[], visitors: number, compact: boolean, monthPlan = 0): string {
  const revenue = rows.reduce((a, r) => a + r.revenue, 0);
  const receipts = rows.reduce((a, r) => a + r.receipts_count, 0);
  const items = rows.reduce((a, r) => a + r.items_count, 0);
  const cost = sumCost(rows);
  const line = (label: string, value: string) => `${label.padEnd(15)}${value.padStart(17)}`;
  const conversion = line(
    "Конверсия",
    visitors > 0 ? `${pct2((receipts / visitors) * 100)} (${receipts}/${num(visitors)})` : "нет трафика"
  );
  const lines = compact
    ? [
        line("Оборот", money(revenue)),
        line("Чеков", num(receipts)),
        line("Колич.товара", num(items)),
        line("Средний чек", receipts > 0 ? money(revenue / receipts) : "—"),
        line("Глубина чека", receipts > 0 ? trim2((items / receipts)) : "—"),
      ]
    : [
        line("Оборот", money(revenue)),
        line("Чеков", num(receipts)),
        line("Средний чек", receipts > 0 ? money(revenue / receipts) : "—"),
        line("Глубина чека", receipts > 0 ? trim2((items / receipts)) : "—"),
        line("Валовый", pct(revenue, cost)),
        conversion,
      ];
  if (monthPlan > 0) lines.push(line("План месяца", money(monthPlan)), line("Выполнение", pct2((revenue / monthPlan) * 100)));
  return pre(lines.join("\n"));
}

// Раздел «ТРАФИК» (Актау, в самом низу): план (в скобках его выполнение в %),
// факт, чеки и конверсия. План берётся из traffic_entries.traffic_plan.
function trafficBlock(receipts: number, visitors: number, plan: number): string {
  const line = (label: string, value: string) => `${label.padEnd(15)}${value.padStart(17)}`;
  // Ничего не округляем до целых: везде два знака после точки (х.хх).
  const planValue = plan > 0 ? `${dec2(plan)} (${pct2((visitors / plan) * 100)})` : "—";
  return pre(
    [
      line("План", planValue),
      line("Факт", visitors > 0 ? dec2(visitors) : "—"),
      line("Чек", num(receipts)),
      line("Конверсия", visitors > 0 ? `${pct2((receipts / visitors) * 100)}` : "—"),
    ].join("\n")
  );
}

// Раздел «LTV» (Актау, после «ТРАФИК»; в дневном, недельном и месячном отчётах):
// чеки периода по покупателям.
//  · Свои — покупатель уже был в базе до дня этого чека (создан раньше начала дня);
//  · Новые — все чеки, кроме своих;
//  · Зарег — новые, кто зарегистрировался в день чека (не «Розничный покупатель»);
//  · Не зарег — чеки на «Розничного покупателя».
// Проценты везде: свои и новые — от всех чеков, зарег и не зарег — от новых.
// Ниже — сколько розничных чеков провёл каждый сотрудник и какую долю это
// составляет от всех его чеков (кто не проводил — того нет в списке).
async function ltvBlock(dayRows: SalesRow[], from: string, to: string): Promise<string> {
  const registerIds = new Set(dayRows.map((r) => r.register_id));
  const checks = (await fetchLtvChecksForRange(from, to)).filter((c) => registerIds.has(c.retailStoreId));
  if (checks.length === 0) return `<i>за ${from === to ? "день" : "период"} продаж нет</i>`;

  // Начало дня чека: у дневного отчёта — сам день отчёта (чеки после полуночи до
  // 02:00 входят в него же); у периода — календарный день чека.
  const dayStartOf = (c: { moment: string }) => (from === to ? `${from} 00:00:00` : `${c.moment.slice(0, 10)} 00:00:00`);
  const isRetail = (c: { agentName: string }) => !c.agentName || c.agentName.trim().toLowerCase() === "розничный покупатель";
  const retail = checks.filter(isRetail);
  const own = checks.filter((c) => !isRetail(c) && c.agentCreated !== null && c.agentCreated < dayStartOf(c));
  const total = checks.length;
  const fresh = total - own.length;
  const registered = fresh - retail.length;
  const p = (part: number, whole: number) => (whole > 0 ? pct2((part / whole) * 100) : "—");

  const line = (label: string, value: string) => `${label.padEnd(15)}${value.padStart(17)}`;
  const lines = [
    line("Чек", num(total)),
    line("Свои", `${num(own.length)} (${p(own.length, total)})`),
    line("Новые", `${num(fresh)} (${p(fresh, total)})`),
    line("Зарег", `${num(registered)} (${p(registered, fresh)})`),
    line("Не зарег", `${num(retail.length)} (${p(retail.length, fresh)})`),
  ];

  const byEmployee = new Map<string, { retail: number; all: number }>();
  for (const c of checks) {
    const name = c.ownerName || "—";
    const agg = byEmployee.get(name) ?? { retail: 0, all: 0 };
    agg.all++;
    if (isRetail(c)) agg.retail++;
    byEmployee.set(name, agg);
  }
  const withRetail = [...byEmployee.entries()].filter(([, a]) => a.retail > 0).sort((a, b) => b[1].retail - a[1].retail);
  if (withRetail.length > 0) {
    lines.push("", "Розничный покупатель:");
    for (const [name, a] of withRetail) {
      lines.push(`${fit(shortName(name), 15)}${`${num(a.retail)} (${p(a.retail, a.all)})`.padStart(17)}`);
    }
  }
  return pre(lines.join("\n"));
}

// «По способу оплаты» (Актау вместо «По кассам»): наличные и безнал по данным
// МойСклад за те же кассы, что вошли в итоги дня. Возвраты вычитаются, как и из
// выручки, так что нал + безнал = выручка дня. Безнал = всё, что не наличные
// (карта, QR).
async function paymentBlock(dayRows: SalesRow[], from: string, to: string, scope?: ReportScope): Promise<string> {
  const registerIds = new Set(dayRows.map((r) => r.register_id));
  const payments = await fetchPaymentSummariesForRange(from, to);
  let total = 0;
  let cash = 0;
  const saleIds: string[] = [];
  for (const p of payments) {
    if (!registerIds.has(p.retailStoreId)) continue;
    const sign = p.kind === "sale" ? 1 : -1;
    total += sign * p.sum;
    cash += sign * p.cash;
    if (p.kind === "sale" && p.id) saleIds.push(p.id);
  }
  const line = (label: string, value: string) => `${label.padEnd(15)}${value.padStart(17)}`;
  // оплаченное бонусами МойСклад записывает внутри «безнал» — показываем отдельно и из безнала вычитаем: нал + безнал + бонусы = выручка
  const bonus = await bonusPaidOnDemands(saleIds).catch(() => 0);
  const cashT = cash / 100;
  const nonT = (total - cash) / 100 - bonus;
  const lines = [line("Наличные", money(cashT)), line("Безнал", money(nonT))];
  if (bonus > 0) lines.push(line("Оплата бонусами", money(bonus)));

  // Сертификаты (учёт в боте): продажи, возвраты и оплата чеков сертификатами; сбой чтения не ломает отчёт
  const cert: CertSummary | null = scope ? await certificateSummary(scope.cityCodes, from, to).catch(() => null) : null;
  if (cert?.hasActivity) {
    const l2 = (label: string, value: string) => `${label.padEnd(19)}${value.padStart(13)}`;
    // Продан / использован / возврат: сколько штук и на какую сумму — отдельно по способу оплаты сертификата (нал, безнал)
    lines.push(...certMethodLines("Серт. продан", cert.soldBy, ""), ...certMethodLines("Серт. использован", cert.usedInChecksBy, "-"), ...certMethodLines("Серт. возврат", cert.returnedBy, "-"));
    const inCash = cashT - cert.deductCash + cert.soldCash - cert.returnedCash;
    const inNon = nonT - cert.deductNoncash + cert.soldNoncash - cert.returnedNoncash;
    lines.push("─".repeat(32), l2("Поступило нал", money(inCash)), l2("Поступило безнал", money(inNon)));
  }
  return pre(lines.join("\n"));
}

// Строки «Серт. …» с разбивкой по способу оплаты: заголовок и под ним нал / безнал (смешанная — отдельно), у каждой штуки и сумма.
function certMethodLines(title: string, by: ByMethod, sign: "" | "-"): string[] {
  const rows = ([["нал", by.cash], ["безнал", by.noncash], ["смеш.", by.mixed]] as const).filter(([, s]) => s.count > 0);
  if (rows.length === 0) return [];
  return [title, ...rows.map(([label, s]) => `  ${label.padEnd(8)}${`${num(s.count)} шт`.padStart(7)}${`${sign}${money(s.amount)}`.padStart(17)}`)];
}

// Раздел «СЕРТИФИКАТЫ» недельного и месячного отчёта: сколько продано, использовано, возвращено, что осталось.
async function certificatesBlock(scope: ReportScope, from: string, to: string): Promise<string | null> {
  const c = await certificateSummary(scope.cityCodes, from, to).catch(() => null);
  if (!c) return null;
  if (c.soldCount + c.usedCount + c.returnedCount + c.unusedCount + c.expiredCount === 0) return null;
  const line = (label: string, value: string) => `${label.padEnd(15)}${value.padStart(17)}`;
  const cnt = (n: number, amount: number) => `${num(n)} шт · ${money(amount)}`;
  // под «Продано / Использовано / Возвращено» — по способу оплаты сертификата: сколько штук и на какую сумму
  const sub = (by: ByMethod) =>
    ([["нал", by.cash], ["безнал", by.noncash], ["смеш.", by.mixed]] as const).filter(([, s]) => s.count > 0).map(([label, s]) => line(`  ${label}`, cnt(s.count, s.amount)));
  const lines = [
    line("Продано", cnt(c.soldCount, c.soldCash + c.soldNoncash)),
    ...sub(c.soldBy),
    line("Использовано", cnt(c.usedCount, c.usedAmount)),
    ...sub(c.usedBy),
    line("Возвращено", cnt(c.returnedCount, c.returnedCash + c.returnedNoncash)),
    ...sub(c.returnedBy),
  ];
  if (c.burned > 0) lines.push(line("Сгорело при исп.", money(c.burned)));
  lines.push(line("Не использовано", cnt(c.unusedCount, c.unusedAmount)));
  if (c.expiredCount > 0) lines.push(line("Просрочено", cnt(c.expiredCount, c.expiredAmount)));
  return pre(lines.join("\n"));
}

function kassaBlock(rows: SalesRow[], compact: boolean): string {
  const byRegister = new Map<string, { revenue: number; items: number; costs: (number | null)[] }>();
  for (const r of rows) {
    const name = registerOf(r)?.name ?? "—";
    const agg = byRegister.get(name) ?? { revenue: 0, items: 0, costs: [] };
    agg.revenue += r.revenue;
    agg.items += r.items_count;
    agg.costs.push(r.cost);
    byRegister.set(name, agg);
  }
  const sorted = [...byRegister.entries()].sort((a, b) => b[1].revenue - a[1].revenue);
  if (sorted.length === 0) return `<i>за день продаж нет</i>`;
  if (compact) {
    return pre(table(["Касса", "Оборот", "Шт"], sorted.map(([name, a]) => [name, num(a.revenue), num(a.items)]), [18, 9, 3], 1));
  }
  const list = sorted.map(([name, a]) => [
    name,
    num(a.revenue),
    num(a.items),
    pct(a.revenue, sumCost(a.costs.map((c) => ({ cost: c })))),
  ]);
  return pre(table(["Касса", "Оборот", "Шт", "Валовый"], list, [16, 7, 3, 7], 1));
}

// Сотрудники по убыванию выручки за день. «Бигчек» — самый крупный одиночный
// чек дня среди всех кассиров отчёта, если он от 100 000 ₸: метка ставится
// ровно одному сотруднику (владельцу этого чека), не нескольким.
const BIG_CHECK_FROM = 100_000;

// Имена сотрудников в базе продаж — те, что были в МойСклад в день продажи. Если человека потом
// переименовали, в отчётах за период он бы значился по-старому, поэтому имена берём актуальные из
// МойСклад (один запрос, кэш на 5 минут). Если МойСклад не ответил — остаются имена из базы.
let freshNamesCache: { at: number; names: Map<string, string> } | null = null;
async function freshEmployeeNames(): Promise<Map<string, string>> {
  if (freshNamesCache && Date.now() - freshNamesCache.at < 5 * 60_000) return freshNamesCache.names;
  try {
    const names = await fetchEmployeeNames();
    freshNamesCache = { at: Date.now(), names };
    return names;
  } catch {
    return new Map();
  }
}

// Для недели и месяца (from < to) метка «бигчек» не ставится — отчёт за период
// только суммирует сотрудников.
async function buildEmployeeBlock(scope: ReportScope, from: string, to: string, withBigCheck = true): Promise<string> {
  const names = await freshEmployeeNames();
  const [empRes, regRes, demands, trafficRes] = await Promise.all([
    supabaseAdmin
      .from("moysklad_employee_sales_daily")
      .select("employee_ms_id, employee_name, store, sale_date, revenue, receipts_count, items_count")
      .gte("sale_date", from)
      .lte("sale_date", to)
      .in("store", scope.cityCodes),
    supabaseAdmin.from("moysklad_registers").select("id").in("store", scope.cityCodes),
    withBigCheck ? fetchRetailDemandSummariesForDate(to) : Promise.resolve([]),
    supabaseAdmin.from("traffic_entries").select("store, entry_date, traffic_fact").gte("entry_date", from).lte("entry_date", to).in("store", scope.cityCodes),
  ]);
  if (empRes.error) throw empRes.error;
  if (regRes.error) throw regRes.error;
  if (trafficRes.error) throw trafficRes.error;

  // Трафик по дням и городам (счётчик на входе). Конверсия сотрудника — чеки к ОБЩЕМУ трафику
  // только за дни его смен: нет продаж — нет смены, такой день в трафик сотрудника не входит.
  const trafficByDay = new Map<string, number>();
  for (const t of (trafficRes.data ?? []) as { store: string; entry_date: string; traffic_fact: number | null }[]) {
    const key = `${t.store}|${t.entry_date}`;
    trafficByDay.set(key, (trafficByDay.get(key) ?? 0) + (Number(t.traffic_fact) || 0));
  }

  const byEmployee = new Map<string, { name: string; revenue: number; receipts: number; items: number; shiftDays: Set<string> }>();
  for (const r of (empRes.data ?? []) as {
    employee_ms_id: string;
    employee_name: string;
    store: string;
    sale_date: string;
    revenue: number;
    receipts_count: number;
    items_count: number;
  }[]) {
    const agg = byEmployee.get(r.employee_ms_id) ?? { name: names.get(r.employee_ms_id) ?? r.employee_name, revenue: 0, receipts: 0, items: 0, shiftDays: new Set<string>() };
    agg.revenue += r.revenue;
    agg.receipts += r.receipts_count;
    agg.items += r.items_count;
    if (r.receipts_count > 0 || r.revenue > 0) agg.shiftDays.add(`${r.store}|${r.sale_date}`); // был в смене
    byEmployee.set(r.employee_ms_id, agg);
  }
  if (byEmployee.size === 0) return `<i>за ${from === to ? "день" : "период"} продаж нет</i>`;

  const registerIds = new Set((regRes.data ?? []).map((r) => r.id as string));
  let biggest: { sum: number; ownerId: string } | null = null;
  for (const d of demands) {
    if (!registerIds.has(d.retailStoreId)) continue;
    if (!biggest || d.sum > biggest.sum) biggest = { sum: d.sum, ownerId: d.ownerId };
  }
  const bigCheck = biggest && biggest.sum / 100 >= BIG_CHECK_FROM && byEmployee.has(biggest.ownerId) ? biggest : null;

  const lines = [...byEmployee.entries()]
    .sort((a, b) => b[1].revenue - a[1].revenue)
    .map(([id, e], i) => {
      const mark = bigCheck && bigCheck.ownerId === id ? ` (бигчек ${num(bigCheck.sum / 100)})` : "";
      const avgCheck = e.receipts > 0 ? money(e.revenue / e.receipts) : "—";
      const depth = e.receipts > 0 ? trim2((e.items / e.receipts)) : "—";
      const shiftTraffic = [...e.shiftDays].reduce((acc, k) => acc + (trafficByDay.get(k) ?? 0), 0);
      // в скобках — трафик за дни смен сотрудника
      const conversion = shiftTraffic > 0 ? `${pct2((e.receipts / shiftTraffic) * 100)} (${num(Math.round(shiftTraffic))})` : "нет трафика";
      if (from === to) {
        // Дневной отчёт: короткие подписи (чек, тов, ср.ч — средний чек, гл.ч — глубина чека, конв. — конверсия),
        // трафик в скобке не показываем. В недельном и месячном подписи те же, но трафик в скобке остаётся.
        const dayConv = shiftTraffic > 0 ? pct2((e.receipts / shiftTraffic) * 100) : "нет трафика";
        return employeeBlock(`${i + 1}. ${shortName(e.name)}${mark}`, money(e.revenue), num(e.receipts), num(e.items), avgCheck, depth, dayConv);
      }
      return employeeBlock(`${i + 1}. ${shortName(e.name)}${mark}`, money(e.revenue), num(e.receipts), num(e.items), avgCheck, depth, conversion);
    });
  const body = lines.join("\n\n"); // между сотрудниками одна пустая строка
  if (from === to) return pre(body);
  return pre(`${body}\n\nКонверсия: в скобках трафик за дни смен сотрудника`);
}

// Раздел «ОНЛАЙН»: сколько продано онлайн (комментарий «онлайн») и кем. Нет онлайн-продаж — раздела нет (владелец 18.12.2026).
export async function onlineSection(scope: ReportScope, from: string, to: string, untilMoment?: string): Promise<string[]> {
  const checks = await onlineChecks(scope.cityCodes, from, to, untilMoment);
  if (checks.length === 0) return [];
  const byPerson = new Map<string, { amount: number; count: number; items: number }>();
  for (const c of checks) {
    const p = byPerson.get(c.owner) ?? { amount: 0, count: 0, items: 0 };
    p.amount += c.amount;
    p.count += 1;
    p.items += c.items;
    byPerson.set(c.owner, p);
  }
  const lines = [`Всего: ${returnSummary(checks.reduce((a, c) => a + c.amount, 0), checks.length, checks.reduce((a, c) => a + c.items, 0))}`];
  for (const [name, p] of [...byPerson].sort((a, b) => b[1].amount - a[1].amount)) lines.push("", `${shortName(name)}\n   ${returnSummary(p.amount, p.count, p.items)}`);
  return [section("ОНЛАЙН", pre(lines.join("\n")))];
}

// Возвраты — как на сайте (Продажа): «сумма · N чек · N тов.», вычитаются из
// дня, когда произошёл сам возврат (выручка и чеки выше уже с их учётом).
// Итог по городу плюс те сотрудники, кто оформлял возврат.
// receipts — чеки, вернувшиеся целиком; partial — чеки, из которых вернули только часть товаров («8 чек + 7 част.»).
function returnSummary(amount: number, receipts: number, items: number, partial = 0): string {
  const parts = [money(amount)];
  const checks = [receipts > 0 ? `${num(receipts)} чек` : "", partial > 0 ? `${num(partial)} част.` : ""].filter(Boolean).join(" + ");
  if (checks) parts.push(checks);
  if (items > 0) parts.push(`${num(items)} тов.`);
  return parts.join(" · ");
}

async function buildReturnsBlock(scope: ReportScope, from: string, to: string, dayRows: SalesRow[]): Promise<string> {
  const total = dayRows.reduce(
    (a, r) => ({
      amount: a.amount + (r.returned_amount ?? 0),
      receipts: a.receipts + (r.returned_receipts ?? 0),
      items: a.items + (r.returned_items ?? 0),
    }),
    { amount: 0, receipts: 0, items: 0 }
  );

  const names = await freshEmployeeNames();
  const [{ data, error }, regRes, payments] = await Promise.all([
    supabaseAdmin
      .from("moysklad_employee_sales_daily")
      .select("employee_ms_id, employee_name, returned_amount, returned_receipts, returned_items")
      .gte("sale_date", from)
      .lte("sale_date", to)
      .in("store", scope.cityCodes),
    supabaseAdmin.from("moysklad_registers").select("id").in("store", scope.cityCodes),
    // способ оплаты возвратов — по документам возврата МойСклад (наличные и всё остальное)
    fetchPaymentSummariesForRange(from, to, "return"),
  ]);
  if (error) throw error;
  if (regRes.error) throw regRes.error;
  const registerIds = new Set((regRes.data ?? []).map((r) => r.id as string));
  let refundTotal = 0;
  let refundCash = 0;
  for (const p of payments) {
    if (!registerIds.has(p.retailStoreId)) continue;
    refundTotal += p.sum;
    refundCash += p.cash;
  }

  const byEmployee = new Map<string, { name: string; amount: number; receipts: number; items: number }>();
  for (const r of (data ?? []) as {
    employee_ms_id: string;
    employee_name: string;
    returned_amount: number | null;
    returned_receipts: number | null;
    returned_items: number | null;
  }[]) {
    const amount = r.returned_amount ?? 0;
    const receipts = r.returned_receipts ?? 0;
    const items = r.returned_items ?? 0;
    if (amount === 0 && receipts === 0 && items === 0) continue;
    const agg = byEmployee.get(r.employee_ms_id) ?? { name: names.get(r.employee_ms_id) ?? r.employee_name, amount: 0, receipts: 0, items: 0 };
    agg.amount += amount;
    agg.receipts += receipts;
    agg.items += items;
    byEmployee.set(r.employee_ms_id, agg);
  }

  if (total.amount === 0 && total.receipts === 0 && total.items === 0 && byEmployee.size === 0) {
    return `<i>за ${from === to ? "день" : "период"} возвратов нет</i>`;
  }

  // в дневных таблицах частичных возвратов нет — считаем по документам возврата МойСклад за период
  const parsed = await aggregateSales(to, [], await fetchRetailSalesReturnsForRange(from, to));
  let partialTotal = 0;
  for (const [id, a] of parsed.byRegister) if (registerIds.has(id)) partialTotal += a.partialReturns;
  const partialOf = new Map<string, number>();
  for (const [key, e] of parsed.byEmployee) {
    if (!scope.cityCodes.includes(e.store)) continue;
    const id = key.slice(0, key.lastIndexOf("|"));
    partialOf.set(id, (partialOf.get(id) ?? 0) + e.partialReturns);
  }

  const lines = [`Всего: ${returnSummary(total.amount, total.receipts, total.items, partialTotal)}`];
  if (refundTotal > 0) {
    const line = (label: string, value: string) => `${label.padEnd(15)}${value.padStart(17)}`;
    lines.push("", line("Наличные", money(refundCash / 100)), line("Безнал", money((refundTotal - refundCash) / 100)));
  }
  const people = [...byEmployee.entries()].sort((a, b) => b[1].amount - a[1].amount);
  if (people.length > 0) lines.push("");
  for (const [id, e] of people) lines.push(`${shortName(e.name)}\n   ${returnSummary(e.amount, e.receipts, e.items, partialOf.get(id))}`);
  return pre(lines.join("\n"));
}

// Показатели сотрудника в разделе «ПО СОТРУДНИКАМ»: каждый с новой строки (владелец 17.12.2026).
function employeeBlock(title: string, revenue: string, receipts: string, items: string, avgCheck: string, depth: string, conversion?: string): string {
  const lines = [title, revenue, `${receipts} чек`, `${items} тов`, `ср.ч ${avgCheck}`, `гл.ч ${depth}`];
  if (conversion !== undefined) lines.push(`конв. ${conversion}`);
  return lines.map((l, i) => (i === 0 ? l : `   ${l}`)).join("\n");
}

function shortDate(date: string): string {
  const [y, m, d] = date.split("-");
  return `${d}.${m}.${y}`;
}

// Недельный (7 дней, заканчивая `to`) и месячный (с 1-го числа месяца `to` по
// `to`) отчёт: те же разделы, что у дневного отчёта Актау, суммы за период, но
// без метки «бигчек». Для воскресенья/последнего дня месяца `to` = вчера.
export async function buildPeriodReport(scope: ReportScope, kind: "week" | "month", to: string): Promise<string[]> {
  const toDate = parseYmd(to);
  const fromDate = new Date(toDate);
  fromDate.setUTCDate(fromDate.getUTCDate() - 6);
  const from = kind === "week" ? ymd(fromDate) : `${to.slice(0, 8)}01`;

  const [rows, trafficRes, planRes] = await Promise.all([
    loadSales(scope, from, to),
    supabaseAdmin
      .from("traffic_entries")
      .select("traffic_plan, traffic_fact")
      .gte("entry_date", from)
      .lte("entry_date", to)
      .in("store", scope.cityCodes),
    // план месяца города — сумма планов продавцов (только для месячного отчёта)
    kind === "month"
      ? supabaseAdmin.from("sales_plan_monthly").select("sales_plan").eq("plan_month", from).in("store", scope.cityCodes)
      : Promise.resolve({ data: [] as { sales_plan: number | null }[], error: null }),
  ]);
  if (trafficRes.error) throw trafficRes.error;
  if (planRes.error) throw planRes.error;
  const monthPlan = (planRes.data ?? []).reduce((a, r) => a + (Number(r.sales_plan) || 0), 0);
  const visitors = (trafficRes.data ?? []).reduce((a, r) => a + (Number(r.traffic_fact) || 0), 0);
  const trafficPlan = (trafficRes.data ?? []).reduce((a, r) => a + (Number(r.traffic_plan) || 0), 0);
  const receipts = rows.reduce((a, r) => a + r.receipts_count, 0);

  const title = `📊 <b>Продажи · ${escapeHtml(scope.title)}</b>\n<i>${shortDate(from)} – ${shortDate(to)}</i>`;
  const certBlockPeriod = await certificatesBlock(scope, from, to);
  return packSections([
    title,
    section(kind === "week" ? "ИТОГИ НЕДЕЛИ" : "ИТОГИ МЕСЯЦА", kpiBlock(rows, visitors, true, monthPlan)),
    section("ПО СПОСОБУ ОПЛАТЫ", await paymentBlock(rows, from, to, scope)),
    ...(certBlockPeriod ? [section("СЕРТИФИКАТЫ", certBlockPeriod)] : []),
    section("ПО СОТРУДНИКАМ", await buildEmployeeBlock(scope, from, to, false)),
    ...(await onlineSection(scope, from, to)),
    section("ВОЗВРАТЫ", await buildReturnsBlock(scope, from, to, rows)),
    section("ТРАФИК", trafficBlock(receipts, visitors, trafficPlan)),
    section("LTV", await ltvBlock(rows, from, to)),
  ]);
}

// Касса города (или всех городов) за произвольный период: итоги, способы оплаты,
// возвраты, трафик и LTV — без разбивки по сотрудникам. Используется в боте
// («Продажи» → «По городу»).
export async function buildCashReport(scope: ReportScope, from: string, to: string, lite = false): Promise<string[]> {
  const [rows, trafficRes] = await Promise.all([
    loadSales(scope, from, to),
    supabaseAdmin
      .from("traffic_entries")
      .select("traffic_plan, traffic_fact")
      .gte("entry_date", from)
      .lte("entry_date", to)
      .in("store", scope.cityCodes),
  ]);
  if (trafficRes.error) throw trafficRes.error;
  const visitors = (trafficRes.data ?? []).reduce((a, r) => a + (Number(r.traffic_fact) || 0), 0);
  const trafficPlan = (trafficRes.data ?? []).reduce((a, r) => a + (Number(r.traffic_plan) || 0), 0);
  const receipts = rows.reduce((a, r) => a + r.receipts_count, 0);

  const period = from === to ? shortDate(from) : `${shortDate(from)} – ${shortDate(to)}`;
  const title = `📊 <b>Касса · ${escapeHtml(scope.title)}</b>\n<i>${period}</i>`;
  // lite — только то, что считается из базы без МойСклад (общий итог по всем городам:
  // оплаты, возвраты и LTV уже показаны отдельно по каждому городу).
  if (lite) {
    return packSections([
      title,
      section("ИТОГИ", kpiBlock(rows, visitors, true)),
      section("ТРАФИК", trafficBlock(receipts, visitors, trafficPlan)),
    ]);
  }
  const certBlockCash = await certificatesBlock(scope, from, to);
  return packSections([
    title,
    section("ИТОГИ", kpiBlock(rows, visitors, true)),
    section("ПО СПОСОБУ ОПЛАТЫ", await paymentBlock(rows, from, to, scope)),
    ...(certBlockCash ? [section("СЕРТИФИКАТЫ", certBlockCash)] : []),
    section("ВОЗВРАТЫ", await buildReturnsBlock(scope, from, to, rows)),
    section("ТРАФИК", trafficBlock(receipts, visitors, trafficPlan)),
    // LTV видит только руководящий состав: отчёт «по городу» консультантам недоступен.
    section("LTV", await ltvBlock(rows, from, to)),
  ]);
}

export async function buildSalesReport(scope: ReportScope, date: string): Promise<string[]> {
  const monthStart = `${date.slice(0, 8)}01`;
  const warehouses = warehousesForCities(scope.cityCodes);

  // Компактный отчёт (Актау) не показывает публикации, категории и топ товаров —
  // эти запросы для него не делаем.
  const skipped = { data: [] as never[], error: null };
  const [monthRows, trafficRes, pubRes, catRes, prodRes] = await Promise.all([
    loadSales(scope, monthStart, date),
    supabaseAdmin
      .from("traffic_entries")
      .select("traffic_plan, traffic_fact")
      .eq("entry_date", date)
      .in("store", scope.cityCodes),
    scope.compact
      ? skipped
      : supabaseAdmin
          .from("publication_entries")
          .select("entry_time, post_type, source, reach, views, likes, comments, shares, caption")
          .eq("entry_date", date)
          .in("store", scope.cityCodes)
          .order("entry_time", { ascending: true }),
    scope.compact ? skipped : supabaseAdmin.rpc("report_top_categories", { p_stores: warehouses, p_date: date, p_limit: 5 }),
    scope.compact
      ? skipped
      : supabaseAdmin.rpc("report_top_products", { p_stores: warehouses, p_date: date, p_days: 14, p_limit: 10 }),
  ]);
  if (trafficRes.error) throw trafficRes.error;
  if (pubRes.error) throw pubRes.error;
  if (catRes.error) throw catRes.error;
  if (prodRes.error) throw prodRes.error;

  const dayRows = monthRows.filter((r) => r.sale_date === date);
  const visitors = (trafficRes.data ?? []).reduce((a, r) => a + (Number(r.traffic_fact) || 0), 0);
  const trafficPlan = (trafficRes.data ?? []).reduce((a, r) => a + (Number(r.traffic_plan) || 0), 0);

  const title = `📊 <b>Продажи · ${escapeHtml(scope.title)}</b>\n<i>${dateLabel(date)}</i>`;

  const categories = (catRes.data ?? []) as { category: string; revenue: number; quantity: number; cost: number | null }[];
  const categoryBlock =
    categories.length === 0
      ? `<i>за день продаж нет</i>`
      : pre(
          table(
            ["Категория", "Оборот", "Шт", "Валовый"],
            categories.map((c) => [c.category, num(c.revenue), num(c.quantity), pct(c.revenue, c.cost)]),
            [16, 7, 3, 7],
            1
          )
        );

  const mtd = monthRows.reduce((a, r) => a + r.revenue, 0);
  const dayNumber = Number(date.slice(8, 10));
  const [yy, mm] = date.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const forecast = dayNumber > 0 ? (mtd / dayNumber) * daysInMonth : 0;
  const forecastBlock =
    pre(`${"С 1 числа".padEnd(14)}${money(mtd).padStart(18)}\n${"Прогноз".padEnd(14)}${money(forecast).padStart(18)}`) +
    `\n<i>по темпу ${dayNumber} дн. на ${daysInMonth}</i>`;

  const pubs = (pubRes.data ?? []) as {
    entry_time: string | null;
    post_type: string;
    source: string;
    reach: number;
    views: number;
    likes: number;
    comments: number;
    shares: number;
    caption: string | null;
  }[];
  const pubLines = pubs.map((p) => {
    const head = `${p.entry_time ? p.entry_time.slice(0, 5) : "--:--"} · ${p.post_type === "reel" ? "рилс" : "пост"}${p.source === "ads" ? " (реклама)" : ""}`;
    const stats = `  охват ${num(p.reach)} · просмотры ${num(p.views)} · реакций ${num(p.likes + p.comments + p.shares)}`;
    const caption = p.caption ? `\n  ${fit(p.caption.replace(/\s+/g, " ").trim(), 32).trimEnd()}` : "";
    return `${head}\n${stats}${caption}`;
  });
  const publicationsBlock = pubs.length === 0 ? `<i>за день публикаций не внесено</i>` : pre(pubLines.join("\n"));

  const compact = !!scope.compact;
  const employeesBlock = compact ? await buildEmployeeBlock(scope, date, date) : null;
  const returnsBlock = compact ? await buildReturnsBlock(scope, date, date, dayRows) : null;
  const paymentsBlock = compact ? await paymentBlock(dayRows, date, date, scope) : null;
  const ltvSection = compact ? await ltvBlock(dayRows, date, date) : null;
  const coreSections = [
    title,
    section("ИТОГИ ДНЯ", kpiBlock(dayRows, visitors, compact)),
    section(paymentsBlock ? "ПО СПОСОБУ ОПЛАТЫ" : "ПО КАССАМ", paymentsBlock ?? kassaBlock(dayRows, compact)),
    ...(employeesBlock ? [section("ПО СОТРУДНИКАМ", employeesBlock)] : []),
    ...(await onlineSection(scope, date, date)),
    ...(returnsBlock ? [section("ВОЗВРАТЫ", returnsBlock)] : []),
    ...(compact ? [] : [section("ТОП КАТЕГОРИЙ", categoryBlock)]),
    ...(compact ? [] : [section("ПРОГНОЗ МЕСЯЦА", forecastBlock)]),
    ...(compact
      ? [section("ТРАФИК", trafficBlock(dayRows.reduce((a, r) => a + r.receipts_count, 0), visitors, trafficPlan))]
      : []),
    ...(ltvSection ? [section("LTV", ltvSection)] : []),
  ];
  if (compact) return packSections(coreSections);

  const salesMessages = packSections([
    ...coreSections,
    section("INSTAGRAM", NOT_CONFIGURED),
    section("ПУБЛИКАЦИИ ДНЯ", publicationsBlock),
    section("РЕКЛАМА", NOT_CONFIGURED),
  ]);

  const products = (prodRes.data ?? []) as { article: string; quantity: number; revenue: number; day_quantity: number }[];
  const productsBlock =
    products.length === 0
      ? `<i>продаж за 14 дней нет</i>`
      : pre(
          table(
            ["Товар", "Шт", "Оборот", "Вчера"],
            products.map((p) => [p.article, num(p.quantity), num(p.revenue), p.day_quantity > 0 ? num(p.day_quantity) : "—"]),
            [14, 3, 7, 5],
            1,
            2
          )
        );
  const productMessages = packSections([
    `📦 <b>Товары · ${escapeHtml(scope.title)}</b>\n<i>${dateLabel(date)}</i>`,
    section("ТОП-10 ЗА 14 ДНЕЙ", productsBlock),
  ]);

  return [...salesMessages, ...productMessages];
}


// Дневной отчёт «сегодня до 17:00»: живые данные из МойСклад (за сегодня ночная синхронизация ещё не
// прошла) и трафик со счётчиков за часы с 10:00 до 17:00. Время в МойСклад — на 2 часа раньше Алматы.
// Те же правила, что у обычного отчёта: возврат вычитается, чек аннулируется, когда вернули всё.
export async function buildIntradayReport(scope: ReportScope, date: string, untilHour = 17): Promise<string[]> {
  const cutoff = `${date} ${String(untilHour - 2).padStart(2, "0")}:00:00`;
  const [allDemands, allReturns, traffic] = await Promise.all([
    fetchRetailDemandsForDate(date),
    fetchRetailSalesReturnsForDate(date),
    fetchTrafficUntilHour(date, untilHour).catch(() => null),
  ]);
  const demands = allDemands.filter((d) => (d.moment ?? "") < cutoff);
  const returns = allReturns.filter((r) => (r.moment ?? "") < cutoff);
  const agg = await aggregateSales(date, demands, returns);
  const inScope = (store: string | undefined) => !!store && scope.cityCodes.includes(store);

  let revenue = 0, receipts = 0, items = 0, retAmount = 0, retReceipts = 0, retItems = 0, retPartial = 0;
  for (const [id, a] of agg.byRegister) {
    if (!inScope(REGISTER_STORE[id])) continue;
    revenue += a.revenue; receipts += a.receipts; items += a.items;
    retAmount += a.returnedAmount; retReceipts += a.returnedReceipts; retItems += a.returnedItems; retPartial += a.partialReturns;
  }

  // способ оплаты по документам тех же касс
  const liveRegister = (id: string | undefined) => !!id && inScope(REGISTER_STORE[id]) && !(id === SAYA_PARK_REGISTER_ID && date >= SAYA_PARK_RETIRED_FROM);
  let cash = 0, total = 0, retCash = 0, retTotal = 0;
  const liveDemandIds: string[] = [];
  for (const d of demands) if (liveRegister(d.retailStore?.id)) { total += d.sum ?? 0; cash += d.cashSum ?? 0; if (d.id) liveDemandIds.push(d.id); }
  const bonusPaid = await bonusPaidOnDemands(liveDemandIds).catch(() => 0);
  for (const r of returns) if (liveRegister(r.retailStore?.id)) { retTotal += r.sum ?? 0; retCash += r.cashSum ?? 0; }

  const visitors = traffic ? scope.cityCodes.reduce((a, c) => a + (traffic.get(c)?.fact ?? 0), 0) : 0;
  const line = (label: string, value: string) => `${label.padEnd(15)}${value.padStart(17)}`;
  const period = `${String(untilHour).padStart(2, "0")}:00`;
  const title = `📊 <b>Продажи · ${escapeHtml(scope.title)}</b>\n<i>${date === todayInAlmaty() ? "сегодня " : ""}${shortDate(date)}, данные до ${period}</i>`;

  const kpi = pre(
    [
      line("Оборот", money(revenue)),
      line("Чеков", num(receipts)),
      line("Колич.товара", num(items)),
      line("Средний чек", receipts > 0 ? money(revenue / receipts) : "—"),
      line("Глубина чека", receipts > 0 ? trim2((items / receipts)) : "—"),
    ].join("\n")
  );
  const paymentLines = [line("Наличные", money((cash - retCash) / 100)), line("Безнал", money((total - cash - (retTotal - retCash)) / 100 - bonusPaid))];
  if (bonusPaid > 0) paymentLines.push(line("Оплата бонусами", money(bonusPaid)));
  const payments = pre(paymentLines.join("\n"));

  // сотрудники: смена = были продажи; трафик смены — весь трафик города за сегодня до 17:00
  const byPerson = new Map<string, { name: string; revenue: number; receipts: number; items: number; retAmount: number; retItems: number; retReceipts: number; retPartial: number }>();
  for (const [key, e] of agg.byEmployee) {
    if (!inScope(e.store)) continue;
    const id = key.slice(0, key.lastIndexOf("|"));
    const p = byPerson.get(id) ?? { name: e.name, revenue: 0, receipts: 0, items: 0, retAmount: 0, retItems: 0, retReceipts: 0, retPartial: 0 };
    p.revenue += e.revenue; p.receipts += e.receipts; p.items += e.items;
    p.retAmount += e.returnedAmount; p.retItems += e.returnedItems; p.retReceipts += e.returnedReceipts; p.retPartial += e.partialReturns;
    byPerson.set(id, p);
  }
  const people = [...byPerson.entries()].sort((a, b) => b[1].revenue - a[1].revenue);
  const empLines = people.map(([id, e], i) => {
    const avgCheck = e.receipts > 0 ? money(e.revenue / e.receipts) : "—";
    const depth = e.receipts > 0 ? trim2((e.items / e.receipts)) : "—";
    const worked = e.receipts > 0 || e.revenue > 0;
    const showConv = traffic && worked;
    return employeeBlock(`${i + 1}. ${shortName(e.name)}`, money(e.revenue), num(e.receipts), num(e.items), avgCheck, depth, showConv ? (visitors > 0 ? pct2((e.receipts / visitors) * 100) : "нет трафика") : undefined);
  });
  const employees = people.length === 0 ? "<i>продаж пока нет</i>" : pre(empLines.join("\n\n"));

  let returnsBlock = "<i>возвратов пока нет</i>";
  const withReturns = people.filter(([, e]) => e.retAmount !== 0 || e.retItems !== 0);
  if (retAmount !== 0 || retItems !== 0 || withReturns.length > 0) {
    const rl = [`Всего: ${returnSummary(retAmount, retReceipts, retItems, retPartial)}`];
    if (retTotal > 0) rl.push("", line("Наличные", money(retCash / 100)), line("Безнал", money((retTotal - retCash) / 100)));
    if (withReturns.length > 0) rl.push("");
    // номер — место сотрудника в списке продаж выше, чтобы везде один и тот же номер у одного продавца
    for (const entry of withReturns) rl.push(`${people.indexOf(entry) + 1}. ${shortName(entry[1].name)}\n   ${returnSummary(entry[1].retAmount, entry[1].retReceipts, entry[1].retItems, entry[1].retPartial)}`);
    returnsBlock = pre(rl.join("\n"));
  }

  const trafficBlock2 = pre(
    traffic
      ? [line("Факт до " + period, dec2(visitors)), line("Чек", num(receipts)), line("Конверсия", visitors > 0 ? `${pct2((receipts / visitors) * 100)}` : "нет трафика")].join("\n")
      : "нет данных счётчика"
  );

  return packSections([
    title,
    section(`ИТОГИ ${date === todayInAlmaty() ? "СЕГОДНЯ " : ""}ДО ${period}`, kpi),
    section("ПО СПОСОБУ ОПЛАТЫ", payments),
    section("ПО СОТРУДНИКАМ", employees),
    ...(await onlineSection(scope, date, date, cutoff)),
    section("ВОЗВРАТЫ", returnsBlock),
    section("ТРАФИК", trafficBlock2),
  ]);
}

// Вечерняя конверсия (ежедневно в 01:00): трафик счётчиков за 17:00–00:00 и чеки с 17:00 до 01:00 —
// чеки, пробитые уже после закрытия, всё равно относятся к вечеру. Время в МойСклад на 2 часа раньше
// Алматы: 17:00 → 15:00, 01:00 следующих суток → 23:00 того же дня. `date` — день смены (вчера в 01:00).
export async function buildEveningReport(scope: ReportScope, date: string): Promise<string[]> {
  const from = `${date} 15:00:00`;
  const to = `${date} 23:00:00`;
  const [allDemands, allReturns, traffic] = await Promise.all([
    fetchRetailDemandsForDate(date),
    fetchRetailSalesReturnsForDate(date),
    fetchTrafficUntilHour(date, 24, 17).catch(() => null),
  ]);
  const inWindow = (m: string | undefined) => (m ?? "") >= from && (m ?? "") < to;
  const agg = await aggregateSales(
    date,
    allDemands.filter((d) => inWindow(d.moment)),
    allReturns.filter((r) => inWindow(r.moment))
  );
  let receipts = 0;
  for (const [id, a] of agg.byRegister) {
    if (scope.cityCodes.includes(REGISTER_STORE[id] ?? "")) receipts += a.receipts;
  }
  const visitors = traffic ? scope.cityCodes.reduce((a, c) => a + (traffic.get(c)?.fact ?? 0), 0) : 0;
  const line = (label: string, value: string) => `${label.padEnd(18)}${value.padStart(14)}`;
  const title = `📊 <b>Вечерняя конверсия · ${escapeHtml(scope.title)}</b>
<i>за ${shortDate(date)}: трафик 17:00–00:00, чеки до 01:00</i>`;
  const body = pre(
    [
      line("Чеков 17:00–01:00", num(receipts)),
      line("Трафик 17:00–00:00", traffic ? dec2(visitors) : "нет данных"),
      line("Конверсия", traffic ? (visitors > 0 ? `${pct2((receipts / visitors) * 100)}` : "нет трафика") : "нет данных"),
    ].join("\n")
  );
  // По сотрудникам: чеки вечера к общему вечернему трафику города; нет чеков вечером — нет смены.
  const byPerson = new Map<string, { name: string; receipts: number }>();
  for (const [key, e] of agg.byEmployee) {
    if (!scope.cityCodes.includes(e.store)) continue;
    const id = key.slice(0, key.lastIndexOf("|"));
    const p = byPerson.get(id) ?? { name: e.name, receipts: 0 };
    p.receipts += e.receipts;
    byPerson.set(id, p);
  }
  const people = [...byPerson.entries()].filter(([, e]) => e.receipts > 0).sort((a, b) => b[1].receipts - a[1].receipts);
  const empLines = people.map(([id, e], i) => {
    const conv = traffic ? (visitors > 0 ? pct2((e.receipts / visitors) * 100) : "нет трафика") : "нет данных";
    return `${i + 1}. ${shortName(e.name)}\n   ${num(e.receipts)} чек` + `\n   конв. ${conv}`;
  });
  const employees = people.length === 0 ? "<i>вечером продаж не было</i>" : pre(empLines.join("\n\n"));
  return packSections([title, section("ВЕЧЕРНЯЯ КОНВЕРСИЯ", body), section("ПО СОТРУДНИКАМ", employees)]);
}
