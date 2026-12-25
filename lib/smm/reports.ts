// Тексты отчётов бота СММ: аналитика постов за период, расход на рекламу, список таргета.
import { trim2, trim2Ru } from "@/lib/numFormat";
import { CITIES, CITY_KEYS, type CityKey } from "@/lib/smm/config";
import { accountTotals, adInsightsByAd, adSpend, emptyAdStats, genderReach, listPosts, listTargetPosts, spendByCampaign, type AdStats, type GenderReach, type Post } from "@/lib/smm/meta";
import { daysIn, periodLabel, type Period } from "@/lib/smm/periods";
import { escapeHtml, packSections } from "@/lib/telegram";

const n = (v: number) => Math.round(v).toLocaleString("ru-RU");
const usd = (v: number) => `$${trim2Ru(v)}`;
const alm = (iso: string) => {
  const d = new Date(new Date(iso).getTime() + 5 * 3600000).toISOString();
  return `${d.slice(8, 10)}.${d.slice(5, 7)}`;
};

const pct1 = (v: number) => `${trim2Ru(v)}%`;
// ER по охвату: (лайки + комментарии + репосты + сохранения) ÷ охват × 100
const postEr = (x: Post) => (x.reach > 0 ? ((x.likes + x.comments + x.shares + x.saved) * 100) / x.reach : 0);

export type PostsData = { posts: Post[]; truncated: boolean };

export async function postsReport(city: CityKey, p: Period): Promise<{ text: string; data: PostsData }> {
  const data = await listPosts(city, p);
  const acc = await accountTotals(city, p).catch(() => null);
  const { posts } = data;
  const sum = (f: (x: Post) => number) => posts.reduce((a, x) => a + f(x), 0);
  const byType = new Map<string, number>();
  for (const x of posts) byType.set(x.type, (byType.get(x.type) ?? 0) + 1);
  const types = [...byType.entries()].map(([t, c]) => `${t} ${c}`).join(", ");
  const head = `📊 <b>Аналитика постов · ${CITIES[city].title}</b>\n${periodLabel(p)}${daysIn(p) > 1 ? ` (${daysIn(p)} дн.)` : ""}`;
  const lines: string[] = [head, ""];
  if (posts.length === 0) {
    lines.push("Публикаций за этот период нет.");
  } else {
    lines.push(`Публикаций: <b>${posts.length}</b> (${types})`);
    lines.push(`👁 Просмотры: <b>${n(sum((x) => x.views))}</b> · 🎯 Охват (сумма по постам): ${n(sum((x) => x.reach))}`);
    lines.push(`❤️ Лайки: <b>${n(sum((x) => x.likes))}</b> · 💬 Комментарии: ${n(sum((x) => x.comments))}`);
    lines.push(`🔖 Сохранения: ${n(sum((x) => x.saved))} · ↗️ Репосты: ${n(sum((x) => x.shares))}`);
    lines.push(`📈 ER по охвату: <b>${pct1(sum((x) => x.reach) > 0 ? ((sum((x) => x.likes) + sum((x) => x.comments) + sum((x) => x.shares) + sum((x) => x.saved)) * 100) / sum((x) => x.reach) : 0)}</b> (лайки + комментарии + репосты + сохранения ÷ охват)`);
    lines.push(`В среднем на пост: 👁 ${n(sum((x) => x.views) / posts.length)} · ❤️ ${n(sum((x) => x.likes) / posts.length)} · 💬 ${n(sum((x) => x.comments) / posts.length)}`);
  }
  if (acc) {
    lines.push("", `<b>Аккаунт за период</b> (посты, истории и рилсы вместе)`);
    lines.push(`👁 Просмотры: ${n(acc.views)}${acc.reach !== null ? ` · 🎯 Охват: ${n(acc.reach)}` : ""}`);
    lines.push(`🙋 Вовлечённых аккаунтов: ${n(acc.engaged)} · ❤️ ${n(acc.likes)} · 💬 ${n(acc.comments)} · 🔖 ${n(acc.saves)} · ↗️ ${n(acc.shares)}`);
    lines.push(`👥 Подписчиков сейчас: ${n(acc.followers)}`);
  }
  if (posts.length > 0) {
    const top = [...posts].sort((a, b) => b.views - a.views || b.likes - a.likes).slice(0, 5);
    lines.push("", "<b>🏆 Топ-5 по просмотрам</b>");
    top.forEach((x, i) => lines.push(`${i + 1}. ${alm(x.postedAt)} ${x.type} · 👁 ${n(x.views)} · ❤️ ${n(x.likes)} · 💬 ${n(x.comments)} · ER ${pct1(postEr(x))} · <a href="${escapeHtml(x.permalink)}">ссылка</a>`));
  }
  if (data.truncated) lines.push("", "⚠️ Публикаций больше 200 — показаны первые 200 по дате, выберите период покороче.");
  return { text: lines.join("\n"), data };
}

