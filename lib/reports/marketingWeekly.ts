// Отчёт «Статистика маркетинга» владельцу (бот СММ, только роль «администратор»): тот же PDF, что даёт кнопка на странице
// «Маркетинг → Статистика» (lib/marketingStats.ts), отдельно по каждому городу. По расписанию — по понедельникам за прошлую неделю против позапрошлой
// и 1-го числа за прошлый месяц против позапрошлого; по запросу — за любой период.
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { buildPdf } from "@/lib/exportPdf";
import { buildMarketingStatsDoc, type TrafficRow } from "@/lib/marketingStats";
import { CITIES, type CityKey } from "@/lib/smm/config";
import { genderReach } from "@/lib/smm/meta";
import { almatyToday, lastWeek, loadFonts } from "@/lib/smm/targetReport";
import { sendSmmDocument, telegramTransport, type ReplyMarkup } from "@/lib/smm/telegram";
import { approvedUsers, markSent, wasSent, type SmmUser } from "@/lib/smm/users";
import { escapeHtml } from "@/lib/telegram";
import { activeHoldFor, recordHeldPdf } from "@/lib/verify/holds";
import { notifyOwner } from "@/lib/verify/notifyOwner";

const STORE: Record<CityKey, string> = { aktau: "point_1", aktobe: "point_3" };

const ruDate = (s: string) => s.split("-").reverse().join(".");
const toLocal = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(y, m - 1, d); // как на странице: даты периода — «местные»
};
const addDays = (d: Date, n: number) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};
const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

async function loadPeriod(store: string, registerIds: string[], from: string, to: string) {
  const [traffic, sales, expenses] = await Promise.all([
    supabaseAdmin.from("traffic_entries").select("entry_date, traffic_plan, traffic_fact, instagram, tiktok, instagram_public, flyer, two_gis").eq("store", store).gte("entry_date", from).lte("entry_date", to),
    registerIds.length > 0
      ? supabaseAdmin.from("moysklad_sales_daily").select("sale_date, revenue, receipts_count").in("register_id", registerIds).gte("sale_date", from).lte("sale_date", to)
      : Promise.resolve({ data: [], error: null }),
    supabaseAdmin.from("extra_expenses").select("amount").gte("expense_date", from).lte("expense_date", to),
  ]);
  if (traffic.error) throw traffic.error;
  if (sales.error) throw sales.error;
  if (expenses.error) throw expenses.error;
  const salesByDate = new Map<string, { revenue: number; receipts: number }>();
  for (const r of (sales.data ?? []) as { sale_date: string; revenue: number; receipts_count: number }[]) {
    const p = salesByDate.get(r.sale_date) ?? { revenue: 0, receipts: 0 };
    salesByDate.set(r.sale_date, { revenue: p.revenue + r.revenue, receipts: p.receipts + r.receipts_count });
  }
  const totals = [...salesByDate.values()].reduce((a, v) => ({ revenue: a.revenue + v.revenue, receipts: a.receipts + v.receipts }), { revenue: 0, receipts: 0 });
  return {
    rows: (traffic.data ?? []) as TrafficRow[],
    salesByDate,
    salesTotals: totals,
    expensesTotal: ((expenses.data ?? []) as { amount: number | null }[]).reduce((a, e) => a + (e.amount ?? 0), 0),
  };
}

export type MarketingReport = { title: string; fileName: string; bytes: Uint8Array };

// период — календарный месяц целиком
function isFullMonth(from: string, to: string): boolean {
  const start = toLocal(from);
  return start.getDate() === 1 && fmt(new Date(start.getFullYear(), start.getMonth() + 1, 0)) === to;
}

// прошлый календарный месяц относительно даты
function lastMonth(today: string): { from: string; to: string } {
  const to = fmt(addDays(toLocal(`${today.slice(0, 7)}-01`), -1));
  return { from: `${to.slice(0, 7)}-01`, to };
}

// С чем сравниваем: для целого месяца — предыдущий месяц целиком (как «Прошлый месяц» на странице), иначе период такой же длины прямо перед этим.
function previousPeriod(from: string, to: string): { prevStart: Date; prevEnd: Date } {
  const start = toLocal(from);
  const prevEnd = addDays(start, -1);
  if (isFullMonth(from, to)) return { prevStart: new Date(prevEnd.getFullYear(), prevEnd.getMonth(), 1), prevEnd };
  const days = Math.round((toLocal(to).getTime() - start.getTime()) / 86400000) + 1;
  return { prevStart: addDays(prevEnd, -(days - 1)), prevEnd };
}

