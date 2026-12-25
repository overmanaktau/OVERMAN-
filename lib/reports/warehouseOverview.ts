// PDF «Склад — обзор» за неделю с разницей от предыдущей недели: тот же отчёт, что на странице «Склад → Обзор» (категории, поставщики, склады:
// остаток, продано, себестоимость, валовая прибыль, валовый %, оборачиваемость) и блоки «сравнение периодов». Каждый понедельник уходит закупщику
// отдельным файлом по каждому городу (app/api/telegram/coach/warehouse-overview-weekly). Расчёт — как на странице с настройками по умолчанию:
// склады города, на которых есть товар, без заморозки, без категорий «Бесплатный» и «Без категории».
import { trim2Ru } from "@/lib/numFormat";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { WAREHOUSES } from "@/lib/warehouses";
import { addDays, mondayOf, monthStartOf } from "@/lib/coach/metrics";
import { buildPdf, type PdfDoc, type PdfSection } from "@/lib/exportPdf";
import { loadPdfFonts } from "@/lib/reports/pdfFonts";
import { BUYER_CITY_TITLE, BUYER_STORES } from "@/lib/reports/buyerStores";
import { ruPeriod } from "@/lib/fileNames";
import { abcXyzSections, loadAbcXyz, type AbcData } from "@/lib/reports/abcXyz";
import { stockStartDay } from "@/lib/stockStart";

export const WAREHOUSE_CITY: Record<string, string> = { point_1: "Актау", point_3: "Актобе" };

const TOP_CATEGORIES: { key: string; label: string }[] = [
  { key: "Верхняя", label: "Верх" },
  { key: "Плечевая", label: "Плечевой" },
  { key: "Брюки", label: "Брюки" },
  { key: "Обувь", label: "Обувь" },
  { key: "Аксессуары", label: "Аксессуары" },
];
const EXCLUDED_CATEGORIES = ["Бесплатный", "Без категории"]; // выключены галочками на странице по умолчанию (названия на экране)

export type OverviewRow = {
  name: string;
  stockEnd: number; // остаток по факту на последний день периода (себестоимость)
  stockStart: number; // остаток на конец дня перед периодом (последний день предыдущей недели) — по нему считается оборачиваемость
  stockAvg: number; // средний остаток за период (в расчётах не участвует)
  revenue: number;
  cogs: number;
};
export type OverviewSet = { cat: OverviewRow[]; sup: OverviewRow[]; sto: OverviewRow[] };
export type WarehouseWeek = { from: string; to: string; stores: string[]; data: OverviewSet; abc?: AbcData }; // abc — только у недели, по которой считается АВС/XYZ

// Две последние полные недели (пн–вс): более ранняя (позапрошлая) и та, что только что закончилась (прошлая).
export function lastTwoWeeks(today: string, mondayOfFirst?: string): [{ from: string; to: string }, { from: string; to: string }] {
  const firstMonday = mondayOfFirst ?? addDays(mondayOf(today), -14);
  return [
    { from: firstMonday, to: addDays(firstMonday, 6) },
    { from: addDays(firstMonday, 7), to: addDays(firstMonday, 13) },
  ];
}

// Два последних полных месяца: позапрошлый (первым) и только что закончившийся прошлый.
export function lastTwoMonths(today: string): [{ from: string; to: string }, { from: string; to: string }] {
  const curTo = addDays(monthStartOf(today), -1);
  const curFrom = monthStartOf(curTo);
  const prevTo = addDays(curFrom, -1);
  return [
    { from: monthStartOf(prevTo), to: prevTo },
    { from: curFrom, to: curTo },
  ];
}

export type OverviewKind = "week" | "month" | "custom";
const WORDS: Record<OverviewKind, { cur: string; prev: string; prevDat: string; curAdj: string; noun: string }> = {
  week: { cur: "Прошлая неделя", prev: "позапрошлая неделя", prevDat: "позапрошлой неделе", curAdj: "прошлая", noun: "неделя" },
  month: { cur: "Прошлый месяц", prev: "позапрошлый месяц", prevDat: "позапрошлому месяцу", curAdj: "прошлый", noun: "месяц" },
  custom: { cur: "Период", prev: "предыдущий период", prevDat: "предыдущему периоду", curAdj: "выбранный", noun: "период" },
};

