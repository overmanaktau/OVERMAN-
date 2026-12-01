// Продавцы города за выбранный месяц для руководителей (страница /seller): оборот, личный план, выполнение, ставка и «бонус сейчас»,
// прогноз, сегодня, неделя, чеки. Прошлые дни — из таблицы продаж по сотрудникам (ночное обновление), сегодняшний день текущего месяца — прямо из МойСклад.
// В списке все продавцы, даже без продаж: с продажами, с планом на месяц и (в идущем месяце) все действующие продавцы города.
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { fetchRetailDemandsForDate, fetchRetailSalesReturnsForDate } from "@/lib/moysklad";
import { aggregateSales } from "@/lib/salesAggregate";
import { addDays, daysInMonthOf, mondayOf, monthEndOf, monthStartOf, todayInAlmaty } from "@/lib/coach/metrics";
import { bonusRate } from "@/lib/sellers/rate";
import { citySellers as activeSellers } from "@/lib/coach/certificates";

export type SellerRow = {
  id: string;
  name: string;
  turnover: number;
  plan: number | null;
  fulfillment: number | null; // %
  rate: number | null; // %
  bonus: number | null; // ₸, оборот × ставка
  forecastPct: number | null; // % к плану при текущем темпе
  today: number;
  week: number;
  receipts: number;
  avgCheck: number | null; // средний чек: оборот / чеки за месяц
  depth: number | null; // глубина чека: товаров в чеке в среднем за месяц
};

export type CitySellers = {
  store: string;
  date: string; // сегодня (Алматы), а для прошлого месяца — его последний день
  current: boolean; // идущий месяц: есть «сегодня», «неделя» и прогноз
  day: number; // какой день месяца
  daysInMonth: number;
  team: { turnover: number; plan: number; fulfillment: number | null; forecast: number; forecastPct: number | null; today: number; week: number; receipts: number; avgCheck: number | null; depth: number | null };
  rows: SellerRow[];
  updatedAt: string; // ISO
};

type Acc = { name: string; turnover: number; week: number; today: number; receipts: number; items: number };

// Месяцы, за которые есть продажи (ГГГГ-ММ), от текущего к самому раннему.
export async function sellerMonths(): Promise<string[]> {
  const { data, error } = await supabaseAdmin.from("moysklad_employee_sales_daily").select("sale_date").order("sale_date").limit(1);
  if (error) throw error;
  const current = monthStartOf(todayInAlmaty());
  const first = monthStartOf((data?.[0]?.sale_date as string | undefined) ?? current);
  const months: string[] = [];
  for (let m = current; m >= first; m = monthStartOf(addDays(m, -1))) months.push(m.slice(0, 7));
  return months;
}