export function allPostsText(city: CityKey, p: Period, posts: Post[]): string {
  const head = `📃 <b>Все публикации · ${CITIES[city].title}</b>\n${periodLabel(p)} · ${posts.length} шт.`;
  const sorted = [...posts].sort((a, b) => b.postedAt.localeCompare(a.postedAt));
  return `${head}\n\n${sorted.map((x) => `${alm(x.postedAt)} ${x.type} · 👁 ${n(x.views)} · 🎯 ${n(x.reach)} · ❤️ ${n(x.likes)} · 💬 ${n(x.comments)} · 🔖 ${n(x.saved)} · ↗️ ${n(x.shares)} · ER ${pct1(postEr(x))} · <a href="${escapeHtml(x.permalink)}">ссылка</a>`).join("\n")}`;
}

// «1 пост», «2 поста», «5 постов»
const postWord = (k: number) => (k % 10 === 1 && k % 100 !== 11 ? "пост" : k % 10 >= 2 && k % 10 <= 4 && (k % 100 < 12 || k % 100 > 14) ? "поста" : "постов");

const usdSuffix = (v: number) => `${trim2Ru(v)} $`;

// «👨 42% · 👩 58%» — доли мужчин и женщин в охвате (целые проценты, в сумме 100); без данных — пусто.
const genderText = (g: GenderReach | undefined): string => {
  const all = (g?.male ?? 0) + (g?.female ?? 0);
  if (!g || all <= 0) return "";
  const male = Math.round((g.male * 100) / all);
  return `👨 ${male}% · 👩 ${100 - male}%`;
};

// Кампании (аудитории) города по убыванию расхода; всё, что поднято кнопкой «Продвигать», — одной строкой в конце.
async function campaignRows(city: CityKey, p: Period, withGender = false) {
  const [campaigns, gender] = await Promise.all([spendByCampaign(city, p), withGender ? genderReach(city, p).catch(() => null) : Promise.resolve(null)]);
  const boosted = campaigns.filter((c) => c.boosted);
  const sum = (f: (c: (typeof campaigns)[number]) => number) => boosted.reduce((a, c) => a + f(c), 0);
  const rows = campaigns.filter((c) => !c.boosted).map((c) => ({ name: escapeHtml(c.name), spend: c.spend, clicks: c.clicks, videos: c.videos, others: c.others, gender: gender?.byCampaign.get(c.id) }));
  rows.sort((a, b) => b.spend - a.spend);
  if (boosted.length > 0) {
    const g: GenderReach = { male: 0, female: 0 };
    for (const c of boosted) {
      const x = gender?.byCampaign.get(c.id);
      g.male += x?.male ?? 0;
      g.female += x?.female ?? 0;
    }
    rows.push({ name: "Продвигать", spend: sum((c) => c.spend), clicks: sum((c) => c.clicks), videos: sum((c) => c.videos), others: sum((c) => c.others), gender: gender ? g : undefined });
  }
  return { rows, city: gender?.city };
}

// Цена клика (расход ÷ все клики) по каждой кампании (аудитории) — владельцу: каждое утро за вчера, по понедельникам ещё за прошлую неделю.
export async function clickPriceText(p: Period, title = "Цена клика"): Promise<string> {
  const price = (spend: number, clicks: number) => (clicks > 0 ? usdSuffix(spend / clicks) : "кликов нет");
  const lines = [`🖱 <b>${title}</b>\n${periodLabel(p)}`];
  for (const city of CITY_KEYS) {
    lines.push("");
    try {
      const { rows } = await campaignRows(city, p);
      if (rows.length === 0) {
        lines.push(`<b>${CITIES[city].title}</b>: расхода не было`);
        continue;
      }
      lines.push(`<b>${CITIES[city].title}</b>: ${price(rows.reduce((a, r) => a + r.spend, 0), rows.reduce((a, r) => a + r.clicks, 0))}`);
      for (const r of rows) lines.push(`• ${r.name}: ${price(r.spend, r.clicks)} · кликов ${n(r.clicks)}`);
    } catch (e) {
      lines.push(`<b>${CITIES[city].title}</b>: не удалось получить (${escapeHtml(e instanceof Error ? e.message : String(e))})`);
    }
  }
  return lines.join("\n");
}

