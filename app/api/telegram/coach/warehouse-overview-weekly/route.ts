import { NextResponse } from "next/server";
import { getErrorMessage } from "@/lib/errors";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { sendCoachDocument } from "@/lib/coach/bot";
import { stable } from "@/lib/reports/stable";
import { activeHoldFor, recordHeldPdf } from "@/lib/verify/holds";
import { notifyOwner } from "@/lib/verify/notifyOwner";
import { todayInAlmaty } from "@/lib/coach/metrics";
import { WAREHOUSE_CITY, buildWarehouseOverviewPdf, lastTwoMonths, lastTwoWeeks, loadWarehouseWeek, warehouseFileName, type OverviewKind } from "@/lib/reports/warehouseOverview";

export const maxDuration = 120;

// PDF «Склад — обзор» за прошлую неделю (?period=month — за прошлый месяц) с разницей от позапрошлой — закупщику бота-помощника, по каждому городу отдельным файлом.
// Только с CRON_SECRET. По понедельникам в 7:00 (pg_cron warehouse-overview-weekly-pdf) с ?send=1.
// По понедельникам в 7:00 — неделя, 1-го числа в 7:00 — месяц (pg_cron warehouse-overview-monthly-pdf, ?period=month).
// ?abc=1 — добавить в файл раздел АВС/XYZ; ?store=point_1|point_3 — только этот город; ?from=YYYY-MM-DD — понедельник более ранней из двух недель;
// ?to=owner (вместе с ?send=1) — отправить только владельцу в личку бота-помощника, а не закупщику (задержанный отчёт при этом в очередь закупщика не ставится);
// &force=1 (только вместе с to=owner) — отправить владельцу, даже если день задержан расхождением;
// без ?send=1 файл города (?store обязателен) отдаётся в ответ, никому не отправляется.
async function handle(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || (request.headers.get("authorization") ?? "") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Нет доступа." }, { status: 403 });
  }
  const url = new URL(request.url);
  const storeParam = url.searchParams.get("store");
  const from = url.searchParams.get("from") ?? undefined;
  const send = url.searchParams.get("send") === "1";
  const kind: OverviewKind = url.searchParams.get("period") === "month" ? "month" : "week";
  const toOwner = url.searchParams.get("to") === "owner";
  const ignoreHold = toOwner && url.searchParams.get("force") === "1"; // только владельцу: отправить, даже если день задержан (склад от трафика не зависит)
  const withAbc =url.searchParams.get("abc") === "1"; // добавить в файл АВС/XYZ за прошлую неделю
  if ((storeParam && !WAREHOUSE_CITY[storeParam]) || (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (!send && !storeParam)) {
    return NextResponse.json({ error: "Неверные параметры." }, { status: 400 });
  }
  const stores = storeParam ? [storeParam] : Object.keys(WAREHOUSE_CITY);
  const [weekA, weekB] = kind === "month" ? lastTwoMonths(todayInAlmaty()) : lastTwoWeeks(todayInAlmaty(), from);

  try {
    const files: { store: string; name: string; caption: string; pdf: Uint8Array }[] = [];
    const problems: string[] = [];
    const waiting: string[] = []; // задержанные из-за расхождения — уйдут сами после исправления
    for (const store of stores) {
      const city = WAREHOUSE_CITY[store];
      // Контрольный пересчёт, как у остальных отчётов: два совпадающих подсчёта, иначе не отправляем.
      const checked = await stable(async () => ({ prev: await loadWarehouseWeek(store, weekA.from, weekA.to), cur: await loadWarehouseWeek(store, weekB.from, weekB.to, withAbc) }), (v) => JSON.stringify(v));
      if (!checked.ok) {
        problems.push(`${city}: контрольный пересчёт — ${checked.reason}`);
        continue;
      }
      const hold = ignoreHold ? null : await activeHoldFor([store], { from: weekA.from, to: weekB.to }, { ignoreTraffic: true }); // в PDF склада трафика нет
      if (hold) {
        problems.push(`${city}: не исправлено расхождение за ${hold.check_date.split("-").reverse().join(".")}`);
        if (send && !toOwner) {
          const isNew = await recordHeldPdf({
            path: `/api/telegram/coach/warehouse-overview-weekly?send=1&store=${store}${withAbc ? "&abc=1" : ""}${kind === "month" ? "&period=month" : ""}&from=${weekA.from}`,
            title: `PDF «Склад — обзор» ${city} → закупщику`,
            store,
            from: weekA.from,
            to: weekB.to,
          });
          if (isNew) waiting.push(`${city}: расхождение за ${hold.check_date.split("-").reverse().join(".")}`);
        }
        continue;
      }
      const { prev, cur } = checked.value;
      const dm = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
      files.push({
        store,
        name: warehouseFileName(city, weekB),
        caption: `Склад — обзор · ${city}: ${dm(weekB.from)}–${dm(weekB.to)} к ${dm(weekA.from)}–${dm(weekA.to)}`,
        pdf: await buildWarehouseOverviewPdf(store, prev, cur, kind, undefined, true), // неделя и месяц: остаток на начало и конец периода, оборачиваемость по остатку на начало (владелец 25.12.2026)
      });
    }

    if (!send) {
      const f = files[0];
      if (!f) return NextResponse.json({ error: problems.join("; ") }, { status: 409 });
      return new NextResponse(Buffer.from(f.pdf), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="warehouse-overview-${f.store}.pdf"` } });
    }

    if (toOwner) {
      const { data: owner, error: ownerError } = await supabaseAdmin.from("coach_users").select("telegram_chat_id").eq("is_protected", true).eq("status", "approved").maybeSingle();
      if (ownerError) throw ownerError;
      if (!owner) return NextResponse.json({ sent: false, reason: "владелец не подключён к боту-помощнику" }, { status: 404 });
      for (const f of files) {
        await sendCoachDocument(owner.telegram_chat_id, f.name, f.pdf, f.caption, { kind: `warehouse_${kind}`, key: `warehouse:${f.store}:${kind}:${weekB.from}`, store: f.store, from: weekB.from, to: weekB.to });
      }
      return NextResponse.json({ sent: files.length > 0, to: "owner", files: files.map((f) => f.name), problems });
    }

    if (waiting.length > 0) {
      await notifyOwner(`⏸ <b>PDF «Склад — обзор» закупщику задержан</b>\n${waiting.join("\n")}\nКак только расхождение исправят, PDF уйдёт сам.`);
    }
    const broken = problems.filter((x) => x.includes("контрольный пересчёт"));
    if (broken.length > 0) {
      await notifyOwner(`⏸ <b>PDF «Склад — обзор» закупщику не отправлен по городам</b>\n${broken.join("\n")}\nДанным верить нельзя — отправьте вручную позже или дождитесь следующей рассылки.`);
    }
    const { data: buyers, error } = await supabaseAdmin.from("coach_users").select("telegram_chat_id, employee_name").eq("status", "approved").eq("is_buyer", true);
    if (error) throw error;
    if (!buyers || buyers.length === 0) {
      if (files.length > 0) await notifyOwner("⏸ <b>PDF «Склад — обзор» не отправлен</b>\nНет закупщика в боте-помощнике: он ещё не подключился по ссылке-приглашению.");
      return NextResponse.json({ sent: false, reason: "нет закупщика", problems }, { status: 404 });
    }
    for (const buyer of buyers) {
      for (const f of files) {
        await sendCoachDocument(buyer.telegram_chat_id, f.name, f.pdf, f.caption, { kind: `warehouse_${kind}`, key: `warehouse:${f.store}:${kind}:${weekB.from}`, store: f.store, from: weekB.from, to: weekB.to });
      }
    }
    return NextResponse.json({ sent: true, to: buyers.map((b) => b.employee_name), files: files.map((f) => f.name), problems });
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
