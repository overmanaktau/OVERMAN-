// Обработка сообщений и кнопок бота СММ: заявка на доступ (роль выбирает человек, подтверждает владелец через бота-помощника), меню по ролям,
// таргет, аналитика постов, истории, продажи по категориям, онлайн-продажи, расход на рекламу.
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getErrorMessage } from "@/lib/errors";
import { escapeHtml } from "@/lib/telegram";
import { todayInAlmaty } from "@/lib/coach/metrics";
import { CITIES, ROLE_TITLE, SMM_ROLES, citiesOf, type CityKey, type SmmRole } from "@/lib/smm/config";
import { MAX_DAYS, PERIOD_BUTTONS, codeFromPeriod, daysIn, parseCustomPeriod, periodFromCode, type Period } from "@/lib/smm/periods";
import { allPostsText, postsReport, spendText, targetReport } from "@/lib/smm/reports";
import { listPosts } from "@/lib/smm/meta";
import { categoryProducts, categorySales, onlineProducts, onlineSales, productsMessage } from "@/lib/smm/sales";
import { cityCode, cityFromCode, renderCategories, sendCategories, sendLong, sendStories } from "@/lib/smm/flows";
import { storiesList } from "@/lib/smm/stories";
import { notifyOwnerOfRequest } from "@/lib/smm/approvals";
import { notifyOwner } from "@/lib/verify/notifyOwner";
import { BTN, canUse, menuFor, type Feat } from "@/lib/smm/menu";
import { handleMyTasksCallback, showMyTasks } from "@/lib/smm/myTasks";
import { handleAdsCallback, handleBudgetText, startAds } from "@/lib/smm/adsMenu";
import { marketingQuestion, sendMarketingReport } from "@/lib/reports/marketingWeekly";
import type { ReplyMarkup, Transport } from "@/lib/smm/telegram";
import type { SmmUser } from "@/lib/smm/users";

export type SmmUpdate = {
  message?: { chat: { id: number; type: string }; from?: { id: number; username?: string; first_name?: string; last_name?: string }; text?: string };
  callback_query?: { id: string; from: { id: number; username?: string; first_name?: string; last_name?: string }; message?: { chat: { id: number }; message_id: number }; data?: string };
};

const fullName = (f: { first_name?: string; last_name?: string; username?: string }) => [f.first_name, f.last_name].filter(Boolean).join(" ") || f.username || "Без имени";

async function getUser(telegramId: number): Promise<SmmUser | null> {
  const { data, error } = await supabaseAdmin.from("smm_users").select("*").eq("telegram_user_id", telegramId).maybeSingle();
  if (error) throw error;
  return (data as SmmUser | null) ?? null;
}

async function setAwaiting(u: SmmUser, awaiting: string | null) {
  await supabaseAdmin.from("smm_users").update({ awaiting }).eq("id", u.id);
  u.awaiting = awaiting;
}

// ---------- запуск функций ----------

// Новое сообщение или правка текущего (кнопка «Назад» меняет сообщение на месте).
async function editOrSend(t: Transport, chat: number, messageId: number | undefined, html: string, markup?: ReplyMarkup) {
  if (messageId) await t.edit(chat, messageId, html, markup);
  else await t.send(chat, html, markup);
}

const ROLE_PROMPT = "Здравствуйте! Это бот <b>OVERMAN</b> для СММ.\n\nВыберите свою должность — заявку подтвердит администратор.";
const ROLE_MARKUP: ReplyMarkup = { inline_keyboard: SMM_ROLES.map((r) => [{ text: ROLE_TITLE[r], callback_data: `rg|${r}` }]) };
const CANCEL_REQUEST: ReplyMarkup = { inline_keyboard: [[{ text: "❌ Отменить запрос", callback_data: "rx" }]] };

const MENU_HINT = "Выберите раздел кнопкой внизу.";

function periodKeyboard(feat: Feat, code: string, back: string): ReplyMarkup {
  const rows: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < PERIOD_BUTTONS.length; i += 2) rows.push(PERIOD_BUTTONS.slice(i, i + 2).map((b) => ({ text: b.text, callback_data: `p|${feat}|${code}|${b.code}` })));
  rows.push([{ text: "✏️ Свой период", callback_data: `p|${feat}|${code}|x` }]);
  rows.push([{ text: "← Назад", callback_data: back }]);
  return { inline_keyboard: rows };
}

