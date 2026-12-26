import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { requireAdmin } from "@/lib/requireAdmin";
import { getErrorMessage } from "@/lib/errors";
import { watchTarget } from "@/lib/smm/adsWatch";
import { runMorning } from "@/lib/smm/digest";
import { sendWeeklyTargetReports } from "@/lib/smm/targetReport";
import { sendMarketingReport } from "@/lib/reports/marketingWeekly";
import { CITY_KEYS, type CityKey } from "@/lib/smm/config";
import { purgeOldCovers, syncStories } from "@/lib/smm/stories";
import { telegramTransport, type ReplyMarkup, type Transport } from "@/lib/smm/telegram";
import { approvedUsers, type SmmUser } from "@/lib/smm/users";
import { followersSummary } from "@/lib/smm/followers";

export const maxDuration = 300;

// Расписание бота СММ (pg_cron): ?job=ads — слежение за таргетом (каждые 10 минут), ?job=stories — сбор историй (каждый час),
// ?job=stories-clean — раз в месяц (1-го числа) удаляет обложки историй старше 60 дней (&dry=1 — только посчитать),
// ?job=morning — утренняя рассылка (7:10 по Алматы; повтор в 7:40 досылает недоставленное),
// ?job=followers — сводка «новые подписчики Instagram за неделю» по городам, только владельцу (по запросу, расписания нет),
// ?job=marketing&city=aktau|aktobe — PDF «Статистика маркетинга» за прошлую неделю, тоже только владельцу (параметры как у targets; &period=month — за прошлый месяц, 1-го числа),
// ?job=targets&city=aktau|aktobe — недельный отчёт по таргету за прошлую неделю, только владельцу (понедельник утром; &from=&until= — другой период, &dry=1 — только посчитать, &force=1 — отправить ещё раз).
// ?job=remind&text=… — напоминание владельцу в заданный день (разовые задания pg_cron, которые после отправки снимают себя сами).
// Для проверок: ?mock=1 — ничего не отправлять, а вернуть тексты; ?to=<id Telegram> — только этому сотруднику; ?force=1 — игнорировать журнал отправок.
async function handle(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  const isCron = !!cronSecret && (request.headers.get("authorization") ?? "") === `Bearer ${cronSecret}`;
  if (!isCron && !(await requireAdmin(request))) return NextResponse.json({ error: "Нет доступа." }, { status: 403 });
  const params = new URL(request.url).searchParams;
  const job = params.get("job");
  const mock = params.get("mock") === "1";
  const force = params.get("force") === "1";
  const to = params.get("to");

  const sent: { chat: number; kind: string; text: string; markup?: ReplyMarkup }[] = [];
  const transport: Transport = mock
    ? {
        async send(chat, html, markup) {
          sent.push({ chat, kind: "text", text: html, markup });
          return 1;
        },
        async photo(chat, url, caption, markup) {
          sent.push({ chat, kind: "photo", text: `${caption}\n[фото: ${url.slice(0, 70)}…]`, markup });
          return 1;
        },
        async edit() {},
        async answer() {},
        async remove() {},
      }
    : telegramTransport;

  try {
    let only: SmmUser[] | undefined;
    if (to) {
      const { data, error } = await supabaseAdmin.from("smm_users").select("*").eq("telegram_user_id", Number(to)).eq("status", "approved");
      if (error) throw error;
      only = (data ?? []) as SmmUser[];
    }
    if (job === "ads") return NextResponse.json({ ok: true, results: await watchTarget(transport, { only }), ...(mock ? { sent } : {}) });
    if (job === "stories") return NextResponse.json({ ok: true, results: await syncStories() });
    if (job === "stories-clean") return NextResponse.json({ ok: true, result: await purgeOldCovers({ dry: mock || params.get("dry") === "1" }) });
    if (job === "followers") {
      const text = await followersSummary();
      const admins = (await approvedUsers()).filter((u) => u.role === "admin");
      for (const u of admins) await transport.send(u.telegram_chat_id, text);
      return NextResponse.json({ ok: true, to: admins.length, text, ...(mock ? { sent } : {}) });
    }
    if (job === "remind") {
      const text = params.get("text")?.trim();
      if (!text) return NextResponse.json({ error: "Укажите text." }, { status: 400 });
      const admins = (await approvedUsers()).filter((u) => u.role === "admin");
      for (const u of admins) await transport.send(u.telegram_chat_id, text);
      return NextResponse.json({ ok: true, to: admins.length, ...(mock ? { sent } : {}) });
    }
    if (job === "marketing") {
      const city = params.get("city") as CityKey;
      if (!CITY_KEYS.includes(city)) return NextResponse.json({ error: "Укажите city=aktau | aktobe." }, { status: 400 });
      const ymd = /^\d{4}-\d{2}-\d{2}$/;
      const from = params.get("from") ?? undefined;
      const until = params.get("until") ?? undefined;
      if ((from && !ymd.test(from)) || (until && !ymd.test(until)) || (!!from !== !!until)) return NextResponse.json({ error: "from и until — вместе, в виде ГГГГ-ММ-ДД." }, { status: 400 });
      const result = await sendMarketingReport({ city, from, to: until, previousMonth: params.get("period") === "month", force, dry: mock || params.get("dry") === "1" });
      if ("held" in result) return NextResponse.json({ held: result.held }, { status: 409 });
      return NextResponse.json({ ok: true, result });
    }
    if (job === "targets") {
      const city = params.get("city") as CityKey;
      if (!CITY_KEYS.includes(city)) return NextResponse.json({ error: "Укажите city=aktau | aktobe." }, { status: 400 });
      const ymd = /^\d{4}-\d{2}-\d{2}$/;
      const from = params.get("from") ?? undefined;
      const until = params.get("until") ?? undefined;
      if ((from && !ymd.test(from)) || (until && !ymd.test(until)) || (!!from !== !!until)) return NextResponse.json({ error: "from и until — вместе, в виде ГГГГ-ММ-ДД." }, { status: 400 });
      return NextResponse.json({ ok: true, result: await sendWeeklyTargetReports({ city, from, to: until, force, dry: mock || params.get("dry") === "1" }) });
    }
    if (job === "morning") return NextResponse.json({ ok: true, result: await runMorning(transport, { only, force }), ...(mock ? { sent } : {}) });
    return NextResponse.json({ error: "Укажите job=ads | stories | morning." }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ error: getErrorMessage(e), ...(mock ? { sent } : {}) }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
