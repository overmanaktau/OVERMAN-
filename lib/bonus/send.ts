// Отправка бонусов администратору города и главному владельцу: утреннее сообщение за день и по запросу — возвраты по прошлым бонусам.
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { telegramTransport } from "@/lib/coach/bot";
import { notifyOwner } from "@/lib/verify/notifyOwner";
import { getErrorMessage } from "@/lib/errors";
import { activeHoldFor, recordHeldPdf } from "@/lib/verify/holds";
import { trim2Ru } from "@/lib/numFormat";
import { shortPerson } from "@/lib/personName";
import { addDays } from "@/lib/coach/metrics";
import { BONUS_CITIES, buildBonusMessage, computeBonus, debtLines, type BonusStore } from "@/lib/bonus/dailyBonus";
import { BONUS_FROM, balanceOf, debtRow, findReturnDebts, loadLedger, settle, toDebt } from "@/lib/bonus/returns";

const RECENT_DAYS = 14; // утром перепроверяются чеки, по которым был возврат за последние две недели
const ru = (ymd: string) => ymd.split("-").reverse().join(".");

export async function recipients(city: BonusStore) {
  const { data, error } = await supabaseAdmin
    .from("coach_users")
    .select("id, telegram_chat_id, employee_name")
    .eq("status", "approved")
    .or(`employee_ms_id.eq.${BONUS_CITIES[city].adminMsId},is_protected.is.true`);
  if (error) throw error;
  return (data ?? []) as { id: number; telegram_chat_id: number; employee_name: string }[];
}

// Расчёт за день с долгами по возвратам. Новые долги записываются, только когда save; удержания записывает вызывающий после отправки.
export async function prepareBonus(city: BonusStore, date: string, save: boolean) {
  const day = await computeBonus(city, date);
  let ledger = await loadLedger(city);
  const fresh = (await findReturnDebts(city, date, addDays(date, -RECENT_DAYS), ledger)).map((d) => debtRow(city, d, null));
  if (fresh.length > 0) {
    if (save) {
      const { error } = await supabaseAdmin.from("bonus_ledger").insert(fresh);
      if (error) throw new Error(error.message);
      ledger = await loadLedger(city);
    } else ledger = [...ledger, ...fresh];
  }
  const result = settle(day, ledger);
  return { day, ...result, text: buildBonusMessage(day, result) };
}

// Утреннее сообщение за день; каждому один раз за день (coach_messages_sent, kind «bonus» / «bonus_aktobe»).
export async function sendBonus(city: BonusStore, date: string): Promise<{ sent: boolean; to: string[]; reason?: string; held?: string; text?: string }> {
  const { title } = BONUS_CITIES[city];
  const kind = city === "point_1" ? "bonus" : "bonus_aktobe";
  const users = await recipients(city);
  if (users.length === 0) return { sent: false, to: [], reason: "получатели не подключены к боту-помощнику" };
  const { data: done, error: doneError } = await supabaseAdmin.from("coach_messages_sent").select("user_id").eq("kind", kind).eq("ref_date", date);
  if (doneError) throw doneError;
  const sentIds = new Set((done ?? []).map((r) => r.user_id as number));
  const pending = users.filter((u) => !sentIds.has(u.id));
  if (pending.length === 0) return { sent: false, to: [], reason: "уже отправлено" };
  const hold = await activeHoldFor([city], { from: date, to: date });
  if (hold) {
    const isNew = await recordHeldPdf({ path: `/api/bonus?store=${city}&date=${date}`, title: `Бонусы за ${ru(date)} (${title})`, store: city, from: date, to: date });
    if (isNew) await notifyOwner(`⏸ <b>Бонусы за ${ru(date)} · ${title} задержаны</b>\nНе исправлено расхождение за этот день. Как только его исправят, сообщение уйдёт само.`);
    return { sent: false, to: [], held: `расхождение за ${hold.check_date}` };
  }
  try {
    const { text, withheld } = await prepareBonus(city, date, true);
    const to: string[] = [];
    for (const u of pending) {
      await telegramTransport.send(u.telegram_chat_id, text);
      await supabaseAdmin.from("coach_messages_sent").insert({ user_id: u.id, kind, ref_date: date });
      to.push(u.employee_name);
    }
    // долги отмечаются показанными, удержания за этот день заменяются — повторная отправка не удержит дважды
    const shown = await supabaseAdmin.from("bonus_ledger").update({ shown_on: date }).eq("store", city).neq("kind", "withheld").is("shown_on", null);
    if (shown.error) throw new Error(shown.error.message);
    const cleared = await supabaseAdmin.from("bonus_ledger").delete().eq("store", city).eq("kind", "withheld").eq("ref_date", date);
    if (cleared.error) throw new Error(cleared.error.message);
    if (withheld.length > 0) {
      const added = await supabaseAdmin.from("bonus_ledger").insert(withheld);
      if (added.error) throw new Error(added.error.message);
    }
    return { sent: true, to, text };
  } catch (e) {
    await notifyOwner(`⚠️ <b>Сообщение о бонусах за ${ru(date)} (${title}) не отправлено</b>\nПричина: ${getErrorMessage(e)}`);
    throw e;
  }
}

// По запросу: записать все ещё не учтённые возвраты по продажам до today и прислать, у кого сколько осталось удержать.
export async function sendReturnDebts(city: BonusStore, today: string, dry: boolean): Promise<{ sent: boolean; to: string[]; text: string }> {
  let ledger = await loadLedger(city);
  const shownOn = addDays(today, -1); // в утреннее сообщение за сегодня эти долги второй раз не попадут
  const fresh = (await findReturnDebts(city, today, BONUS_FROM[city], ledger)).map((d) => debtRow(city, d, shownOn));
  if (fresh.length > 0 && !dry) {
    const { error } = await supabaseAdmin.from("bonus_ledger").insert(fresh);
    if (error) throw new Error(error.message);
  }
  ledger = dry || fresh.length === 0 ? [...ledger, ...fresh] : await loadLedger(city);
  const debtors = [...new Set(ledger.map((r) => r.person))].filter((p) => balanceOf(ledger, p) > 0).sort((a, b) => a.localeCompare(b, "ru"));
  const lines = [`↩️ <b>Возвраты по прошлым бонусам · ${BONUS_CITIES[city].title}</b>`, ""];
  if (debtors.length === 0) lines.push("Удерживать нечего.");
  else {
    lines.push(...debtLines(ledger.filter((r) => r.kind !== "withheld" && debtors.includes(r.person)).map(toDebt)));
    lines.push("", "<b>Удержим из следующих бонусов:</b>", "");
    for (const p of debtors) lines.push(`• ${shortPerson(p)} — ${trim2Ru(balanceOf(ledger, p))} ₸`);
    lines.push("", `Всего: ${trim2Ru(debtors.reduce((a, p) => a + balanceOf(ledger, p), 0))} ₸`);
  }
  const text = lines.join("\n");
  if (dry) return { sent: false, to: [], text };
  const to: string[] = [];
  for (const u of await recipients(city)) {
    await telegramTransport.send(u.telegram_chat_id, text);
    to.push(u.employee_name);
  }
  return { sent: true, to, text };
}
