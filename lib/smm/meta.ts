// Чтение данных Meta (Instagram и реклама) через Graph API. Токен постоянный (META_ACCESS_TOKEN); бот читает данные и ничего не публикует; единственная запись — управление рекламой владельцем (graphPost).
import { CITIES, type CityKey } from "@/lib/smm/config";
import { periodUtc, type Period } from "@/lib/smm/periods";

const G = "https://graph.facebook.com/v21.0";
const RETRY_CODES = [1, 2, 4, 17, 32, 613];

function token(): string {
  const t = process.env.META_ACCESS_TOKEN;
  if (!t) throw new Error("META_ACCESS_TOKEN не задан.");
  return t;
}

class MetaError extends Error {
  constructor(message: string, readonly retry: boolean) {
    super(message);
  }
}

// Чтение из Graph API; временные сбои и лимиты запросов повторяются, остальное — сразу ошибка.
// path — путь вида «/123/media» или полный адрес следующей страницы (paging.next, токен в нём уже есть).
export async function graph<T = any>(path: string, params: Record<string, string> = {}): Promise<T> {
  const full = path.startsWith("http");
  const url = new URL(full ? path : `${G}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  if (!full) url.searchParams.set("access_token", token());
  let last = "";
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url.toString(), { signal: AbortSignal.timeout(30000) });
      const json = (await res.json().catch(() => ({}))) as any;
      if (res.ok && !json.error) return json as T;
      const code = Number(json?.error?.code);
      last = `Meta ${res.status}: ${json?.error?.message ?? "ошибка"} (код ${json?.error?.code ?? "?"})`;
      if (!RETRY_CODES.includes(code) && res.status < 500 && res.status !== 429) throw new MetaError(last, false);
    } catch (e) {
      if (e instanceof MetaError && !e.retry) throw e;
      last = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 800 * attempt));
  }
  throw new Error(last);
}

// Запись в Meta (только управление рекламой из lib/smm/adsControl.ts: бюджет и выключение групп). Без повторов: каждое изменение подтверждает владелец.
export async function graphPost<T = any>(path: string, body: Record<string, string>): Promise<T> {
  const res = await fetch(`${G}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...body, access_token: token() }),
    signal: AbortSignal.timeout(30000),
  });
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || json?.error) throw new Error(`Meta ${res.status}: ${json?.error?.error_user_msg ?? json?.error?.message ?? "ошибка"} (код ${json?.error?.code ?? "?"})`);
  return json as T;
}

// ---------- Реклама ----------

export type TargetPost = {
  key: string; // «публикация|объявление»: id публикации в Instagram (или ссылка) и id объявления; у каждого таргета свой ключ
  permalink: string | null;
  mediaId: string | null;
  campaign: string;
  adIds: string[];
  adNames: string[];
  objectType: string | null;
  thumb: string | null;
  start: number | null; // когда объявление шло (миллисекунды): начало и конец показа
  end: number | null;
};

// Начало — позже из «объявление создано» и «старт группы» (в давнюю группу добавляют новые объявления), конец — конец показа группы.
function adPeriod(ad: any): { start: number | null; end: number | null } {
  const starts = [ad.created_time, ad.adset?.start_time].filter(Boolean).map((v: string) => new Date(v).getTime());
  return { start: starts.length > 0 ? Math.max(...starts) : null, end: ad.adset?.end_time ? new Date(ad.adset.end_time).getTime() : null };
}

