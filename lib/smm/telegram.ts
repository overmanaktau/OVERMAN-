// Telegram для бота СММ (отдельный бот, токен TELEGRAM_SMM_BOT_TOKEN).
import { createHash } from "node:crypto";
import { recordBotCall, removePreviousVersions, type BotMeta } from "@/lib/botLog";

const API = "https://api.telegram.org";

function token(): string {
  const t = process.env.TELEGRAM_SMM_BOT_TOKEN;
  if (!t) throw new Error("TELEGRAM_SMM_BOT_TOKEN не задан.");
  return t;
}

// Секрет, которым Telegram подписывает запросы вебхука; выводится из токена.
export function webhookSecret(): string {
  return createHash("sha256").update(`smm:${token()}`).digest("hex").slice(0, 48);
}

export async function smmApi(method: string, body: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; description?: string }> {
  const res = await fetch(`${API}/bot${token()}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  await recordBotCall("smm", method, body, data);
  return data;
}

export type ReplyMarkup = Record<string, unknown>;

// Куда уходят ответы бота: настоящий Telegram или перехват для проверки (?mock=1).
export type Transport = {
  send(chatId: number, html: string, markup?: ReplyMarkup): Promise<number | null>;
  photo(chatId: number, url: string, caption: string, markup?: ReplyMarkup): Promise<number | null>;
  edit(chatId: number, messageId: number, html: string, markup?: ReplyMarkup): Promise<void>;
  answer(callbackId: string, text?: string): Promise<void>;
  remove(chatId: number, messageId: number): Promise<void>;
};

export const telegramTransport: Transport = {
  async send(chatId, html, markup) {
    const r = await smmApi("sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}) });
    if (!r.ok) throw new Error(`Telegram: ${r.description ?? "не удалось отправить"}`);
    return (r.result as { message_id?: number } | undefined)?.message_id ?? null;
  },
  async photo(chatId, url, caption, markup) {
    const r = await smmApi("sendPhoto", { chat_id: chatId, photo: url, caption, parse_mode: "HTML", ...(markup ? { reply_markup: markup } : {}) });
    if (!r.ok) {
      // картинка не загрузилась (например, ссылка устарела) — отправляем хотя бы текст
      return telegramTransport.send(chatId, caption, markup);
    }
    return (r.result as { message_id?: number } | undefined)?.message_id ?? null;
  },
  async edit(chatId, messageId, html, markup) {
    await smmApi("editMessageText", { chat_id: chatId, message_id: messageId, text: html, parse_mode: "HTML", disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}) });
  },
  async answer(callbackId, text) {
    await smmApi("answerCallbackQuery", { callback_query_id: callbackId, ...(text ? { text } : {}) });
  },
  async remove(chatId, messageId) {
    await smmApi("deleteMessage", { chat_id: chatId, message_id: messageId });
  },
};

// Отправить файл (например, PDF) в личный чат бота СММ.
// meta — что это за отчёт (для журнала); с meta.key новая версия сама удаляет прежнюю в этом же чате.
export async function sendSmmDocument(chatId: number, fileName: string, bytes: Uint8Array, caption?: string, meta: BotMeta = {}): Promise<number | null> {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) {
    form.append("caption", caption);
    form.append("parse_mode", "HTML");
  }
  form.append("document", new Blob([Buffer.from(bytes)], { type: "application/pdf" }), fileName);
  const res = await fetch(`${API}/bot${token()}/sendDocument`, { method: "POST", body: form });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: { message_id?: number } };
  if (!res.ok || !data.ok) throw new Error(`Telegram: ${data.description ?? "не удалось отправить файл"}`);
  const messageId = data.result?.message_id ?? null;
  await recordBotCall("smm", "sendDocument", { chat_id: chatId, caption }, data, { ...meta, fileName });
  if (meta.key && messageId) await removePreviousVersions("smm", chatId, meta.key, messageId, (id) => smmApi("deleteMessage", { chat_id: chatId, message_id: id }));
  return messageId;
}

// Длинный текст режем по строкам на сообщения до лимита Telegram.
export function splitText(text: string, max = 3800): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if ((cur + "\n" + line).length > max && cur) {
      out.push(cur);
      cur = line;
    } else cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) out.push(cur);
  return out;
}