async function fetchAllRows<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const pageSize = 1000;
  const all: T[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await build(offset, offset + pageSize - 1);
    if (error) throw new Error(error.message);
    const rows = data ?? [];
    all.push(...rows);
    if (rows.length < pageSize) break;
  }
  return all;
}

export async function loadOverviewSet(stores: string[], from: string, to: string): Promise<OverviewSet> {
  const exclude = EXCLUDED_CATEGORIES.map((label) => TOP_CATEGORIES.find((c) => c.label === label)?.key ?? label);
  const args = { p_stores: stores, p_from: from, p_to: to };
  const argsEx = { ...args, p_exclude: exclude };
  type Cat = { category: string; cogs: number; stock_value: number; revenue: number; stock_value_end: number };
  type Sup = { supplier_name: string; revenue: number; cogs: number; stock_value: number; stock_value_end: number };
  type Sto = { store: string; revenue: number; cogs: number; stock_value: number; stock_value_end: number };
  const label = (key: string) => TOP_CATEGORIES.find((c) => c.key === key)?.label ?? key;
  const order = (key: string) => {
    const i = TOP_CATEGORIES.findIndex((c) => c.key === key);
    return i === -1 ? 99 : i;
  };
  const mk = (name: string, r: { stock_value_end: number; stock_value: number; revenue: number; cogs: number }, start: number): OverviewRow => ({
    name,
    stockEnd: Number(r.stock_value_end),
    stockStart: start,
    stockAvg: Number(r.stock_value),
    revenue: Number(r.revenue),
    cogs: Number(r.cogs),
  });
  // Остаток на начало периода = снимок последнего дня перед периодом (снимок дня — остаток на 23:59:59), продажи за него здесь не нужны.
  const d0 = stockStartDay(from);
  const day1 = { ...args, p_from: d0, p_to: d0 };
  const day1Ex = { ...argsEx, p_from: d0, p_to: d0 };
  const [cat, sup, sto, cat1, sup1, sto1] = await Promise.all([
    fetchAllRows<Cat>((a, b) => supabaseAdmin.rpc("stock_turnover_by_category", args).range(a, b)),
    fetchAllRows<Sup>((a, b) => supabaseAdmin.rpc("warehouse_overview_by_supplier", argsEx).range(a, b)),
    fetchAllRows<Sto>((a, b) => supabaseAdmin.rpc("warehouse_overview_by_store", argsEx).range(a, b)),
    fetchAllRows<Cat>((a, b) => supabaseAdmin.rpc("stock_turnover_by_category", day1).range(a, b)),
    fetchAllRows<Sup>((a, b) => supabaseAdmin.rpc("warehouse_overview_by_supplier", day1Ex).range(a, b)),
    fetchAllRows<Sto>((a, b) => supabaseAdmin.rpc("warehouse_overview_by_store", day1Ex).range(a, b)),
  ]);
  const start = (rows: { stock_value: number }[], key: (r: any) => string) => new Map(rows.map((r) => [key(r), Number(r.stock_value)]));
  const cat0 = start(cat1, (r) => r.category);
  const sup0 = start(sup1, (r) => r.supplier_name);
  const sto0 = start(sto1, (r) => r.store);
  return {
    cat: [...cat]
      .sort((x, y) => order(x.category) - order(y.category))
      .map((r) => mk(label(r.category), r, cat0.get(r.category) ?? 0))
      .filter((r) => !EXCLUDED_CATEGORIES.includes(r.name)),
    sup: sup.map((r) => mk(r.supplier_name, r, sup0.get(r.supplier_name) ?? 0)),
    sto: sto
      .filter((r) => Number(r.stock_value_end) !== 0 || Number(r.stock_value) !== 0 || Number(r.revenue) !== 0 || Number(r.cogs) !== 0)
      .map((r) => mk(WAREHOUSES.find((w) => w.code === r.store)?.label ?? (r.store === "frozen" ? "Заморозка" : r.store), r, sto0.get(r.store) ?? 0)),
  };
}