// Активные таргеты кабинета: каждое объявление — отдельный таргет, даже если это одно и то же видео (решение владельца 04.12.2026: одно видео в двух таргетах — это 2).
// Meta оставляет объявлению статус «Активно», даже когда период показа его группы уже закончился (деньги при этом не тратятся),
// поэтому такие объявления не считаем: активно — значит статус «Активно» и конец показа группы ещё не наступил (проверено 22.11.2026: Актау 46 «активных», тратили 26).
export async function listTargetPosts(city: CityKey): Promise<TargetPost[]> {
  const posts: TargetPost[] = [];
  const nowMs = Date.now();
  let page = await graph<any>(`/${CITIES[city].ad}/ads`, {
    fields: "id,name,effective_status,created_time,adset{start_time,end_time},campaign{name},creative{effective_instagram_media_id,instagram_permalink_url,thumbnail_url,object_type}",
    effective_status: '["ACTIVE"]',
    limit: "100",
  });
  for (let i = 0; i < 10; i++) {
    for (const ad of page.data ?? []) {
      const { start, end } = adPeriod(ad);
      if (end !== null && Number.isFinite(end) && end < nowMs) continue; // период показа закончился
      const c = ad.creative ?? {};
      const post = String(c.effective_instagram_media_id ?? c.instagram_permalink_url ?? ad.id);
      posts.push({ key: `${post}|${ad.id}`, permalink: c.instagram_permalink_url ?? null, mediaId: c.effective_instagram_media_id ?? null, campaign: ad.campaign?.name ?? "", adIds: [ad.id], adNames: [ad.name ?? ""], objectType: c.object_type ?? null, thumb: c.thumbnail_url ?? null, start, end });
    }
    if (!page.paging?.next) break;
    page = await graph<any>(page.paging.next);
  }
  return posts;
}

// Лучшая обложка публикации: из самой публикации в Instagram (крупнее, чем у рекламного креатива).
export async function postCover(p: { mediaId: string | null; thumb: string | null }): Promise<string | null> {
  if (p.mediaId) {
    try {
      const m = await graph<any>(`/${p.mediaId}`, { fields: "media_type,thumbnail_url,media_url" });
      const url = m.thumbnail_url ?? (m.media_type === "IMAGE" ? m.media_url : null);
      if (url) return url as string;
    } catch {
      // берём обложку рекламного креатива
    }
  }
  return p.thumb;
}

// Одно объявление (для сообщения о выключении): статус, кампания и когда шло.
export async function adInfo(id: string): Promise<{ status: string; campaign: string; start: number | null; end: number | null }> {
  const ad = await graph<any>(`/${id}`, { fields: "effective_status,created_time,campaign{name},adset{start_time,end_time}" });
  return { status: String(ad.effective_status ?? ""), campaign: String(ad.campaign?.name ?? ""), ...adPeriod(ad) };
}

export type AdStats = {
  spend: number;
  impressions: number;
  reach: number;
  clicks: number;
  linkClicks: number;
  reactions: number;
  comments: number;
  shares: number;
  saves: number;
  conversations: number; // начатые переписки (Директ, WhatsApp)
  videoViews: number;
};
export const emptyAdStats = (): AdStats => ({ spend: 0, impressions: 0, reach: 0, clicks: 0, linkClicks: 0, reactions: 0, comments: 0, shares: 0, saves: 0, conversations: 0, videoViews: 0 });

// Цифры по каждому объявлению кабинета за период (только те, что показывались в этот период).
export async function adInsightsByAd(city: CityKey, p: Period): Promise<Map<string, AdStats>> {
  const out = new Map<string, AdStats>();
  let page = await graph<any>(`/${CITIES[city].ad}/insights`, {
    level: "ad",
    time_range: JSON.stringify({ since: p.from, until: p.to }),
    fields: "ad_id,spend,impressions,reach,clicks,inline_link_clicks,actions",
    limit: "200",
  });
  for (let i = 0; i < 10; i++) {
    for (const r of page.data ?? []) {
      const act: Record<string, number> = {};
      for (const a of r.actions ?? []) act[a.action_type] = Number(a.value ?? 0);
      out.set(String(r.ad_id), {
        spend: Number(r.spend ?? 0),
        impressions: Number(r.impressions ?? 0),
        reach: Number(r.reach ?? 0),
        clicks: Number(r.clicks ?? 0),
        linkClicks: Number(r.inline_link_clicks ?? 0),
        reactions: act["post_reaction"] ?? 0,
        comments: act["comment"] ?? 0,
        shares: act["post"] ?? 0,
        saves: act["onsite_conversion.post_save"] ?? 0,
        conversations: act["onsite_conversion.messaging_conversation_started_7d"] ?? 0,
        videoViews: act["video_view"] ?? 0,
      });
    }
    if (!page.paging?.next) break;
    page = await graph<any>(page.paging.next);
  }
  return out;
}

