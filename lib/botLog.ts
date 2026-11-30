// Журнал сообщений всех ботов (таблица bot_messages): кому, под каким номером и что отправлено. Нужен, чтобы по слову владельца сразу найти
// и удалить нужное сообщение, а новая версия отчёта сама убирала прежнюю. Сбой записи в журнал никогда не должен ломать отправку.
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export type BotName = "reports" | "coach" | "smm" | "client";
// Что это за отчёт. key — «тот же самый отчёт» (город + период): повторная отправка в тот же чат заменяет прежнюю.
export type BotMeta = { kind?: string; key?: string; store?: string; from?: string; to?: string };
type ApiResult = { ok?: boolean; result?: unknown };
type Sent = { message_id?: number; chat?: { id?: number }; document?: { file_name?: string } };

const cut = (s: unknown) => (typeof s === "string" ? s.slice(0, 4000) : null);

// Вызывается после каждого обращения бота к Telegram: отправки записываются, удаления и правки отмечаются.
export async function recordBotCall(bot: BotName, method: string, params: Record<string, unknown>, res: ApiResult, meta: BotMeta & { fileName?: string } = {}): Promise<void> {
  try {
    if (!res.ok) return;
    const chat = Number(params.chat_id);
    if (/^(send|copy|forward)/.test(method) && method !== "sendChatAction") {
      const list = (Array.isArray(res.result) ? res.result : [res.result]) as Sent[];
      const rows = list
        .filter((m) => m?.message_id)
        .map((m) => ({
          bot,
          chat_id: m.chat?.id ?? chat,
          message_id: m.message_id as number,
          method,
          body: cut(params.text ?? params.caption),
          file_name: meta.fileName ?? m.document?.file_name ?? null,
          kind: meta.kind ?? null,
          report_key: meta.key ?? null,
          store: meta.store ?? null,
          range_from: meta.from ?? null,
          range_to: meta.to ?? null,
        }));
      if (rows.length > 0) await supabaseAdmin.from("bot_messages").upsert(rows, { onConflict: "bot,chat_id,message_id" });
    } else if (method === "deleteMessage") {
      await supabaseAdmin.from("bot_messages").update({ deleted_at: new Date().toISOString() }).eq("bot", bot).eq("chat_id", chat).eq("message_id", Number(params.message_id));
    } else if (method === "editMessageText" || method === "editMessageCaption") {
      const body = cut(params.text ?? params.caption);
      if (body !== null) await supabaseAdmin.from("bot_messages").update({ body }).eq("bot", bot).eq("chat_id", chat).eq("message_id", Number(params.message_id));
    }
  } catch {
    // журнал не должен ломать отправку
  }
}

// Пришла новая версия того же отчёта в тот же чат — удаляем прежние (Telegram даёт боту удалять свои сообщения только 48 часов).
export async function removePreviousVersions(bot: BotName, chatId: number | string, key: string, keepMessageId: number, remove: (messageId: number) => Promise<unknown>): Promise<void> {
  try {
    const since = new Date(Date.now() - 48 * 3600_000).toISOString();
    const { data } = await supabaseAdmin.from("bot_messages").select("message_id").eq("bot", bot).eq("chat_id", Number(chatId)).eq("report_key", key).is("deleted_at", null).gte("sent_at", since).neq("message_id", keepMessageId);
    for (const r of (data ?? []) as { message_id: number }[]) await remove(r.message_id);
  } catch {
    // не удалось убрать прежнюю версию — новая всё равно доставлена
  }
}