// Данные периода по городу (point_1, point_3) или по обоим городам (all): только два основных склада (BUYER_STORES).
export async function loadWarehouseWeek(city: string, from: string, to: string, withAbc = false): Promise<WarehouseWeek> {
  const stores = BUYER_STORES[city];
  if (!stores) throw new Error(`Неизвестный город: ${city}`);
  const [data, abc] = await Promise.all([loadOverviewSet(stores, from, to), withAbc ? loadAbcXyz(stores, from, to) : Promise.resolve(undefined)]);
  return { from, to, stores, data, abc };
}

type Metrics = { profit: number; margin: number | null; turnover: number | null };
// useStart — оборачиваемость по остатку на первый день периода (новый вид отчёта), иначе по среднему остатку за период.
const metrics = (r: { revenue: number; cogs: number; stockStart: number; stockAvg: number }, useStart = false): Metrics => {
  const base = useStart ? r.stockStart : r.stockAvg;
  const profit = r.revenue - r.cogs;
  return { profit, margin: r.revenue > 0 ? (profit / r.revenue) * 100 : null, turnover: base > 0 ? (r.cogs / base) * 100 : null };
};
const total = (rows: OverviewRow[]): OverviewRow =>
  rows.reduce((a, r) => ({ name: "Итого", stockEnd: a.stockEnd + r.stockEnd, stockStart: a.stockStart + r.stockStart, stockAvg: a.stockAvg + r.stockAvg, revenue: a.revenue + r.revenue, cogs: a.cogs + r.cogs }), { name: "Итого", stockEnd: 0, stockStart: 0, stockAvg: 0, revenue: 0, cogs: 0 });

// Порядок строк в таблицах: по оборачиваемости от большей к меньшей; без оборачиваемости («—») — в конце.
const byTurnover = (rows: OverviewRow[], useStart: boolean): OverviewRow[] => [...rows].sort((x, y) => (metrics(y, useStart).turnover ?? -Infinity) - (metrics(x, useStart).turnover ?? -Infinity) || y.stockEnd - x.stockEnd);

const sp = (s: string) => s.replace(/[  ]/g, " ");
const plain2 = (n: number) => sp(trim2Ru(n));
const money = (n: number) => `${plain2(n)} ₸`;
const pctText = (v: number | null) => (v === null ? "—" : `${sp(trim2Ru(v))}%`);
const lowMargin = (v: number | null) => v !== null && Math.round(v * 100) / 100 < 50; // валовый % ниже 50 — лёгкое красное выделение
const sign = (n: number) => (n > 0 ? "+" : n < 0 ? "−" : "");
const deltaPct = (cur: number | null, prev: number | null | undefined): number | null => (cur === null || prev === null || prev === undefined || prev === 0 ? null : ((cur - prev) / Math.abs(prev)) * 100);
const deltaText = (v: number | null): string => (v === null ? "—" : `${sign(v)}${sp(trim2Ru(Math.abs(v)))}%`);
const fmtRuDate = (iso: string) => iso.split("-").reverse().join(".");

export function warehouseFileName(city: string, week: { from: string; to: string }): string {
  return `Склад обзор ${city} ${ruPeriod(week.from, week.to)}.pdf`;
}

