import { NextResponse } from "next/server";
import { getErrorMessage } from "@/lib/errors";
import { sendDiscountAlerts } from "@/lib/discountAlert";

export const maxDuration = 60;

// Продажи Актау со скидкой 20% и больше — владельцу лично (только с CRON_SECRET). Запускается по расписанию каждые 10 минут.
// ?dry=1 — показать тексты и число фото, ничего не отправлять и не отмечать; ?date=YYYY-MM-DD — проверить другой день.
async function handle(request: Request) {
  const cron = process.env.CRON_SECRET;
  if (!cron || (request.headers.get("authorization") ?? "") !== `Bearer ${cron}`) return NextResponse.json({ error: "Нет доступа." }, { status: 403 });
  const url = new URL(request.url);
  const date = url.searchParams.get("date") ?? undefined;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: "Неверная дата." }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, ...(await sendDiscountAlerts({ dry: url.searchParams.get("dry") === "1", date })) });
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
