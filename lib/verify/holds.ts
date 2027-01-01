// Удержание отчётов: если расхождение исправить не удалось, неправильный отчёт в группы
// не уходит, пока его не исправят (миграция 071). Удержание — по городу и по дню: отчёт
// города ждёт, если в его период входит день с неисправленным расхождением этого города
// (или общим, store = 'all', — например, не отработала синхронизация).
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getErrorMessage } from "@/lib/errors";

export type ReportKind = "day" | "week" | "month";
// Эти два ждут не сверку, а счётчик посетителей: пока он не передал данные до конца их периода, отчёт не уходит.
export type TrafficReportKind = "intraday" | "evening";

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Какие дни попадают в отчёт: дневной — этот день, недельный — 7 дней, заканчивая датой,
// месячный — с 1-го числа месяца этой даты по неё.
export function reportRange(kind: ReportKind, date: string): { from: string; to: string } {
  if (kind === "day") return { from: date, to: date };
  if (kind === "week") return { from: addDays(date, -6), to: date };
  return { from: `${date.slice(0, 8)}01`, to: date };
}

export function reportKindOf(period: string | null): ReportKind {
  return period === "week" ? "week" : period === "month" ? "month" : "day";
}

// Неисправленное расхождение, из-за которого отчёт города ждёт (первое найденное), либо null.
// ignoreTraffic — для отчётов, где трафика нет (PDF склада): удержание только из-за трафика их не касается.
export async function activeHoldFor(cityCodes: string[], range: { from: string; to: string }, o: { ignoreTraffic?: boolean } = {}) {
  let query = supabaseAdmin
    .from("report_holds")
    .select("check_date, store, reason")
    .eq("status", "held")
    .gte("check_date", range.from)
    .lte("check_date", range.to)
    .in("store", [...cityCodes, "all"]);
  if (o.ignoreTraffic) query = query.eq("traffic_only", false);
  const { data, error } = await query.order("check_date").limit(1);
  if (error) throw error;
  return (data?.[0] as { check_date: string; store: string; reason: string | null } | undefined) ?? null;
}

export async function setHold(date: string, store: string, reason: string, trafficOnly: boolean) {
  const { error } = await supabaseAdmin
    .from("report_holds")
    .upsert({ check_date: date, store, status: "held", reason, traffic_only: trafficOnly, created_at: new Date().toISOString(), released_at: null, released_by: null }, { onConflict: "check_date,store" });
  if (error) throw error;
}

// Снимает удержание за день: со всех городов или только с тех, что не в списке `keep`.
export async function releaseHolds(date: string, by: string, keep: string[] = []) {
  let query = supabaseAdmin
    .from("report_holds")
    .update({ status: "released", released_at: new Date().toISOString(), released_by: by })
    .eq("check_date", date)
    .eq("status", "held");
  if (keep.length > 0) query = query.not("store", "in", `(${keep.join(",")})`);
  const { error } = await query;
  if (error) throw error;
}

export async function heldDates(): Promise<string[]> {
  const { data, error } = await supabaseAdmin.from("report_holds").select("check_date").eq("status", "held");
  if (error) throw error;
  return [...new Set((data ?? []).map((r) => r.check_date as string))].sort();
}