export async function buildWarehouseOverviewPdf(storeCode: string, prev: WarehouseWeek, cur: WarehouseWeek, kind: OverviewKind = "week", curTitle?: string, startStock = false): Promise<Uint8Array> {
  const mt = (r: { revenue: number; cogs: number; stockStart: number; stockAvg: number }) => metrics(r, startStock);
  const w = { ...WORDS[kind], ...(curTitle ? { cur: curTitle } : {}) };
  const city = BUYER_CITY_TITLE[storeCode] ?? storeCode;
  const storeLabels = cur.stores.map((c) => WAREHOUSES.find((w) => w.code === c)?.label ?? c);
  const dm = (iso: string) => fmtRuDate(iso).slice(0, 5); // ДД.ММ
  const rangeLabel = (w: { from: string; to: string }) => `${fmtRuDate(w.from)} — ${fmtRuDate(w.to)}`;

  const blocks: { title: string; nameHeader: string; rows: OverviewRow[]; prevRows: OverviewRow[] }[] = [
    { title: "По категориям", nameHeader: "Категория", rows: cur.data.cat, prevRows: prev.data.cat },
    { title: "По поставщикам", nameHeader: "Поставщик", rows: cur.data.sup, prevRows: prev.data.sup },
    ...(storeLabels.length > 1 ? [{ title: "По складам", nameHeader: "Склад", rows: cur.data.sto, prevRows: prev.data.sto }] : []),
  ];
  const sum = total(cur.data.cat.length > 0 ? cur.data.cat : cur.data.sto);
  const sumM = mt(sum);
  const prevSum = total(prev.data.cat.length > 0 ? prev.data.cat : prev.data.sto);
  const prevSumM = mt(prevSum);

  const metricCells = (r: OverviewRow): string[] => {
    const m = mt(r);
    return [...(startStock ? [money(r.stockStart)] : []), money(r.stockEnd), money(r.revenue), money(r.cogs), money(m.profit), pctText(m.margin), pctText(m.turnover)];
  };
  const tableRow = (r: OverviewRow): (string | number)[] => [r.name, ...metricCells(r)];

  // «Сравнение периодов»: у каждого показателя три колонки — предыдущая неделя, выбранная и разница (цифра и % двумя строками).
  const dateLabel = (from: string, to: string) => {
    const short = (iso: string) => fmtRuDate(iso).replace(/\.20(\d\d)$/, ".$1");
    return `${short(from)} –\n${short(to)}`;
  };
  const subs = [dateLabel(prev.from, prev.to), dateLabel(cur.from, cur.to), "Разница"];
  const groups = ["Остаток, ₸", "Продано, ₸", "Валовая прибыль, ₸", "Оборачиваемость, %"];
  const vals = (r: OverviewRow): (number | null)[] => [r.stockEnd, r.revenue, r.revenue - r.cogs, mt(r).turnover];
  const cells = (r: OverviewRow, pr: OverviewRow | null | undefined): string[] => {
    const now = vals(r);
    const old = pr ? vals(pr) : null;
    const out: string[] = [];
    now.forEach((c, i) => {
      const isPct = i === 3;
      const fmt = (n: number | null) => (n === null ? "—" : isPct ? pctText(n) : plain2(n));
      const o = old ? old[i] : null;
      let diff = "—";
      if (c !== null && o !== null) {
        const abs = c - o;
        const rounded = Math.round(abs * 100) / 100; // знак — по округлённому значению
        const absText = isPct ? `${sign(rounded)}${sp(trim2Ru(Math.abs(rounded)))} п.п.` : `${sign(rounded)}${plain2(Math.abs(rounded))}`;
        diff = `${absText}\n${deltaText(deltaPct(c, o))}`;
      }
      out.push(fmt(o), fmt(c), diff);
    });
    return out;
  };

  const mainSections: PdfSection[] = blocks.map((b) => {
    const sorted = byTurnover(b.rows, startStock);
    const body = [...sorted.map((r) => tableRow(r)), tableRow(total(b.rows))];
    return {
      title: b.title,
      headers: [b.nameHeader, ...(startStock ? [`Остаток: начало ${dm(cur.from)}`, `Остаток: конец ${dm(cur.to)}`] : ["Остаток"]), "Продано", "Себестоимость", "Валовая прибыль", "Валовый %", "Оборачиваемость"],
      rows: body,
      rowKinds: body.map((_, i) => (i === body.length - 1 ? ("total" as const) : ("normal" as const))),
      softRed: [...sorted, total(b.rows)].map((r) => [...(startStock ? [false] : []), false, false, false, false, false, lowMargin(mt(r).margin), false]),
      widths: startStock ? [2.0, 1.5, 1.5, 1.5, 1.5, 1.5, 1.15, 1.85] : [2.4, 1.6, 1.6, 1.6, 1.6, 0.9, 1.3],
    };
  });

  const compareSections: PdfSection[] = blocks.map((b) => {
    const pm = new Map(b.prevRows.map((r) => [r.name, r]));
    const sorted = byTurnover(b.rows, startStock);
    const names = new Set(b.rows.map((r) => r.name));
    // у блока категорий в итог прошлого периода входят те же категории
    const prevTotal = total(b.nameHeader === "Категория" ? b.prevRows.filter((r) => names.has(r.name)) : b.prevRows);
    const rows: (string | number)[][] = sorted.map((r) => [r.name, ...cells(r, pm.get(r.name))]);
    rows.push(["Итого", ...cells(total(b.rows), prevTotal)]);
    return {
      title: `${b.title} — сравнение периодов`,
      note: `Слева — ${w.prev} (${rangeLabel(prev)}), справа — ${w.curAdj} (${rangeLabel(cur)}). Разница — ${w.curAdj} минус ${w.prev}; у оборачиваемости — в процентных пунктах и в %.`,
      headers: [b.nameHeader, ...groups.flatMap((g) => subs.map((s) => `${g.split(",")[0]} · ${s.replace("\n", " ")}`))],
      headGroups: [{ label: b.nameHeader, span: 1 }, ...groups.map((g) => ({ label: g, span: 3, subs }))],
      rows,
      rowKinds: rows.map((_, i) => (i === rows.length - 1 ? ("total" as const) : ("normal" as const))),
      widths: [2.1, 1.45, 1.45, 1.5, 1.45, 1.45, 1.5, 1.45, 1.45, 1.5, 0.9, 0.9, 1.25],
      fontSize: 7.2,
      grid: true,
      align: ["left", ...Array.from({ length: 12 }, () => "center" as const)],
      signColors: true,
    };
  });

  const kpiNote = (c: number | null, p: number | null) => {
    const d = deltaPct(c, p);
    return d === null ? undefined : `${deltaText(d)} к ${w.prevDat}`;
  };
  const doc: PdfDoc = {
    fileName: `Склад обзор ${city} ${ruPeriod(cur.from, cur.to)}`,
    orientation: "landscape",
    title: `Склад — обзор · ${city}`,
    subtitle: `${w.cur} (${rangeLabel(cur)}) · склады: ${storeLabels.join(", ")}`,
    meta: [
      startStock ? `Остаток — на начало ${dm(cur.from)} (конец ${dm(stockStartDay(cur.from))}) и на конец ${dm(cur.to)}, как в МойСклад` : "Остаток — по факту на последний день периода, как в МойСклад",
      startStock ? `Оборачиваемость — себестоимость продаж ÷ остаток на начало ${dm(cur.from)}` : "Оборачиваемость — себестоимость продаж ÷ средний остаток за период",
      "Валовая прибыль — продано минус себестоимость продаж",
    ],
    kpis: [
      { label: "Остаток", value: money(sum.stockEnd), note: kpiNote(sum.stockEnd, prevSum.stockEnd) },
      { label: "Продано", value: money(sum.revenue), note: kpiNote(sum.revenue, prevSum.revenue) },
      { label: "Валовая прибыль", value: money(sumM.profit), note: kpiNote(sumM.profit, prevSumM.profit) },
      { label: "Оборачиваемость", value: pctText(sumM.turnover), note: kpiNote(sumM.turnover, prevSumM.turnover) },
    ],
    // каждый раздел — на своём листе (первый идёт под заголовком и карточками)
    sections: [...mainSections, ...compareSections, ...(cur.abc ? abcXyzSections(cur.abc) : [])].map((s, i) => ({ ...s, newPage: i > 0, keepRows: true })),
  };
  return new Uint8Array(buildPdf(doc, await loadPdfFonts()).output("arraybuffer"));
}
