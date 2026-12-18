// Отдельное утреннее сообщение «Онлайн-продажи за день» администратору города и владельцу (владелец 18.12.2026):
// не про бонусы, а чтобы знать, сколько продают онлайн. Нет онлайн-продаж за день — сообщения нет. Каждому один раз за день (coach_messages_sent, kind «online» / «online_aktobe»).
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { telegramTransport } from "@/lib/coach/bot";
import { escapeHtml } from "@/lib/telegram";
import { shortPerson } from "@/lib/personName";
import { trim2Ru } from "@/lib/numFormat";
import { BONUS_CITIES, type BonusStore } from "@/lib/bonus/dailyBonus";
import { recipients } from "@/lib/bonus/send";
import { onlineChecks, type OnlineCheck } from "@/lib/reports/online";

const rub = (n: number) => `${trim2Ru(n)} ₸`;
const dm = (ymd: string) => `${ymd.slice(8, 10)}.${ymd.slice(5, 7)}`;

export function buildOnlineMessage(city: BonusStore, date: string, checks: OnlineCheck[]): string {
  const lines = [`🛒 <b>Онлайн-продажи за ${dm(date)} · ${BONUS_CITIES[city].title}</b>`, "", `Всего: ${rub(checks.reduce((a, c) => a + c.amount, 0))} · ${checks.length} чек`];
  const byPerson = new Map<string, OnlineCheck[]>();
  for (const c of checks) byPerson.set(c.owner, [...(byPerson.get(c.owner) ?? []), c]);
  for (const [name, list] of [...byPerson].sort((a, b) => b[1].reduce((s, c) => s + c.amount, 0) - a[1].reduce((s, c) => s + c.amount, 0))) {
    lines.push("", `<b>${escapeHtml(shortPerson(name))}</b>`);
    for (const [i, c] of list.entries()) {
      if (i > 0) lines.push("");
      lines.push(`Чек ${escapeHtml(c.number)} · ${rub(c.amount)}`, `«${escapeHtml(c.comment)}»`);
    }
  }
  return lines.join("\n");
}

export async function sendOnlineSales(city: BonusStore, date: string, dry = false): Promise<{ sent: boolean; to: string[]; text?: string; reason?: string }> {
  const checks = await onlineChecks([city], date, date);
  if (checks.length === 0) return { sent: false, to: [], reason: "онлайн-продаж не было" };
  const text = buildOnlineMessage(city, date, checks);
  if (dry) return { sent: false, to: [], text };
  const kind = city === "point_1" ? "online" : "online_aktobe";
  const users = await recipients(city);
  const { data: done, error } = await supabaseAdmin.from("coach_messages_sent").select("user_id").eq("kind", kind).eq("ref_date", date);
  if (error) throw error;
  const sentIds = new Set((done ?? []).map((r) => r.user_id as number));
  const to: string[] = [];
  for (const u of users.filter((x) => !sentIds.has(x.id))) {
    await telegramTransport.send(u.telegram_chat_id, text);
    await supabaseAdmin.from("coach_messages_sent").insert({ user_id: u.id, kind, ref_date: date });
    to.push(u.employee_name);
  }
  return { sent: to.length > 0, to, text, reason: to.length === 0 ? "уже отправлено" : undefined };
}
