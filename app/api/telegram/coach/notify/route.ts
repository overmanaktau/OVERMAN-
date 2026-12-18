import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { requireAdmin } from "@/lib/requireAdmin";
import { getErrorMessage } from "@/lib/errors";
import { menuFor, telegramTransport } from "@/lib/coach/bot";
import { syncCoachNames } from "@/lib/coach/syncNames";
import { refOf, type CoachUser } from "@/lib/coach/handler";
import { buildDailyText, buildWeeklyText } from "@/lib/coach/notifyBuild";
import { PLAN_ASK_MARKUP, PLAN_ASK_TEXT } from "@/lib/coach/planview";
import { addDays, todayInAlmaty } from "@/lib/coach/metrics";
import { BONUS_CITIES, type BonusStore } from "@/lib/bonus/dailyBonus";
import { sendBonus } from "@/lib/bonus/send";
import { askOnlineQuestions } from "@/lib/onlineCheck";
import { sendOnlineSales } from "@/lib/onlineSend";

export const maxDuration = 300;

// Утренние сообщения продавцам (расписание pg_cron, 7:15 по Алматы):
//  · «итоги смены» — только тем, у кого ВЧЕРА были продажи (вышел на смену);
//    если смены не было, ничего не приходит;
//  · по понедельникам — всем подтверждённым недельный план и итоги прошлой
//    недели, независимо от того, выходил ли человек вчера.
// ?dry=1 — не отправлять, а вернуть тексты; ?date=YYYY-MM-DD — считать «как
// сегодня» другой день; ?user=<id> — только один продавец.
async function handle(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  const isCron = !!cronSecret && (request.headers.get("authorization") ?? "") === `Bearer ${cronSecret}`;
  if (!isCron) {
    const caller = await requireAdmin(request);
    if (!caller) return NextResponse.json({ error: "Нет доступа." }, { status: 403 });
  }

  const url = new URL(request.url);
  const dry = url.searchParams.get("dry") === "1";
  const dateParam = url.searchParams.get("date");
  const today = dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : todayInAlmaty();
  const yesterday = addDays(today, -1);
  const isMonday = new Date(`${today}T00:00:00Z`).getUTCDay() === 1;
  const onlyUser = url.searchParams.get("user");

  try {
    // Имена в сообщениях — как сейчас в МойСклад (сбой не мешает рассылке).
    await syncCoachNames().catch(() => null);
    let query = supabaseAdmin.from("coach_users").select("*").eq("status", "approved").eq("is_test", false).eq("is_admin", false).eq("is_buyer", false);
    if (onlyUser) query = query.eq("id", Number(onlyUser));
    const { data, error } = await query;
    if (error) throw error;

    const results: { user: string; kind: string; action: string; text?: string }[] = [];

    async function deliver(user: CoachUser, kind: "daily" | "weekly", refDate: string, text: string) {
      const label = `${user.employee_name}`;
      if (dry) {
        results.push({ user: label, kind, action: "dry", text });
        return;
      }
      const { data: already } = await supabaseAdmin
        .from("coach_messages_sent")
        .select("id")
        .eq("user_id", user.id)
        .eq("kind", kind)
        .eq("ref_date", refDate)
        .maybeSingle();
      if (already) {
        results.push({ user: label, kind, action: "уже отправлено" });
        return;
      }
      try {
        await telegramTransport.send(user.telegram_chat_id, text, menuFor(user));
        await supabaseAdmin.from("coach_messages_sent").insert({ user_id: user.id, kind, ref_date: refDate });
        // после итогов смены — вопрос, нужен ли план на сегодня (дальше человек выбирает личный или общий план)
        if (kind === "daily") await telegramTransport.send(user.telegram_chat_id, PLAN_ASK_TEXT, PLAN_ASK_MARKUP).catch(() => null);
        results.push({ user: label, kind, action: "отправлено" });
      } catch (e) {
        results.push({ user: label, kind, action: `ошибка: ${getErrorMessage(e)}` });
      }
    }

    for (const user of (data ?? []) as CoachUser[]) {
      const emp = refOf(user);
      try {
        const dailyText = await buildDailyText(emp, today);
        if (dailyText) await deliver(user, "daily", yesterday, dailyText);
        else results.push({ user: user.employee_name, kind: "daily", action: "не отправлено: вчера не было продаж" });
        if (isMonday) await deliver(user, "weekly", today, await buildWeeklyText(emp, today));
      } catch (e) {
        results.push({ user: user.employee_name, kind: "расчёт", action: `ошибка: ${getErrorMessage(e)}` });
      }
    }

    // бонусы за вчера по обоим городам (командный и за чеки) — администратору города и владельцу; каждому один раз в день
    if (!dry && !onlyUser) {
      for (const store of Object.keys(BONUS_CITIES) as BonusStore[]) {
        const bonus = await sendBonus(store, yesterday).catch((e) => ({ sent: false, to: [] as string[], reason: `ошибка: ${getErrorMessage(e)}`, held: undefined }));
        const action = bonus.sent ? "отправлено" : `не отправлено: ${bonus.held ?? bonus.reason ?? ""}`;
        results.push({ user: bonus.to.join(", ") || "получатели бонусов", kind: `бонусы ${BONUS_CITIES[store].title}`, action });
      }
      // и вопросы «Это онлайн?» по чекам, где комментарий похож на онлайн, но не уверенно
      const asked = await askOnlineQuestions(yesterday).catch((e) => ({ asked: 0, checks: [], reason: `ошибка: ${getErrorMessage(e)}` }));
      if (asked.asked > 0 || asked.reason) results.push({ user: "Картбаев Нуржан", kind: "вопросы про онлайн", action: asked.reason ?? `задано: ${asked.asked}` });
      // отдельное сообщение «Онлайн-продажи за день» по каждому городу (если они были)
      for (const store of Object.keys(BONUS_CITIES) as BonusStore[]) {
        const online = await sendOnlineSales(store, yesterday).catch((e) => ({ sent: false, to: [] as string[], reason: `ошибка: ${getErrorMessage(e)}` }));
        if (online.sent || (online.reason && !online.reason.startsWith("онлайн-продаж не"))) results.push({ user: online.to.join(", ") || "получатели", kind: `онлайн-продажи ${BONUS_CITIES[store].title}`, action: online.sent ? "отправлено" : `не отправлено: ${online.reason}` });
      }
    }

    return NextResponse.json({ ok: true, dry, today, isMonday, users: (data ?? []).length, results });
  } catch (e) {
    return NextResponse.json({ error: getErrorMessage(e) }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