// PDF «Статистика маркетинга» по городу за период
export async function buildMarketingReport(city: CityKey, from: string, to: string): Promise<MarketingReport> {
  const store = STORE[city];
  const { data: regs, error } = await supabaseAdmin.from("moysklad_registers").select("id, store").eq("store", store);
  if (error) throw error;
  const registerIds = (regs ?? []).map((r) => r.id as string);
  const start = toLocal(from);
  const end = toLocal(to);
  const { prevStart, prevEnd } = previousPeriod(from, to);
  const [cur, prev] = await Promise.all([loadPeriod(store, registerIds, from, to), loadPeriod(store, registerIds, fmt(prevStart), fmt(prevEnd))]);
  // охват рекламы по полу из Meta; если Meta не ответила — отчёт уходит без этой строки
  const [gCur, gPrev] = await Promise.all([genderReach(city, { from, to }).catch(() => null), genderReach(city, { from: fmt(prevStart), to: fmt(prevEnd) }).catch(() => null)]);
  const doc = buildMarketingStatsDoc({
    range: { start, end, prevStart, prevEnd, hasPrev: true },
    current: cur.rows,
    previous: prev.rows,
    salesByDate: cur.salesByDate,
    salesTotals: cur.salesTotals,
    prevSalesTotals: prev.salesTotals,
    expensesTotal: cur.expensesTotal,
    prevExpensesTotal: prev.expensesTotal,
    titleSuffix: CITIES[city].title,
    gender: { cur: gCur?.city ?? null, prev: gPrev?.city ?? null },
  });
  const pdf = buildPdf(doc, await loadFonts());
  return { title: doc.title, fileName: `${doc.fileName}.pdf`, bytes: new Uint8Array(pdf.output("arraybuffer")) };
}

// Вопрос перед отправкой: PDF уходит только после ✅ (владелец, 07.12.2026).
export function marketingQuestion(city: CityKey, period: { from: string; to: string }): { text: string; markup: ReplyMarkup } {
  return {
    text: `Отправить статистику ${CITIES[city].title}${isFullMonth(period.from, period.to) ? " за месяц" : ""}?`,
    markup: { inline_keyboard: [[{ text: "✅", callback_data: `mk|y|${city}|${period.from}|${period.to}` }, { text: "❌", callback_data: "mk|n" }]] },
  };
}

// Только владельцу (роль «администратор» в боте СММ); без from/to — за прошлую неделю, а с previousMonth — за прошлый месяц.
// По расписанию приходит вопрос «Отправить…?»; approvedBy — нажавший ✅, ему уходит сам PDF; force — отправить PDF сразу, без вопроса.
// Повторный запуск за тот же период ничего не делает, пока не указан force.
export async function sendMarketingReport(opts: { city: CityKey; from?: string; to?: string; previousMonth?: boolean; force?: boolean; dry?: boolean; approvedBy?: SmmUser }) {
  const period = opts.from && opts.to ? { from: opts.from, to: opts.to } : opts.previousMonth ? lastMonth(almatyToday()) : lastWeek(almatyToday());
  const month = isFullMonth(period.from, period.to);
  const admins = (await approvedUsers()).filter((u) => u.role === "admin");
  const kind = `marketing_${month ? "month" : "week"}_${opts.city}`;
  const pending = [];
  if (opts.approvedBy) pending.push(opts.approvedBy);
  else for (const u of admins) if (opts.force || !(await wasSent(u.id, kind, period.from))) pending.push(u);
  if (pending.length === 0) return { period, city: opts.city, skipped: "уже отправлено или нет получателя" };
  // как и остальные отчёты: пока расхождение не исправлено (например, не загружен трафик), не отправляем — уйдёт сам после исправления
  if (!opts.force && !opts.dry) {
    const store = STORE[opts.city];
    const range = { from: fmt(previousPeriod(period.from, period.to).prevStart), to: period.to };
    const hold = await activeHoldFor([store], range);
    if (hold) {
      if (opts.approvedBy) return { period, city: opts.city, held: `расхождение за ${hold.check_date}` };
      const isNew = await recordHeldPdf({
        path: `/api/telegram/smm/cron?job=marketing&city=${opts.city}&from=${period.from}&until=${period.to}`,
        title: `«Статистика маркетинга» ${CITIES[opts.city].title} → вам`,
        store,
        ...range,
      });
      if (isNew) await notifyOwner(`⏸ <b>«Статистика маркетинга» (${CITIES[opts.city].title}) задержана</b>\nНе исправлено расхождение за ${ruDate(hold.check_date)}. Как только его исправят, спрошу, отправить ли.`);
      return { period, city: opts.city, held: `расхождение за ${hold.check_date}` };
    }
  }
  if (!opts.force && !opts.dry && !opts.approvedBy) {
    const q = marketingQuestion(opts.city, period);
    for (const u of pending) {
      await telegramTransport.send(u.telegram_chat_id, q.text, q.markup);
      await markSent(u.id, kind, period.from);
    }
    return { period, city: opts.city, asked: true };
  }
  const report = await buildMarketingReport(opts.city, period.from, period.to);
  if (opts.dry) return { period, city: opts.city, file: report.fileName, kb: Math.round(report.bytes.length / 1024) };
  for (const u of pending) {
    await sendSmmDocument(u.telegram_chat_id, report.fileName, report.bytes, `📊 <b>${escapeHtml(report.title)}</b>\n${ruDate(period.from)} — ${ruDate(period.to)}, против ${month ? "предыдущего месяца" : "предыдущей недели"}`, { kind: "marketing", key: `marketing:${opts.city}:${month ? "month:" : ""}${period.from}`, store: STORE[opts.city], ...period });
    await markSent(u.id, kind, period.from);
  }
  return { period, city: opts.city, file: report.fileName, kb: Math.round(report.bytes.length / 1024) };
}