export const STATUS_TEXT: Record<string, string> = {
  PAUSED: "приостановлено",
  CAMPAIGN_PAUSED: "кампания приостановлена",
  ADSET_PAUSED: "группа объявлений приостановлена",
  ARCHIVED: "в архиве",
  DELETED: "удалено",
  DISAPPROVED: "отклонено Meta",
  WITH_ISSUES: "есть проблемы",
  PENDING_REVIEW: "на проверке",
  IN_PROCESS: "обрабатывается",
};

export type Spend = { spend: number; impressions: number; clicks: number; reach: number };
export async function adSpend(city: CityKey, p: Period): Promise<Spend> {
  const r = await graph<any>(`/${CITIES[city].ad}/insights`, { time_range: JSON.stringify({ since: p.from, until: p.to }), fields: "spend,impressions,clicks,reach" });
  const d = r.data?.[0] ?? {};
  return { spend: Number(d.spend ?? 0), impressions: Number(d.impressions ?? 0), clicks: Number(d.clicks ?? 0), reach: Number(d.reach ?? 0) };
}

// Кто видел рекламу: охват мужчин и женщин (people reached) за период по городу и по каждой кампании. Не определённый Meta пол в доли не входит.
export type GenderReach = { male: number; female: number };

export async function genderReach(city: CityKey, p: Period): Promise<{ city: GenderReach; byCampaign: Map<string, GenderReach> }> {
  const range = JSON.stringify({ since: p.from, until: p.to });
  const add = (m: GenderReach, g: string, reach: number) => {
    if (g === "male") m.male += reach;
    else if (g === "female") m.female += reach;
  };
  const total: GenderReach = { male: 0, female: 0 };
  const whole = await graph<any>(`/${CITIES[city].ad}/insights`, { time_range: range, fields: "reach", breakdowns: "gender", limit: "10" });
  for (const r of whole.data ?? []) add(total, String(r.gender), Number(r.reach ?? 0));
  const byCampaign = new Map<string, GenderReach>();
  let page = await graph<any>(`/${CITIES[city].ad}/insights`, { level: "campaign", time_range: range, fields: "campaign_id,reach", breakdowns: "gender", limit: "200" });
  for (let i = 0; i < 10; i++) {
    for (const r of page.data ?? []) {
      const m = byCampaign.get(String(r.campaign_id)) ?? { male: 0, female: 0 };
      add(m, String(r.gender), Number(r.reach ?? 0));
      byCampaign.set(String(r.campaign_id), m);
    }
    if (!page.paging?.next) break;
    page = await graph<any>(page.paging.next);
  }
  return { city: total, byCampaign };
}

// Расход по кампаниям за период и сколько запусков (объявлений с расходом) было в каждой: одно видео в двух таргетах — это 2, как и просил владелец.
// Кампании, созданные кнопкой «Продвигать» (в Meta они называются «Публикация в Instagram: …»), помечены boosted: в сообщении о расходе их не перечисляют.
export type CampaignSpend = { id: string; name: string; spend: number; clicks: number; videos: number; others: number; boosted: boolean };

