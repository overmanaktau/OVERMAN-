// Раздел «Бюджет таргета» в боте СММ (только администратор): кабинет → кампания → группа объявлений → бюджет или выключение.
// Любое изменение — только после кнопки «Подтвердить»; в итоге бот присылает «было → стало», прочитанное из Meta заново.
import { escapeHtml } from "@/lib/telegram";
import { getErrorMessage } from "@/lib/errors";
import { CITIES, CITY_KEYS, type CityKey } from "@/lib/smm/config";
import { MAX_USD, MIN_USD, listActiveGroups, loadGroup, pauseEndedInCampaign, pauseGroup, setCampaignBudget, setGroupBudget, usd, type AdGroup, type Change } from "@/lib/smm/adsControl";
import type { ReplyMarkup, Transport } from "@/lib/smm/telegram";

const CODE: Record<CityKey, string> = { aktau: "a", aktobe: "b" };
const cityOf = (code: string): CityKey | null => CITY_KEYS.find((c) => CODE[c] === code) ?? null;
const SHOW_MAX = 40;

type Screen = { text: string; markup: ReplyMarkup };
type SetAwaiting = (value: string | null) => Promise<void>;

function short(s: string, max = 38): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

const btn = (text: string, data: string) => ({ text, callback_data: data });
const back = (data: string) => [btn("← Назад", data)];

// «03.12 19:00» по Алматы
function when(iso: string): string {
  const ms = Date.parse(iso.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms + 5 * 3600000).toISOString();
  return `${d.slice(8, 10)}.${d.slice(5, 7)} ${d.slice(11, 16)}`;
}

// «до 03.12 19:00» или «без даты окончания»
const until = (iso: string | null) => (iso ? `до ${when(iso)}` : "без даты окончания");

async function editOrSend(t: Transport, chat: number, messageId: number | undefined, text: string, markup?: ReplyMarkup) {
  if (messageId) await t.edit(chat, messageId, text, markup);
  else await t.send(chat, text, markup);
}

function citiesScreen(): Screen {
  return {
    text: "Какой рекламный кабинет?",
    markup: { inline_keyboard: [...CITY_KEYS.map((c) => [btn(CITIES[c].title, `ad|c|${CODE[c]}`)]), back("bk|m")] },
  };
}

async function campaignsScreen(city: CityKey): Promise<Screen> {
  const groups = await listActiveGroups(city);
  const byCampaign = new Map<string, { name: string; running: number; ended: number }>();
  for (const g of groups) {
    const c = byCampaign.get(g.campaignId) ?? { name: g.campaignName || g.campaignId, running: 0, ended: 0 };
    if (g.running) c.running++;
    else c.ended++;
    byCampaign.set(g.campaignId, c);
  }
  const rows = [...byCampaign.entries()]
    .filter(([, c]) => c.running > 0) // кампании, где ничего не идёт, не показываем (владелец: мешают)
    .sort((x, y) => y[1].running - x[1].running)
    .map(([id, c]) => [btn(`${short(c.name)} · идут ${c.running}${c.ended ? `, завершены ${c.ended}` : ""}`, `ad|k|${CODE[city]}|${id}`)]);
  const runningTotal = groups.filter((g) => g.running).length;
  if (runningTotal > 0) rows.unshift([btn(`📋 Все идущие (${runningTotal})`, `ad|al|${CODE[city]}`)]);
  rows.push(back("ad|m"));
  return { text: rows.length > 1 ? `<b>${CITIES[city].title}</b>: какая кампания?` : `<b>${CITIES[city].title}</b>: идущих групп объявлений нет.`, markup: { inline_keyboard: rows } };
}

