import { NextResponse } from "next/server";
import { getErrorMessage } from "@/lib/errors";
import { requireKassa } from "@/lib/kassa/access";
import { certificateEvents, changeSeller, listCertificates, sellerChoices } from "@/lib/certificates/portal";

export const maxDuration = 60;

// Раздел «Сертификаты» на сайте (право «certificates»; города — из доступов роли, админ/владелец — все).
// GET: список сертификатов; ?events=<id> журнал одного сертификата; ?sellers=1&store= кого можно назначить продавцом.
// POST: {action: "changeSeller", certId, sellerId} — сменить продавца у неиспользованного сертификата (нужна правка).
export async function GET(request: Request) {
  const caller = await requireKassa(request, "view", "certificates");
  if (!caller) return NextResponse.json({ error: "Нет доступа." }, { status: 403 });
  const url = new URL(request.url);
  try {
    const eventsFor = url.searchParams.get("events");
    if (eventsFor) {
      const events = await certificateEvents(caller.stores, Number(eventsFor));
      if (!events) return NextResponse.json({ error: "Сертификат не найден." }, { status: 404 });
      return NextResponse.json({ events });
    }
    if (url.searchParams.get("sellers") === "1") {
      const store = url.searchParams.get("store") ?? "";
      if (!caller.stores.includes(store)) return NextResponse.json({ error: "Нет доступа к городу." }, { status: 403 });
      return NextResponse.json({ sellers: await sellerChoices(store) });
    }
    return NextResponse.json({ certificates: await listCertificates(caller.stores), canEdit: caller.canEdit });
  } catch (e) {
    return NextResponse.json({ error: getErrorMessage(e) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const caller = await requireKassa(request, "edit", "certificates");
  if (!caller) return NextResponse.json({ error: "Нет доступа." }, { status: 403 });
  try {
    const body = (await request.json()) as Record<string, unknown>;
    if (body.action !== "changeSeller") return NextResponse.json({ error: "Неизвестное действие." }, { status: 400 });
    const result = await changeSeller(caller.stores, Number(body.certId), String(body.sellerId ?? ""), caller.name);
    return NextResponse.json(result, { status: "error" in result ? 400 : 200 });
  } catch (e) {
    return NextResponse.json({ error: getErrorMessage(e) }, { status: 500 });
  }
}