// Сообщение о расходе: по каждому городу расход, ниже абзацем по кампаниям (аудиториям) с расходом и числом видео-таргетов
// (одно видео в двух таргетах — это 2). Публикации, поднятые кнопкой «Продвигать», идут одной строкой «Продвигать».
export async function spendText(p: Period): Promise<string> {
  const lines = [`💵 <b>Расход на рекламу</b>\n${periodLabel(p)}`];
  let total = 0;
  for (const city of CITY_KEYS) {
    lines.push("");
    try {
      const s = await adSpend(city, p);
      total += s.spend;
      lines.push(`<b>${CITIES[city].title}</b>: ${usdSuffix(s.spend)} · показов ${n(s.impressions)} · кликов ${n(s.clicks)}`);
    } catch (e) {
      lines.push(`<b>${CITIES[city].title}</b>: не удалось получить (${escapeHtml(e instanceof Error ? e.message : String(e))})`);
      continue;
    }
    try {
      const { rows, city: cityGender } = await campaignRows(city, p, true);
      const cg = genderText(cityGender);
      if (cg) lines.push(cg);
      for (const r of rows) {
        const g = genderText(r.gender);
        lines.push(`• ${r.name}: ${usdSuffix(r.spend)} · ${r.videos} видео${r.others ? `, ${r.others} ${postWord(r.others)}` : ""}${g ? ` · ${g}` : ""}`);
      }
    } catch (e) {
      lines.push(`<i>по кампаниям не удалось получить (${escapeHtml(e instanceof Error ? e.message : String(e))})</i>`);
    }
  }
  lines.push("", `Итого: <b>${usdSuffix(total)}</b>`);
  return lines.join("\n");
}

const div = (a: number, b: number) => (b > 0 ? a / b : 0);

// Аналитика таргета: активные сейчас публикации города с цифрами за период (цена клика, клики, показы, лайки и т. д.).
export async function targetReport(city: CityKey, p: Period): Promise<string[]> {
  const [posts, acct] = await Promise.all([listTargetPosts(city), adSpend(city, p)]);
  const head = `🎯 <b>Сейчас в таргете · ${CITIES[city].title}</b>\n${periodLabel(p)}\nАктивных таргетов: ${posts.length}`;
  // фактический расход всего кабинета за период (включая объявления, которые уже выключены)
  const acctLine = `💰 <b>Расход аккаунта за период (по факту): ${usd(acct.spend)}</b>\n👁 показов ${n(acct.impressions)} · 🖱 кликов ${n(acct.clicks)} · цена клика ${usd(div(acct.spend, acct.clicks))}`;
  if (posts.length === 0) return [`${head}\n\n${acctLine}\n\nНичего не включено.`];
  const ins = await adInsightsByAd(city, p);
  const rows = posts.map((post) => {
    const s = emptyAdStats();
    for (const id of post.adIds) {
      const x = ins.get(id);
      if (!x) continue;
      for (const k of Object.keys(s) as (keyof AdStats)[]) s[k] += x[k];
    }
    return { post, s };
  });
  rows.sort((a, b) => b.s.spend - a.s.spend);
  const total = emptyAdStats();
  for (const r of rows) for (const k of Object.keys(total) as (keyof AdStats)[]) total[k] += r.s[k];

  const statLines = (s: AdStats): string[] => {
    const l: string[] = [`💵 ${usd(s.spend)} · 👁 ${n(s.impressions)} · 🎯 охват ${n(s.reach)}`];
    l.push(`🖱 Клики ${n(s.clicks)} · цена клика ${usd(div(s.spend, s.clicks))} · CTR ${trim2(div(s.clicks * 100, s.impressions))}%`);
    if (s.linkClicks > 0) l.push(`🔗 По ссылке ${n(s.linkClicks)} · цена ${usd(div(s.spend, s.linkClicks))}`);
    l.push(`❤️ ${n(s.reactions)} · 💬 ${n(s.comments)} · ↗️ ${n(s.shares)} · 🔖 ${n(s.saves)}${s.videoViews > 0 ? ` · ▶️ ${n(s.videoViews)}` : ""}`);
    l.push(`📈 ER по охвату: ${pct1(div((s.reactions + s.comments + s.shares + s.saves) * 100, s.reach))}`);
    if (s.conversations > 0) l.push(`✉️ Переписок ${n(s.conversations)} · цена ${usd(div(s.spend, s.conversations))}`);
    return l;
  };
  const off = Math.max(0, acct.spend - total.spend);
  const sections = [`${head}\n\n${acctLine}\nИз них включённые сейчас: ${usd(total.spend)}, уже выключенные: ${usd(off)}\n\n<b>Итого по включённым сейчас</b>\n${statLines(total).join("\n")}\nПоказ тысячи (CPM): ${usd(div(total.spend * 1000, total.impressions))}`];
  rows.forEach(({ post, s }, i) => {
    const title = `${i + 1}. ${post.objectType === "VIDEO" ? "🎬" : "🖼"} <b>${escapeHtml(post.campaign || post.adNames[0] || "Публикация")}</b>${post.permalink ? ` · <a href="${escapeHtml(post.permalink)}">ссылка</a>` : ""}`;
    sections.push(`${title}\n${s.spend === 0 && s.impressions === 0 ? "За этот период показов не было." : statLines(s).join("\n")}`);
  });
  return packSections(sections);
}