export async function spendByCampaign(city: CityKey, p: Period): Promise<CampaignSpend[]> {
  const ads: { id: string; campaignId: string; campaign: string; spend: number; clicks: number }[] = [];
  let page = await graph<any>(`/${CITIES[city].ad}/insights`, {
    level: "ad",
    time_range: JSON.stringify({ since: p.from, until: p.to }),
    fields: "ad_id,campaign_id,campaign_name,spend,clicks",
    limit: "200",
  });
  for (let i = 0; i < 10; i++) {
    for (const r of page.data ?? []) if (Number(r.spend) > 0) ads.push({ id: String(r.ad_id), campaignId: String(r.campaign_id), campaign: String(r.campaign_name ?? ""), spend: Number(r.spend), clicks: Number(r.clicks ?? 0) });
    if (!page.paging?.next) break;
    page = await graph<any>(page.paging.next);
  }
  // видео это или нет — по креативу объявления (пачками по 50)
  const video = new Set<string>();
  for (let i = 0; i < ads.length; i += 50) {
    const ids = ads.slice(i, i + 50).map((a) => a.id);
    const r = await graph<any>(`/${CITIES[city].ad}/ads`, { fields: "id,creative{object_type}", filtering: JSON.stringify([{ field: "id", operator: "IN", value: ids }]), limit: "50" });
    for (const a of r.data ?? []) if (a.creative?.object_type === "VIDEO") video.add(String(a.id));
  }
  const byCampaign = new Map<string, CampaignSpend>();
  for (const a of ads) {
    const c = byCampaign.get(a.campaignId) ?? { id: a.campaignId, name: a.campaign, spend: 0, clicks: 0, videos: 0, others: 0, boosted: /^(Публикация в Instagram|Instagram Post)/i.test(a.campaign) };
    c.spend += a.spend;
    c.clicks += a.clicks;
    if (video.has(a.id)) c.videos++;
    else c.others++;
    byCampaign.set(a.campaignId, c);
  }
  return [...byCampaign.values()].sort((x, y) => y.spend - x.spend);
}

// ---------- Посты ----------

export type Post = {
  id: string;
  type: string; // Reels / Пост / Карусель / Видео
  permalink: string;
  postedAt: string; // ISO
  likes: number;
  comments: number;
  views: number;
  reach: number;
  saved: number;
  shares: number;
  interactions: number;
};

const POST_METRICS = ["views,reach,saved,shares,total_interactions", "reach,saved,shares,total_interactions", "reach,saved,shares"];

async function postInsights(id: string): Promise<Partial<Post>> {
  for (const set of POST_METRICS) {
    try {
      const r = await graph<any>(`/${id}/insights`, { metric: set });
      const v: Record<string, number> = {};
      for (const x of r.data ?? []) v[x.name] = Number(x.values?.[0]?.value ?? 0);
      return { views: v.views ?? 0, reach: v.reach ?? 0, saved: v.saved ?? 0, shares: v.shares ?? 0, interactions: v.total_interactions ?? 0 };
    } catch {
      // у публикации нет этих метрик (например, совсем новая) — пробуем меньший набор
    }
  }
  return {};
}

async function inBatches<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

const typeText = (t: string, product: string) => (product === "REELS" ? "Reels" : t === "CAROUSEL_ALBUM" ? "Карусель" : t === "VIDEO" ? "Видео" : "Пост");
const isoOf = (ts: string) => new Date(String(ts).replace("+0000", "Z")).toISOString();

// Публикации аккаунта за период (с цифрами по каждой). Не больше 200 штук, чтобы уложиться во время ответа.
export async function listPosts(city: CityKey, p: Period): Promise<{ posts: Post[]; truncated: boolean }> {
  const { fromIso, toIso } = periodUtc(p);
  const raw: any[] = [];
  let page = await graph<any>(`/${CITIES[city].ig}/media`, { fields: "id,media_type,media_product_type,permalink,timestamp,like_count,comments_count", limit: "100" });
  let done = false;
  for (let i = 0; i < 12 && !done; i++) {
    for (const m of page.data ?? []) {
      const t = isoOf(m.timestamp);
      if (t < fromIso) {
        done = true;
        break;
      }
      if (t < toIso) raw.push(m);
    }
    if (done || !page.paging?.next) break;
    page = await graph<any>(page.paging.next);
  }
  const truncated = raw.length > 200;
  const posts = await inBatches(raw.slice(0, 200), 8, async (m): Promise<Post> => {
    const ins = await postInsights(m.id);
    return {
      id: m.id,
      type: typeText(m.media_type, m.media_product_type),
      permalink: m.permalink,
      postedAt: isoOf(m.timestamp),
      likes: Number(m.like_count ?? 0),
      comments: Number(m.comments_count ?? 0),
      views: ins.views ?? 0,
      reach: ins.reach ?? 0,
      saved: ins.saved ?? 0,
      shares: ins.shares ?? 0,
      interactions: ins.interactions ?? 0,
    };
  });
  return { posts, truncated };
}

