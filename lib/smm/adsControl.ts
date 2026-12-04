// Управление рекламой в Meta из бота СММ (только администратор): дневной бюджет групп объявлений и выключение завершённых.
// Каждое изменение проверяется: группа должна быть из выбранного кабинета, после записи значение читается из Meta заново.
import { trim2Ru } from "@/lib/numFormat";
import { CITIES, type CityKey } from "@/lib/smm/config";
import { graph, graphPost } from "@/lib/smm/meta";

// Защита от опечатки (1300 вместо 13): дневной бюджет одной группы — от 1 до 25 $ (предел задал владелец 04.12.2026).
export const MIN_USD = 1;
export const MAX_USD = 25;

export type AdGroup = {
  id: string;
  name: string;
  campaignId: string;
  campaignName: string;
  status: string;
  dailyCents: number; // 0 — дневного бюджета у группы нет (на весь период или на уровне кампании)
  lifetime: boolean;
  totalCents: number; // общий бюджет на период (у группы или у кампании), 0 — нет
  leftCents: number | null; // сколько из него осталось
  campaignDailyCents: number; // дневной бюджет на уровне кампании (если задан там)
  end: string | null;
  running: boolean; // статус «Активно» и срок показа ещё не вышел
};

export const usd = (cents: number) => `${trim2Ru(cents / 100)} $`;

// Как у группы задан бюджет: «13 $ в день», «54 $ на весь период (осталось 11,56 $)» и т.п.
export function budgetText(g: AdGroup): string {
  if (g.dailyCents) return `${usd(g.dailyCents)} в день`;
  if (g.totalCents) return `${usd(g.totalCents)} на весь период${g.leftCents !== null ? ` (осталось ${usd(g.leftCents)})` : ""}`;
  if (g.campaignDailyCents) return `${usd(g.campaignDailyCents)} в день на уровне кампании`;
  return "бюджет не задан";
}

const FIELDS = "id,name,status,daily_budget,lifetime_budget,budget_remaining,end_time,campaign_id,campaign{name,daily_budget,lifetime_budget,budget_remaining},account_id";
const toMs = (iso: string) => Date.parse(iso.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));

function toGroup(r: any): AdGroup {
  const end = r.end_time ? toMs(String(r.end_time)) : null;
  return {
    id: String(r.id),
    name: String(r.name ?? r.id),
    campaignId: String(r.campaign_id ?? ""),
    campaignName: String(r.campaign?.name ?? ""),
    status: String(r.status ?? ""),
    dailyCents: Number(r.daily_budget) || 0,
    lifetime: Number(r.lifetime_budget) > 0,
    totalCents: Number(r.lifetime_budget) > 0 ? Number(r.lifetime_budget) : Number(r.campaign?.lifetime_budget) || 0,
    leftCents: Number(r.lifetime_budget) > 0 ? Number(r.budget_remaining) || 0 : Number(r.campaign?.lifetime_budget) > 0 ? Number(r.campaign?.budget_remaining) || 0 : null,
    campaignDailyCents: Number(r.campaign?.daily_budget) || 0,
    end: r.end_time ? String(r.end_time) : null,
    running: r.status === "ACTIVE" && (end === null || !Number.isFinite(end) || end > Date.now()),
  };
}

// Все группы кабинета со статусом «Активно» (в том числе с вышедшим сроком — Meta их не выключает сама).
export async function listActiveGroups(city: CityKey): Promise<AdGroup[]> {
  const out: AdGroup[] = [];
  let page = await graph<any>(`/${CITIES[city].ad}/adsets`, { fields: FIELDS, effective_status: '["ACTIVE"]', limit: "200" });
  for (let i = 0; i < 5; i++) {
    for (const r of page.data ?? []) out.push(toGroup(r));
    if (!page.paging?.next) break;
    page = await graph<any>(page.paging.next);
  }
  return out;
}

export async function loadGroup(city: CityKey, id: string): Promise<AdGroup> {
  if (!/^\d+$/.test(id)) throw new Error("Неверный номер группы.");
  const r = await graph<any>(`/${id}`, { fields: FIELDS });
  if (String(r.account_id) !== CITIES[city].ad.replace("act_", "")) throw new Error("Эта группа не из выбранного рекламного кабинета.");
  return toGroup(r);
}

export type Change = { id: string; name: string; ok: boolean; before: string; after: string; error?: string };

export async function setGroupBudget(city: CityKey, id: string, cents: number): Promise<Change> {
  let name = id;
  try {
    const g = await loadGroup(city, id);
    name = g.name;
    if (!g.running) throw new Error("группа не идёт (выключена или срок показа вышел)");
    if (g.lifetime || !g.dailyCents) throw new Error(`у группы нет своего дневного бюджета (${budgetText(g)}); здесь его не изменить`);
    await graphPost(`/${id}`, { daily_budget: String(cents) });
    const a = await loadGroup(city, id);
    return { id, name, ok: a.dailyCents === cents, before: usd(g.dailyCents), after: usd(a.dailyCents), ...(a.dailyCents === cents ? {} : { error: "Meta не применила новое значение" }) };
  } catch (e) {
    return { id, name, ok: false, before: "", after: "", error: e instanceof Error ? e.message : String(e) };
  }
}

export async function pauseGroup(city: CityKey, id: string): Promise<Change> {
  let name = id;
  try {
    const g = await loadGroup(city, id);
    name = g.name;
    if (g.status !== "ACTIVE") return { id, name, ok: true, before: "уже выключена", after: "выключена" };
    await graphPost(`/${id}`, { status: "PAUSED" });
    const a = await loadGroup(city, id);
    return { id, name, ok: a.status === "PAUSED", before: "включена", after: a.status === "PAUSED" ? "выключена" : "включена", ...(a.status === "PAUSED" ? {} : { error: "Meta не применила выключение" }) };
  } catch (e) {
    return { id, name, ok: false, before: "", after: "", error: e instanceof Error ? e.message : String(e) };
  }
}

// Всем идущим группам кампании — один дневной бюджет.
export async function setCampaignBudget(city: CityKey, campaignId: string, cents: number): Promise<Change[]> {
  const ids = (await listActiveGroups(city)).filter((g) => g.campaignId === campaignId && g.running).map((g) => g.id);
  const out: Change[] = [];
  for (const id of ids) out.push(await setGroupBudget(city, id, cents));
  return out;
}

// Выключить в кампании группы со статусом «Активно», у которых срок показа вышел.
export async function pauseEndedInCampaign(city: CityKey, campaignId: string): Promise<Change[]> {
  const ids = (await listActiveGroups(city)).filter((g) => g.campaignId === campaignId && g.status === "ACTIVE" && !g.running).map((g) => g.id);
  const out: Change[] = [];
  for (const id of ids) out.push(await pauseGroup(city, id));
  return out;
}