// Все идущие группы кабинета по всем кампаниям (неактивные и с вышедшим сроком не показываются).
async function allRunningScreen(city: CityKey): Promise<Screen> {
  const running = (await listActiveGroups(city)).filter((g) => g.running);
  const cc = CODE[city];
  if (running.length === 0) return { text: "Идущих групп нет.", markup: { inline_keyboard: [back(`ad|c|${cc}`)] } };
  const byCampaign = new Map<string, AdGroup[]>();
  for (const g of running) byCampaign.set(g.campaignId, [...(byCampaign.get(g.campaignId) ?? []), g]);
  const lines = [`<b>${CITIES[city].title}</b>: все идущие группы (${running.length})`];
  for (const list of byCampaign.values()) {
    lines.push("", `<b>${escapeHtml(list[0].campaignName)}</b>`);
    for (const g of list) lines.push(`• ${escapeHtml(g.name)} — ${g.dailyCents ? `${usd(g.dailyCents)} в день` : "нет дневного бюджета"}, ${until(g.end)}`);
  }
  const rows = running.slice(0, 90).map((g) => [btn(`${short(g.name, 24)} · ${g.dailyCents ? usd(g.dailyCents) : "—"} (${short(g.campaignName, 12)})`, `ad|g|${cc}|${g.id}`)]);
  rows.push(back(`ad|c|${cc}`));
  return { text: lines.join("\n"), markup: { inline_keyboard: rows } };
}

async function campaignScreen(city: CityKey, campaignId: string): Promise<Screen> {
  const groups = (await listActiveGroups(city)).filter((g) => g.campaignId === campaignId);
  const cc = CODE[city];
  const backRow = back(`ad|c|${cc}`);
  if (groups.length === 0) return { text: "В этой кампании нет активных групп.", markup: { inline_keyboard: [backRow] } };
  const running = groups.filter((g) => g.running);
  const ended = groups.filter((g) => !g.running);
  const lines = [`<b>${escapeHtml(groups[0].campaignName)}</b>`, ""];
  if (running.length) {
    lines.push(`Идут (${running.length}):`);
    for (const g of running.slice(0, SHOW_MAX)) lines.push(`• ${escapeHtml(g.name)} — ${g.dailyCents ? `${usd(g.dailyCents)} в день` : "нет дневного бюджета"}, ${until(g.end)}`);
  }
  if (ended.length) {
    lines.push("", `Срок вышел, но не выключены (${ended.length}):`);
    for (const g of ended.slice(0, SHOW_MAX)) lines.push(`• ${escapeHtml(g.name)} (${until(g.end)})`);
  }
  const rows = running.slice(0, SHOW_MAX).map((g) => [btn(`${g.name}${g.dailyCents ? ` · ${usd(g.dailyCents)}` : ""}`, `ad|g|${cc}|${g.id}`)]);
  if (running.length) rows.push([btn(`💵 Бюджет всем идущим (${running.length})`, `ad|bg|${cc}|k|${campaignId}`)]);
  if (ended.length) rows.push([btn(`⏸ Выключить завершённые (${ended.length})`, `ad|pc|${cc}|e|${campaignId}`)]);
  rows.push(backRow);
  return { text: lines.join("\n"), markup: { inline_keyboard: rows } };
}

async function groupScreen(city: CityKey, id: string): Promise<Screen> {
  const g = await loadGroup(city, id);
  const cc = CODE[city];
  const lines = [`<b>${escapeHtml(g.name)}</b>`, escapeHtml(g.campaignName), ""];
  lines.push(g.status !== "ACTIVE" ? "Группа выключена." : g.running ? "Идёт." : "Срок показа вышел.");
  lines.push(g.dailyCents ? `Дневной бюджет: ${usd(g.dailyCents)}` : "Дневного бюджета нет (задан на весь период или на уровне кампании).");
  lines.push(`Показ: ${until(g.end)}`);
  const rows: { text: string; callback_data: string }[][] = [];
  if (g.running && g.dailyCents && !g.lifetime) rows.push([btn("💵 Изменить бюджет", `ad|bg|${cc}|g|${id}`)]);
  if (g.status === "ACTIVE") rows.push([btn("⏸ Выключить группу", `ad|pc|${cc}|g|${id}`)]);
  rows.push(back(`ad|k|${cc}|${g.campaignId}`));
  return { text: lines.join("\n"), markup: { inline_keyboard: rows } };
}