// Города, из которых выбирают для раздела.
function featCities(u: SmmUser, feat: Feat): CityKey[] {
  return feat === "on" ? (["aktau"] as CityKey[]) : feat === "sp" ? [] : citiesOf(u.role);
}
// Куда ведёт «Назад» на шаге выбора периода: к выбору города (если он был) или в меню.
const periodBack = (u: SmmUser, feat: Feat) => (featCities(u, feat).length > 1 ? `bk|c|${feat}` : "bk|m");

function cityStep(u: SmmUser, feat: Feat): { text: string; markup: ReplyMarkup } {
  const rows = featCities(u, feat).map((c) => [{ text: CITIES[c].title, callback_data: `c|${feat}|${cityCode(c)}` }]);
  if (feat !== "ps") rows.push([{ text: "Оба города", callback_data: `c|${feat}|ab` }]);
  rows.push([{ text: "← Назад", callback_data: "bk|m" }]);
  return { text: "Какой город?", markup: { inline_keyboard: rows } };
}

function citiesFromCode(user: SmmUser, code: string): CityKey[] {
  const allowed = citiesOf(user.role);
  const wanted: CityKey[] = code === "ab" ? ["aktau", "aktobe"] : ((cityFromCode(code) ? [cityFromCode(code)] : []) as CityKey[]);
  return wanted.filter((c) => allowed.includes(c));
}

const FEAT_ASKS_PERIOD: Record<Feat, boolean> = { tg: true, ps: true, st: true, cs: true, on: true, sp: true, mt: false, ad: false };

async function startFeature(t: Transport, u: SmmUser, chat: number, feat: Feat) {
  if (!canUse(u.role, feat)) {
    await t.send(chat, "Этот раздел вам недоступен.");
    return;
  }
  if (feat === "sp") {
    await t.send(chat, "За какой период показать расход на рекламу?", periodKeyboard(feat, "ab", "bk|m"));
    return;
  }
  const cities = featCities(u, feat);
  if (cities.length === 1) {
    await afterCity(t, u, chat, feat, cityCode(cities[0]));
    return;
  }
  const step = cityStep(u, feat);
  await t.send(chat, step.text, step.markup);
}

async function afterCity(t: Transport, u: SmmUser, chat: number, feat: Feat, code: string, messageId?: number) {
  if (!FEAT_ASKS_PERIOD[feat]) {
    await runFeature(t, u, chat, feat, code, null);
    return;
  }
  await editOrSend(t, chat, messageId, "За какой период?", periodKeyboard(feat, code, periodBack(u, feat)));
}

async function runFeature(t: Transport, u: SmmUser, chat: number, feat: Feat, code: string, p: Period | null) {
  if (!canUse(u.role, feat)) return;
  const cities = feat === "sp" ? [] : citiesFromCode(u, code);
  if (feat !== "sp" && cities.length === 0) {
    await t.send(chat, "Этот город вам недоступен.");
    return;
  }
  if (p && feat === "ps" && daysIn(p) > MAX_DAYS) {
    await t.send(chat, `Период слишком длинный (больше ${MAX_DAYS} дней). Выберите покороче.`);
    return;
  }
  await t.send(chat, "⏳ Собираю данные…");
  try {
    if (feat === "tg" && p) {
      for (const c of cities) for (const part of await targetReport(c, p)) await t.send(chat, part);
    } else if (feat === "ps" && p) {
      const r = await postsReport(cities[0], p);
      await t.send(chat, r.text, r.data.posts.length > 0 ? { inline_keyboard: [[{ text: "📃 Все публикации", callback_data: `pl|${cityCode(cities[0])}|${codeFromPeriod(p)}` }]] } : undefined);
    } else if (feat === "st" && p) {
      for (const c of cities) await sendStories(t, chat, c, p);
    } else if (feat === "cs" && p) {
      for (const c of cities) await sendCategories(t, chat, c, p, "all");
    } else if (feat === "on" && p) {
      await sendCategories(t, chat, "aktau", p, "online");
    } else if (feat === "sp" && p) {
      await t.send(chat, await spendText(p));
    }
  } catch (e) {
    await t.send(chat, `⚠️ Не получилось: ${escapeHtml(getErrorMessage(e))}`);
  }
}

// ---------- выбор категорий для списка товаров ----------

type PickState = { feat: "cs" | "on"; city: CityKey; from: string; to: string; cats: string[]; sel: boolean[] };

