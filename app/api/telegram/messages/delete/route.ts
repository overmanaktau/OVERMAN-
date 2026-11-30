import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getErrorMessage } from "@/lib/errors";
import { coachApi } from "@/lib/coach/bot";
import { smmApi } from "@/lib/smm/telegram";
import { clientBotApi } from "@/lib/clientBot";
import { reportsBotApi } from "@/lib/telegram";
import type { BotName } from "@/lib/botLog";

export const maxDuration = 60;

const API: Record<BotName, (method: string, body: Record<string, unknown>) => Promise<{ ok: boolean; description?: string }>> = {
  reports: reportsBotApi,
  coach: coachApi,
  smm: smmApi,
  client: clientBotApi,
};

// Удалить сообщения любого бота по записям журнала bot_messages: ?ids=12,13 (номера записей журнала, не больше 50). Только с CRON_SECRET.
// Telegram разрешает боту удалять свои сообщения не старше 48 часов.
async function handle(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || (request.headers.get("authorization") ?? "") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Нет доступа." }, { status: 403 });
  }
  const ids = (new URL(request.url).searchParams.get("ids") ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (ids.length === 0 || ids.length > 50) return NextResponse.json({ error: "Неверные параметры." }, { status: 400 });
  try {
    const { data, error } = await supabaseAdmin.from("bot_messages").select("id, bot, chat_id, message_id, kind, file_name, body").in("id", ids);
    if (error) throw error;
    const results: { id: number; bot: string; what: string; ok: boolean; description?: string }[] = [];
    for (const m of (data ?? []) as { id: number; bot: BotName; chat_id: number; message_id: number; kind: string | null; file_name: string | null; body: string | null }[]) {
      const r = await API[m.bot]("deleteMessage", { chat_id: m.chat_id, message_id: m.message_id });
      results.push({ id: m.id, bot: m.bot, what: m.file_name ?? m.kind ?? (m.body ?? "").slice(0, 60), ok: r.ok, description: r.ok ? undefined : r.description });
    }
    return NextResponse.json({ results });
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