function resultText(title: string, changes: Change[]): string {
  if (changes.length === 0) return `${title}\n\nПодходящих групп не нашлось, ничего не менялось.`;
  const lines = changes.map((c) => (c.ok ? `✅ ${escapeHtml(c.name)}: ${c.before} → ${c.after}` : `⚠️ ${escapeHtml(c.name)}: не получилось — ${escapeHtml(c.error ?? "ошибка")}`));
  const bad = changes.filter((c) => !c.ok).length;
  return `${title}\n${bad ? `Не удалось: ${bad} из ${changes.length}.` : "Проверено в Meta: значения записались."}\n\n${lines.join("\n")}`;
}

// Старт раздела (кнопка меню).
export async function startAds(t: Transport, chat: number): Promise<void> {
  const s = citiesScreen();
  await t.send(chat, s.text, s.markup);
}

// Нажатия кнопок «ad|…».
export async function handleAdsCallback(t: Transport, chat: number, messageId: number | undefined, args: string[], setAwaiting: SetAwaiting): Promise<void> {
  const [step, cc, a, b, c] = args;
  try {
    if (step === "m") {
      const s = citiesScreen();
      await editOrSend(t, chat, messageId, s.text, s.markup);
      return;
    }
    const city = cityOf(cc);
    if (!city) return;
    if (step === "c") {
      await setAwaiting(null);
      const s = await campaignsScreen(city);
      await editOrSend(t, chat, messageId, s.text, s.markup);
    } else if (step === "al") {
      await setAwaiting(null);
      const s = await allRunningScreen(city);
      await editOrSend(t, chat, messageId, s.text, s.markup);
    } else if (step === "k") {
      await setAwaiting(null);
      const s = await campaignScreen(city, a);
      await editOrSend(t, chat, messageId, s.text, s.markup);
    } else if (step === "g") {
      await setAwaiting(null);
      const s = await groupScreen(city, a);
      await editOrSend(t, chat, messageId, s.text, s.markup);
    } else if (step === "bg") {
      // a — «g» (одна группа) или «k» (все идущие в кампании), b — её номер
      await setAwaiting(`adb|${cc}|${a}|${b}`);
      const cancel = a === "g" ? `ad|g|${cc}|${b}` : `ad|k|${cc}|${b}`;
      await editOrSend(t, chat, messageId, `Напишите дневной бюджет в долларах, например <code>13</code> или <code>12,5</code> (от ${MIN_USD} до ${MAX_USD} $ на группу).`, { inline_keyboard: [back(cancel)] });
    } else if (step === "pc") {
      // a — «g» (одна группа) или «e» (завершённые кампании), b — номер
      if (a === "g") {
        const g = await loadGroup(city, b);
        await editOrSend(t, chat, messageId, `Выключить группу <b>${escapeHtml(g.name)}</b>?\n${escapeHtml(g.campaignName)}`, { inline_keyboard: [[btn("✅ Да, выключить", `ad|ps|${cc}|g|${b}`)], back(`ad|g|${cc}|${b}`)] });
      } else {
        const ended = (await listActiveGroups(city)).filter((g) => g.campaignId === b && !g.running);
        if (ended.length === 0) {
          await editOrSend(t, chat, messageId, "Завершённых групп с включённым выключателем нет.", { inline_keyboard: [back(`ad|k|${cc}|${b}`)] });
          return;
        }
        await editOrSend(t, chat, messageId, `Выключить ${ended.length} групп, у которых срок показа вышел?\n\n${ended.slice(0, SHOW_MAX).map((g) => `• ${escapeHtml(g.name)} (${until(g.end)})`).join("\n")}`, {
          inline_keyboard: [[btn("✅ Да, выключить", `ad|ps|${cc}|e|${b}`)], back(`ad|k|${cc}|${b}`)],
        });
      }
    } else if (step === "ps") {
      const changes = a === "g" ? [await pauseGroup(city, b)] : await pauseEndedInCampaign(city, b);
      await editOrSend(t, chat, messageId, resultText(`⏸ <b>${CITIES[city].title}</b>: выключение`, changes), { inline_keyboard: [back(`ad|k|${cc}|${a === "g" ? (await loadGroup(city, b)).campaignId : b}`)] });
    } else if (step === "ok") {
      // a — «g»/«k», b — номер, c — бюджет в центах
      const cents = Number(c);
      if (!Number.isInteger(cents) || cents < MIN_USD * 100 || cents > MAX_USD * 100) {
        await t.send(chat, "Сумма вне допустимых пределов.");
        return;
      }
      const changes = a === "g" ? [await setGroupBudget(city, b, cents)] : await setCampaignBudget(city, b, cents);
      const campaignId = a === "g" ? (await loadGroup(city, b)).campaignId : b;
      await editOrSend(t, chat, messageId, resultText(`💵 <b>${CITIES[city].title}</b>: дневной бюджет ${usd(cents)}`, changes), { inline_keyboard: [back(`ad|k|${cc}|${campaignId}`)] });
    }
  } catch (e) {
    await t.send(chat, `⚠️ Не получилось: ${escapeHtml(getErrorMessage(e))}`);
  }
}

