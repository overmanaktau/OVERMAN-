import { NextResponse } from "next/server";
import { getErrorMessage } from "@/lib/errors";
import { yesterdayInAlmaty } from "@/lib/reports/sales";
import { BONUS_CITIES, type BonusStore } from "@/lib/bonus/dailyBonus";
import { prepareBonus, sendBonus, sendReturnDebts } from "@/lib/bonus/send";
import { todayInAlmaty } from "@/lib/coach/metrics";
import { askOnlineQuestions } from "@/lib/onlineCheck";

export const maxDuration = 300;

// Бонусы по городу за день (командный и за чеки): только с CRON_SECRET. ?store=point_1 (Актау) | point_3 (Актобе);
// ?date=YYYY-MM-DD — другой день (по умолчанию вчера); ?dry=1 — показать расчёт и текст, никому не отправлять; без dry — отправить администратору
// города и владельцу (каждому один раз за день). Пока за день есть расхождение, отвечает 409 — сообщение уйдёт само после исправления.
// ?returns=1 — учесть все возвраты по прошлым бонусам и прислать тем же получателям, у кого сколько удержать (&dry=1 — только текст).
export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || (request.headers.get("authorization") ?? "") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Нет доступа." }, { status: 403 });
  }
  const url = new URL(request.url);
  const date = url.searchParams.get("date") ?? yesterdayInAlmaty();
  const store = (url.searchParams.get("store") ?? "point_1") as BonusStore;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: "Неверная дата." }, { status: 400 });
  if (!(store in BONUS_CITIES)) return NextResponse.json({ error: "Укажите store=point_1 | point_3." }, { status: 400 });
  try {
    const dry = url.searchParams.get("dry") === "1";
    if (url.searchParams.get("returns") === "1") return NextResponse.json({ ok: true, ...(await sendReturnDebts(store, todayInAlmaty(), dry)) });
    if (dry) {
      const { day, text } = await prepareBonus(store, date, false);
      // вопросы «Это онлайн?» задаются только по Актау
      const extra = store === "point_1" ? { questions: (await askOnlineQuestions(date, true)).checks } : {};
      return NextResponse.json({ ok: true, dry: true, day, text, ...extra });
    }
    const result = await sendBonus(store, date);
    return NextResponse.json({ ok: !result.held, ...result }, { status: result.held ? 409 : 200 });
  } catch (e) {
    return NextResponse.json({ error: getErrorMessage(e) }, { status: 500 });
  }
}