// month — ГГГГ-ММ; без него — идущий месяц.
export async function citySellers(store: string, month?: string): Promise<CitySellers> {
  const today = todayInAlmaty();
  const current = !month || month === today.slice(0, 7);
  const date = current ? today : monthEndOf(`${month}-01`);
  const monthStart = monthStartOf(date);
  const lastLoaded = current ? addDays(today, -1) : date; // по какой день брать продажи из таблицы
  const weekStart = mondayOf(today);
  const daysInMonth = daysInMonthOf(date);
  const day = Number(date.slice(8, 10));

  const people = new Map<string, Acc>();
  const get = (id: string, name: string) => {
    const p = people.get(id) ?? { name, turnover: 0, week: 0, today: 0, receipts: 0, items: 0 };
    if (name) p.name = name;
    people.set(id, p);
    return p;
  };

  // прошедшие дни месяца (сегодняшнего в таблице нет)
  if (lastLoaded >= monthStart) {
    const { data, error } = await supabaseAdmin
      .from("moysklad_employee_sales_daily")
      .select("employee_ms_id, employee_name, sale_date, revenue, receipts_count, items_count")
      .eq("store", store)
      .gte("sale_date", monthStart)
      .lte("sale_date", lastLoaded);
    if (error) throw error;
    for (const r of (data ?? []) as { employee_ms_id: string; employee_name: string; sale_date: string; revenue: number; receipts_count: number; items_count: number }[]) {
      const p = get(r.employee_ms_id, r.employee_name);
      const rev = Number(r.revenue) || 0;
      p.turnover += rev;
      p.receipts += Number(r.receipts_count) || 0;
      p.items += Number(r.items_count) || 0;
      if (current && r.sale_date >= weekStart) p.week += rev;
    }
  }

  // сегодня — из МойСклад: чеки минус возвраты за сегодня, как в отчётах
  if (current) {
    const [demands, returns] = await Promise.all([fetchRetailDemandsForDate(today), fetchRetailSalesReturnsForDate(today)]);
    const agg = await aggregateSales(today, demands, returns);
    for (const [key, a] of agg.byEmployee) {
      if (a.store !== store) continue;
      const p = get(key.slice(0, key.lastIndexOf("|")), a.name);
      p.turnover += a.revenue;
      p.today += a.revenue;
      p.week += a.revenue;
      p.receipts += a.receipts;
      p.items += a.items;
    }
  }

  // личные планы месяца
  const { data: planRows, error: planErr } = await supabaseAdmin.from("sales_plan_monthly").select("employee_ms_id, employee_name, sales_plan").eq("store", store).eq("plan_month", monthStart);
  if (planErr) throw planErr;
  const plans = new Map<string, number | null>();
  for (const r of (planRows ?? []) as { employee_ms_id: string; employee_name: string; sales_plan: number | null }[]) {
    plans.set(r.employee_ms_id, r.sales_plan === null ? null : Number(r.sales_plan));
    if (!people.has(r.employee_ms_id)) get(r.employee_ms_id, r.employee_name);
  }

  // в идущем месяце — все действующие продавцы города, даже если ни продаж, ни плана ещё нет
  if (current) for (const s of await activeSellers(store)) if (!people.has(s.id)) get(s.id, s.name);

  const forecastOf = (turnover: number) => (turnover * daysInMonth) / day;
  const rows: SellerRow[] = [];
  for (const [id, p] of people) {
    const plan = plans.get(id) ?? null;
    const fulfillment = plan && plan > 0 ? (p.turnover / plan) * 100 : null;
    const rate = fulfillment === null ? null : bonusRate(fulfillment);
    rows.push({
      id,
      name: p.name,
      turnover: p.turnover,
      plan,
      fulfillment,
      rate,
      bonus: rate === null ? null : (p.turnover * rate) / 100,
      forecastPct: plan && plan > 0 ? (forecastOf(p.turnover) / plan) * 100 : null,
      today: p.today,
      week: p.week,
      receipts: p.receipts,
      avgCheck: p.receipts > 0 ? p.turnover / p.receipts : null,
      depth: p.receipts > 0 ? p.items / p.receipts : null,
    });
  }
  rows.sort((a, b) => b.turnover - a.turnover || a.name.localeCompare(b.name, "ru"));

  // план команды — сумма личных планов всех продавцов города
  const teamPlan = [...plans.values()].reduce<number>((a, v) => a + (v ?? 0), 0);
  const turnover = rows.reduce((a, r) => a + r.turnover, 0);
  const receipts = rows.reduce((a, r) => a + r.receipts, 0);
  const items = [...people.values()].reduce((a, p) => a + p.items, 0);
  return {
    store,
    date,
    current,
    day,
    daysInMonth,
    team: {
      turnover,
      plan: teamPlan,
      fulfillment: teamPlan > 0 ? (turnover / teamPlan) * 100 : null,
      forecast: forecastOf(turnover),
      forecastPct: teamPlan > 0 ? (forecastOf(turnover) / teamPlan) * 100 : null,
      today: rows.reduce((a, r) => a + r.today, 0),
      week: rows.reduce((a, r) => a + r.week, 0),
      receipts,
      avgCheck: receipts > 0 ? turnover / receipts : null,
      depth: receipts > 0 ? items / receipts : null,
    },
    rows,
    updatedAt: new Date().toISOString(),
  };
}