// Текст с суммой после «Изменить бюджет» (awaiting = «adb|город|g или k|номер»): проверяет сумму и просит подтвердить.
export async function handleBudgetText(t: Transport, chat: number, awaiting: string, text: string, setAwaiting: SetAwaiting): Promise<void> {
  const [, cc, kind, id] = awaiting.split("|");
  const city = cityOf(cc);
  if (!city || (kind !== "g" && kind !== "k")) {
    await setAwaiting(null);
    return;
  }
  const m = text.trim().match(/^(\d+(?:[.,]\d{1,2})?)\s*\$?$/);
  const num = m ? Number(m[1].replace(",", ".")) : NaN;
  if (m && num > MAX_USD) {
    await t.send(chat, `⛔ Ограничение: дневной бюджет группы не больше ${MAX_USD} $. Напишите сумму поменьше. Отмена: /cancel`);
    return;
  }
  if (!m || num < MIN_USD) {
    await t.send(chat, `Не понял сумму. Напишите число в долларах, например <code>13</code> или <code>12,5</code> (от ${MIN_USD} до ${MAX_USD} $ на группу). Отмена: /cancel`);
    return;
  }
  const cents = Math.round(num * 100);
  try {
    let question: string;
    let cancel: string;
    if (kind === "g") {
      const g = await loadGroup(city, id);
      question = `Поставить группе <b>${escapeHtml(g.name)}</b> дневной бюджет <b>${usd(cents)}</b> (сейчас ${g.dailyCents ? usd(g.dailyCents) : "нет"})?`;
      cancel = `ad|g|${cc}|${id}`;
    } else {
      const running = (await listActiveGroups(city)).filter((g) => g.campaignId === id && g.running);
      if (running.length === 0) {
        await setAwaiting(null);
        await t.send(chat, "В этой кампании нет идущих групп.");
        return;
      }
      question = `Поставить дневной бюджет <b>${usd(cents)}</b> всем идущим группам кампании <b>${escapeHtml(running[0].campaignName)}</b> (${running.length} шт.)?`;
      cancel = `ad|k|${cc}|${id}`;
    }
    await setAwaiting(null);
    await t.send(chat, question, { inline_keyboard: [[btn("✅ Подтвердить", `ad|ok|${cc}|${kind}|${id}|${cents}`)], back(cancel)] });
  } catch (e) {
    await t.send(chat, `⚠️ Не получилось: ${escapeHtml(getErrorMessage(e))}`);
  }
}
