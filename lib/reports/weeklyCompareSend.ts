// Личная отправка «Сравнения недель». Владельцу PDF сам не уходит (07.12.2026): сначала вопрос с кнопками ✅ / ❌, файл — только после ✅.
import { sendCoachDocument, type ReplyMarkup, type Transport } from "@/lib/coach/bot";
import { todayInAlmaty } from "@/lib/coach/metrics";
import { getErrorMessage } from "@/lib/errors";
import { ruDay } from "@/lib/fileNames";
import { buildWeeklyComparePdf, loadWeeklyCompare } from "@/lib/reports/weeklyCompare";
import { stable } from "@/lib/reports/stable";
import { escapeHtml } from "@/lib/telegram";
import { activeHoldFor } from "@/lib/verify/holds";

const CITY: Record<string, string> = { point_1: "Актау", point_3: "Актобе" };

// Контрольный пересчёт данных: два независимых подсчёта, не совпали — третий.
export const loadCheckedCompare = (store: string, from?: string) => stable(() => loadWeeklyCompare(store, todayInAlmaty(), from), (v) => JSON.stringify(v));

export async function weeklyCompareFile(store: string, { weeks, city, month }: Awaited<ReturnType<typeof loadWeeklyCompare>>) {
  const fmt = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
  return {
    pdf: await buildWeeklyComparePdf(weeks, city, undefined, month),
    fileName: `Сравнение недель ${city} ${ruDay(weeks[1].to)}.pdf`,
    caption: `Сравнение недель · ${city}: ${fmt(weeks[0].from)}–${fmt(weeks[0].to)} и ${fmt(weeks[1].from)}–${fmt(weeks[1].to)}`,
    meta: { kind: "weekly_compare", key: `compare:${store}:${weeks[0].from}`, store, from: weeks[0].from, to: weeks[1].to },
  };
}

// from — понедельник первой из двух недель: по нему после ✅ собирается именно та пара, о которой спрашивали.
export function compareQuestion(store: string, from: string): { text: string; markup: ReplyMarkup } {
  return {
    text: `Отправить сравнение недель ${CITY[store]}?`,
    markup: { inline_keyboard: [[{ text: "✅", callback_data: `wc:y:${store}:${from}` }, { text: "❌", callback_data: "wc:n" }]] },
  };
}

// Нажатие ✅ / ❌. Вопрос убираем сразу (чтобы не нажать дважды); не получилось отправить — объясняем и спрашиваем заново.
export async function handleCompareAsk(data: string, t: Transport, chatId: number, dropCurrent: () => Promise<void>): Promise<void> {
  const [, answer, store, from] = data.split(":");
  await dropCurrent();
  if (answer !== "y" || !CITY[store]) return;
  let problem: string;
  try {
    const checked = await loadCheckedCompare(store, from);
    if (!checked.ok) problem = `контрольный пересчёт: ${checked.reason}`;
    else {
      const { weeks } = checked.value;
      const hold = await activeHoldFor([store], { from: weeks[0].from, to: weeks[1].to });
      if (!hold) {
        const f = await weeklyCompareFile(store, checked.value);
        await sendCoachDocument(chatId, f.fileName, f.pdf, f.caption, f.meta);
        return;
      }
      problem = `не исправлено расхождение за ${hold.check_date.split("-").reverse().join(".")}`;
    }
  } catch (e) {
    problem = getErrorMessage(e);
  }
  await t.send(chatId, `⚠️ Пока не отправил: ${escapeHtml(problem)}`);
  const q = compareQuestion(store, from);
  await t.send(chatId, q.text, q.markup);
}