// Запоминает, что отчёт не ушёл. true — запись новая (владельцу об этом ещё не говорили).
export async function recordHeldReport(kind: ReportKind | TrafficReportKind, date: string, store: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("held_reports")
    .upsert({ kind, report_date: date, store }, { onConflict: "kind,report_date,store", ignoreDuplicates: true })
    .select("id");
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

// Занять задержанный отчёт перед отправкой: два одновременных запуска сверки не должны отправить его дважды. Если отправка оборвалась
// (отметки об отправке нет), через 10 минут его можно занять снова.
async function claim(table: "held_reports" | "held_pdfs", id: number): Promise<boolean> {
  const stale = new Date(Date.now() - 10 * 60_000).toISOString();
  const { data, error } = await supabaseAdmin.from(table).update({ claimed_at: new Date().toISOString() }).eq("id", id).is("sent_at", null).or(`claimed_at.is.null,claimed_at.lt.${stale}`).select("id");
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}
const unclaim = (table: "held_reports" | "held_pdfs", id: number) => supabaseAdmin.from(table).update({ claimed_at: null }).eq("id", id);

// PDF-отчёт (не в группы, а лично) не ушёл из-за расхождения: запоминаем, как отправить его после исправления. true — запись новая.
export async function recordHeldPdf(p: { path: string; title: string; store: string; from: string; to: string }): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("held_pdfs")
    .upsert({ path: p.path, title: p.title, store: p.store, range_from: p.from, range_to: p.to }, { onConflict: "path", ignoreDuplicates: true })
    .select("id");
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

// Задержанные PDF, которые больше не заблокированы: вызываем их отправку заново. Отмечаем отправленным только после успешного ответа.
async function sendReleasedPdfs(origin: string, secret: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin.from("held_pdfs").select("id, path, title, store, range_from, range_to").is("sent_at", null).order("created_at");
  if (error) throw error;
  const sent: string[] = [];
  for (const r of (data ?? []) as { id: number; path: string; title: string; store: string; range_from: string; range_to: string }[]) {
    const ignoreTraffic = r.path.startsWith("/api/telegram/coach/warehouse-overview-weekly"); // в PDF склада трафика нет
    if (await activeHoldFor([r.store], { from: r.range_from, to: r.range_to }, { ignoreTraffic })) continue; // всё ещё ждёт исправления
    if (!(await claim("held_pdfs", r.id))) continue; // его уже отправляет другой запуск
    try {
      const res = await fetch(`${origin}${r.path}`, { headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(180_000) });
      const body = (await res.json().catch(() => ({}))) as { problems?: string[]; error?: string; asked?: boolean; result?: { asked?: boolean } };
      if (!res.ok || (body.problems?.length ?? 0) > 0) {
        sent.push(`${r.title}: не отправился (${body.problems?.join("; ") ?? body.error ?? `ошибка ${res.status}`})`);
        await unclaim("held_pdfs", r.id);
        continue;
      }
      await supabaseAdmin.from("held_pdfs").update({ sent_at: new Date().toISOString() }).eq("id", r.id);
      sent.push(`${r.title}: ${body.asked || body.result?.asked ? "спросил, отправить ли" : "отправлен"}`);
    } catch (e) {
      sent.push(`${r.title}: не отправился (${getErrorMessage(e)})`);
      await unclaim("held_pdfs", r.id);
    }
  }
  return sent;
}

// Отправляет отчёты, которые ждали и больше не заблокированы (в группы и личные PDF). Возвращает, что ушло.
export async function sendReleasedReports(origin: string, secret: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from("held_reports")
    .select("id, kind, report_date, store")
    .in("kind", ["day", "week", "month"])
    .is("sent_at", null)
    .order("report_date");
  if (error) throw error;
  const sent: string[] = [];
  const label: Record<ReportKind, string> = { day: "дневной", week: "недельный", month: "месячный" };
  for (const r of (data ?? []) as { id: number; kind: ReportKind; report_date: string; store: string }[]) {
    const hold = await activeHoldFor([r.store], reportRange(r.kind, r.report_date));
    if (hold) continue; // всё ещё ждёт другого исправления
    if (!(await claim("held_reports", r.id))) continue; // его уже отправляет другой запуск
    const period = r.kind === "day" ? "" : `&period=${r.kind}`;
    try {
      const res = await fetch(`${origin}/api/telegram/report?date=${r.report_date}${period}&scope=${r.store}&force=1`, {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        sent.push(`${label[r.kind]} за ${r.report_date} (${r.store}): не отправился (ошибка ${res.status})`);
        await unclaim("held_reports", r.id);
        continue;
      }
      await supabaseAdmin.from("held_reports").update({ sent_at: new Date().toISOString() }).eq("id", r.id);
      sent.push(`${label[r.kind]} за ${r.report_date} (${r.store}): отправлен`);
    } catch (e) {
      sent.push(`${label[r.kind]} за ${r.report_date} (${r.store}): не отправился (${getErrorMessage(e)})`);
      await unclaim("held_reports", r.id);
    }
  }
  return [...sent, ...(await sendReleasedPdfs(origin, secret))];
}

// Отчёты за этот день, которые ждут счётчик.
export async function waitingTrafficReports(kind: TrafficReportKind, date: string): Promise<{ id: number; store: string }[]> {
  const { data, error } = await supabaseAdmin.from("held_reports").select("id, store").eq("kind", kind).eq("report_date", date).is("sent_at", null);
  if (error) throw error;
  return (data ?? []) as { id: number; store: string }[];
}

export async function markReportSent(id: number) {
  const { error } = await supabaseAdmin.from("held_reports").update({ sent_at: new Date().toISOString() }).eq("id", id);
  if (error) throw error;
}

// Повторяет отправку всех ждущих счётчик. Дошли ли данные, проверяет сам адрес отчёта: он же отмечает отправленное и пишет владельцу.
export async function sendTrafficWaitingReports(origin: string, secret: string) {
  const { data, error } = await supabaseAdmin
    .from("held_reports")
    .select("id, kind, report_date, store")
    .in("kind", ["intraday", "evening"])
    .is("sent_at", null)
    .order("report_date");
  if (error) throw error;
  for (const r of (data ?? []) as { id: number; kind: TrafficReportKind; report_date: string; store: string }[]) {
    if (!(await claim("held_reports", r.id))) continue; // его уже отправляет другой запуск
    const kind = r.kind === "evening" ? "evening=1" : "intraday=1&until=17";
    try {
      await fetch(`${origin}/api/telegram/report?${kind}&date=${r.report_date}&scope=${r.store}&check=1`, {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(120_000),
      });
    } finally {
      await unclaim("held_reports", r.id);
    }
  }
}