export type AccountTotals = { followers: number; reach: number | null; views: number; engaged: number; likes: number; comments: number; shares: number; saves: number };
// Итоги аккаунта за период (окна по 30 дней складываются; охват за больше чем 30 дней сложить нельзя — тогда null).
export async function accountTotals(city: CityKey, p: Period): Promise<AccountTotals> {
  const { fromSec, toSec } = periodUtc(p);
  const info = await graph<any>(`/${CITIES[city].ig}`, { fields: "followers_count" });
  const total: AccountTotals = { followers: Number(info.followers_count ?? 0), reach: 0, views: 0, engaged: 0, likes: 0, comments: 0, shares: 0, saves: 0 };
  const WINDOW = 30 * 86400;
  let windows = 0;
  for (let s = fromSec; s < toSec; s += WINDOW) {
    windows++;
    const until = Math.min(s + WINDOW, toSec);
    const r = await graph<any>(`/${CITIES[city].ig}/insights`, { metric: "reach,views,accounts_engaged,likes,comments,shares,saves", period: "day", metric_type: "total_value", since: String(s), until: String(until) });
    const v: Record<string, number> = {};
    for (const x of r.data ?? []) v[x.name] = Number(x.total_value?.value ?? 0);
    total.reach = (total.reach ?? 0) + (v.reach ?? 0);
    total.views += v.views ?? 0;
    total.engaged += v.accounts_engaged ?? 0;
    total.likes += v.likes ?? 0;
    total.comments += v.comments ?? 0;
    total.shares += v.shares ?? 0;
    total.saves += v.saves ?? 0;
  }
  if (windows > 1) total.reach = null;
  return total;
}

// ---------- Истории ----------

export type LiveStory = {
  id: string;
  mediaType: string;
  permalink: string | null;
  postedAt: string;
  cover: string | null;
  views: number;
  reach: number;
  replies: number;
  navigation: number;
  shares: number;
  interactions: number;
};

// Активные сейчас истории (только такие Instagram отдаёт — 24 часа после публикации) с цифрами.
export async function listLiveStories(city: CityKey): Promise<LiveStory[]> {
  const r = await graph<any>(`/${CITIES[city].ig}/stories`, { fields: "id,media_type,media_url,thumbnail_url,permalink,timestamp", limit: "100" });
  const out: LiveStory[] = [];
  for (const s of r.data ?? []) {
    let m = { views: 0, reach: 0, replies: 0, navigation: 0, shares: 0, interactions: 0 };
    try {
      const i = await graph<any>(`/${s.id}/insights`, { metric: "views,reach,replies,navigation,shares,total_interactions" });
      const v: Record<string, number> = {};
      for (const x of i.data ?? []) v[x.name] = Number(x.values?.[0]?.value ?? 0);
      m = { views: v.views ?? 0, reach: v.reach ?? 0, replies: v.replies ?? 0, navigation: v.navigation ?? 0, shares: v.shares ?? 0, interactions: v.total_interactions ?? 0 };
    } catch {
      // слишком мало зрителей для статистики — оставляем нули, в следующий час обновим
    }
    out.push({ id: s.id, mediaType: s.media_type, permalink: s.permalink ?? null, postedAt: isoOf(s.timestamp), cover: s.thumbnail_url ?? (s.media_type === "IMAGE" ? s.media_url : null) ?? null, ...m });
  }
  return out;
}