function pickKeyboard(p: PickState): ReplyMarkup {
  const rows = p.cats.map((c, i) => [{ text: `${p.sel[i] ? "✅" : "⬜️"} ${c}`, callback_data: `k|t|${i}` }]);
  rows.push([{ text: p.sel.every(Boolean) ? "Снять все" : "Выбрать все", callback_data: "k|a" }]);
  rows.push([{ text: "📋 Показать товары", callback_data: "k|go" }]);
  rows.push([{ text: "← Назад", callback_data: "k|b" }]);
  return { inline_keyboard: rows };
}
const PICK_TEXT = "Выберите категории (одну, несколько или все) и нажмите «Показать товары».";

async function startPick(t: Transport, u: SmmUser, chat: number, feat: "cs" | "on", city: CityKey, p: Period) {
  const report = feat === "on" ? (await onlineSales(p)).report : await categorySales(city, p);
  if (report.rows.length === 0) {
    await t.send(chat, "За этот период продаж нет.");
    return;
  }
  const pick: PickState = { feat, city, from: p.from, to: p.to, cats: report.rows.map((r) => r.category), sel: report.rows.map(() => false) };
  await supabaseAdmin.from("smm_users").update({ state: { pick } }).eq("id", u.id);
  await t.send(chat, PICK_TEXT, pickKeyboard(pick));
}

// ---------- обработка сообщений ----------

export async function handleSmmUpdate(update: SmmUpdate, t: Transport): Promise<void> {
  if (update.callback_query) return handleCallback(update.callback_query, t);
  const msg = update.message;
  if (!msg || msg.chat.type !== "private" || !msg.from) return;
  const chat = msg.chat.id;
  const text = (msg.text ?? "").trim();
  const user = await getUser(msg.from.id);

  if (/^\/start(\s|@|$)/i.test(text) || (!user && text)) {
    if (user?.status === "approved") {
      await t.send(chat, "Вы уже в боте. Выберите раздел кнопкой внизу.", menuFor(user.role));
      return;
    }
    if (user?.status === "pending") {
      await t.send(chat, "Заявка уже отправлена и ждёт подтверждения администратора.", CANCEL_REQUEST);
      return;
    }
    if (user?.status === "disabled") {
      await t.send(chat, "Доступ к боту отключён. Обратитесь к руководителю.");
      return;
    }
    await t.send(chat, ROLE_PROMPT, ROLE_MARKUP);
    return;
  }
  if (!user) return;
  if (user.status === "pending") {
    await t.send(chat, "Заявка ждёт подтверждения администратора.", CANCEL_REQUEST);
    return;
  }
  if (user.status !== "approved") {
    await t.send(chat, user.status === "disabled" ? "Доступ к боту отключён. Обратитесь к руководителю." : "Чтобы войти, нажмите /start.");
    return;
  }

  if (/^\/(menu|cancel)(\s|@|$)/i.test(text)) {
    await setAwaiting(user, null);
    await t.send(chat, "Выберите раздел кнопкой внизу.", menuFor(user.role));
    return;
  }
  const feat = (Object.keys(BTN) as Feat[]).find((f) => BTN[f] === text);
  if (feat === "mt") {
    await setAwaiting(user, null);
    if (canUse(user.role, "mt")) await showMyTasks(t, chat);
    return;
  }
  if (feat === "ad") {
    await setAwaiting(user, null);
    if (canUse(user.role, "ad")) await startAds(t, chat);
    return;
  }
  if (feat) {
    await setAwaiting(user, null);
    await startFeature(t, user, chat, feat);
    return;
  }
  if (user.awaiting?.startsWith("adb|")) {
    if (canUse(user.role, "ad")) await handleBudgetText(t, chat, user.awaiting, text, (v) => setAwaiting(user, v));
    else await setAwaiting(user, null);
    return;
  }
  if (user.awaiting?.startsWith("custom|")) {
    const [, f, code] = user.awaiting.split("|");
    const p = parseCustomPeriod(text, todayInAlmaty());
    if (!p) {
      await t.send(chat, "Не понял период. Напишите так: <code>01.10-15.10</code> (или одну дату <code>15.10</code>). Отмена: /cancel");
      return;
    }
    await setAwaiting(user, null);
    await runFeature(t, user, chat, f as Feat, code, p);
    return;
  }
  await t.send(chat, "Выберите раздел кнопкой внизу.", menuFor(user.role));
}

async function handleCallback(cb: NonNullable<SmmUpdate["callback_query"]>, t: Transport): Promise<void> {
  const chat = cb.message?.chat.id;
  const messageId = cb.message?.message_id;
  const [kind, ...args] = (cb.data ?? "").split("|");
  if (!chat) return;
  const user = await getUser(cb.from.id);

  // выбор должности и заявка — до подтверждения
  if (kind === "rg" || kind === "rb" || kind === "rc" || kind === "rx") {
    await t.answer(cb.id);
    if (kind === "rx") {
      // отмена своей заявки (пока она не рассмотрена)
      if (user?.status !== "pending") {
        await editOrSend(t, chat, messageId, user?.status === "approved" ? "Заявка уже подтверждена." : "Заявка уже рассмотрена.");
        return;
      }
      await supabaseAdmin.from("smm_users").update({ status: "left", awaiting: null }).eq("id", user.id);
      await editOrSend(t, chat, messageId, "Запрос отменён. Чтобы подать заявку заново, нажмите /start.");
      await notifyOwner(`ℹ️ <b>${escapeHtml(user.name)}</b>${user.username ? ` (@${escapeHtml(user.username)})` : ""} отменил(а) запрос в бот СММ (${ROLE_TITLE[user.role]}). Решать ничего не нужно.`);
      return;
    }
    if (user?.status === "approved" || user?.status === "pending") {
      await editOrSend(t, chat, messageId, user.status === "approved" ? "Вы уже в боте." : "Заявка уже отправлена.", user.status === "pending" ? CANCEL_REQUEST : undefined);
      return;
    }
    if (kind === "rb") {
      await editOrSend(t, chat, messageId, ROLE_PROMPT, ROLE_MARKUP);
      return;
    }
    const role = args[0] as SmmRole;
    if (!SMM_ROLES.includes(role)) return;
    if (kind === "rg") {
      // сначала подтверждение выбора — с кнопкой «Назад»
      await editOrSend(t, chat, messageId, `Вы выбрали должность: <b>${ROLE_TITLE[role]}</b>.\nОтправить заявку администратору?`, {
        inline_keyboard: [[{ text: "✅ Отправить заявку", callback_data: `rc|${role}` }], [{ text: "← Назад", callback_data: "rb" }]],
      });
      return;
    }
    const { data, error } = await supabaseAdmin
      .from("smm_users")
      .upsert({ telegram_user_id: cb.from.id, telegram_chat_id: chat, username: cb.from.username ?? null, name: fullName(cb.from), role, status: "pending", requested_at: new Date().toISOString(), decided_at: null, awaiting: null }, { onConflict: "telegram_user_id" })
      .select("*")
      .single();
    if (error) throw error;
    await editOrSend(t, chat, messageId, `Заявка отправлена: <b>${ROLE_TITLE[role]}</b>. Когда администратор подтвердит, придёт сообщение.\n\nВыбрали не ту должность? Запрос можно отменить.`, CANCEL_REQUEST);
    await notifyOwnerOfRequest(data as SmmUser);
    return;
  }

  if (!user || user.status !== "approved") {
    await t.answer(cb.id, "Нет доступа");
    return;
  }
  const me = user;
  await t.answer(cb.id);
  const today = todayInAlmaty();

  // «Мои задачи» (только администратор): день, неделя, отметки
  if (kind === "mt") {
    if (canUse(me.role, "mt")) await handleMyTasksCallback(t, chat, messageId, args);
    return;
  }

  // «Бюджет таргета» (только администратор): кабинет → кампания → группа → бюджет или выключение
  if (kind === "ad") {
    if (canUse(me.role, "ad")) await handleAdsCallback(t, chat, messageId, args, (v) => setAwaiting(me, v));
    return;
  }

  // «Отправить статистику …?» ✅ / ❌ (только администратор). Вопрос убираем сразу; не получилось отправить — спрашиваем заново.
  if (kind === "mk") {
    if (me.role !== "admin" || !messageId) return;
    await t.remove(chat, messageId);
    if (args[0] !== "y") return;
    const [, city, from, to] = args;
    let problem: string;
    try {
      const r = await sendMarketingReport({ city: city as CityKey, from, to, approvedBy: me });
      if (!("held" in r)) return;
      problem = `не исправлено ${r.held.replace(/(\d{4})-(\d{2})-(\d{2})/, "$3.$2.$1")}`;
    } catch (e) {
      problem = getErrorMessage(e);
    }
    await t.send(chat, `⚠️ Пока не отправил: ${escapeHtml(problem)}`);
    const q = marketingQuestion(city as CityKey, { from, to });
    await t.send(chat, q.text, q.markup);
    return;
  }

  if (kind === "bk") {
    if (args[0] === "m") {
      await setAwaiting(me, null);
      await editOrSend(t, chat, messageId, MENU_HINT);
    } else if (args[0] === "c") {
      await setAwaiting(me, null);
      const feat = args[1] as Feat;
      const step = cityStep(me, feat);
      if (featCities(me, feat).length > 1) await editOrSend(t, chat, messageId, step.text, step.markup);
      else await editOrSend(t, chat, messageId, MENU_HINT);
    } else if (args[0] === "p") {
      await setAwaiting(me, null);
      const feat = args[1] as Feat;
      await editOrSend(t, chat, messageId, "За какой период?", periodKeyboard(feat, args[2], periodBack(me, feat)));
    }
    return;
  }

  if (kind === "c") {
    await afterCity(t, me, chat, args[0] as Feat, args[1], messageId);
    return;
  }

  if (kind === "p") {
    const [feat, code, pc] = args;
    if (pc === "x") {
      await setAwaiting(me, `custom|${feat}|${code}`);
      await t.send(chat, "Напишите период, например: <code>01.10-15.10</code> (или одну дату <code>15.10</code>). Отмена: /cancel", {
        inline_keyboard: [[{ text: "← Назад", callback_data: `bk|p|${feat}|${code}` }]],
      });
      return;
    }
    const p = periodFromCode(pc, today);
    if (!p) return;
    await runFeature(t, me, chat, feat as Feat, code, p);
    return;
  }

  // «Посмотреть все категории»
  if (kind === "ca") {
    const [feat, cc, pc] = args;
    const city = cityFromCode(cc);
    const p = periodFromCode(pc, today);
    if (!city || !p || !citiesOf(me.role).includes(city)) return;
    await sendCategories(t, chat, city, p, feat === "on" ? "online" : "all", true);
    return;
  }

  // «Посмотреть товары» → выбор категорий
  if (kind === "g") {
    const [feat, cc, pc] = args;
    const city = cityFromCode(cc);
    const p = periodFromCode(pc, today);
    if (!city || !p || !citiesOf(me.role).includes(city)) return;
    await startPick(t, me, chat, feat === "on" ? "on" : "cs", city, p);
    return;
  }

  if (kind === "k") {
    const pick = (me.state as { pick?: PickState } | null)?.pick;
    if (!pick) {
      await t.send(chat, "Выбор устарел — нажмите «Посмотреть товары» ещё раз.");
      return;
    }
    if (args[0] === "b") {
      // назад к категориям за этот период
      const r = await renderCategories(pick.city, { from: pick.from, to: pick.to }, pick.feat === "on" ? "online" : "all");
      if (r) await editOrSend(t, chat, messageId, r.text, r.markup);
      return;
    }
    if (args[0] === "t") pick.sel[Number(args[1])] = !pick.sel[Number(args[1])];
    else if (args[0] === "a") {
      const all = pick.sel.every(Boolean);
      pick.sel = pick.sel.map(() => !all);
    } else if (args[0] === "go") {
      const cats = pick.cats.filter((_, i) => pick.sel[i]);
      if (cats.length === 0) {
        await t.send(chat, "Отметьте хотя бы одну категорию.");
        return;
      }
      const p = { from: pick.from, to: pick.to };
      const products = pick.feat === "on" ? await onlineProducts(p, cats) : await categoryProducts(pick.city, p, cats);
      await sendLong(t, chat, productsMessage(pick.city, p, pick.feat === "on" ? "online" : "all", products));
      return;
    }
    await supabaseAdmin.from("smm_users").update({ state: { pick } }).eq("id", me.id);
    if (messageId) await t.edit(chat, messageId, PICK_TEXT, pickKeyboard(pick));
    return;
  }

  if (kind === "pl") {
    const city = cityFromCode(args[0]);
    const p = periodFromCode(args[1], today);
    if (!city || !p || !citiesOf(me.role).includes(city)) return;
    await t.send(chat, "⏳ Собираю список…");
    try {
      const { posts } = await listPosts(city, p);
      await sendLong(t, chat, allPostsText(city, p, posts));
    } catch (e) {
      await t.send(chat, `⚠️ Не получилось: ${escapeHtml(getErrorMessage(e))}`);
    }
    return;
  }

  if (kind === "sl") {
    const city = cityFromCode(args[0]);
    const p = periodFromCode(args[1], today);
    if (!city || !p || !citiesOf(me.role).includes(city)) return;
    try {
      await sendLong(t, chat, await storiesList(city, p));
    } catch (e) {
      await t.send(chat, `⚠️ Не получилось: ${escapeHtml(getErrorMessage(e))}`);
    }
  }
}
